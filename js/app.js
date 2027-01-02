import {
  BayStabilityTracker,
  OPERATING_SCHEDULES,
  SpatialBayIndex,
  PixelCollisionHash,
  aggregateGroups,
  buildDemoBays,
  classifyBay,
  findNearbyAlternatives,
  formatDuration,
  formatHktFull,
  formatRate,
  formatTitleCase,
  getHktParts,
  mergeSpaceAndOccupancy,
  pad2,
  parseOccupancyCsv,
  parseSpacesCsv,
  summarizeBayStats,
} from "./engine.js?v=20270102zh";

/* ============================================================================
   1. CONSTANTS, HELPERS & INDEXEDDB PERSISTENT CACHE
   ============================================================================ */
const DIRECT_SPACE_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const DIRECT_OCC_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv";

const SPACE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const OCC_CACHE_TTL_MS = 50 * 1000; // 50s (< 60s poll interval to eliminate TTL drift!)
const BAY_STATS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const BAY_STATS_URL = "./data/bay-stats.json?v=20270102zh";
const PROXY_TIMEOUT_MS = 10000;
const DIRECT_TIMEOUT_MS = 15000;
const STREET_ZOOM_THRESHOLD = 17;
const DISTRICT_ZOOM_THRESHOLD = 15;
const MAX_BAY_MARKERS = 260;
const MAX_GROUP_MARKERS = 85;
const IDB_NAME = "parking_easy_cache_v1";
const IDB_STORE = "kv";

function onId(id, event, handler) {
  const el = document.getElementById(id);
  if (el) el.addEventListener(event, handler);
  return el;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const callerSignal = options.signal;
  let timedOut = false;

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

function openIdb() {
  return new Promise((resolve) => {
    if (!("indexedDB" in window)) return resolve(null);
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key, val) {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbDelete(key) {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ============================================================================
   2. ZERO-ALLOCATION BILINGUAL DICTIONARY (HK TRADITIONAL CHINESE / ENGLISH)
   Pre-compiled static lookup: <0.2ms instant toggle, zero network calls.
   ============================================================================ */
const UI_STRINGS = Object.freeze({
  zh: Object.freeze({
    docTitle: "泊車易 Parking Easy — 香港智能咪錶實時監察",
    brandTitle: "泊車易",
    phBadge: "公眾假期",
    searchPlaceholder: "錶位 / 街道",
    searchGo: "搜尋",
    jumpHv: "跑馬地",
    bestNearby: "★ 附近最佳",
    vtA: "私家車",
    vtG: "貨車",
    vtC: "旅遊巴",
    vtAll: "全部車種",
    lppAll: "全部",
    lpp120: "2小時",
    lpp60: "1小時",
    lpp30: "30分",
    freeDueOnly: "只看空位 + 快到期",
    kpiFree: "空位",
    kpiPrime: "快到期",
    kpiFresh: "已泊",
    kpiTopup: "長泊",
    kpiSuspect: "疑誤",
    sliderLabel: "快到期提示範圍",
    scale5: "5分",
    scale20: "20分（預設）",
    scale40: "40分",
    scale60: "60分",
    lblArrival: "到達時間 (HKT)",
    lblElapsed: "已停時間",
    lblRate: "時限及收費",
    lblHours: "收費時段",
    statsTitle: "歷史轉手率",
    statK30: "30日",
    statK60: "60日",
    statK1Y: "1年",
    statTurnover: "轉手率",
    within500m: "500米內",
    navGmaps: "Google Maps 導航",
    settingsTitle: "駕駛者設定",
    lblLang: "介面語言",
    lblDisplayMode: "錶位標籤顯示",
    optBoth: "到達時間 + 已停時間（預設）",
    optTime: "只顯示到達時間 (HH:MM)",
    optElapsed: "只顯示已停時間",
    lblRefreshSec: "自動更新頻率",
    optRef30: "每 30 秒",
    optRef60: "每 60 秒（預設）",
    optRef120: "每 2 分鐘",
    optRef0: "手動更新",
    lblTopupGrace: "長泊判定寬限",
    optGrace10: "超限時 10 分鐘",
    optGrace20: "超限時 20 分鐘（預設）",
    optGrace30: "超限時 30 分鐘",
    lblStartArea: "啟動位置",
    optAreaLast: "記住上次地圖位置",
    optAreaHv: "跑馬地／銅鑼灣",
    optArea568: "568 號柱（薄扶林）",
    optAreaGps: "我的 GPS 位置",
    lblHideTopup: "隱藏長泊／過夜車位",
    diagSourceLbl: "數據來源",
    diagBaysLbl: "已索引錶位",
    diagFeedLbl: "運輸署更新時間",
    diagStatsLbl: "歷史轉手數據",
    clearCache: "清除快取並重新連接",
  }),
  en: Object.freeze({
    docTitle: "Parking Easy — HK Smart Meter Monitor",
    brandTitle: "Parking Easy",
    phBadge: "HK PH",
    searchPlaceholder: "Bay / Street",
    searchGo: "Go",
    jumpHv: "Happy Valley",
    bestNearby: "★ Best Nearby",
    vtA: "Private Car",
    vtG: "Goods Vehicle",
    vtC: "Coach",
    vtAll: "All Vehicles",
    lppAll: "All",
    lpp120: "2h",
    lpp60: "1h",
    lpp30: "30m",
    freeDueOnly: "Free + Due Soon",
    kpiFree: "Free",
    kpiPrime: "Due Soon",
    kpiFresh: "Parked",
    kpiTopup: "Long Stay",
    kpiSuspect: "Check",
    sliderLabel: "Due Soon Window",
    scale5: "5m",
    scale20: "20m (default)",
    scale40: "40m",
    scale60: "60m",
    lblArrival: "Arrival (HKT)",
    lblElapsed: "Elapsed",
    lblRate: "Meter Limit & Rate",
    lblHours: "Operating Hours",
    statsTitle: "Historical Turnover",
    statK30: "30D",
    statK60: "60D",
    statK1Y: "1Y",
    statTurnover: "turnover",
    within500m: "within 500m",
    navGmaps: "Navigate in Google Maps",
    settingsTitle: "Driver Settings",
    lblLang: "Language",
    lblDisplayMode: "Bay Pill Format",
    optBoth: "Parked + Elapsed (Default)",
    optTime: "Arrival Time (HH:MM)",
    optElapsed: "Elapsed Duration (1h 45m)",
    lblRefreshSec: "Auto-Refresh",
    optRef30: "Every 30s",
    optRef60: "Every 60s (Default)",
    optRef120: "Every 2 min",
    optRef0: "Manual Only",
    lblTopupGrace: "Long Stay Threshold",
    optGrace10: "10m past limit",
    optGrace20: "20m past limit (Default)",
    optGrace30: "30m past limit",
    lblStartArea: "Startup Area",
    optAreaLast: "Remember Last Map View",
    optAreaHv: "Happy Valley / CWB",
    optArea568: "Pole 568 (Pokfulam)",
    optAreaGps: "My GPS Location",
    lblHideTopup: "Hide Long Stay / Overnight Bays",
    diagSourceLbl: "Data Source",
    diagBaysLbl: "Indexed Bays",
    diagFeedLbl: "TD Feed Time",
    diagStatsLbl: "Turnover Stats",
    clearCache: "Clear Cache & Reconnect",
  }),
});

const DOW_LABELS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const DOW_LABELS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/* ============================================================================
   2B. DRIVER PREFERENCES & APP STATE
   ============================================================================ */
const PREFS_KEY = "parking_easy_prefs_v1";
const DEFAULT_PREFS = {
  lang: "zh",
  displayMode: "both",
  refreshSec: 60,
  topupGrace: 20,
  hideTopup: false,
  startArea: "last",
  lastView: null,
};

function getUrlLangOverride() {
  try {
    const p = new URLSearchParams(window.location.search).get("lang");
    if (p === "zh" || p === "en") return p;
  } catch {
    /* ignore */
  }
  return null;
}

function loadPrefs() {
  const urlLang = getUrlLangOverride();
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS, lang: urlLang || DEFAULT_PREFS.lang };
    const parsed = JSON.parse(raw);
    const lang = urlLang || (parsed.lang === "en" || parsed.lang === "zh" ? parsed.lang : DEFAULT_PREFS.lang);
    const displayMode = ["both", "time", "elapsed"].includes(parsed.displayMode)
      ? parsed.displayMode
      : DEFAULT_PREFS.displayMode;
    const refreshSec = [0, 30, 60, 120].includes(Number(parsed.refreshSec))
      ? Number(parsed.refreshSec)
      : DEFAULT_PREFS.refreshSec;
    const topupGrace = [10, 20, 30].includes(Number(parsed.topupGrace))
      ? Number(parsed.topupGrace)
      : DEFAULT_PREFS.topupGrace;
    const startArea = ["last", "hv", "568", "gps"].includes(parsed.startArea)
      ? parsed.startArea
      : DEFAULT_PREFS.startArea;
    const lv = parsed.lastView;
    const lastView =
      lv &&
      Number.isFinite(lv.lat) &&
      Number.isFinite(lv.lng) &&
      Number.isFinite(lv.zoom) &&
      lv.lat >= 22.0 &&
      lv.lat <= 22.7 &&
      lv.lng >= 113.7 &&
      lv.lng <= 114.6
        ? { lat: lv.lat, lng: lv.lng, zoom: Math.min(20, Math.max(12, Math.round(lv.zoom))) }
        : null;
    return {
      lang,
      displayMode,
      refreshSec,
      topupGrace,
      hideTopup: Boolean(parsed.hideTopup),
      startArea,
      lastView,
    };
  } catch {
    return { ...DEFAULT_PREFS, lang: urlLang || DEFAULT_PREFS.lang };
  }
}

function savePrefs() {
  try {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        lang: state.lang,
        displayMode: state.displayMode,
        refreshSec: state.refreshSec,
        topupGrace: state.topupGrace,
        hideTopup: state.hideTopup,
        startArea: state.startArea,
        lastView: state.lastView,
      })
    );
  } catch {
    /* ignore in restricted environments */
  }
}

