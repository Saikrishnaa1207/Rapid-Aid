# RapidAid - standalone Flask backend (NLP triage, vision, dispatch, live tracking)
# Live data: OpenStreetMap Overpass (stations) + OSRM (road routes), with offline fallbacks.
# Install: pip install flask requests pillow numpy google-genai(optional)

import os, io, json, base64, math, time, random, re, threading, secrets, functools, bisect, unicodedata
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, Any, List
import requests
from flask import Flask, request, jsonify, send_from_directory, Response

try:
    from google import genai
    from google.genai import types
    HAS_GENAI = True
except ImportError:
    HAS_GENAI = False

# ---------------- AI + RULE TRIAGE ENGINE ----------------
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.8-flash")


def api_key():
    try:
        return request.headers.get("X-Gemini-Key") or os.environ.get("GEMINI_API_KEY") or os.environ.get("LLM_API_KEY")
    except RuntimeError:
        return os.environ.get("GEMINI_API_KEY") or os.environ.get("LLM_API_KEY")


LAST_AI_ERROR = None
_clients = {}
_triage_cache = {}


def pick_model(client, tried):
    """Model retired (404) or out of quota (429): switch to the next Flash model this key can use (newest first, Lite last)."""
    global GEMINI_MODEL
    names = []
    for m in client.models.list():
        n = m.name.replace("models/", "")
        if "flash" in n and "generateContent" in (getattr(m, "supported_actions", None) or []) and not re.search(r"image|tts|live|audio|thinking|exp", n):
            names.append(n)
    names.sort(key=lambda n: (tuple(-int(x) for x in re.findall(r"\d+", n)[:2]), "lite" in n, len(n)))
    nxt = next((n for n in names if n not in tried), None)
    if nxt:
        GEMINI_MODEL = nxt
        print(f"[Gemini] switched to model {GEMINI_MODEL}")
    return bool(nxt)


