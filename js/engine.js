/**
 * Parking Easy — Core Spatial, Scheduling & Classification Engine
 * Pure ES Module (zero DOM/Leaflet dependencies) shared by browser app,
 * Netlify serverless function, and Node.js automated test suite.
 */

/* ============================================================================
   1. GAZETTED HONG KONG GENERAL HOLIDAYS (2026–2027, GovHK)
   Used for official Transport Department operating period rules.
   Keys are HKT integer YYYYMMDD for O(1) lookup.
   ============================================================================ */
export const HK_PUBLIC_HOLIDAYS = new Set([
  // 2026 Gazetted General Holidays (excluding Sundays, handled via dow === 0)
  20260101, // The first day of January
  20260217, // Lunar New Year's Day
  20260218, // Second day of Lunar New Year
  20260219, // Third day of Lunar New Year
  20260403, // Good Friday
  20260404, // Day following Good Friday
  20260406, // Day following Ching Ming Festival (substitution)
  20260407, // Day following Easter Monday (additional substitution)
  20260501, // Labour Day
  20260525, // Day following Birthday of the Buddha (substitution)
  20260619, // Tuen Ng Festival
  20260701, // HKSAR Establishment Day
  20260926, // Day following Chinese Mid-Autumn Festival
  20261001, // National Day
  20261019, // Day following Chung Yeung Festival (substitution)
  20261225, // Christmas Day
  20261226, // First weekday after Christmas Day

  // 2027 Gazetted General Holidays (excluding Sundays)
  20270101, // The first day of January
  20270206, // Lunar New Year's Day
  20270208, // Third day of Lunar New Year
  20270209, // Fourth day of Lunar New Year (substitution)
  20270326, // Good Friday
  20270327, // Day following Good Friday
  20270329, // Easter Monday
  20270405, // Ching Ming Festival
  20270501, // Labour Day
  20270513, // Birthday of the Buddha
  20270609, // Tuen Ng Festival
  20270701, // HKSAR Establishment Day
  20270916, // Day following Chinese Mid-Autumn Festival
  20271001, // National Day
  20271008, // Chung Yeung Festival
  20271225, // Christmas Day
  20271227, // First weekday after Christmas Day
]);

const _hktDate = new Date(0);

export function getHktParts(epochMs) {
  _hktDate.setTime(epochMs + 28800000); // UTC+8 exact (HK has no DST), zero Date allocation
  const year = _hktDate.getUTCFullYear();
  const month = _hktDate.getUTCMonth() + 1;
  const day = _hktDate.getUTCDate();
  const dow = _hktDate.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = _hktDate.getUTCHours();
  const minute = _hktDate.getUTCMinutes();
  const dayKey = year * 10000 + month * 100 + day;
  const isHoliday = HK_PUBLIC_HOLIDAYS.has(dayKey);
  return {
    year,
    month,
    day,
    dow,
    hour,
    minute,
    dayKey,
    minsOfDay: hour * 60 + minute,
    isSunOrPh: dow === 0 || isHoliday,
    isHoliday,
  };
}

/* ============================================================================
   2. OFFICIAL TRANSPORT DEPARTMENT OPERATING PERIOD RULES (DATA SPEC)
   Returns one of: "metered" | "free_offhours" | "no_parking"
   ============================================================================ */
function makeSchedule(label, labelZh, evalFn) {
  return { label, labelZh, eval: evalFn };
}

const SCHED_A = makeSchedule(
  "Mon–Sat 08:00–00:00 (Free Sun & PH)",
  "星期一至六 08:00–00:00（日及公眾假期免費）",
  (h) => (!h.isSunOrPh && h.minsOfDay >= 480 ? "metered" : "free_offhours")
);
const SCHED_B = makeSchedule(
  "Mon–Sat 08:00–20:00 (Free Sun & PH)",
  "星期一至六 08:00–20:00（日及公眾假期免費）",
  (h) => (!h.isSunOrPh && h.minsOfDay >= 480 && h.minsOfDay < 1200 ? "metered" : "free_offhours")
);
const SCHED_D = makeSchedule(
  "Mon–Sat 08:00–00:00 · Sun & PH 10:00–22:00",
  "一至六 08:00–00:00 · 日及假期 10:00–22:00",
  (h) =>
    h.isSunOrPh
      ? h.minsOfDay >= 600 && h.minsOfDay < 1320
        ? "metered"
        : "free_offhours"
      : h.minsOfDay >= 480
      ? "metered"
      : "free_offhours"
);
const SCHED_E = makeSchedule(
  "Daily 07:00–20:00",
  "每日 07:00–20:00",
  (h) => (h.minsOfDay >= 420 && h.minsOfDay < 1200 ? "metered" : "free_offhours")
);
const SCHED_F = makeSchedule(
  "Daily 08:00–21:00",
  "每日 08:00–21:00",
  (h) => (h.minsOfDay >= 480 && h.minsOfDay < 1260 ? "metered" : "free_offhours")
);
const SCHED_G = makeSchedule(
  "Daily 07:00–19:00",
  "每日 07:00–19:00",
  (h) => (h.minsOfDay >= 420 && h.minsOfDay < 1140 ? "metered" : "free_offhours")
);
const SCHED_H = makeSchedule(
  "Daily 08:00–20:00",
  "每日 08:00–20:00",
  (h) => (h.minsOfDay >= 480 && h.minsOfDay < 1200 ? "metered" : "free_offhours")
);
const SCHED_J = makeSchedule(
  "Daily 08:00–00:00",
  "每日 08:00–00:00",
  (h) => (h.minsOfDay >= 480 ? "metered" : "free_offhours")
);
const SCHED_N = makeSchedule(
  "Daily 19:00–00:00 (Evening Only)",
  "每日 19:00–00:00（只限晚間）",
  (h) => (h.minsOfDay >= 1140 ? "metered" : "free_offhours")
);
const SCHED_P = makeSchedule(
  "Mon–Sat 08:00–20:00 (No Parking Sun)",
  "星期一至六 08:00–20:00（星期日禁止泊車）",
  (h) => {
    if (h.dow === 0) return "no_parking";
    return h.minsOfDay >= 480 && h.minsOfDay < 1200 ? "metered" : "free_offhours";
  }
);
const SCHED_Q = makeSchedule(
  "Mon–Sat 08:00–20:00 · Sun & PH 10:00–22:00",
  "一至六 08:00–20:00 · 日及假期 10:00–22:00",
  (h) =>
    h.isSunOrPh
      ? h.minsOfDay >= 600 && h.minsOfDay < 1320
        ? "metered"
        : "free_offhours"
      : h.minsOfDay >= 480 && h.minsOfDay < 1200
      ? "metered"
      : "free_offhours"
);
const SCHED_S = makeSchedule(
  "No Park Mon–Fri 08–17 · Mon–Fri 17–00 · Sat 08–00 · Sun/PH 10–22",
  "一至五 08–17 禁泊 · 17–00 / 六 08–00 / 日及假期 10–22",
  (h) => {
    if (h.isSunOrPh) {
      return h.minsOfDay >= 600 && h.minsOfDay < 1320 ? "metered" : "free_offhours";
    }
    if (h.dow === 6) {
      return h.minsOfDay >= 480 ? "metered" : "free_offhours";
    }
    if (h.minsOfDay >= 480 && h.minsOfDay < 1020) return "no_parking";
    return h.minsOfDay >= 1020 ? "metered" : "free_offhours";
  }
);
const SCHED_T = makeSchedule(
  "Mon–Fri 17:30–00:00 · Sat 08:00–00:00 · Sun & PH 10:00–22:00",
  "一至五 17:30–00:00 · 六 08:00–00:00 · 日及假期 10:00–22:00",
  (h) => {
    if (h.isSunOrPh) {
      return h.minsOfDay >= 600 && h.minsOfDay < 1320 ? "metered" : "free_offhours";
    }
    if (h.dow === 6) {
      return h.minsOfDay >= 480 ? "metered" : "free_offhours";
    }
    return h.minsOfDay >= 1050 ? "metered" : "free_offhours";
  }
);

export const OPERATING_SCHEDULES = {
  A: SCHED_A, "3A": SCHED_A,
  B: SCHED_B, "3B": SCHED_B,
  D: SCHED_D, "3D": SCHED_D,
  E: SCHED_E, "3E": SCHED_E,
  F: SCHED_F, "3F": SCHED_F,
  G: SCHED_G, "3G": SCHED_G,
  H: SCHED_H, "3H": SCHED_H,
  J: SCHED_J, "4J": SCHED_J, "7J": SCHED_J,
  N: SCHED_N, "4N": SCHED_N,
  P: SCHED_P, "4P": SCHED_P,
  Q: SCHED_Q, "4Q": SCHED_Q,
  S: SCHED_S, "4S": SCHED_S,
  T: SCHED_T, "5T": SCHED_T,
};

export function evaluateOperatingStatus(opCode, hktOrEpochMs) {
  const hkt = typeof hktOrEpochMs === "number" ? getHktParts(hktOrEpochMs) : hktOrEpochMs;
  const rule = OPERATING_SCHEDULES[opCode] || SCHED_D;
  return rule.eval(hkt);
}

/* ============================================================================
   3. HIGH-SPEED CSV PARSING & TIMESTAMP ENGINE
   ============================================================================ */
export function parseCsvLine(line) {
  // Fast path: 99% of DATA.GOV.HK CSV rows contain no quotes
  if (line.indexOf('"') === -1) {
    return line.split(",");
  }
  const out = [];
  let cur = "";
  let inQuotes = false;
  const len = line.length;
  for (let i = 0; i < len; i++) {
    const ch = line.charCodeAt(i);
    if (inQuotes) {
      if (ch === 34) { // '"'
        if (i + 1 < len && line.charCodeAt(i + 1) === 34) {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += line[i];
      }
    } else if (ch === 34) {
      inQuotes = true;
    } else if (ch === 44) { // ','
      out.push(cur);
      cur = "";
    } else {
      cur += line[i];
    }
  }
  out.push(cur);
  return out;
}

/**
 * Parses HKT timestamps from DATA.GOV.HK occupancy CSV.
 * Supports:
 *  - Official TD format: "MM/DD/YYYY hh:mm:ss AM/PM" (e.g. "01/20/2021 01:00:00 PM")
 *  - 24h slash format:   "MM/DD/YYYY HH:mm:ss"
 *  - ISO-like format:    "YYYY-MM-DD HH:mm:ss" or "YYYY-MM-DDTHH:mm:ss"
 * Returns UTC epoch ms, or null if invalid.
 */
export function parseHktCsvTimestamp(raw) {
  if (!raw) return null;
  const s = raw.trim();
  if (s.length < 16) return null;

  let year, month, day, hour, minute, second;

  // Fast check: ISO-like starts with 4-digit year followed by '-' or '/'
  const c4 = s.charCodeAt(4);
  if (c4 === 45 || c4 === 47) {
    const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    year = +m[1];
    month = +m[2];
    day = +m[3];
    hour = +m[4];
    minute = +m[5];
    second = m[6] ? +m[6] : 0;
  } else {
    // Official TD format: MM/DD/YYYY hh:mm:ss AM/PM (or 24h without AM/PM)
    const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\s+(AM|PM))?$/i);
    if (!m) return null;
    month = +m[1];
    day = +m[2];
    year = +m[3];
    hour = +m[4];
    minute = +m[5];
    second = +m[6];
    const ampm = m[7] ? m[7].toUpperCase() : null;
    if (ampm) {
      if (hour < 1 || hour > 12) return null;
      if (ampm === "PM" && hour < 12) hour += 12;
      else if (ampm === "AM" && hour === 12) hour = 0;
    }
  }

  if (
    year < 2015 || year > 2100 ||
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour < 0 || hour > 23 ||
    minute < 0 || minute > 59 ||
    second < 0 || second > 59
  ) {
    return null;
  }

  // Validate calendar day (reject e.g. Feb 30)
  const utcMs = Date.UTC(year, month - 1, day, hour - 8, minute, second);
  const check = new Date(utcMs + 28800000);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * High-speed parser for DATA.GOV.HK parkingspaces.csv (~18,000 rows).
 * Filters out internal test poles (PoleId > 90000) and invalid coordinates.
 */
export function parseSpacesCsv(text) {
  if (!text) return [];
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);

  let hdrIdx = -1;
  for (let i = 0; i < Math.min(lines.length, 20); i++) {
    if (lines[i].startsWith("PoleId,")) {
      hdrIdx = i;
      break;
    }
  }
  if (hdrIdx === -1) throw new Error("Space CSV header missing");

  const h = parseCsvLine(lines[hdrIdx]).map((x) => x.trim());
  const idx = (k) => h.indexOf(k);
  const iPole = idx("PoleId");
  const iId = idx("ParkingSpaceId");
  const iDist = idx("District");
  const iDistTc = idx("District_tc");
  const iSub = idx("SubDistrict");
  const iSubTc = idx("SubDistrict_tc");
  const iSt = idx("Street");
  const iStTc = idx("Street_tc");
  const iSec = idx("SectionOfStreet");
  const iSecTc = idx("SectionOfStreet_tc");
  const iLat = idx("Latitude");
  const iLng = idx("Longitude");
  const iVt = idx("VehicleType");
  const iLpp = idx("LPP");
  const iOp = idx("OperatingPeriod");
  const iTu = idx("TimeUnit");
  const iPu = idx("PaymentUnit");

  if (iPole === -1 || iId === -1 || iLat === -1 || iLng === -1) {
    throw new Error("Space CSV required columns missing");
  }

  const list = [];
  const seenIds = new Set();

  for (let i = hdrIdx + 1, len = lines.length; i < len; i++) {
    const line = lines[i];
    if (!line || line.length < 10) continue;
    const c = parseCsvLine(line);
    const poleNum = parseInt(c[iPole], 10);
    if (!Number.isFinite(poleNum) || poleNum <= 0 || poleNum > 90000) continue;

    const id = (c[iId] || "").trim();
    if (!id || seenIds.has(id)) continue;

    const lat = parseFloat(c[iLat]);
    const lng = parseFloat(c[iLng]);
    // Hong Kong bounding box sanity check (lat 22.12..22.60, lng 113.80..114.48)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < 22.1 || lat > 22.62 || lng < 113.78 || lng > 114.5) continue;

    seenIds.add(id);
    const vtRaw = iVt >= 0 ? (c[iVt] || "A").trim().toUpperCase() : "A";
    const lppRaw = iLpp >= 0 ? parseInt(c[iLpp], 10) : 120;
    const opRaw = iOp >= 0 ? (c[iOp] || "D").trim().toUpperCase() : "D";
    const tuRaw = iTu >= 0 ? parseInt(c[iTu], 10) : 15;
    const puRaw = iPu >= 0 ? parseFloat(c[iPu]) : 4.0;

    list.push({
      id,
      pole: String(poleNum),
      district: iDist >= 0 ? (c[iDist] || "").trim() : "",
      districtTc: iDistTc >= 0 ? (c[iDistTc] || "").trim() : "",
      subDistrict: iSub >= 0 ? (c[iSub] || "").trim() : "",
      subDistrictTc: iSubTc >= 0 ? (c[iSubTc] || "").trim() : "",
      street: iSt >= 0 ? (c[iSt] || "").trim() : "",
      streetTc: iStTc >= 0 ? (c[iStTc] || "").trim() : "",
      section: iSec >= 0 ? (c[iSec] || "").trim() : "",
      sectionTc: iSecTc >= 0 ? (c[iSecTc] || "").trim() : "",
      lat,
      lng,
      vt: vtRaw || "A",
      lpp: Number.isFinite(lppRaw) && lppRaw > 0 ? lppRaw : 120,
      op: opRaw || "D",
      tu: Number.isFinite(tuRaw) && tuRaw > 0 ? tuRaw : 15,
      pu: Number.isFinite(puRaw) && puRaw >= 0 ? puRaw : 4.0,
    });
  }

  return list;
}

/**
 * High-speed parser for DATA.GOV.HK occupancystatus.csv.
 * Returns Map<ParkingSpaceId, { meterStatus, status, changedTs }>
 */
