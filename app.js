/**
 * RapidAid frontend: voice/NLP triage, dispatch, live unit tracking (SSE),
 * real station map (Leaflet + OSM data), injury scan, first-aid chat, CAD portal.
 */

const AppState = {
  currentView: 'view-sos',
  userCoords: [28.6139, 77.2090],
  activeDispatch: null, dispatches: {}, layers: {}, sources: {}, watchers: {}, rendered: {}, arrivedFor: {},
  nearbyStations: { hospitals: [], police: [], fire: [] },
  activeStationFilter: 'all',
  map: null, stationLayer: null, dispatchLayer: null, userMarker: null, unitMarker: null,
  trackSource: null, watchId: null, lastStationFetch: null, vitalsTimer: null, mediaRecorder: null, voiceNote: '',
  hist: { scan: [], assistant: [], sos: [] }, profile: null, follow: false, accuracy: 0, stationSig: '', watchTimer: null, englishText: '', transcript: '', incidents: [],
  speechRecognition: null, isRecording: false, latestAnalysis: null
};

const CITY_PRESETS = {
  chennai: [13.0827, 80.2707], delhi: [28.6139, 77.2090], mumbai: [19.0760, 72.8777],
  bangalore: [12.9716, 77.5946], newyork: [40.7128, -74.0060], london: [51.5074, -0.1278]
};

const STYLE = {
  hospital: { icon: 'H', color: '#ef4444', key: 'hospitals' },
  police_station: { icon: 'P', color: '#3b82f6', key: 'police' },
  fire_station: { icon: 'F', color: '#f59e0b', key: 'fire' }
};

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = id => document.getElementById(id);
const USER_SVG = `<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="8" r="4"/></svg>`;
const AGENCY_NAME = { medical: 'Ambulance', police: 'Police', fire: 'Fire & Rescue' };
const geminiKey = () => localStorage.getItem('gemini_api_key') || '';
const authHeader = () => (localStorage.getItem('rapidaid_token') ? { 'X-Auth-Token': localStorage.getItem('rapidaid_token') } : {});
const jsonHeaders = () => ({ 'Content-Type': 'application/json', ...authHeader(), ...(geminiKey() ? { 'X-Gemini-Key': geminiKey() } : {}) });
const api = async (path, body) => (await fetch(path, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) })).json();

// ============== INIT ==============
document.addEventListener('DOMContentLoaded', () => {
  setTheme(localStorage.getItem('theme') || 'dark');
  initGeolocation();
  initSpeechRecognition();
  initDropzone();
  renderQuickNav();
  renderCases('');
  refreshSms();
  renderAdminShell();
  initAuth();
  loadCadIncidents();
  setInterval(loadCadIncidents, 4000);
});

function switchView(viewId) {
  if (viewId === 'view-assistant') { toggleAssistant(true); return; }
  $('home-btn')?.classList.toggle('hidden', viewId === 'view-sos');
  AppState.currentView = viewId;
  document.querySelectorAll('.view-panel').forEach(el => el.classList.add('hidden'));
  $(viewId)?.classList.remove('hidden');
  const ids = { 'view-sos': 'nav-sos', 'view-map': 'nav-map', 'view-firstaid': 'nav-firstaid', 'view-assistant': 'nav-assistant', 'view-admin': 'nav-admin' };
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  $(ids[viewId])?.classList.add('active');
  document.querySelectorAll('.nav-mobile-btn').forEach(b => b.classList.toggle('active', b.dataset.view === viewId));
  if (viewId === 'view-map') {
    initOrRefreshMap();
    setTimeout(() => AppState.map && AppState.map.invalidateSize(), 150);
  }
  if (viewId === 'view-admin') renderAdminShell();
}

// ============== GEOLOCATION ==============
function initGeolocation() {
  const gpsText = $('header-gps-text');
  if (!('geolocation' in navigator)) { gpsText.textContent = 'No GPS: use Set my location on the map'; loadNearbyStations(); return; }
  gpsText.textContent = 'GPS: Acquiring...';
  let first = true;
  AppState.watchId = navigator.geolocation.watchPosition(pos => {
    const c = [pos.coords.latitude, pos.coords.longitude], acc = Math.round(pos.coords.accuracy);
    AppState.userCoords = c; AppState.accuracy = acc;
    gpsText.textContent = `GPS: ${c[0].toFixed(4)}, ${c[1].toFixed(4)} (±${acc} m${acc > 3000 ? ', approximate' : ''})`;
    AppState.userMarker?.setLatLng(c); AppState.accCircle?.setLatLng(c).setRadius(acc);
    if (first && AppState.map && !AppState.activeDispatch) AppState.map.setView(c, 15);
    if (first || !AppState.lastStationFetch || distKm(AppState.lastStationFetch, c) > 0.3) loadNearbyStations();
    first = false;
  }, () => { gpsText.textContent = 'GPS blocked: default location. Use Set my location on the map'; loadNearbyStations(); },
  { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
}

function stopGeolocationWatch() {
  if (AppState.watchId !== null) { navigator.geolocation.clearWatch(AppState.watchId); AppState.watchId = null; }
}

function applyCoords(c, label) {
  stopGeolocationWatch();
  AppState.userCoords = c;
  $('header-gps-text').textContent = `${label}: ${c[0].toFixed(4)}, ${c[1].toFixed(4)}`;
  AppState.userMarker?.setLatLng(c); AppState.accCircle?.setLatLng(c).setRadius(0);
  AppState.map?.setView(c, 15);
  loadNearbyStations();
  if (AppState.map) $('map-tracking-status').textContent = 'Location updated. Nearby facilities refreshed.';
}

function applyCityPreset(key) {
  if (key === 'current') { initGeolocation(); return; }
  if (CITY_PRESETS[key]) applyCoords(CITY_PRESETS[key], `City ${key.toUpperCase()}`);
}

function distKm(a, b) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ============== REASON MODAL + VOICE ==============
function openReasonModal() {
  $('reason-modal').classList.remove('hidden');
  $('emergency-reason-input').value = '';
  $('live-triage-box').classList.add('hidden');
  $('triage-outcome-box').classList.add('hidden');
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignore */ }
}

function closeReasonModal() {
  $('reason-modal').classList.add('hidden');
  stopVoiceRecording();
}

const VOICE_ERRORS = {
  'not-allowed': 'Microphone blocked. Click the lock icon in the address bar, set Microphone to Allow, then reload.',
  'service-not-allowed': 'Microphone blocked. Click the lock icon in the address bar, set Microphone to Allow, then reload.',
  'no-speech': 'No speech heard. Tap the mic and speak right away, or type below.',
  'audio-capture': 'No microphone found. Plug in a mic or type below.',
  'network': 'Voice service needs internet (Chrome sends audio to Google). Check your connection or type below.',
  'language-not-supported': 'This language is not supported here. Pick another language or type below.'
};

function setListening(on, text) {
  $('voice-waveform').classList.toggle('hidden', !on);
  $('mic-record-btn').classList.toggle('animate-pulse', on);
  if (text) $('voice-status-text').textContent = text;
}

function initSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const rec = new SR();
  rec.continuous = false;
  rec.interimResults = true;
  rec.onstart = () => { AppState.isRecording = true; AppState.voiceGotResult = false; AppState.voiceError = null; setListening(true, `Listening... speak clearly now. ${AppState.voiceNote}`); };
  rec.onresult = ev => {
    let t = '';
    for (let i = ev.resultIndex; i < ev.results.length; ++i) t += ev.results[i][0].transcript;
    AppState.voiceGotResult = true;
    $('emergency-reason-input').value = t;
    liveTriagePreview();
  };
  rec.onerror = ev => { AppState.voiceError = ev.error; };
  rec.onend = () => {
    AppState.isRecording = false;
    setListening(false, AppState.voiceError ? (VOICE_ERRORS[AppState.voiceError] || `Voice error: ${AppState.voiceError}. Type below.`)
      : AppState.voiceGotResult ? 'Voice captured. Review or edit the text below.' : VOICE_ERRORS['no-speech']);
    liveTriagePreview();
  };
  AppState.speechRecognition = rec;
}

function startWebSpeech(lang) {
  if (!AppState.speechRecognition) { alert('Voice recognition needs Google Chrome or Microsoft Edge. Please type instead.'); return; }
  AppState.speechRecognition.lang = lang;
  try { AppState.speechRecognition.start(); } catch (e) { console.warn(e); }
}

// Auto language: record audio, Gemini transcribes any language and returns its language code
async function startAutoRecording() {
  if (!geminiKey()) {
    AppState.voiceNote = '(Auto-detect needs a Gemini key in Settings; using your browser language.)';
    return startWebSpeech(navigator.language || 'en-US');
  }
  AppState.voiceNote = '';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [], mr = new MediaRecorder(stream);
    mr.ondataavailable = e => chunks.push(e.data);
    mr.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      setListening(false, 'Understanding your voice...');
      const fd = new FormData();
      fd.append('audio', new Blob(chunks, { type: mr.mimeType || 'audio/webm' }), 'voice.webm');
      try {
        const d = await (await fetch('/api/transcribe', { method: 'POST', headers: { 'X-Gemini-Key': geminiKey() }, body: fd })).json();
        if (d.status !== 'success') throw new Error(d.message);
        $('emergency-reason-input').value = d.transcript;
        AppState.transcript = d.transcript; AppState.englishText = d.english || '';
        setListening(false, `Detected language: ${d.language || '?'}${d.english && d.english !== d.transcript ? ` • "${d.english}"` : ''}`);
        liveTriagePreview();
      } catch (e) { setListening(false, `Could not transcribe: ${e.message}. Type below.`); }
    };
    mr.start();
    AppState.mediaRecorder = mr;
    setListening(true, 'Listening in any language... tap the mic again when done.');
    setTimeout(() => mr.state === 'recording' && mr.stop(), 12000);
  } catch (e) { setListening(false, VOICE_ERRORS['not-allowed']); }
}

function toggleVoiceRecording() {
  if (AppState.isRecording || AppState.mediaRecorder?.state === 'recording') { stopVoiceRecording(); return; }
  const lang = $('voice-lang-select').value;
  if (lang === 'auto') startAutoRecording(); else { AppState.voiceNote = ''; startWebSpeech(lang); }
}

function stopVoiceRecording() {
  try { AppState.speechRecognition?.stop(); } catch (e) { /* idle */ }
  if (AppState.mediaRecorder?.state === 'recording') AppState.mediaRecorder.stop();
}

// ============== LIVE TRIAGE PREVIEW ==============
let triageTimer = null;
function liveTriagePreview() {
  clearTimeout(triageTimer);
  triageTimer = setTimeout(async () => {
    const text = $('emergency-reason-input').value.trim();
    $('triage-outcome-box').classList.add('hidden');
    if (text.length < 3) { $('live-triage-box').classList.add('hidden'); return; }
    try { renderTriagePreview((await api('/api/triage', { text, english_text: text === AppState.transcript ? AppState.englishText : '' })).triage); } catch (e) { console.error(e); }
  }, 1500);   // wait until typing stops: fewer API calls
}

