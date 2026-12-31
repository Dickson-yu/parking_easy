import {
  SpatialBayIndex,
  mergeSpaceAndOccupancy,
  parseOccupancyCsv,
  parseSpacesCsv,
} from "../../js/engine.js";

const DIRECT_SPACE_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const DIRECT_OCC_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv";

const SPACE_TTL_MS = 12 * 60 * 60 * 1000; // 12h warm container cache
const OCC_TTL_MS = 30 * 1000; // 30s occupancy cache

let cachedSpaces = null;
let spaceExpiresAt = 0;
let occExpiresAt = 0;
let spatialIndex = new SpatialBayIndex();
let inflightRefresh = null;

async function ensureFreshIndex(fetchImpl = fetch) {
  const now = Date.now();
  const needSpaces = !cachedSpaces || now >= spaceExpiresAt;
  const needOcc = !cachedSpaces || now >= occExpiresAt;

  if (!needSpaces && !needOcc) {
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

    if (needSpaces) {
      tasks.push(
        fetchImpl(DIRECT_SPACE_URL).then(async (r) => {
          if (!r.ok) throw new Error(`Space CSV HTTP ${r.status}`);
          newSpaces = parseSpacesCsv(await r.text());
        })
      );
    }

    if (needOcc) {
      tasks.push(
        fetchImpl(DIRECT_OCC_URL).then(async (r) => {
          if (!r.ok) throw new Error(`Occupancy CSV HTTP ${r.status}`);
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
    if (newOccMap) {
      occExpiresAt = Date.now() + OCC_TTL_MS;
    }
  })();

  try {
    await inflightRefresh;
  } finally {
    inflightRefresh = null;
  }
  return spatialIndex;
}

export function resetCacheForTest() {
  cachedSpaces = null;
  spaceExpiresAt = 0;
  occExpiresAt = 0;
  spatialIndex = new SpatialBayIndex();
  inflightRefresh = null;
}

export async function handleBaysRequest(request, fetchImpl = fetch) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=15, s-maxage=30, stale-while-revalidate=30",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  try {
    const url = new URL(request.url);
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

    return new Response(
      JSON.stringify({
        updatedAt: Date.now(),
        totalIndexed: index.bays.length,
        count: bays.length,
        bays,
      }),
      { status: 200, headers }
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
