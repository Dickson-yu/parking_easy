import {
  SpatialBayIndex,
  mergeSpaceAndOccupancy,
  parseOccupancyCsv,
  parseSpacesCsv,
  searchPlacesFuzzy,
} from "../../js/engine.js";

const DIRECT_SPACE_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const DIRECT_OCC_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv";

const SPACE_TTL_MS = 12 * 60 * 60 * 1000; // 12h warm container cache
const OCC_TTL_MS = 55 * 1000; // Align closely with DATA.GOV.HK s-maxage=60
const UPSTREAM_TIMEOUT_MS = 8000;

let cachedSpaces = null;
let spaceExpiresAt = 0;
let occExpiresAt = 0;
let occEtag = null;
let occLastModified = null;
let occLastModifiedRaw = null;
let lastFeedNotModified = false;
let lastRefreshStale = false;
let spatialIndex = new SpatialBayIndex();
let inflightRefresh = null;

function parseHttpDateMs(val) {
  if (!val) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function makeTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function ensureFreshIndex(fetchImpl = fetch) {
  const now = Date.now();
  const needSpaces = !cachedSpaces || now >= spaceExpiresAt;
  const needOcc = !cachedSpaces || now >= occExpiresAt;

  if (!needSpaces && !needOcc) {
    lastRefreshStale = false;
    return spatialIndex;
  }

  if (inflightRefresh) {
    await inflightRefresh;
    return spatialIndex;
  }

  inflightRefresh = (async () => {
    const tasks = [];
    let newSpaces = null;
    let newOccMap = null;
    let occWas304 = false;

    if (needSpaces) {
      const spaceSignal = makeTimeoutSignal(UPSTREAM_TIMEOUT_MS);
      const spaceOpts = spaceSignal ? { signal: spaceSignal } : undefined;
      tasks.push(
        fetchImpl(DIRECT_SPACE_URL, spaceOpts).then(async (r) => {
          if (!r.ok) throw new Error(`Space CSV HTTP ${r.status}`);
          newSpaces = parseSpacesCsv(await r.text());
        })
      );
    }

    if (needOcc) {
      const reqHeaders = {};
      if (occEtag && !needSpaces && spatialIndex.bays.length > 0) {
        reqHeaders["If-None-Match"] = occEtag;
      }
      const occSignal = makeTimeoutSignal(UPSTREAM_TIMEOUT_MS);
      const occOpts = occSignal
        ? { headers: reqHeaders, signal: occSignal }
        : { headers: reqHeaders };
      tasks.push(
        fetchImpl(DIRECT_OCC_URL, occOpts).then(async (r) => {
          if (r.status === 304) {
            occWas304 = true;
            return;
          }
          if (!r.ok) throw new Error(`Occupancy CSV HTTP ${r.status}`);
          const etag = r.headers.get("etag");
          const lastModRaw = r.headers.get("last-modified");
          if (etag) occEtag = etag;
          if (lastModRaw) {
            occLastModifiedRaw = lastModRaw;
            occLastModified = parseHttpDateMs(lastModRaw);
          }
          newOccMap = parseOccupancyCsv(await r.text());
        })
      );
    }

    await Promise.all(tasks);

    if (newSpaces) {
      cachedSpaces = newSpaces;
      spaceExpiresAt = Date.now() + SPACE_TTL_MS;
      const merged = mergeSpaceAndOccupancy(cachedSpaces, newOccMap || new Map());
      spatialIndex.rebuild(merged);
    } else if (newOccMap) {
      spatialIndex.applyOccupancyMap(newOccMap);
    }
    if (newOccMap || occWas304) {
      lastFeedNotModified = occWas304;
      occExpiresAt = Date.now() + OCC_TTL_MS;
    }
    lastRefreshStale = false;
  })();

  try {
    await inflightRefresh;
  } catch (err) {
    if (spatialIndex.bays.length > 0) {
      // Serve last known good warm index on transient upstream failure
      lastRefreshStale = true;
      occExpiresAt = Date.now() + 10000;
      return spatialIndex;
    }
    throw err;
  } finally {
    inflightRefresh = null;
  }
  return spatialIndex;
}

export function resetCacheForTest() {
  cachedSpaces = null;
  spaceExpiresAt = 0;
  occExpiresAt = 0;
  occEtag = null;
  occLastModified = null;
  occLastModifiedRaw = null;
  lastFeedNotModified = false;
  lastRefreshStale = false;
  spatialIndex = new SpatialBayIndex();
  inflightRefresh = null;
}

export async function handleBaysRequest(request, fetchImpl = fetch) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=15, s-maxage=60, stale-while-revalidate=15",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  try {
    const url = new URL(request.url);
    const searchQuery = (url.searchParams.get("q") || "").trim();
    if (searchQuery) {
      const index = await ensureFreshIndex(fetchImpl);
      const matches = searchPlacesFuzzy(searchQuery, { index, carparks: [], limit: 6 }).map((m) => ({
        type: m.type,
        titleTc: m.titleTc,
        titleEn: m.titleEn,
        subTc: m.subTc,
        subEn: m.subEn,
        lat: m.lat,
        lng: m.lng,
        bay: m.bay || null,
      }));
      return new Response(
        JSON.stringify({ ok: true, count: matches.length, results: matches }),
        {
          status: 200,
          headers: { ...headers, "Cache-Control": "public, max-age=300, s-maxage=3600" },
        }
      );
    }

    const minLat = parseFloat(url.searchParams.get("minLat") ?? "22.12");
    const maxLat = parseFloat(url.searchParams.get("maxLat") ?? "22.60");
    const minLng = parseFloat(url.searchParams.get("minLng") ?? "113.80");
    const maxLng = parseFloat(url.searchParams.get("maxLng") ?? "114.48");
    const vehicleType = (url.searchParams.get("vehicleType") || "ALL").toUpperCase();
    const lpp = url.searchParams.get("lpp") || "ALL";

    if (
      !Number.isFinite(minLat) ||
      !Number.isFinite(maxLat) ||
      !Number.isFinite(minLng) ||
      !Number.isFinite(maxLng) ||
      minLat > maxLat ||
      minLng > maxLng
    ) {
      return new Response(JSON.stringify({ error: "Invalid bounding box parameters" }), {
        status: 400,
        headers,
      });
    }

    const index = await ensureFreshIndex(fetchImpl);
    const bays = index.queryBBox(minLat, maxLat, minLng, maxLng, vehicleType, lpp);
    const resHeaders = lastRefreshStale
      ? { ...headers, "Cache-Control": "public, max-age=5, s-maxage=10" }
      : headers;

    return new Response(
      JSON.stringify({
        updatedAt: occLastModified || Date.now(),
        feedUpdatedAt: occLastModified,
        feedLastModified: occLastModifiedRaw,
        feedNotModified: lastFeedNotModified,
        stale: lastRefreshStale,
        totalIndexed: index.bays.length,
        count: bays.length,
        bays,
      }),
      { status: 200, headers: resHeaders }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: "Failed to fetch DATA.GOV.HK parking feeds",
        detail: err instanceof Error ? err.message : String(err),
      }),
      {
        status: 502,
        headers: {
          ...headers,
          "Cache-Control": "no-store",
        },
      }
    );
  }
}

export default async (request) => handleBaysRequest(request, fetch);