function renderTriagePreview(t) {
  const box = $('live-triage-box'), warn = t.ai_error ? `<p class="text-amber-400">AI unavailable (${esc(t.ai_error)}). Pick the emergency type below.</p>` : '';
  box.classList.remove('hidden');
  AppState.lastTriage = t;
  if (!t.is_emergency) {
    $('sos-ai-box').classList.add('hidden');
    box.innerHTML = `<div class="text-amber-300 font-semibold">${t.decision === 'CLARIFY' ? 'Could not classify yet' : 'No emergency detected'} - no signal will be sent</div><p class="text-slate-400">${esc(t.message)}</p>${warn}`;
    return;
  }
  const SEV = { RED: 'bg-red-950 text-red-400 border-red-800', YELLOW: 'bg-amber-950 text-amber-400 border-amber-800', GREEN: 'bg-emerald-950 text-emerald-400 border-emerald-800' };
  const also = (t.also_alert || []).length ? `<p class="text-amber-300">Also alerting: ${t.also_alert.map(a => AGENCY_NAME[a]).join(', ')}</p>` : '';
  box.innerHTML = `
    <div class="flex items-center justify-between gap-2"><span class="font-bold text-slate-100">${esc(t.triage_category)}</span>
      <span class="px-2 py-0.5 rounded font-mono font-bold text-[10px] border ${SEV[t.severity]}">CODE ${t.severity} • P${t.priority}</span></div>
    <p class="text-slate-300">${t.decision === 'DISPATCH' ? `Will dispatch ${esc(t.vehicle_type)} from the ${esc(t.station_label.toLowerCase())}` : 'Minor / past issue: advice only, no unit will be dispatched'}</p>
    ${also}${(t.reasons || []).map(r => `<p class="text-slate-400">• ${esc(r)}</p>`).join('')}${warn}
    <p class="text-[10px] text-slate-500">Language: ${esc(t.detected_language)} • ${esc(t.engine)} • confidence ${Math.round((t.confidence || 0) * 100)}%</p>`;
  $('sos-ai-box').classList.remove('hidden');
  AppState.hist.sos = [];
  $('sos-ai-out').innerHTML = `<b>While help is arranged:</b> ${esc(t.first_step)}`;
}

async function sosAsk() {
  const el = $('sos-ai-input'), q = el.value.trim();
  if (!q) return;
  el.value = '';
  const out = $('sos-ai-out');
  out.innerHTML += `\n<b>You:</b> ${esc(q)}\n<span class="text-slate-500">Thinking...</span>`;
  try {
    const d = await api('/api/ask', { message: q, history: AppState.hist.sos.slice(-6), context: `Active SOS: "${$('emergency-reason-input').value}" - ${AppState.lastTriage?.triage_category || ''} (${AppState.lastTriage?.severity || ''})` });
    AppState.hist.sos.push({ role: 'user', text: q }, { role: 'bot', text: d.response });
    out.innerHTML = out.innerHTML.replace(/<span class="text-slate-500">Thinking...<\/span>$/, `<b>AI:</b> ${fmt(d.response)}`);
  } catch (e) { out.innerHTML += '\nAI offline: keep the patient calm and still, and wait for responders.'; }
  out.scrollTop = out.scrollHeight;
}

function showTriageOutcome(t) {
  $('live-triage-box').classList.add('hidden');
  const box = $('triage-outcome-box');
  box.classList.remove('hidden');
  const picks = [['medical', 'Medical'], ['police', 'Police'], ['fire', 'Fire'], ['traffic_accident', 'Road crash']];
  const btn = (c, l, cls) => `<button onclick="confirmDispatchAndRedirect({force:'${c}'})" class="px-3 py-1.5 rounded ${cls}">${l}</button>`;
  box.innerHTML = `<div class="p-3 rounded-lg bg-amber-950/40 border border-amber-800/60 text-xs space-y-2">
    <p class="font-bold text-amber-300">${t.decision === 'ADVISE' ? 'Minor issue - no dispatch' : 'No signal sent'}</p>
    <p class="text-slate-300">${esc(t.message)}</p>
    ${t.decision === 'ADVISE' && t.first_step ? `<p class="text-emerald-300">What to do now: ${esc(t.first_step)}</p>` : ''}
    <div class="flex flex-wrap gap-2 pt-1">${t.decision === 'ADVISE'
      ? btn(t.category, 'Send help anyway', 'bg-red-600 hover:bg-red-500 text-white font-bold')
      : picks.map(([c, l]) => btn(c, l, 'bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100')).join('')}</div></div>`;
}

function setReasonAndDispatch(text, force) { $('emergency-reason-input').value = text; confirmDispatchAndRedirect({ force }); }   // chosen reason = known category, skip AI triage
function triggerQuickSOS(text, force) { $('emergency-reason-input').value = text; confirmDispatchAndRedirect({ force }); }

// ============== DISPATCH ==============
// Flow: triage first. Only a confirmed emergency (decision DISPATCH) sends a unit.
async function confirmDispatchAndRedirect(opts = {}) {
  const text = $('emergency-reason-input').value.trim();
  if (!opts.force && !text) {
    showTriageOutcome({ decision: 'CLARIFY', message: 'Describe what is happening, tap a quick reason, or choose the emergency type below. No signal was sent.' });
    return;
  }
  let t;
  try { t = (await api('/api/triage', { text, force_category: opts.force || null, english_text: text === AppState.transcript ? AppState.englishText : '' })).triage; }
  catch (e) { alert('Cannot reach the RapidAid server. Run python server.py. In a real emergency call 112.'); return; }
  if (t.decision !== 'DISPATCH') { showTriageOutcome(t); return; }
  closeReasonModal();
  try {
    const d = await api('/api/dispatch', { triage: t, lat: AppState.userCoords[0], lon: AppState.userCoords[1], station_id: opts.stationId || null, photo: photoBrief() });
    if (d.status !== 'success') throw new Error(d.message || 'dispatch failed');
    d.dispatches.forEach(x => { AppState.dispatches[x.id] = x; if (x.status === 'QUEUED' || !x.route_coords) watchIncident(x.id); });   // every needed agency is dispatched at the same time
    AppState.activeDispatch = d.dispatches[0];
    updateDispatchBanner();
    refreshSms();   // SMS text now contains the tracking link(s)
    askFollowUps(d.dispatches, text, t);   // help is already dispatched; this only enriches the handover note
    switchView('view-map');
    loadCadIncidents();
  } catch (err) { console.error(err); alert(`Dispatch failed: ${err.message}. In a life-threatening emergency call 112 now.`); }
}

// Queued cases wait for a free unit (highest priority first); poll until a unit is assigned
function watchIncident(id) {   // queued cases wait for a free unit; poll until one is assigned
  clearInterval(AppState.watchers[id]);
  AppState.watchers[id] = setInterval(async () => {
    try {
      const inc = (await (await fetch(`/api/incident/${id}`)).json()).incident;
      if (!inc) return;
      AppState.dispatches[id] = { ...inc, share_url: AppState.dispatches[id]?.share_url };   // keep the family link
      const over = ['CANCELLED', 'RESOLVED', 'CLOSED'].includes(inc.status);
      if (over) { clearInterval(AppState.watchers[id]); $('map-tracking-status').textContent = `${inc.triage_category}: case ${inc.status.toLowerCase()}.`; }
      updateDispatchBanner();
      if (!over && inc.status !== 'QUEUED' && inc.route_coords?.length) { clearInterval(AppState.watchers[id]); initOrRefreshMap(); }
    } catch (e) { /* retry */ }
  }, 2000);
}

async function cancelDispatch() {
  const list = dispatchList();
  if (!list.length || !confirm('Cancel all emergency requests?')) return;
  await Promise.all(list.map(d => fetch(`/api/incident/${d.id}/cancel`, { method: 'POST' })));
  Object.values(AppState.watchers).forEach(clearInterval);
  closeTracking();
  Object.values(AppState.layers).forEach(g => g.remove());
  Object.assign(AppState, { dispatches: {}, layers: {}, rendered: {}, watchers: {}, activeDispatch: null });
  updateDispatchBanner();
  loadCadIncidents();
  switchView('view-sos');
}

function dispatchList() { return Object.values(AppState.dispatches); }
function closeTrack(id) { AppState.sources[id]?.close(); delete AppState.sources[id]; }

function updateDispatchBanner() {
  const list = dispatchList();
  $('active-dispatch-banner').classList.toggle('hidden', !list.length);
  $('dispatch-cards').innerHTML = list.map(dispatchCard).join('');
}

