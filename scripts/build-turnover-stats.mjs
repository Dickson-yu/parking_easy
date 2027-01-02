/**
 * Builds compact historical turnover statistics (1Y, 60D, 1M, and Sun-Sat)
 * for all Hong Kong metered parking spaces using DATA.GOV.HK's official
 * Historical Archive API — zero database required.
 *
 * Output schema (data/bay-stats.json):
 * {
 *   "meta": { generatedAt, dateRange: [min, max], snapshots1Y, snapshots60D, snapshots1M, bays, suspectBays },
 *   "b": {
 *     "<ParkingSpaceId>": [
 *       yrTurn, yrFree, yrLong,
 *       d60Turn,
 *       m1Turn, m1Long,
 *       d0, d1, d2, d3, d4, d5, d6,  // Sun..Sat turnover % (-1 if <2 samples)
 *       suspectFree                  // 1 if historically stuck-vacant vs peers, else 0
 *     ]
 *   }
 * }
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateOperatingStatus,
  getHktParts,
  isBatchResetTimestamp,
  parseOccupancyCsv,
  parseSpacesCsv,
} from "../js/engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.resolve(__dirname, "..", "data", "bay-stats.json");

const SPACE_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/spaceinfo/parkingspaces.csv";
const OCC_URL =
  "https://resource.data.one.gov.hk/td/psiparkingspaces/occupancystatus/occupancystatus.csv";
const OCC_URL_ENC = encodeURIComponent(OCC_URL);
const LIST_API = "https://api.data.gov.hk/v1/historical-archive/list-file-versions";
const FILE_API = "https://api.data.gov.hk/v1/historical-archive/get-file";

const CONCURRENCY = 8;
const FETCH_TIMEOUT_MS = 15000;
const TOPUP_GRACE_MIN = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

function formatYmd(year, month, day) {
  return (
    String(year) +
    String(month).padStart(2, "0") +
    String(day).padStart(2, "0")
  );
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function buildTrailingMonthChunks(nowMs = Date.now()) {
  // DATA.GOV.HK rejects end dates later than yesterday HKT
  const endHkt = getHktParts(nowMs - DAY_MS);
  const startHkt = getHktParts(nowMs - 365 * DAY_MS);
  const chunks = [];

  let y = startHkt.year;
  let m = startHkt.month;
  while (y < endHkt.year || (y === endHkt.year && m <= endHkt.month)) {
    const startDay = y === startHkt.year && m === startHkt.month ? startHkt.day : 1;
    const endDay =
      y === endHkt.year && m === endHkt.month ? endHkt.day : daysInMonth(y, m);
    chunks.push([formatYmd(y, m, startDay), formatYmd(y, m, endDay)]);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return chunks;
}

function parseSnapshotTimestamp(tsStr) {
  // Format: YYYYMMDD-HHMM (HKT)
  const m = tsStr.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/);
  if (!m) return null;
  const year = +m[1];
  const month = +m[2];
  const day = +m[3];
  const hour = +m[4];
  const minute = +m[5];
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0);
}

function formatDateIso(tsStr) {
  return `${tsStr.slice(0, 4)}-${tsStr.slice(4, 6)}-${tsStr.slice(6, 8)}`;
}

async function fetchTextWithRetry(url, timeoutMs = FETCH_TIMEOUT_MS, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const resp = await fetch(url, signal ? { signal } : undefined);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    } catch (err) {
      if (attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
}

function pickStratifiedByDow(timestamps) {
  // Pick up to 1 snapshot per day-of-week (Sun..Sat) per month
  const pickedByDow = new Map();
  for (const ts of timestamps) {
    const ms = parseSnapshotTimestamp(ts);
    if (ms === null) continue;
    const hkt = getHktParts(ms);
    if (!pickedByDow.has(hkt.dow)) {
      pickedByDow.set(hkt.dow, ts);
    }
    if (pickedByDow.size === 7) break;
  }
  return Array.from(pickedByDow.values()).sort();
}

function pct(num, den) {
  return den >= 2 ? Math.round((num * 100) / den) : -1;
}

function median(nums) {
  if (!nums || nums.length === 0) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function runPool(items, concurrency, workerFn) {
  let cursor = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const tStart = Date.now();
  console.log("1) Fetching live parkingspaces.csv...");
  const spaceCsv = await fetchTextWithRetry(SPACE_URL, 20000, 2);
  const spaces = parseSpacesCsv(spaceCsv);
  const spacesMap = new Map();
  for (const s of spaces) {
    spacesMap.set(s.id, { pole: s.pole, street: s.street || "", lpp: s.lpp || 120, op: s.op || "D" });
  }
  console.log(`   Loaded ${spacesMap.size} metered spaces.`);

  const monthChunks = buildTrailingMonthChunks(Date.now());
  console.log(`2) Listing trailing 365-day DATA.GOV.HK historical archive versions (${monthChunks.length} month chunks)...`);
  const seenTs = new Set();
  const allVersions = [];
  for (const [start, end] of monthChunks) {
    const listUrl = `${LIST_API}?url=${OCC_URL_ENC}&start=${start}&end=${end}`;
    const raw = await fetchTextWithRetry(listUrl, 15000, 2);
    const data = JSON.parse(raw);
    const list = Array.isArray(data.timestamps) ? data.timestamps.sort() : [];
    console.log(`   ${start}..${end}: ${list.length} available`);
    for (const ts of list) {
      if (seenTs.has(ts)) continue;
      const ms = parseSnapshotTimestamp(ts);
      if (ms === null) continue;
      seenTs.add(ts);
      allVersions.push({ ts, ms, ym: ts.slice(0, 6) });
    }
  }

  allVersions.sort((a, b) => a.ms - b.ms);
  if (allVersions.length === 0) {
    throw new Error("No archive snapshots available in trailing 365 days.");
  }

  const latestSnapMs = allVersions[allVersions.length - 1].ms;
  const cutoff30Ms = latestSnapMs - 30 * DAY_MS;
  const cutoff60Ms = latestSnapMs - 60 * DAY_MS;
  const cutoff365Ms = latestSnapMs - 365 * DAY_MS;

  const selected = [];
  const olderByYm = new Map();
  for (const v of allVersions) {
    if (v.ms < cutoff365Ms) continue;
    if (v.ms >= cutoff60Ms) {
      selected.push(v);
    } else {
      let arr = olderByYm.get(v.ym);
      if (!arr) {
        arr = [];
        olderByYm.set(v.ym, arr);
      }
      arr.push(v.ts);
    }
  }

  for (const [ym, tsList] of Array.from(olderByYm.entries()).sort()) {
    const chosen = pickStratifiedByDow(tsList);
    for (const ts of chosen) {
      selected.push({ ts, ms: parseSnapshotTimestamp(ts), ym });
    }
    console.log(`   Stratified ${ym}: ${tsList.length} -> ${chosen.length}`);
  }

  selected.sort((a, b) => a.ms - b.ms);
  const full60Count = selected.filter((v) => v.ms >= cutoff60Ms).length;
  const full30Count = selected.filter((v) => v.ms >= cutoff30Ms).length;
  console.log(`   Rolling windows anchored to ${allVersions[allVersions.length - 1].ts}: 30D=${full30Count}, 60D=${full60Count}, 365D=${selected.length}`);

  console.log(`3) Downloading & aggregating ${selected.length} snapshots (concurrency=${CONCURRENCY})...`);

  // Per-bay counters (Uint16Array length 24):
  // 0:yrTot 1:yrTurn 2:yrFree 3:yrLong
  // 4:d60Tot 5:d60Turn
  // 6:d30Tot 7:d30Turn 8:d30Long
  // 9..22: dow[0..6] pairs (tot, turn)
  // 23:d30Free
  const counters = new Map();
  let okCount = 0;
  let failCount = 0;
  let snap1Y = 0;
  let snap60D = 0;
  let snap30D = 0;
  const usedDates = [];

  await runPool(selected, CONCURRENCY, async ({ ts, ms }, idx) => {
    const snapMs = ms;
    if (!Number.isFinite(snapMs)) {
      failCount++;
      return;
    }
    const url = `${FILE_API}?url=${OCC_URL_ENC}&time=${ts}`;
    try {
      const text = await fetchTextWithRetry(url, FETCH_TIMEOUT_MS, 1);
      const occMap = parseOccupancyCsv(text);
      const snapHkt = getHktParts(snapMs);
      const is60D = snapMs >= cutoff60Ms;
      const is30D = snapMs >= cutoff30Ms;
      const dowBase = 9 + snapHkt.dow * 2;

      for (const [id, occ] of occMap) {
        if (occ.meterStatus !== "N") continue;
        const space = spacesMap.get(id);
        if (!space) continue;
        if (evaluateOperatingStatus(space.op, snapHkt) !== "metered") continue;

        const isFree = occ.status === "V";
        let isLongStay = false;
        if (!isFree) {
          if (occ.status !== "O" || occ.changedTs === null || !Number.isFinite(occ.changedTs)) {
            continue;
          }
          const elapsedMin = Math.max(0, (snapMs - occ.changedTs) / 60000);
          isLongStay =
            elapsedMin > space.lpp + TOPUP_GRACE_MIN ||
            (isBatchResetTimestamp(occ.changedTs) && elapsedMin >= 180);
        }
        const isTurnover = isFree || !isLongStay;

        let arr = counters.get(id);
        if (!arr) {
          arr = new Uint16Array(24);
          counters.set(id, arr);
        }
        arr[0] += 1;
        if (isTurnover) arr[1] += 1;
        if (isFree) arr[2] += 1;
        if (isLongStay) arr[3] += 1;

        if (is60D) {
          arr[4] += 1;
          if (isTurnover) arr[5] += 1;
        }
        if (is30D) {
          arr[6] += 1;
          if (isTurnover) arr[7] += 1;
          if (isLongStay) arr[8] += 1;
          if (isFree) arr[23] += 1;
        }
        arr[dowBase] += 1;
        if (isTurnover) arr[dowBase + 1] += 1;
      }

      okCount++;
      snap1Y++;
      if (is60D) snap60D++;
      if (is30D) snap30D++;
      usedDates.push(formatDateIso(ts));
      if (okCount % 20 === 0 || idx === selected.length - 1) {
        console.log(`   Progress: ${okCount}/${selected.length} snapshots ok (${failCount} failed)`);
      }
    } catch (err) {
      failCount++;
      console.warn(`   WARN snapshot ${ts} failed: ${err.message}`);
    }
  });

  if (okCount < selected.length * 0.7) {
    throw new Error(`Too many snapshot failures: ${failCount}/${selected.length}`);
  }

  // First pass: collect pole and street peer free-rate baselines
  const byPole = new Map();
  const byStreet = new Map();
  const freeStats = new Map();
  for (const [id, a] of counters) {
    if (a[0] < 2) continue;
    const space = spacesMap.get(id);
    const yrFree = pct(a[2], a[0]);
    const m1Free = pct(a[23], a[6]);
    const entry = { id, yrTot: a[0], m1Tot: a[6], yrFree, m1Free };
    freeStats.set(id, entry);
    if (space?.pole) {
      let list = byPole.get(space.pole);
      if (!list) {
        list = [];
        byPole.set(space.pole, list);
      }
      list.push(entry);
    }
    if (space?.street) {
      let list = byStreet.get(space.street);
      if (!list) {
        list = [];
        byStreet.set(space.street, list);
      }
      list.push(entry);
    }
  }

  usedDates.sort();
  const bayOut = {};
  let bayCount = 0;
  let suspectBays = 0;
  const sampleSuspects = [];

  for (const [id, a] of counters) {
    if (a[0] < 2) continue;
    const space = spacesMap.get(id);
    const fsEntry = freeStats.get(id);
    const yrFree = fsEntry.yrFree;
    const m1Free = fsEntry.m1Free;

    const poleList = space?.pole ? byPole.get(space.pole) || [] : [];
    const streetList = space?.street ? byStreet.get(space.street) || [] : [];

    const polePeersM1 = poleList.filter((e) => e.id !== id && e.m1Tot >= 5 && e.m1Free >= 0).map((e) => e.m1Free);
    const streetPeersM1 = streetList.filter((e) => e.id !== id && e.m1Tot >= 5 && e.m1Free >= 0).map((e) => e.m1Free);
    const peerM1 =
      polePeersM1.length > 0
        ? median(polePeersM1)
        : streetPeersM1.length >= 3
        ? median(streetPeersM1)
        : null;

    const polePeersYr = poleList.filter((e) => e.id !== id && e.yrTot >= 10 && e.yrFree >= 0).map((e) => e.yrFree);
    const streetPeersYr = streetList.filter((e) => e.id !== id && e.yrTot >= 10 && e.yrFree >= 0).map((e) => e.yrFree);
    const peerYr =
      polePeersYr.length > 0
        ? median(polePeersYr)
        : streetPeersYr.length >= 3
        ? median(streetPeersYr)
        : null;

    const suspectFree =
      (a[6] >= 5 && m1Free >= 85 && peerM1 !== null && peerM1 <= 40 && m1Free - peerM1 >= 45) ||
      (a[0] >= 10 && yrFree >= 85 && peerYr !== null && peerYr <= 35 && yrFree - peerYr >= 50)
        ? 1
        : 0;

    if (suspectFree) {
      suspectBays++;
      if (sampleSuspects.length < 5) {
        sampleSuspects.push({ id, yrFree, m1Free, peerYr, peerM1 });
      }
    }

    bayOut[id] = [
      pct(a[1], a[0]), // yrTurn
      yrFree,          // yrFree
      pct(a[3], a[0]), // yrLong
      pct(a[5], a[4]), // d60Turn
      pct(a[7], a[6]), // m1Turn
      pct(a[8], a[6]), // m1Long
      pct(a[10], a[9]), // d0 Sun
      pct(a[12], a[11]), // d1 Mon
      pct(a[14], a[13]), // d2 Tue
      pct(a[16], a[15]), // d3 Wed
      pct(a[18], a[17]), // d4 Thu
      pct(a[20], a[19]), // d5 Fri
      pct(a[22], a[21]), // d6 Sat
      suspectFree,
    ];
    bayCount++;
  }

  const output = {
    meta: {
      generatedAt: new Date().toISOString(),
      dateRange: [usedDates[0], usedDates[usedDates.length - 1]],
      rollingWindowDays: [30, 60, 365],
      snapshots1Y: snap1Y,
      snapshots60D: snap60D,
      snapshots30D: snap30D,
      bays: bayCount,
      suspectBays,
    },
    b: bayOut,
  };

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  const json = JSON.stringify(output);
  await fs.writeFile(OUT_FILE, json, "utf8");

  const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsedSec}s!`);
  console.log(`Saved ${OUT_FILE} (${(json.length / 1024).toFixed(1)} KB uncompressed, ${bayCount} bays, ${suspectBays} suspect)`);
  console.log("Meta:", output.meta);
  for (const sampleId of ["568A", "568B", "2729A", "2728B", "20337B", "26805B"]) {
    console.log(`Sample ${sampleId}:`, bayOut[sampleId] || null);
  }
  console.log("Sample suspect bays:", sampleSuspects);
}

main().catch((err) => {
  console.error("build-turnover-stats failed:", err);
  process.exit(1);
});
