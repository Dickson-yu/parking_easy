import {
  BayStabilityTracker,
  DEFAULT_METER_TIMER,
  MAX_SHORTCUTS,
  OPERATING_SCHEDULES,
  REAL_HK_DEMO_CARPARKS,
  SpatialBayIndex,
  PixelCollisionHash,
  addMeterPayment,
  aggregateGroups,
  buildDemoBays,
  buildSearchDisambiguation,
  classifyBay,
  computeStayEndMs,
  evaluateShortcutAlerts,
  findBayHopCandidates,
  findNearbyAlternatives,
  formatDuration,
  formatHktFull,
  formatRate,
  formatTitleCase,
  generateSmartStayPlans,
  getHktParts,
  getMeterTimerSnapshot,
  mergeSpaceAndOccupancy,
  normalizeCarparksPayload,
  pad2,
  parseOccupancyCsv,
  parseSpacesCsv,
  sanitizeMeterTimer,
  sanitizeShortcuts,
  searchPlacesFuzzy,
  summarizeBayStats,
} from "./engine.js?v=20270102cp";

/* ============================================================================
   1. CONSTANTS, HELPERS & INDEXEDDB PERSISTENT CACHE
   ============================================================================ */
const DIRECT_SPACE_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const DIRECT_OCC_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv";
const DIRECT_CP_INFO_ZH =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&vehicleTypes=privateCar&lang=zh_TW";
const DIRECT_CP_INFO_EN =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=info&vehicleTypes=privateCar&lang=en_US";
const DIRECT_CP_VACANCY =
  "https://api.data.gov.hk/v1/carpark-info-vacancy?data=vacancy&vehicleTypes=privateCar";

const SPACE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const OCC_CACHE_TTL_MS = 50 * 1000; // 50s (< 60s poll interval to eliminate TTL drift!)
const CARPARK_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const BAY_STATS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const BAY_STATS_URL = "./data/bay-stats.json?v=20270102cp";
const HK_STREETS_URL = "./data/hk-streets.json?v=20270102cp";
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
    tabMap: "地圖",
    tabPlanner: "長泊規劃",
    tabTimer: "咪錶計時",
    plannerDestLbl: "目的地",
    plannerDestPlaceholder: "搜尋地標、商場、街道或縮寫（如 時代廣場 / CWB）",
    plannerUseCenter: "地圖中心",
    plannerUseGps: "GPS",
    plannerStayLbl: "預計停留時間",
    plannerOvernight: "過夜",
    plannerCustomHrsLbl: "自訂時數 (1–12小時)",
    plannerPickupLbl: "明早攞車時間 (HKT)",
    plannerWalkLbl: "最遠步行距離",
    timerPlanMap: "地圖睇位",
    timerFindHop: "附近換位",
    navShort: "導航",
    bayHopTitle: "尚餘 ≤ 15 分鐘 · 附近換位建議",
    bayHopSub: "遙距加時已用完，以下為 200 米內真實空位或快到期咪錶（已排除疑似壞感應器）：",
    bayHopCpTitle: "後備：附近有位時租停車場",
    searchConfirmTitle: "你係咪想搵…？",
    btnCancel: "取消",
    searchPlaceholder: "地標 / 街道 / 錶位",
    searchGo: "搜尋",
    addShortcut: "＋ 監察",
    shortcutModalTitle: "監察錶位捷徑",
    shortcutAddBtn: "＋ 新增監察捷徑",
    shortcutModalHint: "捷徑會於上方即時顯示空位／快到期狀態，有空位時自動提示。",
    shortcutBayPlaceholder: "錶位 / 燈柱（例：2729A）",
    shortcutLabelPlaceholder: "別名（選填，例：公司）",
    sheetStartTimer: "⏱ 計時",
    timerPaidLbl: "已入錶",
    timerLeftLbl: "尚可加時",
    timerAddableLbl: "尚可加時間",
    timerLimitLbl: "咪錶時限",
    timerReset: "重設",
    timerRuleNote: "香港 HKeMeter 規則：首次入錶後可遙距加時 1 次（最長連續 2 個時段）。",
    timerLogTitle: "今次入錶紀錄",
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
    tabMap: "Map",
    tabPlanner: "Smart Stay",
    tabTimer: "Meter Timer",
    plannerDestLbl: "Destination",
    plannerDestPlaceholder: "Landmark, mall, street, or CWB/TST/MK",
    plannerUseCenter: "Map Center",
    plannerUseGps: "GPS",
    plannerStayLbl: "Expected Stay",
    plannerOvernight: "Overnight",
    plannerCustomHrsLbl: "Custom Hours (1–12h)",
    plannerPickupLbl: "Next-Morning Pickup (HKT)",
    plannerWalkLbl: "Max Walking Distance",
    timerPlanMap: "Show Bay",
    timerFindHop: "Bay Hop",
    navShort: "Go",
    bayHopTitle: "≤ 15m Left · Nearby Bay-Hop Relay",
    bayHopSub: "Remote top-ups used up. Real free / due-soon meters within 200m (suspect sensors excluded):",
    bayHopCpTitle: "Fallback: Nearby Hourly Car Parks",
    searchConfirmTitle: "Did you mean…?",
    btnCancel: "Cancel",
    searchPlaceholder: "Place / Street / Bay",
    searchGo: "Go",
    addShortcut: "+ Watch",
    shortcutModalTitle: "Monitored Meter Shortcuts",
    shortcutAddBtn: "+ Add Monitor Shortcut",
    shortcutModalHint: "Pinned meters show live Free / Due Soon status in the top bar and alert you when a bay opens up.",
    shortcutBayPlaceholder: "Bay / Pole (e.g. 2729A)",
    shortcutLabelPlaceholder: "Nickname (optional, e.g. Office)",
    sheetStartTimer: "⏱ Timer",
    timerPaidLbl: "Paid Times",
    timerLeftLbl: "Top-Ups Left",
    timerAddableLbl: "Addable Left",
    timerLimitLbl: "Meter Limit",
    timerReset: "Reset",
    timerRuleNote: "HK HKeMeter rule: 1 initial payment + 1 remote top-up (max 2 consecutive periods).",
    timerLogTitle: "Payment Log",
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
  shortcuts: [],
  meterTimer: { ...DEFAULT_METER_TIMER, history: [] },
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
    if (!raw) {
      return {
        ...DEFAULT_PREFS,
        lang: urlLang || DEFAULT_PREFS.lang,
        shortcuts: [],
        meterTimer: sanitizeMeterTimer(null),
      };
    }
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
    const shortcuts = sanitizeShortcuts(parsed.shortcuts);
    const meterTimer = sanitizeMeterTimer(parsed.meterTimer);
    return {
      lang,
      displayMode,
      refreshSec,
      topupGrace,
      hideTopup: Boolean(parsed.hideTopup),
      startArea,
      lastView,
      shortcuts,
      meterTimer,
    };
  } catch {
    return {
      ...DEFAULT_PREFS,
      lang: urlLang || DEFAULT_PREFS.lang,
      shortcuts: [],
      meterTimer: sanitizeMeterTimer(null),
    };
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
        shortcuts: state.shortcuts,
        meterTimer: state.meterTimer,
      })
    );
  } catch {
    /* ignore in restricted environments */
  }
}

const initialPrefs = loadPrefs();