function dispatchCard(d) {   // one card per dispatched unit (ambulance / police / fire run side by side)
  const st = STYLE[d.station_type] || STYLE.hospital, queued = d.status === 'QUEUED', over = ['CANCELLED', 'RESOLVED', 'CLOSED'].includes(d.status), r = d.responder;
  const border = { police_station: 'border-blue-500/40', fire_station: 'border-amber-500/40', hospital: 'border-red-500/40' }[d.station_type];
  const tel = x => esc(String(x || '').replace(/[^\d+]/g, ''));
  return `<div class="bg-slate-900 border ${border} rounded-xl p-3 space-y-1 text-xs">
    <div class="flex items-center justify-between gap-2"><b class="text-white text-sm">${queued ? `Waiting for ${esc(d.vehicle_type)}` : esc(d.assigned_unit)}</b>
      <span class="px-2 py-0.5 rounded border text-[10px] font-bold ${PCOL[d.priority] || ''}">P${d.priority}</span></div>
    <p class="text-slate-400">${esc(d.triage_category)} • ${queued ? `Queued #${d.queue_pos ?? '?'} (about ${d.est_wait_min ?? '?'} min)` : over && !d.route_coords ? esc(d.route_note || 'No unit available') : `from ${esc(d.station_name)}`}</p>
    <p class="text-sky-300">${esc(d.vehicle_type)}${d.vehicle_features ? ` • ${esc(d.vehicle_features)}` : ''}</p>
    ${d.route_note && !queued && d.route_coords ? `<p class="text-teal-300">${esc(d.route_note)}</p>` : ''}
    ${d.first_step ? `<p class="text-emerald-300">While you wait: ${esc(d.first_step)}</p>` : ''}
    ${r ? `<p class="text-slate-300">${esc(r.rank)} ${esc(r.name)} • Badge ${esc(r.badge_id)} • <a class="underline text-emerald-300" href="tel:${tel(r.phone)}">${esc(r.phone)}</a></p>` : ''}
    ${cardExtras(d)}
    <div class="flex items-center justify-between gap-2 pt-1"><span>DIST <b id="dist-${d.id}" class="font-mono text-slate-100">${d._dist ?? (queued || !d.distance_km ? '--' : `${d.distance_km} km`)}</b></span>
      <span>ETA <b id="eta-${d.id}" class="font-mono text-emerald-400">${d._eta ?? (queued ? 'QUEUED' : d.eta_minutes ? `${d.eta_minutes} MINS` : '--')}</b></span>
      ${r ? `<button onclick="showAttendee('${d.id}')" class="px-2 py-1 rounded bg-slate-800 border border-slate-700">Attendee</button>` : ''}</div></div>`;
}

function fitAll() {
  let b = null;
  Object.values(AppState.layers).forEach(g => { const gb = g.getBounds(); if (gb.isValid()) b = b ? b.extend(gb) : gb; });
  if (b) AppState.map.fitBounds(b, { padding: [50, 50] });
}

// ============== QUICK NAVIGATION (SOS page) ==============
const QUICK_NAV = [['Call 112', "location.href='tel:112'"], ['Share location', 'shareLocation()'], ['Send SMS', 'openSms()'],
  ['Live map', "switchView('view-map')"], ['Nearest hospital', "focusFacility('hospitals')"], ['Scan injury', "switchView('view-firstaid')"]];
const HELPLINES = [['112', 'All'], ['100', 'Police'], ['108', 'Ambulance'], ['101', 'Fire']];

function renderQuickNav() {
  $('sos-quick-nav').innerHTML = QUICK_NAV.map(([l, f]) => `<button onclick="closeReasonModal(); ${f}" class="px-3 py-1.5 rounded-full border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 transition">${l}</button>`).join('');
  $('helpline-row').innerHTML = HELPLINES.map(([n, l]) => `<a href="tel:${n}" class="px-2.5 py-1 rounded-full bg-slate-900 border border-slate-700 text-slate-300 hover:text-white">${n} <span class="text-slate-500">${l}</span></a>`).join('');
}

const trackLinks = () => dispatchList().filter(d => d.share_url && !['CANCELLED', 'RESOLVED', 'CLOSED'].includes(d.status))
  .map(d => `Live tracking (${AGENCY_NAME[d.category] || d.agency}): ${d.share_url}`).join('\n');
const locText = () => `I need help. My location: https://maps.google.com/?q=${AppState.userCoords[0]},${AppState.userCoords[1]}${trackLinks() ? `\n${trackLinks()}` : ''}`;
function shareTracking() {   // family link(s): native share sheet, else WhatsApp
  const links = trackLinks();
  if (!links) { alert('No tracking link yet. Send an SOS first.'); return; }
  const text = `I have called for emergency help. Follow the responders live:\n${links}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
}
function shareLocation() { if (navigator.share) navigator.share({ text: locText() }).catch(() => {}); else window.open(`https://wa.me/?text=${encodeURIComponent(locText())}`, '_blank'); }
function notifyContact() {
  const ph = (AppState.profile?.emergency_contact_phone || '').replace(/[^\d+]/g, '');
  if (!ph) { alert('Add an emergency contact in your profile first.'); openAuth(AppState.profile ? 'edit' : 'register'); return; }
  window.open(`https://wa.me/${ph.replace('+', '')}?text=${encodeURIComponent(locText())}`, '_blank');
}
function focusFacility(cat) {
  switchView('view-map'); filterStationsTab(cat);
  const s = (AppState.nearbyStations[cat] || [])[0];
  if (s) setTimeout(() => focusStation(s.id), 300);
}

// ============== LOGIN / PROFILE ==============
const FIELDS = [['username', 'Username', 'text', 1], ['full_name', 'Full name', 'text', 1], ['age', 'Age', 'number', 1], ['email', 'Email ID', 'email', 1], ['phone', 'Phone number', 'tel', 1],
  ['blood_group', 'Blood group', 'select', 0], ['conditions', 'Medical conditions (optional)', 'text', 0], ['allergies', 'Allergies (optional)', 'text', 0],
  ['address', 'Home address (optional)', 'text', 0], ['emergency_contact_name', 'Emergency contact name', 'text', 0], ['emergency_contact_phone', 'Emergency contact phone', 'tel', 0]];

function setProfile(p) {
  AppState.profile = p;
  $('user-chip').innerHTML = p ? esc((p.username || '?')[0].toUpperCase()) : USER_SVG;
  refreshSms();
}

function openAuth(mode) {
  const p = AppState.profile || {}, edit = mode === 'edit', login = mode === 'login';
  const cls = 'mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-red-500';
  const field = ([k, l, t, req]) => `<label class="block text-xs text-slate-300 ${['conditions', 'allergies', 'address'].includes(k) ? 'sm:col-span-2' : ''}">${l}${req ? ' *' : ''}` + (t === 'select'
    ? `<select id="f-${k}" class="${cls}">${['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map(b => `<option ${p[k] === b ? 'selected' : ''}>${b}</option>`).join('')}</select>`
    : `<input id="f-${k}" type="${t}" value="${esc(p[k] ?? '')}" ${edit && k === 'email' ? 'readonly' : ''} class="${cls}">`) + '</label>';
  const tab = (m, l) => `<button onclick="openAuth('${m}')" class="flex-1 py-1.5 rounded-lg text-xs font-bold ${mode === m ? 'bg-red-600 text-white' : 'text-slate-400'}">${l}</button>`;
  $('auth-box').innerHTML = `
    <h2 class="text-xl font-extrabold text-white">${edit ? 'My profile' : login ? 'Sign in' : 'Create your profile'}</h2>
    <p class="text-xs text-slate-400">${edit ? 'Responders see your age, blood group and conditions to help you faster.' : 'Your details are shared with responders only when you send an SOS.'}</p>
    ${edit ? '' : `<div class="flex gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">${tab('register', 'Create profile')}${tab('login', 'Sign in')}</div>`}
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${(login ? FIELDS.filter(f => ['email', 'phone'].includes(f[0])) : FIELDS).map(field).join('')}</div>
    <p id="auth-msg" class="text-xs text-red-400 min-h-[1rem]"></p>
    <div class="flex flex-wrap gap-2 justify-end">
      ${edit ? '<button onclick="logout()" class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-red-900 border border-slate-700 text-xs text-slate-200">Log out</button><button onclick="closeAuth()" class="px-4 py-2 text-xs text-slate-400">Close</button>'
        : '<button onclick="closeAuth(true)" class="px-4 py-2 text-xs text-slate-400 hover:text-white">Skip for now (guest)</button>'}
      <button onclick="submitAuth('${mode}')" class="px-5 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-medium text-white">${edit ? 'Save' : login ? 'Sign in' : 'Create & continue'}</button>
    </div>`;
  $('auth-modal').classList.remove('hidden');
}

function closeAuth(guest) { if (guest) sessionStorage.setItem('rapidaid_guest', '1'); $('auth-modal').classList.add('hidden'); }

async function submitAuth(mode) {
  const body = {};
  FIELDS.forEach(([k]) => { const el = $(`f-${k}`); if (el) body[k] = el.value.trim(); });
  try {
    const d = await (await fetch(mode === 'login' ? '/api/auth/login' : mode === 'edit' ? '/api/auth/profile' : '/api/auth/register',
      { method: mode === 'edit' ? 'PUT' : 'POST', headers: jsonHeaders(), body: JSON.stringify(body) })).json();
    if (d.status !== 'success') { $('auth-msg').textContent = d.message; return; }
    if (d.token) localStorage.setItem('rapidaid_token', d.token);
    setProfile(d.profile);
    closeAuth();
  } catch (e) { $('auth-msg').textContent = 'Cannot reach the server. Is python server.py running?'; }
}

function logout() {
  localStorage.removeItem('rapidaid_token');
  sessionStorage.removeItem('rapidaid_guest');
  setProfile(null);
  openAuth('login');
}

async function initAuth() {
  try {
    if (localStorage.getItem('rapidaid_token')) {
      const d = await (await fetch('/api/auth/me', { headers: authHeader() })).json();
      if (d.status === 'success') { setProfile(d.profile); return; }
      localStorage.removeItem('rapidaid_token');
    }
  } catch (e) { /* offline */ }
  if (!sessionStorage.getItem('rapidaid_guest')) openAuth('register');
}

// ============== MAP + LIVE TRACKING ==============
const OSM = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
const mapNote = t => { $('map-tracking-status').textContent = t; };

const TILES = {
  Dark: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png', { className: 'dark-tiles', attribution: '© OpenStreetMap contributors' }],
  Street: [OSM, { attribution: '© OpenStreetMap contributors' }],
  Satellite: [`${ESRI}World_Imagery/MapServer/tile/{z}/{y}/{x}`, { attribution: 'Tiles © Esri' }]
};
function tiles(name) {   // lazy tile layer; 6 failed tiles in a row -> automatic backup provider
  const [url, o] = TILES[name];
  const layer = L.tileLayer(url, { maxZoom: 19, keepBuffer: 4, updateWhenIdle: false, ...o });
  let errs = 0;
  layer.on('tileload', () => { errs = 0; });
  layer.on('tileerror', () => {
    const m = AppState.map;
    if (++errs !== 6 || !m || !m.hasLayer(layer) || name === 'Satellite') return;
    m.removeLayer(layer);
    tiles(name === 'Dark' ? 'Street' : 'Satellite').addTo(m);
    mapNote(`${name} tiles unreachable: switched to a backup map provider.`);
  });
  return layer;
}

function initOrRefreshMap() {
  const el = $('emergency-map');
  if (!AppState.map) {
    if (AppState.currentView !== 'view-map') return;
    if (!el.clientWidth || !el.clientHeight) { requestAnimationFrame(initOrRefreshMap); return; }   // wait until the panel has a real size
    const map = AppState.map = L.map(el, { preferCanvas: true, zoomSnap: 0.5, fadeAnimation: false, wheelDebounceTime: 40 }).setView(AppState.userCoords, 14);
    map.attributionControl.setPrefix(false);
    const base = { Dark: tiles('Dark'), Street: tiles('Street'), Satellite: tiles('Satellite') };
    (base[localStorage.getItem('map_style')] || (document.documentElement.classList.contains('light') ? base.Street : base.Dark)).addTo(map);
    L.control.layers(base, null, { position: 'topright' }).addTo(map);
    map.on('baselayerchange', e => localStorage.setItem('map_style', e.name));
    AppState.stationLayer = L.layerGroup().addTo(map);
    AppState.accCircle = L.circle(AppState.userCoords, { radius: AppState.accuracy || 0, color: '#38bdf8', weight: 1, fillOpacity: 0.08 }).addTo(map);
    AppState.userMarker = L.marker(AppState.userCoords, { icon: L.divIcon({ className: 'marker-user', iconSize: [20, 20], iconAnchor: [10, 10] }), zIndexOffset: 1000 })
      .addTo(map).bindPopup('<b>Your Location</b>');
    map.on('dragstart', () => { if (AppState.follow) toggleFollow(); });
    new ResizeObserver(() => map.invalidateSize()).observe(el);
    window.addEventListener('resize', () => map.invalidateSize());
    [150, 500, 1500].forEach(t => setTimeout(() => map.invalidateSize(), t));   // fixes grey / half-loaded tiles
    AppState.stationSig = '';
  } else AppState.map.invalidateSize();
  renderStationMarkers();
  dispatchList().forEach(d => { if (d.route_coords?.length && !AppState.rendered[d.id]) renderDispatchOnMap(d); });
}

function stationIcon(color, glyph, size = 28, border = 2) {
  return L.divIcon({ className: 'pin', iconSize: [size, size], iconAnchor: [size / 2, size / 2],
    html: `<div style="background:${color};width:${size}px;height:${size}px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:${Math.round(size / 2.4)}px;font-weight:700;color:#fff;border:${border}px solid #fff;box-shadow:0 0 10px rgba(0,0,0,.6)">${glyph}</div>` });
}

function renderStationMarkers() {   // only redraws when the station data actually changed
  if (!AppState.map) return;
  const all = Object.values(AppState.nearbyStations).flat(), sig = all.map(s => `${s.id}:${s.distance_km}`).join('|');
  if (sig === AppState.stationSig) return;
  AppState.stationSig = sig;
  AppState.stationLayer.clearLayers();
  const [la, lo] = AppState.userCoords;
  all.forEach(s => {
    const st = STYLE[s.type] || STYLE.hospital;
    L.marker([s.lat, s.lon], { icon: stationIcon(st.color, st.icon, s.type === 'hospital' ? 30 : 26) }).addTo(AppState.stationLayer).bindPopup(`
      <div class="text-xs"><strong class="block text-sm">${esc(s.name)}</strong><span class="text-slate-400 block">${esc(s.badge)}</span>
      <span class="text-emerald-400 font-bold block mt-1">${s.distance_km} km away (ETA ${s.eta_minutes}m)</span>
      <a href="tel:${esc(s.phone)}" class="inline-block mt-1 mr-1 px-2 py-1 bg-slate-800 rounded text-[10px]">Call: ${esc(s.phone)}</a>
      <a target="_blank" href="https://www.google.com/maps/dir/?api=1&origin=${la},${lo}&destination=${s.lat},${s.lon}" class="inline-block mt-1 px-2 py-1 bg-slate-800 rounded text-[10px]">Directions</a></div>`);
  });
}

function moveMarker(m, to, ms = 900) {   // glide between GPS ticks instead of jumping
  const from = m.getLatLng(), t0 = performance.now();
  cancelAnimationFrame(m._raf);
  const step = now => { const k = Math.min(1, (now - t0) / ms); m.setLatLng([from.lat + (to[0] - from.lat) * k, from.lng + (to[1] - from.lng) * k]); if (k < 1) m._raf = requestAnimationFrame(step); };
  m._raf = requestAnimationFrame(step);
}

function closeTracking() { Object.keys(AppState.sources).forEach(closeTrack); }

function fmtEta(s) { const t = Math.round(s || 0); return t >= 3600 ? `${Math.ceil(t / 60)} MIN` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }

function fmtEta(s) { const t = Math.round(s || 0); return t >= 3600 ? `${Math.ceil(t / 60)} MIN` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }

function renderDispatchOnMap(d) {   // each unit gets its own route layer + live tracking stream
  closeTrack(d.id);
  AppState.layers[d.id]?.remove();
  const g = AppState.layers[d.id] = L.featureGroup().addTo(AppState.map);
  AppState.rendered[d.id] = true;
  const st = STYLE[d.station_type] || STYLE.hospital, pts = d.route_coords || [];
  L.marker([d.station.lat, d.station.lon], { icon: stationIcon(st.color, st.icon, 38, 3), zIndexOffset: 500 }).addTo(g)
    .bindPopup(`<b>${esc(d.station.name)}</b><br>Unit base: ${esc(d.assigned_unit)}`);
  if (!pts.length) return;
  L.polyline(pts, { color: st.color, weight: 4, opacity: 0.25 }).addTo(g);
  const rest = L.polyline(pts, { color: st.color, weight: 6, opacity: 0.9, dashArray: d.real_route ? null : '8,8' }).addTo(g);   // shrinks as the unit advances
  const unit = L.marker(pts[0], { zIndexOffset: 900, icon: L.divIcon({ className: 'pin', iconSize: [120, 30], iconAnchor: [60, 15],
    html: `<div style="background:${st.color};padding:4px 8px;border-radius:6px;color:#fff;font-weight:bold;font-size:11px;white-space:nowrap;display:inline-flex;gap:4px;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.6)">${esc(d.assigned_unit)}</div>` }) }).addTo(g);
  fitAll();

  rest.bindTooltip(d.real_route ? `Shortest route: ${d.distance_km} km, ${d.eta_minutes} min${d.route_info?.via?.length ? ` via ${d.route_info.via.join(', ')}` : ''}` : 'Estimated straight-line path', { sticky: true });
  const es = AppState.sources[d.id] = new EventSource(`/api/track/${d.id}`);
  const PHASE = { EN_ROUTE: 'en route to you', ON_SCENE: 'on scene', TRANSPORTING: 'taking you to the hospital', AT_HOSPITAL: 'arrived at the hospital', CANCELLED: 'stood down' };
  es.onmessage = ev => {
    const p = JSON.parse(ev.data), cur = [p.lat, p.lon], cd = AppState.dispatches[d.id] || d;
    if (p.phase !== 'CANCELLED') {
      moveMarker(unit, cur, 950);
      rest.setLatLngs(p.phase === 'EN_ROUTE' ? [cur, ...pts.slice(p.seg + 1)] : p.phase === 'TRANSPORTING' ? [cur, ...pts.slice(0, p.seg + 1).reverse()] : []);
      if (AppState.follow && cd === dispatchList()[0]) AppState.map.panTo(cur, { animate: true });
    }
    cd._dist = `${p.remaining_km} km`;
    cd._eta = p.phase === 'ON_SCENE' ? 'ON SCENE' : p.phase === 'AT_HOSPITAL' ? 'ARRIVED' : p.phase === 'CANCELLED' ? 'CLOSED' : fmtEta(p.eta_sec);
    if ($(`dist-${d.id}`)) $(`dist-${d.id}`).textContent = cd._dist;
    if ($(`eta-${d.id}`)) $(`eta-${d.id}`).textContent = cd._eta;
    mapNote(`${d.assigned_unit} ${PHASE[p.phase]}${p.remaining_km ? ` • ${p.remaining_km} km (${p.source === 'driver_gps' ? 'live driver GPS' : `simulated at ${p.speedup || 1}x speed`})` : ''}`);
    if (p.held) mapNote(`${d.assigned_unit} is on hold (dispatcher decision) and will continue shortly`);
    if (p.phase === 'ON_SCENE' && !AppState.arrivedFor[d.id]) { AppState.arrivedFor[d.id] = true; showAttendee(cd, true); }   // arrival pop-up
    if (p.done) { closeTrack(d.id); loadCadIncidents(); }
  };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) closeTrack(d.id); mapNote('Tracking link interrupted, reconnecting...'); };
}