def llm_call(prompt, system=None, json_out=False, image=None):
    """Any OpenAI-compatible provider (Groq, OpenRouter, Together, Ollama...). Env: LLM_API_KEY, LLM_BASE_URL, LLM_MODEL, LLM_VISION_MODEL."""
    global LAST_AI_ERROR
    LAST_AI_ERROR = None
    base = os.environ.get("LLM_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
    model = os.environ.get("LLM_VISION_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct") if image else os.environ.get("LLM_MODEL", "llama-3.3-70b-versatile")
    content = prompt if not image else [{"type": "text", "text": prompt}, {"type": "image_url", "image_url": {"url": f"data:{image[1]};base64,{base64.b64encode(image[0]).decode()}"}}]
    body = {"model": model, "temperature": 0.2, "messages": ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": content}]}
    if json_out and not image:
        body["response_format"] = {"type": "json_object"}
    try:
        r = requests.post(base + "/chat/completions", headers={"Authorization": "Bearer " + os.environ["LLM_API_KEY"]}, json=body, timeout=40)
        if r.status_code >= 300:
            raise RuntimeError(f"{r.status_code} {r.text[:160]}")
        return r.json()["choices"][0]["message"]["content"]
    except Exception as e:
        LAST_AI_ERROR = str(e)[:200]
        print(f"[LLM {model}] {e}")
        return None


def gemini_call(contents, key, system=None, json_out=False):
    """Returns model text or None. The reason for a failure is kept in LAST_AI_ERROR."""
    global LAST_AI_ERROR
    LAST_AI_ERROR = None
    if os.environ.get("LLM_API_KEY") and isinstance(contents, str):   # alternative provider takes priority when configured
        return llm_call(contents, system, json_out)
    if not key:
        return None
    if not HAS_GENAI:
        LAST_AI_ERROR = "google-genai is not installed (run: pip install google-genai)"
        return None
    tried = set()
    for attempt in range(5):   # on 404 / 429 / busy / timeout move to another model and retry
        client = None
        tried.add(GEMINI_MODEL)
        try:
            client = _clients.get(key) or _clients.setdefault(key, genai.Client(api_key=key, http_options=types.HttpOptions(timeout=20000)))   # keep a reference: a temporary Client is garbage-collected and closed
            cfg = types.GenerateContentConfig(system_instruction=system, response_mime_type="application/json" if json_out else None)
            return client.models.generate_content(model=GEMINI_MODEL, contents=contents, config=cfg).text
        except Exception as e:
            msg = str(e)
            LAST_AI_ERROR = msg[:200]
            print(f"[Gemini] attempt {attempt + 1} ({GEMINI_MODEL}): {msg}")
            if client and any(c in msg for c in ("404", "NOT_FOUND", "429", "RESOURCE_EXHAUSTED", "503", "UNAVAILABLE", "504", "timed out")):
                try:
                    if not pick_model(client, tried):
                        break
                except Exception as e2:
                    print(f"[Gemini] list models failed: {e2}")
                    break
            else:
                _clients.pop(key, None)
    return None


def parse_json(raw):
    try:
        return json.loads((raw or "").strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip())
    except Exception:
        return None


CAT = {   # structural mapping only: which agency / facility type serves a category
    "medical": {"agency": "Emergency Medical Services", "station_type": "hospital", "station_label": "Nearest Emergency Hospital", "vehicle": "Ambulance", "label": "Medical Emergency", "own": "medical"},
    "police": {"agency": "Police Department", "station_type": "police_station", "station_label": "Nearest Police Station", "vehicle": "Police patrol vehicle", "label": "Law Enforcement / Crime", "own": "police"},
    "fire": {"agency": "Fire & Rescue Department", "station_type": "fire_station", "station_label": "Nearest Fire & Rescue Station", "vehicle": "Fire engine", "label": "Fire / Smoke Incident", "own": "fire"},
    "traffic_accident": {"agency": "Ambulance + Police", "station_type": "hospital", "station_label": "Nearest Trauma Center", "vehicle": "Ambulance", "label": "Road Accident", "own": "medical"},
}
AGENCY_NAME = {"medical": "Ambulance / EMS", "police": "Police", "fire": "Fire & Rescue"}
SEV_LABEL = {"RED": "CRITICAL (Priority 1 - Immediate Response)", "YELLOW": "URGENT (Priority 2 - Rapid Response)",
             "GREEN": "MINOR (Priority 3 - Advice only)", "NONE": "NO EMERGENCY DETECTED"}
MSG_REJECT = ("This doesn't look like an emergency, so no signal was sent. If it is a real emergency, "
              "describe what is happening or choose the type below.")
MSG_CLARIFY = ("I couldn't identify a specific emergency from that, so no signal was sent. Tell me what is happening "
               "(for example: 'my father has chest pain'), or choose the type below.")


def build(cat, sev, text, lang, problem=None, reasons=None, step=None, conf=0.85, engine="AI triage", also=None, english=None, priority=None, vehicle=None, equip=""):
    c = CAT[cat]
    also = sorted(a for a in (set(also or []) | ({"police"} if cat == "traffic_accident" else set())) if a in AGENCY_NAME and a != c["own"])
    label = problem or c["label"]
    return {"decision": "ADVISE" if sev == "GREEN" else "DISPATCH", "is_emergency": True, "category": cat, "triage_category": label,
            "severity": sev, "severity_label": SEV_LABEL[sev], "priority": max(1, min(5, int(priority))) if priority else SEV_PRIORITY[sev], "agency": c["agency"], "station_type": c["station_type"],
            "station_label": c["station_label"], "vehicle_type": vehicle or c["vehicle"], "vehicle_features": equip or "", "also_alert": also, "first_step": step or "",
            "confidence": round(conf, 2), "reasons": reasons or [], "detected_language": lang, "english_text": english or text,
            "engine": engine, "text": text,
            "message": "Minor issue: follow the advice below. Request help anyway if it gets worse." if sev == "GREEN" else "",
            "summary": f"{SEV_LABEL[sev]} - {label}. Facility: {c['station_label']}."}


def no_em(text, lang, decision, message, engine="AI triage"):
    return {"decision": decision, "is_emergency": False, "category": "none", "triage_category": "No emergency detected", "severity": "NONE",
            "severity_label": SEV_LABEL["NONE"], "message": message, "first_step": "", "also_alert": [], "reasons": [], "confidence": 0.9,
            "detected_language": lang, "english_text": text, "engine": engine, "text": text, "station_type": None,
            "station_label": "", "agency": "", "vehicle_type": "", "summary": message}


SEV_RANK = {"NONE": 0, "GREEN": 1, "YELLOW": 2, "RED": 3}
TRIAGE_SYSTEM = """You are an emergency-dispatch triage AI for a call centre. Understand the MEANING of the caller's message in ANY language or script (also transliterated or Hinglish text, misspelled, slang, voice-transcribed). Never lower severity because the message is not English: a life-threat is RED in every language. Use understanding, not keyword matching.
Decide whether it describes a REAL emergency needing responders. Reject jokes, tests, trivial problems (lost items, boredom), gibberish and events that are already over. When unsure whether someone is in danger, choose the HIGHER severity.
Dispatch every agency that is genuinely needed AT THE SAME TIME: the main one in "category", others in "also_needs" (e.g. road crash with injuries => category traffic_accident; armed robbery with a wounded person => police + also_needs medical; building fire with trapped people => fire + also_needs medical).
Return ONLY JSON: {"is_emergency":bool,"reason":"why not, if not an emergency","category":"medical|police|fire|traffic_accident|none","severity":"RED|YELLOW|GREEN","priority":1,"detected_problem":"short English label of the specific case","severity_reasons":["short reasons"],"language":"ISO code","english_text":"English translation","first_step":"one safety instruction in the caller's language","vehicle_type":"most suitable vehicle for this exact case (e.g. cardiac ambulance, armed response vehicle, hazmat fire tender)","vehicle_features":"key equipment on board","also_needs":["medical","police","fire"],"confidence":0.0}
priority: 1 (most urgent, served first) to 5 (least urgent). RED = life-threatening now. YELLOW = urgent but stable. GREEN = minor or already over, advice only. Non-emergency: is_emergency=false, category none."""


def triage_prompt(text, en, profile):
    prof = f'\nCaller profile: age {profile.get("age")}, conditions: {profile.get("conditions") or "none"}, allergies: {profile.get("allergies") or "none"}.' if profile else ""
    hint = f'\nEnglish translation hint: "{en}"' if en else ""
    return f'Caller message: """{text}"""{hint}{prof}'


def triage_from_json(j, text, engine):
    if not isinstance(j, dict):
        return None
    lang, cat, sev = j.get("language") or "en", j.get("category", "none"), str(j.get("severity", "YELLOW")).upper()
    if cat == "multi_agency":
        cat = "medical"
    if not j.get("is_emergency") or cat not in CAT:
        return no_em(text, lang, "REJECT", j.get("reason") or MSG_REJECT, engine)
    try:
        conf = float(j.get("confidence", 0.9))
    except (TypeError, ValueError):
        conf = 0.9
    try:
        prio = int(j.get("priority"))
    except (TypeError, ValueError):
        prio = None
    return build(cat, sev if sev in ("RED", "YELLOW", "GREEN") else "YELLOW", text, lang, j.get("detected_problem"), j.get("severity_reasons"),
                 j.get("first_step"), conf, engine, j.get("also_needs"), j.get("english_text"), prio, j.get("vehicle_type"), j.get("vehicle_features") or "")


def llm_triage(text, key, en=None, profile=None):
    for _ in range(2):
        r = triage_from_json(parse_json(gemini_call(triage_prompt(text, en, profile), key, TRIAGE_SYSTEM, True)), text, "Gemini AI")
        if r:
            return r
    return None


def external_triage(text, en, profile):
    """Optional: any HTTP triage API. Set TRIAGE_API_URL (+ TRIAGE_API_KEY). It receives {text, english_text, profile}
    and must return the same JSON as the Gemini schema above."""
    url = os.environ.get("TRIAGE_API_URL")
    if not url:
        return None
    try:
        r = requests.post(url, json={"text": text, "english_text": en, "profile": profile},
                          headers={"Authorization": f"Bearer {os.environ.get('TRIAGE_API_KEY', '')}"}, timeout=8)
        return triage_from_json(r.json(), text, "External triage API")
    except Exception as e:
        print(f"[triage api] {e}")
        return None


def analyze_emergency_text(text, key=None, force=None, profile=None, english=None):
    """AI (or an optional external triage API) decides emergency, severity, priority, vehicle and which agencies are needed.
    No word lists: if no AI is available nothing is guessed and the caller picks the emergency type manually."""
    text = (text or "").strip()
    if force == "all":
        return build("medical", "RED", text, "en", "Multi-agency emergency", ["All services selected by the caller"], None, 1.0, "Caller selection", ["police", "fire"])
    if force in CAT:
        return build(force, "RED", text, "en", (text[:80] or None), ["Emergency type selected by the caller"], None, 1.0, "Caller selection")
    if len(text) < 3:
        return no_em(text, "en", "CLARIFY", MSG_CLARIFY)
    ck = (text, english or "")
    if ck in _triage_cache:   # same text again (live preview, then confirm): reuse, saves API quota
        return _triage_cache[ck]
    result = external_triage(text, english, profile) or (llm_triage(text, key, english, profile) if key else None)
    if result:
        if len(_triage_cache) > 200:
            _triage_cache.clear()
        _triage_cache[ck] = result
        return result
    r = no_em(text, "en", "CLARIFY", "AI triage is unavailable, so nothing was guessed. Choose the emergency type below to send help.")
    r["ai_error"] = LAST_AI_ERROR or "no AI key set - add a Gemini key in Settings"
    return r


# ---------------- VISION ENGINE ----------------
def analyze_injury_with_gemini(image_bytes: bytes, mime_type: str, api_key: str):
    if not api_key or not (HAS_GENAI or os.environ.get("LLM_API_KEY")):
        return None
    prompt = """You are an Emergency Medical Triage Specialist. Analyze the image. It may show an injury, a medical condition (rash, swelling, burn, bite, infection) or a hazard (fire, smoke, accident scene). detected_injury = short label of the issue. If it shows none of these, say so there, set severity_code to GREEN and anatomical_region to "N/A".
Return ONLY a valid JSON object (no markdown) with fields:
detected_injury, anatomical_region, severity_code ("RED"|"YELLOW"|"GREEN"),
severity_label, damage_assessment, immediate_first_aid (array of 4 step strings),
critical_warnings (array of strings), dispatch_agency, triage_summary."""
    if os.environ.get("LLM_API_KEY"):
        out = parse_json(llm_call(prompt, None, True, (image_bytes, mime_type)))
    else:
        out = parse_json(gemini_call([types.Part.from_bytes(data=image_bytes, mime_type=mime_type), prompt], api_key, None, True))
    if not isinstance(out, dict):
        return None
    out["engine"] = os.environ.get("LLM_VISION_MODEL", "LLM vision") if os.environ.get("LLM_API_KEY") else f"Gemini ({GEMINI_MODEL})"
    out.setdefault("station_type", "hospital")
    return out


def analyze_medical_image(image_bytes: bytes, mime_type: str = "image/jpeg", api_key: str = None) -> dict:
    if not image_bytes:
        raise ValueError("No image data received")
    key = api_key or os.environ.get("GEMINI_API_KEY") or os.environ.get("LLM_API_KEY")
    if not key:
        raise ValueError("Injury analysis is done by AI: add a Gemini API key in Settings.")
    res = analyze_injury_with_gemini(image_bytes, mime_type, key)
    if not res or "detected_injury" not in res:
        raise ValueError("The AI could not analyse this photo. Try again.")
    return res


# ---------------- GEO: STATIONS + ROUTES ----------------
UA = {"User-Agent": "RapidAid-Hackathon/1.0"}
OSM_BUCKET = {"hospital": "hospitals", "police": "police", "fire_station": "fire"}
OSM_TYPE = {"hospital": "hospital", "police": "police_station", "fire_station": "fire_station"}
OSM_BADGE = {"hospital": "Hospital / Emergency", "police": "Police Station", "fire_station": "Fire & Rescue Station"}
AVG_SPEED_KMH = 40.0
SIM_SPEEDUP = max(0.25, float(os.environ.get("SIM_SPEEDUP", 2)))   # demo time compression for simulated units (1 = real time)
HOLD_SEC = 20                                           # seconds the crew stays on scene before transport
OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
                 "https://overpass.private.coffee/api/interpreter"]
_station_cache: Dict[Any, Any] = {}
_cache_lock = threading.Lock()


def haversine_km(lat1, lon1, lat2, lon2) -> float:
    dlat, dlon = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2) ** 2
    return round(6371.0 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a)), 2)