const state = {
  lang: initialPrefs.lang,
  activeTab: "map", // "map" | "timer"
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
  shortcuts: initialPrefs.shortcuts,
  shortcutPrevStatus: new Map(),
  lastShortcutSig: "",
  meterTimer: initialPrefs.meterTimer,
  timerTickId: null,
  lastTimerBadgeSig: "",
  timerWarned10: false,
  timerWarned0: false,
  timerBayHopAlerted: false,
  carparks: REAL_HK_DEMO_CARPARKS,
  carparksSource: "demo",
  carparksLoadedAt: 0,
  hkStreets: Array.isArray(window.__EMBEDDED_HK_STREETS__) ? window.__EMBEDDED_HK_STREETS__ : [],
  planner: {
    destLabel: "",
    destLat: null,
    destLng: null,
    stayMode: "hours",
    durationHours: 4,
    overnightTime: "08:00",
    maxWalkMeters: 400,
    lastPlans: [],
  },
  activeRoute: null,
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
        checkShortcutAlerts(state.lastUpdatedMs);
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
    checkShortcutAlerts(state.lastUpdatedMs);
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
    else if (cls.tier === "fresh" || (cls.tier === "offhours" && bay.status === "O")) cFresh++;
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

  // Update live monitored meter shortcut chips (O(k), signature-diffed)
  renderShortcutChips(nowMs, hktNow);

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
    const stroke = cls.tier === "suspect" ? "#D97706" : "#64748B";
    const dash = cls.tier === "suspect" ? ' stroke-dasharray="2,2"' : "";
    return (
      `<svg class="bay-leader" width="1" height="1" overflow="visible" aria-hidden="true">` +
      `<line x1="0" y1="0" x2="${dx}" y2="${dy}" stroke="${stroke}" stroke-width="1.2" stroke-opacity="0.48" stroke-linecap="round"${dash} />` +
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
const shortcutModal = document.getElementById("shortcutModal");
const bayHopModal = document.getElementById("bayHopModal");
const searchConfirmModal = document.getElementById("searchConfirmModal");

function openDetailSheet(bay, cls) {
  if (settingsModal) settingsModal.classList.remove("open");
  if (shortcutModal) shortcutModal.classList.remove("open");
  if (bayHopModal) bayHopModal.classList.remove("open");
  if (searchConfirmModal) searchConfirmModal.classList.remove("open");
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
  const scBayInp = document.getElementById("shortcutBayInput");
  if (scBayInp) scBayInp.placeholder = dict.shortcutBayPlaceholder;
  const scLblInp = document.getElementById("shortcutLabelInput");
  if (scLblInp) scLblInp.placeholder = dict.shortcutLabelPlaceholder;
  const plannerInp = document.getElementById("plannerDestInput");
  if (plannerInp) plannerInp.placeholder = dict.plannerDestPlaceholder;

  const langBtn = document.getElementById("langToggleBtn");
  if (langBtn) {
    langBtn.textContent = next === "zh" ? "EN" : "繁";
    langBtn.title = next === "zh" ? "Switch to English" : "切換至繁體中文";
  }

  const prefLang = document.getElementById("prefLang");
  if (prefLang) prefLang.value = next;

  state.lastShortcutSig = "";
  state.lastTimerBadgeSig = "";
  updateWaitReadout();
  renderStatusHeader();
  updateLastUpdatedDisplay();
  renderShortcutChips();
  if (shortcutModal && shortcutModal.classList.contains("open")) {
    renderShortcutModalList();
  }
  if (state.activeTab === "planner") {
    renderSmartStayPlanner();
  }
  if (state.activeRoute) {
    updateRouteBannerText();
  }
  renderMeterTimer();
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
    let maxVal = -1;
    let peakDow = -1;
    for (let d = 0; d < 7; d++) {
      const v = stats.byDow[d];
      if (Number.isFinite(v) && v > maxVal) {
        maxVal = v;
        peakDow = d;
      }
    }
    let html = "";
    for (let d = 0; d < 7; d++) {
      const v = stats.byDow[d];
      const hasVal = Number.isFinite(v) && v >= 0;
      const isPeak = hasVal && d === peakDow && maxVal >= 50;
      const isToday = d === hktNow.dow;
      const pctTxt = hasVal ? `${isPeak ? "★" : ""}${v}%` : "—";
      const h = hasVal ? Math.max(8, Math.min(100, v)) : 6;
      const lvl = !hasVal ? "" : v >= 70 ? "high" : v >= 45 ? "moderate" : "low";
      const clsStr = `dow-col${isToday ? " today" : ""}${isPeak ? " peak" : ""}`;
      const lblTxt = isToday ? (isZh ? `${dowLabels[d]}·今` : `${dowLabels[d]}*`) : dowLabels[d];
      html +=
        `<div class="${clsStr}">` +
        `<span class="dow-pct">${pctTxt}</span>` +
        `<div class="dow-track"><div class="dow-fill ${lvl}" style="height:${h}%"></div></div>` +
        `<span class="dow-lbl">${lblTxt}</span>` +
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

  updateSheetPinButton(bay);

  document.getElementById("sheetNavLink").href =
    `https://www.google.com/maps/search/?api=1&query=${bay.lat},${bay.lng}`;
}

function closeOverlays() {
  const hadSelection = state.selectedBayId !== null;
  state.selectedBayId = null;
  backdrop.classList.remove("open");
  detailSheet.classList.remove("open");
  detailSheet.setAttribute("aria-hidden", "true");
  if (settingsModal) settingsModal.classList.remove("open");
  if (shortcutModal) shortcutModal.classList.remove("open");
  if (bayHopModal) bayHopModal.classList.remove("open");
  if (searchConfirmModal) searchConfirmModal.classList.remove("open");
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
  if (shortcutModal) shortcutModal.classList.remove("open");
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

/* ============================================================================
   6B. USER METER-MONITORING SHORTCUTS (O(1) LOOKUP + ZERO-CHURN DIFFING)
   ============================================================================ */
function isBayPinned(bayId) {
  if (!bayId) return false;
  const key = String(bayId).trim().toUpperCase();
  for (let i = 0; i < state.shortcuts.length; i++) {
    if (state.shortcuts[i].id === key) return true;
  }
  return false;
}

function updateSheetPinButton(bay) {
  const btn = document.getElementById("sheetPinBtn");
  if (!btn || !bay) return;
  const pinned = isBayPinned(bay.id);
  const isZh = state.lang === "zh";
  btn.classList.toggle("pinned", pinned);
  btn.setAttribute("aria-pressed", pinned ? "true" : "false");
  btn.textContent = pinned
    ? isZh
      ? "★ 已監察"
      : "★ Watching"
    : isZh
    ? "☆ 監察"
    : "☆ Watch";
}

function getShortcutShortStat(bay, cls, isZh) {
  if (!bay || !cls) return "—";
  if (cls.tier === "free") return isZh ? "空位" : "FREE";
  if (cls.tier === "suspect") return isZh ? "空位?" : "FREE?";
  if (cls.tier === "nopark") return isZh ? "禁泊" : "NO PK";
  if (cls.tier === "offhours") return cls.pillText;
  return cls.pillText || "—";
}

function renderShortcutChips(nowMs = Date.now(), hktNow = getHktParts(nowMs)) {
  const container = document.getElementById("shortcutChips");
  if (!container) return;

  const list = state.shortcuts;
  if (list.length === 0) {
    if (state.lastShortcutSig !== "EMPTY") {
      container.innerHTML = "";
      state.lastShortcutSig = "EMPTY";
    }
    return;
  }

  const isZh = state.lang === "zh";
  const opts = {
    hktNow,
    displayMode: state.displayMode,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    index: state.index,
    bayStats: state.bayStats,
    lang: state.lang,
  };

  let sig = state.lang;
  const rows = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const sc = list[i];
    const bay = state.index.byId.get(sc.id) || null;
    const cls = bay ? classifyBay(bay, nowMs, opts) : null;
    const tier = cls ? cls.tier : "unknown";
    const stat = getShortcutShortStat(bay, cls, isZh);
    const displayName = sc.label || sc.id;
    sig += `|${sc.id}:${displayName}:${tier}:${stat}`;
    rows[i] = { sc, tier, stat, displayName };
  }

  if (sig === state.lastShortcutSig) return;
  state.lastShortcutSig = sig;

  let html = "";
  for (let i = 0; i < rows.length; i++) {
    const { sc, tier, stat, displayName } = rows[i];
    const dotCls =
      tier === "free" || tier === "prime" || tier === "fresh" || tier === "topup" || tier === "suspect"
        ? tier
        : "off";
    const extraCls =
      tier === "free" || tier === "prime" || tier === "suspect" ? ` tier-${tier}` : "";
    html +=
      `<button type="button" class="chip shortcut-chip${extraCls}" data-sc-id="${escapeHtml(sc.id)}" title="${escapeHtml(sc.id)}">` +
      `<span class="dot ${dotCls}"></span>` +
      `<span class="sc-name">${escapeHtml(displayName)}</span>` +
      `<span class="sc-stat">${escapeHtml(stat)}</span>` +
      `</button>`;
  }
  container.innerHTML = html;
}

function jumpToShortcutBay(bayId) {
  const key = String(bayId || "").trim().toUpperCase();
  if (!key) return;
  closeOverlays();
  if (state.activeTab !== "map") setActiveTab("map");
  const bay = state.index.byId.get(key);
  if (bay) {
    ensureBayVisibleInFilters(bay);
    map.setView([bay.lat, bay.lng], 19, { animate: true });
    const nowMs = Date.now();
    openDetailSheet(bay, classifyBay(bay, nowMs, getClassifyOpts(nowMs)));
    return;
  }
  const sc = state.shortcuts.find((s) => s.id === key);
  if (sc && Number.isFinite(sc.lat) && Number.isFinite(sc.lng)) {
    map.setView([sc.lat, sc.lng], 19, { animate: true });
    showToast(
      state.lang === "zh"
        ? `已移至錶位 ${sc.id}（正在同步車位狀態）`
        : `Centered on Bay ${sc.id} (syncing live status)`
    );
  } else {
    showToast(
      state.lang === "zh"
        ? `現有數據中找不到錶位 ${key}`
        : `Bay ${key} not found in current dataset`
    );
  }
}

function addShortcutEntry(bay, rawLabel = "") {
  const isZh = state.lang === "zh";
  const key = String(bay.id || "").trim().toUpperCase();
  if (!key) return false;
  if (isBayPinned(key)) {
    showToast(isZh ? `錶位 ${key} 已在監察清單中` : `Bay ${key} is already monitored`);
    return false;
  }
  if (state.shortcuts.length >= MAX_SHORTCUTS) {
    showToast(
      isZh
        ? `最多可同時監察 ${MAX_SHORTCUTS} 個錶位`
        : `Maximum ${MAX_SHORTCUTS} monitored shortcuts reached`
    );
    return false;
  }
  const label = String(rawLabel || "").trim().slice(0, 14);
  state.shortcuts = sanitizeShortcuts([
    ...state.shortcuts,
    {
      id: key,
      label,
      street: bay.street || "",
      streetTc: bay.streetTc || "",
      lat: bay.lat,
      lng: bay.lng,
    },
  ]);
  if (bay.status) {
    state.shortcutPrevStatus.set(key, bay.status);
  }
  savePrefs();
  state.lastShortcutSig = "";
  renderShortcutChips();
  if (shortcutModal && shortcutModal.classList.contains("open")) {
    renderShortcutModalList();
  }
  if (state.selectedBayId && state.selectedBayId.toUpperCase() === key) {
    updateSheetPinButton(bay);
  }
  const shownName = label ? `${label} (${key})` : key;
  showToast(isZh ? `已加入監察：${shownName}` : `Now monitoring ${shownName}`);
  return true;
}

function addShortcutByQuery(rawQuery, rawLabel = "") {
  const isZh = state.lang === "zh";
  const q = String(rawQuery || "").trim();
  if (!q) return false;
  const fuzzyHits = searchPlacesFuzzy(q, {
    index: state.index,
    carparks: state.carparks,
    hkStreets: state.hkStreets,
    limit: 6,
  });
  const bayMatch = fuzzyHits.find((h) => h && h.bay);
  if (bayMatch && bayMatch.bay) {
    return addShortcutEntry(bayMatch.bay, rawLabel);
  }
  const result = state.index.search(q);
  if (!result || !result.bay) {
    showToast(
      isZh
        ? `找不到「${q}」— 請輸入錶位編號或街名（例：2729A / 羅富國徑）`
        : `"${q}" not found — enter a bay, pole ID, or street (e.g. 2729A)`
    );
    return false;
  }
  return addShortcutEntry(result.bay, rawLabel);
}

function removeShortcut(bayId) {
  const key = String(bayId || "").trim().toUpperCase();
  const prevLen = state.shortcuts.length;
  state.shortcuts = state.shortcuts.filter((s) => s.id !== key);
  if (state.shortcuts.length === prevLen) return;
  state.shortcutPrevStatus.delete(key);
  savePrefs();
  state.lastShortcutSig = "";
  renderShortcutChips();
  if (shortcutModal && shortcutModal.classList.contains("open")) {
    renderShortcutModalList();
  }
  if (state.selectedBayId && state.selectedBayId.toUpperCase() === key) {
    const bay = state.index.byId.get(key);
    if (bay) updateSheetPinButton(bay);
  }
  showToast(state.lang === "zh" ? `已移除監察：${key}` : `Removed ${key} from watch list`);
}

function togglePinBay(bay) {
  if (!bay) return;
  if (isBayPinned(bay.id)) {
    removeShortcut(bay.id);
  } else {
    addShortcutEntry(bay, "");
  }
}

function renderShortcutModalList() {
  const listEl = document.getElementById("shortcutModalList");
  if (!listEl) return;
  const isZh = state.lang === "zh";
  if (state.shortcuts.length === 0) {
    listEl.innerHTML = `<div class="shortcut-empty">${
      isZh
        ? "未有監察錶位。輸入錶位編號，或在錶位詳情按「☆ 監察」即可快速加入。"
        : "No monitored bays yet. Add a bay ID above or tap ☆ Watch inside any bay sheet."
    }</div>`;
    return;
  }
  const nowMs = Date.now();
  const opts = getClassifyOpts(nowMs);
  listEl.innerHTML = state.shortcuts
    .map((sc) => {
      const bay = state.index.byId.get(sc.id) || null;
      const cls = bay ? classifyBay(bay, nowMs, opts) : null;
      const tier = cls ? cls.tier : "unknown";
      const stat = getShortcutShortStat(bay, cls, isZh);
      const title = sc.label ? `${sc.label} · ${sc.id}` : `${isZh ? "錶位" : "Bay"} ${sc.id}`;
      const stName = isZh
        ? (bay && bay.streetTc) || sc.streetTc || formatTitleCase((bay && bay.street) || sc.street)
        : formatTitleCase((bay && bay.street) || sc.street) || sc.streetTc;
      const badgeCls =
        tier === "free"
          ? "free"
          : tier === "prime"
          ? "prime"
          : tier === "suspect"
          ? "suspect"
          : "muted";
      return (
        `<div class="shortcut-row">` +
        `<div class="shortcut-row-info">` +
        `<div class="shortcut-row-top">` +
        `<span class="st-badge ${badgeCls}">${escapeHtml(stat)}</span>` +
        `<span class="shortcut-row-title">${escapeHtml(title)}</span>` +
        `</div>` +
        `<div class="shortcut-row-sub">${escapeHtml(stName || sc.id)}</div>` +
        `</div>` +
        `<div class="shortcut-row-actions">` +
        `<button type="button" class="redirect-btn" data-sc-show="${escapeHtml(sc.id)}">${isZh ? "查看" : "Show"}</button>` +
        `<button type="button" class="shortcut-del-btn" data-sc-del="${escapeHtml(sc.id)}" aria-label="${isZh ? "移除" : "Remove"}">✕</button>` +
        `</div>` +
        `</div>`
      );
    })
    .join("");
}

function openShortcutModal() {
  detailSheet.classList.remove("open");
  detailSheet.setAttribute("aria-hidden", "true");
  if (settingsModal) settingsModal.classList.remove("open");
  state.selectedBayId = null;
  renderShortcutModalList();
  backdrop.classList.add("open");
  if (shortcutModal) shortcutModal.classList.add("open");
  const inp = document.getElementById("shortcutBayInput");
  if (inp) inp.focus();
}

function checkShortcutAlerts(nowMs) {
  if (state.shortcuts.length === 0) return;
  const alerts = evaluateShortcutAlerts(
    state.shortcuts,
    state.shortcutPrevStatus,
    state.index,
    nowMs,
    getClassifyOpts(nowMs)
  );
  if (alerts.length === 0) return;
  const first = alerts[0];
  const isZh = state.lang === "zh";
  const name = first.shortcut.label
    ? `${first.shortcut.label} (${first.bay.id})`
    : first.bay.id;
  const extra =
    alerts.length > 1
      ? isZh
        ? ` 等 ${alerts.length} 個錶位`
        : ` (+${alerts.length - 1} more)`
      : "";
  showToast(
    isZh
      ? `監察提示：${name}${extra} 現有空位！`
      : `Watch Alert: ${name}${extra} is now FREE!`
  );
}

/* ============================================================================
   6C. SIMPLE PARKING METER TIMER TAB (PAID COUNT + REMAINING TIME & TOP-UPS)
   ============================================================================ */
function setActiveTab(tab) {
  const next = tab === "timer" ? "timer" : tab === "planner" ? "planner" : "map";
  state.activeTab = next;
  const isMap = next === "map";
  const isPlanner = next === "planner";
  const isTimer = next === "timer";

  const mapBtn = document.getElementById("tabMapBtn");
  const plannerBtn = document.getElementById("tabPlannerBtn");
  const timerBtn = document.getElementById("tabTimerBtn");
  if (mapBtn) {
    mapBtn.classList.toggle("active", isMap);
    mapBtn.setAttribute("aria-selected", isMap ? "true" : "false");
  }
  if (plannerBtn) {
    plannerBtn.classList.toggle("active", isPlanner);
    plannerBtn.setAttribute("aria-selected", isPlanner ? "true" : "false");
  }
  if (timerBtn) {
    timerBtn.classList.toggle("active", isTimer);
    timerBtn.setAttribute("aria-selected", isTimer ? "true" : "false");
  }

  const filterStrip = document.getElementById("filterStrip");
  const mapFab = document.getElementById("mapFabStack");
  const bottomDock = document.getElementById("bottomDock");
  const plannerView = document.getElementById("plannerView");
  const timerView = document.getElementById("timerView");
  const routeBanner = document.getElementById("routeBanner");
  if (filterStrip) filterStrip.hidden = !isMap;
  if (mapFab) mapFab.hidden = !isMap;
  if (bottomDock) bottomDock.hidden = !isMap;
  if (plannerView) plannerView.hidden = !isPlanner;
  if (timerView) timerView.hidden = !isTimer;
  if (routeBanner) routeBanner.hidden = !isMap || !state.activeRoute;

  if (isPlanner) {
    closeOverlays();
    loadCarparks(false);
    renderSmartStayPlanner();
  } else if (isTimer) {
    closeOverlays();
    renderMeterTimer();
  } else {
    requestAnimationFrame(() => {
      map.invalidateSize(false);
      scheduleRender();
    });
  }
}

function formatTimerMinsLabel(mins, lang) {
  const isZh = lang === "zh";
  if (mins >= 60 && mins % 60 === 0) {
    return isZh ? `${mins / 60}小時` : `${mins / 60}h`;
  }
  return formatDuration(mins, lang);
}

function updateTimerTabBadge(snap, isZh) {
  const badge = document.getElementById("tabTimerBadge");
  if (!badge) return;
  if (snap.status === "idle") {
    if (state.lastTimerBadgeSig !== "IDLE") {
      badge.hidden = true;
      badge.textContent = "";
      state.lastTimerBadgeSig = "IDLE";
    }
    return;
  }
  const text =
    snap.status === "expired"
      ? isZh
        ? "已到期"
        : "EXP"
      : `${snap.remainingMins}${isZh ? "分" : "m"}`;
  const sig = `${snap.status}|${text}`;
  if (sig === state.lastTimerBadgeSig) return;
  state.lastTimerBadgeSig = sig;
  badge.hidden = false;
  badge.textContent = text;
  badge.className = `tab-timer-badge${snap.status === "warning" ? " warning" : snap.status === "expired" ? " expired" : ""}`;
}

function renderMeterTimer(nowMs = Date.now()) {
  const t = state.meterTimer;
  const snap = getMeterTimerSnapshot(t, nowMs);
  const isZh = state.lang === "zh";

  updateTimerTabBadge(snap, isZh);

  // Auto-pop 15-min Bay-Hop Relay when remote top-ups are exhausted and <= 15m left
  if (
    t.active &&
    snap.topupsLeft === 0 &&
    snap.remainingMs > 0 &&
    snap.remainingMins <= 15 &&
    !state.timerBayHopAlerted
  ) {
    state.timerBayHopAlerted = true;
    openBayHopModal(nowMs);
  }

  // Alert toast once at <= 10m remaining and once on expiry
  if (snap.status === "warning" && !state.timerWarned10) {
    state.timerWarned10 = true;
    showToast(
      isZh
        ? `咪錶提示：尚餘約 ${snap.remainingMins} 分鐘到期`
        : `Meter Alert: ~${snap.remainingMins}m left before expiry`
    );
  } else if (snap.status === "expired" && !state.timerWarned0) {
    state.timerWarned0 = true;
    showToast(isZh ? "咪錶計時已到期！請檢查入錶狀態" : "Parking meter time expired!");
  }

  // Only touch full Timer view DOM when Timer tab is visible (keeps Map tab 100% zero-overhead)
  const timerView = document.getElementById("timerView");
  if (!timerView || timerView.hidden) return;

  // Render active Smart Stay plan banner if present or timer is active
  const planBanner = document.getElementById("timerPlanBanner");
  const planTitle = document.getElementById("timerPlanTitle");
  const planNext = document.getElementById("timerPlanNext");
  if (planBanner) {
    const hasSteps = Array.isArray(t.planSteps) && t.planSteps.length > 0;
    if (hasSteps || (t.active && t.bayId)) {
      planBanner.hidden = false;
      if (planTitle) {
        planTitle.textContent = hasSteps
          ? isZh
            ? "長泊方案時間表"
            : "Smart Stay Schedule"
          : isZh
          ? `錶位 ${t.bayId} 換位助手`
          : `Bay ${t.bayId} Relay Helper`;
      }
      if (planNext) {
        if (hasSteps) {
          const upcoming = t.planSteps.filter((s) => s.atMs >= nowMs - 60000).slice(0, 3);
          const list = upcoming.length > 0 ? upcoming : t.planSteps.slice(-2);
          planNext.textContent = list
            .map((s) => `${formatHktHHMM(s.atMs)} ${formatPlanStepLabel(s.action, isZh)}`)
            .join(" → ");
        } else {
          planNext.textContent =
            snap.topupsLeft === 0
              ? isZh
                ? "遙距加時已用完，到期前 15 分鐘將自動彈出 200 米內換位建議。"
                : "No remote top-ups left — bay-hop relay auto-pops at ≤15m remaining."
              : isZh
              ? `尚可遙距加時 ${snap.topupsLeft} 次，隨時可按「附近換位」搵下一個空位。`
              : `${snap.topupsLeft} remote top-up left — tap Bay Hop anytime to check nearby bays.`;
        }
      }
    } else {
      planBanner.hidden = true;
    }
  }

  const lcd = document.getElementById("timerLcdCard");
  if (lcd) lcd.className = `timer-lcd-card status-${snap.status}`;

  const bayTag = document.getElementById("timerBayTag");
  if (bayTag) {
    bayTag.textContent = t.bayId
      ? t.bayLabel
        ? `${isZh ? "錶位" : "Bay"} ${t.bayId} · ${t.bayLabel}`
        : `${isZh ? "錶位" : "Bay"} ${t.bayId}`
      : isZh
      ? `自訂咪錶（${formatTimerMinsLabel(t.lpp, "zh")}錶）`
      : `Custom Meter (${formatTimerMinsLabel(t.lpp, "en")} limit)`;
  }

  const pill = document.getElementById("timerStatusPill");
  if (pill) {
    pill.textContent =
      snap.status === "idle"
        ? isZh
          ? "準備開錶"
          : "Ready"
        : snap.status === "running"
        ? isZh
          ? "計時中"
          : "Running"
        : snap.status === "warning"
        ? isZh
          ? "快到期"
          : "Due Soon"
        : isZh
        ? "已到期"
        : "Expired";
  }

  const clockEl = document.getElementById("timerCountdown");
  if (clockEl) clockEl.textContent = snap.countdownText;

  const minsEl = document.getElementById("timerMinsLeft");
  if (minsEl) {
    if (snap.status === "idle") {
      minsEl.textContent = isZh ? "選擇時限並開始入錶計時" : "Pick meter limit and tap Start";
    } else if (snap.status === "expired") {
      minsEl.textContent = isZh
        ? `已超時 ${snap.overdueMins} 分鐘`
        : `Overdue by ${snap.overdueMins} min`;
    } else {
      minsEl.textContent = isZh
        ? `尚餘 ${snap.remainingMins} 分鐘`
        : `${snap.remainingMins} min left`;
    }
  }

  const expEl = document.getElementById("timerExpiresAt");
  if (expEl) {
    if (t.active && t.expiresAt > 0) {
      const p = getHktParts(t.expiresAt);
      expEl.textContent = isZh
        ? `到期 ${pad2(p.hour)}:${pad2(p.minute)} HKT`
        : `Ends ${pad2(p.hour)}:${pad2(p.minute)} HKT`;
    } else {
      expEl.textContent = "";
    }
  }

  const fillEl = document.getElementById("timerProgressFill");
  if (fillEl) fillEl.style.width = `${snap.progressPct}%`;

  const paidEl = document.getElementById("timerPaidCount");
  if (paidEl) {
    paidEl.textContent = isZh ? `${snap.paidCount} 次` : `${snap.paidCount}×`;
  }

  const leftEl = document.getElementById("timerTopupsLeft");
  if (leftEl) {
    leftEl.textContent = isZh ? `${snap.topupsLeft} 次` : `${snap.topupsLeft} left`;
    leftEl.className = `timer-stat-val${snap.topupsLeft === 0 ? " warn" : " good"}`;
  }

  const addableEl = document.getElementById("timerAddableLeft");
  if (addableEl) {
    addableEl.textContent =
      snap.addableMinsLeft > 0
        ? formatTimerMinsLabel(snap.addableMinsLeft, state.lang)
        : isZh
        ? "0分"
        : "0m";
    addableEl.className = `timer-stat-val${snap.addableMinsLeft === 0 ? " warn" : ""}`;
  }

  // Sync LPP selector buttons
  document.querySelectorAll("#timerLppRow .timer-seg-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.timerLpp) === t.lpp);
  });

  // Update quick-add labels for zh/en
  document.querySelectorAll(".timer-quick-btn").forEach((btn) => {
    const m = Number(btn.dataset.addMins);
    btn.textContent = `+${formatTimerMinsLabel(m, state.lang)}`;
  });

  const payBtn = document.getElementById("timerPrimaryPayBtn");
  if (payBtn) {
    const stepLbl = formatTimerMinsLabel(t.lpp, state.lang);
    if (!t.active) {
      payBtn.className = "btn-primary timer-pay-btn";
      payBtn.textContent = isZh ? `開始入錶（+${stepLbl}）` : `Start Meter (+${stepLbl})`;
    } else if (snap.topupsLeft > 0) {
      payBtn.className = "btn-primary timer-pay-btn topup";
      payBtn.textContent = isZh
        ? `＋ 再入錶 / 加時（+${stepLbl}）`
        : `+ Top Up Meter (+${stepLbl})`;
    } else {
      payBtn.className = "btn-primary timer-pay-btn limit-hit";
      payBtn.textContent = isZh
        ? `已達遙距上限 · 手動再記（+${stepLbl}）`
        : `Remote Cap Reached · Log (+${stepLbl})`;
    }
  }

  const histCard = document.getElementById("timerHistoryCard");
  const histList = document.getElementById("timerHistoryList");
  const totalMeta = document.getElementById("timerTotalPaidMeta");
  if (histCard && histList) {
    if (!t.active || t.history.length === 0) {
      histCard.hidden = true;
      histList.innerHTML = "";
    } else {
      histCard.hidden = false;
      if (totalMeta) {
        const totLbl = formatTimerMinsLabel(snap.totalPaidMins, state.lang);
        const capLbl = formatTimerMinsLabel(snap.maxTotalMins, state.lang);
        totalMeta.textContent = isZh ? `累計 ${totLbl} / 上限 ${capLbl}` : `${totLbl} / ${capLbl} max`;
      }
      histList.innerHTML = t.history
        .map((h, idx) => {
          const p = getHktParts(h.at);
          const tag =
            idx === 0
              ? isZh
                ? "首次入錶"
                : "Initial"
              : isZh
              ? `第 ${idx} 次加時`
              : `Top-up #${idx}`;
          return (
            `<div class="timer-log-row">` +
            `<span class="timer-log-idx">#${idx + 1} ${tag} · ${pad2(p.hour)}:${pad2(p.minute)}</span>` +
            `<span class="timer-log-mins">+${formatTimerMinsLabel(h.mins, state.lang)}</span>` +
            `</div>`
          );
        })
        .join("");
    }
  }
}

function syncTimerInterval() {
  if (state.timerTickId) {
    clearInterval(state.timerTickId);
    state.timerTickId = null;
  }
  if (state.meterTimer.active) {
    state.timerTickId = setInterval(() => {
      if (!document.hidden) renderMeterTimer(Date.now());
    }, 1000);
  }
}

function recordMeterPay(addMins) {
  const nowMs = Date.now();
  const next = addMeterPayment(state.meterTimer, addMins, nowMs);
  state.meterTimer = next;
  state.timerWarned10 = false;
  state.timerWarned0 = false;
  state.timerBayHopAlerted = false;
  savePrefs();
  syncTimerInterval();
  renderMeterTimer(nowMs);
  const isZh = state.lang === "zh";
  const snap = getMeterTimerSnapshot(next, nowMs);
  const stepLbl = formatTimerMinsLabel(addMins, state.lang);
  showToast(
    isZh
      ? `已記錄入錶 +${stepLbl}（已入 ${snap.paidCount} 次 · 尚可加時 ${snap.topupsLeft} 次）`
      : `Logged +${stepLbl} (Paid ${snap.paidCount}× · ${snap.topupsLeft} top-up left)`
  );
}

function resetMeterTimer() {
  state.meterTimer = sanitizeMeterTimer({ lpp: state.meterTimer.lpp });
  state.timerWarned10 = false;
  state.timerWarned0 = false;
  state.timerBayHopAlerted = false;
  savePrefs();
  syncTimerInterval();
  renderMeterTimer();
  showToast(state.lang === "zh" ? "已重設咪錶計時器" : "Meter timer reset");
}

function startTimerForBay(bay, extraPlan = null) {
  if (!bay) return;
  const lpp = [30, 60, 120].includes(Number(bay.lpp)) ? Number(bay.lpp) : 120;
  const label = state.lang === "zh" ? bay.streetTc || formatTitleCase(bay.street) : formatTitleCase(bay.street);
  state.meterTimer = sanitizeMeterTimer({
    ...state.meterTimer,
    bayId: bay.id,
    bayLabel: label,
    bayLat: bay.lat,
    bayLng: bay.lng,
    lpp,
    planSteps: extraPlan && Array.isArray(extraPlan.steps) ? extraPlan.steps : state.meterTimer.planSteps,
    planEndMs: extraPlan && Number.isFinite(extraPlan.endMs) ? extraPlan.endMs : state.meterTimer.planEndMs,
  });
  state.timerBayHopAlerted = false;
  savePrefs();
  setActiveTab("timer");
  renderMeterTimer();
  showToast(
    state.lang === "zh"
      ? `已載入錶位 ${bay.id}（${formatTimerMinsLabel(lpp, "zh")}錶），按「開始入錶」即計時`
      : `Loaded Bay ${bay.id} (${formatTimerMinsLabel(lpp, "en")} limit) — tap Start Meter`
  );
}

/* ============================================================================
   6D. SMART STAY PLANNER, CARPARKS, WALKING ROUTE & 15-MIN BAY-HOP RELAY
   ============================================================================ */
let routeLayerGroup = null;
let carparksInflight = null;

function formatHktHHMM(epochMs) {
  const p = getHktParts(epochMs);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

function formatPlanStepLabel(action, isZh) {
  if (action === "pay") return isZh ? "首次入錶" : "Initial meter pay";
  if (action === "topup") return isZh ? "遙距加時" : "Remote top-up";
  if (action === "hop") return isZh ? "換位再入錶" : "Hop bay & pay";
  if (action === "free") return isZh ? "免費時段（無需入錶）" : "Free period (no fee)";
  if (action === "no_parking") return isZh ? "禁止泊車時段（須駛離）" : "No-parking period";
  if (action === "carpark_in") return isZh ? "泊入時租停車場" : "Enter hourly car park";
  if (action === "leave") return isZh ? "預計攞車" : "Planned pickup";
  return action;
}

async function loadCarparks(force = false) {
  const now = Date.now();
  if (!force && state.carparksLoadedAt > 0 && now - state.carparksLoadedAt < CARPARK_CACHE_TTL_MS) {
    return;
  }
  if (carparksInflight) return carparksInflight;

  const isHttp = window.location.protocol === "http:" || window.location.protocol === "https:";
  if (!isHttp) return;

  carparksInflight = (async () => {
    const canTryNetlifyApi =
      window.location.protocol === "https:" &&
      window.location.hostname !== "localhost" &&
      window.location.hostname !== "127.0.0.1" &&
      state.netlifyApiStatus !== "unavailable";

    if (canTryNetlifyApi) {
      try {
        // 1. Try Netlify /api/carparks proxy first on hosted HTTPS origins
        const r = await fetchWithTimeout("/api/carparks", {}, 6500);
        if (r.ok) {
          const j = await r.json();
          if (j && j.ok && Array.isArray(j.carparks) && j.carparks.length > 0) {
            state.carparks = j.carparks;
            state.carparksSource = "DATA.GOV.HK";
            state.carparksLoadedAt = Date.now();
            if (state.activeTab === "planner") renderSmartStayPlanner();
            return;
          }
        }
      } catch {
        /* fall through to direct DATA.GOV.HK */
      }
    }

    try {
      const [rZh, rEn, rVac] = await Promise.all([
        fetchWithTimeout(DIRECT_CP_INFO_ZH, {}, 8000),
        fetchWithTimeout(DIRECT_CP_INFO_EN, {}, 8000).catch(() => null),
        fetchWithTimeout(DIRECT_CP_VACANCY, {}, 8000),
      ]);
      if (rZh.ok && rVac.ok) {
        const [jZh, jEn, jVac] = await Promise.all([
          rZh.json(),
          rEn && rEn.ok ? rEn.json().catch(() => null) : Promise.resolve(null),
          rVac.json(),
        ]);
        const normalized = normalizeCarparksPayload(jZh, jEn, jVac);
        if (normalized.length > 0) {
          state.carparks = normalized;
          state.carparksSource = "DATA.GOV.HK";
          state.carparksLoadedAt = Date.now();
          if (state.activeTab === "planner") renderSmartStayPlanner();
        }
      }
    } catch {
      /* keep REAL_HK_DEMO_CARPARKS silently */
    }
  })();

  try {
    await carparksInflight;
  } finally {
    carparksInflight = null;
  }
}

function getPlannerTarget() {
  const p = state.planner;
  if (Number.isFinite(p.destLat) && Number.isFinite(p.destLng)) {
    return {
      lat: p.destLat,
      lng: p.destLng,
      label: p.destLabel || (state.lang === "zh" ? "自訂目的地" : "Selected destination"),
    };
  }
  const c = map.getCenter();
  return {
    lat: c.lat,
    lng: c.lng,
    label: state.lang === "zh" ? "目前地圖中心" : "Current map center",
  };
}

function clearWalkingRouteOnMap() {
  if (routeLayerGroup) {
    map.removeLayer(routeLayerGroup);
    routeLayerGroup = null;
  }
  state.activeRoute = null;
  const banner = document.getElementById("routeBanner");
  if (banner) banner.hidden = true;
}

function updateRouteBannerText() {
  const r = state.activeRoute;
  const banner = document.getElementById("routeBanner");
  if (!r || !banner) return;
  const isZh = state.lang === "zh";
  const titleEl = document.getElementById("routeBannerTitle");
  const subEl = document.getElementById("routeBannerSub");
  const navEl = document.getElementById("routeBannerNav");
  const targetTitle = isZh ? r.titleTc || r.titleEn : r.titleEn || r.titleTc;
  if (titleEl) {
    titleEl.textContent = isZh ? `步行路線：${targetTitle}` : `Walk Route: ${targetTitle}`;
  }
  if (subEl) {
    subEl.textContent = isZh
      ? `距離目的地 ${r.distMeters}米 · 步行約 ${r.walkMins} 分鐘`
      : `${r.distMeters}m from destination · ~${r.walkMins} min walk`;
  }
  if (navEl) {
    navEl.href = `https://www.google.com/maps/dir/?api=1&destination=${r.toLat},${r.toLng}&travelmode=driving`;
  }
}

function showWalkingRouteOnMap(plan) {
  if (!plan) return;
  const target = getPlannerTarget();
  const isZh = state.lang === "zh";

  if (routeLayerGroup) {
    map.removeLayer(routeLayerGroup);
    routeLayerGroup = null;
  }

  const line = L.polyline(
    [
      [target.lat, target.lng],
      [plan.lat, plan.lng],
    ],
    {
      color: "#2563EB",
      weight: 4,
      opacity: 0.9,
      dashArray: "7 7",
    }
  );
  const destMarker = L.circleMarker([target.lat, target.lng], {
    radius: 7,
    color: "#FFFFFF",
    weight: 2.5,
    fillColor: "#9E4756",
    fillOpacity: 1,
  });
  const spotMarker = L.circleMarker([plan.lat, plan.lng], {
    radius: 8,
    color: "#FFFFFF",
    weight: 2.5,
    fillColor: "#2563EB",
    fillOpacity: 1,
  });

  routeLayerGroup = L.layerGroup([line, destMarker, spotMarker]).addTo(map);

  const titleTc =
    plan.type === "carpark"
      ? plan.carpark.nameTc || plan.carpark.nameEn
      : `${plan.bay.streetTc || formatTitleCase(plan.bay.street)} · ${plan.bay.id}`;
  const titleEn =
    plan.type === "carpark"
      ? plan.carpark.nameEn || plan.carpark.nameTc
      : `${formatTitleCase(plan.bay.street)} · ${plan.bay.id}`;

  state.activeRoute = {
    fromLat: target.lat,
    fromLng: target.lng,
    toLat: plan.lat,
    toLng: plan.lng,
    distMeters: plan.distMeters,
    walkMins: plan.walkMins,
    titleTc,
    titleEn,
  };

  setActiveTab("map");
  updateRouteBannerText();
  const banner = document.getElementById("routeBanner");
  if (banner) banner.hidden = false;

  if (plan.type === "meter" && plan.bay) {
    ensureBayVisibleInFilters(plan.bay);
  }
  const bounds = L.latLngBounds([
    [target.lat, target.lng],
    [plan.lat, plan.lng],
  ]);
  map.fitBounds(bounds.pad(0.35), { maxZoom: 18, animate: true });
  showToast(
    isZh
      ? `已顯示步行路線（${plan.distMeters}米 · 約 ${plan.walkMins} 分鐘）`
      : `Showing walking route (${plan.distMeters}m · ~${plan.walkMins} min)`
  );
}

function applySmartStayPlan(plan) {
  if (!plan || plan.type !== "meter" || !plan.bay) return;
  const bay = plan.bay;
  const nowMs = Date.now();
  const isZh = state.lang === "zh";
  const lpp = [30, 60, 120].includes(Number(bay.lpp)) ? Number(bay.lpp) : 120;
  const label = isZh ? bay.streetTc || formatTitleCase(bay.street) : formatTitleCase(bay.street);
  const firstPaidStep = plan.steps.find((s) => s.action === "pay");

  let nextTimer = sanitizeMeterTimer({
    active: false,
    bayId: bay.id,
    bayLabel: label,
    bayLat: bay.lat,
    bayLng: bay.lng,
    lpp,
    maxTopups: 1,
    planSteps: plan.steps,
    planEndMs: plan.steps.length > 0 ? plan.steps[plan.steps.length - 1].endMs : 0,
  });

  if (firstPaidStep && firstPaidStep.mins > 0) {
    nextTimer = addMeterPayment(nextTimer, firstPaidStep.mins, nowMs);
  }

  state.meterTimer = nextTimer;
  state.timerWarned10 = false;
  state.timerWarned0 = false;
  state.timerBayHopAlerted = false;
  savePrefs();
  syncTimerInterval();
  setActiveTab("timer");
  renderMeterTimer(nowMs);

  showToast(
    firstPaidStep
      ? isZh
        ? `已啟動長泊方案：錶位 ${bay.id}（已自動計時 +${formatTimerMinsLabel(firstPaidStep.mins, "zh")}）`
        : `Smart Stay started: Bay ${bay.id} (timer +${formatTimerMinsLabel(firstPaidStep.mins, "en")})`
      : isZh
      ? `已載入免費時段方案：錶位 ${bay.id}（現時免費）`
      : `Loaded free-period plan: Bay ${bay.id} (currently free)`
  );
}

function renderSmartStayPlanner(nowMs = Date.now()) {
  const plannerView = document.getElementById("plannerView");
  if (!plannerView || plannerView.hidden) return;

  const isZh = state.lang === "zh";
  const p = state.planner;
  const target = getPlannerTarget();
  const endMs = computeStayEndMs(nowMs, p.stayMode, p.durationHours, p.overnightTime);

  const destMeta = document.getElementById("plannerDestMeta");
  if (destMeta) {
    destMeta.textContent = isZh
      ? `目前目標：${target.label}`
      : `Target: ${target.label}`;
  }

  const winBadge = document.getElementById("plannerWindowBadge");
  if (winBadge) {
    const startStr = formatHktHHMM(nowMs);
    const endStr = formatHktHHMM(endMs);
    const nextDay = getHktParts(endMs).dayKey !== getHktParts(nowMs).dayKey;
    winBadge.textContent = `${startStr} → ${nextDay ? (isZh ? "明 " : "+1d ") : ""}${endStr}`;
  }

  // Sync segmented buttons & sub-rows
  document.querySelectorAll("#plannerStayRow .planner-seg-btn").forEach((btn) => {
    const m = btn.dataset.stayMode;
    const h = Number(btn.dataset.stayHrs);
    const isAct = m === "overnight" ? p.stayMode === "overnight" : p.stayMode === "hours" && p.durationHours === h;
    btn.classList.toggle("active", isAct);
    if (m === "hours" && Number.isFinite(h)) {
      btn.textContent = isZh ? `${h}小時` : `${h}h`;
    }
  });

  const hoursRow = document.getElementById("plannerHoursRow");
  const overnightRow = document.getElementById("plannerOvernightRow");
  if (hoursRow) hoursRow.hidden = p.stayMode === "overnight";
  if (overnightRow) overnightRow.hidden = p.stayMode !== "overnight";

  const hrsSel = document.getElementById("plannerHoursSelect");
  if (hrsSel) {
    hrsSel.value = String(p.durationHours);
    for (let i = 0; i < hrsSel.options.length; i++) {
      const v = hrsSel.options[i].value;
      hrsSel.options[i].textContent = isZh ? `${v} 小時` : `${v} hr${v === "1" ? "" : "s"}`;
    }
  }
  const ovInp = document.getElementById("plannerOvernightTime");
  if (ovInp && ovInp.value !== p.overnightTime) ovInp.value = p.overnightTime;

  document.querySelectorAll("#plannerWalkRow .planner-seg-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.walkM) === p.maxWalkMeters);
  });

  const result = generateSmartStayPlans({
    targetLat: target.lat,
    targetLng: target.lng,
    startMs: nowMs,
    endMs,
    stayMode: p.stayMode,
    maxWalkMeters: p.maxWalkMeters,
    vehicleType: state.vehicleType,
    index: state.index,
    carparks: state.carparks,
    bayStats: state.bayStats,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    lang: state.lang,
  });

  p.lastPlans = result.plans;

  const metaEl = document.getElementById("plannerMetaBar");
  if (metaEl) {
    const cpTag = state.carparksSource === "DATA.GOV.HK" ? (isZh ? "實時" : "Live") : isZh ? "示範" : "Demo";
    metaEl.textContent = isZh
      ? `已分析 ${result.meta.candidateBays} 個咪錶位 ＋ ${result.meta.candidateCarparks} 個停車場（${cpTag}）· 排除疑似壞感應器`
      : `Analyzed ${result.meta.candidateBays} meters + ${result.meta.candidateCarparks} car parks (${cpTag}) · suspect sensors excluded`;
  }

  const listEl = document.getElementById("plannerCardsList");
  if (!listEl) return;

  if (result.plans.length === 0) {
    listEl.innerHTML = `<div class="planner-empty">${
      isZh
        ? `方圓 ${p.maxWalkMeters} 米內暫無合適泊車方案。建議放寬步行距離至 800m 或在地圖移至目標街道。`
        : `No matching options within ${p.maxWalkMeters}m. Try 800m walk range or pan map to target street.`
    }</div>`;
    return;
  }

  const rankLabels = ["A", "B", "C"];
  listEl.innerHTML = result.plans
    .map((plan, idx) => {
      const rank = rankLabels[idx] || String(idx + 1);
      const kindCls = plan.kind;
      const kindTxt =
        plan.kind === "bridge"
          ? isZh
            ? "免費時段銜接"
            : "Free-Period Bridge"
          : plan.kind === "relay"
          ? isZh
            ? "合法換位接力"
            : "Legal Bay Relay"
          : isZh
          ? "附近時租停車場"
          : "Nearby Car Park";

      const costHtml = !plan.priceKnown
        ? `<div class="plan-cost-val unknown-cost">${isZh ? "價錢未提供" : "Rate N/A"}</div><div class="plan-cost-sub">${isZh ? "見現場收費牌" : "See on-site"}</div>`
        : plan.totalCost === 0
        ? `<div class="plan-cost-val free-cost">$0</div><div class="plan-cost-sub">${isZh ? "免費時段" : "Free"}</div>`
        : `<div class="plan-cost-val">$${plan.totalCost}</div><div class="plan-cost-sub">${
            plan.type === "carpark"
              ? plan.usedNightPark
                ? isZh
                  ? "夜泊優惠"
                  : "Night park"
                : `$${plan.hourlyRate}/${isZh ? "小時" : "hr"}`
              : isZh
              ? "預計錶費"
              : "Est. meter"
          }</div>`;

      let title = "";
      let sub = "";
      const metrics = [];
      metrics.push(
        `<span class="plan-metric-chip">${isZh ? `步行 ${plan.walkMins} 分鐘 (${plan.distMeters}m)` : `${plan.walkMins}m walk (${plan.distMeters}m)`}</span>`
      );

      if (plan.type === "meter") {
        const b = plan.bay;
        title = isZh
          ? `${b.streetTc || formatTitleCase(b.street)} · 錶位 ${b.id}`
          : `${formatTitleCase(b.street)} · Bay ${b.id}`;
        const lppTxt = formatTimerMinsLabel(b.lpp, state.lang);
        sub = isZh
          ? `${lppTxt}咪錶 · 現況：${plan.cls.statusLabel}${plan.freeCount > 0 ? `（同街 ${plan.freeCount} 空位）` : ""}`
          : `${lppTxt} meter · Now: ${plan.cls.statusLabel}${plan.freeCount > 0 ? ` (${plan.freeCount} free on street)` : ""}`;

        metrics.push(
          `<span class="plan-metric-chip${plan.hopCount === 0 ? " good" : ""}">${
            plan.hopCount === 0
              ? isZh
                ? "0 次換位"
                : "0 bay hops"
              : isZh
              ? `需換位 ${plan.hopCount} 次`
              : `${plan.hopCount} bay hop${plan.hopCount > 1 ? "s" : ""}`
          }</span>`
        );
        if (b.lpp >= 120) {
          metrics.push(`<span class="plan-metric-chip good">${isZh ? "2小時長錶" : "2h Meter"}</span>`);
        }
        if (plan.hitsNoParking) {
          metrics.push(`<span class="plan-metric-chip warn">${isZh ? "含禁泊時段" : "Hits No-Park"}</span>`);
        }
      } else {
        const cp = plan.carpark;
        title = isZh ? cp.nameTc || cp.nameEn : cp.nameEn || cp.nameTc;
        sub = isZh ? cp.addressTc || cp.addressEn : cp.addressEn || cp.addressTc;
        const vacTxt =
          cp.vacancy > 0
            ? isZh
              ? `實時空位 ${cp.vacancy}`
              : `${cp.vacancy} live spaces`
            : isZh
            ? "空位數未提供"
            : "Vacancy N/A";
        metrics.push(`<span class="plan-metric-chip good">${vacTxt}</span>`);
        metrics.push(`<span class="plan-metric-chip good">${isZh ? "免換位" : "No hops"}</span>`);
      }

      const tlRows = plan.steps
        .slice(0, 6)
        .map((st) => {
          const costTag = st.cost > 0 ? `$${st.cost}` : st.action === "free" ? "$0" : "";
          return (
            `<div class="tl-row">` +
            `<span class="tl-time">${formatHktHHMM(st.atMs)}</span>` +
            `<span class="tl-dot ${escapeHtml(st.action)}"></span>` +
            `<span class="tl-text">${escapeHtml(formatPlanStepLabel(st.action, isZh))}</span>` +
            `<span class="tl-cost">${escapeHtml(costTag)}</span>` +
            `</div>`
          );
        })
        .join("");

      const gmapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${plan.lat},${plan.lng}&travelmode=driving`;
      const actionHtml =
        plan.type === "meter"
          ? `<button type="button" class="btn-primary" data-plan-start="${idx}">${isZh ? "開始此方案" : "Start Plan"}</button>` +
            `<button type="button" class="btn-secondary" data-plan-route="${idx}">${isZh ? "地圖睇路線" : "Map Route"}</button>` +
            `<a class="plan-nav-link" href="${gmapsUrl}" target="_blank" rel="noopener noreferrer">${isZh ? "導航" : "Go"}</a>`
          : `<button type="button" class="btn-primary" data-plan-route="${idx}">${isZh ? "地圖睇路線" : "Map Route"}</button>` +
            `<a class="plan-nav-link" href="${gmapsUrl}" target="_blank" rel="noopener noreferrer">${isZh ? "Google Maps 導航" : "Google Maps"}</a>`;

      return (
        `<article class="plan-card rank-${idx + 1}">` +
        `<div class="plan-card-top">` +
        `<div>` +
        `<div class="plan-badges">` +
        `<span class="plan-rank-pill">${isZh ? `方案 ${rank}` : `Plan ${rank}`}</span>` +
        `<span class="plan-kind-pill ${kindCls}">${kindTxt}</span>` +
        `</div>` +
        `<h3 class="plan-title">${escapeHtml(title)}</h3>` +
        `<div class="plan-sub">${escapeHtml(sub)}</div>` +
        `</div>` +
        `<div class="plan-cost-box">${costHtml}</div>` +
        `</div>` +
        `<div class="plan-metrics">${metrics.join("")}</div>` +
        `<div class="plan-timeline">${tlRows}</div>` +
        `<div class="plan-actions">${actionHtml}</div>` +
        `</article>`
      );
    })
    .join("");
}

function openBayHopModal(nowMs = Date.now()) {
  if (!bayHopModal) return;
  const isZh = state.lang === "zh";
  const t = state.meterTimer;

  // Determine search origin: timer bay coords -> bay in index -> GPS -> map center
  let originLat = t.bayLat;
  let originLng = t.bayLng;
  if (!Number.isFinite(originLat) || !Number.isFinite(originLng)) {
    const b = t.bayId ? state.index.byId.get(t.bayId) : null;
    if (b) {
      originLat = b.lat;
      originLng = b.lng;
    } else if (userGpsMarker) {
      const ll = userGpsMarker.getLatLng();
      originLat = ll.lat;
      originLng = ll.lng;
    } else {
      const c = map.getCenter();
      originLat = c.lat;
      originLng = c.lng;
    }
  }

  const res = findBayHopCandidates(originLat, originLng, t.bayId || null, nowMs, {
    index: state.index,
    carparks: state.carparks,
    bayStats: state.bayStats,
    vehicleType: state.vehicleType,
    waitWindow: state.waitWindow,
    topupGrace: state.topupGrace,
    maxBayDist: 200,
    maxCarparkDist: 450,
    lang: state.lang,
  });

  const bayListEl = document.getElementById("bayHopBayList");
  if (bayListEl) {
    if (res.bays.length === 0) {
      bayListEl.innerHTML = `<div class="shortcut-empty">${
        isZh
          ? "200 米內暫無確認空位或快到期咪錶，可參考下方附近停車場或返回地圖搜尋。"
          : "No confirmed free / due-soon meters within 200m. Check fallback car parks below."
      }</div>`;
    } else {
      bayListEl.innerHTML = res.bays
        .map((alt) => {
          const isFree = alt.cls.tier === "free";
          const badgeCls = isFree ? "free" : "prime";
          const badgeTxt = isFree ? (isZh ? "空位" : "FREE") : isZh ? "快到期" : "DUE";
          const stName = isZh
            ? alt.bay.streetTc || formatTitleCase(alt.bay.street)
            : formatTitleCase(alt.bay.street);
          const gUrl = `https://www.google.com/maps/dir/?api=1&destination=${alt.bay.lat},${alt.bay.lng}&travelmode=driving`;
          return (
            `<div class="bayhop-item">` +
            `<div class="bayhop-info">` +
            `<div class="bayhop-top">` +
            `<span class="redirect-badge ${badgeCls}">${badgeTxt}</span>` +
            `<span>${escapeHtml(stName)} · ${escapeHtml(alt.bay.id)}</span>` +
            `</div>` +
            `<div class="bayhop-meta">${alt.distMeters}m · ${isZh ? `步行約 ${alt.walkMins} 分鐘` : `~${alt.walkMins}m walk`} · ${formatTimerMinsLabel(alt.bay.lpp, state.lang)}</div>` +
            `</div>` +
            `<div class="bayhop-btns">` +
            `<button type="button" class="redirect-btn" data-hop-bay="${escapeHtml(alt.bay.id)}">${isZh ? "換此位" : "Use"}</button>` +
            `<a class="redirect-go" href="${gUrl}" target="_blank" rel="noopener noreferrer">${isZh ? "導航" : "Go"}</a>` +
            `</div>` +
            `</div>`
          );
        })
        .join("");
    }
  }

  const cpWrap = document.getElementById("bayHopCarparkWrap");
  const cpList = document.getElementById("bayHopCarparkList");
  if (cpWrap && cpList) {
    if (res.carparks.length === 0) {
      cpWrap.hidden = true;
      cpList.innerHTML = "";
    } else {
      cpWrap.hidden = false;
      cpList.innerHTML = res.carparks
        .map((item) => {
          const cp = item.carpark;
          const name = isZh ? cp.nameTc || cp.nameEn : cp.nameEn || cp.nameTc;
          const priceTxt = item.hasPrice
            ? `$${cp.hourlyRate}/${isZh ? "小時" : "hr"}`
            : isZh
            ? "價錢未提供（見現場）"
            : "Rate N/A (see on-site)";
          const vacTxt =
            cp.vacancy > 0
              ? isZh
                ? `空位 ${cp.vacancy}`
                : `${cp.vacancy} free`
              : isZh
              ? "空位未提供"
              : "Vacancy N/A";
          const gUrl = `https://www.google.com/maps/dir/?api=1&destination=${cp.lat},${cp.lng}&travelmode=driving`;
          return (
            `<div class="bayhop-item">` +
            `<div class="bayhop-info">` +
            `<div class="bayhop-top"><span>${escapeHtml(name)}</span></div>` +
            `<div class="bayhop-meta">${item.distMeters}m · ${vacTxt} · ${priceTxt}</div>` +
            `</div>` +
            `<div class="bayhop-btns">` +
            `<a class="redirect-go" href="${gUrl}" target="_blank" rel="noopener noreferrer">${isZh ? "導航" : "Go"}</a>` +
            `</div>` +
            `</div>`
          );
        })
        .join("");
    }
  }

  if (settingsModal) settingsModal.classList.remove("open");
  if (shortcutModal) shortcutModal.classList.remove("open");
  detailSheet.classList.remove("open");
  backdrop.classList.add("open");
  bayHopModal.classList.add("open");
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

const geocodeMemCache = new Map();

async function fetchGeocodeCloud(query) {
  const q = String(query || "").trim();
  if (q.length < 2) return [];
  const canCallCloud =
    window.location.protocol === "https:" &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1";
  if (!canCallCloud) return [];

  const key = q.toLowerCase();
  if (geocodeMemCache.has(key)) return geocodeMemCache.get(key);

  try {
    const [baysRes, geoRes] = await Promise.all([
      fetchWithTimeout(`/api/bays?q=${encodeURIComponent(q)}`, {}, 3500)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetchWithTimeout(`/api/geocode?q=${encodeURIComponent(q)}`, {}, 4500)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const fromBays = baysRes && baysRes.ok && Array.isArray(baysRes.results) ? baysRes.results : [];
    const fromGeo = geoRes && geoRes.ok && Array.isArray(geoRes.results) ? geoRes.results : [];
    const list = fromBays.concat(fromGeo).slice(0, 6);
    geocodeMemCache.set(key, list);
    return list;
  } catch {
    return [];
  }
}

function getSearchTypeLabel(type, isZh) {
  if (type === "landmark") return isZh ? "地標" : "Place";
  if (type === "carpark") return isZh ? "停車場" : "Car Park";
  if (type === "bay") return isZh ? "錶位" : "Bay";
  if (type === "pole") return isZh ? "燈柱" : "Pole";
  if (type === "street") return isZh ? "街道" : "Street";
  if (type === "area") return isZh ? "地區" : "Area";
  return isZh ? "地址" : "Address";
}

function hideAllSearchSuggests() {
  const m = document.getElementById("mapSearchSuggest");
  const p = document.getElementById("plannerDestSuggest");
  if (m) m.hidden = true;
  if (p) p.hidden = true;
}

function selectMapSearchItem(item) {
  if (!item) return;
  hideAllSearchSuggests();
  const isZh = state.lang === "zh";
  const inp = document.getElementById("baySearchInput");
  const title = isZh ? item.titleTc || item.titleEn : item.titleEn || item.titleTc;
  if (inp) inp.value = title;

  if (item.bay) {
    ensureBayVisibleInFilters(item.bay);
    map.setView([item.bay.lat, item.bay.lng], item.type === "bay" || item.type === "pole" ? 19 : 18, { animate: true });
    const nowMs = Date.now();
    openDetailSheet(item.bay, classifyBay(item.bay, nowMs, getClassifyOpts(nowMs)));
    return;
  }

  map.setView([item.lat, item.lng], item.type === "carpark" || item.type === "address" ? 18 : 17, { animate: true });
  showToast(isZh ? `已移至：${title}` : `Centered on ${title}`);
}

function selectPlannerSearchItem(item) {
  if (!item) return;
  hideAllSearchSuggests();
  const isZh = state.lang === "zh";
  const title = isZh ? item.titleTc || item.titleEn : item.titleEn || item.titleTc;
  state.planner.destLat = item.lat;
  state.planner.destLng = item.lng;
  state.planner.destLabel = title;
  const inp = document.getElementById("plannerDestInput");
  if (inp) inp.value = title;
  renderSmartStayPlanner();
  showToast(isZh ? `目的地已設為：${title}` : `Destination set: ${title}`);
}

async function loadHkStreets() {
  if (state.hkStreets.length > 0) return;
  const isHttp = window.location.protocol === "http:" || window.location.protocol === "https:";
  if (!isHttp) return;
  try {
    const r = await fetchWithTimeout(HK_STREETS_URL, {}, 6000);
    if (!r.ok) return;
    const arr = await r.json();
    if (Array.isArray(arr) && arr.length > 0) {
      state.hkStreets = arr;
    }
  } catch {
    /* ignore offline */
  }
}

let searchMiniMap = null;
let searchMiniLayer = null;
let searchConfirmState = { items: [], selectedIdx: 0, onConfirm: null };

function formatSearchDistLabel(distMeters, isZh) {
  if (!Number.isFinite(distMeters)) return "";
  if (distMeters >= 1000) {
    return `${(distMeters / 1000).toFixed(1)} ${isZh ? "公里" : "km"}`;
  }
  return `${distMeters} ${isZh ? "米" : "m"}`;
}

function getSearchRefOrigin() {
  if (userGpsMarker) {
    const ll = userGpsMarker.getLatLng();
    return { lat: ll.lat, lng: ll.lng, isGps: true };
  }
  const c = map.getCenter();
  return { lat: c.lat, lng: c.lng, isGps: false };
}

function ensureSearchMiniMap() {
  if (searchMiniMap) return searchMiniMap;
  const el = document.getElementById("searchMiniMap");
  if (!el || typeof L === "undefined") return null;
  searchMiniMap = L.map(el, {
    center: [22.278, 114.182],
    zoom: 14,
    zoomControl: false,
    attributionControl: false,
  });
  L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
    { maxNativeZoom: 19, maxZoom: 19, className: "positron-styled-tiles" }
  ).addTo(searchMiniMap);
  searchMiniLayer = L.layerGroup().addTo(searchMiniMap);
  return searchMiniMap;
}

function renderSearchMiniMapSelection() {
  const mini = ensureSearchMiniMap();
  if (!mini || !searchMiniLayer) return;
  searchMiniLayer.clearLayers();

  const items = searchConfirmState.items;
  const sel = items[searchConfirmState.selectedIdx];
  const origin = getSearchRefOrigin();
  const boundsPts = [];

  if (Number.isFinite(origin.lat) && Number.isFinite(origin.lng)) {
    boundsPts.push([origin.lat, origin.lng]);
    L.circleMarker([origin.lat, origin.lng], {
      radius: 6,
      color: "#FFFFFF",
      weight: 2,
      fillColor: "#9E4756",
      fillOpacity: 1,
    }).addTo(searchMiniLayer);
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!Number.isFinite(it.lat) || !Number.isFinite(it.lng)) continue;
    const isSel = i === searchConfirmState.selectedIdx;
    if (isSel) boundsPts.push([it.lat, it.lng]);
    L.circleMarker([it.lat, it.lng], {
      radius: isSel ? 8 : 5,
      color: "#FFFFFF",
      weight: 2,
      fillColor: isSel ? "#2563EB" : "#64748B",
      fillOpacity: isSel ? 1 : 0.72,
    })
      .on("click", () => selectSearchConfirmIndex(i))
      .addTo(searchMiniLayer);
  }

  if (sel && Number.isFinite(origin.lat) && Number.isFinite(origin.lng)) {
    L.polyline(
      [
        [origin.lat, origin.lng],
        [sel.lat, sel.lng],
      ],
      { color: "#2563EB", weight: 2.5, opacity: 0.75, dashArray: "5 5" }
    ).addTo(searchMiniLayer);
  }

  if (boundsPts.length >= 2) {
    mini.fitBounds(L.latLngBounds(boundsPts).pad(0.32), { maxZoom: 16, animate: false });
  } else if (sel) {
    mini.setView([sel.lat, sel.lng], 16, { animate: false });
  }
}

function selectSearchConfirmIndex(idx) {
  if (idx < 0 || idx >= searchConfirmState.items.length) return;
  searchConfirmState.selectedIdx = idx;
  const listEl = document.getElementById("searchConfirmList");
  if (listEl) {
    listEl.querySelectorAll(".confirm-item").forEach((btn, i) => {
      btn.classList.toggle("active", i === idx);
    });
  }
  renderSearchMiniMapSelection();
}

function openSearchConfirmModal(rawQuery, disambig, mode, onConfirm) {
  if (!searchConfirmModal) {
    if (disambig.candidates[0]) onConfirm(disambig.candidates[0]);
    return;
  }
  hideAllSearchSuggests();
  const isZh = state.lang === "zh";
  searchConfirmState = {
    items: disambig.candidates,
    selectedIdx: 0,
    onConfirm,
  };

  const headingEl = document.getElementById("searchConfirmHeading");
  const subEl = document.getElementById("searchConfirmSub");
  const goBtn = document.getElementById("searchConfirmGoBtn");
  const listEl = document.getElementById("searchConfirmList");

  if (headingEl) {
    headingEl.textContent =
      disambig.isExact && disambig.hasNearbyOption
        ? isZh ? `要去「${rawQuery}」定附近停車場？` : `Go to "${rawQuery}" or nearby?`
        : isZh ? `你係咪想搵「${rawQuery}」？` : `Did you mean "${rawQuery}"?`;
  }
  if (subEl) {
    const origin = getSearchRefOrigin();
    const refTxt = origin.isGps
      ? isZh ? "你目前 GPS 位置" : "your GPS location"
      : isZh ? "目前地圖中心" : "map center";
    subEl.textContent =
      disambig.isExact && disambig.hasNearbyOption
        ? isZh
          ? `已搵到目標位置，同時列出附近停車場／咪錶街（距離由${refTxt}起計）：`
          : `Found your target plus nearby car parks / meter streets (from ${refTxt}):`
        : disambig.isExact
        ? isZh
          ? `有多個相近選擇（距離由${refTxt}起計），請先揀選：`
          : `Multiple close matches (distance from ${refTxt}). Pick one:`
        : isZh
        ? `搵唔到完全相符名稱（距離由${refTxt}起計），請揀選最啱嘅地點：`
        : `No exact match (distance from ${refTxt}). Pick the best match:`;
  }
  if (goBtn) {
    goBtn.textContent =
      mode === "planner"
        ? isZh ? "設為目的地" : "Set Destination"
        : isZh ? "跳轉到此處" : "Go Here";
  }

  if (listEl) {
    listEl.innerHTML = disambig.candidates
      .map((item, idx) => {
        const title = isZh ? item.titleTc || item.titleEn : item.titleEn || item.titleTc;
        const badge = getSearchTypeLabel(item.type, isZh);
        const reasonTxt =
          item.matchReason === "exact"
            ? isZh ? "完全相符" : "Exact"
            : item.matchReason === "nearby_carpark"
            ? isZh ? "附近停車場" : "Nearby car park"
            : item.matchReason === "nearby_meter"
            ? isZh ? "附近咪錶街" : "Nearby meter"
            : isZh ? "相近字詞" : "Close match";
        const distVal = formatSearchDistLabel(item.distMeters, isZh);
        const distSub =
          item.distMeters !== null
            ? item.distMeters <= 1200
              ? isZh ? `步行 ~${item.walkMins}分` : `~${item.walkMins}m walk`
              : isZh ? `車程 ~${item.driveMins}分` : `~${item.driveMins}m drive`
            : "";
        return (
          `<button type="button" class="confirm-item${idx === 0 ? " active" : ""}" data-cf-idx="${idx}">` +
          `<div class="confirm-item-main">` +
          `<div class="confirm-item-top">` +
          `<span class="suggest-badge ${escapeHtml(item.type || "address")}">${escapeHtml(badge)}</span>` +
          `<span class="confirm-reason-pill ${escapeHtml(item.matchReason || "fuzzy")}">${escapeHtml(reasonTxt)}</span>` +
          `</div>` +
          `<div class="confirm-item-title">${escapeHtml(title)}</div>` +
          (item.subTc || item.subEn ? `<div class="confirm-item-sub">${escapeHtml(isZh ? item.subTc || item.subEn : item.subEn || item.subTc)}</div>` : "") +
          `</div>` +
          (distVal
            ? `<div class="confirm-item-dist"><div class="confirm-dist-val">${escapeHtml(distVal)}</div><div class="confirm-dist-sub">${escapeHtml(distSub)}</div></div>`
            : "") +
          `</button>`
        );
      })
      .join("");
  }

  if (settingsModal) settingsModal.classList.remove("open");
  if (shortcutModal) shortcutModal.classList.remove("open");
  if (bayHopModal) bayHopModal.classList.remove("open");
  detailSheet.classList.remove("open");
  backdrop.classList.add("open");
  searchConfirmModal.classList.add("open");

  requestAnimationFrame(() => {
    const mini = ensureSearchMiniMap();
    if (mini) {
      mini.invalidateSize(false);
      renderSearchMiniMapSelection();
    }
  });
}

function bindSmartAutocomplete(inputId, suggestId, onSelect, mode = "map") {
  const inp = document.getElementById(inputId);
  const box = document.getElementById(suggestId);
  if (!inp || !box) return { submitQuery: async () => {} };

  let currentItems = [];
  let debounceId = null;
  let reqSeq = 0;

  function renderList(items) {
    currentItems = items;
    if (!items || items.length === 0) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    const isZh = state.lang === "zh";
    box.innerHTML = items
      .map((item, idx) => {
        const title = isZh ? item.titleTc || item.titleEn : item.titleEn || item.titleTc;
        const altTitle = isZh ? item.titleEn : item.titleTc;
        const subPart = isZh ? item.subTc || item.subEn : item.subEn || item.subTc;
        const sub = [altTitle && altTitle !== title ? altTitle : "", subPart].filter(Boolean).join(" · ");
        const badge = getSearchTypeLabel(item.type, isZh);
        return (
          `<button type="button" class="suggest-item" role="option" data-sg-idx="${idx}">` +
          `<div class="suggest-main">` +
          `<div class="suggest-title">${escapeHtml(title)}</div>` +
          (sub ? `<div class="suggest-sub">${escapeHtml(sub)}</div>` : "") +
          `</div>` +
          `<span class="suggest-badge ${escapeHtml(item.type || "address")}">${escapeHtml(badge)}</span>` +
          `</button>`
        );
      })
      .join("");
    box.hidden = false;
  }

  function runLocalAndMaybeCloud(raw) {
    const q = String(raw || "").trim();
    if (!q) {
      renderList([]);
      return;
    }
    const local = searchPlacesFuzzy(q, {
      index: state.index,
      carparks: state.carparks,
      hkStreets: state.hkStreets,
      limit: 6,
    });
    renderList(local);

    clearTimeout(debounceId);
    const needsCloud = local.length < 3 || (local[0] && local[0].score < 85);
    if (needsCloud && q.length >= 2) {
      const seq = ++reqSeq;
      debounceId = setTimeout(async () => {
        const cloud = await fetchGeocodeCloud(q);
        if (seq !== reqSeq || cloud.length === 0) return;
        const merged = local.concat(cloud).slice(0, 6);
        renderList(merged);
      }, 250);
    }
  }

  inp.addEventListener("input", () => runLocalAndMaybeCloud(inp.value));
  inp.addEventListener("focus", () => {
    if (inp.value.trim()) runLocalAndMaybeCloud(inp.value);
  });

  box.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sg-idx]");
    if (!btn) return;
    const item = currentItems[Number(btn.dataset.sgIdx)];
    if (item) onSelect(item);
  });

  return {
    submitQuery: async (rawQuery) => {
      const q = String(rawQuery || "").trim();
      if (!q) return false;
      const local = searchPlacesFuzzy(q, {
        index: state.index,
        carparks: state.carparks,
        hkStreets: state.hkStreets,
        limit: 6,
      });
      let candidates = local;
      if (candidates.length === 0 || candidates[0].score < 85) {
        const cloud = await fetchGeocodeCloud(q);
        if (cloud.length > 0) candidates = local.concat(cloud).slice(0, 6);
      }
      if (candidates.length === 0) {
        showToast(
          state.lang === "zh"
            ? `找不到「${q}」— 試試輸入地標、商場、街道或縮寫（如 CWB / 教育路 / 時代廣場）`
            : `"${q}" not found — try a landmark, mall, street, or CWB/TST/MK`
        );
        return false;
      }
      const origin = getSearchRefOrigin();
      const disambig = buildSearchDisambiguation(q, candidates, {
        originLat: origin.lat,
        originLng: origin.lng,
        hkStreets: state.hkStreets,
        carparks: state.carparks,
        limit: 6,
      });
      if (disambig.needsModal) {
        openSearchConfirmModal(q, disambig, mode, onSelect);
        return true;
      }
      onSelect(disambig.candidates[0]);
      return true;
    },
  };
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