function recenterMap() { AppState.map?.setView(AppState.userCoords, 15); }
function toggleFollow() { AppState.follow = !AppState.follow; $('follow-btn').textContent = `Follow unit: ${AppState.follow ? 'on' : 'off'}`; }
function pickLocationOnMap() {
  if (!AppState.map) return;
  mapNote('Click anywhere on the map to set your location...');
  AppState.map.getContainer().style.cursor = 'crosshair';
  AppState.map.once('click', e => { AppState.map.getContainer().style.cursor = ''; applyCoords([e.latlng.lat, e.latlng.lng], 'Manual location'); });
}

// ============== STATIONS ==============
async function loadNearbyStations() {
  const seq = AppState.stationSeq = (AppState.stationSeq || 0) + 1;   // ignore stale responses
  try {
    const [lat, lon] = AppState.userCoords;
    AppState.lastStationFetch = [lat, lon];
    const data = await (await fetch(`/api/stations?lat=${lat}&lon=${lon}`)).json();
    if (seq !== AppState.stationSeq || data.status !== 'success') return;
    AppState.nearbyStations = data.stations;
    renderStationsList();
    renderSnapshot();
    if (AppState.map) renderStationMarkers();
  } catch (err) { console.error('Failed to load stations:', err); }
}

function renderSnapshot() {
  refreshSms();   // station data changed: refresh SMS recipients
}

function filterStationsTab(cat) {
  AppState.activeStationFilter = cat;
  document.querySelectorAll('.station-tab').forEach(b => b.classList.remove('active'));
  $(`tab-${cat}`).classList.add('active');
  renderStationsList();
}

function renderStationsList() {
  const box = $('stations-list-container');
  const n = AppState.nearbyStations;
  const items = AppState.activeStationFilter === 'all'
    ? [...(n.hospitals || []), ...(n.police || []), ...(n.fire || [])].sort((a, b) => a.distance_km - b.distance_km)
    : (n[AppState.activeStationFilter] || []);
  if (!items.length) { box.innerHTML = '<div class="text-xs text-slate-500 text-center py-6">No emergency facilities found nearby.</div>'; return; }
  setTimeout(() => loadRatings(items), 0);   // runs after the list below is in the DOM
  const badge = {
    hospital: 'text-red-400 bg-red-950/60 border-red-800/80', police_station: 'text-blue-400 bg-blue-950/60 border-blue-800/80',
    fire_station: 'text-amber-400 bg-amber-950/60 border-amber-800/80'
  };
  box.innerHTML = items.map(s => `
    <div class="p-3 rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 transition flex items-start justify-between gap-2">
      <div class="space-y-1 min-w-0">
        <div class="flex items-center space-x-1.5"><span class="w-5 h-5 rounded bg-slate-800 text-[10px] font-bold flex items-center justify-center text-slate-300">${(STYLE[s.type] || {}).icon || '!'}</span><strong class="text-xs text-slate-100 truncate">${esc(s.name)}</strong></div>
        <span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border ${badge[s.type] || ''}">${esc(s.badge)}</span>
        <div class="text-[11px] text-slate-400">${esc(s.address)}</div>
        <div class="text-[11px] text-emerald-400 font-mono">${s.distance_km} km • ETA ${s.eta_minutes} min</div>
        <div class="text-[11px] text-amber-400" data-rating="${esc(s.id)}">&nbsp;</div>
      </div>
      <div class="flex flex-col space-y-1 flex-shrink-0">
        <button onclick="focusStation('${esc(s.id)}')" class="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[11px] text-slate-200">Locate</button>
        <a href="tel:${esc(s.phone)}" class="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[11px] text-slate-200 text-center">Call</a>
        <button onclick="openFeedback('${esc(s.id)}')" class="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[11px] text-slate-200">Reviews</button>
        <button onclick="dispatchSpecificStation('${esc(s.id)}','${esc(s.type)}')" class="px-2.5 py-1 bg-red-950/80 hover:bg-red-900 border border-red-800 text-red-300 rounded text-[11px]">Dispatch</button>
      </div>
    </div>`).join('');
}

function focusStation(id) {
  const s = Object.values(AppState.nearbyStations).flat().find(x => x.id === id);
  if (s && AppState.map) AppState.map.setView([s.lat, s.lon], 16);
}

function dispatchSpecificStation(id, type) {
  const map = { police_station: ['Law Enforcement Assistance Requested', 'police'], fire_station: ['Fire & Rescue Assistance Requested', 'fire'], hospital: ['Emergency Medical Assistance Requested', 'medical'] };
  const [reason, force] = map[type] || map.hospital;
  $('emergency-reason-input').value = reason;
  confirmDispatchAndRedirect({ stationId: id, force });   // dispatches the exact station that was clicked
}

// ============== CHATS: DAMAGE SCAN + AI ASSISTANT ==============
function chatAppend(boxId, role, html) {
  const box = $(boxId), div = document.createElement('div');
  div.className = 'whitespace-pre-line ' + (role === 'user' ? 'bg-slate-800 border border-slate-700 rounded-lg p-2.5 ml-10 text-white' : 'bg-slate-900 border border-slate-800 rounded-lg p-3 mr-10 text-slate-200');
  div.innerHTML = html;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}
const fmt = t => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
const scanContext = () => AppState.latestAnalysis ? `Latest injury scan: ${AppState.latestAnalysis.detected_injury} (${AppState.latestAnalysis.severity_code}) on ${AppState.latestAnalysis.anatomical_region}.` : '';

