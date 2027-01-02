import { normalizeCarparksPayload } from "../../js/engine.js";

const INFO_ZH_URL =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&vehicleTypes=privateCar&lang=zh_TW";
const INFO_EN_URL =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&vehicleTypes=privateCar&lang=en_US";
const VACANCY_URL =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy&vehicleTypes=privateCar";

const INFO_TTL_MS = 12 * 60 * 60 * 1000; // 12h warm container cache
const VAC_TTL_MS = 120 * 1000; // 2 min live vacancy cache
const UPSTREAM_TIMEOUT_MS = 8000;

let cachedInfoZh = null;
let cachedInfoEn = null;
let infoExpiresAt = 0;
let cachedVacancy = null;
let vacExpiresAt = 0;
let cachedNormalized = null;
let lastUpdatedAt = 0;
let inflight = null;

function makeTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function ensureFreshCarparks(fetchImpl = fetch) {
  const now = Date.now();
  const needInfo = !cachedInfoZh || now >= infoExpiresAt;
  const needVac = !cachedVacancy || now >= vacExpiresAt;

  if (!needInfo && !needVac && cachedNormalized) {
    return { carparks: cachedNormalized, stale: false, updatedAt: lastUpdatedAt };
  }

  if (inflight) {
    await inflight;
    return { carparks: cachedNormalized || [], stale: false, updatedAt: lastUpdatedAt };
  }

  inflight = (async () => {
    const tasks = [];
    if (needInfo) {
      tasks.push(
        fetchImpl(INFO_ZH_URL, { signal: makeTimeoutSignal(UPSTREAM_TIMEOUT_MS) }).then(async (r) => {
          if (!r.ok) throw new Error(`Carpark info ZH HTTP ${r.status}`);
          cachedInfoZh = await r.json();
        })
      );
      tasks.push(
        fetchImpl(INFO_EN_URL, { signal: makeTimeoutSignal(UPSTREAM_TIMEOUT_MS) })
          .then(async (r) => {
            if (r.ok) cachedInfoEn = await r.json();
          })
          .catch(() => {})
      );
    }
    if (needVac) {
      tasks.push(
        fetchImpl(VACANCY_URL, { signal: makeTimeoutSignal(UPSTREAM_TIMEOUT_MS) }).then(async (r) => {
          if (!r.ok) throw new Error(`Carpark vacancy HTTP ${r.status}`);
          cachedVacancy = await r.json();
        })
      );
    }
    await Promise.all(tasks);
    const doneAt = Date.now();
    if (needInfo) infoExpiresAt = doneAt + INFO_TTL_MS;
    if (needVac) vacExpiresAt = doneAt + VAC_TTL_MS;
    cachedNormalized = normalizeCarparksPayload(cachedInfoZh, cachedInfoEn, cachedVacancy);
    lastUpdatedAt = doneAt;
  })();

  try {
    await inflight;
    return { carparks: cachedNormalized || [], stale: false, updatedAt: lastUpdatedAt };
  } catch (err) {
    if (cachedNormalized && cachedNormalized.length > 0) {
      return { carparks: cachedNormalized, stale: true, updatedAt: lastUpdatedAt };
    }
    throw err;
  } finally {
    inflight = null;
  }
}

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=60, s-maxage=90, stale-while-revalidate=120",
    "Access-Control-Allow-Origin": "*",
  };

  if (event && event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  try {
    const res = await ensureFreshCarparks();
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ok: true,
        source: "DATA.GOV.HK",
        stale: res.stale,
        updatedAt: res.updatedAt,
        count: res.carparks.length,
        carparks: res.carparks,
      }),
    };
  } catch (err) {
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({
        ok: false,
        error: err && err.message ? err.message : "Carpark API unavailable",
      }),
    };
  }
}