def fetch_real_stations(lat, lon, radius=10000):
    """Real hospitals (incl. 24h emergency clinics), police and fire stations from OpenStreetMap. None on failure."""
    q = f"""[out:json][timeout:20];(
      nwr["amenity"="hospital"](around:{radius},{lat},{lon});
      nwr["healthcare"="hospital"](around:{radius},{lat},{lon});
      nwr["amenity"="clinic"]["emergency"="yes"](around:{radius},{lat},{lon});
      nwr["amenity"="police"](around:{radius},{lat},{lon});
      nwr["amenity"="fire_station"](around:{radius},{lat},{lon}););out center 250;"""
    els = None
    for url in OVERPASS_URLS:
        try:
            els = requests.post(url, data={"data": q}, headers=UA, timeout=22).json()["elements"]
            break
        except Exception as e:
            print(f"[Overpass {url}] {e}")
    if els is None:
        return None
    out = {"hospitals": [], "police": [], "fire": []}
    seen = set()
    for e in els:
        tags = e.get("tags", {})
        am = tags.get("amenity")
        if am == "clinic" or (am is None and tags.get("healthcare") == "hospital"):
            am = "hospital"
        s_lat = e.get("lat") or (e.get("center") or {}).get("lat")
        s_lon = e.get("lon") or (e.get("center") or {}).get("lon")
        if am not in OSM_BUCKET or s_lat is None:
            continue
        name = tags.get("name") or tags.get("name:en") or OSM_BADGE[am]
        key = (name.lower(), round(s_lat, 3), round(s_lon, 3))
        if key in seen:
            continue
        seen.add(key)
        d = haversine_km(lat, lon, s_lat, s_lon)
        out[OSM_BUCKET[am]].append({
            "id": f"osm-{e['type'][0]}{e['id']}", "name": name, "type": OSM_TYPE[am],
            "badge": "Emergency Clinic (24h)" if tags.get("amenity") == "clinic" else OSM_BADGE[am],
            "phone": tags.get("phone") or tags.get("contact:phone") or "112",
            "address": ", ".join(x for x in [tags.get("addr:street"), tags.get("addr:city")] if x) or "Address on map",
            "lat": s_lat, "lon": s_lon, "distance_km": d,
            "eta_minutes": max(2, round(d / AVG_SPEED_KMH * 60) + 1), "simulated": False,
        })
    for k in out:
        out[k].sort(key=lambda x: x["distance_km"])
        out[k] = out[k][:20 if k == "hospitals" else 8]
    return out


def get_stations(lat, lon):
    """Real OpenStreetMap stations only (cached 10 min). On failure: last cached data, else empty (nothing is invented)."""
    key = (round(lat, 2), round(lon, 2))
    with _cache_lock:
        hit = _station_cache.get(key)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    real = fetch_real_stations(lat, lon)
    if real is None:
        return hit[1] if hit else {"hospitals": [], "police": [], "fire": []}
    with _cache_lock:
        _station_cache[key] = (time.time(), real)
    return real


def generate_route_waypoints(a_lat, a_lon, b_lat, b_lon, steps=25):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        la, lo = a_lat + (b_lat - a_lat) * t, a_lon + (b_lon - a_lon) * t
        if 0 < i < steps:
            la += math.sin(i * 1.5) * 0.0004
            lo += math.cos(i * 1.2) * 0.0003
        pts.append([round(la, 6), round(lo, 6)])
    return pts


def road_names(rt, top=3):
    """Main roads of a route (by distance driven), in driving order."""
    dist, order = {}, []
    for leg in rt.get("legs", []):
        for stp in leg.get("steps", []):
            n = (stp.get("name") or "").strip()
            if n:
                if n not in dist:
                    order.append(n)
                dist[n] = dist.get(n, 0) + stp.get("distance", 0)
    big = sorted(dist, key=dist.get, reverse=True)[:top]
    return [n for n in order if n in big]


def get_real_route(s_lat, s_lon, e_lat, e_lon):
    """Shortest-travel-time road route (OSRM; compares the alternatives it offers)
    -> (coords[lat,lon], km, minutes, real, info) where info lists the main roads and every route compared."""
    for base in ("https://router.project-osrm.org/route/v1/driving", "https://routing.openstreetmap.de/routed-car/route/v1/driving"):
        try:
            rts = requests.get(f"{base}/{s_lon},{s_lat};{e_lon},{e_lat}?overview=full&geometries=geojson&alternatives=true&steps=true", headers=UA, timeout=6).json()["routes"]
            rt = min(rts, key=lambda r: r["duration"])
            coords = [[la, lo] for lo, la in rt["geometry"]["coordinates"]]  # OSRM is [lon,lat]
            info = {"via": road_names(rt), "basis": "shortest travel time",
                    "alternatives": [{"km": round(r["distance"] / 1000, 1), "min": max(1, round(r["duration"] / 60)), "chosen": r is rt} for r in rts]}
            return coords, round(rt["distance"] / 1000, 2), max(1, round(rt["duration"] / 60)), True, info
        except Exception as e:
            print(f"[OSRM {base}] {e}")
    return generate_route_waypoints(s_lat, s_lon, e_lat, e_lon), None, None, False, {}