function initDropzone() {
  [['scan-chat-box'], ['assistant-chat-box']].forEach(([id]) => {
    const dz = $(id);
    dz.addEventListener('dragover', ev => ev.preventDefault());
    dz.addEventListener('drop', ev => { ev.preventDefault(); scanAttach(ev.dataTransfer.files[0], id); });
  });
  $('assistant-input').addEventListener('paste', e => { const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/')); if (f) scanAttach(f, 'assistant-chat-box'); });
}

function scanAttach(file, box = 'scan-chat-box') {
  if (!file) return;
  chatAppend(box, 'user', `<img src="${URL.createObjectURL(file)}" class="max-h-44 rounded-lg border border-slate-700" alt="injury photo">`);
  analyzeUploadedImage(file, box);
}

async function analyzeUploadedImage(file, box = 'scan-chat-box') {
  const bot = chatAppend(box, 'bot', '<span class="text-slate-400">Analyzing the photo...</span>');
  const fd = new FormData();
  fd.append('image', file);
  try {
    const data = await (await fetch('/api/analyze-image', { method: 'POST', headers: geminiKey() ? { 'X-Gemini-Key': geminiKey() } : {}, body: fd })).json();
    if (data.status !== 'success') throw new Error(data.message);
    AppState.latestAnalysis = data.analysis; AppState.latestAnalysisTs = Date.now(); attachPhotoToActive();
    bot.innerHTML = diagnosisHtml(data.analysis) + (box === 'assistant-chat-box' ? chipsHtml() : '');
    $(box).scrollTop = $(box).scrollHeight;
  } catch (err) {
    bot.innerHTML = `<b>Could not analyze the photo.</b> ${location.protocol === 'file:' ? 'Open http://localhost:5000 (run python server.py).' : esc(err.message)}\nApply direct pressure to any bleeding and call emergency services if serious.`;
  }
}

function diagnosisHtml(a) {
  const pill = a.severity_code === 'RED' ? 'bg-red-950 text-red-400 border-red-800' : a.severity_code === 'GREEN' ? 'bg-emerald-950 text-emerald-400 border-emerald-800' : 'bg-amber-950 text-amber-400 border-amber-800';
  return `<div class="flex items-start justify-between gap-2"><b class="text-red-300 text-sm">${esc(a.detected_injury)}</b><span class="px-2 py-0.5 rounded text-[10px] font-bold border ${pill}">${esc(a.severity_label)}</span></div>
    <p class="mt-1">${esc(a.damage_assessment)}</p>
    <b class="block mt-2 text-slate-100">Immediate first aid</b>${(a.immediate_first_aid || []).map(s => `<p>• ${esc(s)}</p>`).join('')}
    <div class="mt-2 p-2 rounded bg-red-950/30 border border-red-900/50 text-red-300"><b class="text-red-200">Precautions</b>${(a.critical_warnings || []).map(w => `<p>• ${esc(w)}</p>`).join('')}</div>
    ${a.severity_code !== 'GREEN' ? '<button onclick="dispatchForAnalyzedInjury()" class="mt-2 w-full py-2 rounded-lg bg-red-600 hover:bg-red-500 font-medium text-white">Mobilize medical rescue</button>' : ''}
    <p class="text-[10px] text-slate-500 mt-1">${esc(a.engine || '')} • Ask me follow-up questions below.</p>`;
}

function handleImageFile(f) { scanAttach(f); }

// Demo samples are drawn on a canvas (no embedded base64 needed)
function loadSampleImage(type) {
  const c = document.createElement('canvas');
  c.width = c.height = 400;
  const x = c.getContext('2d');
  x.fillStyle = '#d9d4cf'; x.fillRect(0, 0, 400, 400);
  x.fillStyle = '#e0ac84'; x.beginPath(); x.ellipse(200, 210, 170, 140, 0.2, 0, Math.PI * 2); x.fill();
  const blob = (px, py, r, col) => { x.fillStyle = col; x.beginPath(); x.arc(px, py, r, 0, Math.PI * 2); x.fill(); };
  if (type === 'bleeding_hand') {
    [[170, 190, 45], [220, 230, 38], [190, 250, 30], [250, 180, 24]].forEach(([a, b, r]) => blob(a, b, r, '#b00f1a'));
    x.fillStyle = '#b00f1a'; x.fillRect(165, 230, 14, 70); x.fillRect(215, 250, 10, 50);
  } else {
    [[160, 190, 55], [240, 210, 50], [200, 260, 40]].forEach(([a, b, r]) => blob(a, b, r, 'rgb(160,108,98)'));
    [[150, 180, 22], [250, 220, 18]].forEach(([a, b, r]) => blob(a, b, r, '#1a1210'));
  }
  c.toBlob(b => scanAttach(new File([b], `${type}.jpg`, { type: 'image/jpeg' })), 'image/jpeg', 0.92);
}

function dispatchForAnalyzedInjury() {
  const a = AppState.latestAnalysis;
  $('emergency-reason-input').value = a ? `Severe trauma: ${a.detected_injury} on ${a.anatomical_region}. Immediate medical response requested.` : 'Severe injury, medical response requested';
  confirmDispatchAndRedirect({ force: 'medical' });
}

async function sendChat(boxId, inputId, histKey, ctxFn) {
  const el = $(inputId), msg = el.value.trim();
  if (!msg) return;
  el.value = '';
  chatAppend(boxId, 'user', esc(msg));
  const local = null;   // always ask the server AI first; the built-in case library is the offline fallback
  if (local) { chatAppend(boxId, 'bot', caseHtml(local)); return; }
  const bot = chatAppend(boxId, 'bot', '<span class="text-slate-400">Thinking...</span>');
  const hist = AppState.hist[histKey];
  try {
    const d = await api('/api/ask', { message: msg, history: hist.slice(-8), context: (ctxFn || scanContext)() });
    if (d.status !== 'success') throw new Error(d.message);
    hist.push({ role: 'user', text: msg }, { role: 'bot', text: d.response });
    voiceSay(d.response);
    bot.innerHTML = fmt(d.response) + `<p class="text-[10px] text-slate-500 mt-1">${esc(d.engine)}</p>` +
      (d.emergency ? '<button onclick="switchView(\'view-sos\'); openReasonModal()" class="mt-2 px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 text-white font-bold">This sounds serious: open SOS</button>' : '') +
      (histKey === 'assistant' ? chipsHtml() : '');
  } catch (e) {
    const c = matchCase(msg);
    if (c) { bot.innerHTML = caseHtml(c); voiceSay(`${c[1]}. ${c[4].join(' ')}`); return; }
    bot.innerHTML = `${esc(e.message || 'AI unavailable.')}<br>Meanwhile: apply firm pressure to bleeding, keep the patient still, and use the SOS button for any life-threatening emergency.`;
  }
  $(boxId).scrollTop = $(boxId).scrollHeight;
}

function quickAsk(q) { $('assistant-input').value = q; sendChat('assistant-chat-box', 'assistant-input', 'assistant'); }

// ============== ADMIN PANEL (password protected) ==============
const PCOL = { 1: 'bg-red-950 text-red-400 border-red-800', 2: 'bg-orange-950 text-orange-400 border-orange-800', 3: 'bg-amber-950 text-amber-400 border-amber-800', 4: 'bg-sky-950 text-sky-400 border-sky-800', 5: 'bg-emerald-950 text-emerald-400 border-emerald-800' };
const DONE = ['AT_HOSPITAL', 'RESOLVED', 'CANCELLED', 'CLOSED'];
const adminToken = () => sessionStorage.getItem('rapidaid_admin') || '';
const adminApi = (path, method = 'GET', body) => fetch(path, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken() }, body: body ? JSON.stringify(body) : undefined }).then(r => r.json());

function renderAdminShell() {
  const box = $('admin-panel');
  if (!adminToken()) {
    box.innerHTML = `<p class="text-xs text-slate-300">Enter the admin password to continue.</p>
      <div class="flex gap-2 items-center text-xs"><input id="admin-pin" type="password" placeholder="Admin password" onkeypress="if(event.key==='Enter') adminLogin()" class="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"><button onclick="adminLogin()" class="px-3 py-2 rounded-lg bg-red-600 hover:bg-red-500 font-bold text-white">Login</button><span id="admin-msg" class="text-red-400"></span></div>`;
    return;
  }
  box.innerHTML = `<div class="flex items-center justify-between border-b border-slate-800 pb-2"><h3 id="admin-title" class="text-sm font-bold text-white uppercase tracking-wider">All events</h3><div class="flex items-center gap-3 text-xs"><label class="text-slate-400">Sort by <select id="admin-sort" onchange="setAdminSort(this.value)" class="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-white"><option value="default">Default (queue order)</option><option value="high">Priority: highest to lowest</option><option value="low">Priority: lowest to highest</option></select></label><button onclick="adminLogout()" class="text-slate-400 hover:text-white">Log out admin</button></div></div>
    <div class="flex flex-wrap items-center gap-2 text-xs text-slate-300">
      <label>Queue order <select id="admin-mode" onchange="adminDispatch('set_mode', this.value)" class="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-white"><option value="priority">By priority level (automatic)</option><option value="manual">Manual (I decide)</option></select></label>
      <button onclick="adminDispatch('pause_all')" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700">Pause all</button>
      <button onclick="adminDispatch('resume_all')" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700">Resume all</button>
      <span id="admin-focus-note" class="text-amber-400"></span></div>
    <div class="text-xs space-y-1"><div class="text-slate-400">Vehicles (each one serves one case at a time and is freed only when that case ends)</div><div id="admin-fleet" class="space-y-1"></div></div>
    <div id="admin-queue" class="overflow-x-auto text-xs"></div>
    <div class="flex flex-wrap items-center gap-2 text-xs text-slate-300">Units available:
      ${[['hospital', 'Ambulances'], ['police_station', 'Police'], ['fire_station', 'Fire']].map(([k, l]) => `<label>${l} <input id="cap-${k}" type="number" min="0" max="20" class="w-14 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-white"></label>`).join('')}
      <button onclick="adminSaveCapacity()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700">Save</button></div>`;
  adminApi('/api/admin/capacity').then(d => { if (d.status !== 'success') return adminLogout(); Object.entries(d.capacity).forEach(([k, v]) => { $(`cap-${k}`).value = v; }); });
  if ($('admin-sort')) $('admin-sort').value = sessionStorage.getItem('rapidaid_admin_sort') || 'default';
  loadCadIncidents();
}

async function adminLogin() {
  const d = await (await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: $('admin-pin').value }) })).json();
  if (d.status === 'success') { sessionStorage.setItem('rapidaid_admin', d.token); renderAdminShell(); } else $('admin-msg').textContent = d.message;
}
function adminLogout() { sessionStorage.removeItem('rapidaid_admin'); renderAdminShell(); }

async function loadCadIncidents() {   // admin only: every event with priority, refreshed every few seconds
  if (!adminToken() || !$('admin-queue')) return;
  try {
    const d = await adminApi('/api/admin/incidents');
    if (d.status !== 'success') return adminLogout();
    AppState.incidents = d.incidents; AppState.adminMode = d.mode; AppState.adminFocus = d.focus; renderFleet(d.fleet); syncAdminControls();
    $('admin-title').textContent = `All events • ${d.active} active • ${d.queued} queued`;
    refreshAdminQueue();
  } catch (e) { console.error(e); }
}