export function parseOccupancyCsv(text) {
  const mapOcc = new Map();
  if (!text) return mapOcc;
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);

  let hdrIdx = -1;
  for (let i = 0; i < Math.min(lines.length, 20); i++) {
    if (lines[i].startsWith("ParkingSpaceId,")) {
      hdrIdx = i;
      break;
    }
  }
  if (hdrIdx === -1) throw new Error("Occupancy CSV header missing");

  const h = parseCsvLine(lines[hdrIdx]).map((x) => x.trim());
  const iId = h.indexOf("ParkingSpaceId");
  const iM = h.indexOf("ParkingMeterStatus");
  const iS = h.indexOf("OccupancyStatus");
  const iD = h.indexOf("OccupancyDateChanged");

  if (iId === -1 || iS === -1) {
    throw new Error("Occupancy CSV required columns missing");
  }

  for (let i = hdrIdx + 1, len = lines.length; i < len; i++) {
    const line = lines[i];
    if (!line || line.length < 4) continue;
    const c = parseCsvLine(line);
    const id = (c[iId] || "").trim();
    if (!id) continue;

    mapOcc.set(id, {
      meterStatus: iM >= 0 ? (c[iM] || "N").trim().toUpperCase() : "N",
      status: (c[iS] || "").trim().toUpperCase(),
      changedTs: iD >= 0 ? parseHktCsvTimestamp(c[iD]) : null,
    });
  }
  return mapOcc;
}

/**
 * Merges static space array and occupancy map in-place or into fresh objects.
 */
export function mergeSpaceAndOccupancy(spaces, occMap) {
  const out = new Array(spaces.length);
  for (let i = 0; i < spaces.length; i++) {
    const s = spaces[i];
    const occ = occMap ? occMap.get(s.id) : null;
    out[i] = {
      ...s,
      meterStatus: occ ? occ.meterStatus : "NU",
      status: occ ? occ.status : "U",
      changedTs: occ ? occ.changedTs : null,
    };
  }
  return out;
}

/* ============================================================================
   4. UNIFORM SPATIAL GRID & O(1) BAY SEARCH INDEX
   Cell size: 0.004 deg (~444m lat x ~410m lng in Hong Kong).
   Eliminates O(N) full-HK scans on pan/zoom/slider drag.
   ============================================================================ */
export class SpatialBayIndex {
  constructor(bays = [], cellSize = 0.004) {
    this.cellSize = cellSize;
    this.invCell = 1 / cellSize;
    this.cells = new Map();
    this.byId = new Map();
    this.byPole = new Map();
    this.streetBuckets = new Map(); // normalized street -> first bay sample
    this.areaBuckets = new Map(); // subDistrict / district -> first bay sample
    this.bays = bays;
    if (bays.length > 0) this.rebuild(bays);
  }

  _cellKey(cx, cy) {
    // Pack two signed 16-bit integers cleanly into a single 32-bit int key (zero string alloc!)
    return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
  }

  rebuild(bays) {
    this.bays = bays;
    this.cells.clear();
    this.byId.clear();
    this.byPole.clear();
    this.streetBuckets.clear();
    this.areaBuckets.clear();

    const inv = this.invCell;
    for (let i = 0, len = bays.length; i < len; i++) {
      const b = bays[i];
      const cx = Math.floor(b.lng * inv);
      const cy = Math.floor(b.lat * inv);
      const key = this._cellKey(cx, cy);
      let bucket = this.cells.get(key);
      if (!bucket) {
        bucket = [];
        this.cells.set(key, bucket);
      }
      bucket.push(b);

      const idKey = b.id.toUpperCase();
      this.byId.set(idKey, b);

      let poleList = this.byPole.get(b.pole);
      if (!poleList) {
        poleList = [];
        this.byPole.set(b.pole, poleList);
      }
      poleList.push(b);

      if (b.street) {
        const stKey = b.street.toUpperCase();
        if (!this.streetBuckets.has(stKey)) {
          this.streetBuckets.set(stKey, {
            street: b.street,
            streetTc: b.streetTc || "",
            bay: b,
          });
        }
      }

      const areaName = b.subDistrict || b.district;
      if (areaName) {
        const areaKey = areaName.toUpperCase();
        if (!this.areaBuckets.has(areaKey)) {
          this.areaBuckets.set(areaKey, {
            area: areaName,
            areaTc: b.subDistrictTc || b.districtTc || "",
            district: b.district || "",
            districtTc: b.districtTc || "",
            bay: b,
          });
        }
      }
    }
  }

  /**
   * Updates occupancy fields on existing indexed bays in O(N) without rebuilding the spatial grid!
   */
  applyOccupancyMap(occMap) {
    const bays = this.bays;
    for (let i = 0, len = bays.length; i < len; i++) {
      const b = bays[i];
      const occ = occMap.get(b.id);
      if (occ) {
        b.meterStatus = occ.meterStatus;
        b.status = occ.status;
        b.changedTs = occ.changedTs;
      } else {
        b.meterStatus = "NU";
        b.status = "U";
        b.changedTs = null;
      }
    }
  }

  /**
   * Queries bays inside [minLat, maxLat, minLng, maxLng] in O(k) where k = visible cells.
   */
  queryBBox(minLat, maxLat, minLng, maxLng, vehicleType = "ALL", lppFilter = "ALL") {
    const inv = this.invCell;
    const minCx = Math.floor(minLng * inv);
    const maxCx = Math.floor(maxLng * inv);
    const minCy = Math.floor(minLat * inv);
    const maxCy = Math.floor(maxLat * inv);

    const filterVt = vehicleType !== "ALL";
    const filterLpp = lppFilter !== "ALL";
    const targetLpp = filterLpp ? Number(lppFilter) : 0;

    // If bbox spans more cells than total populated cells, iterate populated cells directly
    const cellSpan = (maxCx - minCx + 1) * (maxCy - minCy + 1);
    const out = [];

    if (cellSpan > this.cells.size * 2) {
      for (const bucket of this.cells.values()) {
        for (let i = 0, len = bucket.length; i < len; i++) {
          const b = bucket[i];
          if (b.lat < minLat || b.lat > maxLat || b.lng < minLng || b.lng > maxLng) continue;
          if (filterVt && b.vt !== vehicleType) continue;
          if (filterLpp && b.lpp !== targetLpp) continue;
          out.push(b);
        }
      }
      return out;
    }

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(this._cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0, len = bucket.length; i < len; i++) {
          const b = bucket[i];
          if (b.lat < minLat || b.lat > maxLat || b.lng < minLng || b.lng > maxLng) continue;
          if (filterVt && b.vt !== vehicleType) continue;
          if (filterLpp && b.lpp !== targetLpp) continue;
          out.push(b);
        }
      }
    }
    return out;
  }

  /**
   * Fast multi-mode search: exact Bay ID -> Pole ID -> Bay prefix -> Street (EN/TC) -> Area/District (EN/TC).
   */
  search(rawQuery) {
    const q = (rawQuery || "").trim();
    if (!q) return null;
    const upper = q.toUpperCase();

    // 1. Exact Bay ID (O(1))
    const exact = this.byId.get(upper);
    if (exact) return { type: "bay", bay: exact };

    // 2. Exact Pole ID (O(1))
    const poleList = this.byPole.get(upper);
    if (poleList && poleList.length > 0) {
      return { type: "pole", bay: poleList[0], bays: poleList };
    }

    // 3. Bay ID prefix
    for (const [idKey, bay] of this.byId) {
      if (idKey.startsWith(upper)) return { type: "bay", bay };
    }

    // 4. Street name (English or Traditional Chinese)
    for (const [stKey, entry] of this.streetBuckets) {
      if (stKey.includes(upper) || (entry.streetTc && entry.streetTc.includes(q))) {
        return { type: "street", bay: entry.bay, street: entry.street, streetTc: entry.streetTc };
      }
    }

    // 5. Sub-district / District (English or Traditional Chinese)
    for (const [areaKey, entry] of this.areaBuckets) {
      if (
        areaKey.includes(upper) ||
        (entry.areaTc && entry.areaTc.includes(q)) ||
        (entry.districtTc && entry.districtTc.includes(q))
      ) {
        return { type: "street", bay: entry.bay, street: entry.area, streetTc: entry.areaTc };
      }
    }

    return null;
  }
}

/* ============================================================================
   5. CLASSIFICATION & FORMATTING ENGINE
   ============================================================================ */
export const TOPUP_GRACE_MIN = 20;

export function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

export function formatDuration(mins, lang = "en") {
  const isZh = lang === "zh";
  if (mins >= 720) return isZh ? "12小時+" : "12h+";
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return isZh ? m + "分" : m + "m";
  const h = (m / 60) | 0;
  const rem = m % 60;
  if (isZh) {
    return rem === 0 ? h + "小時" : h + "時" + rem + "分";
  }
  return rem === 0 ? h + "h" : h + "h " + rem + "m";
}

export function formatHktFull(tsOrParts, hktNow, lang = "en") {
  const p = typeof tsOrParts === "number" ? getHktParts(tsOrParts) : tsOrParts;
  const hhmm = pad2(p.hour) + ":" + pad2(p.minute);
  if (lang === "zh") {
    if (p.dayKey < hktNow.dayKey) {
      return `昨日 ${hhmm} (${pad2(p.day)}/${pad2(p.month)})`;
    }
    return `今日 ${hhmm}`;
  }
  if (p.dayKey < hktNow.dayKey) {
    return `Yest. ${hhmm} (${pad2(p.day)}/${pad2(p.month)})`;
  }
  return `Today ${hhmm}`;
}