const mapSearchCtrl = bindSmartAutocomplete("baySearchInput", "mapSearchSuggest", selectMapSearchItem, "map");
const plannerSearchCtrl = bindSmartAutocomplete("plannerDestInput", "plannerDestSuggest", selectPlannerSearchItem, "planner");

onId("closeSearchConfirmBtn", "click", closeOverlays);
onId("searchConfirmCancelBtn", "click", closeOverlays);
onId("searchConfirmList", "click", (e) => {
  const btn = e.target.closest("[data-cf-idx]");
  if (!btn) return;
  selectSearchConfirmIndex(Number(btn.dataset.cfIdx));
});
onId("searchConfirmGoBtn", "click", () => {
  const picked = searchConfirmState.items[searchConfirmState.selectedIdx];
  const cb = searchConfirmState.onConfirm;
  closeOverlays();
  if (picked && typeof cb === "function") cb(picked);
});

onId("baySearchForm", "submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("baySearchInput");
  if (inp) mapSearchCtrl.submitQuery(inp.value);
});

// 3-Tab Switcher (Map / Smart Stay Planner / Simple Parking Meter Timer)
onId("tabMapBtn", "click", () => {
  hideAllSearchSuggests();
  setActiveTab("map");
});
onId("tabPlannerBtn", "click", () => {
  hideAllSearchSuggests();
  setActiveTab("planner");
});
onId("tabTimerBtn", "click", () => {
  hideAllSearchSuggests();
  setActiveTab("timer");
});

