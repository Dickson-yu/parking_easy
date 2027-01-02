const ALS_URL = "https://www.als.ogcio.gov.hk/lookup";
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const TIMEOUT_MS = 5000;
const CACHE_MAX = 400;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const memCache = new Map();

function makeSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function parseAlsResults(json) {
  const list = (json && Array.isArray(json.SuggestedAddress) && json.SuggestedAddress) || [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const addr = item && item.Address;
    const prem = addr && addr.PremisesAddress;
    const geo = prem && prem.GeospatialInformation;
    const g = Array.isArray(geo) ? geo[0] : geo;
    const lat = Number(g && g.Latitude);
    const lng = Number(g && g.Longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < 22.1 || lat > 22.62 || lng < 113.78 || lng > 114.5) continue;

    const chi = prem.ChiPremisesAddress || {};
    const eng = prem.EngPremisesAddress || {};
    const titleTc =
      chi.BuildingName ||
      (chi.ChiStreet && chi.ChiStreet.StreetName) ||
      (chi.ChiEstate && chi.ChiEstate.EstateName) ||
      "";
    const titleEn =
      eng.BuildingName ||
      (eng.EngStreet && eng.EngStreet.StreetName) ||
      (eng.EngEstate && eng.EngEstate.EstateName) ||
      titleTc;
    const subTc = (chi.ChiDistrict && chi.ChiDistrict.DcDistrict) || chi.Region || "";
    const subEn = (eng.EngDistrict && eng.EngDistrict.DcDistrict) || eng.Region || "";
    if (!titleTc && !titleEn) continue;
    out.push({
      type: "address",
      titleTc: titleTc || titleEn,
      titleEn: titleEn || titleTc,
      subTc,
      subEn,
      lat,
      lng,
    });
  }
  return out;
}

function parseNominatimResults(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const row = arr[i];
    const lat = Number(row && row.lat);
    const lng = Number(row && row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < 22.1 || lat > 22.62 || lng < 113.78 || lng > 114.5) continue;
    const name = String(row.name || (row.display_name || "").split(",")[0] || "").trim();
    if (!name) continue;
    const sub = String(row.display_name || "")
      .split(",")
      .slice(1, 3)
      .map((s) => s.trim())
      .join(", ");
    out.push({
      type: "address",
      titleTc: name,
      titleEn: name,
      subTc: sub,
      subEn: sub,
      lat,
      lng,
    });
  }
  return out;
}

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
    "Access-Control-Allow-Origin": "*",
  };

  if (event && event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  const q = String((event && event.queryStringParameters && event.queryStringParameters.q) || "").trim();
  if (q.length < 2 || q.length > 80) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ ok: true, results: [] }),
    };
  }

  const cacheKey = q.toLowerCase();
  const hit = memCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) {
    return { statusCode: 200, headers, body: hit.body };
  }

  let results = [];
  // 1. Official HK Gov OGCIO Address Lookup Service (free, keyless, EN+TC)
  try {
    const alsResp = await fetch(`${ALS_URL}?q=${encodeURIComponent(q)}&n=6`, {
      headers: { Accept: "application/json" },
      signal: makeSignal(TIMEOUT_MS),
    });
    if (alsResp.ok) {
      results = parseAlsResults(await alsResp.json());
    }
  } catch {
    /* fall through to Nominatim */
  }

  // 2. HK-bounded OpenStreetMap Nominatim fallback
  if (results.length === 0) {
    try {
      const nomUrl = `${NOMINATIM_URL}?format=jsonv2&countrycodes=hk&limit=6&accept-language=zh-HK,en&q=${encodeURIComponent(q)}`;
      const nomResp = await fetch(nomUrl, {
        headers: { "User-Agent": "ParkingEasyHK/1.0 (https://park-easy-now.netlify.app)" },
        signal: makeSignal(TIMEOUT_MS),
      });
      if (nomResp.ok) {
        results = parseNominatimResults(await nomResp.json());
      }
    } catch {
      /* return empty cleanly */
    }
  }

  const body = JSON.stringify({ ok: true, count: results.length, results: results.slice(0, 6) });
  if (memCache.size >= CACHE_MAX) {
    const firstKey = memCache.keys().next().value;
    if (firstKey !== undefined) memCache.delete(firstKey);
  }
  memCache.set(cacheKey, { body, expiresAt: Date.now() + CACHE_TTL_MS });

  return { statusCode: 200, headers, body };
}