export function formatTitleCase(str) {
  if (!str) return "";
  return str.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatRate(lpp, pu, tu, lang = "en") {
  const price = Number.isInteger(pu) ? String(pu) : Number(pu).toFixed(2).replace(/\.?0+$/, "");
  if (lang === "zh") {
    const lppText = lpp >= 60 ? `最長 ${lpp / 60}小時` : `最長 ${lpp}分`;
    return `${lppText} · $${price}/${tu}分`;
  }
  const lppText = lpp >= 60 ? `${lpp / 60}h max` : `${lpp}m max`;
  return `${lppText} · $${price}/${tu}m`;
}

/**
 * Detects stuck-vacant ("ghost free") / false-alarm parking sensors using:
 *  1. Live vacant duration >= 24h
 *  2. Live vacant duration >= 6h while a same-pole sibling bay is active
 *  3. Historical peer-divergent anomaly flag (tuple[13] === 1)
 */
export function detectSuspectFreeBay(bay, nowMs, opts = {}) {
  if (!bay || bay.status !== "V" || bay.meterStatus === "NU") return null;

  const isZh = opts.lang === "zh";
  const vacantMs =
    bay.changedTs !== null && bay.changedTs !== undefined && Number.isFinite(bay.changedTs)
      ? Math.max(0, nowMs - bay.changedTs)
      : null;
  const vacantHours = vacantMs !== null ? vacantMs / 3600000 : null;

  let hasActiveSibling = false;
  if (opts.index && opts.index.byPole && bay.pole) {
    const siblings = opts.index.byPole.get(bay.pole) || [];
    for (let i = 0, len = siblings.length; i < len; i++) {
      const s = siblings[i];
      if (
        s.id !== bay.id &&
        s.meterStatus === "N" &&
        (s.status === "O" || (Number.isFinite(s.changedTs) && nowMs - s.changedTs < 6 * 3600000))
      ) {
        hasActiveSibling = true;
        break;
      }
    }
  }

  let tuple = null;
  if (opts.bayStats) {
    tuple =
      opts.bayStats instanceof Map ? opts.bayStats.get(bay.id) : opts.bayStats[bay.id];
  }
  const histSuspect = Boolean(Array.isArray(tuple) && tuple.length >= 14 && tuple[13] === 1);

  if (vacantHours !== null && vacantHours >= 24) {
    const durTxt = isZh
      ? vacantHours >= 48
        ? `${Math.floor(vacantHours / 24)}日`
        : `${Math.round(vacantHours)}小時`
      : vacantHours >= 48
      ? `${Math.floor(vacantHours / 24)}d`
      : `${Math.round(vacantHours)}h`;
    const reason = isZh
      ? hasActiveSibling
        ? `連續顯示空位 ${durTxt}，但同柱 ${bay.pole} 另一錶位運作正常 — 疑似感應器故障或車位被封。`
        : `連續顯示空位 ${durTxt} — 疑似感應器故障或車位被封。`
      : hasActiveSibling
      ? `Vacant continuously for ${durTxt} while sibling bay on Pole ${bay.pole} is active — likely faulty sensor or blocked bay.`
      : `Vacant continuously for ${durTxt} — likely faulty sensor or blocked space.`;
    return { reason, vacantHours, histSuspect, hasActiveSibling };
  }

  if (vacantHours !== null && vacantHours >= 6 && hasActiveSibling) {
    const reason = isZh
      ? `已連續空置 ${formatDuration(vacantHours * 60, "zh")}，同柱 ${bay.pole} 另一錶位有車出入 — 可能感應器故障或車位被封。`
      : `Vacant ${formatDuration(vacantHours * 60)} while sibling bay on Pole ${bay.pole} is active — possible sensor fault or blocked bay.`;
    return { reason, vacantHours, histSuspect, hasActiveSibling };
  }

  if (histSuspect) {
    const yrFree = Number.isFinite(tuple[1]) && tuple[1] >= 0 ? tuple[1] : 90;
    const reason = isZh
      ? `過去一年有 ${yrFree}% 時間顯示空位，遠高於附近錶位 — 疑似感應器誤報。`
      : `Frequently reports Free (${yrFree}% of 1Y checks) while neighbouring bays stay busy — possible sensor false alarm.`;
    return { reason, vacantHours, histSuspect, hasActiveSibling };
  }

  return null;
}

/**
 * Classifies a single bay with zero wasted Date allocations when hktNow is provided.
 * Tiers: "free" | "suspect" | "prime" | "fresh" | "topup" | "offhours" | "nopark" | "unknown"
 * Option B driver labels: Free / 空位 | Due Soon / 快到期 | Parked / 已泊 | Long Stay / 長泊
 */
export function classifyBay(bay, nowMs, opts = {}) {
  const hktNow = opts.hktNow || getHktParts(nowMs);
  const displayMode = opts.displayMode || "time";
  const waitWindow = opts.waitWindow !== undefined ? opts.waitWindow : 20;
  const lang = opts.lang === "zh" ? "zh" : "en";
  const isZh = lang === "zh";

  const opState = evaluateOperatingStatus(bay.op, hktNow);

  if (opState === "no_parking") {
    return {
      tier: "nopark",
      pillText: isZh ? "禁泊" : "NO PK",
      statusLabel: isZh ? "現時禁止泊車" : "No Parking Allowed Now",
      elapsedMin: null,
      arrivalHkt: "—",
    };
  }

  if (bay.meterStatus === "NU") {
    return {
      tier: "offhours",
      pillText: isZh ? "故障" : "N/A",
      statusLabel: isZh ? "咪錶暫停服務" : "Meter Out of Service",
      elapsedMin: null,
      arrivalHkt: "—",
    };
  }

  if (opState === "free_offhours") {
    const freeTag = isZh
      ? hktNow.isHoliday
        ? "公眾假期免費"
        : "免費時段"
      : hktNow.isHoliday
      ? "Free Holiday"
      : "Free Hours";

    if (bay.status === "V") {
      const elapsedMin =
        bay.changedTs !== null && bay.changedTs !== undefined && Number.isFinite(bay.changedTs)
          ? Math.max(0, (nowMs - bay.changedTs) / 60000)
          : null;
      const suspect = detectSuspectFreeBay(bay, nowMs, opts);
      if (suspect) {
        return {
          tier: "suspect",
          isOffHours: true,
          pillText: isZh ? "空位?" : "FREE?",
          subText: displayMode === "both" ? (isZh ? "待核" : "Check") : "",
          statusLabel: isZh ? `疑感應器異常（${freeTag}）` : `Possible Sensor Issue (${freeTag})`,
          elapsedMin,
          arrivalHkt: bay.changedTs ? formatHktFull(bay.changedTs, hktNow, lang) : isZh ? "空置" : "Vacant",
          suspectFree: true,
          suspectReason: suspect.reason,
        };
      }
      return {
        tier: "free",
        isOffHours: true,
        pillText: isZh ? "空位" : "FREE",
        subText: displayMode === "both" ? (isZh ? "免費" : "Free") : "",
        statusLabel: isZh ? `現有空位（${freeTag}）` : `Free Now (${freeTag})`,
        elapsedMin,
        arrivalHkt: bay.changedTs ? formatHktFull(bay.changedTs, hktNow, lang) : isZh ? "空置" : "Vacant",
      };
    }

    if (bay.status === "O" && bay.changedTs !== null && bay.changedTs !== undefined && Number.isFinite(bay.changedTs)) {
      const elapsedMin = Math.max(0, (nowMs - bay.changedTs) / 60000);
      const arrHkt = getHktParts(bay.changedTs);
      const isPrevDay = arrHkt.dayKey < hktNow.dayKey;
      const batchReset = isBatchResetHkt(arrHkt);
      const elapsedLabel =
        batchReset && elapsedMin >= 180
          ? isZh
            ? "過夜*"
            : "Ovn.*"
          : formatDuration(elapsedMin, lang);
      const arrivalLabel = isPrevDay
        ? isZh
          ? "昨日"
          : "Yest."
        : pad2(arrHkt.hour) + ":" + pad2(arrHkt.minute) + (batchReset ? "*" : "");
      return {
        tier: "offhours",
        isOffHours: true,
        pillText: displayMode === "elapsed" ? elapsedLabel : arrivalLabel,
        subText: displayMode === "both" ? elapsedLabel : "",
        statusLabel: isZh ? `${freeTag} · 已泊車` : `${freeTag} · Parked`,
        elapsedMin,
        arrivalHkt: formatHktFull(arrHkt, hktNow, lang),
        batchReset,
      };
    }

    return {
      tier: "offhours",
      isOffHours: true,
      pillText: isZh ? "免費" : "FREE HR",
      statusLabel: isZh ? `${freeTag}（未有到達時間）` : `${freeTag} (arrival time unavailable)`,
      elapsedMin: null,
      arrivalHkt: "—",
    };
  }

  if (bay.status === "V") {
    const elapsedMin =
      bay.changedTs !== null && bay.changedTs !== undefined && Number.isFinite(bay.changedTs)
        ? Math.max(0, (nowMs - bay.changedTs) / 60000)
        : null;
    const suspect = detectSuspectFreeBay(bay, nowMs, opts);
    if (suspect) {
      const subText =
        displayMode === "both"
          ? suspect.vacantHours !== null && suspect.vacantHours >= 24
            ? isZh
              ? `${Math.floor(suspect.vacantHours / 24)}日?`
              : `${Math.floor(suspect.vacantHours / 24)}d?`
            : isZh
            ? "待核"
            : "Check"
          : "";
      return {
        tier: "suspect",
        pillText: isZh ? "空位?" : "FREE?",
        subText,
        statusLabel: isZh ? "疑感應器異常（請核實）" : "Possible Sensor Issue (Check)",
        elapsedMin,
        arrivalHkt: bay.changedTs ? formatHktFull(bay.changedTs, hktNow, lang) : isZh ? "空置" : "Vacant",
        suspectFree: true,
        suspectReason: suspect.reason,
      };
    }
    return {
      tier: "free",
      pillText: isZh ? "空位" : "FREE",
      statusLabel: isZh ? "現有空位" : "Free Now",
      elapsedMin,
      arrivalHkt: bay.changedTs ? formatHktFull(bay.changedTs, hktNow, lang) : isZh ? "空置" : "Vacant",
    };
  }

  if (bay.status !== "O") {
    return {
      tier: "unknown",
      pillText: "?",
      statusLabel: isZh ? "感應器狀態不明" : "Sensor Status Unknown",
      elapsedMin: null,
      arrivalHkt: "—",
    };
  }

  // Occupied ("O") without valid timestamp -> do NOT fabricate a 0m "Parked" time!
  if (bay.changedTs === null || bay.changedTs === undefined || !Number.isFinite(bay.changedTs)) {
    return {
      tier: "unknown",
      pillText: isZh ? "已泊" : "OCC",
      statusLabel: isZh ? "已泊車（未有到達時間）" : "Occupied (arrival time unavailable)",
      elapsedMin: null,
      arrivalHkt: isZh ? "未提供" : "Unavailable",
    };
  }

  const elapsedMin = Math.max(0, (nowMs - bay.changedTs) / 60000);
  const arrHkt = getHktParts(bay.changedTs);
  const isPrevDay = arrHkt.dayKey < hktNow.dayKey;
  const batchReset = isBatchResetHkt(arrHkt);
  const elapsedLabel =
    batchReset && elapsedMin >= 180
      ? isZh
        ? "過夜*"
        : "Ovn.*"
      : formatDuration(elapsedMin, lang);
  const arrivalLabel = isPrevDay
    ? isZh
      ? "昨日"
      : "Yest."
    : pad2(arrHkt.hour) + ":" + pad2(arrHkt.minute) + (batchReset ? "*" : "");

  const pillText = displayMode === "elapsed" ? elapsedLabel : arrivalLabel;
  const subText = displayMode === "both" ? elapsedLabel : "";

  const lpp = bay.lpp || 120;
  const topupGrace = opts.topupGrace !== undefined ? opts.topupGrace : TOPUP_GRACE_MIN;
  const primeStart = Math.max(0, lpp - waitWindow);
  const primeEnd = lpp + topupGrace;

  let tier;
  let statusLabel;
  if (batchReset && elapsedMin > primeEnd) {
    tier = "topup";
    statusLabel = isZh
      ? `長泊 · 過夜重置（約 ${pad2(arrHkt.hour)}:${pad2(arrHkt.minute)} AM）`
      : `Long Stay · Overnight Reset (~${pad2(arrHkt.hour)}:${pad2(arrHkt.minute)} AM)`;
  } else if (elapsedMin >= primeStart && elapsedMin <= primeEnd) {
    tier = "prime";
    const remain = Math.round(lpp - elapsedMin);
    const limitTxt = isZh
      ? lpp >= 60
        ? `${lpp / 60}小時`
        : `${lpp}分鐘`
      : lpp >= 60
      ? `${lpp / 60}h`
      : `${lpp}m`;
    statusLabel = isZh
      ? remain >= 0
        ? `快到期（距 ${limitTxt} 限時約 ${remain} 分）`
        : `快到期（已超限時 ${Math.abs(remain)} 分）`
      : remain >= 0
      ? `Due Soon (~${remain}m to ${limitTxt} limit)`
      : `Due Soon (${Math.abs(remain)}m past limit)`;
  } else if (elapsedMin > primeEnd) {
    tier = "topup";
    statusLabel = isZh
      ? isPrevDay || elapsedMin >= 720
        ? "長泊 · 過夜／長時間停泊"
        : `長泊（已超限時 >${topupGrace} 分）`
      : isPrevDay || elapsedMin >= 720
      ? "Long Stay · Overnight / Extended"
      : `Long Stay (>${topupGrace}m past limit)`;
  } else {
    tier = "fresh";
    statusLabel = isZh ? "已泊車" : "Parked";
  }

  return {
    tier,
    pillText,
    subText,
    statusLabel,
    elapsedMin,
    arrivalHkt: formatHktFull(arrHkt, hktNow, lang),
    batchReset,
  };
}

/**
 * Detects Transport Department's daily overnight batch-reset spike minutes.
 * Empirical check against 20,743 live DATA.GOV.HK meters shows 1,467+ bays
 * reset at 06:00 AM HKT and 271+ bays reset at 07:00 AM HKT.
 */
export function isBatchResetHkt(hkt) {
  return Boolean(hkt && (hkt.minsOfDay === 360 || hkt.minsOfDay === 420));
}

export function isBatchResetTimestamp(ts) {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return false;
  return isBatchResetHkt(getHktParts(ts));
}

/**
 * Tracks per-bay occupancy history during a session to separate real
 * car turnover (O -> V -> O) from silent sensor timestamp resets (O -> O
 * with a newer OccupancyDateChanged).
 */
export class BayStabilityTracker {
  constructor() {
    this.entries = new Map(); // bayId -> { status, changedTs, originChangedTs, resetCount, lastResetAt }
  }

  observe(bays, nowMs = Date.now()) {
    for (let i = 0, len = bays.length; i < len; i++) {
      const b = bays[i];
      if (!b || !b.id) continue;
      const key = b.id.toUpperCase();
      const prev = this.entries.get(key);
      const ts = Number.isFinite(b.changedTs) ? b.changedTs : null;

      if (!prev) {
        this.entries.set(key, {
          status: b.status,
          changedTs: ts,
          originChangedTs: ts,
          resetCount: 0,
          lastResetAt: null,
        });
        continue;
      }

      if (prev.status === b.status && b.status === "O") {
        // Same occupied state, but sensor timestamp jumped forward >= 60s
        if (ts !== null && prev.changedTs !== null && ts - prev.changedTs >= 60000) {
          prev.resetCount += 1;
          prev.lastResetAt = nowMs;
          prev.changedTs = ts;
          // Preserve originChangedTs so multiple flickers still show earliest seen arrival
        } else if (ts !== null && prev.changedTs === null) {
          prev.changedTs = ts;
          prev.originChangedTs = ts;
        }
      } else if (prev.status !== b.status) {
        // Clean state transition (e.g. O -> V or V -> O)
        prev.status = b.status;
        prev.changedTs = ts;
        prev.originChangedTs = ts;
        prev.resetCount = 0;
        prev.lastResetAt = null;
      } else if (ts !== prev.changedTs) {
        prev.changedTs = ts;
        prev.originChangedTs = ts;
      }
    }
  }

  getNote(bayId) {
    if (!bayId) return null;
    const e = this.entries.get(bayId.toUpperCase());
    if (!e || e.resetCount === 0) return null;
    return {
      resetCount: e.resetCount,
      originChangedTs: e.originChangedTs,
      lastResetAt: e.lastResetAt,
    };
  }

  clear() {
    this.entries.clear();
  }
}

/* ============================================================================
   6. O(1) 2D PIXEL COLLISION HASH FOR MARKER LAYOUT
   Tight dynamic 1-ring curb-anchored placement (never drifts >56px/36px).
   Flat numeric bucket storage + clear() reuse eliminates per-frame GC churn.
   ============================================================================ */
export class PixelCollisionHash {
  constructor(minDx = 44, minDy = 23) {
    this.minDx = minDx;
    this.minDy = minDy;
    this.invDx = 1 / minDx;
    this.invDy = 1 / minDy;
    const sx = Math.min(56, minDx + 2);
    const sy = Math.min(36, minDy + 2);
    const hx = Math.round(sx * 0.55);
    const hy = Math.round(sy * 0.55);
    // Uniform upper-right direction (dx >= 0, dy <= 0) so leader lines stay parallel & never criss-cross
    this.offsets = [
      [0, 0],
      [0, -sy],
      [hx, -sy],
      [sx, -sy],
      [sx, -hy],
      [sx, 0],
    ];
    this.buckets = new Map();
  }

  clear() {
    this.buckets.clear();
  }

  _key(bx, by) {
    return ((bx + 32768) << 16) | ((by + 32768) & 0xffff);
  }

  collides(x, y) {
    const bx = Math.floor(x * this.invDx);
    const by = Math.floor(y * this.invDy);
    const minDx = this.minDx;
    const minDy = this.minDy;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = this.buckets.get(this._key(bx + dx, by + dy));
        if (!list) continue;
        for (let i = 0, len = list.length; i < len; i += 2) {
          if (Math.abs(list[i] - x) < minDx && Math.abs(list[i + 1] - y) < minDy) {
            return true;
          }
        }
      }
    }
    return false;
  }

  insert(x, y) {
    const bx = Math.floor(x * this.invDx);
    const by = Math.floor(y * this.invDy);
    const key = this._key(bx, by);
    let list = this.buckets.get(key);
    if (!list) {
      list = [];
      this.buckets.set(key, list);
    }
    list.push(x, y);
  }

  /**
   * Finds a non-colliding tight 1-ring offset for (px, py) in O(1) expected time.
   * Returns { dx, dy, placed: boolean }.
   */
  place(px, py, allowOverlapFallback = false) {
    const offsets = this.offsets;
    for (let i = 0; i < offsets.length; i++) {
      const ox = offsets[i][0];
      const oy = offsets[i][1];
      if (!this.collides(px + ox, py + oy)) {
        this.insert(px + ox, py + oy);
        return { dx: ox, dy: oy, placed: true };
      }
    }
    if (allowOverlapFallback) {
      this.insert(px, py);
      return { dx: 0, dy: 0, placed: true };
    }
    return { dx: 0, dy: 0, placed: false };
  }
}

/* ============================================================================
   6B. TURNOVER STATS SUMMARY & SMART NEARBY REDIRECT
   ============================================================================ */
export function summarizeBayStats(tuple, dow = null, lang = "en") {
  if (!Array.isArray(tuple) || tuple.length < 13) return null;

  const isZh = lang === "zh";
  const [
    yrTurn,
    yrFree,
    yrLong,
    d60Turn,
    m1Turn,
    m1Long,
    d0,
    d1,
    d2,
    d3,
    d4,
    d5,
    d6,
  ] = tuple;
  const suspectFree = tuple.length >= 14 && tuple[13] === 1;
  const byDow = [d0, d1, d2, d3, d4, d5, d6];
  const todayTurn =
    dow !== null && dow >= 0 && dow <= 6 && Number.isFinite(byDow[dow]) && byDow[dow] >= 0
      ? byDow[dow]
      : -1;

  if (suspectFree) {
    return {
      yrTurn,
      yrFree,
      yrLong,
      d60Turn,
      m1Turn,
      m1Long,
      byDow,
      todayTurn,
      suspectFree: true,
      score: -1,
      rating: "suspect",
      ratingLabel: isZh ? "疑感應器異常" : "Possible Sensor Issue",
      ratingDesc: isZh
        ? "顯示空位比例遠高於周邊車位，可能感應器故障或車位被封。"
        : "Shows Free far more often than neighbouring bays — may be a faulty sensor or blocked space.",
    };
  }

  let weightedSum = 0;
  let weightTotal = 0;
  if (Number.isFinite(m1Turn) && m1Turn >= 0) {
    weightedSum += m1Turn * 0.35;
    weightTotal += 0.35;
  }
  if (Number.isFinite(d60Turn) && d60Turn >= 0) {
    weightedSum += d60Turn * 0.30;
    weightTotal += 0.30;
  }
  if (Number.isFinite(yrTurn) && yrTurn >= 0) {
    weightedSum += yrTurn * 0.20;
    weightTotal += 0.20;
  }
  if (Number.isFinite(todayTurn) && todayTurn >= 0) {
    weightedSum += todayTurn * 0.15;
    weightTotal += 0.15;
  }
  const score = weightTotal > 0 ? Math.round(weightedSum / weightTotal) : -1;

  let rating;
  let ratingLabel;
  let ratingDesc;
  if (score >= 65) {
    rating = "high";
    ratingLabel = isZh ? "高轉手率" : "High Turnover";
    ratingDesc = isZh ? "每日多次換車，較易等到空位" : "Usually turns over multiple times a day";
  } else if (score >= 40) {
    rating = "moderate";
    ratingLabel = isZh ? "中轉手率" : "Moderate Turnover";
    ratingDesc = isZh ? "短泊與長泊參半" : "Mix of short stays and longer parkers";
  } else if (score >= 0) {
    rating = "low";
    ratingLabel = isZh ? "低轉手率" : "Low Turnover";
    ratingDesc = isZh ? "經常長時間被佔用，較難等位" : "Often occupied for long stretches";
  } else {
    rating = "unknown";
    ratingLabel = isZh ? "數據不足" : "Limited Data";
    ratingDesc = isZh ? "暫未有足夠歷史樣本" : "Not enough historical samples yet";
  }

  return {
    yrTurn,
    yrFree,
    yrLong,
    d60Turn,
    m1Turn,
    m1Long,
    byDow,
    todayTurn,
    suspectFree: false,
    score,
    rating,
    ratingLabel,
    ratingDesc,
  };
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function findNearbyAlternatives(index, originLat, originLng, nowMs, opts = {}) {
  if (!index || !Number.isFinite(originLat) || !Number.isFinite(originLng)) return [];

  const excludeBayId = opts.excludeBayId ? String(opts.excludeBayId).toUpperCase() : null;
  const maxRadiusMeters = opts.maxRadiusMeters !== undefined ? opts.maxRadiusMeters : 500;
  const limit = opts.limit !== undefined ? opts.limit : 3;
  const vehicleType = opts.vehicleType !== undefined ? opts.vehicleType : "A";
  const lppFilter = opts.lppFilter !== undefined ? opts.lppFilter : "ALL";
  const waitWindow = opts.waitWindow !== undefined ? opts.waitWindow : 20;
  const topupGrace = opts.topupGrace !== undefined ? opts.topupGrace : TOPUP_GRACE_MIN;
  const displayMode = opts.displayMode || "both";
  const hktNow = opts.hktNow || getHktParts(nowMs);
  const bayStats = opts.bayStats || null;
  const lang = opts.lang === "zh" ? "zh" : "en";

  const dLat = maxRadiusMeters / 111320;
  const cosLat = Math.max(0.2, Math.cos((originLat * Math.PI) / 180));
  const dLng = maxRadiusMeters / (111320 * cosLat);

  const candidates = index.queryBBox(
    originLat - dLat,
    originLat + dLat,
    originLng - dLng,
    originLng + dLng,
    vehicleType,
    lppFilter
  );

  const clsOpts = { hktNow, waitWindow, topupGrace, displayMode, index, bayStats, lang };
  const ranked = [];

  for (let i = 0; i < candidates.length; i++) {
    const bay = candidates[i];
    if (excludeBayId && bay.id.toUpperCase() === excludeBayId) continue;

    const distMeters = haversineMeters(originLat, originLng, bay.lat, bay.lng);
    if (distMeters > maxRadiusMeters) continue;

    const cls = classifyBay(bay, nowMs, clsOpts);
    if (cls.tier !== "free" && cls.tier !== "prime") continue;

    let tuple = null;
    if (bayStats) {
      tuple = bayStats instanceof Map ? bayStats.get(bay.id) : bayStats[bay.id];
    }
    const stats = summarizeBayStats(tuple, hktNow.dow, lang);
    if (stats && stats.suspectFree) continue;

    const rankScore =
      (cls.tier === "free" ? 1000 : 500) +
      (cls.tier === "prime"
        ? Math.max(0, 60 - Math.abs((bay.lpp || 120) - (cls.elapsedMin || 0))) * 2
        : 0) -
      distMeters * 0.8 +
      (stats && stats.score >= 0 ? stats.score * 1.5 : 50);

    ranked.push({
      bay,
      cls,
      distMeters: Math.round(distMeters),
      walkMins: Math.max(1, Math.round(distMeters / 80)),
      stats,
      rankScore,
    });
  }

  ranked.sort((a, b) => b.rankScore - a.rankScore);
  return ranked.slice(0, limit);
}

/* ============================================================================
   6D. USER METER-MONITORING SHORTCUTS (SANITIZE & FREE-SPOT ALERT ENGINE)
   ============================================================================ */
export const MAX_SHORTCUTS = 12;

export function sanitizeShortcuts(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length && out.length < MAX_SHORTCUTS; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rawId = typeof item.id === "string" ? item.id.trim().toUpperCase() : "";
    if (!rawId || rawId.length > 16 || seen.has(rawId)) continue;
    seen.add(rawId);
    const label = typeof item.label === "string" ? item.label.trim().slice(0, 14) : "";
    const street = typeof item.street === "string" ? item.street.trim().slice(0, 64) : "";
    const streetTc = typeof item.streetTc === "string" ? item.streetTc.trim().slice(0, 32) : "";
    const lat = Number.isFinite(item.lat) ? item.lat : null;
    const lng = Number.isFinite(item.lng) ? item.lng : null;
    out.push({ id: rawId, label, street, streetTc, lat, lng });
  }
  return out;
}