def hv(a, b) -> float:   # unrounded haversine for smooth tracking
    dlat, dlon = math.radians(b[0] - a[0]), math.radians(b[1] - a[1])
    h = math.sin(dlat / 2) ** 2 + math.cos(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.sin(dlon / 2) ** 2
    return 6371.0 * 2 * math.asin(math.sqrt(h))


def cum_dist(pts):
    c = [0.0]
    for i in range(len(pts) - 1):
        c.append(c[-1] + hv(pts[i], pts[i + 1]))
    return c


def point_at(pts, cum, d):
    i = min(max(bisect.bisect_right(cum, d) - 1, 0), len(pts) - 2)
    k = min(1.0, max(0.0, (d - cum[i]) / ((cum[i + 1] - cum[i]) or 1e-9)))
    return round(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * k, 6), round(pts[i][1] + (pts[i + 1][1] - pts[i][1]) * k, 6), i


def sse(o):
    return "data: " + json.dumps(o) + "\n\n"


def route_remaining_km(pts, i) -> float:
    return round(sum(haversine_km(*pts[j], *pts[j + 1]) for j in range(i, len(pts) - 1)), 2)


# ---------------- DISPATCH STATE ----------------
CAPACITY = {"hospital": 2, "police_station": 3, "fire_station": 2}   # units that can be out at once (admin editable)
BUSY = {"DISPATCHED", "EN_ROUTE", "ON_SCENE", "TRANSPORTING"}
DONE = {"AT_HOSPITAL", "RESOLVED", "CANCELLED", "CLOSED"}
SEV_PRIORITY = {"RED": 1, "YELLOW": 3, "GREEN": 5}
FLEET_PREFIX = {"hospital": "AMB", "police_station": "PCR", "fire_station": "FT"}


def fleet(stype):
    """The real vehicles of a type (admin sets how many). Each vehicle id is unique and serves ONE case at a time."""
    return [f"{FLEET_PREFIX[stype]}-{n:02d}" for n in range(1, CAPACITY[stype] + 1)]

def load_roster():
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "roster.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


ROSTER = load_roster()   # the agency's own staff list (replace roster.json with real data / a CAD feed)
ID_PREFIX = {"police_station": ("PC", "PCR"), "hospital": ("EMS", "AMB"), "fire_station": ("FR", "FT")}


def make_responder(stype, phone):
    crew = ROSTER.get(stype) or [{"rank": "Duty Officer", "name": "On-duty crew"}]
    p = random.choice(crew)
    bp, vp = ID_PREFIX[stype]
    return {"name": p["name"], "rank": p["rank"], "badge_id": f"{bp}-{random.randint(1000, 9999)}", "vehicle_id": f"{vp}-{random.randint(100, 999)}",
            "phone": p.get("phone") or phone, "demo": True}


# ---------------- HOSPITAL STATUS / HANDOVER NOTE / FOLLOW-UPS / FEEDBACK STORE ----------------
_HERE = os.path.dirname(os.path.abspath(__file__))


def _load_json(name):
    try:
        with open(os.path.join(_HERE, name), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


HOSPITAL_OVERRIDES = _load_json("hospital_status.json")   # optional real data: {"osm-w123": {"patients_in_hospital": 80, "er_patients": 9, "er_capacity": 20, "appointments_today": 35, "appointments_waiting": 6}}


def hospital_status(st):
    """Occupancy + appointments of the allotted hospital.
    OpenStreetMap has no live hospital data, so unless hospital_status.json (or a HIS feed wired in here) supplies real
    numbers, DEMO figures are generated. They are stable for a given hospital within one hour and flagged demo=True."""
    rnd = random.Random(f"{st['id']}-{time.strftime('%Y%m%d%H')}")
    beds = rnd.randint(20, 120)
    er_cap = max(6, beds // 6)
    er_in = rnd.randint(0, er_cap)
    appts = rnd.randint(0, 60)
    out = {"patients_in_hospital": rnd.randint(int(beds * 0.4), beds), "er_patients": er_in, "er_capacity": er_cap,
           "appointments_today": appts, "appointments_waiting": rnd.randint(0, min(appts, 12)), "demo": True}
    ov = HOSPITAL_OVERRIDES.get(st["id"])
    if ov:
        out.update(ov)
        out["demo"] = False
    ratio = out["er_patients"] / max(1, out["er_capacity"])
    out["er_load"] = "High" if ratio > 0.8 else "Moderate" if ratio > 0.5 else "Low"
    return out


def clean_photo(p):
    if not isinstance(p, dict) or not p.get("detected_injury"):
        return None
    return {k: str(p.get(k) or "")[:220] for k in ("detected_injury", "anatomical_region", "severity_code", "damage_assessment")}


def handover_template(inc):
    """Short responder handover note built ONLY from known facts (profile, caller report, caller answers, photo scan).
    Deliberately not written by an LLM: nothing in a medical handover may be invented."""
    p = inc.get("profile") or {}
    who = [p.get("full_name") or "Unknown (guest caller)"]
    if p.get("age"):
        who.append(f"{p['age']} yrs")
    if p.get("blood_group"):
        who.append(f"blood group {p['blood_group']}")
    report = (inc.get("english_text") or inc.get("report_text") or "").strip()[:240]
    lines = [f"PATIENT: {', '.join(who)}",
             f"CONDITIONS: {p.get('conditions') or 'none on file'} | ALLERGIES: {p.get('allergies') or 'none on file'}",
             f"WHAT HAPPENED: {inc['triage_category']} (P{inc['priority']}, {inc['severity']}). Caller report: {report}"]
    qa = [f"{x['q']} {x['a']}" for x in inc.get("details", [])]
    if qa:
        lines.append("CALLER ANSWERS: " + "; ".join(qa))
    ph = inc.get("photo")
    if ph:
        lines.append(f"PHOTO ASSESSMENT: {ph.get('detected_injury')} on {ph.get('anatomical_region')} ({ph.get('severity_code')}). {ph.get('damage_assessment')}")
    if p.get("emergency_contact_phone"):
        lines.append(f"EMERGENCY CONTACT: {p.get('emergency_contact_name') or ''} {p['emergency_contact_phone']}".replace("  ", " "))
    lat, lon = inc["user_coords"]
    lines.append(f"LOCATION: https://maps.google.com/?q={lat},{lon}")
    return "\n".join(lines)


def refresh_handover(inc):
    inc["handover"] = handover_template(inc)


FOLLOWUP_SYSTEM = """You are an emergency call-taker. Help responders by asking the 2-3 MOST useful short follow-up questions about this report (for example: is the person awake, breathing, how many people are hurt, is anyone trapped, is there a weapon, exact location). Never repeat what the caller already said. Write each question in the caller's language, one short sentence.
Return ONLY JSON: {"questions":[{"q":"question","options":["Yes","No"]}]}. options is optional (max 3 short tap-answers, same language)."""
FOLLOWUP_BASE = {   # used when no AI is available
    "medical": [("Is the patient awake and responding?", ["Yes", "No"]), ("Is the patient breathing normally?", ["Yes", "No", "Not sure"]), ("How many people are hurt?", ["1", "2", "3+"])],
    "police": [("Is the person who is a threat still there?", ["Yes", "No", "Not sure"]), ("Does anyone have a weapon?", ["Yes", "No", "Not sure"]), ("Is anyone hurt?", ["Yes", "No"])],
    "fire": [("Is anyone trapped or missing?", ["Yes", "No", "Not sure"]), ("What is burning and is there heavy smoke?", []), ("Are there gas cylinders or chemicals nearby?", ["Yes", "No", "Not sure"])],
    "traffic_accident": [("How many vehicles and people are involved?", []), ("Is anyone trapped or unconscious?", ["Yes", "No", "Not sure"]), ("Is fuel leaking or is there fire?", ["Yes", "No"])],
}

FB_TYPES = {"hospital", "police_station", "fire_station"}
_fb_lock = threading.RLock()
_fb_recent = {}


def _fb_stats(revs):
    dist = {str(i): 0 for i in range(1, 6)}
    for r in revs:
        dist[str(r["rating"])] += 1
    n = len(revs)
    return {"avg": round(sum(r["rating"] for r in revs) / n, 1) if n else 0, "count": n, "dist": dist}


class EmergencyDispatcherState:
    def __init__(self):
        self.incidents: List[Dict[str, Any]] = []
        self.active = None
        self.lock = threading.RLock()
        self.mode = "priority"   # "priority": by priority level (with aging) | "manual": admin-set order
        self.focus = None        # incident id handled first while every other case is on hold
        self.rank_ctr = 0

    # ---- queue helpers ----
    def get(self, incident_id):
        return next((i for i in self.incidents if i["id"] == incident_id), None)

    def by_share(self, token):
        return next((i for i in self.incidents if i.get("_share") == token), None)

    def eff_key(self, inc):  # aging: every 5 min of waiting lifts a case one level (max 2) so nobody starves
        return (max(1, inc["priority"] - min(2, int((time.time() - inc["created_ts"]) // 300))), inc["created_ts"])

    def order_key(self, inc):   # the order the admin chose: by priority level, or manual rank
        return self.eff_key(inc) if self.mode == "priority" else (inc.get("rank", 0), inc["created_ts"])

    def queue_list(self, stype):
        return sorted([i for i in self.incidents if i["status"] == "QUEUED" and i["station_type"] == stype], key=self.order_key)

    # ---- holds (pause) ----
    def hold_reason(self, inc):
        if inc["status"] in DONE:
            return None
        if inc.get("paused"):
            return "Paused by the dispatcher"
        if self.focus and self.focus != inc["id"]:
            return "On hold while another case is handled first"
        return None

    def is_held(self, inc):
        return bool(self.hold_reason(inc))

    def hold_tick(self, inc):
        """Freezes the clock of a held case and, on release, shifts its timers so the pause does not count as travel time."""
        with self.lock:   # called from every tracking stream AND the scheduler: must not run twice at once
            held = self.is_held(inc)
            if held and "_held_at" not in inc:
                inc["_held_at"] = time.time()
            elif not held:
                since = inc.pop("_held_at", None)
                if since is not None:
                    dt = time.time() - since
                    for k in ("_t0", "assigned_ts", "phase_ts"):
                        if k in inc:
                            inc[k] += dt

    def _expire(self):
        now = time.time()
        for i in self.incidents:
            if self.is_held(i):
                continue
            if i["status"] in BUSY and (now - i.get("assigned_ts", now) > i.get("_max_sec", 480) or (i["status"] == "ON_SCENE" and not i.get("transport") and now - i.get("phase_ts", now) > 90)):
                i["status"] = "CLOSED"

    # ---- vehicles: one vehicle = one case at a time ----
    def taken_vehicles(self):
        return {i["vehicle_id"]: i["id"] for i in self.incidents if i.get("vehicle_id") and i["status"] in BUSY}

    def free_vehicles(self, stype):
        taken = self.taken_vehicles()
        return [v for v in fleet(stype) if v not in taken]

    def fleet_status(self):
        with self.lock:
            taken = self.taken_vehicles()
            out = {}
            for st, pre in FLEET_PREFIX.items():
                ids = fleet(st) + sorted(v for v in taken if v.startswith(pre + "-") and v not in fleet(st))   # still-busy vehicles above a reduced fleet size
                out[st] = [{"id": v, "incident": taken.get(v)} for v in ids]
            return out

    def assign_queued(self):
        todo = []
        with self.lock:
            f = self.get(self.focus) if self.focus else None
            if self.focus and (not f or f["status"] in DONE):
                self.focus = None                       # the focused case ended: everything resumes
            for i in self.incidents:
                self.hold_tick(i)
            self._expire()
            for stype in CAPACITY:
                free = self.free_vehicles(stype)
                for inc in [i for i in self.queue_list(stype) if not self.is_held(i)][:len(free)]:
                    inc.update(status="DISPATCHED", vehicle_id=free.pop(0), route_pending=True, assigned_ts=time.time(), phase_ts=time.time())
                    todo.append(inc)
        for inc in todo:
            self._prepare(inc)

    def force_assign(self, inc):
        """Admin 'Dispatch now'. Returns an error text, or None. Never doubles up a vehicle."""
        with self.lock:
            if inc["status"] != "QUEUED":
                return "Only a waiting case can be dispatched."
            if self.is_held(inc):
                return "This case is on hold. Resume it (or release focus mode) first."
            free = self.free_vehicles(inc["station_type"])
            if not free:
                return "No free vehicle of this type: every one is attending another case. Resolve or cancel one to free it."
            inc.update(status="DISPATCHED", vehicle_id=free[0], route_pending=True, assigned_ts=time.time(), phase_ts=time.time())
        self._prepare(inc)

    # ---- admin controls ----
    def set_mode(self, mode):
        with self.lock:
            if mode == "manual" and self.mode != "manual":   # start from the current priority order so nothing jumps
                live = sorted([i for i in self.incidents if i["status"] not in DONE], key=self.eff_key)
                for n, i in enumerate(live, 1):
                    i["rank"] = n
                self.rank_ctr = max(self.rank_ctr, len(live))
            self.mode = mode

    def move(self, inc, how):
        with self.lock:
            if self.mode != "manual":
                return "Switch Queue order to Manual first."
            q = self.queue_list(inc["station_type"])
            if inc not in q:
                return "Only waiting cases can be reordered."
            if how == "first":
                inc["rank"] = min(i.get("rank", 0) for i in self.incidents) - 1
            else:
                k = q.index(inc) + (-1 if how == "move_up" else 1)
                if 0 <= k < len(q):
                    inc["rank"], q[k]["rank"] = q[k]["rank"], inc["rank"]

    def focus_on(self, inc):
        with self.lock:
            if inc["status"] in DONE:
                return "This case is already closed."
            self.focus, inc["paused"] = inc["id"], False
        return f"{inc['id']} is handled first. Every other case is on hold until you release focus or this case ends."

    def pause_all(self, flag):
        with self.lock:
            for i in self.incidents:
                if i["status"] not in DONE:
                    i["paused"] = flag
            if not flag:
                self.focus = None

    # ---- create ----
    def submit(self, triage, lat, lon, station_id=None, profile=None):
        with self.lock:
            iid = f"INC-{random.randint(9000, 9999)}"
            inc = {"id": iid, "_share": secrets.token_urlsafe(9), "timestamp": time.strftime("%H:%M:%S"), "created_ts": time.time(), "status": "QUEUED",
                   "priority": triage.get("priority") or SEV_PRIORITY[triage["severity"]], "category": triage["category"], "triage_category": triage["triage_category"],
                   "severity": triage["severity"], "severity_label": triage["severity_label"], "agency": triage["agency"],
                   "station_type": triage["station_type"], "vehicle_type": triage["vehicle_type"], "vehicle_features": triage.get("vehicle_features", ""), "also_alert": triage.get("also_alert", []),
                   "first_step": triage.get("first_step", ""), "summary": triage.get("summary", ""), "reasons": triage.get("reasons", []),
                   "engine": triage.get("engine"), "user_coords": [lat, lon], "pref_station_id": station_id, "transport": triage["station_type"] == "hospital",
                   "assigned_unit": "Waiting for a free unit", "station_name": "Pending assignment", "profile": profile,
                   "report_text": triage.get("text", ""), "english_text": triage.get("english_text", ""), "details": [], "photo": None, "handover": ""}
            self.rank_ctr += 1
            inc["rank"], inc["vehicle_id"], inc["paused"] = self.rank_ctr, None, False
            self.incidents.insert(0, inc)
            del self.incidents[60:]
        self.assign_queued()
        return inc

    def _prepare(self, inc):  # network calls (stations, routing) run outside the lock
        lat, lon = inc["user_coords"]
        stype = inc["station_type"]
        stations = get_stations(lat, lon)
        bucket = {"police_station": "police", "fire_station": "fire"}.get(stype, "hospitals")
        pref = next((s for s in stations[bucket] if s["id"] == inc.get("pref_station_id")), None)
        cands = [pref] if pref else stations[bucket][:3]          # nearest 3 by distance, then compared by real road time
        if not cands:
            inc.update(status="CANCELLED", assigned_unit="No unit available", station_name="None found", route_pending=False,
                       route_note="No facility of this type was found nearby (map data unavailable). Call 112.")
            return
        with ThreadPoolExecutor(len(cands)) as ex:
            routes = list(ex.map(lambda s: get_real_route(s["lat"], s["lon"], lat, lon), cands))
        mins_of = lambda i: routes[i][2] if routes[i][2] is not None else max(1, round(haversine_km(cands[i]["lat"], cands[i]["lon"], lat, lon) * 1.4 / AVG_SPEED_KMH * 60))
        best = min(range(len(cands)), key=mins_of)
        st = cands[best]
        route, km, mins, real, info = routes[best]
        if km is None:
            km = haversine_km(st["lat"], st["lon"], lat, lon)
        mins = mins or mins_of(best)
        unit = f"{ {'police': 'Police Unit', 'fire': 'Fire Engine', 'hospitals': 'Ambulance'}[bucket] } {inc.get('vehicle_id') or random.randint(10, 99)}"
        note = (f"Fastest route chosen: {st['name']} ({mins} min by road"
                + (f", best of {len(cands)} nearest, others {', '.join(str(mins_of(i)) + ' min' for i in range(len(cands)) if i != best)})" if len(cands) > 1 else ")"))
        info = dict(info or {}, stations=[{"name": cands[i]["name"], "min": mins_of(i), "chosen": i == best} for i in range(len(cands))])
        via = ", ".join(info.get("via") or [])
        if real:
            others = [f"{x['km']} km / {x['min']} min" for x in info.get("alternatives", []) if not x["chosen"]]
            summary = (f"Shortest route: {st['name']} to your location, {km} km, about {mins} min" + (f", via {via}" if via else "")
                       + (f". Compared with {len(others)} other route(s) ({'; '.join(others)})" if others else "")
                       + (f" and {len(cands) - 1} other nearby station(s)" if len(cands) > 1 else "") + ".")
        else:
            summary = f"Estimated straight-line path from {st['name']}, {km} km. Road routing was unavailable, so this is not a real road route."
        note = summary
        inc.update({"route_info": info, "route_summary": summary})
        inc.update({"station": st, "station_name": st["name"], "station_phone": st["phone"], "assigned_unit": unit, "distance_km": km, "eta_minutes": mins,
                    "speed_kmh": round(km / max(mins, 1) * 60, 1) or AVG_SPEED_KMH, "real_route": real, "route_coords": route,
                    "responder": make_responder(stype, st["phone"]), "route_note": note,
                    "_leg": 1, "_t0": time.time(), "route_pending": False,
                    "_max_sec": mins * 60 * (2 if inc.get("transport") else 1) / SIM_SPEEDUP + HOLD_SEC + 300})
        if inc.get("vehicle_id"):
            inc["responder"]["vehicle_id"] = inc["vehicle_id"]
        if stype == "hospital":
            inc["hospital_status"] = hospital_status(st)
        self.active = inc

    def view(self, inc, full=False):
        d = {k: v for k, v in inc.items() if not k.startswith("_") and (full or k not in ("route_coords", "profile", "ehr_record", "patient_vitals"))}
        if full:
            d.pop("profile", None)
        if inc["status"] == "QUEUED":
            q = self.queue_list(inc["station_type"])
            pos = q.index(inc) + 1 if inc in q else None
            d["queue_pos"], d["est_wait_min"] = pos, (pos or 1) * 4
        d["held"], d["held_reason"] = self.is_held(inc), self.hold_reason(inc)
        return d


dispatcher_state = EmergencyDispatcherState()

# ---------------- FLASK API ----------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=None)
HOSTED = bool(os.environ.get("RENDER"))   # Render sets this automatically; it is not set on your laptop
if HOSTED:   # behind Render's proxy: keeps tracking links https:// and sees the real visitor address
    from werkzeug.middleware.proxy_fix import ProxyFix
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
ALLOWED_STATIC = {".html", ".css", ".js", ".ico", ".png", ".svg"}

@app.route("/")
def index():
    return send_from_directory(BASE_DIR, "index.html")


@app.route("/<path:filename>")
def static_files(filename):
    if filename.startswith("api/") or os.path.splitext(filename)[1].lower() not in ALLOWED_STATIC:
        return jsonify({"status": "error", "message": "Not found"}), 404
    return send_from_directory(BASE_DIR, filename)


def current_user():
    tok = request.headers.get("X-Auth-Token")
    if not tok:
        return None
    with _users_lock:
        for u in _load_users().values():
            if u.get("token") == tok:
                return {k: v for k, v in u.items() if k != "token"}
    return None


@app.route("/api/triage", methods=["POST"])
def api_triage():
    d = request.get_json(force=True, silent=True) or {}
    t = analyze_emergency_text(d.get("text", ""), api_key(), d.get("force_category"), current_user(), (d.get("english_text") or "").strip() or None)
    return jsonify({"status": "success", "triage": t})


@app.route("/api/dispatch", methods=["POST"])
def api_dispatch():
    """Dispatches EVERY agency the triage asked for at the same time (one incident per agency, each with its own unit, route and tracking)."""
    d = request.get_json(force=True, silent=True) or {}
    t = d.get("triage") or {}
    if t.get("decision") != "DISPATCH" or t.get("category") not in CAT:
        return jsonify({"status": "error", "message": t.get("message") or "No confirmed emergency, so nothing was dispatched."}), 422
    try:
        lat, lon = float(d["lat"]), float(d["lon"])
    except (KeyError, TypeError, ValueError):
        return jsonify({"status": "error", "message": "Location required"}), 400
    primary = CAT[t["category"]]["own"]
    agencies = list(dict.fromkeys([primary] + [a for a in t.get("also_alert", []) if a in AGENCY_NAME]))
    user, out = current_user(), []
    base = (os.environ.get("PUBLIC_BASE_URL") or request.host_url).rstrip("/")
    for ag in agencies:
        tt = dict(t, category=ag, station_type=CAT[ag]["station_type"], also_alert=[])
        if ag != primary:
            tt.update(triage_category=f"{t['triage_category']} - {AGENCY_NAME[ag]} support", vehicle_type=CAT[ag]["vehicle"], vehicle_features="", first_step="")
        inc = dispatcher_state.submit(tt, lat, lon, d.get("station_id") if ag == primary else None, user)
        if inc["station_type"] == "hospital":
            inc["photo"] = clean_photo(d.get("photo"))   # injury scan only matters to the ambulance crew
        refresh_handover(inc)
        v = dispatcher_state.view(inc, True)
        v["share_url"] = f"{base}/track/{inc['_share']}"
        out.append(v)
    return jsonify({"status": "success", "dispatches": out})


@app.route("/api/incident/<incident_id>")
def api_incident(incident_id):
    inc = dispatcher_state.get(incident_id)
    return (jsonify({"status": "success", "incident": dispatcher_state.view(inc, True)}) if inc else (jsonify({"status": "error", "message": "Unknown incident"}), 404))


@app.route("/api/incident/<incident_id>/cancel", methods=["POST"])
def api_cancel(incident_id):
    inc = dispatcher_state.get(incident_id)
    if not inc:
        return jsonify({"status": "error", "message": "Unknown incident"}), 404
    if inc["status"] not in DONE:
        inc["status"] = "CANCELLED"
    dispatcher_state.assign_queued()
    return jsonify({"status": "success"})


@app.route("/api/stations")
def api_stations():
    try:
        lat, lon = float(request.args["lat"]), float(request.args["lon"])
    except (KeyError, ValueError):
        return jsonify({"status": "error", "message": "Invalid coordinates"}), 400
    st = get_stations(lat, lon)
    # distances are relative to the exact caller position
    for lst in st.values():
        for s in lst:
            s["distance_km"] = haversine_km(lat, lon, s["lat"], s["lon"])
            s["eta_minutes"] = max(2, round(s["distance_km"] / AVG_SPEED_KMH * 60) + 1)
        lst.sort(key=lambda x: x["distance_km"])
    return jsonify({"status": "success", "coordinates": {"lat": lat, "lon": lon}, "stations": st})


def track_frame(inc):
    """One tracking tick. Advances EN_ROUTE -> ON_SCENE -> TRANSPORTING -> AT_HOSPITAL on arrival.
    Used by the caller's stream AND the family link, so either one keeps the unit moving."""
    now = time.time()
    dispatcher_state.hold_tick(inc)
    held = dispatcher_state.is_held(inc)
    if held:
        now = inc.get("_held_at", now)   # the unit stands still while the case is on hold
    user = inc["user_coords"]
    if inc["status"] in ("CANCELLED", "RESOLVED", "CLOSED"):
        return {"lat": user[0], "lon": user[1], "remaining_km": 0, "eta_sec": 0, "phase": "CANCELLED", "done": True, "leg": 0, "seg": 0, "to": "patient", "source": "server"}
    pts = inc["route_coords"]
    if "_cum" not in inc:
        inc["_cum"] = cum_dist(pts)
    cum = inc["_cum"]
    total = max(cum[-1], 0.01)
    base = [inc["station"]["lat"], inc["station"]["lon"]]
    kmh = inc.get("speed_kmh") or AVG_SPEED_KMH
    leg = inc["_leg"]
    live = bool(inc.get("driver_pos")) and now - inc.get("driver_ts", 0) < 15
    kms = kmh / 3600.0 * (1 if live else SIM_SPEEDUP)          # km per second
    phase, done, seg, rem, arrived = {1: "EN_ROUTE", 2: "ON_SCENE", 3: "TRANSPORTING"}[leg], False, 0, 0.0, False
    if leg == 2:
        la, lo = user
        arrived = now - inc["_t0"] >= HOLD_SEC
    else:
        trav = min(total, kms * (now - inc["_t0"]))
        if live:
            la, lo = inc["driver_pos"]
            rem = hv((la, lo), user if leg == 1 else base)
            arrived = rem < 0.03
        else:
            la, lo, seg = point_at(pts, cum, trav if leg == 1 else total - trav)
            rem = total - trav
            arrived = trav >= total
    if arrived:
        rem = 0.0
        if leg == 1:
            inc["_leg"], inc["_t0"], phase, done = 2, now, "ON_SCENE", not inc["transport"]
        elif leg == 2:
            if inc["transport"]:
                inc["_leg"], inc["_t0"], phase = 3, now, "TRANSPORTING"
            else:
                done = True        # police / fire stay on scene (a late viewer must not see them "transporting")
        else:
            phase, done = "AT_HOSPITAL", True
    if inc.get("phase") != phase:
        inc["phase_ts"] = now
    inc["phase"] = inc["status"] = phase
    return {"lat": la, "lon": lo, "remaining_km": round(rem, 2), "eta_sec": 0 if rem == 0 else max(1, round(rem / kms)),
            "phase": phase, "done": done, "leg": leg, "seg": seg,
            "to": "hospital" if phase in ("TRANSPORTING", "AT_HOSPITAL") else "patient", "source": "driver_gps" if live else "simulated", "held": held, "speedup": SIM_SPEEDUP}


def track_response(inc):
    def stream():
        while True:
            f = track_frame(inc)
            yield sse(f)
            if f["done"]:
                break
            time.sleep(1)
    return Response(stream(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/track/<incident_id>")
def api_track(incident_id):
    """SSE live tracking. Phases: EN_ROUTE -> ON_SCENE -> TRANSPORTING (hospital cases) -> AT_HOSPITAL.
    Uses real driver GPS (POST /api/unit-location) when recent, else simulates along the road route."""
    inc = dispatcher_state.get(incident_id)
    if not inc or not inc.get("route_coords"):
        return jsonify({"status": "error", "message": "Incident not trackable"}), 404
    return track_response(inc)


# ---------------- FAMILY SHARE LINK (read-only) ----------------
SHARE_TTL = 3600   # a family link stops working 1 hour after the case ends


def shared_incident(token):
    inc = dispatcher_state.by_share(token)
    if inc and inc["status"] in DONE and time.time() - inc.get("phase_ts", inc["created_ts"]) > SHARE_TTL:
        return None
    return inc


@app.route("/track/<token>")
def track_page(token):
    return send_from_directory(BASE_DIR, "track.html")


@app.route("/api/share/<token>")
def api_share(token):
    """Read-only snapshot for the family page. No phone numbers, badge IDs or medical profile are exposed."""
    inc = shared_incident(token)
    if not inc:
        return jsonify({"status": "error", "message": "This tracking link is invalid or has expired."}), 404
    v = dispatcher_state.view(inc, True)
    keys = ("triage_category", "status", "station_type", "vehicle_type", "assigned_unit", "station_name", "distance_km",
            "eta_minutes", "route_summary", "route_coords", "real_route", "user_coords", "queue_pos", "est_wait_min", "transport", "timestamp")
    out = {k: v.get(k) for k in keys}
    st, r, p = inc.get("station"), inc.get("responder"), inc.get("profile") or {}
    out["station"] = {"name": st["name"], "lat": st["lat"], "lon": st["lon"]} if st else None
    out["responder"] = {"rank": r["rank"], "name": r["name"]} if r else None
    out["patient_first_name"] = (p.get("full_name") or "").split(" ")[0] or None
    return jsonify({"status": "success", "incident": out})


@app.route("/api/share/<token>/stream")
def api_share_stream(token):
    inc = shared_incident(token)
    if not inc or not inc.get("route_coords"):
        return jsonify({"status": "error", "message": "Not trackable yet"}), 404
    return track_response(inc)


@app.route("/api/unit-location", methods=["POST"])
def api_unit_location():
    """Driver app posts real GPS here: {incident_id, lat, lon}. The tracking stream then follows it."""
    d = request.get_json(force=True, silent=True) or {}
    inc = dispatcher_state.get(d.get("incident_id", ""))
    if not inc:
        return jsonify({"status": "error", "message": "Unknown incident"}), 404
    try:
        inc["driver_pos"] = [float(d["lat"]), float(d["lon"])]
    except (KeyError, TypeError, ValueError):
        return jsonify({"status": "error", "message": "lat/lon required"}), 400
    inc["driver_ts"] = time.time()
    return jsonify({"status": "success"})


@app.route("/api/analyze-image", methods=["POST"])
def api_analyze_image():
    key = api_key()
    image_bytes, mime = None, "image/jpeg"
    if "image" in request.files:
        f = request.files["image"]
        image_bytes, mime = f.read(), f.mimetype or "image/jpeg"
    else:
        b64 = (request.get_json(silent=True) or {}).get("image_base64", "")
        if b64:
            if "," in b64:
                head, b64 = b64.split(",", 1)
                mime = "image/png" if "image/png" in head else "image/webp" if "image/webp" in head else mime
            try:
                image_bytes = base64.b64decode(b64)
            except Exception:
                image_bytes = None
    if not image_bytes:
        return jsonify({"status": "error", "message": "No image data provided"}), 400
    try:
        return jsonify({"status": "success", "analysis": analyze_medical_image(image_bytes, mime, key)})
    except Exception as e:
        return jsonify({"status": "error", "message": f"Could not read image: {e}"}), 400


# ---------------- PROFILES / LOGIN ----------------
USERS_FILE = os.path.join(BASE_DIR, "users.json")
_users_lock = threading.RLock()
PROFILE_FIELDS = ["username", "full_name", "age", "email", "phone", "blood_group", "conditions", "allergies", "address", "emergency_contact_name", "emergency_contact_phone"]


def _load_users():
    try:
        with open(USERS_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_users(u):
    with open(USERS_FILE, "w", encoding="utf-8") as f:
        json.dump(u, f, ensure_ascii=False, indent=1)


def _digits(v):
    v = str(v or "").strip()
    d = re.sub(r"\D", "", v)
    return ("+" if v.startswith("+") else "") + d


def clean_profile(d):
    p = {k: str(d.get(k, "")).strip()[:120] for k in PROFILE_FIELDS}
    if not re.fullmatch(r"[\w. \-]{3,30}", p["username"]):
        return None, "Username must be 3-30 characters (letters, numbers, . _ -)."
    if not p["full_name"]:
        return None, "Please enter your full name."
    try:
        p["age"] = int(p["age"])
        assert 1 <= p["age"] <= 120
    except (ValueError, AssertionError):
        return None, "Enter a valid age (1-120)."
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", p["email"]):
        return None, "Enter a valid email ID."
    p["email"] = p["email"].lower()
    p["phone"] = _digits(p["phone"])
    if not 7 <= len(re.sub(r"\D", "", p["phone"])) <= 15:
        return None, "Enter a valid phone number (7-15 digits)."
    if p["emergency_contact_phone"]:
        p["emergency_contact_phone"] = _digits(p["emergency_contact_phone"])
    return p, None


@app.route("/api/auth/register", methods=["POST"])
def api_register():
    p, err = clean_profile(request.get_json(force=True, silent=True) or {})
    if err:
        return jsonify({"status": "error", "message": err}), 400
    with _users_lock:
        users = _load_users()
        if p["email"] in users:
            return jsonify({"status": "error", "message": "This email is already registered. Use Sign in."}), 409
        tok = secrets.token_urlsafe(24)
        users[p["email"]] = {**p, "token": tok, "created": time.strftime("%Y-%m-%d %H:%M:%S")}
        _save_users(users)
    return jsonify({"status": "success", "token": tok, "profile": p})


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    d = request.get_json(force=True, silent=True) or {}
    with _users_lock:
        u = _load_users().get(str(d.get("email", "")).strip().lower())
    a, b = (re.sub(r"\D", "", x) for x in (u["phone"] if u else "", str(d.get("phone", ""))))
    if not u or len(b) < 7 or not (a.endswith(b) or b.endswith(a)):
        return jsonify({"status": "error", "message": "No profile matches that email and phone number."}), 401
    return jsonify({"status": "success", "token": u["token"], "profile": {k: v for k, v in u.items() if k != "token"}})


@app.route("/api/auth/me")
def api_me():
    u = current_user()
    return (jsonify({"status": "success", "profile": u}) if u else (jsonify({"status": "error", "message": "Not signed in"}), 401))


@app.route("/api/auth/profile", methods=["PUT"])
def api_update_profile():
    cur = current_user()
    if not cur:
        return jsonify({"status": "error", "message": "Not signed in"}), 401
    body = request.get_json(force=True, silent=True) or {}
    body["email"] = cur["email"]
    p, err = clean_profile(body)
    if err:
        return jsonify({"status": "error", "message": err}), 400
    with _users_lock:
        users = _load_users()
        users[p["email"]].update(p)
        _save_users(users)
    return jsonify({"status": "success", "profile": p})


# ---------------- ADMIN (priority control, capacity, triage rules) ----------------
# "rapid123" works on your laptop only. Online, set ADMIN_PIN, else a random one is printed in the logs.
ADMIN_PIN = os.environ.get("ADMIN_PIN") or (secrets.token_urlsafe(9) if HOSTED else "rapid123")
ADMIN_TOKENS = set()


def admin_required(f):
    @functools.wraps(f)
    def wrapper(*a, **kw):
        if request.headers.get("X-Admin-Token") not in ADMIN_TOKENS:
            return jsonify({"status": "error", "message": "Admin login required"}), 401
        return f(*a, **kw)
    return wrapper


@app.route("/api/admin/login", methods=["POST"])
def api_admin_login():
    if str((request.get_json(force=True, silent=True) or {}).get("pin", "")) != ADMIN_PIN:
        return jsonify({"status": "error", "message": "Wrong admin PIN"}), 401
    tok = secrets.token_urlsafe(18)
    ADMIN_TOKENS.add(tok)
    return jsonify({"status": "success", "token": tok})


@app.route("/api/admin/incidents")
@admin_required
def api_admin_incidents():
    with dispatcher_state.lock:
        items = sorted(dispatcher_state.incidents, key=lambda i: (i["status"] in DONE, dispatcher_state.order_key(i)))
        out = []
        for i in items:
            v, p = dispatcher_state.view(i), i.get("profile") or {}
            v["patient"] = {"name": p.get("full_name") or "Guest", "age": p.get("age"), "phone": p.get("phone")}
            out.append(v)
    return jsonify({"status": "success", "incidents": out, "capacity": CAPACITY, "active": sum(1 for i in items if i["status"] not in DONE),
                    "queued": sum(1 for i in items if i["status"] == "QUEUED"),
                    "mode": dispatcher_state.mode, "focus": dispatcher_state.focus, "fleet": dispatcher_state.fleet_status()})


@app.route("/api/admin/incident/<incident_id>", methods=["POST"])
@admin_required
def api_admin_incident(incident_id):
    d = request.get_json(force=True, silent=True) or {}
    inc = dispatcher_state.get(incident_id)
    if not inc:
        return jsonify({"status": "error", "message": "Unknown incident"}), 404
    act = d.get("action")
    if act == "priority":
        try:
            inc["priority"] = max(1, min(5, int(d.get("priority"))))
        except (TypeError, ValueError):
            return jsonify({"status": "error", "message": "priority must be 1-5"}), 400
        dispatcher_state.assign_queued()
    elif act == "dispatch_now":
        err = dispatcher_state.force_assign(inc)
        if err:
            return jsonify({"status": "error", "message": err}), 409
    elif act in ("pause", "resume"):
        if inc["status"] in DONE:
            return jsonify({"status": "error", "message": "This case is already closed."}), 409
        inc["paused"] = act == "pause"
        dispatcher_state.assign_queued()
    elif act in ("first", "move_up", "move_down"):
        err = dispatcher_state.move(inc, act)
        if err:
            return jsonify({"status": "error", "message": err}), 409
        dispatcher_state.assign_queued()
    elif act == "focus":
        msg = dispatcher_state.focus_on(inc)
        dispatcher_state.assign_queued()
        if inc["status"] == "QUEUED":
            msg += " No free vehicle of this type yet: it is first in line and gets the next one released (cancel or resolve another case to free one now)."
        return jsonify({"status": "success", "message": msg})
    elif act == "release_focus":
        dispatcher_state.focus = None
        dispatcher_state.assign_queued()
    elif act in ("resolve", "cancel"):
        inc["status"] = "RESOLVED" if act == "resolve" else "CANCELLED"
        dispatcher_state.assign_queued()
    else:
        return jsonify({"status": "error", "message": "Unknown action"}), 400
    return jsonify({"status": "success"})


@app.route("/api/admin/dispatch", methods=["POST"])
@admin_required
def api_admin_dispatch():
    d = request.get_json(force=True, silent=True) or {}
    act = d.get("action")
    if act == "set_mode" and d.get("mode") in ("priority", "manual"):
        dispatcher_state.set_mode(d["mode"])
    elif act == "pause_all":
        dispatcher_state.pause_all(True)
    elif act == "resume_all":
        dispatcher_state.pause_all(False)
    elif act == "release_focus":
        dispatcher_state.focus = None
    else:
        return jsonify({"status": "error", "message": "Unknown action"}), 400
    dispatcher_state.assign_queued()
    return jsonify({"status": "success"})


@app.route("/api/admin/capacity", methods=["GET", "POST"])
@admin_required
def api_admin_capacity():
    if request.method == "POST":
        d = request.get_json(force=True, silent=True) or {}
        for k in CAPACITY:
            try:
                CAPACITY[k] = max(0, min(20, int(d.get(k, CAPACITY[k]))))
            except (TypeError, ValueError):
                pass
        dispatcher_state.assign_queued()
    return jsonify({"status": "success", "capacity": CAPACITY})


@app.route("/api/followup", methods=["POST"])
def api_followup():
    """Follow-up questions for the call-taker step. Called AFTER the unit is dispatched, so asking never delays help."""
    d = request.get_json(force=True, silent=True) or {}
    text = (d.get("text") or "").strip()[:600]
    cat = d.get("category") if d.get("category") in FOLLOWUP_BASE else "medical"
    key, qs, engine = api_key(), None, "Standard questions"
    if key or os.environ.get("LLM_API_KEY"):
        j = parse_json(gemini_call(f'Category: {cat}\nCaller report: """{text}"""', key, FOLLOWUP_SYSTEM, True))
        raw = j.get("questions") if isinstance(j, dict) else None
        if isinstance(raw, list):
            qs = [{"q": str(x["q"])[:140], "options": [str(o)[:30] for o in (x.get("options") if isinstance(x.get("options"), list) else [])[:3]]}
                  for x in raw[:3] if isinstance(x, dict) and x.get("q")]
            engine = "Gemini AI"
    if not qs:
        qs = [{"q": q, "options": o} for q, o in FOLLOWUP_BASE[cat]]
    return jsonify({"status": "success", "questions": qs, "engine": engine})


@app.route("/api/incident/<incident_id>/details", methods=["POST"])
def api_incident_details(incident_id):
    """Caller answers and/or injury-scan result -> rebuilds the responder handover note. Needs the incident's private token."""
    d = request.get_json(force=True, silent=True) or {}
    inc = dispatcher_state.get(incident_id)
    if not inc or not secrets.compare_digest(str(d.get("token", "")).encode(), inc["_share"].encode()):
        return jsonify({"status": "error", "message": "Not allowed"}), 403
    if inc["status"] in DONE:
        return jsonify({"status": "error", "message": "This case is already closed."}), 409
    if isinstance(d.get("answers"), list):
        inc["details"] = [{"q": str(x.get("q", ""))[:160], "a": str(x.get("a", ""))[:200]} for x in d["answers"][:6]
                          if isinstance(x, dict) and str(x.get("a", "")).strip()]
    if d.get("photo") and inc["station_type"] == "hospital":
        inc["photo"] = clean_photo(d["photo"])
    refresh_handover(inc)
    return jsonify({"status": "success", "handover": inc["handover"]})


# ---------------- FEEDBACK (hospitals, police stations, fire stations) ----------------
@app.route("/api/feedback", methods=["POST"])
def api_feedback_post():
    d = request.get_json(force=True, silent=True) or {}
    sid, stype = str(d.get("station_id", "")).strip()[:60], d.get("station_type")
    try:
        rating = int(d.get("rating"))
        assert 1 <= rating <= 5
    except (TypeError, ValueError, AssertionError):
        return jsonify({"status": "error", "message": "Choose a rating from 1 to 5 stars."}), 400
    if not sid or stype not in FB_TYPES:
        return jsonify({"status": "error", "message": "Unknown facility."}), 400
    user, now = current_user(), time.time()
    uid = user["email"] if user else None
    with _fb_lock:
        k = (request.remote_addr, sid)
        if now - _fb_recent.get(k, 0) < 30:
            return jsonify({"status": "error", "message": "Please wait a few seconds before sending another review."}), 429
        if len(_fb_recent) > 5000:
            _fb_recent.clear()
        _fb_recent[k] = now
        db = _load_json("feedback.json")
        ent = db.setdefault(sid, {"name": str(d.get("station_name") or "")[:120], "type": stype, "reviews": []})
        if uid:   # one review per signed-in user and facility: a new one replaces the old one
            ent["reviews"] = [r for r in ent["reviews"] if r.get("uid") != uid]
        ent["reviews"].append({"rating": rating, "comment": re.sub(r"\s+", " ", str(d.get("comment") or "")).strip()[:500], "ts": now, "uid": uid,
                               "name": ((user or {}).get("full_name") or "Guest").split(" ")[0][:30]})
        ent["reviews"] = ent["reviews"][-200:]
        with open(os.path.join(_HERE, "feedback.json"), "w", encoding="utf-8") as f:
            json.dump(db, f, ensure_ascii=False, indent=1)
        stats = _fb_stats(ent["reviews"])
    return jsonify({"status": "success", **stats})


@app.route("/api/feedback/<sid>")
def api_feedback_get(sid):
    revs = (_load_json("feedback.json").get(sid) or {}).get("reviews", [])
    return jsonify({"status": "success", **_fb_stats(revs),
                    "reviews": [{k: r.get(k) for k in ("rating", "comment", "name", "ts")} for r in reversed(revs[-50:])]})


@app.route("/api/feedback-summary")
def api_feedback_summary():
    db, out = _load_json("feedback.json"), {}
    for sid in [x for x in request.args.get("ids", "").split(",") if x][:60]:
        st = _fb_stats((db.get(sid) or {}).get("reviews", []))
        out[sid] = {"avg": st["avg"], "count": st["count"]}
    return jsonify({"status": "success", "ratings": out})


@app.route("/api/sms", methods=["POST"])
def api_sms():
    """Optional server-side SMS via Twilio (env TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM). Otherwise the browser opens the phone's SMS app."""
    d = request.get_json(force=True, silent=True) or {}
    to, body = _digits(d.get("to")), str(d.get("body") or "")[:600]
    sid, tok, frm = os.environ.get("TWILIO_SID"), os.environ.get("TWILIO_TOKEN"), os.environ.get("TWILIO_FROM")
    if not to:
        return jsonify({"status": "error", "message": "Enter a phone number."}), 400
    if not (sid and tok and frm):
        return jsonify({"status": "error", "message": "Server SMS is not configured (set TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM). Use 'Open SMS app' instead."}), 503
    try:
        r = requests.post(f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json", data={"To": to, "From": frm, "Body": body}, auth=(sid, tok), timeout=10)
        return jsonify({"status": "success" if r.status_code < 300 else "error", "message": "SMS sent ✔" if r.status_code < 300 else r.text[:150]})
    except Exception as e:
        return jsonify({"status": "error", "message": f"SMS failed: {e}"}), 502


ASSIST_SYSTEM = """You are RapidAid's first-aid and emergency assistant. Be concise (under 150 words), calm and practical, using short numbered steps.
If the situation could be life-threatening, FIRST tell the user to tap the red SOS button or call the local emergency number.
Give general first-aid and safety guidance; do not diagnose with certainty and do not give prescription drug doses. Suggest seeing a doctor when appropriate.
Reply in the same language the user writes in."""


@app.route("/api/ask", methods=["POST"])
def api_ask():
    d = request.get_json(force=True, silent=True) or {}
    msg = (d.get("message") or "").strip()[:1500]
    if not msg:
        return jsonify({"status": "error", "message": "Empty message"}), 400
    key = api_key()
    if not key:
        return jsonify({"status": "error", "message": "The AI assistant needs a Gemini API key (add it in Settings)."}), 503
    hist = "\n".join(f"{'User' if h.get('role') == 'user' else 'Assistant'}: {str(h.get('text', ''))[:600]}" for h in (d.get("history") or [])[-8:])
    ctx = f"Context: {d['context']}\n" if d.get("context") else ""
    text = gemini_call(f"{ctx}{hist}\nUser: {msg}\nAssistant:", key, ASSIST_SYSTEM)
    if not text:
        return jsonify({"status": "error", "message": f"AI unavailable: {LAST_AI_ERROR or 'try again'}"}), 502
    t = analyze_emergency_text(msg, key, None, current_user())
    return jsonify({"status": "success", "response": text.strip(), "engine": "Gemini AI", "emergency": t["decision"] == "DISPATCH" and t["severity"] == "RED"})


@app.route("/api/transcribe", methods=["POST"])
def api_transcribe():
    """Auto language detection: Gemini transcribes speech in any language and returns the language code."""
    key = api_key()
    f = request.files.get("audio")
    if not key or not HAS_GENAI:
        return jsonify({"status": "error", "message": "Auto-detect needs a Gemini API key and `pip install google-genai`."}), 503
    if not f:
        return jsonify({"status": "error", "message": "No audio received"}), 400
    mime = (f.mimetype or "audio/webm").split(";")[0]
    raw = gemini_call([types.Part.from_bytes(data=f.read(), mime_type=mime),
                       'Transcribe this emergency call exactly as spoken, in the original language/script. Return ONLY JSON: {"transcript":"...","language":"ISO code","english":"English translation"}'],
                      key, None, True)
    j = parse_json(raw)
    if not isinstance(j, dict) or not j.get("transcript"):
        return jsonify({"status": "error", "message": "Could not understand the audio. Try again or type."}), 422
    return jsonify({"status": "success", **{k: j.get(k, "") for k in ("transcript", "language", "english")}})


@app.route("/api/config/gemini-key", methods=["POST"])
def api_set_gemini_key():
    key = ((request.get_json(force=True, silent=True) or {}).get("key") or "").strip()
    if not key:
        return jsonify({"status": "error", "message": "Key cannot be empty"}), 400
    if not HOSTED:   # online, a visitor's key stays in their own browser and is never shared with other visitors
        os.environ["GEMINI_API_KEY"] = key
    return jsonify({"status": "success", "message": "Gemini API key configured."})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    def scheduler_loop():  # promotes queued cases (highest priority first) as units become free
        while True:
            try:
                dispatcher_state.assign_queued()
            except Exception as e:
                print(f"[scheduler] {e}")
            time.sleep(2)
    threading.Thread(target=scheduler_loop, daemon=True).start()
    print("[build: multi-provider v5]")
    print(f"RapidAid starting on http://localhost:{port} ...  Admin password: {ADMIN_PIN} (set ADMIN_PIN to change)")
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
