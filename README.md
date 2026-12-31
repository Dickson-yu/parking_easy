# Parking Easy — HK Smart Parking Meter Monitor

High-speed, mobile-first Hong Kong smart parking meter availability & wait-time monitor powered by official **DATA.GOV.HK** Transport Department open data.

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/Dickson-yu/parking_easy)

## Features

- **Real-Time DATA.GOV.HK Feeds**: Live metered bay occupancy (`occupancystatus.csv`) joined with official meter locations (`parkingspaces.csv`), with automatic edge caching (`/api/bays` Netlify Function) and IndexedDB 24h static-space caching.
- **Official Transport Department Schedule Accuracy**:
  - All 27 official `OperatingPeriod` codes (`A/3A`, `B/3B`, `D/3D`, `E/3E`, `F/3F`, `G/3G`, `H/3H`, `J/4J/7J`, `N/4N`, `P/4P`, `Q/4Q`, `S/4S`, `T/5T`).
  - Built-in **2026 & 2027 Hong Kong General Holidays** (GovHK) so public holiday rules apply automatically.
  - Distinct **`NO PK`** warning state for active No-Parking periods (`P/4P` Sundays, `S/4S` Mon–Fri 08:00–17:00).
  - Honest handling of unknown/offline sensors (`?` / `OCC`) without fabricating arrival times.
- **60fps High-Speed Map Engine**:
  - Uniform 2D `SpatialBayIndex` for O(k) viewport bounding-box queries across all ~18,000 HK metered bays (<0.5 ms/frame).
  - O(1) `PixelCollisionHash` + keyed Leaflet DOM diffing for stutter-free slider drags and panning.
  - Multi-zoom LOD: **District View** (Z12–14) → **Street View** (Z15–16) → **Bay View** (Z17–20).
- **Tunable Wait-Time Slider**: Adjust the *Prime to Wait* window (`5m`–`60m` before meter limit), toggle `HH:MM` arrival time vs. elapsed duration, filter by vehicle type & duration limit, and search by Bay ID, Pole ID, or English / Traditional Chinese street name.

## Project Structure

- `index.html` — App shell & UI controls
- `styles.css` — Responsive mobile-first styles
- `js/engine.js` — Zero-dependency spatial index, TD schedule evaluator, CSV parser & collision hash
- `js/app.js` — Browser controller, IndexedDB cache, keyed DOM diffing & map interactions
- `netlify.toml` — Netlify build, headers & `/api/bays` redirect configuration
- `netlify/functions/bays.mjs` — Edge-cached bbox-filtered JSON proxy for DATA.GOV.HK
- `tests/self-test.mjs` — Automated accuracy, stability & 18,000-bay speed benchmark suite

## Run Self-Tests

```bash
npm test
```

## Deploy to Netlify

Click the **Deploy to Netlify** button above, or connect `Dickson-yu/parking_easy` in Netlify (**Add new site → Import an existing project → GitHub**). Netlify will automatically detect `netlify.toml` and deploy both the static site and the `/api/bays` edge-cached serverless function.