/**
 * Checks monitored shortcuts for genuine Occupied -> Vacant transitions.
 * Stuck-vacant / suspect sensors (tier === "suspect") are explicitly suppressed
 * so users never receive false-alarm free-spot notifications.
 */
export function evaluateShortcutAlerts(shortcuts, prevStatusMap, index, nowMs, opts = {}) {
  const alerts = [];
  if (!Array.isArray(shortcuts) || shortcuts.length === 0 || !prevStatusMap || !index) {
    return alerts;
  }
  const hktNow = opts.hktNow || getHktParts(nowMs);
  const clsOpts = { ...opts, hktNow, index };
  for (let i = 0; i < shortcuts.length; i++) {
    const sc = shortcuts[i];
    const bay = index.byId.get(sc.id);
    if (!bay) continue;
    const prev = prevStatusMap.get(sc.id);
    const cur = bay.status;
    if (prev === "O" && cur === "V") {
      const cls = classifyBay(bay, nowMs, clsOpts);
      if (cls.tier === "free") {
        alerts.push({ shortcut: sc, bay, cls });
      }
    }
    prevStatusMap.set(sc.id, cur);
  }
  return alerts;
}

/* ============================================================================
   6E. PARKING METER PAYMENT TIMER ENGINE (HK LPP + REMOTE TOP-UP TRACKING)
   ============================================================================ */
export const DEFAULT_METER_TIMER = Object.freeze({
  active: false,
  bayId: "",
  bayLabel: "",
  bayLat: null,
  bayLng: null,
  lpp: 120, // 30 | 60 | 120 minutes
  maxTopups: 1, // HK HKeMeter standard: 1 initial payment + 1 remote top-up
  startedAt: 0,
  expiresAt: 0,
  paidCount: 0,
  totalPaidMins: 0,
  history: [], // [{ at: epochMs, mins: number }]
  planSteps: [], // Optional Smart Stay timeline steps [{ atMs, endMs, action, mins, cost }]
  planEndMs: 0,
});

export function sanitizeMeterTimer(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_METER_TIMER, history: [], planSteps: [] };
  }
  const lpp = [30, 60, 120].includes(Number(raw.lpp)) ? Number(raw.lpp) : 120;
  const maxTopups = Number.isInteger(raw.maxTopups) && raw.maxTopups >= 0 && raw.maxTopups <= 5
    ? raw.maxTopups
    : 1;
  const active = Boolean(raw.active) && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0;
  const paidCount = active && Number.isInteger(raw.paidCount) && raw.paidCount >= 0 ? raw.paidCount : 0;
  const totalPaidMins = active && Number.isFinite(raw.totalPaidMins) && raw.totalPaidMins >= 0 ? Math.round(raw.totalPaidMins) : 0;
  const startedAt = active && Number.isFinite(raw.startedAt) && raw.startedAt > 0 ? raw.startedAt : 0;
  const expiresAt = active ? raw.expiresAt : 0;
  const bayId = typeof raw.bayId === "string" ? raw.bayId.trim().toUpperCase().slice(0, 16) : "";
  const bayLabel = typeof raw.bayLabel === "string" ? raw.bayLabel.trim().slice(0, 48) : "";
  const bayLat = Number.isFinite(Number(raw.bayLat)) && Number(raw.bayLat) !== 0 ? Number(raw.bayLat) : null;
  const bayLng = Number.isFinite(Number(raw.bayLng)) && Number(raw.bayLng) !== 0 ? Number(raw.bayLng) : null;
  const history = active && Array.isArray(raw.history)
    ? raw.history
        .filter((h) => h && Number.isFinite(h.at) && Number.isFinite(h.mins) && h.mins > 0)
        .slice(-12)
        .map((h) => ({ at: h.at, mins: Math.round(h.mins) }))
    : [];
  const planSteps = Array.isArray(raw.planSteps)
    ? raw.planSteps
        .filter((s) => s && Number.isFinite(s.atMs) && typeof s.action === "string")
        .slice(0, 16)
        .map((s) => ({
          atMs: s.atMs,
          endMs: Number.isFinite(s.endMs) ? s.endMs : s.atMs,
          action: s.action,
          mins: Number.isFinite(s.mins) ? Math.round(s.mins) : 0,
          cost: Number.isFinite(s.cost) ? Number(s.cost) : 0,
        }))
    : [];
  const planEndMs = Number.isFinite(raw.planEndMs) && raw.planEndMs > 0 ? raw.planEndMs : 0;
  return {
    active,
    bayId,
    bayLabel,
    bayLat,
    bayLng,
    lpp,
    maxTopups,
    startedAt,
    expiresAt,
    paidCount,
    totalPaidMins,
    history,
    planSteps,
    planEndMs,
  };
}

export function addMeterPayment(timer, addMins, nowMs) {
  const cur = sanitizeMeterTimer(timer);
  const mins = Math.max(15, Math.min(240, Math.round(Number(addMins) || cur.lpp)));
  const baseTs = cur.active && cur.expiresAt > nowMs ? cur.expiresAt : nowMs;
  const expiresAt = baseTs + mins * 60000;
  const startedAt = cur.active && cur.startedAt > 0 ? cur.startedAt : nowMs;
  const nextHistory = cur.history.concat({ at: nowMs, mins }).slice(-12);
  return {
    ...cur,
    active: true,
    startedAt,
    expiresAt,
    paidCount: cur.paidCount + 1,
    totalPaidMins: cur.totalPaidMins + mins,
    history: nextHistory,
  };
}

export function getMeterTimerSnapshot(timer, nowMs) {
  const t = sanitizeMeterTimer(timer);
  const maxSessions = 1 + t.maxTopups;
  const maxTotalMins = t.lpp * maxSessions;

  if (!t.active) {
    return {
      status: "idle", // "idle" | "running" | "warning" | "expired"
      remainingMs: 0,
      remainingMins: 0,
      overdueMs: 0,
      overdueMins: 0,
      countdownText: "00:00",
      paidCount: 0,
      topupsUsed: 0,
      topupsLeft: t.maxTopups,
      maxSessions,
      sessionsLeft: maxSessions,
      totalPaidMins: 0,
      maxTotalMins,
      addableMinsLeft: maxTotalMins,
      progressPct: 0,
    };
  }

  const diffMs = t.expiresAt - nowMs;
  const remainingMs = Math.max(0, diffMs);
  const overdueMs = diffMs < 0 ? -diffMs : 0;
  const remainingMins = remainingMs > 0 ? Math.ceil(remainingMs / 60000) : 0;
  const overdueMins = overdueMs > 0 ? Math.floor(overdueMs / 60000) : 0;

  const totalSec = Math.ceil(remainingMs / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const countdownText =
    hrs > 0
      ? `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}`
      : `${pad2(mins)}:${pad2(secs)}`;

  const topupsUsed = Math.max(0, t.paidCount - 1);
  const topupsLeft = Math.max(0, t.maxTopups - topupsUsed);
  const sessionsLeft = Math.max(0, maxSessions - t.paidCount);
  const addableMinsLeft = Math.max(0, maxTotalMins - t.totalPaidMins);

  let status = "running";
  if (remainingMs <= 0) status = "expired";
  else if (remainingMs <= 10 * 60000) status = "warning";

  const spanMs = Math.max(60000, t.expiresAt - (t.startedAt || (t.expiresAt - t.lpp * 60000)));
  const progressPct = remainingMs <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((remainingMs / spanMs) * 100)));

  return {
    status,
    remainingMs,
    remainingMins,
    overdueMs,
    overdueMins,
    countdownText,
    paidCount: t.paidCount,
    topupsUsed,
    topupsLeft,
    maxSessions,
    sessionsLeft,
    totalPaidMins: t.totalPaidMins,
    maxTotalMins,
    addableMinsLeft,
    progressPct,
  };
}



/* ============================================================================
   6F. SMART STAY PLANNER, FREE-PERIOD BRIDGING & CARPARK COMPARISON ENGINE
   ============================================================================ */
export function computeStayEndMs(startMs, stayMode = "hours", durationHours = 4, customEndHHMM = "08:00") {
  const safeStart = Number.isFinite(startMs) ? startMs : Date.now();
  if (stayMode === "overnight") {
    const match = typeof customEndHHMM === "string" ? /^(\d{1,2}):(\d{2})$/.exec(customEndHHMM.trim()) : null;
    const targetH = match ? Math.max(0, Math.min(23, parseInt(match[1], 10))) : 8;
    const targetM = match ? Math.max(0, Math.min(59, parseInt(match[2], 10))) : 0;
    const targetMins = targetH * 60 + targetM;
    const hkt = getHktParts(safeStart);
    const addDays = hkt.minsOfDay < targetMins ? 0 : 1;
    const utcMs = Date.UTC(hkt.year, hkt.month - 1, hkt.day + addDays, targetH - 8, targetM, 0);
    // Guard against < 30 min edge case
    return utcMs - safeStart < 30 * 60000 ? utcMs + 86400000 : utcMs;
  }
  const hrs = Math.max(1, Math.min(12, Number(durationHours) || 4));
  return safeStart + Math.round(hrs * 3600000);
}

/**
 * Simulates parking at a specific meter bay from startMs to endMs under
 * official TD operating schedules and HKeMeter rules (1 initial + 1 remote top-up per bay).
 */
export function computeMeterStayPlan(bay, startMs, endMs) {
  const lpp = bay && Number.isFinite(bay.lpp) && bay.lpp > 0 ? bay.lpp : 120;
  const tu = bay && Number.isFinite(bay.tu) && bay.tu > 0 ? bay.tu : 15;
  const pu = bay && Number.isFinite(bay.pu) && bay.pu >= 0 ? bay.pu : 4.0;
  const op = (bay && bay.op) || "D";

  const totalMins = Math.max(15, Math.min(24 * 60, Math.round((endMs - startMs) / 60000)));
  const SLOT_MINS = 15;
  const slotCount = Math.ceil(totalMins / SLOT_MINS);

  let meteredMins = 0;
  let freeMins = 0;
  let hitsNoParking = false;
  let noParkingAtMs = null;
  let nextFreeStartMs = null;

  // Build contiguous status segments
  const segments = [];
  let curSeg = null;
  for (let i = 0; i < slotCount; i++) {
    const t0 = startMs + i * SLOT_MINS * 60000;
    const t1 = Math.min(endMs, t0 + SLOT_MINS * 60000);
    const dur = Math.max(1, Math.round((t1 - t0) / 60000));
    const status = evaluateOperatingStatus(op, t0);
    if (status === "metered") meteredMins += dur;
    else if (status === "free_offhours") {
      freeMins += dur;
      if (nextFreeStartMs === null && meteredMins > 0) {
        nextFreeStartMs = t0;
      }
    } else if (status === "no_parking") {
      hitsNoParking = true;
      if (noParkingAtMs === null) noParkingAtMs = t0;
    }

    if (curSeg && curSeg.status === status) {
      curSeg.endMs = t1;
      curSeg.mins += dur;
    } else {
      curSeg = { status, startMs: t0, endMs: t1, mins: dur };
      segments.push(curSeg);
    }
  }

  const steps = [];
  let totalCost = 0;
  let totalPaidMins = 0;
  let hopCount = 0;
  let sessionsOnBay = 0;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (seg.status === "free_offhours") {
      steps.push({
        atMs: seg.startMs,
        endMs: seg.endMs,
        action: "free",
        mins: seg.mins,
        cost: 0,
      });
      // Free period resets HKeMeter consecutive session cap for subsequent metered blocks
      sessionsOnBay = 0;
      continue;
    }
    if (seg.status === "no_parking") {
      steps.push({
        atMs: seg.startMs,
        endMs: seg.endMs,
        action: "no_parking",
        mins: seg.mins,
        cost: 0,
      });
      sessionsOnBay = 0;
      continue;
    }

    // Metered block: allocate HKeMeter sessions (1 initial + 1 remote top-up per bay)
    let cursor = seg.startMs;
    while (cursor < seg.endMs) {
      const remMins = Math.ceil((seg.endMs - cursor) / 60000);
      if (remMins <= 0) break;

      let action = "pay";
      if (sessionsOnBay >= 2) {
        hopCount += 1;
        sessionsOnBay = 0;
        action = "hop";
      } else if (sessionsOnBay === 1) {
        action = "topup";
      }

      const rawSession = Math.min(lpp, remMins);
      const billedMins = Math.min(lpp, Math.max(tu, Math.ceil(rawSession / tu) * tu));
      const cost = Number(((billedMins / tu) * pu).toFixed(2));
      const stepEnd = Math.min(seg.endMs, cursor + billedMins * 60000);

      steps.push({
        atMs: cursor,
        endMs: stepEnd,
        action,
        mins: billedMins,
        cost,
      });

      totalCost += cost;
      totalPaidMins += billedMins;
      sessionsOnBay += 1;
      cursor = stepEnd;
    }
  }

  const bridgesToFree =
    !hitsNoParking &&
    freeMins >= 60 &&
    (meteredMins === 0 || (nextFreeStartMs !== null && hopCount === 0));

  return {
    totalCost: Number(totalCost.toFixed(2)),
    totalPaidMins,
    meteredMins,
    freeMins,
    hopCount,
    hitsNoParking,
    noParkingAtMs,
    nextFreeStartMs,
    bridgesToFree,
    steps,
  };
}

/**
 * Normalizes DATA.GOV.HK TD carpark info + vacancy JSON payloads into compact objects.
 */