function refreshAdminQueue(force) {
  const el = $('admin-queue');
  if (!el || (!force && el.querySelector('details[open]')) || (el.contains(document.activeElement) && document.activeElement.tagName === 'SELECT')) return;
  const rows = adminSorted().map(i => {
    const done = DONE.includes(i.status), p = i.patient || {};
    return `<tr class="${done ? 'opacity-50' : ''}">
      <td class="p-2">${done ? `<span class="px-2 py-0.5 rounded border ${PCOL[i.priority]}">P${i.priority}</span>` : `<select onchange="adminAct('${i.id}','priority',this.value)" class="bg-slate-950 border border-slate-700 rounded px-1 py-1">${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === i.priority ? 'selected' : ''}>P${n}${n === 1 ? ' (highest)' : ''}</option>`).join('')}</select>`}</td>
      <td class="p-2 font-mono">${esc(i.id)}<br><span class="text-slate-500">${esc(i.timestamp)}</span></td>
      <td class="p-2"><b class="text-slate-100">${esc(i.triage_category)}</b><br><span class="${i.severity === 'RED' ? 'text-red-400' : 'text-amber-400'}">${esc(i.severity_label || i.severity)}</span>${i.handover ? `<details class="mt-1 text-slate-400"><summary class="cursor-pointer">Handover note</summary><p class="whitespace-pre-line text-slate-300 max-w-xs">${esc(i.handover)}</p></details>` : ''}</td>
      <td class="p-2">${esc(p.name || '-')}${p.age ? `, ${esc(p.age)}` : ''}<br><span class="text-slate-500">${esc(p.phone || '')}</span></td>
      <td class="p-2 font-mono ${i.status === 'QUEUED' ? 'text-amber-400' : 'text-emerald-400'}">${i.status === 'QUEUED' ? `QUEUED #${i.queue_pos ?? '?'}` : esc(i.status)}<br><span class="text-slate-500">${esc(i.assigned_unit || '')}</span>${i.held ? `<br><span class="text-amber-400">HELD: ${esc(i.held_reason)}</span>` : ''}</td>
      <td class="p-2"><div class="flex flex-wrap gap-1 max-w-[16rem]">${adminActions(i, done)}</div></td></tr>`;
  }).join('');
  el.innerHTML = `<table class="w-full text-left"><thead class="text-slate-400 font-mono"><tr><th class="p-2">Priority</th><th class="p-2">Event</th><th class="p-2">Case</th><th class="p-2">Patient</th><th class="p-2">Status / unit</th><th class="p-2">Actions</th></tr></thead><tbody class="divide-y divide-slate-800">${rows || '<tr><td class="p-3 text-slate-500" colspan="6">No events yet.</td></tr>'}</tbody></table>`;
}

async function adminAct(id, action, priority) {
  if (action === 'focus' && !confirm('Handle this case first and put EVERY other case on hold (waiting cases will not be sent, moving units will stop)?')) return;
  const d = await adminApi(`/api/admin/incident/${id}`, 'POST', { action, priority });
  if (d.message) alert(d.message);
  loadCadIncidents();
}
async function adminDispatch(action, mode) { const d = await adminApi('/api/admin/dispatch', 'POST', { action, mode }); if (d.message) alert(d.message); loadCadIncidents(); }
function adminActions(i, done) {
  if (done) return '';
  const b = (a, l, cls = 'bg-slate-800 border-slate-700') => `<button onclick="adminAct('${i.id}','${a}')" class="px-2 py-1 rounded border ${cls}">${l}</button>`;
  const queued = i.status === 'QUEUED', manual = AppState.adminMode === 'manual', focused = AppState.adminFocus === i.id;
  return [queued ? b('dispatch_now', 'Dispatch now', 'bg-red-900/60 border-red-800') : '',
    queued && manual ? b('first', 'Make first') + b('move_up', '▲') + b('move_down', '▼') : '',
    focused ? b('release_focus', 'Release focus', 'bg-amber-900/60 border-amber-700') : b('focus', 'Handle first, hold others', 'bg-sky-900/50 border-sky-800'),
    i.paused ? b('resume', 'Resume') : b('pause', 'Pause'), b('resolve', 'Resolve'), b('cancel', 'Cancel')].join('');
}
function syncAdminControls() {
  const m = $('admin-mode'); if (m && m.value !== AppState.adminMode) m.value = AppState.adminMode;
  const n = $('admin-focus-note'); if (n) n.textContent = AppState.adminFocus ? `Focus mode: ${AppState.adminFocus} is handled first, all other cases are on hold.` : '';
}
function renderFleet(f) {
  const el = $('admin-fleet'); if (!el || !f) return;
  const names = { hospital: 'Ambulances', police_station: 'Police', fire_station: 'Fire' };
  el.innerHTML = Object.entries(f).map(([k, vs]) => `<div><span class="text-slate-400">${names[k]}:</span> ${vs.map(v => `<span class="inline-block px-1.5 py-0.5 mr-1 rounded border ${v.incident ? 'border-amber-700 text-amber-300' : 'border-emerald-800 text-emerald-300'}">${esc(v.id)} ${v.incident ? '→ ' + esc(v.incident) : 'free'}</span>`).join('') || '<span class="text-slate-500">none</span>'}</div>`).join('');
}
async function adminSaveCapacity() { await adminApi('/api/admin/capacity', 'POST', Object.fromEntries(['hospital', 'police_station', 'fire_station'].map(k => [k, $(`cap-${k}`).value]))); loadCadIncidents(); }

// ============== SETTINGS ==============
function toggleSettingsModal() {
  $('settings-modal').classList.toggle('hidden');
  $('settings-gemini-key').value = localStorage.getItem('gemini_api_key') || '';
}

async function saveSettings() {
  const key = $('settings-gemini-key').value.trim();
  if (key) {
    localStorage.setItem('gemini_api_key', key);
    try { await fetch('/api/config/gemini-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) }); } catch (e) { /* ignore */ }
  } else {
    localStorage.removeItem('gemini_api_key');
  }
  toggleSettingsModal();
}


// ============== ATTENDEE / ARRIVAL POP-UP ==============
function beep() {
  try { const c = new (window.AudioContext || window.webkitAudioContext)(), o = c.createOscillator(), g = c.createGain(); o.connect(g); g.connect(c.destination); g.gain.value = 0.2; o.frequency.value = 880; o.start();
    setTimeout(() => { o.frequency.value = 660; }, 200); setTimeout(() => { o.stop(); c.close(); }, 600); } catch (e) { /* no audio */ }
}
function closeArrival() { $('arrival-modal').classList.add('hidden'); }
function showAttendee(d, arrived) {
  d = typeof d === 'string' ? AppState.dispatches[d] : (d || dispatchList()[0]);
  if (!d || d.status === 'QUEUED' || !d.responder) { alert('No unit is assigned yet. A unit will be assigned automatically.'); return; }
  const r = d.responder, st = STYLE[d.station_type] || STYLE.hospital, tel = x => esc(String(x || '').replace(/[^\d+]/g, ''));
  $('arrival-box').innerHTML = `
    
    <h3 class="text-lg font-extrabold text-white">${arrived ? `${esc(d.assigned_unit)} has arrived at your location` : 'Officer / crew attending your case'}</h3>
    <div class="text-left text-xs bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1 text-slate-300">
      <p><b class="text-white text-sm">${esc(r.rank)} ${esc(r.name)}</b></p>
      <p>Badge: ${esc(r.badge_id)} • Phone: <a class="text-emerald-300 underline" href="tel:${tel(r.phone)}">${esc(r.phone)}</a></p>
      <p>Vehicle: ${esc(r.vehicle_id)} • ${esc(d.vehicle_type)}</p>
      <p>Station: ${esc(d.station_name)} • Control room: ${esc(d.station_phone)}</p>
      <p class="text-slate-500">Demo data. In production this comes from the agency's dispatch system.</p></div>
    <div class="flex flex-wrap gap-2 justify-center text-xs">
      <a href="tel:${tel(r.phone)}" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold text-white">Call attendee</a>
      <a href="tel:${tel(d.station_phone)}" class="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-200">Control room</a>
      <button onclick="closeArrival()" class="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-200">Close</button></div>`;
  $('arrival-modal').classList.remove('hidden');
  if (arrived) {
    beep(); try { navigator.vibrate?.([300, 150, 300]); } catch (e) { /* ignore */ }
    try { if ('Notification' in window && Notification.permission === 'granted') new Notification('RapidAid: help has arrived', { body: `${d.assigned_unit} - ${r.rank} ${r.name} (${r.phone})` }); } catch (e) { /* ignore */ }
  }
}

// ============== SMS ==============
function smsBody() {
  const p = AppState.profile || {}, d = dispatchList()[0], reason = $('emergency-reason-input').value.trim() || d?.triage_category || 'Emergency, please help';
  return `EMERGENCY: ${reason}${p.full_name ? `\nName: ${p.full_name}${p.age ? `, ${p.age}` : ''}` : ''}${p.blood_group ? `\nBlood group: ${p.blood_group}` : ''}${d && d.status !== 'QUEUED' ? `\nUnit: ${d.assigned_unit}, ETA ${d.eta_minutes} min` : ''}\nLocation: https://maps.google.com/?q=${AppState.userCoords[0]},${AppState.userCoords[1]}${trackLinks() ? `\n${trackLinks()}` : ''}`;
}
function refreshSms(force) {   // inline SMS panel on the home page
  const sel = $('sms-to');
  if (!sel) return;
  const ec = AppState.profile?.emergency_contact_phone, ps = AppState.nearbyStations.police?.[0]?.phone;
  const opts = [[ec, 'Emergency contact'], [ps && ps !== '112' ? ps : '', 'Nearest police station'], ['112', 'Emergency 112']].filter(o => o[0]);
  const cur = sel.value;
  sel.innerHTML = opts.map(([n, l]) => `<option value="${esc(n)}">${l} (${esc(n)})</option>`).join('') + '<option value="">Other number...</option>';
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  if (force || !AppState.smsEdited) $('sms-body').value = smsBody();
}
function openSms() { switchView('view-sos'); AppState.smsEdited = false; refreshSms(true); $('sms-panel').classList.remove('hidden'); $('sms-panel').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
const smsTo = () => ($('sms-to').value || $('sms-custom').value).replace(/[^\d+]/g, '');
function smsApp() { const n = smsTo(); if (!n) { $('sms-msg').textContent = 'Enter a number.'; return; } location.href = `sms:${n}?&body=${encodeURIComponent($('sms-body').value)}`; }
async function smsServer() {
  const n = smsTo(); if (!n) { $('sms-msg').textContent = 'Enter a number.'; return; }
  try { $('sms-msg').textContent = (await api('/api/sms', { to: n, body: $('sms-body').value })).message; } catch (e) { $('sms-msg').textContent = 'Server unreachable. Use Open SMS app.'; }
}

// ============== MORE SOS NAVIGATION ==============
function directionsTo(cat) {
  const s = (AppState.nearbyStations[cat] || [])[0];
  if (!s) { alert('No facility loaded yet. Open the map and wait a moment.'); return; }
  window.open(`https://www.google.com/maps/dir/?api=1&origin=${AppState.userCoords[0]},${AppState.userCoords[1]}&destination=${s.lat},${s.lon}&travelmode=driving`, '_blank');
}
function copyLocation() { navigator.clipboard?.writeText(locText()).then(() => alert('Location copied.'), () => prompt('Copy your location:', locText())); }
function showMedicalId() {
  const p = AppState.profile;
  if (!p) { openAuth('register'); return; }
  const row = (l, v) => `<p><span class="text-slate-500">${l}:</span> <b class="text-white">${esc(v || '-')}</b></p>`;
  $('auth-box').innerHTML = `<h2 class="text-xl font-extrabold text-white">Medical ID</h2><div class="text-xs space-y-1 text-slate-300">${row('Name', p.full_name)}${row('Age', p.age)}${row('Blood group', p.blood_group)}${row('Conditions', p.conditions)}${row('Allergies', p.allergies)}${row('Emergency contact', `${p.emergency_contact_name || ''} ${p.emergency_contact_phone || ''}`)}</div>
    <div class="text-right"><button onclick="closeAuth()" class="px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 text-xs text-slate-200">Close</button></div>`;
  $('auth-modal').classList.remove('hidden');
}
let sirenCtx = null, sirenTimer = null;
function toggleSiren() {
  if (sirenCtx) { clearInterval(sirenTimer); sirenCtx.close(); sirenCtx = null; return; }
  try { sirenCtx = new (window.AudioContext || window.webkitAudioContext)(); const o = sirenCtx.createOscillator(), g = sirenCtx.createGain(); o.type = 'square'; o.connect(g); g.connect(sirenCtx.destination); g.gain.value = 0.3; o.start();
    let hi = false; sirenTimer = setInterval(() => { o.frequency.value = hi ? 600 : 900; hi = !hi; }, 400); } catch (e) { /* no audio */ }
}
function openCases() { switchView('view-assistant'); setTimeout(() => $('case-grid')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100); }

// ============== FIRST-AID CASE LIBRARY (works offline) ==============
// [icon, title, severity, search keys, steps, do-nots]
const CASES = [
  ['', 'CPR / cardiac arrest', 'RED', 'cpr|cardiac arrest|not breathing|no pulse|heart stopped', ['Check response and breathing. Shout for help.', 'Call 112 and send someone for an AED.', 'Push hard and fast in the centre of the chest: 100-120 per minute, 5-6 cm deep.', '30 compressions then 2 breaths (or hands-only if untrained).', 'Do not stop until help or the AED takes over.'], ['Do not stop for more than 10 seconds.']],
  ['', 'Severe bleeding', 'RED', 'bleed|blood|cut|wound|gash', ['Press firmly with a clean cloth and keep pressing.', 'Raise the limb above the heart if possible.', 'If blood soaks through, add more cloth on top.', 'Spurting limb bleed: tourniquet 5-7 cm above the wound.'], ['Do not remove soaked cloth.', 'Do not remove deep objects.']],
  ['', 'Choking (adult / child)', 'RED', 'choking|choke|heimlich|swallowed|stuck in throat', ['Ask: "Are you choking?" If they cannot speak or breathe, act.', '5 firm back blows between the shoulder blades.', '5 abdominal thrusts: fist above the navel, inward and upward.', 'Repeat. If they collapse, call 112 and start CPR.'], ['Do not give water.']],
  ['', 'Choking (infant)', 'RED', 'infant choking|baby choking|baby chok', ['Lay the baby face-down along your forearm, head lower than the chest.', '5 back blows with the heel of your hand.', 'Turn face-up: 5 chest thrusts with two fingers.', 'Repeat; call 112. If unresponsive, start infant CPR.'], ['Never do abdominal thrusts on an infant.']],
  ['', 'Burns / scalds', 'YELLOW', 'burn|scald|hot water|blister', ['Cool under running water for 20 minutes.', 'Remove rings, watches and tight clothing early.', 'Cover loosely with cling film or a clean non-stick dressing.', 'Go to hospital for large burns or burns on the face, hands or genitals.'], ['No ice, butter, toothpaste or oil.', 'Do not pop blisters.']],
  ['', 'Heart attack', 'RED', 'heart attack|chest pain|chest tight', ['Call 112 right away.', 'Sit them down in a comfortable half-sitting position.', 'Loosen tight clothing and keep them calm.', 'If conscious and not allergic, chew one aspirin (300 mg adult).', 'Be ready to start CPR if they collapse.'], ['No food or drink.', 'Do not let them walk around.']],
  ['', 'Stroke (FAST)', 'RED', 'stroke|face droop|slurred|paralysis|one side weak', ['Face drooping? Arm weak? Speech slurred? Time to call 112.', 'Note the time symptoms began.', 'Keep them still, head slightly raised.', 'Turn on their side if drowsy.'], ['No food, drink or medicine.']],
  ['', 'Seizure / fits', 'YELLOW', 'seizure|fit |fits|convulsion|epilep', ['Clear the area and cushion the head.', 'Time the seizure.', 'After it stops, roll them onto their side.', 'Call 112 if it lasts over 5 minutes or repeats.'], ['Do not hold them down.', 'Nothing in the mouth.']],
  ['', 'Fainting', 'YELLOW', 'faint|dizzy|passed out|collapsed', ['Lay them flat and raise the legs.', 'Loosen collars and belts; give fresh air.', 'Check breathing.', 'If not awake in 1 minute, call 112.'], ['Do not sit them up quickly.', 'No food or drink until fully awake.']],
  ['', 'Fracture / sprain', 'YELLOW', 'fracture|broken bone|sprain|dislocat', ['Keep the limb still in the position found.', 'Support above and below the injury with a splint or cushion.', 'Cold pack wrapped in cloth for 15 minutes.', 'Check warmth, colour and feeling beyond the injury.'], ['Do not straighten the limb.', 'Do not let them bear weight.']],
  ['', 'Head injury', 'RED', 'head injury|hit head|concussion|head hit', ['Keep them still, with head and neck supported.', 'Press a cloth on any bleeding (gently).', 'Watch for vomiting, drowsiness, confusion or fits.', 'Call 112 for any loss of consciousness.'], ['Do not remove a helmet.', 'Do not give painkillers like aspirin.']],
  ['', 'Snake bite', 'RED', 'snake|snakebite|snake bite', ['Move away from the snake and keep the person calm and still.', 'Keep the bitten limb still, at heart level.', 'Remove rings and tight items.', 'Get to a hospital with anti-venom quickly; note the snake colour and size.'], ['No cutting, sucking or tourniquet.', 'Do not try to catch the snake.']],
  ['', 'Poisoning / overdose', 'RED', 'poison|overdose|swallowed medicine|toxic|chemical', ['Call 112 or a poison helpline.', 'Keep the container or substance to show responders.', 'If unconscious, lay them on their side.', 'Note what, how much and when.'], ['Do not induce vomiting.', 'No milk or home remedies.']],
  ['', 'Electric shock', 'RED', 'electric shock|electrocut|current|live wire', ['Switch off the power at the main switch first.', 'If you cannot, push the person away with a dry wooden stick.', 'Check breathing; start CPR if needed.', 'Call 112; cool any burns.'], ['Do not touch them while still in contact with current.']],
  ['', 'Drowning', 'RED', 'drown|water rescue|pool', ['Reach or throw a rope or float. Do not jump in unless trained.', 'Call 112.', 'If not breathing: 5 rescue breaths, then CPR 30:2.', 'Keep them warm.'], ['Do not try to drain water from the stomach.']],
  ['', 'Heat stroke', 'RED', 'heat stroke|heatstroke|sunstroke|overheat', ['Move to shade or a cool place.', 'Cool with water, wet cloths and a fan.', 'Give small sips of water if fully alert.', 'Call 112 if confused or unconscious.'], ['Do not give drinks if drowsy.']],
  ['', 'Severe allergic reaction', 'RED', 'allerg|anaphyla|swelling throat|sting|bee', ['Call 112.', 'Use an adrenaline auto-injector if they have one.', 'Lay flat with legs raised (sit up if breathing is hard).', 'Be ready for CPR.'], ['Do not let them stand or walk.']],
  ['', 'Asthma attack', 'YELLOW', 'asthma|wheez|inhaler', ['Sit upright and stay calm.', 'Reliever inhaler: 1 puff at a time, up to 10 puffs, 30-60 seconds apart.', 'Call 112 if no relief or they struggle to speak.'], ['Do not lay them flat.']],
  ['', 'Nosebleed', 'GREEN', 'nosebleed|nose bleed|bleeding nose', ['Sit and lean forward.', 'Pinch the soft part of the nose for 10 minutes.', 'Breathe through the mouth.', 'Seek care if it lasts over 20 minutes.'], ['Do not tilt the head back.']],
  ['', 'Eye injury', 'YELLOW', 'eye|chemical in eye|something in eye', ['Chemical: rinse with clean water for 15-20 minutes.', 'Cover the eye loosely with a clean pad.', 'Go to an eye hospital.'], ['Do not rub.', 'Do not remove embedded objects.']],
  ['', 'Dog / animal bite', 'YELLOW', 'dog bite|animal bite|monkey|rabies|cat bite', ['Wash the wound with soap and running water for 15 minutes.', 'Apply antiseptic and a clean dressing.', 'Get anti-rabies vaccination at a hospital the same day.'], ['Do not stitch or tightly bandage.']],
  ['', 'Low blood sugar', 'YELLOW', 'low sugar|hypoglyc|diabetic|sugar low', ['If awake: give 15 g of fast sugar (juice, glucose, sweets).', 'Recheck after 15 minutes and repeat if still low.', 'If drowsy or unconscious, call 112.'], ['Nothing by mouth if unconscious.']],
  ['', 'Panic attack', 'GREEN', 'panic|anxiety|hyperventilat', ['Breathe in for 4, hold for 7, out for 8.', 'Ground yourself: 5 things you see, 4 touch, 3 hear, 2 smell, 1 taste.', 'Reassure: "You are safe. This will pass."'], ['Do not tell them to just calm down.']]
];
const SEVC = { RED: 'bg-red-950 text-red-400 border-red-800', YELLOW: 'bg-amber-950 text-amber-400 border-amber-800', GREEN: 'bg-emerald-950 text-emerald-400 border-emerald-800' };
const CHIPS = ['What should I avoid?', 'When to call an ambulance?', 'Explain in simpler words', 'What are the next steps?'];
const chipsHtml = () => `<div class="flex flex-wrap gap-1 mt-2">${CHIPS.map(c => `<button onclick="quickAsk('${c}')" class="px-2 py-1 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-slate-300">${c}</button>`).join('')}</div>`;

function renderCases(f) {
  const q = (f || '').toLowerCase().trim(), el = $('case-grid');
  if (!el) return;
  el.innerHTML = CASES.map((c, i) => [c, i]).filter(([c]) => !q || c[1].toLowerCase().includes(q) || c[3].includes(q))
    .map(([c, i]) => `<button onclick="showCase(${i})" class="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-left text-slate-200">${c[0]} ${c[1]}</button>`).join('') || '<span class="text-xs text-slate-500">No matching case.</span>';
}
function matchCase(q) { q = ` ${q.toLowerCase()} `; return CASES.find(c => c[3].split('|').some(k => q.includes(k))); }
function caseHtml(c) {
  return `<div class="flex items-start justify-between gap-2"><b class="text-red-300 text-sm">${c[0]} ${esc(c[1])}</b><span class="px-2 py-0.5 rounded text-[10px] font-bold border ${SEVC[c[2]]}">${c[2] === 'RED' ? 'CALL 112 NOW' : c[2] === 'YELLOW' ? 'URGENT' : 'MINOR'}</span></div>
    <b class="block mt-2 text-slate-100">What to do</b>${c[4].map((s, i) => `<p>${i + 1}. ${esc(s)}</p>`).join('')}
    <div class="mt-2 p-2 rounded bg-red-950/30 border border-red-900/50 text-red-300"><b class="text-red-200">Avoid</b>${c[5].map(w => `<p>• ${esc(w)}</p>`).join('')}</div>
    ${c[2] === 'RED' ? '<button onclick="switchView(\'view-sos\'); openReasonModal()" class="mt-2 px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 text-white font-bold">Open SOS</button>' : ''}
    ${chipsHtml()}<p class="text-[10px] text-slate-500 mt-1">Built-in protocol • general guidance, not a diagnosis</p>`;
}
function showCase(i) { chatAppend('assistant-chat-box', 'bot', caseHtml(CASES[i])); AppState.hist.assistant.push({ role: 'user', text: CASES[i][1] }, { role: 'bot', text: CASES[i][4].join(' ') }); }


// ============== CHAT BUBBLE + ESC ==============
function toggleAssistant(force) {
  const p = $('assistant-panel'), open = force ?? p.classList.contains('hidden');
  p.classList.toggle('hidden', !open);
  if (!open) vcStop();
  if (open) $('assistant-input').focus();
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const open = ['arrival-modal', 'followup-modal', 'auth-modal', 'reason-modal', 'settings-modal'].find(id => !$(id).classList.contains('hidden'));
  if (open === 'reason-modal') closeReasonModal();
  else if (open) $(open).classList.add('hidden');
  else if (!$('assistant-panel').classList.contains('hidden')) toggleAssistant(false);
  else if (AppState.currentView !== 'view-sos') switchView('view-sos');
});


// ============== THEME + ADMIN ENTRY ==============
function setTheme(t) {
  localStorage.setItem('theme', t);
  document.documentElement.classList.toggle('light', t === 'light');
  document.querySelectorAll('.theme-btn').forEach(b => b.classList.toggle('border-red-500', b.id === `theme-${t}`));
}
function openAdmin() { toggleSettingsModal(); switchView('view-admin'); }


// ============== VOICE CHAT (assistant) ==============
// Mic = one spoken question, sent automatically. "Voice chat" = hands-free: it speaks every reply, then listens again.
const VC = { on: false, rec: null, idle: 0, err: null, said: false };
const SCRIPT_LANG = [[/[\u0B80-\u0BFF]/, 'ta-IN'], [/[\u0900-\u097F]/, 'hi-IN'], [/[\u0C00-\u0C7F]/, 'te-IN'], [/[\u0C80-\u0CFF]/, 'kn-IN'],
  [/[\u0D00-\u0D7F]/, 'ml-IN'], [/[\u0980-\u09FF]/, 'bn-IN'], [/[\u0A80-\u0AFF]/, 'gu-IN'], [/[\u0A00-\u0A7F]/, 'pa-IN'], [/[\u0600-\u06FF]/, 'ar-SA']];
const vcPick = () => $('asst-voice-lang')?.value || '';

function vcUi() {
  const t = $('vc-toggle'), m = $('asst-mic');
  if (t) { t.textContent = `Voice chat: ${VC.on ? 'on' : 'off'}`; t.classList.toggle('border-red-500', VC.on); }
  if (m) m.classList.toggle('animate-pulse', !!VC.rec);
}
function vcStop() {
  VC.on = false;
  try { speechSynthesis.cancel(); } catch (e) { /* unsupported */ }
  try { VC.rec?.abort(); } catch (e) { /* idle */ }
  VC.rec = null; vcUi();
}
function toggleVoiceChat() { if (VC.on) { vcStop(); return; } VC.on = true; VC.idle = 0; vcUi(); vcListen(); }

function vcListen() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { alert('Voice chat needs Google Chrome or Microsoft Edge. Please type instead.'); VC.on = false; vcUi(); return; }
  if (VC.rec) { VC.rec.stop(); return; }   // tap the mic again = finished speaking
  try { speechSynthesis.cancel(); } catch (e) { /* unsupported */ }
  const r = VC.rec = new SR();
  let heard = '';
  VC.err = null;
  r.lang = vcPick() || navigator.language || 'en-US';
  r.interimResults = true; r.continuous = false;
  r.onresult = ev => { let t = ''; for (let i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript; heard = t.trim(); $('assistant-input').value = heard; };
  r.onerror = ev => { VC.err = ev.error; };
  r.onend = () => {
    if (VC.rec !== r) return;   // aborted on purpose
    VC.rec = null;
    if (heard) {
      VC.idle = 0; VC.said = false;
      Promise.resolve(sendChat('assistant-chat-box', 'assistant-input', 'assistant')).then(() => { if (VC.on && !VC.said && !VC.rec) setTimeout(vcListen, 600); });
    } else {
      if (VC.err && VC.err !== 'no-speech') { chatAppend('assistant-chat-box', 'bot', esc(VOICE_ERRORS[VC.err] || `Voice error: ${VC.err}. Type your question.`)); VC.on = false; }
      else if (VC.on && ++VC.idle < 3) setTimeout(vcListen, 300);
      else VC.on = false;
    }
    vcUi();
  };
  try { r.start(); } catch (e) { VC.rec = null; }
  vcUi();
}

function voiceSay(text) {   // called after every assistant reply; speaks only in voice-chat mode
  VC.said = true;
  if (!VC.on) return;
  const next = () => { if (VC.on) setTimeout(vcListen, 300); };
  const clean = String(text || '').replace(/[*#_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!clean || !('speechSynthesis' in window)) return next();
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = vcPick() || (SCRIPT_LANG.find(([re]) => re.test(clean)) || [0, navigator.language || 'en-US'])[1];
  u.onend = next; u.onerror = next;
  speechSynthesis.speak(u);
}

// ============== SOS FOLLOW-UP QUESTIONS ==============
// Asked right AFTER dispatch (a unit is already moving), so questions never delay help. Answers go into the handover note.
async function askFollowUps(dispatches, text, t) {
  AppState.fuTargets = dispatches;
  try {
    const d = await api('/api/followup', { text, category: t.category });
    if (d.status !== 'success' || !d.questions?.length) return;
    AppState.fuQs = d.questions;
    $('fu-list').innerHTML = d.questions.map((x, i) => `<div class="space-y-1.5"><p class="text-slate-200 font-medium">${esc(x.q)}</p>
      <div class="flex flex-wrap gap-1.5">${(x.options || []).map(o => `<button data-v="${esc(o)}" onclick="fuPick(${i}, this.dataset.v)" class="px-2.5 py-1 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200">${esc(o)}</button>`).join('')}</div>
      <input id="fu-a-${i}" placeholder="Tap an answer or type" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-white placeholder-slate-500"></div>`).join('');
    $('followup-modal').classList.remove('hidden');
  } catch (e) { /* optional step */ }
}
function fuPick(i, v) { const el = $(`fu-a-${i}`); if (el) el.value = v; }
function closeFollowUps() { $('followup-modal').classList.add('hidden'); }
async function submitFollowUps() {
  const answers = (AppState.fuQs || []).map((x, i) => ({ q: x.q, a: ($(`fu-a-${i}`)?.value || '').trim() })).filter(x => x.a);
  closeFollowUps();
  if (answers.length) await Promise.all((AppState.fuTargets || []).map(d => pushDetails(d, { answers })));
}

// ============== HANDOVER NOTE + PHOTO ASSESSMENT ==============
function photoBrief() {   // latest injury scan (last 30 min) goes to the ambulance crew
  const a = AppState.latestAnalysis;
  return a && Date.now() - (AppState.latestAnalysisTs || 0) < 1800000
    ? { detected_injury: a.detected_injury, anatomical_region: a.anatomical_region, severity_code: a.severity_code, damage_assessment: a.damage_assessment } : null;
}
async function pushDetails(d, body) {
  const token = (AppState.dispatches[d.id]?.share_url || d.share_url || '').split('/').pop();
  try {
    const r = await (await fetch(`/api/incident/${d.id}/details`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ ...body, token }) })).json();
    if (r.status === 'success' && AppState.dispatches[d.id]) { AppState.dispatches[d.id].handover = r.handover; updateDispatchBanner(); }
  } catch (e) { /* the note keeps its previous version */ }
}
function attachPhotoToActive() {
  const photo = photoBrief();
  if (photo) dispatchList().filter(d => d.station_type === 'hospital' && !['CANCELLED', 'RESOLVED', 'CLOSED', 'AT_HOSPITAL'].includes(d.status)).forEach(d => pushDetails(d, { photo }));
}
function hospitalBlock(d) {   // shown once a hospital is allotted
  const h = d.hospital_status;
  if (!h || d.station_type !== 'hospital') return '';
  return `<div class="mt-1 p-2 rounded-lg bg-slate-950 border border-slate-800 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px] text-slate-300">
    <span class="col-span-2 font-semibold text-slate-100">${esc(d.station_name)} right now</span>
    <span>Patients in hospital</span><b class="text-right text-slate-100">${esc(h.patients_in_hospital)}</b>
    <span>Emergency ward</span><b class="text-right text-slate-100">${esc(h.er_patients)}/${esc(h.er_capacity)} (${esc(h.er_load)})</b>
    <span>Appointments today</span><b class="text-right text-slate-100">${h.appointments_today ? esc(h.appointments_today) : 'None'}</b>
    ${h.appointments_today ? `<span>Waiting now</span><b class="text-right text-slate-100">${esc(h.appointments_waiting)}</b>` : ''}
    ${h.demo ? '<span class="col-span-2 text-slate-500">Demo figures, not live hospital data.</span>' : ''}</div>`;
}
function cardExtras(d) {
  const note = d.handover ? `<details class="rounded-lg bg-slate-950 border border-slate-800 p-2"><summary class="cursor-pointer text-[11px] font-semibold text-slate-200">Responder handover note</summary><p class="mt-1 whitespace-pre-line text-[11px] text-slate-300">${esc(d.handover)}</p></details>` : '';
  const rate = d.station?.id ? `<button onclick="openFeedback('${esc(d.station.id)}')" class="text-[11px] underline text-slate-400 hover:text-white">Rate ${esc(d.station_name)}</button>` : '';
  const hold = d.held ? `<p class="text-amber-300 text-[11px]">On hold: ${esc(d.held_reason)}</p>` : '';
  return hold + hospitalBlock(d) + note + rate;
}