const initialPrefs = loadPrefs();

const state = {
  lang: initialPrefs.lang,
  demoMode: false,
  hasLiveData: false,
  netlifyApiStatus: "unknown", // "unknown" | "available" | "unavailable"
  dataSourceKey: "connecting",
  statusInfo: { kind: "connecting", count: 0, feedTs: null, stale: false, isDemo: false },
  directSpaceCache: null,
  directSpaceExpiresAt: 0,
  directOccMap: null,
  directOccExpiresAt: 0,
  feedUpdatedAt: null,
  demoAnchorMs: Date.now(),
  tracker: new BayStabilityTracker(),
  displayMode: initialPrefs.displayMode,
  refreshSec: initialPrefs.refreshSec,
  topupGrace: initialPrefs.topupGrace,
  hideTopup: initialPrefs.hideTopup,
  startArea: initialPrefs.startArea,
  lastView: initialPrefs.lastView,
  waitWindow: 20,
  vehicleType: "A",
  lppFilter: "ALL",
  freePrimeOnly: false,
  index: new SpatialBayIndex(),
  bayStats: null,
  bayStatsMeta: null,
  lastSuspectCount: 0,
  selectedBayId: null,
  lastUpdatedMs: 0,
  fetchTimer: null,
  pollTimerId: null,
  abortCtrl: null,
  renderRaf: 0,
  isFetching: false,
};

/* ============================================================================
   3. LEAFLET MAP + TILE LAYER WITH FALLBACK
   ============================================================================ */
function getInitialMapView() {
  if (state.startArea === "568") {
    return { center: [22.268132, 114.130187], zoom: 18 };
  }
  if (state.startArea === "last" && state.lastView) {
    return { center: [state.lastView.lat, state.lastView.lng], zoom: state.lastView.zoom };
  }
  return { center: [22.2736, 114.1842], zoom: 17 };
}

const initialView = getInitialMapView();
const map = L.map("map", {
  center: initialView.center,
  zoom: initialView.zoom,
  minZoom: 12,
  maxZoom: 20,
  zoomControl: false,
  preferCanvas: true,
});

function addOsmPositronLayer() {
  return L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxNativeZoom: 19,
    maxZoom: 20,
    className: "positron-styled-tiles",
    attribution: "&copy; OpenStreetMap · DATA.GOV.HK",
  }).addTo(map);
}

// Keyless Positron-styled Esri Street Map (full HK EN+TC street labels) with automatic OSM fallback
const baseTileLayer = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
  {
    maxNativeZoom: 19,
    maxZoom: 20,
    className: "positron-styled-tiles",
    attribution: "&copy; Esri · DATA.GOV.HK",
  }
).addTo(map);

let osmFallbackActivated = false;
let baseTileErrorCount = 0;
baseTileLayer.on("tileerror", () => {
  baseTileErrorCount++;
  if (!osmFallbackActivated && baseTileErrorCount >= 3) {
    osmFallbackActivated = true;
    map.removeLayer(baseTileLayer);
    addOsmPositronLayer();
  }
});

const markerLayer = L.layerGroup().addTo(map);
let userGpsMarker = null;

// Keyed marker pools for 60fps in-place DOM diffing (no tear-down on slider drag!)
let activeRenderMode = null; // "bay" | "street" | "district"
const bayMarkerPool = new Map(); // bayId -> { marker, renderKind, tier, pillText, subText, dx, dy, selected, hasReset, lang }
const groupMarkerPool = new Map(); // groupKey -> { marker, sig }
const bayColliderSingle = new PixelCollisionHash(44, 23);
const bayColliderTwoLine = new PixelCollisionHash(52, 33);
const groupCollider = new PixelCollisionHash(118, 30);

/* ============================================================================
   4. DATA LOADING PIPELINE (NETLIFY /api/bays -> DIRECT DATA.GOV.HK -> DEMO)
   ============================================================================ */
async function fetchFromProxy(baseUrl, signal, forceRefresh = false) {
  const bounds = map.getBounds().pad(0.25);
  const params = new URLSearchParams({
    minLat: bounds.getSouth().toFixed(5),
    maxLat: bounds.getNorth().toFixed(5),
    minLng: bounds.getWest().toFixed(5),
    maxLng: bounds.getEast().toFixed(5),
  });
  if (state.vehicleType !== "ALL") {
    params.set("vehicleType", state.vehicleType);
  }
  const base = baseUrl.replace(/\/+$/, "");
  const endpoint = `${base}/api/bays?${params.toString()}`;
  const resp = await fetchWithTimeout(
    endpoint,
    { signal, cache: forceRefresh ? "no-cache" : "default" },
    PROXY_TIMEOUT_MS
  );
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    err.isStaticFallback = resp.status === 404;
    throw err;
  }
  const ct = resp.headers.get("content-type") || "";
  if (!ct.includes("application/json")) {
    const err = new Error("Non-JSON API response");
    err.isStaticFallback = true;
    throw err;
  }
  const data = await resp.json();
  if (!Array.isArray(data.bays)) {
    const err = new Error("Malformed API payload");
    err.isStaticFallback = false;
    throw err;
  }
  return data;
}