export function normalizeCarparksPayload(infoZh, infoEn, vacancyJson) {
  const zhList = (infoZh && Array.isArray(infoZh.results) && infoZh.results) || [];
  const enList = (infoEn && Array.isArray(infoEn.results) && infoEn.results) || [];
  const vacList = (vacancyJson && Array.isArray(vacancyJson.results) && vacancyJson.results) || [];

  const enById = new Map();
  for (let i = 0; i < enList.length; i++) {
    const item = enList[i];
    if (item && item.park_Id) enById.set(String(item.park_Id), item);
  }

  const vacById = new Map();
  for (let i = 0; i < vacList.length; i++) {
    const item = vacList[i];
    if (!item || !item.park_Id) continue;
    const pc = Array.isArray(item.privateCar) && item.privateCar[0] ? item.privateCar[0] : null;
    if (pc) {
      vacById.set(String(item.park_Id), {
        vacancy: Number.isFinite(Number(pc.vacancy)) ? Number(pc.vacancy) : -1,
        vacancyType: pc.vacancy_type || "A",
        lastUpdate: pc.lastupdate || "",
      });
    }
  }

  const baseList = zhList.length > 0 ? zhList : enList;
  const out = [];
  for (let i = 0; i < baseList.length; i++) {
    const row = baseList[i];
    if (!row || !row.park_Id) continue;
    const id = String(row.park_Id);
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < 22.1 || lat > 22.62 || lng < 113.78 || lng > 114.5) continue;

    const en = enById.get(id) || null;
    const vac = vacById.get(id) || null;
    const pcInfo = row.privateCar || (en && en.privateCar) || null;

    let hourlyRate = null;
    if (pcInfo && Array.isArray(pcInfo.hourlyCharges) && pcInfo.hourlyCharges.length > 0) {
      const prices = pcInfo.hourlyCharges
        .map((c) => Number(c && c.price))
        .filter((p) => Number.isFinite(p) && p > 0);
      if (prices.length > 0) hourlyRate = Math.min(...prices);
    }

    let nightParkRate = null;
    let nightParkWindow = "";
    if (pcInfo && Array.isArray(pcInfo.dayNightParks) && pcInfo.dayNightParks.length > 0) {
      const nights = pcInfo.dayNightParks.filter(
        (p) => p && String(p.type || "").toLowerCase().includes("night") && Number(p.price) > 0
      );
      if (nights.length > 0) {
        nights.sort((a, b) => Number(a.price) - Number(b.price));
        nightParkRate = Number(nights[0].price);
        if (nights[0].periodStart && nights[0].periodEnd) {
          nightParkWindow = `${nights[0].periodStart}–${nights[0].periodEnd}`;
        }
      }
    }

    out.push({
      id,
      nameTc: (zhList.length > 0 ? row.name : en && en.name) || row.name || "",
      nameEn: (en && en.name) || row.name || "",
      addressTc: (zhList.length > 0 ? row.displayAddress : "") || "",
      addressEn: (en && en.displayAddress) || row.displayAddress || "",
      districtTc: (zhList.length > 0 ? row.district : "") || "",
      districtEn: (en && en.district) || row.district || "",
      lat,
      lng,
      openingStatus: String(row.opening_status || "OPEN").toUpperCase(),
      vacancy: vac ? vac.vacancy : -1,
      lastUpdate: vac ? vac.lastUpdate : "",
      hourlyRate,
      nightParkRate,
      nightParkWindow,
    });
  }
  return out;
}

export function estimateCarparkStayCost(cp, startMs, endMs, stayMode = "hours") {
  if (!cp) return { known: false, totalCost: null, hourlyRate: null, usedNightPark: false };
  const hours = Math.max(1, Math.ceil((endMs - startMs) / 3600000));
  const hourly = Number.isFinite(cp.hourlyRate) && cp.hourlyRate > 0 ? cp.hourlyRate : null;
  const night = Number.isFinite(cp.nightParkRate) && cp.nightParkRate > 0 ? cp.nightParkRate : null;

  if (stayMode === "overnight" && night !== null) {
    if (hourly === null || night <= hourly * hours) {
      return { known: true, totalCost: night, hourlyRate: hourly, usedNightPark: true };
    }
  }
  if (hourly !== null) {
    return { known: true, totalCost: Math.round(hourly * hours), hourlyRate: hourly, usedNightPark: false };
  }
  return { known: false, totalCost: null, hourlyRate: null, usedNightPark: false };
}

/**
 * Generates Top-3 Smart Stay plans around (targetLat, targetLng):
 * Combines free-period bridging, HKeMeter 2h relay, and nearby hourly car parks.
 * Automatically boosts 2h meters, non-no-parking bays, and healthy turnover; excludes suspect sensors.
 */
export function generateSmartStayPlans(opts = {}) {
  const {
    targetLat,
    targetLng,
    startMs = Date.now(),
    endMs = startMs + 4 * 3600000,
    stayMode = "hours",
    maxWalkMeters = 400,
    vehicleType = "A",
    index,
    carparks = [],
    bayStats = null,
    waitWindow = 20,
    topupGrace = TOPUP_GRACE_MIN,
    lang = "zh",
  } = opts;

  if (!Number.isFinite(targetLat) || !Number.isFinite(targetLng)) {
    return { plans: [], meta: { candidateBays: 0, candidateCarparks: 0, startMs, endMs, durationMins: 0 } };
  }

  const hktNow = getHktParts(startMs);
  const cosLat = Math.max(0.2, Math.cos((targetLat * Math.PI) / 180));
  const latDelta = maxWalkMeters / 111320;
  const lngDelta = maxWalkMeters / (111320 * cosLat);

  const classifyOpts = {
    hktNow,
    waitWindow,
    topupGrace,
    index,
    bayStats,
    lang,
  };

  // 1. Gather candidate meter bays within maxWalkMeters, grouped by (street + lpp + op)
  const rawBays = index
    ? index.queryBBox(
        targetLat - latDelta,
        targetLat + latDelta,
        targetLng - lngDelta,
        targetLng + lngDelta,
        vehicleType || "ALL",
        "ALL"
      )
    : [];

  const streetGroups = new Map();
  let candidateBays = 0;

  for (let i = 0; i < rawBays.length; i++) {
    const bay = rawBays[i];
    if (vehicleType && vehicleType !== "ALL" && bay.vt !== vehicleType) continue;
    if (bay.meterStatus === "NU") continue;

    const distMeters = Math.round(haversineMeters(targetLat, targetLng, bay.lat, bay.lng));
    if (distMeters > maxWalkMeters) continue;

    const cls = classifyBay(bay, startMs, classifyOpts);
    // Exclude suspect sensors and currently no-parking bays
    if (cls.tier === "suspect" || cls.tier === "nopark") continue;
    candidateBays += 1;

    const stats = bayStats && bayStats[bay.id] ? summarizeBayStats(bayStats[bay.id], hktNow.dow, lang) : null;
    const turnoverPct = stats && Number.isFinite(stats.rate30) ? stats.rate30 : stats && Number.isFinite(stats.rate60) ? stats.rate60 : -1;

    const groupKey = `${bay.street || bay.id}|${bay.lpp}|${bay.op}`;
    const tierRank =
      cls.tier === "free" ? 0 : cls.tier === "offhours" ? 1 : cls.tier === "prime" ? 2 : cls.tier === "fresh" ? 3 : 4;

    let grp = streetGroups.get(groupKey);
    if (!grp) {
      grp = {
        groupKey,
        bestBay: bay,
        bestCls: cls,
        bestDist: distMeters,
        bestTierRank: tierRank,
        bestTurnover: turnoverPct,
        freeCount: 0,
        primeCount: 0,
        totalCount: 0,
      };
      streetGroups.set(groupKey, grp);
    }
    grp.totalCount += 1;
    if (cls.tier === "free") grp.freeCount += 1;
    else if (cls.tier === "prime") grp.primeCount += 1;

    const isBetterRep =
      tierRank < grp.bestTierRank ||
      (tierRank === grp.bestTierRank && distMeters < grp.bestDist) ||
      (tierRank === grp.bestTierRank && distMeters === grp.bestDist && turnoverPct > grp.bestTurnover);
    if (isBetterRep) {
      grp.bestBay = bay;
      grp.bestCls = cls;
      grp.bestDist = distMeters;
      grp.bestTierRank = tierRank;
      grp.bestTurnover = turnoverPct;
    }
  }

  const meterCandidates = [];
  for (const grp of streetGroups.values()) {
    const bay = grp.bestBay;
    const cls = grp.bestCls;
    const sim = computeMeterStayPlan(bay, startMs, endMs);

    // Ranking score (lower is better): cost + walk + hops + 2h bonus + no-parking penalty + availability + turnover
    let score = sim.totalCost * 1.0 + grp.bestDist * 0.12 + sim.hopCount * 28;
    if (bay.lpp >= 120) score -= 15;
    else if (bay.lpp === 60) score -= 4;
    else score += 12;

    if (sim.hitsNoParking) score += 180;
    if (cls.tier === "free") score -= 22;
    else if (cls.tier === "offhours") score -= 20;
    else if (cls.tier === "prime") score -= 12;
    else if (cls.tier === "fresh") score += 6;
    else score += 14;

    if (grp.freeCount >= 2) score -= 6;
    if (grp.bestTurnover >= 60) score -= 6;

    const kind = sim.bridgesToFree ? "bridge" : "relay";
    meterCandidates.push({
      id: `meter-${bay.id}`,
      type: "meter",
      kind, // "bridge" | "relay"
      score,
      priceKnown: true,
      totalCost: sim.totalCost,
      distMeters: grp.bestDist,
      walkMins: Math.max(1, Math.round(grp.bestDist / 75)),
      hopCount: sim.hopCount,
      hitsNoParking: sim.hitsNoParking,
      bridgesToFree: sim.bridgesToFree,
      freeMins: sim.freeMins,
      meteredMins: sim.meteredMins,
      nextFreeStartMs: sim.nextFreeStartMs,
      steps: sim.steps,
      bay,
      cls,
      freeCount: grp.freeCount,
      primeCount: grp.primeCount,
      totalCount: grp.totalCount,
      turnoverPct: grp.bestTurnover,
      lat: bay.lat,
      lng: bay.lng,
    });
  }

  meterCandidates.sort((a, b) => a.score - b.score || a.distMeters - b.distMeters);

  // 2. Evaluate nearby carparks within maxWalkMeters
  const carparkCandidates = [];
  for (let i = 0; i < carparks.length; i++) {
    const cp = carparks[i];
    if (!cp || cp.openingStatus === "CLOSED") continue;
    if (cp.vacancy === 0) continue; // Full
    const distMeters = Math.round(haversineMeters(targetLat, targetLng, cp.lat, cp.lng));
    if (distMeters > maxWalkMeters) continue;

    const est = estimateCarparkStayCost(cp, startMs, endMs, stayMode);
    // Priced carparks compete on cost + walk - 10 (no-hop convenience); unpriced always sort after priced
    const score = est.known
      ? est.totalCost * 1.0 + distMeters * 0.12 - 10 - (cp.vacancy > 10 ? 4 : 0)
      : 5000 + distMeters * 0.12 - (cp.vacancy > 0 ? 5 : 0);

    carparkCandidates.push({
      id: `cp-${cp.id}`,
      type: "carpark",
      kind: "carpark",
      score,
      priceKnown: est.known,
      totalCost: est.totalCost,
      hourlyRate: est.hourlyRate,
      usedNightPark: est.usedNightPark,
      distMeters,
      walkMins: Math.max(1, Math.round(distMeters / 75)),
      hopCount: 0,
      hitsNoParking: false,
      bridgesToFree: false,
      steps: [
        { atMs: startMs, endMs, action: "carpark_in", mins: Math.round((endMs - startMs) / 60000), cost: est.totalCost || 0 },
        { atMs: endMs, endMs, action: "leave", mins: 0, cost: 0 },
      ],
      carpark: cp,
      lat: cp.lat,
      lng: cp.lng,
    });
  }

  carparkCandidates.sort((a, b) => a.score - b.score || a.distMeters - b.distMeters);

  // 3. Pick diverse Top-3 (try to include best free-bridge, best meter relay, and best carpark comparison)
  const picked = [];
  const usedKeys = new Set();
  const tryPick = (cand) => {
    if (!cand || picked.length >= 3) return false;
    const dedup = cand.type === "meter" ? `M:${cand.bay.street}` : `C:${cand.carpark.id}`;
    if (usedKeys.has(dedup)) return false;
    usedKeys.add(dedup);
    picked.push(cand);
    return true;
  };

  const bestBridge = meterCandidates.find((c) => c.kind === "bridge");
  const bestRelay = meterCandidates.find((c) => c.kind === "relay" && (!bestBridge || c.bay.street !== bestBridge.bay.street));
  const bestCarpark = carparkCandidates[0] || null;

  tryPick(bestBridge);
  tryPick(bestRelay);
  tryPick(bestCarpark);

  // Fill remaining slots up to 3 from combined pool
  const pool = meterCandidates.concat(carparkCandidates).sort((a, b) => a.score - b.score);
  for (let i = 0; i < pool.length && picked.length < 3; i++) {
    tryPick(pool[i]);
  }

  // Final rank order: priced plans first by score, unpriced carparks after priced plans
  picked.sort((a, b) => {
    if (a.priceKnown !== b.priceKnown) return a.priceKnown ? -1 : 1;
    return a.score - b.score || a.distMeters - b.distMeters;
  });

  return {
    plans: picked,
    meta: {
      candidateBays,
      candidateCarparks: carparkCandidates.length,
      startMs,
      endMs,
      durationMins: Math.round((endMs - startMs) / 60000),
    },
  };
}

/**
 * 15-minute Bay-Hop Relay finder (triggered when top-ups left = 0 and <= 15m remaining).
 * Finds real free / due-soon meters within 200m (excluding suspect sensors) + nearby carpark fallbacks.
 */
export function findBayHopCandidates(originLat, originLng, excludeBayId, nowMs, opts = {}) {
  const {
    index,
    carparks = [],
    bayStats = null,
    vehicleType = "A",
    waitWindow = 20,
    topupGrace = TOPUP_GRACE_MIN,
    maxBayDist = 200,
    maxCarparkDist = 400,
    lang = "zh",
  } = opts;

  if (!Number.isFinite(originLat) || !Number.isFinite(originLng)) {
    return { bays: [], carparks: [] };
  }

  const bays = index
    ? findNearbyAlternatives(index, originLat, originLng, nowMs, {
        excludeBayId,
        vehicleType,
        maxRadiusMeters: maxBayDist,
        limit: 4,
        waitWindow,
        topupGrace,
        bayStats,
        lang,
      })
    : [];

  const cpMatches = [];
  for (let i = 0; i < carparks.length; i++) {
    const cp = carparks[i];
    if (!cp || cp.openingStatus === "CLOSED" || cp.vacancy === 0) continue;
    const distMeters = Math.round(haversineMeters(originLat, originLng, cp.lat, cp.lng));
    if (distMeters > maxCarparkDist) continue;
    cpMatches.push({
      carpark: cp,
      distMeters,
      walkMins: Math.max(1, Math.round(distMeters / 75)),
      hasPrice: Number.isFinite(cp.hourlyRate) && cp.hourlyRate > 0,
    });
  }
  cpMatches.sort((a, b) => {
    if (a.hasPrice !== b.hasPrice) return a.hasPrice ? -1 : 1;
    return a.distMeters - b.distMeters;
  });

  return {
    bays,
    carparks: cpMatches.slice(0, 2),
  };
}

export const REAL_HK_DEMO_CARPARKS = [
  {
    id: "demo-cwb-ts",
    nameTc: "時代廣場停車場",
    nameEn: "Times Square Car Park",
    addressTc: "銅鑼灣勿地臣街1號",
    addressEn: "1 Matheson Street, Causeway Bay",
    districtTc: "灣仔區",
    districtEn: "Wan Chai",
    lat: 22.27826,
    lng: 114.18219,
    openingStatus: "OPEN",
    vacancy: 28,
    lastUpdate: "",
    hourlyRate: 34,
    nightParkRate: 120,
    nightParkWindow: "22:00–08:00",
  },
  {
    id: "demo-cwb-lg1",
    nameTc: "利園一期停車場",
    nameEn: "Lee Garden One Car Park",
    addressTc: "銅鑼灣希慎道33號",
    addressEn: "33 Hysan Avenue, Causeway Bay",
    districtTc: "灣仔區",
    districtEn: "Wan Chai",
    lat: 22.27801,
    lng: 114.18478,
    openingStatus: "OPEN",
    vacancy: 14,
    lastUpdate: "",
    hourlyRate: 36,
    nightParkRate: null,
    nightParkWindow: "",
  },
  {
    id: "demo-hv-sports",
    nameTc: "跑馬地馬場公眾停車場",
    nameEn: "Happy Valley Racecourse Public Car Park",
    addressTc: "跑馬地黃泥涌道",
    addressEn: "Wong Nai Chung Road, Happy Valley",
    districtTc: "灣仔區",
    districtEn: "Wan Chai",
    lat: 22.27362,
    lng: 114.18355,
    openingStatus: "OPEN",
    vacancy: 42,
    lastUpdate: "",
    hourlyRate: null,
    nightParkRate: null,
    nightParkWindow: "",
  },
  {
    id: "demo-wc-morrison",
    nameTc: "摩理臣山道停車場",
    nameEn: "Morrison Hill Road Car Park",
    addressTc: "灣仔摩理臣山道",
    addressEn: "Morrison Hill Road, Wan Chai",
    districtTc: "灣仔區",
    districtEn: "Wan Chai",
    lat: 22.27688,
    lng: 114.17942,
    openingStatus: "OPEN",
    vacancy: 19,
    lastUpdate: "",
    hourlyRate: 28,
    nightParkRate: 95,
    nightParkWindow: "21:00–08:00",
  },
  {
    id: "demo-pfl-cp",
    nameTc: "薄扶林道公眾停車場",
    nameEn: "Pok Fu Lam Road Public Car Park",
    addressTc: "薄扶林沙宣道附近",
    addressEn: "Near Sassoon Road, Pok Fu Lam",
    districtTc: "南區",
    districtEn: "Southern",
    lat: 22.26865,
    lng: 114.13085,
    openingStatus: "OPEN",
    vacancy: 11,
    lastUpdate: "",
    hourlyRate: 22,
    nightParkRate: 80,
    nightParkWindow: "22:00–08:00",
  },
];