document.addEventListener("click", (e) => {
  if (!e.target.closest("#baySearchForm") && !e.target.closest("#mapSearchSuggest")) {
    const m = document.getElementById("mapSearchSuggest");
    if (m) m.hidden = true;
  }
  if (!e.target.closest("#plannerDestForm") && !e.target.closest("#plannerDestSuggest")) {
    const p = document.getElementById("plannerDestSuggest");
    if (p) p.hidden = true;
  }
});

// Smart Stay Planner Controls
onId("plannerDestForm", "submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("plannerDestInput");
  const q = inp ? inp.value.trim() : "";
  if (!q) {
    hideAllSearchSuggests();
    state.planner.destLat = null;
    state.planner.destLng = null;
    state.planner.destLabel = "";
    renderSmartStayPlanner();
    return;
  }
  plannerSearchCtrl.submitQuery(q);
});

onId("plannerUseCenterBtn", "click", () => {
  hideAllSearchSuggests();
  state.planner.destLat = null;
  state.planner.destLng = null;
  state.planner.destLabel = "";
  const inp = document.getElementById("plannerDestInput");
  if (inp) inp.value = "";
  renderSmartStayPlanner();
});

onId("plannerUseGpsBtn", "click", () => {
  const isZh = state.lang === "zh";
  if (userGpsMarker) {
    const ll = userGpsMarker.getLatLng();
    state.planner.destLat = ll.lat;
    state.planner.destLng = ll.lng;
    state.planner.destLabel = isZh ? "我的 GPS 位置" : "My GPS Location";
    renderSmartStayPlanner();
    return;
  }
  if (!navigator.geolocation) {
    showToast(isZh ? "此瀏覽器不支援 GPS 定位" : "GPS not supported");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.planner.destLat = pos.coords.latitude;
      state.planner.destLng = pos.coords.longitude;
      state.planner.destLabel = isZh ? "我的 GPS 位置" : "My GPS Location";
      renderSmartStayPlanner();
      showToast(isZh ? "已使用 GPS 作為目的地" : "Using GPS as destination");
    },
    () => {
      showToast(isZh ? "未能取得 GPS，將使用目前地圖中心" : "GPS unavailable — using map center");
    },
    { enableHighAccuracy: true, timeout: 7000 }
  );
});