async function fetchDirectLiveData(signal, forceOccRefresh = false) {
  const now = Date.now();
  const tasks = [];
  let spacesChanged = false;

  // 1. Hydrate static spaces from IndexedDB for instant <15ms startup
  if (!state.directSpaceCache) {
    const cached = await idbGet("spaces_v2");
    if (cached && Array.isArray(cached.data) && cached.expiresAt > now) {
      state.directSpaceCache = cached.data;
      state.directSpaceExpiresAt = cached.expiresAt;
      spacesChanged = true;
    }
  }

  // 2. Fetch static spaces CSV only if absent or expired
  if (!state.directSpaceCache || now >= state.directSpaceExpiresAt) {
    tasks.push(
      fetchWithTimeout(DIRECT_SPACE_URL, { signal }, DIRECT_TIMEOUT_MS)
        .then((r) => {
          if (!r.ok) throw new Error(`Space CSV HTTP ${r.status}`);
          return r.text();
        })
        .then((text) => {
          const parsed = parseSpacesCsv(text);
          const expiresAt = Date.now() + SPACE_CACHE_TTL_MS;
          state.directSpaceCache = parsed;
          state.directSpaceExpiresAt = expiresAt;
          spacesChanged = true;
          idbSet("spaces_v2", { data: parsed, expiresAt });
        })
    );
  }

  // 3. Fetch live occupancy CSV without custom request headers (avoids CORS preflight failure on resource.data.one.gov.hk)
  if (forceOccRefresh || !state.directOccMap || now >= state.directOccExpiresAt) {
    tasks.push(
      fetchWithTimeout(DIRECT_OCC_URL, { signal, cache: "no-cache" }, DIRECT_TIMEOUT_MS)
        .then(async (r) => {
          if (!r.ok) throw new Error(`Occupancy CSV HTTP ${r.status}`);
          const lastMod = r.headers.get("last-modified");
          if (lastMod) {
            const ms = Date.parse(lastMod);
            if (Number.isFinite(ms)) state.feedUpdatedAt = ms;
          }
          state.directOccMap = parseOccupancyCsv(await r.text());
          state.directOccExpiresAt = Date.now() + OCC_CACHE_TTL_MS;
        })
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  // Rebuild spatial index ONLY when space geometry changes; otherwise patch occupancy in-place!
  if (spacesChanged || state.index.bays.length !== state.directSpaceCache.length) {
    const merged = mergeSpaceAndOccupancy(state.directSpaceCache, state.directOccMap);
    state.index.rebuild(merged);
  } else if (state.directOccMap) {
    state.index.applyOccupancyMap(state.directOccMap);
  }
}

async function loadBayStats(forceReload = false) {
  if (
    !forceReload &&
    typeof window !== "undefined" &&
    window.__EMBEDDED_BAY_STATS__ &&
    window.__EMBEDDED_BAY_STATS__.b
  ) {
    state.bayStats = window.__EMBEDDED_BAY_STATS__.b;
    state.bayStatsMeta = window.__EMBEDDED_BAY_STATS__.meta || null;
    updateDiagnostics();
    scheduleRender();
    return;
  }

  const now = Date.now();
  if (!forceReload) {
    const cached = await idbGet("bay_stats_v1");
    if (cached && cached.b && cached.expiresAt > now) {
      state.bayStats = cached.b;
      state.bayStatsMeta = cached.meta || null;
      updateDiagnostics();
      scheduleRender();
      return;
    }
  }

  try {
    const resp = await fetchWithTimeout(BAY_STATS_URL, { cache: forceReload ? "no-cache" : "default" }, 12000);
    if (!resp.ok) throw new Error(`Stats HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data || !data.b) throw new Error("Malformed bay-stats payload");
    state.bayStats = data.b;
    state.bayStatsMeta = data.meta || null;
    idbSet("bay_stats_v1", {
      b: data.b,
      meta: data.meta || null,
      expiresAt: Date.now() + BAY_STATS_TTL_MS,
    });
    updateDiagnostics();
    scheduleRender();
  } catch {
    if (
      typeof window !== "undefined" &&
      window.__EMBEDDED_BAY_STATS__ &&
      window.__EMBEDDED_BAY_STATS__.b
    ) {
      state.bayStats = window.__EMBEDDED_BAY_STATS__.b;
      state.bayStatsMeta = window.__EMBEDDED_BAY_STATS__.meta || null;
    }
    updateDiagnostics();
  }
}

function formatFeedSuffix(feedTs) {
  if (!feedTs || !Number.isFinite(feedTs)) return "";
  const p = getHktParts(feedTs);
  return state.lang === "zh"
    ? ` · 運輸署 ${pad2(p.hour)}:${pad2(p.minute)}`
    : ` · TD ${pad2(p.hour)}:${pad2(p.minute)}`;
}

function getDataSourceLabel() {
  const isZh = state.lang === "zh";
  switch (state.dataSourceKey) {
    case "edge":
      return isZh ? "實時雲端 (/api/bays)" : "Live Edge (/api/bays)";
    case "edge_cached":
      return isZh ? "實時雲端（快取）" : "Live Edge (cached)";
    case "direct":
      return isZh ? "直連 DATA.GOV.HK" : "Direct DATA.GOV.HK";
    case "retrying":
      return isZh ? "重試中（顯示上次實時數據）" : "Retrying (last live)";
    case "demo":
      return isZh ? "離線示範模式" : "Offline Demo";
    default:
      return isZh ? "連接中…" : "Connecting…";
  }
}

function setStatus(kind, extra = {}) {
  state.statusInfo = {
    kind,
    count: extra.count || 0,
    feedTs: extra.feedTs !== undefined ? extra.feedTs : state.feedUpdatedAt,
    stale: Boolean(extra.stale),
    isDemo: Boolean(extra.isDemo),
  };
  renderStatusHeader();
}

function renderStatusHeader() {
  const s = state.statusInfo;
  const isZh = state.lang === "zh";
  let text;
  switch (s.kind) {
    case "demo_hv":
      text = isZh ? "示範 · 跑馬地及 568 號柱" : "Demo · Happy Valley & Pole 568";
      break;
    case "syncing_edge":
      text = isZh ? "正在同步實時雲端…" : "Syncing Edge Live…";
      break;
    case "edge_live": {
      const staleTag = s.stale ? (isZh ? "（快取）" : " (cached)") : "";
      text = isZh
        ? `實時雲端 · ${s.count} 個錶位${formatFeedSuffix(s.feedTs)}${staleTag}`
        : `Live Edge · ${s.count} bays${formatFeedSuffix(s.feedTs)}${staleTag}`;
      break;
    }
    case "refreshing_live":
      text = isZh ? "正在更新實時車位…" : "Refreshing Live…";
      break;
    case "loading_live":
      text = isZh ? "正在載入全港咪錶…" : "Loading HK Meters…";
      break;
    case "direct_live":
      text = isZh
        ? `實時 · ${s.count.toLocaleString()} 個全港錶位${formatFeedSuffix(s.feedTs)}`
        : `Live · ${s.count.toLocaleString()} HK bays${formatFeedSuffix(s.feedTs)}`;
      break;
    case "retrying":
      text = isZh
        ? `重試中 · ${s.count.toLocaleString()} 個錶位${formatFeedSuffix(s.feedTs)}`
        : `Retrying · ${s.count.toLocaleString()} bays${formatFeedSuffix(s.feedTs)}`;
      break;
    case "offline_demo":
      text = isZh ? "離線 · 示範模式" : "Offline · Demo Mode";
      break;
    default:
      text = isZh ? "正在連接 DATA.GOV.HK…" : "Connecting live DATA.GOV.HK…";
  }
  updateStatusHeader(text, s.isDemo);
}

function setRefreshingUi(active) {
  state.isFetching = active;
  const btn = document.getElementById("refreshBtn");
  if (btn) btn.classList.toggle("spinning", active);
}

async function loadData(forceRefresh = false) {
  const nowMs = Date.now();

  // Never remain trapped in Demo Mode on manual refresh / auto-retry
  if (forceRefresh && state.demoMode) {
    state.demoMode = false;
  }

  if (state.demoMode) {
    if (state.index.bays.length === 0 || !state.demoAnchorMs) {
      state.demoAnchorMs = nowMs;
    }
    state.dataSourceKey = "demo";
    state.index.rebuild(buildDemoBays(state.demoAnchorMs));
    state.lastUpdatedMs = nowMs;
    setStatus("demo_hv", { isDemo: true });
    scheduleRender();
    return;
  }

  if (state.abortCtrl) state.abortCtrl.abort();
  state.abortCtrl = new AbortController();
  const { signal } = state.abortCtrl;
  setRefreshingUi(true);

  try {
    // Priority 1: Built-in Netlify Edge/Serverless Function (/api/bays) on hosted HTTPS origins
    const canTryNetlifyApi =
      window.location.protocol === "https:" &&
      window.location.hostname !== "localhost" &&
      window.location.hostname !== "127.0.0.1" &&
      state.netlifyApiStatus !== "unavailable";

    if (canTryNetlifyApi) {
      try {
        setStatus("syncing_edge");
        const data = await fetchFromProxy(window.location.origin, signal, forceRefresh);
        state.netlifyApiStatus = "available";
        state.hasLiveData = true;
        state.dataSourceKey = data.stale ? "edge_cached" : "edge";
        state.tracker.observe(data.bays, Date.now());
        if (Number.isFinite(data.feedUpdatedAt)) state.feedUpdatedAt = data.feedUpdatedAt;
        state.index.rebuild(data.bays);
        state.lastUpdatedMs = Date.now();
        setStatus("edge_live", {
          count: data.bays.length,
          feedTs: data.feedUpdatedAt,
          stale: data.stale,
        });
        scheduleRender();
        return;
      } catch (apiErr) {
        if (apiErr && apiErr.name === "AbortError") return;
        // Only permanently disable /api/bays on confirmed static host (404 / non-JSON HTML)
        if (apiErr && apiErr.isStaticFallback) {
          state.netlifyApiStatus = "unavailable";
        }
      }
    }

    // Priority 2: Direct Live DATA.GOV.HK CSV (with IndexedDB 24h space cache)
    setStatus(state.directSpaceCache ? "refreshing_live" : "loading_live");
    await fetchDirectLiveData(signal, forceRefresh);
    state.hasLiveData = true;
    state.dataSourceKey = "direct";
    state.tracker.observe(state.index.bays, Date.now());
    state.lastUpdatedMs = Date.now();
    setStatus("direct_live", { count: state.index.bays.length, feedTs: state.feedUpdatedAt });
    scheduleRender();
  } catch (err) {
    if (err && err.name === "AbortError") return;
    // Preserve last known live bays instead of wiping the map with Demo data
    if (state.hasLiveData && state.index.bays.length > 0) {
      state.dataSourceKey = "retrying";
      setStatus("retrying", { count: state.index.bays.length, feedTs: state.feedUpdatedAt });
      showToast(
        state.lang === "zh"
          ? "連線不穩 — 暫顯示上次實時數據（點擊右上角重試）"
          : "Connection issue — showing last live data (tap refresh to retry)"
      );
      scheduleRender();
    } else {
      state.demoMode = true;
      state.dataSourceKey = "demo";
      state.demoAnchorMs = Date.now();
      state.index.rebuild(buildDemoBays(state.demoAnchorMs));
      state.lastUpdatedMs = Date.now();
      setStatus("offline_demo", { isDemo: true });
      scheduleRender();
      showToast(
        state.lang === "zh"
          ? "此環境未能連接實時數據 — 已切換至示範模式"
          : "Live feed unavailable here — switched to Demo Mode"
      );
    }
  } finally {
    setRefreshingUi(false);
  }
}

function scheduleLiveReload() {
  const c = map.getCenter();
  state.lastView = { lat: Number(c.lat.toFixed(6)), lng: Number(c.lng.toFixed(6)), zoom: map.getZoom() };
  savePrefs();

  const usesViewportProxy = !state.demoMode && state.netlifyApiStatus === "available";
  if (!usesViewportProxy) {
    scheduleRender();
    return;
  }
  clearTimeout(state.fetchTimer);
  state.fetchTimer = setTimeout(() => loadData(false), 260);
}

/* ============================================================================
   5. RAF-COALESCED, KEYED-DIFFING RENDERER
   ============================================================================ */
function scheduleRender() {
  if (state.renderRaf) return;
  state.renderRaf = requestAnimationFrame(() => {
    state.renderRaf = 0;
    renderMap();
  });
}

function clearMarkerPools() {
  markerLayer.clearLayers();
  bayMarkerPool.clear();
  groupMarkerPool.clear();
}

function renderMap() {
  const nowMs = Date.now();
  const hktNow = getHktParts(nowMs);
  const zoom = map.getZoom();
  const bounds = map.getBounds().pad(0.12);

  // O(k) Spatial Grid Viewport Query (instead of O(18,000) full scan!)
  const candidates = state.index.queryBBox(
    bounds.getSouth(),
    bounds.getNorth(),
    bounds.getWest(),
    bounds.getEast(),
    state.vehicleType,
    state.lppFilter
  );

  // If Demo Mode is panned far away from demo bays, fallback KPIs to all filtered bays
  let sourceBays = candidates;
  if (sourceBays.length === 0 && state.demoMode && state.index.bays.length > 0) {
    sourceBays = state.index.bays.filter(
      (b) =>
        (state.vehicleType === "ALL" || b.vt === state.vehicleType) &&
        (state.lppFilter === "ALL" || String(b.lpp) === state.lppFilter)
    );
  }

  const opts = {
    hktNow,
    displayMode: state.displayMode,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    index: state.index,
    bayStats: state.bayStats,
    lang: state.lang,
  };

  let cFree = 0;
  let cPrime = 0;
  let cFresh = 0;
  let cTopup = 0;
  let cSuspect = 0;
  const classified = [];

  for (let i = 0, len = sourceBays.length; i < len; i++) {
    const bay = sourceBays[i];
    const cls = classifyBay(bay, nowMs, opts);

    if (cls.tier === "free") cFree++;
    else if (cls.tier === "suspect") cSuspect++;
    else if (cls.tier === "prime") cPrime++;
    else if (cls.tier === "fresh") cFresh++;
    else if (cls.tier === "topup") cTopup++;

    if (state.freePrimeOnly && cls.tier !== "free" && cls.tier !== "prime") continue;
    if (state.hideTopup && cls.tier === "topup") continue;

    classified.push({ bay, cls });
  }

  state.lastSuspectCount = cSuspect;
  document.getElementById("cntFree").textContent = String(cFree);
  document.getElementById("cntPrime").textContent = String(cPrime);
  document.getElementById("cntFresh").textContent = String(cFresh);
  document.getElementById("cntTopup").textContent = String(cTopup);
  const kpiSuspect = document.getElementById("kpiSuspect");
  const cntSuspectEl = document.getElementById("cntSuspect");
  if (cntSuspectEl) cntSuspectEl.textContent = String(cSuspect);
  if (kpiSuspect) kpiSuspect.hidden = cSuspect === 0;

  const mode =
    zoom >= STREET_ZOOM_THRESHOLD
      ? "bay"
      : zoom >= DISTRICT_ZOOM_THRESHOLD
      ? "street"
      : "district";

  const isZh = state.lang === "zh";
  const modeLabel = isZh
    ? mode === "bay"
      ? "錶位圖"
      : mode === "street"
      ? "街道圖"
      : "分區圖"
    : mode === "bay"
    ? "Bay View"
    : mode === "street"
    ? "Street View"
    : "District View";
  document.getElementById("zoomModeHint").textContent = `${modeLabel} · Z${zoom}`;

  if (mode !== activeRenderMode) {
    clearMarkerPools();
    activeRenderMode = mode;
  }

  if (mode === "bay") {
    // Only render bays actually inside the padded viewport
    const visibleClassified = candidates.length > 0 ? classified : [];
    renderBayPillsDiffed(visibleClassified);
  } else {
    renderGroupSummariesDiffed(classified, mode);
  }

  // Keep open bottom sheet freshly synchronized
  if (state.selectedBayId) {
    const selectedBay = state.index.byId.get(state.selectedBayId.toUpperCase());
    if (selectedBay) {
      populateDetailSheet(selectedBay, classifyBay(selectedBay, nowMs, opts));
    }
  }
}

const TIER_PRIORITY = {
  free: 450,
  prime: 380,
  suspect: 310,
  nopark: 260,
  fresh: 200,
  topup: 140,
  offhours: 110,
  unknown: 90,
};

function buildBayMarkerHtml(cls, dx, dy, isSelected, hasReset, renderKind) {
  if (renderKind === "dot") {
    return `<div class="bay-dot-only tier-${cls.tier}${isSelected ? " selected" : ""}"></div>`;
  }
  const subText = cls.subText || "";
  const isTwoLine = Boolean(subText);
  const pillClass = `bay-pill status-${cls.tier}${isTwoLine ? " two-line" : ""}${isSelected ? " selected" : ""}${hasReset ? " has-reset" : ""}`;
  const pillInner = isTwoLine
    ? `<span class="pill-main">${escapeHtml(cls.pillText)}</span><span class="pill-sub">${escapeHtml(subText)}</span>`
    : escapeHtml(cls.pillText);
  const pillHtml = `<div class="${pillClass}" style="margin-left:${dx}px;margin-top:${dy}px">${pillInner}</div>`;
  if (dx !== 0 || dy !== 0) {
    const stroke = cls.tier === "suspect" ? "#D97706" : "#5C5752";
    const dash = cls.tier === "suspect" ? ' stroke-dasharray="2,2"' : "";
    return (
      `<svg class="bay-leader" width="1" height="1" overflow="visible" aria-hidden="true">` +
      `<line x1="0" y1="0" x2="${dx}" y2="${dy}" stroke="${stroke}" stroke-width="1.25" stroke-opacity="0.7"${dash} />` +
      `</svg>` +
      `<span class="bay-anchor-dot tier-${cls.tier}" aria-hidden="true"></span>` +
      pillHtml
    );
  }
  return pillHtml;
}

function renderBayPillsDiffed(items) {
  // Prioritize Free, Due Soon, and Selected bay for exact coordinates
  const selectedId = state.selectedBayId;
  items.sort((a, b) => {
    if (a.bay.id === selectedId) return -1;
    if (b.bay.id === selectedId) return 1;
    return (TIER_PRIORITY[b.cls.tier] || 0) - (TIER_PRIORITY[a.cls.tier] || 0);
  });

  const collider = state.displayMode === "both" ? bayColliderTwoLine : bayColliderSingle;
  collider.clear();
  const nextIds = new Set();
  const curLang = state.lang;
  let renderedCount = 0;

  for (let i = 0, len = items.length; i < len; i++) {
    const { bay, cls } = items[i];
    const isSelected = bay.id === selectedId;
    if (renderedCount >= MAX_BAY_MARKERS && !isSelected) break;

    const pt = map.latLngToLayerPoint([bay.lat, bay.lng]);
    const isHighPriority = isSelected || cls.tier === "free" || cls.tier === "prime";
    const placement = collider.place(pt.x, pt.y, isHighPriority);
    const renderKind = placement.placed ? "pill" : "dot";
    const dx = placement.placed ? placement.dx : 0;
    const dy = placement.placed ? placement.dy : 0;

    renderedCount++;
    nextIds.add(bay.id);

    const resetNote = state.tracker.getNote(bay.id);
    const hasReset = Boolean(resetNote);
    const subText = cls.subText || "";
    const zIndex = isSelected
      ? 900
      : renderKind === "dot"
      ? 70
      : TIER_PRIORITY[cls.tier] || 100;
    const existing = bayMarkerPool.get(bay.id);

    if (existing) {
      const el = existing.marker.getElement();
      if (
        el &&
        (existing.renderKind !== renderKind ||
          existing.tier !== cls.tier ||
          existing.pillText !== cls.pillText ||
          existing.subText !== subText ||
          existing.dx !== dx ||
          existing.dy !== dy ||
          existing.selected !== isSelected ||
          existing.hasReset !== hasReset ||
          existing.lang !== curLang)
      ) {
        el.innerHTML = buildBayMarkerHtml(cls, dx, dy, isSelected, hasReset, renderKind);
        existing.marker.setZIndexOffset(zIndex);
        existing.renderKind = renderKind;
        existing.tier = cls.tier;
        existing.pillText = cls.pillText;
        existing.subText = subText;
        existing.dx = dx;
        existing.dy = dy;
        existing.selected = isSelected;
        existing.hasReset = hasReset;
        existing.lang = curLang;
      }
      existing.bay = bay;
      existing.cls = cls;
    } else {
      const icon = L.divIcon({
        className: "bay-marker-wrap",
        html: buildBayMarkerHtml(cls, dx, dy, isSelected, hasReset, renderKind),
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });

      const marker = L.marker([bay.lat, bay.lng], {
        icon,
        zIndexOffset: zIndex,
      });

      const entry = {
        marker,
        bay,
        cls,
        renderKind,
        tier: cls.tier,
        pillText: cls.pillText,
        subText,
        dx,
        dy,
        selected: isSelected,
        hasReset,
        lang: curLang,
      };
      marker.on("click", () => openDetailSheet(entry.bay, entry.cls));
      marker.addTo(markerLayer);
      bayMarkerPool.set(bay.id, entry);
    }
  }

  // Remove markers that exited viewport or filter
  for (const [id, entry] of bayMarkerPool) {
    if (!nextIds.has(id)) {
      markerLayer.removeLayer(entry.marker);
      bayMarkerPool.delete(id);
    }
  }
}

function renderGroupSummariesDiffed(classifiedItems, mode) {
  const groups = aggregateGroups(classifiedItems, mode);
  groupCollider.clear();
  const nextKeys = new Set();
  const isZh = state.lang === "zh";
  let rendered = 0;

  for (let i = 0, len = groups.length; i < len; i++) {
    if (rendered >= MAX_GROUP_MARKERS) break;
    const g = groups[i];
    const pt = map.latLngToLayerPoint([g.lat, g.lng]);
    if (groupCollider.collides(pt.x, pt.y)) continue;
    groupCollider.insert(pt.x, pt.y);

    rendered++;
    nextKeys.add(g.key);

    const sig = `${state.lang}|${g.free}|${g.prime}|${g.count}|${g.lat.toFixed(5)}|${g.lng.toFixed(5)}`;
    const existing = groupMarkerPool.get(g.key);
    if (existing && existing.sig === sig) {
      existing.group = g;
      continue;
    }

    if (existing) {
      markerLayer.removeLayer(existing.marker);
    }

    const name = isZh
      ? g.nameTc || formatTitleCase(g.name)
      : formatTitleCase(g.name) || g.nameTc;
    let badges = "";
    if (g.free > 0) {
      badges += `<span class="st-badge free">${g.free} ${isZh ? "空位" : "Free"}</span>`;
    }
    if (g.prime > 0) {
      badges += `<span class="st-badge prime">${g.prime} ${isZh ? "快到期" : "Due Soon"}</span>`;
    }
    if (!badges) {
      badges = `<span class="st-badge muted">${g.count} ${isZh ? "錶位" : "bays"}</span>`;
    }

    const cls = g.free > 0 ? "has-free" : g.prime > 0 ? "has-prime" : "";
    const icon = L.divIcon({
      className: "bay-marker-wrap",
      html: `<div class="street-pill ${cls}"><span class="st-name">${escapeHtml(name)}</span>${badges}</div>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    });

    const marker = L.marker([g.lat, g.lng], {
      icon,
      zIndexOffset: g.free > 0 ? 400 : g.prime > 0 ? 300 : 150,
    });

    const entry = { marker, sig, group: g };
    marker.on("click", () => {
      const target = entry.group;
      const targetMaxZoom = mode === "district" ? 16 : 18;
      map.fitBounds(
        [
          [target.minLat, target.minLng],
          [target.maxLat, target.maxLng],
        ],
        { padding: [50, 50], maxZoom: targetMaxZoom, animate: true }
      );
    });
    marker.addTo(markerLayer);
    groupMarkerPool.set(g.key, entry);
  }

  for (const [key, entry] of groupMarkerPool) {
    if (!nextKeys.has(key)) {
      markerLayer.removeLayer(entry.marker);
      groupMarkerPool.delete(key);
    }
  }
}

/* ============================================================================
   6. DETAIL SHEET, MODAL, SEARCH & UI HELPERS
   ============================================================================ */
const backdrop = document.getElementById("backdrop");
const detailSheet = document.getElementById("detailSheet");
const settingsModal = document.getElementById("settingsModal");

function openDetailSheet(bay, cls) {
  settingsModal.classList.remove("open");
  state.selectedBayId = bay.id;
  populateDetailSheet(bay, cls);
  backdrop.classList.add("open");
  detailSheet.classList.add("open");
  detailSheet.setAttribute("aria-hidden", "false");
  scheduleRender();
}

function getClassifyOpts(nowMs) {
  return {
    hktNow: getHktParts(nowMs),
    displayMode: state.displayMode,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    index: state.index,
    bayStats: state.bayStats,
    lang: state.lang,
  };
}

function updateWaitReadout() {
  const ro = document.getElementById("waitReadout");
  if (!ro) return;
  ro.textContent =
    state.lang === "zh"
      ? `限時前 ≤ ${state.waitWindow} 分鐘`
      : `≤ ${state.waitWindow}m before limit`;
}

// Cache data-i18n elements once at boot for <0.2ms instant language switch
const i18nNodes = Array.from(document.querySelectorAll("[data-i18n]"));

function applyLanguage(lang) {
  const next = lang === "en" ? "en" : "zh";
  state.lang = next;
  const dict = UI_STRINGS[next];

  document.documentElement.lang = next === "zh" ? "zh-HK" : "en";
  document.title = dict.docTitle;

  for (let i = 0, len = i18nNodes.length; i < len; i++) {
    const el = i18nNodes[i];
    const key = el.dataset.i18n;
    if (key && dict[key] !== undefined) {
      el.textContent = dict[key];
    }
  }

  const searchInp = document.getElementById("baySearchInput");
  if (searchInp) searchInp.placeholder = dict.searchPlaceholder;

  const langBtn = document.getElementById("langToggleBtn");
  if (langBtn) {
    langBtn.textContent = next === "zh" ? "EN" : "繁";
    langBtn.title = next === "zh" ? "Switch to English" : "切換至繁體中文";
  }

  const prefLang = document.getElementById("prefLang");
  if (prefLang) prefLang.value = next;

  updateWaitReadout();
  renderStatusHeader();
  updateLastUpdatedDisplay();
  scheduleRender();
}

function setLanguage(nextLang, announce = true) {
  const target = nextLang === "en" ? "en" : "zh";
  applyLanguage(target);
  savePrefs();
  if (announce) {
    showToast(target === "zh" ? "已切換至繁體中文" : "Switched to English");
  }
}

function populateStatsCard(bay, hktNow) {
  const card = document.getElementById("sheetStatsCard");
  if (!card) return;
  const isZh = state.lang === "zh";
  const tuple = state.bayStats ? state.bayStats[bay.id] : null;
  const stats = summarizeBayStats(tuple, hktNow.dow, state.lang);
  if (!stats) {
    card.hidden = true;
    return;
  }

  card.hidden = false;
  const badge = document.getElementById("sheetStatsBadge");
  if (badge) {
    badge.className = `turn-badge ${stats.rating}`;
    badge.textContent = stats.ratingLabel;
  }

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = Number.isFinite(val) && val >= 0 ? `${val}%` : "—";
  };
  setVal("stat1M", stats.m1Turn);
  setVal("stat60D", stats.d60Turn);
  setVal("stat1Y", stats.yrTurn);

  const sub1M = document.getElementById("stat1MSub");
  if (sub1M) {
    sub1M.textContent =
      stats.m1Long >= 0
        ? isZh
          ? `${stats.m1Long}% 長泊`
          : `${stats.m1Long}% long stay`
        : isZh
        ? "轉手率"
        : "turnover";
  }
  const sub1Y = document.getElementById("stat1YSub");
  if (sub1Y) {
    sub1Y.textContent =
      stats.yrFree >= 0
        ? isZh
          ? `${stats.yrFree}% 空位`
          : `${stats.yrFree}% free`
        : isZh
        ? "轉手率"
        : "turnover";
  }

  const desc = document.getElementById("sheetStatsDesc");
  if (desc) desc.textContent = stats.ratingDesc;

  const chart = document.getElementById("sheetDowChart");
  if (chart) {
    const dowLabels = isZh ? DOW_LABELS_ZH : DOW_LABELS_EN;
    let html = "";
    for (let d = 0; d < 7; d++) {
      const v = stats.byDow[d];
      const hasVal = Number.isFinite(v) && v >= 0;
      const pctTxt = hasVal ? `${v}%` : "—";
      const h = hasVal ? Math.max(8, Math.min(100, v)) : 6;
      const lvl = !hasVal ? "" : v >= 65 ? "high" : v >= 40 ? "moderate" : "low";
      const todayCls = d === hktNow.dow ? " today" : "";
      html +=
        `<div class="dow-col${todayCls}">` +
        `<span class="dow-pct">${pctTxt}</span>` +
        `<div class="dow-track"><div class="dow-fill ${lvl}" style="height:${h}%"></div></div>` +
        `<span class="dow-lbl">${dowLabels[d]}</span>` +
        `</div>`;
    }
    chart.innerHTML = html;
  }
}