/* ============================================================================
   6G. SMART FUZZY PLACE SEARCH (HK LANDMARKS + CARPARKS + STREETS + BAYS)
   ============================================================================ */
export const HK_LANDMARKS = [
  // Hong Kong Island
  { tc: "銅鑼灣", en: "Causeway Bay", alias: "cwb sogo 崇光 希慎 hysan 時代廣場", subTc: "灣仔區", subEn: "Wan Chai", lat: 22.2800, lng: 114.1846 },
  { tc: "時代廣場", en: "Times Square", alias: "ts cwb 銅鑼灣 勿地臣街", subTc: "銅鑼灣", subEn: "Causeway Bay", lat: 22.2783, lng: 114.1822 },
  { tc: "崇光百貨 SOGO", en: "SOGO Causeway Bay", alias: "sogo cwb 銅鑼灣 軒尼詩道", subTc: "銅鑼灣", subEn: "Causeway Bay", lat: 22.2804, lng: 114.1845 },
  { tc: "利園", en: "Lee Garden", alias: "leegarden cwb 銅鑼灣 希慎道", subTc: "銅鑼灣", subEn: "Causeway Bay", lat: 22.2780, lng: 114.1848 },
  { tc: "跑馬地", en: "Happy Valley", alias: "hv 馬場 黃泥涌道 養和醫院", subTc: "灣仔區", subEn: "Wan Chai", lat: 22.2736, lng: 114.1842 },
  { tc: "養和醫院", en: "Hong Kong Sanatorium & Hospital", alias: "hksh hv 跑馬地 山村道", subTc: "跑馬地", subEn: "Happy Valley", lat: 22.2692, lng: 114.1831 },
  { tc: "灣仔", en: "Wan Chai", alias: "wc 會展 軒尼詩道 駱克道", subTc: "灣仔區", subEn: "Wan Chai", lat: 22.2775, lng: 114.1731 },
  { tc: "香港會議展覽中心", en: "HKCEC", alias: "會展 灣仔北 convention", subTc: "灣仔", subEn: "Wan Chai", lat: 22.2833, lng: 114.1731 },
  { tc: "金鐘太古廣場", en: "Pacific Place Admiralty", alias: "pp admiralty 金鐘", subTc: "金鐘", subEn: "Admiralty", lat: 22.2774, lng: 114.1653 },
  { tc: "中環", en: "Central", alias: "ifc 置地 蘭桂坊 lkf 皇后大道中", subTc: "中西區", subEn: "Central & Western", lat: 22.2819, lng: 114.1583 },
  { tc: "國際金融中心 IFC", en: "IFC Mall Central", alias: "ifc 中環 金融街", subTc: "中環", subEn: "Central", lat: 22.2855, lng: 114.1580 },
  { tc: "上環", en: "Sheung Wan", alias: "sw 信德 港澳碼頭", subTc: "中西區", subEn: "Central & Western", lat: 22.2864, lng: 114.1516 },
  { tc: "西環 / 堅尼地城", en: "Kennedy Town / Sai Wan", alias: "ktown ktc 西營盤 hku", subTc: "中西區", subEn: "Central & Western", lat: 22.2818, lng: 114.1286 },
  { tc: "香港大學 HKU", en: "University of Hong Kong", alias: "hku 港大 薄扶林", subTc: "西區", subEn: "Pok Fu Lam", lat: 22.2830, lng: 114.1371 },
  { tc: "瑪麗醫院", en: "Queen Mary Hospital", alias: "qmh 薄扶林 沙宣道 568", subTc: "薄扶林", subEn: "Pok Fu Lam", lat: 22.2704, lng: 114.1312 },
  { tc: "數碼港", en: "Cyberport", alias: "薄扶林 鋼綫灣", subTc: "南區", subEn: "Southern", lat: 22.2610, lng: 114.1304 },
  { tc: "香港仔", en: "Aberdeen", alias: "南區 鴨脷洲", subTc: "南區", subEn: "Southern", lat: 22.2479, lng: 114.1553 },
  { tc: "黃竹坑", en: "Wong Chuk Hang", alias: "wch 海洋公園 南朗山", subTc: "南區", subEn: "Southern", lat: 22.2481, lng: 114.1683 },
  { tc: "赤柱", en: "Stanley", alias: "赤柱廣場 赤柱市集", subTc: "南區", subEn: "Southern", lat: 22.2186, lng: 114.2116 },
  { tc: "天后", en: "Tin Hau", alias: "維園 興發街 電氣道", subTc: "東區", subEn: "Eastern", lat: 22.2827, lng: 114.1918 },
  { tc: "炮台山", en: "Fortress Hill", alias: "北角 油街", subTc: "東區", subEn: "Eastern", lat: 22.2882, lng: 114.1939 },
  { tc: "北角", en: "North Point", alias: "np 渣華道 英皇道", subTc: "東區", subEn: "Eastern", lat: 22.2910, lng: 114.2007 },
  { tc: "鰂魚涌 / 太古坊", en: "Quarry Bay / Taikoo Place", alias: "qb taikoo 英皇道", subTc: "東區", subEn: "Eastern", lat: 22.2880, lng: 114.2114 },
  { tc: "太古城中心", en: "Cityplaza Taikoo Shing", alias: "太古 taikoo", subTc: "東區", subEn: "Eastern", lat: 22.2862, lng: 114.2175 },
  { tc: "西灣河", en: "Sai Wan Ho", alias: "swh 太安樓 蘇豪東", subTc: "東區", subEn: "Eastern", lat: 22.2814, lng: 114.2223 },
  { tc: "筲箕灣", en: "Shau Kei Wan", alias: "skw 東大街", subTc: "東區", subEn: "Eastern", lat: 22.2791, lng: 114.2292 },
  { tc: "柴灣", en: "Chai Wan", alias: "cw 小西灣 東區醫院", subTc: "東區", subEn: "Eastern", lat: 22.2643, lng: 114.2371 },

  // Kowloon
  { tc: "尖沙咀", en: "Tsim Sha Tsui", alias: "tst k11 海港城 廣東道 彌敦道", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.2974, lng: 114.1722 },
  { tc: "海港城", en: "Harbour City", alias: "hc tst 尖沙咀 廣東道", subTc: "尖沙咀", subEn: "Tsim Sha Tsui", lat: 22.2953, lng: 114.1687 },
  { tc: "K11 MUSEA", en: "K11 MUSEA", alias: "k11 tst 尖沙咀 星光大道", subTc: "尖沙咀", subEn: "Tsim Sha Tsui", lat: 22.2943, lng: 114.1743 },
  { tc: "圓方 ELEMENTS", en: "ELEMENTS West Kowloon", alias: "elements 九龍站 西九", subTc: "西九龍", subEn: "West Kowloon", lat: 22.3048, lng: 114.1615 },
  { tc: "佐敦", en: "Jordan", alias: "伊利沙伯醫院 qeh 廟街", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3049, lng: 114.1717 },
  { tc: "油麻地", en: "Yau Ma Tei", alias: "ymt 廣華醫院 果欄", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3130, lng: 114.1707 },
  { tc: "旺角", en: "Mong Kok", alias: "mk 朗豪坊 波鞋街 西洋菜街", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3193, lng: 114.1694 },
  { tc: "朗豪坊", en: "Langham Place", alias: "mk 旺角 亞皆老街", subTc: "旺角", subEn: "Mong Kok", lat: 22.3182, lng: 114.1685 },
  { tc: "奧海城 / 大角咀", en: "Olympian City / Tai Kok Tsui", alias: "tkt 奧運 olympic", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3170, lng: 114.1620 },
  { tc: "太子", en: "Prince Edward", alias: "pe 花墟 彌敦道", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3245, lng: 114.1683 },
  { tc: "深水埗", en: "Sham Shui Po", alias: "ssp 黃金電腦 鴨寮街 西九龍中心", subTc: "深水埗區", subEn: "Sham Shui Po", lat: 22.3307, lng: 114.1622 },
  { tc: "長沙灣 / 荔枝角", en: "Cheung Sha Wan / Lai Chi Kok", alias: "csw lck d2 place", subTc: "深水埗區", subEn: "Sham Shui Po", lat: 22.3371, lng: 114.1483 },
  { tc: "美孚", en: "Mei Foo", alias: "美孚新邨 瑪嘉烈醫院", subTc: "深水埗區", subEn: "Sham Shui Po", lat: 22.3379, lng: 114.1376 },
  { tc: "又一城 / 九龍塘", en: "Festival Walk / Kowloon Tong", alias: "klt 城大 浸大", subTc: "九龍城區", subEn: "Kowloon City", lat: 22.3373, lng: 114.1746 },
  { tc: "紅磡", en: "Hung Hom", alias: "hh 黃埔 whampoa 理大 polyu", subTc: "九龍城區", subEn: "Kowloon City", lat: 22.3046, lng: 114.1869 },
  { tc: "土瓜灣", en: "To Kwa Wan", alias: "tkw 馬頭圍", subTc: "九龍城區", subEn: "Kowloon City", lat: 22.3175, lng: 114.1887 },
  { tc: "九龍城", en: "Kowloon City", alias: "klc 啟德 airside 宋皇臺", subTc: "九龍城區", subEn: "Kowloon City", lat: 22.3282, lng: 114.1897 },
  { tc: "啟德 AIRSIDE", en: "AIRSIDE Kai Tak", alias: "kaitak 啟德體育園", subTc: "九龍城區", subEn: "Kowloon City", lat: 22.3307, lng: 114.1984 },
  { tc: "黃大仙", en: "Wong Tai Sin", alias: "wts 黃大仙祠 鑽石山 荷里活廣場", subTc: "黃大仙區", subEn: "Wong Tai Sin", lat: 22.3418, lng: 114.1938 },
  { tc: "新蒲崗", en: "San Po Kong", alias: "spk mikiki 譽港灣", subTc: "黃大仙區", subEn: "Wong Tai Sin", lat: 22.3357, lng: 114.1981 },
  { tc: "九龍灣", en: "Kowloon Bay", alias: "klb 德福 megabox 淘大", subTc: "觀塘區", subEn: "Kwun Tong", lat: 22.3235, lng: 114.2139 },
  { tc: "觀塘 APM", en: "Kwun Tong / apm", alias: "kt apm 開源道 巧明街", subTc: "觀塘區", subEn: "Kwun Tong", lat: 22.3122, lng: 114.2254 },

  // New Territories
  { tc: "將軍澳", en: "Tseung Kwan O", alias: "tko 坑口 寶琳 康城 popcorn", subTc: "西貢區", subEn: "Sai Kung", lat: 22.3075, lng: 114.2598 },
  { tc: "西貢市中心", en: "Sai Kung Town", alias: "西貢碼頭", subTc: "西貢區", subEn: "Sai Kung", lat: 22.3814, lng: 114.2735 },
  { tc: "沙田新城市廣場", en: "New Town Plaza Sha Tin", alias: "st shatin 沙田", subTc: "沙田區", subEn: "Sha Tin", lat: 22.3816, lng: 114.1887 },
  { tc: "大圍圍方", en: "The Wai Tai Wai", alias: "tw 大圍", subTc: "沙田區", subEn: "Sha Tin", lat: 22.3728, lng: 114.1785 },
  { tc: "馬鞍山", en: "Ma On Shan", alias: "mos 新港城", subTc: "沙田區", subEn: "Sha Tin", lat: 22.4243, lng: 114.2323 },
  { tc: "科學園", en: "Hong Kong Science Park", alias: "hkstp 白石角", subTc: "沙田區", subEn: "Sha Tin", lat: 22.4268, lng: 114.2102 },
  { tc: "大埔", en: "Tai Po", alias: "tp 大埔超級城 太和", subTc: "大埔區", subEn: "Tai Po", lat: 22.4508, lng: 114.1688 },
  { tc: "粉嶺 / 上水", en: "Fanling / Sheung Shui", alias: "ss fl 上水廣場", subTc: "北區", subEn: "North", lat: 22.5011, lng: 114.1277 },
  { tc: "荃灣", en: "Tsuen Wan", alias: "tw 荃灣廣場 如心廣場 南豐紗廠", subTc: "荃灣區", subEn: "Tsuen Wan", lat: 22.3713, lng: 114.1141 },
  { tc: "葵芳新都會廣場", en: "Metroplaza Kwai Fong", alias: "kf 葵涌 葵興", subTc: "葵青區", subEn: "Kwai Tsing", lat: 22.3574, lng: 114.1273 },
  { tc: "青衣城", en: "Maritime Square Tsing Yi", alias: "ty 青衣", subTc: "葵青區", subEn: "Kwai Tsing", lat: 22.3585, lng: 114.1072 },
  { tc: "屯門市廣場", en: "Tuen Mun Town Plaza", alias: "tm 屯門 vcity", subTc: "屯門區", subEn: "Tuen Mun", lat: 22.3929, lng: 113.9765 },
  { tc: "元朗 YOHO", en: "Yuen Long / YOHO Mall", alias: "yl 元朗 良業街 朗屏", subTc: "元朗區", subEn: "Yuen Long", lat: 22.4445, lng: 114.0355 },
  { tc: "天水圍", en: "Tin Shui Wai", alias: "tsw 銀座 +woo", subTc: "元朗區", subEn: "Yuen Long", lat: 22.4573, lng: 114.0036 },
  { tc: "東涌東薈城", en: "Citygate Outlets Tung Chung", alias: "tc 東涌 機場 airport", subTc: "離島區", subEn: "Islands", lat: 22.2896, lng: 113.9409 },

  // Major HK Commercial & Dining Streets (often no meters directly on road — maps to nearby side-street meters)
  { tc: "教育路", en: "Kau Yuk Road", alias: "元朗教育路 千色匯 嘉城廣場 安康路 馬田路", subTc: "元朗", subEn: "Yuen Long", lat: 22.4430, lng: 114.0265 },
  { tc: "大棠路", en: "Tai Tong Road", alias: "元朗大棠路 紅棉圍 金祥坊", subTc: "元朗", subEn: "Yuen Long", lat: 22.4416, lng: 114.0289 },
  { tc: "又新街", en: "Yau San Street", alias: "元朗又新街 食街 建業街", subTc: "元朗", subEn: "Yuen Long", lat: 22.4426, lng: 114.0315 },
  { tc: "合益路", en: "Hop Yick Road", alias: "元朗合益路 合益廣場", subTc: "元朗", subEn: "Yuen Long", lat: 22.4422, lng: 114.0306 },
  { tc: "青山公路元朗段", en: "Castle Peak Road - Yuen Long", alias: "元朗大馬路 大馬路", subTc: "元朗", subEn: "Yuen Long", lat: 22.4446, lng: 114.0278 },
  { tc: "彌敦道", en: "Nathan Road", alias: "尖沙咀 佐敦 油麻地 旺角 太子", subTc: "油尖旺區", subEn: "Yau Tsim Mong", lat: 22.3082, lng: 114.1714 },
  { tc: "廣東道", en: "Canton Road", alias: "尖沙咀 海港城", subTc: "尖沙咀", subEn: "Tsim Sha Tsui", lat: 22.2977, lng: 114.1689 },
  { tc: "亞皆老街", en: "Argyle Street", alias: "旺角 朗豪坊", subTc: "旺角", subEn: "Mong Kok", lat: 22.3193, lng: 114.1704 },
  { tc: "西洋菜南街", en: "Sai Yeung Choi Street South", alias: "旺角 菜街", subTc: "旺角", subEn: "Mong Kok", lat: 22.3186, lng: 114.1701 },
  { tc: "軒尼詩道", en: "Hennessy Road", alias: "灣仔 銅鑼灣 sogo", subTc: "灣仔區", subEn: "Wan Chai", lat: 22.2788, lng: 114.1795 },
  { tc: "怡和街", en: "Yee Wo Street", alias: "銅鑼灣 崇光", subTc: "銅鑼灣", subEn: "Causeway Bay", lat: 22.2797, lng: 114.1858 },
  { tc: "皇后大道中", en: "Queen's Road Central", alias: "中環 置地", subTc: "中環", subEn: "Central", lat: 22.2825, lng: 114.1563 },
  { tc: "德輔道中", en: "Des Voeux Road Central", alias: "中環 上環", subTc: "中環", subEn: "Central", lat: 22.2836, lng: 114.1570 },
  { tc: "英皇道", en: "King's Road", alias: "北角 炮台山 鰂魚涌 太古", subTc: "東區", subEn: "Eastern", lat: 22.2909, lng: 114.2008 },
  { tc: "開源道", en: "Hoi Yuen Road", alias: "觀塘 工業區 apm", subTc: "觀塘", subEn: "Kwun Tong", lat: 22.3106, lng: 114.2256 },
];