onId("plannerStayRow", "click", (e) => {
  const btn = e.target.closest(".planner-seg-btn");
  if (!btn) return;
  const mode = btn.dataset.stayMode;
  if (mode === "overnight") {
    state.planner.stayMode = "overnight";
  } else {
    state.planner.stayMode = "hours";
    const h = Number(btn.dataset.stayHrs);
    if (h >= 1 && h <= 12) state.planner.durationHours = h;
  }
  renderSmartStayPlanner();
});

onId("plannerHoursSelect", "change", (e) => {
  const h = Number(e.target.value);
  if (h >= 1 && h <= 12) {
    state.planner.stayMode = "hours";
    state.planner.durationHours = h;
    renderSmartStayPlanner();
  }
});

onId("plannerOvernightTime", "change", (e) => {
  if (e.target.value) {
    state.planner.stayMode = "overnight";
    state.planner.overnightTime = e.target.value;
    renderSmartStayPlanner();
  }
});

onId("plannerWalkRow", "click", (e) => {
  const btn = e.target.closest("[data-walk-m]");
  if (!btn) return;
  const m = Number(btn.dataset.walkM);
  if ([200, 400, 800].includes(m)) {
    state.planner.maxWalkMeters = m;
    renderSmartStayPlanner();
  }
});

onId("plannerCardsList", "click", (e) => {
  const startBtn = e.target.closest("[data-plan-start]");
  if (startBtn) {
    const idx = Number(startBtn.dataset.planStart);
    const plan = state.planner.lastPlans[idx];
    if (plan) applySmartStayPlan(plan);
    return;
  }
  const routeBtn = e.target.closest("[data-plan-route]");
  if (routeBtn) {
    const idx = Number(routeBtn.dataset.planRoute);
    const plan = state.planner.lastPlans[idx];
    if (plan) showWalkingRouteOnMap(plan);
  }
});