function populateRedirectCard(bay, cls, nowMs, hktNow) {
  const card = document.getElementById("sheetRedirectCard");
  const listEl = document.getElementById("sheetRedirectList");
  const titleEl = document.getElementById("sheetRedirectTitle");
  if (!card || !listEl) return;

  if (cls.tier === "free") {
    card.hidden = true;
    listEl.innerHTML = "";
    return;
  }

  const isZh = state.lang === "zh";
  const alts = findNearbyAlternatives(state.index, bay.lat, bay.lng, nowMs, {
    excludeBayId: bay.id,
    maxRadiusMeters: 500,
    limit: 2,
    vehicleType: state.vehicleType,
    lppFilter: state.lppFilter,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    displayMode: state.displayMode,
    hktNow,
    bayStats: state.bayStats,
    lang: state.lang,
  });

  if (alts.length === 0) {
    card.hidden = true;
    listEl.innerHTML = "";
    return;
  }

  if (titleEl) {
    titleEl.textContent = isZh
      ? cls.tier === "suspect"
        ? "附近已核實空位"
        : "附近更好選擇"
      : cls.tier === "suspect"
      ? "Verified Spot Nearby"
      : "Better Spot Nearby";
  }

  listEl.innerHTML = alts
    .map((alt) => {
      const badgeCls = alt.cls.tier === "free" ? "free" : "prime";
      const badgeTxt = isZh
        ? alt.cls.tier === "free"
          ? "空位"
          : "快到期"
        : alt.cls.tier === "free"
        ? "FREE"
        : "DUE SOON";
      const stName = isZh
        ? alt.bay.streetTc || formatTitleCase(alt.bay.street)
        : formatTitleCase(alt.bay.street);
      const bayTitle = isZh
        ? `錶位 ${alt.bay.id} · ${stName}`
        : `Bay ${alt.bay.id} · ${stName}`;
      const turnVal =
        alt.stats && alt.stats.todayTurn >= 0
          ? alt.stats.todayTurn
          : alt.stats && alt.stats.score >= 0
          ? alt.stats.score
          : -1;
      const turnTxt =
        turnVal >= 0 ? (isZh ? ` · ${turnVal}% 轉手` : ` · ${turnVal}% turn`) : "";
      const metaTxt = isZh
        ? `${alt.distMeters}米 · 步行約 ${alt.walkMins} 分鐘${turnTxt}`
        : `${alt.distMeters}m · ~${alt.walkMins} min walk${turnTxt}`;
      return (
        `<div class="redirect-item">` +
        `<div class="redirect-info">` +
        `<div class="redirect-top">` +
        `<span class="redirect-badge ${badgeCls}">${badgeTxt}</span>` +
        `<span class="redirect-bay">${escapeHtml(bayTitle)}</span>` +
        `</div>` +
        `<div class="redirect-meta">${escapeHtml(metaTxt)}</div>` +
        `</div>` +
        `<div class="redirect-actions">` +
        `<button type="button" class="redirect-btn" data-bay-id="${escapeHtml(alt.bay.id)}">${isZh ? "查看" : "Show"}</button>` +
        `<a class="redirect-go" href="https://www.google.com/maps/search/?api=1&query=${alt.bay.lat},${alt.bay.lng}" target="_blank" rel="noopener noreferrer">${isZh ? "導航" : "Go"}</a>` +
        `</div>` +
        `</div>`
      );
    })
    .join("");

  listEl.querySelectorAll(".redirect-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.bayId;
      const target = targetId ? state.index.byId.get(targetId.toUpperCase()) : null;
      if (!target) return;
      ensureBayVisibleInFilters(target);
      map.setView([target.lat, target.lng], 19, { animate: true });
      const now = Date.now();
      openDetailSheet(target, classifyBay(target, now, getClassifyOpts(now)));
    });
  });

  card.hidden = false;
}