const SIMP_TO_TRAD_MAP = {
  湾: "灣", 铜: "銅", 锣: "鑼", 马: "馬", 观: "觀", 场: "場", 广: "廣", 医: "醫",
  东: "東", 龙: "龍", 岛: "島", 乐: "樂", 华: "華", 宝: "寶", 丰: "豐", 汇: "匯",
  阳: "陽", 云: "雲", 车: "車", 门: "門", 围: "圍", 区: "區", 时: "時", 丽: "麗",
  玛: "瑪", 兰: "蘭", 桂: "桂", 环: "環", 钟: "鐘", 仔: "仔", 逻: "邏",
  荟: "薈", 涌: "涌", 湧: "涌", 岗: "崗", 启: "啟", 德: "德", 业: "業", 街: "街", 道: "道",
  厦: "廈", 馆: "館", 园: "園", 庙: "廟", 桥: "橋", 头: "頭", 渔: "漁", 鱼: "魚",
  裡: "里", 台: "臺", 邨: "村", 勘: "磡",
};

const ABBREV_MAP = {
  rd: "road",
  st: "street",
  ave: "avenue",
  av: "avenue",
  sq: "square",
  ctr: "centre",
  cnt: "centre",
  hosp: "hospital",
  stn: "station",
  plz: "plaza",
  bldg: "building",
  est: "estate",
  gdns: "gardens",
  gdn: "garden",
  mkt: "market",
  pk: "park",
  ln: "lane",
};

export function normalizeSearchText(raw) {
  if (!raw) return "";
  let s = String(raw).toLowerCase().trim();
  let mapped = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    mapped += SIMP_TO_TRAD_MAP[ch] || ch;
  }
  const cleaned = mapped.replace(/[-_.,/()'"·・]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const parts = cleaned.split(" ");
  for (let i = 0; i < parts.length; i++) {
    if (ABBREV_MAP[parts[i]]) parts[i] = ABBREV_MAP[parts[i]];
  }
  return parts.join(" ");
}

function isOneEditAway(a, b) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1 || la < 3 || lb < 3) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      diffs++;
      if (diffs > 1) return false;
      if (la > lb) i++;
      else if (lb > la) j++;
      else {
        i++;
        j++;
      }
    }
  }
  return true;
}

function scoreFuzzyTarget(qNorm, qCompact, tokens, targetNorm) {
  if (!targetNorm) return 0;
  if (targetNorm === qNorm) return 100;
  if (targetNorm.startsWith(qNorm)) return 90;
  if (targetNorm.includes(qNorm)) return 78;

  const tCompact = targetNorm.replace(/\s+/g, "");
  if (qCompact.length >= 2 && tCompact.includes(qCompact)) return 74;

  if (tokens.length > 1) {
    let matched = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (targetNorm.includes(tokens[i])) matched++;
    }
    if (matched === tokens.length) return 70;
    if (matched > 0 && matched >= tokens.length - 1) return 42;
  }

  // Typo / Cantonese homophone tolerance (1 edit distance) on Latin OR CJK words >= 3 chars
  const targetWords = targetNorm.split(" ");
  if (tokens.length === 1 && qCompact.length >= 3) {
    for (let w = 0; w < targetWords.length; w++) {
      const tw = targetWords[w];
      if (isOneEditAway(qCompact, tw)) return 62;
    }
  }

  // CJK partial / homophone overlap (e.g. 樂富國徑 -> 羅富國徑, 黃泥湧道 -> 黃泥涌道)
  if (qCompact.length >= 3 && /[\u4e00-\u9fff]/.test(qCompact)) {
    let bestCjk = 0;
    for (let w = 0; w < targetWords.length; w++) {
      const tw = targetWords[w];
      if (tw.length < 3 || !/[\u4e00-\u9fff]/.test(tw)) continue;
      let hitChars = 0;
      for (let i = 0; i < qCompact.length; i++) {
        if (tw.indexOf(qCompact[i]) !== -1) hitChars++;
      }
      if (hitChars < qCompact.length - 1) continue;
      // Require at least one matching 2-char bigram to prevent unrelated street noise
      let hasBigram = false;
      for (let i = 0; i < qCompact.length - 1; i++) {
        if (tw.indexOf(qCompact.slice(i, i + 2)) !== -1) {
          hasBigram = true;
          break;
        }
      }
      if (hasBigram) {
        const ratio = hitChars / Math.max(qCompact.length, tw.length);
        if (ratio >= 0.6) {
          const sc = Math.round(50 + ratio * 15);
          if (sc > bestCjk) bestCjk = sc;
        }
      }
    }
    if (bestCjk > 0) return bestCjk;
  }
  return 0;
}

/**
 * Ultra-fast (<1ms) fuzzy multi-source search across:
 * Bay/Pole IDs, HK Landmarks/MTR/Abbreviations, 576 Carparks, Meter Streets & Districts.
 */
