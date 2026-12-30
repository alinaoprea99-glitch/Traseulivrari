# Routyx / Trasee Curieri — dispecerat livrări (București/Ilfov)

Static web app (no build step) + Firebase. Comunică cu utilizatoarea în română.

## Fișiere
- `index.html` + `app.js` (~6300 linii) — dispecer: import comenzi, geocodare, repartizare, trasee, hartă, mesaje clienți, rapoarte. **Nu citi app.js întreg** — caută cu grep funcția/zona exactă.
- `curier.html` + `curier.js` — aplicația curierului (GPS, confirmare livrare, push FCM).
- `tracking.html` + `tracking.js` — pagina de urmărire pentru client.
- `functions/index.js` — Cloud Functions (europe-west1): `geocodeAddressFallback` (Google, după Nominatim), `syncCourierRunToStops` (+ scrie `deliveries/`), `syncClientResponseToCourierRun` (push).
- `firestore.rules` — dispecerul e hardcodat pe email (single-tenant).
- `sw.js` — singurul service worker (shell + push), comun pentru index și curier.
- `mac-tools/trimite-mesaje.js` — trimitere SMS/iMessage de pe Mac (rulat de ea în Terminal.app).
- `pwa/` — copie veche (aug 2026), ignorată la hosting. Nu edita.

## Firestore
- `dispatcherData/{couriers,addresses,routes,verifiedAddresses,greetingNames}` — documente blob (limită 1 MiB! geometriile sunt polyline encodat).
- `courierRuns/{runId}` — traseul curierului (mare, nu încărca toate).
- `stops/{stopId}` — vedere îngustă pentru client; `clients/`, `courierLinks/`.
- `deliveries/{stopId}` — istoric pentru Rapoarte, scris de function.

## Deploy și unelte
- Live: https://delivery-app-ro-d24aa.web.app — **doar** prin `~/.npm-global/bin/firebase deploy --only hosting` (functions: `--only functions`). Push-ul pe GitHub NU actualizează site-ul live.
- După modificări în app.js/curier.js, crește `?v=` din `<script src>` (index.html / curier.html).
- Verificare: `node --check app.js`.
- gcloud: `CLOUDSDK_PYTHON=/Library/Frameworks/Python.framework/Versions/3.12/bin/python3 ~/google-cloud-sdk/bin/gcloud ...`
- `git push` dă 403 → ea face push din GitHub Desktop; verifică apoi cu `git fetch origin && git log -1 --oneline origin/main`.

## Reguli de lucru
- Cere aprobare înainte de: deploy, commit/push, modificarea datelor live, resurse cloud/billing, decizii de arhitectură.
- Livrarea e mereu a doua zi după trimiterea traseelor/SMS-urilor.
- Economie de tokens: grep țintit în loc de citit fișiere mari; fără capturi de ecran/browser decât dacă e chiar necesar; răspunsuri scurte. Dacă sarcina e simplă (text, stil, deploy de rutină), sugerează `/model sonnet`; dacă se schimbă subiectul, sugerează `/clear`.