onId("routeBannerCloseBtn", "click", clearWalkingRouteOnMap);

onId("timerPlanMapBtn", "click", () => {
  const t = state.meterTimer;
  if (t.bayId) {
    jumpToShortcutBay(t.bayId);
  } else {
    setActiveTab("map");
  }
});

onId("timerBayHopNowBtn", "click", () => openBayHopModal(Date.now()));
onId("closeBayHopModalBtn", "click", closeOverlays);

onId("bayHopBayList", "click", (e) => {
  const btn = e.target.closest("[data-hop-bay]");
  if (!btn || !btn.dataset.hopBay) return;
  const target = state.index.byId.get(btn.dataset.hopBay.toUpperCase());
  closeOverlays();
  if (target) {
    const lpp = [30, 60, 120].includes(Number(target.lpp)) ? Number(target.lpp) : 120;
    const label = state.lang === "zh" ? target.streetTc || formatTitleCase(target.street) : formatTitleCase(target.street);
    state.meterTimer = sanitizeMeterTimer({
      active: false,
      bayId: target.id,
      bayLabel: label,
      bayLat: target.lat,
      bayLng: target.lng,
      lpp,
      maxTopups: 1,
      planSteps: state.meterTimer.planSteps,
      planEndMs: state.meterTimer.planEndMs,
    });
    state.timerWarned10 = false;
    state.timerWarned0 = false;
    state.timerBayHopAlerted = false;
    savePrefs();
    syncTimerInterval();
    setActiveTab("timer");
    renderMeterTimer();
    showToast(
      state.lang === "zh"
        ? `已切換至新錶位 ${target.id}，泊好車後按「開始入錶」`
        : `Switched timer to Bay ${target.id} — tap Start Meter once parked`
    );
  }
});