export function searchPlacesFuzzy(rawQuery, opts = {}) {
  const { index = null, carparks = [], hkStreets = [], limit = 6 } = opts;
  const qRaw = String(rawQuery || "").trim();
  if (!qRaw) return [];

  const qUpper = qRaw.toUpperCase();
  const qNorm = normalizeSearchText(qRaw);
  if (!qNorm) return [];
  const qCompact = qNorm.replace(/\s+/g, "");
  const tokens = qNorm.split(" ").filter(Boolean);

  const candidates = [];

  // 1. Exact / Prefix Bay & Pole IDs
  if (index) {
    const exactBay = index.byId.get(qUpper);
    if (exactBay) {
      candidates.push({
        type: "bay",
        score: 120,
        titleTc: `錶位 ${exactBay.id} · ${exactBay.streetTc || formatTitleCase(exactBay.street)}`,
        titleEn: `Bay ${exactBay.id} · ${formatTitleCase(exactBay.street)}`,
        subTc: exactBay.subDistrictTc || exactBay.districtTc || "",
        subEn: exactBay.subDistrict || exactBay.district || "",
        lat: exactBay.lat,
        lng: exactBay.lng,
        bay: exactBay,
      });
    }
    const poleBays = index.byPole.get(qUpper);
    if (poleBays && poleBays.length > 0 && !exactBay) {
      const b = poleBays[0];
      candidates.push({
        type: "pole",
        score: 115,
        titleTc: `${qUpper} 號柱 · ${b.streetTc || formatTitleCase(b.street)}`,
        titleEn: `Pole ${qUpper} · ${formatTitleCase(b.street)}`,
        subTc: `${poleBays.length} 個錶位`,
        subEn: `${poleBays.length} bays`,
        lat: b.lat,
        lng: b.lng,
        bay: b,
      });
    }
    if (/^[0-9]{2,5}[A-Z]?$/.test(qUpper) && !exactBay && (!poleBays || poleBays.length === 0)) {
      let prefCount = 0;
      for (const [idKey, bay] of index.byId) {
        if (idKey.startsWith(qUpper)) {
          candidates.push({
            type: "bay",
            score: 96,
            titleTc: `錶位 ${bay.id} · ${bay.streetTc || formatTitleCase(bay.street)}`,
            titleEn: `Bay ${bay.id} · ${formatTitleCase(bay.street)}`,
            subTc: bay.subDistrictTc || bay.districtTc || "",
            subEn: bay.subDistrict || bay.district || "",
            lat: bay.lat,
            lng: bay.lng,
            bay,
          });
          if (++prefCount >= 3) break;
        }
      }
    }
  }

  // 2. Built-in HK Landmarks, MTR Stations & Abbreviations
  for (let i = 0; i < HK_LANDMARKS.length; i++) {
    const lm = HK_LANDMARKS[i];
    const hay = lm._hay || (lm._hay = normalizeSearchText(`${lm.tc} ${lm.en} ${lm.alias || ""} ${lm.subTc} ${lm.subEn}`));
    const sc = scoreFuzzyTarget(qNorm, qCompact, tokens, hay);
    if (sc >= 42) {
      candidates.push({
        type: "landmark",
        score: sc + 8,
        titleTc: lm.tc,
        titleEn: lm.en,
        subTc: lm.subTc,
        subEn: lm.subEn,
        lat: lm.lat,
        lng: lm.lng,
      });
    }
  }

  // 3. TD 576 Carparks (covers major malls, towers, estates across HK)
  for (let i = 0; i < carparks.length; i++) {
    const cp = carparks[i];
    if (!cp || !Number.isFinite(cp.lat)) continue;
    const hay = cp._hay || (cp._hay = normalizeSearchText(`${cp.nameTc || ""} ${cp.nameEn || ""} ${cp.addressTc || ""} ${cp.addressEn || ""} ${cp.districtTc || ""}`));
    const sc = scoreFuzzyTarget(qNorm, qCompact, tokens, hay);
    if (sc >= 48) {
      candidates.push({
        type: "carpark",
        score: sc + 4,
        titleTc: cp.nameTc || cp.nameEn,
        titleEn: cp.nameEn || cp.nameTc,
        subTc: cp.addressTc || cp.districtTc || "",
        subEn: cp.addressEn || cp.districtEn || "",
        lat: cp.lat,
        lng: cp.lng,
        carpark: cp,
      });
    }
  }

  // 4. Meter Streets & Sub-districts
  if (index) {
    for (const [, entry] of index.streetBuckets) {
      const hay = entry._hay || (entry._hay = normalizeSearchText(`${entry.streetTc || ""} ${entry.street || ""}`));
      const sc = scoreFuzzyTarget(qNorm, qCompact, tokens, hay);
      if (sc >= 48) {
        candidates.push({
          type: "street",
          score: sc + 2,
          titleTc: entry.streetTc || formatTitleCase(entry.street),
          titleEn: formatTitleCase(entry.street),
          subTc: entry.bay.subDistrictTc || entry.bay.districtTc || "",
          subEn: entry.bay.subDistrict || entry.bay.district || "",
          lat: entry.bay.lat,
          lng: entry.bay.lng,
          bay: entry.bay,
        });
      }
    }
    for (const [, entry] of index.areaBuckets) {
      const hay = entry._hay || (entry._hay = normalizeSearchText(`${entry.areaTc || ""} ${entry.area || ""} ${entry.districtTc || ""}`));
      const sc = scoreFuzzyTarget(qNorm, qCompact, tokens, hay);
      if (sc >= 50) {
        candidates.push({
          type: "area",
          score: sc,
          titleTc: entry.areaTc || formatTitleCase(entry.area),
          titleEn: formatTitleCase(entry.area),
          subTc: entry.districtTc || "",
          subEn: entry.bay.district || "",
          lat: entry.bay.lat,
          lng: entry.bay.lng,
          bay: entry.bay,
        });
      }
    }
  }

  // 5. Full-HK Metered Streets Directory (1,001 streets across all 18 districts)
  if (Array.isArray(hkStreets) && hkStreets.length > 0) {
    for (let i = 0; i < hkStreets.length; i++) {
      const row = hkStreets[i];
      if (!row || row.length < 6) continue;
      const tc = row[0] || "";
      const en = row[1] || "";
      const subTc = row[2] || "";
      const subEn = row[3] || "";
      const lat = row[4];
      const lng = row[5];
      const n = row[6] || 0;
      const hay = row[7] || (row[7] = normalizeSearchText(`${tc} ${en} ${subTc}`));
      const sc = scoreFuzzyTarget(qNorm, qCompact, tokens, hay);
      if (sc >= 48) {
        candidates.push({
          type: "street",
          score: sc + 2,
          titleTc: tc || en,
          titleEn: en || tc,
          subTc: subTc ? `${subTc} · ${n} 個咪錶` : `${n} 個咪錶`,
          subEn: subEn ? `${subEn} · ${n} meters` : `${n} meters`,
          lat,
          lng,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  // Deduplicate similar titles
  const out = [];
  const seen = new Set();
  for (let i = 0; i < candidates.length && out.length < limit; i++) {
    const c = candidates[i];
    const key = `${c.type}:${normalizeSearchText(c.titleTc)}:${c.lat.toFixed(3)},${c.lng.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * Determines whether a search result is a direct/exact match for rawQuery.
 * Exact Bay ID, Pole ID, or exact normalized TC/EN title returns true;
 * typos, homophones (e.g. 樂富國徑 -> 羅富國徑), abbreviations, or partial hits return false.
 */
export function isExactSearchMatch(rawQuery, item) {
  if (!item) return false;
  const qRaw = String(rawQuery || "").trim();
  if (!qRaw) return false;
  const qUpper = qRaw.toUpperCase();
  if (item.type === "bay" && item.bay && String(item.bay.id || "").toUpperCase() === qUpper) {
    return true;
  }
  if (item.type === "pole" && item.bay && String(item.bay.pole || "").toUpperCase() === qUpper) {
    return true;
  }
  const qNorm = normalizeSearchText(qRaw);
  if (!qNorm) return false;
  const tcNorm = normalizeSearchText(item.titleTc || "");
  const enNorm = normalizeSearchText(item.titleEn || "");
  return (tcNorm && tcNorm === qNorm) || (enNorm && enNorm === qNorm);
}

/**
 * Enriches fuzzy search candidates with distance/ETA from origin and nearby metered side-streets
 * so the disambiguation mini-map modal lets drivers compare & confirm before jumping.
 */
export function buildSearchDisambiguation(rawQuery, candidates, opts = {}) {
  const {
    originLat = null,
    originLng = null,
    hkStreets = [],
    carparks = [],
    limit = 6,
  } = opts;
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) {
    return { needsModal: false, isExact: false, hasNearbyOption: false, candidates: [] };
  }

  const top = list[0];
  const isExact = isExactSearchMatch(rawQuery, top);
  const isBayOrPoleExact = isExact && (top.type === "bay" || top.type === "pole");
  const hasOrigin = Number.isFinite(originLat) && Number.isFinite(originLng);

  const enriched = [];
  const seen = new Set();

  const pushUnique = (item, matchReason) => {
    if (!item || !Number.isFinite(item.lat) || !Number.isFinite(item.lng)) return false;
    const key = `${item.type}:${normalizeSearchText(item.titleTc || item.titleEn || "")}:${item.lat.toFixed(3)},${item.lng.toFixed(3)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const distMeters = hasOrigin
      ? Math.round(haversineMeters(originLat, originLng, item.lat, item.lng))
      : null;
    enriched.push({
      ...item,
      matchReason,
      distMeters,
      walkMins: distMeters !== null ? Math.max(1, Math.round(distMeters / 75)) : null,
      driveMins: distMeters !== null ? Math.max(1, Math.round(distMeters / 400)) : null,
    });
    return true;
  };

  // Reserve room when top is a road/landmark so nearby carparks & side streets always appear
  const primaryCap =
    !isBayOrPoleExact && (top.type === "street" || top.type === "landmark" || top.type === "area")
      ? Math.min(2, limit)
      : limit;

  for (let i = 0; i < list.length && enriched.length < primaryCap; i++) {
    const c = list[i];
    const reason = isExactSearchMatch(rawQuery, c) ? "exact" : "fuzzy";
    pushUnique(c, reason);
  }

  let hasNearbyOption = false;

  // For a road/landmark search, always offer up to 2 nearby open car parks within 600m
  if (
    !isBayOrPoleExact &&
    (top.type === "street" || top.type === "landmark" || top.type === "area") &&
    Array.isArray(carparks) &&
    carparks.length > 0 &&
    enriched.length < limit
  ) {
    const nearCps = [];
    for (let i = 0; i < carparks.length; i++) {
      const cp = carparks[i];
      if (!cp || cp.openingStatus === "CLOSED") continue;
      if (!Number.isFinite(cp.lat) || !Number.isFinite(cp.lng)) continue;
      const d = haversineMeters(top.lat, top.lng, cp.lat, cp.lng);
      if (d <= 600) {
        nearCps.push({ cp, d: Math.round(d) });
      }
    }
    nearCps.sort((a, b) => a.d - b.d);
    for (let i = 0; i < Math.min(2, nearCps.length) && enriched.length < limit; i++) {
      const { cp, d } = nearCps[i];
      const vacTc = cp.vacancy > 0 ? `空位 ${cp.vacancy}` : cp.vacancy === 0 ? "已滿" : "空位未提供";
      const vacEn = cp.vacancy > 0 ? `${cp.vacancy} free` : cp.vacancy === 0 ? "Full" : "Vacancy N/A";
      const rateTc = cp.hourlyRate > 0 ? ` · $${cp.hourlyRate}/小時` : "";
      const rateEn = cp.hourlyRate > 0 ? ` · $${cp.hourlyRate}/hr` : "";
      const added = pushUnique(
        {
          type: "carpark",
          score: 65 - i,
          titleTc: cp.nameTc || cp.nameEn,
          titleEn: cp.nameEn || cp.nameTc,
          subTc: `距目標 ${d}m · ${vacTc}${rateTc}`,
          subEn: `${d}m away · ${vacEn}${rateEn}`,
          lat: cp.lat,
          lng: cp.lng,
          carpark: cp,
        },
        "nearby_carpark"
      );
      if (added) hasNearbyOption = true;
    }
  }

  // If top match is a landmark/commercial road (often no meters directly on it, e.g. 教育路),
  // append closest metered side streets within 450m from hkStreets so user can pick a meter street directly.
  if (
    top &&
    top.type === "landmark" &&
    Array.isArray(hkStreets) &&
    hkStreets.length > 0 &&
    enriched.length < limit
  ) {
    const nearby = [];
    for (let i = 0; i < hkStreets.length; i++) {
      const row = hkStreets[i];
      if (!row || row.length < 6) continue;
      const d = haversineMeters(top.lat, top.lng, row[4], row[5]);
      if (d <= 450) {
        nearby.push({ row, d: Math.round(d) });
      }
    }
    nearby.sort((a, b) => a.d - b.d);
    for (let i = 0; i < nearby.length && enriched.length < limit; i++) {
      const { row, d } = nearby[i];
      const n = row[6] || 0;
      const added = pushUnique(
        {
          type: "street",
          score: 60 - i,
          titleTc: row[0] || row[1],
          titleEn: row[1] || row[0],
          subTc: `${row[2] || ""} · ${n} 個咪錶（距目標 ${d}m）`.replace(/^ · /, ""),
          subEn: `${row[3] || ""} · ${n} meters (${d}m away)`.replace(/^ · /, ""),
          lat: row[4],
          lng: row[5],
        },
        "nearby_meter"
      );
      if (added) hasNearbyOption = true;
    }
  }

  // Fill any remaining slots from original candidate list
  for (let i = primaryCap; i < list.length && enriched.length < limit; i++) {
    const c = list[i];
    const reason = isExactSearchMatch(rawQuery, c) ? "exact" : "fuzzy";
    pushUnique(c, reason);
  }

  const needsModal =
    !isBayOrPoleExact &&
    (!isExact || hasNearbyOption || (list.length > 1 && list[1].score >= 85));

  return {
    needsModal,
    isExact,
    hasNearbyOption,
    candidates: enriched,
  };
}

/* ============================================================================
   7. MULTI-ZOOM AGGREGATION (STREET LEVEL Z15-16 & DISTRICT LEVEL Z12-14)
   ============================================================================ */
export function aggregateGroups(classifiedItems, mode = "street") {
  const groups = new Map();
  for (let i = 0, len = classifiedItems.length; i < len; i++) {
    const { bay, cls } = classifiedItems[i];
    const key =
      mode === "district"
        ? bay.subDistrict || bay.district || bay.street || "HK"
        : bay.street || "UNKNOWN";
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        name: mode === "district" ? (bay.subDistrict || bay.district || bay.street || "HK") : (bay.street || "UNKNOWN"),
        nameTc: mode === "district" ? (bay.subDistrictTc || bay.districtTc || bay.streetTc || "") : (bay.streetTc || ""),
        latSum: 0,
        lngSum: 0,
        minLat: bay.lat,
        maxLat: bay.lat,
        minLng: bay.lng,
        maxLng: bay.lng,
        count: 0,
        free: 0,
        prime: 0,
      };
      groups.set(key, g);
    }
    g.latSum += bay.lat;
    g.lngSum += bay.lng;
    if (bay.lat < g.minLat) g.minLat = bay.lat;
    if (bay.lat > g.maxLat) g.maxLat = bay.lat;
    if (bay.lng < g.minLng) g.minLng = bay.lng;
    if (bay.lng > g.maxLng) g.maxLng = bay.lng;
    g.count += 1;
    if (cls.tier === "free") g.free += 1;
    else if (cls.tier === "prime") g.prime += 1;
  }

  const out = [];
  for (const g of groups.values()) {
    g.lat = g.latSum / g.count;
    g.lng = g.lngSum / g.count;
    out.push(g);
  }
  // Prioritize groups with Free bays, then Prime bays, then total bay count
  out.sort((a, b) => (b.free - a.free) || (b.prime - a.prime) || (b.count - a.count));
  return out;
}

/* ============================================================================
   8. REAL HONG KONG DEMO BAYS (DATA.GOV.HK — POKFULAM / HAPPY VALLEY / CWB)
   ============================================================================ */
export const REAL_HK_BAYS = [
  // Northcote Close / Sassoon Road, Pokfulam (Pole 568 — 2h Private Car)
  { id: "568A", pole: "568", district: "Southern", districtTc: "南區", subDistrict: "Pok Fu Lam", subDistrictTc: "薄扶林", street: "NORTHCOTE CLOSE", streetTc: "羅富國徑", section: "SASSOON ROAD", sectionTc: "沙宣道", lat: 22.268127, lng: 114.130163, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 150 } },
  { id: "568B", pole: "568", district: "Southern", districtTc: "南區", subDistrict: "Pok Fu Lam", subDistrictTc: "薄扶林", street: "NORTHCOTE CLOSE", streetTc: "羅富國徑", section: "SASSOON ROAD", sectionTc: "沙宣道", lat: 22.268137, lng: 114.130211, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 103 } },

  // Wong Nai Chung Road (Happy Valley Racecourse — 2h & 30m Private Car)
  { id: "2728B", pole: "2728", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274467, lng: 114.183287, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 4 } },
  { id: "2729A", pole: "2729", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274418, lng: 114.183312, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 108 } },
  { id: "2729B", pole: "2729", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274377, lng: 114.183331, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 116 } },
  { id: "2730A", pole: "2730", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274324, lng: 114.183356, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 28 } },
  { id: "2730B", pole: "2730", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274283, lng: 114.183375, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 162 } },
  { id: "2731A", pole: "2731", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274233, lng: 114.183398, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 2160 } },
  { id: "2731B", pole: "2731", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274190, lng: 114.183419, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 85 } },
  { id: "2732A", pole: "2732", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274141, lng: 114.183444, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 860 } },
  { id: "2733A", pole: "2733", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274118, lng: 114.183361, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 22 } },
  { id: "2733B", pole: "2733", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "WONG NAI CHUNG ROAD", streetTc: "黃泥涌道", section: "HAPPY VALLEY RACECOURSE", sectionTc: "跑馬地馬場", lat: 22.274138, lng: 114.183351, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 7 } },

  // Ventris Road (1h Private Car bays)
  { id: "2946B", pole: "2946", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "PIONEER TOWER", sectionTc: "先導大樓", lat: 22.272078, lng: 114.185179, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 6 } },
  { id: "2947B", pole: "2947", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271705, lng: 114.185193, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 49 } },
  { id: "2948A", pole: "2948", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271653, lng: 114.185201, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 55 } },
  { id: "2948B", pole: "2948", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271611, lng: 114.185207, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 18 } },
  { id: "2949A", pole: "2949", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271545, lng: 114.185216, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 95 } },
  { id: "2949B", pole: "2949", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271500, lng: 114.185221, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 1 } },
  { id: "2950A", pole: "2950", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271441, lng: 114.185229, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 34 } },
  { id: "2950B", pole: "2950", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "VENTRIS ROAD", streetTc: "雲地利道", section: "BLUE POOL ROAD", sectionTc: "藍塘道", lat: 22.271392, lng: 114.185234, vt: "A", lpp: 60, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 780 } },

  // Min Fat Street & Yuen Yuen Street (Happy Valley — 30m)
  { id: "2751A", pole: "2751", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "MIN FAT STREET", streetTc: "綿發街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.268900, lng: 114.186357, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 3 } },
  { id: "2753A", pole: "2753", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "MIN FAT STREET", streetTc: "綿發街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.268935, lng: 114.186428, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 25 } },
  { id: "2754A", pole: "2754", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "MIN FAT STREET", streetTc: "綿發街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.268985, lng: 114.186521, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 9 } },
  { id: "2755A", pole: "2755", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "MIN FAT STREET", streetTc: "綿發街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.268863, lng: 114.186413, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 62 } },
  { id: "2752A", pole: "2752", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "YUEN YUEN STREET", streetTc: "源遠街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.269286, lng: 114.186055, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 19 } },
  { id: "2752B", pole: "2752", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "YUEN YUEN STREET", streetTc: "源遠街", section: "SING WOO ROAD", sectionTc: "成和道", lat: 22.269246, lng: 114.186024, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 8 } },

  // Cheong Ming Street (Happy Valley — 2h)
  { id: "2758A", pole: "2758", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "CHEONG MING STREET", streetTc: "昌明街", section: "HIP WO LANE", sectionTc: "協和里", lat: 22.268503, lng: 114.186641, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 112 } },
  { id: "2758B", pole: "2758", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "CHEONG MING STREET", streetTc: "昌明街", section: "HIP WO LANE", sectionTc: "協和里", lat: 22.268480, lng: 114.186599, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 42 } },
  { id: "2759A", pole: "2759", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "CHEONG MING STREET", streetTc: "昌明街", section: "HIP WO LANE", sectionTc: "協和里", lat: 22.268529, lng: 114.186691, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 14 } },
  { id: "2760B", pole: "2760", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "CHEONG MING STREET", streetTc: "昌明街", section: "HIP WO LANE", sectionTc: "協和里", lat: 22.268581, lng: 114.186788, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 185 } },
  { id: "2764A", pole: "2764", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Happy Valley", subDistrictTc: "跑馬地", street: "SHING PING STREET", streetTc: "昇平街", section: "HIP WO LANE", sectionTc: "協和里", lat: 22.268080, lng: 114.186840, vt: "A", lpp: 120, op: "N", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 50, meterStatus: "N" } },

  // Lockhart Road & Jaffe Road (Causeway Bay / Wan Chai — 30m)
  { id: "1334A", pole: "1334", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "LOCKHART ROAD", streetTc: "駱克道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.279616, lng: 114.180349, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 2 } },
  { id: "1334B", pole: "1334", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "LOCKHART ROAD", streetTc: "駱克道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.279632, lng: 114.180389, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 26 } },
  { id: "1335A", pole: "1335", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "LOCKHART ROAD", streetTc: "駱克道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.279656, lng: 114.180451, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 11 } },
  { id: "1336A", pole: "1336", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "LOCKHART ROAD", streetTc: "駱克道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.279694, lng: 114.180558, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 58 } },
  { id: "1337A", pole: "1337", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "LOCKHART ROAD", streetTc: "駱克道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.279573, lng: 114.180250, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 20, meterStatus: "NU" } },

  { id: "2150A", pole: "2150", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "JAFFE ROAD", streetTc: "謝斐道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.280042, lng: 114.180018, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 24 } },
  { id: "2164A", pole: "2164", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "JAFFE ROAD", streetTc: "謝斐道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.280184, lng: 114.180244, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 5 } },
  { id: "2165A", pole: "2165", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "JAFFE ROAD", streetTc: "謝斐道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.280223, lng: 114.180353, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 14 } },
  { id: "2166A", pole: "2166", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "JAFFE ROAD", streetTc: "謝斐道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.280261, lng: 114.180456, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 760 } },

  // Bowrington Road (Wan Chai — 30m)
  { id: "191A", pole: "191", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Wan Chai", subDistrictTc: "灣仔", street: "BOWRINGTON ROAD", streetTc: "寶靈頓道", section: "SHARP STREET WEST", sectionTc: "霎西街", lat: 22.277402, lng: 114.180625, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 21 } },
  { id: "191B", pole: "191", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Wan Chai", subDistrictTc: "灣仔", street: "BOWRINGTON ROAD", streetTc: "寶靈頓道", section: "SHARP STREET WEST", sectionTc: "霎西街", lat: 22.277444, lng: 114.180627, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "V", minsAgo: 10 } },
  { id: "192A", pole: "192", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Wan Chai", subDistrictTc: "灣仔", street: "BOWRINGTON ROAD", streetTc: "寶靈頓道", section: "SHARP STREET WEST", sectionTc: "霎西街", lat: 22.277501, lng: 114.180629, vt: "A", lpp: 30, op: "D", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 6 } },
  { id: "192B", pole: "192", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Wan Chai", subDistrictTc: "灣仔", street: "BOWRINGTON ROAD", streetTc: "寶靈頓道", section: "SHARP STREET WEST", sectionTc: "霎西街", lat: 22.277547, lng: 114.180632, vt: "A", lpp: 30, op: "N", tu: 15, pu: 4.0, demo: { status: "O", minsAgo: 35 } },

  // Caroline Hill Road (Goods Vehicles) & Gloucester Road (Coach)
  { id: "899B", pole: "899", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "CAROLINE HILL ROAD", streetTc: "加路連山道", section: "EASTERN HOSPITAL ROAD", sectionTc: "東院道", lat: 22.274773, lng: 114.188080, vt: "G", lpp: 120, op: "3B", tu: 15, pu: 2.0, demo: { status: "V", minsAgo: 9 } },
  { id: "908B", pole: "908", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "CAROLINE HILL ROAD", streetTc: "加路連山道", section: "COTTON PATH", sectionTc: "棉花路", lat: 22.275774, lng: 114.188529, vt: "G", lpp: 120, op: "3B", tu: 15, pu: 2.0, demo: { status: "O", minsAgo: 104 } },
  { id: "909A", pole: "909", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "CAROLINE HILL ROAD", streetTc: "加路連山道", section: "COTTON PATH", sectionTc: "棉花路", lat: 22.275876, lng: 114.188496, vt: "G", lpp: 120, op: "3B", tu: 15, pu: 2.0, demo: { status: "O", minsAgo: 32 } },
  { id: "909B", pole: "909", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "CAROLINE HILL ROAD", streetTc: "加路連山道", section: "COTTON PATH", sectionTc: "棉花路", lat: 22.275959, lng: 114.188454, vt: "G", lpp: 120, op: "3B", tu: 15, pu: 2.0, demo: { status: "O", minsAgo: 155 } },
  { id: "2400B", pole: "2400", district: "Wan Chai", districtTc: "灣仔", subDistrict: "Causeway Bay", subDistrictTc: "銅鑼灣", street: "GLOUCESTER ROAD", streetTc: "告士打道", section: "MARSH ROAD", sectionTc: "馬師道", lat: 22.280618, lng: 114.180020, vt: "C", lpp: 30, op: "4J", tu: 15, pu: 2.0, demo: { status: "V", minsAgo: 15 } },
];

export function buildDemoBays(nowMs) {
  return REAL_HK_BAYS.map((b) => ({
    id: b.id,
    pole: b.pole,
    district: b.district,
    districtTc: b.districtTc,
    subDistrict: b.subDistrict,
    subDistrictTc: b.subDistrictTc,
    street: b.street,
    streetTc: b.streetTc,
    section: b.section,
    sectionTc: b.sectionTc,
    lat: b.lat,
    lng: b.lng,
    vt: b.vt,
    lpp: b.lpp,
    op: b.op,
    tu: b.tu,
    pu: b.pu,
    meterStatus: b.demo.meterStatus || "N",
    status: b.demo.status,
    changedTs: nowMs - b.demo.minsAgo * 60000,
  }));
}