function populateDetailSheet(bay, cls) {
  const nowMs = Date.now();
  const hktNow = getHktParts(nowMs);
  const isZh = state.lang === "zh";

  const tag = document.getElementById("sheetStatusTag");
  tag.className = "status-tag " + cls.tier;
  tag.textContent = cls.statusLabel;

  const enStreet = formatTitleCase(bay.street);
  const vtNames = isZh
    ? { A: "私家車", G: "貨車", C: "旅遊巴" }
    : { A: "Private Car", G: "Goods", C: "Coach" };
  const sec = isZh
    ? bay.sectionTc || formatTitleCase(bay.section)
    : bay.sectionTc || formatTitleCase(bay.section);

  if (isZh) {
    document.getElementById("sheetTitle").textContent = bay.streetTc || enStreet;
    document.getElementById("sheetSub").textContent =
      `${enStreet ? enStreet + " · " : ""}${sec ? sec + " · " : ""}錶位 ${bay.id}（${vtNames[bay.vt] || bay.vt}）`;
  } else {
    document.getElementById("sheetTitle").textContent = enStreet;
    document.getElementById("sheetSub").textContent =
      `${bay.streetTc ? bay.streetTc + " · " : ""}${sec ? sec + " · " : ""}Bay ${bay.id} (${vtNames[bay.vt] || bay.vt})`;
  }

  const noteEl = document.getElementById("sheetAccuracyNote");
  const notes = [];
  if (cls.suspectReason) {
    notes.push(cls.suspectReason);
  }
  if (cls.batchReset) {
    notes.push(
      isZh
        ? "運輸署每日例行重置（約 06:00/07:00 AM）— 車輛可能早已停泊。"
        : "Overnight daily reset by TD (~06:00/07:00 AM) — car likely parked earlier."
    );
  }
  const resetInfo = state.tracker.getNote(bay.id);
  if (resetInfo && resetInfo.originChangedTs !== null) {
    const originStr = formatHktFull(resetInfo.originChangedTs, hktNow, state.lang);
    notes.push(
      isZh
        ? `車輛佔用期間感應器時間曾跳動 ${resetInfo.resetCount} 次（最早紀錄：${originStr}）。`
        : `Sensor timestamp jumped ${resetInfo.resetCount}× while still occupied (earliest seen: ${originStr}).`
    );
  }
  if (notes.length > 0) {
    noteEl.textContent = notes.join(" ");
    noteEl.hidden = false;
  } else {
    noteEl.textContent = "";
    noteEl.hidden = true;
  }

  document.getElementById("sheetArrival").textContent = cls.arrivalHkt;
  document.getElementById("sheetElapsed").textContent =
    cls.elapsedMin !== null
      ? bay.status === "V"
        ? isZh
          ? `空置 ${formatDuration(cls.elapsedMin, "zh")}`
          : `Free ${formatDuration(cls.elapsedMin)}`
        : formatDuration(cls.elapsedMin, state.lang)
      : "—";

  document.getElementById("sheetRate").textContent = formatRate(bay.lpp, bay.pu, bay.tu, state.lang);

  const sched = OPERATING_SCHEDULES[bay.op];
  document.getElementById("sheetHours").textContent = sched
    ? isZh
      ? sched.labelZh || sched.label
      : sched.label
    : isZh
    ? `時段代碼 ${bay.op}`
    : `Period ${bay.op}`;

  populateStatsCard(bay, hktNow);
  populateRedirectCard(bay, cls, nowMs, hktNow);

  const sheetUpd = document.getElementById("sheetLastUpdated");
  if (sheetUpd) sheetUpd.textContent = formatLastUpdatedText();

  document.getElementById("sheetNavLink").href =
    `https://www.google.com/maps/search/?api=1&query=${bay.lat},${bay.lng}`;
}