// ============== FEEDBACK PAGES (hospitals, police, fire) ==============
const FB = { station: null, rating: 0 };
const TYPE_LABEL = { hospital: 'Hospital', police_station: 'Police station', fire_station: 'Fire & rescue station' };
const starText = n => '★'.repeat(Math.round(n)) + '☆'.repeat(5 - Math.round(n));

async function loadRatings(items) {
  try {
    const d = await (await fetch(`/api/feedback-summary?ids=${encodeURIComponent(items.map(s => s.id).slice(0, 60).join(','))}`)).json();
    document.querySelectorAll('[data-rating]').forEach(el => { const r = d.ratings?.[el.dataset.rating]; el.textContent = r && r.count ? `${starText(r.avg)} ${r.avg} (${r.count})` : 'No reviews yet'; });
  } catch (e) { /* ratings are optional */ }
}
function openFeedback(id) {
  const s = Object.values(AppState.nearbyStations).flat().find(x => x.id === id) || dispatchList().map(d => d.station).find(x => x && x.id === id);
  if (!s) { alert('Facility details are not loaded yet.'); return; }
  FB.station = s; FB.rating = 0;
  $('fb-comment').value = ''; $('fb-msg').textContent = '';
  fbPaint();
  switchView('view-feedback');
  loadFeedback();
}
function fbSet(n) { FB.rating = n; fbPaint(); }
function fbPaint() { document.querySelectorAll('#fb-stars button').forEach((b, i) => { b.classList.toggle('text-amber-400', i < FB.rating); b.classList.toggle('text-slate-600', i >= FB.rating); }); }
async function loadFeedback() {
  const s = FB.station;
  try {
    const d = await (await fetch(`/api/feedback/${encodeURIComponent(s.id)}`)).json();
    $('fb-head').innerHTML = `<div class="flex items-start justify-between gap-3"><div class="min-w-0"><h2 class="text-xl font-bold text-white">${esc(s.name)}</h2>
      <p class="text-xs text-slate-400">${esc(TYPE_LABEL[s.type] || '')}${s.address ? ` • ${esc(s.address)}` : ''}</p></div>
      <div class="text-right shrink-0"><div class="text-3xl font-bold text-amber-400">${d.count ? d.avg : '-'}</div><div class="text-xs text-amber-400">${starText(d.avg)}</div><div class="text-[11px] text-slate-400">${d.count} review${d.count === 1 ? '' : 's'}</div></div></div>
      <div class="mt-3 space-y-1">${[5, 4, 3, 2, 1].map(n => `<div class="flex items-center gap-2 text-[11px] text-slate-400"><span class="w-3">${n}</span><div class="flex-1 h-1.5 bg-slate-800 rounded"><div class="h-full bg-amber-500 rounded" style="width:${d.count ? Math.round(d.dist[n] / d.count * 100) : 0}%"></div></div><span class="w-6 text-right">${d.dist[n]}</span></div>`).join('')}</div>`;
    $('fb-list').innerHTML = (d.reviews || []).map(r => `<div class="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs space-y-1"><div class="flex justify-between"><b class="text-slate-100">${esc(r.name)}</b><span class="text-slate-500">${esc(new Date(r.ts * 1000).toLocaleDateString())}</span></div>
      <div class="text-amber-400">${starText(r.rating)}</div>${r.comment ? `<p class="text-slate-300">${esc(r.comment)}</p>` : ''}</div>`).join('') || '<p class="text-xs text-slate-500">No reviews yet. Be the first to share your experience.</p>';
  } catch (e) { $('fb-head').textContent = 'Could not load reviews. Is the server running?'; }
}
async function submitFeedback() {
  const s = FB.station;
  if (!FB.rating) { $('fb-msg').textContent = 'Tap the stars to choose a rating.'; return; }
  try {
    const d = await api('/api/feedback', { station_id: s.id, station_name: s.name, station_type: s.type, rating: FB.rating, comment: $('fb-comment').value });
    $('fb-msg').textContent = d.status === 'success' ? 'Thank you, your review was saved.' : d.message;
    if (d.status === 'success') { $('fb-comment').value = ''; FB.rating = 0; fbPaint(); loadFeedback(); }
  } catch (e) { $('fb-msg').textContent = 'Server unreachable.'; }
}


// ============== ADMIN SORT (priority) ==============
// P1 is the highest priority. Finished cases always stay at the bottom; ties keep the server's queue order (sort is stable).
function adminSorted() {
  const mode = sessionStorage.getItem('rapidaid_admin_sort') || 'default', list = [...AppState.incidents];
  if (mode === 'default') return list;
  const dir = mode === 'high' ? 1 : -1;
  return list.sort((a, b) => (DONE.includes(a.status) - DONE.includes(b.status)) || dir * (a.priority - b.priority));
}
function setAdminSort(v) { sessionStorage.setItem('rapidaid_admin_sort', v); refreshAdminQueue(true); }
