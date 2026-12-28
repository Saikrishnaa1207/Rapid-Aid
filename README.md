# RapidAid

Emergency response demo app: AI triage, unit dispatch, live tracking and a family tracking link.
Hackathon prototype. **In a real emergency call 112.** Do not enter real medical data.

## Run locally
```
pip install -r requirements.txt
python server.py
```
Open http://localhost:5000

## Deploy on Render
New > Web Service > connect this repository.

| Setting | Value |
|---|---|
| Language | Python 3 |
| Build command | `pip install -r requirements.txt` |
| Start command | `python server.py` |
| Instance type | Free |

Environment variables:

| Name | Value |
|---|---|
| `GEMINI_API_KEY` | your Gemini key (never commit it) |
| `ADMIN_PIN` | a strong admin password |
| `TZ` | `Asia/Kolkata` |

Website https://rapid-aid-44dw.onrender.com/

## Free plan limits
- The app sleeps after 15 minutes without traffic and takes about a minute to wake.
- Profiles, reviews and active incidents are lost on restart.

## Team
- [@Saikrishnaa1207](https://github.com/Saikrishnaa1207)
- [@abinavkumark](https://github.com/abinavkumark)
- [@mohdfaarooq2607](https://github.com/mohdfaarooq2607)