function closeOverlays() {
  const hadSelection = state.selectedBayId !== null;
  state.selectedBayId = null;
  backdrop.classList.remove("open");
  detailSheet.classList.remove("open");
  detailSheet.setAttribute("aria-hidden", "true");
  settingsModal.classList.remove("open");
  if (hadSelection) scheduleRender();
}

function updateDiagnostics() {
  const isZh = state.lang === "zh";
  const srcEl = document.getElementById("diagSource");
  const baysEl = document.getElementById("diagBays");
  const feedEl = document.getElementById("diagFeedTime");
  const statsEl = document.getElementById("diagStats");
  if (srcEl) srcEl.textContent = getDataSourceLabel();
  if (baysEl) baysEl.textContent = state.index.bays.length.toLocaleString();
  if (feedEl) {
    feedEl.textContent = Number.isFinite(state.feedUpdatedAt)
      ? formatHktTimeWithSeconds(state.feedUpdatedAt)
      : state.demoMode
      ? isZh
        ? "示範（離線）"
        : "Demo (offline)"
      : "—";
  }
  if (statsEl) {
    const meta = state.bayStatsMeta;
    if (state.bayStats && meta) {
      const n = Number(meta.bays || Object.keys(state.bayStats).length).toLocaleString();
      const d = meta.snapshots1Y || 0;
      statsEl.textContent = isZh ? `${n} 個錶位（${d} 日樣本）` : `${n} bays (${d}d)`;
    } else if (state.bayStats) {
      const n = Object.keys(state.bayStats).length.toLocaleString();
      statsEl.textContent = isZh ? `${n} 個錶位` : `${n} bays`;
    } else {
      statsEl.textContent = isZh ? "未載入" : "Not loaded";
    }
  }
}