// Monitored Meter Shortcuts (Add, Jump, Remove, Detail Sheet Pin & Quick Timer)
onId("addShortcutBtn", "click", openShortcutModal);
onId("closeShortcutModalBtn", "click", closeOverlays);

onId("shortcutAddForm", "submit", (e) => {
  e.preventDefault();
  const bayInp = document.getElementById("shortcutBayInput");
  const lblInp = document.getElementById("shortcutLabelInput");
  if (!bayInp) return;
  if (addShortcutByQuery(bayInp.value, lblInp ? lblInp.value : "")) {
    bayInp.value = "";
    if (lblInp) lblInp.value = "";
  }
});

onId("shortcutChips", "click", (e) => {
  const btn = e.target.closest(".shortcut-chip");
  if (btn && btn.dataset.scId) {
    jumpToShortcutBay(btn.dataset.scId);
  }
});

onId("shortcutModalList", "click", (e) => {
  const showBtn = e.target.closest("[data-sc-show]");
  if (showBtn && showBtn.dataset.scShow) {
    jumpToShortcutBay(showBtn.dataset.scShow);
    return;
  }
  const delBtn = e.target.closest("[data-sc-del]");
  if (delBtn && delBtn.dataset.scDel) {
    removeShortcut(delBtn.dataset.scDel);
  }
});