function openSettingsModal() {
  detailSheet.classList.remove("open");
  detailSheet.setAttribute("aria-hidden", "true");
  state.selectedBayId = null;

  const pl = document.getElementById("prefLang");
  const dm = document.getElementById("prefDisplayMode");
  const rs = document.getElementById("prefRefreshSec");
  const tg = document.getElementById("prefTopupGrace");
  const sa = document.getElementById("prefStartArea");
  const ht = document.getElementById("prefHideTopup");
  if (pl) pl.value = state.lang;
  if (dm) dm.value = state.displayMode;
  if (rs) rs.value = String(state.refreshSec);
  if (tg) tg.value = String(state.topupGrace);
  if (sa) sa.value = state.startArea;
  if (ht) ht.checked = state.hideTopup;

  updateDiagnostics();
  backdrop.classList.add("open");
  if (settingsModal) settingsModal.classList.add("open");
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

function formatHktTimeWithSeconds(epochMs) {
  const p = getHktParts(epochMs);
  const s = new Date(epochMs + 28800000).getUTCSeconds();
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(s)} HKT`;
}

function formatLastUpdatedText() {
  const isZh = state.lang === "zh";
  const prefix = isZh ? "最後更新：" : "Last updated: ";
  if (state.demoMode) {
    return `${prefix}${formatHktTimeWithSeconds(state.demoAnchorMs || Date.now())} ${isZh ? "（示範）" : "(Demo)"}`;
  }
  if (Number.isFinite(state.feedUpdatedAt)) {
    return `${prefix}${formatHktTimeWithSeconds(state.feedUpdatedAt)} ${isZh ? "（運輸署）" : "(DATA.GOV.HK)"}`;
  }
  if (state.lastUpdatedMs) {
    return `${prefix}${formatHktTimeWithSeconds(state.lastUpdatedMs)}`;
  }
  return `${prefix}—`;
}

function updateLastUpdatedDisplay() {
  const el = document.getElementById("lastUpdateMeta");
  if (el) el.textContent = formatLastUpdatedText();

  const btnLbl = document.getElementById("refreshTimeLabel");
  if (btnLbl) {
    const refTs = state.demoMode
      ? state.demoAnchorMs || state.lastUpdatedMs
      : Number.isFinite(state.feedUpdatedAt)
      ? state.feedUpdatedAt
      : state.lastUpdatedMs;
    if (refTs) {
      const p = getHktParts(refTs);
      btnLbl.textContent = `${pad2(p.hour)}:${pad2(p.minute)}`;
    } else {
      btnLbl.textContent = "--:--";
    }
  }
  updateDiagnostics();
}

function updateStatusHeader(text, isDemo) {
  const lbl = document.getElementById("statusLabel");
  const dot = document.getElementById("statusDot");
  if (lbl) lbl.textContent = text;
  if (dot) dot.classList.toggle("demo", isDemo);
  updateLastUpdatedDisplay();
}

function updateClock() {
  const p = getHktParts(Date.now());
  const clk = document.getElementById("hktClock");
  const ph = document.getElementById("phBadge");
  if (clk) clk.textContent = `· ${pad2(p.hour)}:${pad2(p.minute)} HKT`;
  if (ph) ph.classList.toggle("show", p.isHoliday);
  updateLastUpdatedDisplay();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ensureBayVisibleInFilters(bay) {
  const isZh = state.lang === "zh";
  const relaxed = [];
  if (state.vehicleType !== "ALL" && bay.vt !== state.vehicleType) {
    state.vehicleType = "ALL";
    const vs = document.getElementById("vehicleSelect");
    if (vs) vs.value = "ALL";
    relaxed.push(isZh ? "全部車種" : "All Vehicles");
  }
  if (state.lppFilter !== "ALL" && String(bay.lpp) !== state.lppFilter) {
    state.lppFilter = "ALL";
    document.querySelectorAll(".lpp-chip").forEach((b) => {
      b.classList.toggle("active", b.dataset.lpp === "ALL");
    });
    relaxed.push(isZh ? "全部時限" : "All durations");
  }
  const now = Date.now();
  const cls = classifyBay(bay, now, getClassifyOpts(now));
  if (state.freePrimeOnly && cls.tier !== "free" && cls.tier !== "prime") {
    state.freePrimeOnly = false;
    const fpBtn = document.getElementById("freePrimeBtn");
    if (fpBtn) fpBtn.classList.remove("active");
    relaxed.push(isZh ? "全部狀態" : "All statuses");
  }
  if (state.hideTopup && cls.tier === "topup") {
    state.hideTopup = false;
    savePrefs();
    const ht = document.getElementById("prefHideTopup");
    if (ht) ht.checked = false;
    relaxed.push(isZh ? "顯示長泊" : "Long Stay shown");
  }
  if (relaxed.length > 0) {
    showToast(
      isZh
        ? `已放寬篩選（${relaxed.join("、")}）以顯示錶位 ${bay.id}`
        : `Filters widened (${relaxed.join(", ")}) to show Bay ${bay.id}`
    );
  }
}

function jumpToQuery(rawQuery) {
  const q = (rawQuery || "").trim();
  if (!q) return;
  const result = state.index.search(q);
  if (!result) {
    showToast(
      state.lang === "zh"
        ? `現有數據中找不到「${q}」`
        : `"${q}" not found in current dataset`
    );
    return;
  }
  const match = result.bay;
  ensureBayVisibleInFilters(match);
  map.setView([match.lat, match.lng], result.type === "street" ? 18 : 19, { animate: true });
  const nowMs = Date.now();
  const cls = classifyBay(match, nowMs, getClassifyOpts(nowMs));
  openDetailSheet(match, cls);
}

function restartAutoRefreshTimer() {
  if (state.pollTimerId) {
    clearInterval(state.pollTimerId);
    state.pollTimerId = null;
  }
  if (state.refreshSec > 0) {
    state.pollTimerId = setInterval(() => {
      if (document.hidden) return;
      loadData(true);
    }, state.refreshSec * 1000);
  }
}

/* ============================================================================
   7. EVENT LISTENERS & LIFECYCLE
   ============================================================================ */
onId("langToggleBtn", "click", () => {
  setLanguage(state.lang === "zh" ? "en" : "zh", true);
});

onId("prefLang", "change", (e) => {
  setLanguage(e.target.value, true);
});

onId("refreshBtn", "click", () => {
  if (state.isFetching) return;
  loadData(true);
  showToast(
    state.lang === "zh"
      ? "正在更新最新 DATA.GOV.HK 車位狀態…"
      : "Refreshing latest DATA.GOV.HK occupancy…"
  );
});

onId("baySearchForm", "submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("baySearchInput");
  if (inp) jumpToQuery(inp.value);
});

onId("jumpHvBtn", "click", () => {
  closeOverlays();
  map.setView([22.2736, 114.1842], 17, { animate: true });
  showToast(
    state.lang === "zh"
      ? "已跳至跑馬地／銅鑼灣"
      : "Centered on Happy Valley / Causeway Bay"
  );
});

onId("jump568Btn", "click", () => {
  map.setView([22.268132, 114.130187], 19, { animate: true });
  const b568 = state.index.byId.get("568A") || state.index.byId.get("568B");
  if (b568) {
    ensureBayVisibleInFilters(b568);
    const nowMs = Date.now();
    openDetailSheet(b568, classifyBay(b568, nowMs, getClassifyOpts(nowMs)));
  } else {
    showToast(
      state.lang === "zh"
        ? "已移至 568 號柱（羅富國徑）"
        : "Centered on Pole 568 (Northcote Close)"
    );
  }
});

onId("bestNearbyBtn", "click", () => {
  const origin = userGpsMarker ? userGpsMarker.getLatLng() : map.getCenter();
  const nowMs = Date.now();
  const isZh = state.lang === "zh";
  const alts = findNearbyAlternatives(state.index, origin.lat, origin.lng, nowMs, {
    maxRadiusMeters: 600,
    limit: 1,
    vehicleType: state.vehicleType,
    lppFilter: state.lppFilter,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    displayMode: state.displayMode,
    hktNow: getHktParts(nowMs),
    bayStats: state.bayStats,
    lang: state.lang,
  });
  if (alts.length === 0) {
    showToast(isZh ? "附近 600 米內暫無空位或快到期錶位" : "No Free or Due Soon bays within 600m");
    return;
  }
  const best = alts[0];
  ensureBayVisibleInFilters(best.bay);
  map.setView([best.bay.lat, best.bay.lng], 19, { animate: true });
  openDetailSheet(best.bay, best.cls);
  const label = isZh
    ? best.cls.tier === "free"
      ? "空位"
      : "快到期"
    : best.cls.tier === "free"
    ? "FREE"
    : "Due Soon";
  showToast(
    isZh
      ? `附近最佳：錶位 ${best.bay.id}（${label} · ${best.distMeters}米）`
      : `Best nearby: Bay ${best.bay.id} (${label} · ${best.distMeters}m)`
  );
});

onId("settingsBtn", "click", openSettingsModal);
onId("closeSettingsBtn", "click", closeOverlays);
onId("closeSheetBtn", "click", closeOverlays);
if (backdrop) backdrop.addEventListener("click", closeOverlays);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeOverlays();
  } else if (e.key === "/" && document.activeElement?.tagName !== "INPUT") {
    e.preventDefault();
    const inp = document.getElementById("baySearchInput");
    if (inp) inp.focus();
  }
});

onId("prefDisplayMode", "change", (e) => {
  state.displayMode = e.target.value;
  savePrefs();
  scheduleRender();
});

onId("prefRefreshSec", "change", (e) => {
  state.refreshSec = Number(e.target.value);
  savePrefs();
  restartAutoRefreshTimer();
  const isZh = state.lang === "zh";
  showToast(
    state.refreshSec > 0
      ? isZh
        ? `自動更新：每 ${state.refreshSec} 秒`
        : `Auto-refresh: every ${state.refreshSec}s`
      : isZh
      ? "自動更新：手動更新"
      : "Auto-refresh: manual only"
  );
});

onId("prefTopupGrace", "change", (e) => {
  state.topupGrace = Number(e.target.value);
  savePrefs();
  scheduleRender();
});

onId("prefStartArea", "change", (e) => {
  state.startArea = e.target.value;
  savePrefs();
  showToast(state.lang === "zh" ? "已儲存啟動位置" : "Startup area saved");
});

onId("prefHideTopup", "change", (e) => {
  state.hideTopup = Boolean(e.target.checked);
  savePrefs();
  scheduleRender();
});

onId("clearCacheBtn", "click", async () => {
  await Promise.all([idbDelete("spaces_v2"), idbDelete("bay_stats_v1")]);
  state.directSpaceCache = null;
  state.directSpaceExpiresAt = 0;
  state.directOccMap = null;
  state.directOccExpiresAt = 0;
  state.bayStats = null;
  state.bayStatsMeta = null;
  state.hasLiveData = false;
  state.netlifyApiStatus = "unknown";
  state.feedUpdatedAt = null;
  state.tracker.clear();
  closeOverlays();
  showToast(
    state.lang === "zh"
      ? "已清除快取 — 正在重新連接實時數據…"
      : "Cache cleared — reconnecting live feed…"
  );
  loadData(true);
  loadBayStats(true);
});

onId("vehicleSelect", "change", (e) => {
  state.vehicleType = e.target.value;
  if (state.demoMode) {
    scheduleRender();
    if (state.vehicleType === "G") {
      map.setView([22.2755, 114.1883], 17, { animate: true });
    } else if (state.vehicleType === "C") {
      map.setView([22.2806, 114.1800], 17, { animate: true });
    }
  } else if (state.netlifyApiStatus === "available") {
    loadData(false);
  } else {
    scheduleRender();
  }
});

document.querySelectorAll(".lpp-chip").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".lpp-chip").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.lppFilter = btn.dataset.lpp;
    scheduleRender();
  });
});

onId("freePrimeBtn", "click", (e) => {
  state.freePrimeOnly = !state.freePrimeOnly;
  e.currentTarget.classList.toggle("active", state.freePrimeOnly);
  scheduleRender();
});

onId("waitSlider", "input", (e) => {
  state.waitWindow = parseInt(e.target.value, 10);
  updateWaitReadout();
  scheduleRender();
});

onId("zoomInBtn", "click", () => map.zoomIn());
onId("zoomOutBtn", "click", () => map.zoomOut());

onId("locateBtn", "click", (e) => {
  const btn = e.currentTarget;
  const isZh = state.lang === "zh";
  if (!navigator.geolocation) {
    showToast(isZh ? "此瀏覽器不支援 GPS 定位" : "GPS not supported on this browser");
    return;
  }
  btn.classList.add("locating");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.classList.remove("locating");
      const { latitude, longitude } = pos.coords;
      if (userGpsMarker) map.removeLayer(userGpsMarker);
      userGpsMarker = L.marker([latitude, longitude], {
        icon: L.divIcon({
          className: "bay-marker-wrap",
          html: '<div class="gps-dot"></div>',
          iconSize: [14, 14],
          iconAnchor: [7, 7],
        }),
        interactive: false,
      }).addTo(map);
      map.setView([latitude, longitude], 17, { animate: true });
      showToast(isZh ? "已定位至您的 GPS 位置" : "Centered on your GPS location");
    },
    () => {
      btn.classList.remove("locating");
      map.setView([22.2736, 114.1842], 17, { animate: true });
      showToast(
        isZh
          ? "未能取得位置 — 已移至跑馬地"
          : "Location unavailable — centered on Happy Valley"
      );
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

map.on("moveend zoomend", scheduleLiveReload);

// Auto-recover when network comes back or tab returns to foreground
window.addEventListener("online", () => {
  loadData(true);
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && (state.demoMode || (state.refreshSec > 0 && Date.now() - state.lastUpdatedMs >= Math.max(30000, (state.refreshSec - 5) * 1000)))) {
    loadData(true);
  }
});

applyLanguage(state.lang);
updateClock();
setInterval(updateClock, 30000);
restartAutoRefreshTimer();

// Expose read-only diagnostic hook for automated testing
window.__PARKING_EASY_DEBUG__ = () => ({
  lang: state.lang,
  demoMode: state.demoMode,
  totalIndexedBays: state.index.bays.length,
  gridCells: state.index.cells.size,
  renderMode: activeRenderMode,
  bayMarkersMounted: bayMarkerPool.size,
  groupMarkersMounted: groupMarkerPool.size,
  zoom: map.getZoom(),
  waitWindow: state.waitWindow,
  displayMode: state.displayMode,
  topupGrace: state.topupGrace,
  hideTopup: state.hideTopup,
  refreshSec: state.refreshSec,
  feedUpdatedAt: state.feedUpdatedAt,
  lastUpdatedMs: state.lastUpdatedMs,
  netlifyApiStatus: state.netlifyApiStatus,
  dataSourceLabel: getDataSourceLabel(),
  bayStatsLoaded: Boolean(state.bayStats),
  bayStatsCount: state.bayStats ? Object.keys(state.bayStats).length : 0,
  suspectCount: state.lastSuspectCount,
});

// Optional silent GPS centering if user chose "My GPS Location" as startup area
if (state.startArea === "gps" && navigator.geolocation) {
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      if (userGpsMarker) map.removeLayer(userGpsMarker);
      userGpsMarker = L.marker([latitude, longitude], {
        icon: L.divIcon({
          className: "bay-marker-wrap",
          html: '<div class="gps-dot"></div>',
          iconSize: [14, 14],
          iconAnchor: [7, 7],
        }),
        interactive: false,
      }).addTo(map);
      map.setView([latitude, longitude], 17, { animate: false });
    },
    () => {
      /* keep default Happy Valley view */
    },
    { enableHighAccuracy: true, timeout: 6000 }
  );
}

// Initial load (stats load non-blocking in parallel)
loadData(false);
loadBayStats(false);