onId("sheetPinBtn", "click", () => {
  if (!state.selectedBayId) return;
  const bay = state.index.byId.get(state.selectedBayId.toUpperCase());
  if (bay) togglePinBay(bay);
});

onId("sheetTimerBtn", "click", () => {
  if (!state.selectedBayId) return;
  const bay = state.index.byId.get(state.selectedBayId.toUpperCase());
  if (bay) startTimerForBay(bay);
});

// Simple Parking Meter Timer Tab Controls
onId("timerLppRow", "click", (e) => {
  const btn = e.target.closest("[data-timer-lpp]");
  if (!btn) return;
  const nextLpp = Number(btn.dataset.timerLpp);
  if (![30, 60, 120].includes(nextLpp)) return;
  state.meterTimer = sanitizeMeterTimer({ ...state.meterTimer, lpp: nextLpp });
  savePrefs();
  renderMeterTimer();
});

onId("timerPrimaryPayBtn", "click", () => {
  recordMeterPay(state.meterTimer.lpp || 120);
});

document.querySelectorAll(".timer-quick-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const addMins = Number(btn.dataset.addMins);
    if (addMins > 0) recordMeterPay(addMins);
  });
});

onId("timerResetBtn", "click", resetMeterTimer);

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
  } else if (e.key === "/" && state.activeTab === "map" && document.activeElement?.tagName !== "INPUT") {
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
  if (!document.hidden) {
    if (state.meterTimer.active) renderMeterTimer(Date.now());
    if (state.demoMode || (state.refreshSec > 0 && Date.now() - state.lastUpdatedMs >= Math.max(30000, (state.refreshSec - 5) * 1000))) {
      loadData(true);
    }
  }
});

applyLanguage(state.lang);
updateClock();
setInterval(updateClock, 30000);
restartAutoRefreshTimer();
syncTimerInterval();

// Expose read-only diagnostic hook for automated testing
window.__PARKING_EASY_DEBUG__ = () => {
  const snap = getMeterTimerSnapshot(state.meterTimer, Date.now());
  return {
    lang: state.lang,
    activeTab: state.activeTab,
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
    shortcutsCount: state.shortcuts.length,
    meterTimerActive: state.meterTimer.active,
    meterTimerPaidCount: snap.paidCount,
    meterTimerTopupsLeft: snap.topupsLeft,
    carparksCount: state.carparks.length,
    plannerPlansCount: state.planner.lastPlans.length,
    routeActive: Boolean(state.activeRoute),
  };
};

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

// Initial load (stats, carparks & full-HK street directory load non-blocking in parallel)
loadData(false);
loadBayStats(false);
loadCarparks(false);
loadHkStreets();
