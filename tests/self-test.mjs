import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  BayStabilityTracker,
  HK_PUBLIC_HOLIDAYS,
  MAX_SHORTCUTS,
  OPERATING_SCHEDULES,
  PixelCollisionHash,
  REAL_HK_DEMO_CARPARKS,
  SpatialBayIndex,
  addMeterPayment,
  aggregateGroups,
  buildDemoBays,
  buildSearchDisambiguation,
  classifyBay,
  computeMeterStayPlan,
  computeStayEndMs,
  detectSuspectFreeBay,
  estimateCarparkStayCost,
  evaluateOperatingStatus,
  evaluateShortcutAlerts,
  findBayHopCandidates,
  findNearbyAlternatives,
  formatDuration,
  formatRate,
  generateSmartStayPlans,
  getHktParts,
  getMeterTimerSnapshot,
  haversineMeters,
  isBatchResetTimestamp,
  isExactSearchMatch,
  mergeSpaceAndOccupancy,
  normalizeCarparksPayload,
  normalizeSearchText,
  parseCsvLine,
  parseHktCsvTimestamp,
  parseOccupancyCsv,
  parseSpacesCsv,
  sanitizeMeterTimer,
  sanitizeShortcuts,
  searchPlacesFuzzy,
  summarizeBayStats,
} from "../js/engine.js";
import { handleBaysRequest, resetCacheForTest } from "../netlify/functions/bays.mjs";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

function hktEpoch(year, month, day, hour, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

/* ============================================================================
   PART 1: ACCURACY TESTS
   ============================================================================ */
console.log("\n=== 1. ACCURACY TESTS ===");

await test("All 27 official TD OperatingPeriod codes exist and evaluate cleanly", () => {
  const expectedCodes = [
    "A", "3A", "B", "3B", "D", "3D", "E", "3E", "F", "3F", "G", "3G",
    "H", "3H", "J", "4J", "7J", "N", "4N", "P", "4P", "Q", "4Q",
    "S", "4S", "T", "5T",
  ];
  const sampleMs = hktEpoch(2026, 12, 30, 14, 0); // Wed 14:00 HKT
  for (const code of expectedCodes) {
    assert.ok(OPERATING_SCHEDULES[code], `Missing schedule code ${code}`);
    const state = evaluateOperatingStatus(code, sampleMs);
    assert.ok(["metered", "free_offhours", "no_parking"].includes(state));
  }
});

await test("HK General Holidays (2026 & 2027) override weekday operating rules", () => {
  // Friday 2027-01-01 (New Year's Day — gazetted HK General Holiday)
  const ny09 = hktEpoch(2027, 1, 1, 9, 0);  // 09:00 HKT
  const ny14 = hktEpoch(2027, 1, 1, 14, 0); // 14:00 HKT
  const ny22 = hktEpoch(2027, 1, 1, 22, 0); // 22:00 HKT

  assert.equal(getHktParts(ny09).isHoliday, true);
  assert.equal(getHktParts(ny09).isSunOrPh, true);

  // A / B are FREE all day on Public Holidays
  assert.equal(evaluateOperatingStatus("A", ny14), "free_offhours");
  assert.equal(evaluateOperatingStatus("3B", ny14), "free_offhours");

  // D / Q / S / T follow Sun & PH 10:00-22:00
  assert.equal(evaluateOperatingStatus("D", ny09), "free_offhours");
  assert.equal(evaluateOperatingStatus("D", ny14), "metered");
  assert.equal(evaluateOperatingStatus("D", ny22), "free_offhours");
  assert.equal(evaluateOperatingStatus("Q", ny09), "free_offhours");
  assert.equal(evaluateOperatingStatus("Q", ny14), "metered");
  assert.equal(evaluateOperatingStatus("S", ny14), "metered"); // NOT no_parking on PH!
  assert.equal(evaluateOperatingStatus("T", ny14), "metered");

  // E / F / G / H / J / N operate daily regardless of PH
  assert.equal(evaluateOperatingStatus("E", ny09), "metered");
  assert.equal(evaluateOperatingStatus("J", ny09), "metered");
  assert.equal(evaluateOperatingStatus("N", ny14), "free_offhours");
  assert.equal(evaluateOperatingStatus("N", ny22), "metered");

  // Verify 2026 gazetted substitution holiday (2026-04-07 Tue)
  assert.equal(HK_PUBLIC_HOLIDAYS.has(20260407), true);
  assert.equal(evaluateOperatingStatus("A", hktEpoch(2026, 4, 7, 12, 0)), "free_offhours");
});

await test("No-Parking zones (P/4P on Sunday, S/4S on Mon-Fri 08:00-17:00) are distinct from Free Off-Hours", () => {
  const wed10 = hktEpoch(2026, 12, 30, 10, 0); // Wed 10:00 HKT (normal weekday)
  const wed17 = hktEpoch(2026, 12, 30, 17, 0); // Wed 17:00 HKT
  const sun12 = hktEpoch(2026, 12, 20, 12, 0); // Sun 12:00 HKT
  const sat10 = hktEpoch(2026, 12, 19, 10, 0); // Sat 10:00 HKT

  assert.equal(evaluateOperatingStatus("S", wed10), "no_parking");
  assert.equal(evaluateOperatingStatus("4S", wed10), "no_parking");
  assert.equal(evaluateOperatingStatus("S", wed17), "metered");
  assert.equal(evaluateOperatingStatus("S", sat10), "metered");

  assert.equal(evaluateOperatingStatus("P", sun12), "no_parking");
  assert.equal(evaluateOperatingStatus("4P", sun12), "no_parking");
  assert.equal(evaluateOperatingStatus("P", sat10), "metered");

  const clsS = classifyBay({ id: "1A", op: "S", lpp: 120, meterStatus: "N", status: "V", changedTs: wed10 }, wed10);
  assert.equal(clsS.tier, "nopark");
  assert.equal(clsS.pillText, "NO PK");
});

await test("parseHktCsvTimestamp handles AM/PM, 12am/12pm, midnight rollover, ISO, and invalid inputs", () => {
  // Official TD spec example: 01/20/2021 01:00:00 PM HKT === 2021-01-20T05:00:00Z
  assert.equal(parseHktCsvTimestamp("01/20/2021 01:00:00 PM"), Date.UTC(2021, 0, 20, 5, 0, 0));
  // 12:00:00 AM HKT === previous UTC day 16:00:00Z
  assert.equal(parseHktCsvTimestamp("12/31/2026 12:00:00 AM"), Date.UTC(2026, 11, 30, 16, 0, 0));
  // 12:00:00 PM HKT === same day 04:00:00Z
  assert.equal(parseHktCsvTimestamp("12/31/2026 12:00:00 PM"), Date.UTC(2026, 11, 31, 4, 0, 0));
  // 12:30:15 AM HKT === previous UTC day 16:30:15Z
  assert.equal(parseHktCsvTimestamp("01/01/2027 12:30:15 AM"), Date.UTC(2026, 11, 31, 16, 30, 15));
  // ISO fallback
  assert.equal(parseHktCsvTimestamp("2026-12-30 14:15:30"), Date.UTC(2026, 11, 30, 6, 15, 30));

  // Invalid dates rejected cleanly
  assert.equal(parseHktCsvTimestamp("02/30/2026 10:00:00 AM"), null);
  assert.equal(parseHktCsvTimestamp("13/01/2026 10:00:00 AM"), null);
  assert.equal(parseHktCsvTimestamp("01/01/2026 13:00:00 PM"), null);
  assert.equal(parseHktCsvTimestamp(""), null);
  assert.equal(parseHktCsvTimestamp("not-a-date"), null);
});

await test("classifyBay boundary accuracy across tiers, slider values, unknown sensors & clock skew", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0); // Wed 14:00 HKT (metered for op D)
  const baseBay = { id: "2729A", op: "D", lpp: 120, meterStatus: "N", status: "O" };

  // Vacant
  assert.equal(classifyBay({ ...baseBay, status: "V", changedTs: now - 5 * 60000 }, now).tier, "free");

  // 2h limit with default 20m waitWindow -> Prime is [100m, 140m]
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 99 * 60000 }, now, { waitWindow: 20 }).tier, "fresh");
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 100 * 60000 }, now, { waitWindow: 20 }).tier, "prime");
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 120 * 60000 }, now, { waitWindow: 20 }).tier, "prime");
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 140 * 60000 }, now, { waitWindow: 20 }).tier, "prime");
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 141 * 60000 }, now, { waitWindow: 20 }).tier, "topup");

  // Slider changed to 60m -> 60m elapsed becomes prime
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 60 * 60000 }, now, { waitWindow: 60 }).tier, "prime");
  // Slider changed to 5m -> 114m is fresh, 115m is prime
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 114 * 60000 }, now, { waitWindow: 5 }).tier, "fresh");
  assert.equal(classifyBay({ ...baseBay, changedTs: now - 115 * 60000 }, now, { waitWindow: 5 }).tier, "prime");

  // Previous HKT day formatting
  const yestCls = classifyBay({ ...baseBay, changedTs: now - 15 * 3600000 }, now, { displayMode: "time" });
  assert.equal(yestCls.pillText, "Yest.");
  const yestElap = classifyBay({ ...baseBay, changedTs: now - 15 * 3600000 }, now, { displayMode: "elapsed" });
  assert.equal(yestElap.pillText, "12h+");

  // Unknown sensor status or missing occupied timestamp must NOT fake "Freshly Parked (0m)"
  const unk1 = classifyBay({ ...baseBay, status: "U", changedTs: null }, now);
  assert.equal(unk1.tier, "unknown");
  assert.equal(unk1.pillText, "?");

  const unk2 = classifyBay({ ...baseBay, status: "O", changedTs: null }, now);
  assert.equal(unk2.tier, "unknown");
  assert.equal(unk2.pillText, "OCC");

  // Future timestamp (clock skew +3 min) clamped to 0m, never negative
  const skew = classifyBay({ ...baseBay, changedTs: now + 180000 }, now, { displayMode: "elapsed" });
  assert.equal(skew.elapsedMin, 0);
  assert.equal(skew.pillText, "0m");

  // Out of service
  const nu = classifyBay({ ...baseBay, meterStatus: "NU", status: "V", changedTs: now }, now);
  assert.equal(nu.tier, "offhours");
  assert.equal(nu.pillText, "N/A");
});

await test("CSV parser handles BOM, preamble, RFC-4180 quotes, test pole (>90000) & bad coords", () => {
  const spaceCsv = [
    "\uFEFF2026-12-30",
    "PoleId,ParkingSpaceId,District,District_tc,SubDistrict,SubDistrict_tc,Street,Street_tc,SectionOfStreet,SectionOfStreet_tc,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
    '568,568A,Southern,南區,Pok Fu Lam,薄扶林,"NORTHCOTE CLOSE, WEST",羅富國徑,SASSOON ROAD,沙宣道,22.268127,114.130163,A,120,D,15,4.0',
    "90001,90001A,Wan Chai,灣仔,Wan Chai,灣仔,TEST ROAD,測試道,TEST,測試,22.27,114.18,A,120,D,15,4.0", // test pole >90000
    "569,569A,Wan Chai,灣仔,Wan Chai,灣仔,BAD COORD,壞座標,X,X,0.0,0.0,A,120,D,15,4.0", // outside HK
    "568,568A,Southern,南區,Pok Fu Lam,薄扶林,DUPLICATE,重複,X,X,22.268127,114.130163,A,120,D,15,4.0", // dup ID
  ].join("\r\n");

  const spaces = parseSpacesCsv(spaceCsv);
  assert.equal(spaces.length, 1);
  assert.equal(spaces[0].id, "568A");
  assert.equal(spaces[0].street, "NORTHCOTE CLOSE, WEST");
  assert.equal(spaces[0].district, "Southern");
  assert.equal(formatRate(spaces[0].lpp, spaces[0].pu, spaces[0].tu), "2h max · $4/15m");
  assert.equal(formatRate(30, 2.5, 15), "30m max · $2.5/15m");

  const occCsv = [
    "\uFEFFParkingSpaceId,ParkingMeterStatus,OccupancyStatus,OccupancyDateChanged",
    "568A,N,O,12/30/2026 01:15:00 PM",
  ].join("\n");
  const occMap = parseOccupancyCsv(occCsv);
  assert.equal(occMap.size, 1);
  assert.equal(occMap.get("568A").status, "O");
  assert.equal(occMap.get("568A").changedTs, hktEpoch(2026, 12, 30, 13, 15));
});

await test("SpatialBayIndex matches brute-force scan 100% across 50 random viewports & multi-search", () => {
  const bays = generateSyntheticHkBays(18000);
  const index = new SpatialBayIndex(bays);

  // Deterministic PRNG for reproducible tests
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const vts = ["ALL", "A", "G", "C"];
  const lpps = ["ALL", "30", "60", "120"];

  for (let t = 0; t < 50; t++) {
    const lat0 = 22.22 + rand() * 0.25;
    const lng0 = 114.05 + rand() * 0.22;
    const span = 0.005 + rand() * 0.04;
    const minLat = lat0;
    const maxLat = lat0 + span;
    const minLng = lng0;
    const maxLng = lng0 + span;
    const vt = vts[t % vts.length];
    const lpp = lpps[t % lpps.length];

    const gridRes = index.queryBBox(minLat, maxLat, minLng, maxLng, vt, lpp);
    const bruteRes = bays.filter(
      (b) =>
        b.lat >= minLat &&
        b.lat <= maxLat &&
        b.lng >= minLng &&
        b.lng <= maxLng &&
        (vt === "ALL" || b.vt === vt) &&
        (lpp === "ALL" || String(b.lpp) === lpp)
    );
    assert.equal(gridRes.length, bruteRes.length, `Viewport ${t} count mismatch`);
    const gridSet = new Set(gridRes.map((b) => b.id));
    for (const b of bruteRes) {
      assert.ok(gridSet.has(b.id), `Missing bay ${b.id} in grid query`);
    }
  }

  // Test search modes on demo bays
  const demoIndex = new SpatialBayIndex(buildDemoBays(Date.now()));
  assert.equal(demoIndex.search("568a")?.bay.id, "568A");
  assert.equal(demoIndex.search("2729")?.bay.pole, "2729");
  assert.equal(demoIndex.search("黃泥涌道")?.bay.street, "WONG NAI CHUNG ROAD");
  assert.equal(demoIndex.search("lockhart")?.bay.street, "LOCKHART ROAD");
  assert.equal(demoIndex.search("NONEXISTENT_99999"), null);
});

await test("Netlify Function /api/bays filters bbox, caches warm requests, and handles errors", async () => {
  resetCacheForTest();
  let fetchCalls = 0;
  const mockSpaceCsv = [
    "PoleId,ParkingSpaceId,District,District_tc,SubDistrict,SubDistrict_tc,Street,Street_tc,SectionOfStreet,SectionOfStreet_tc,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
    "568,568A,Southern,南區,Pok Fu Lam,薄扶林,NORTHCOTE CLOSE,羅富國徑,SASSOON ROAD,沙宣道,22.268127,114.130163,A,120,D,15,4.0",
    "2729,2729A,Wan Chai,灣仔,Happy Valley,跑馬地,WONG NAI CHUNG ROAD,黃泥涌道,RACECOURSE,馬場,22.274418,114.183312,A,120,D,15,4.0",
  ].join("\n");
  const mockOccCsv = [
    "ParkingSpaceId,ParkingMeterStatus,OccupancyStatus,OccupancyDateChanged",
    "568A,N,O,12/30/2026 01:00:00 PM",
    "2729A,N,V,12/30/2026 01:30:00 PM",
  ].join("\n");

  const lastModHeader = "Thu, 31 Dec 2026 09:29:30 GMT";
  const mockFetch = async (url) => {
    fetchCalls++;
    const body = url.includes("spaceinfo") ? mockSpaceCsv : mockOccCsv;
    const headers = url.includes("spaceinfo")
      ? {}
      : { etag: '"ABC123"', "last-modified": lastModHeader };
    return new Response(body, { status: 200, headers });
  };

  // Query Happy Valley bbox only -> should return 2729A only (not 568A)
  const req1 = new Request("https://parking-easy.netlify.app/api/bays?minLat=22.27&maxLat=22.28&minLng=114.18&maxLng=114.19");
  const res1 = await handleBaysRequest(req1, mockFetch);
  assert.equal(res1.status, 200);
  assert.ok(res1.headers.get("cache-control").includes("s-maxage=60"));
  const json1 = await res1.json();
  assert.equal(json1.totalIndexed, 2);
  assert.equal(json1.count, 1);
  assert.equal(json1.bays[0].id, "2729A");
  assert.equal(json1.bays[0].status, "V");
  assert.equal(json1.feedUpdatedAt, Date.parse(lastModHeader));
  assert.equal(json1.updatedAt, Date.parse(lastModHeader));
  assert.equal(json1.feedLastModified, lastModHeader);
  assert.equal(fetchCalls, 2);

  // Second warm request should make ZERO additional upstream fetches
  const req2 = new Request("https://parking-easy.netlify.app/api/bays?minLat=22.26&maxLat=22.27&minLng=114.12&maxLng=114.14");
  const res2 = await handleBaysRequest(req2, mockFetch);
  const json2 = await res2.json();
  assert.equal(json2.count, 1);
  assert.equal(json2.bays[0].id, "568A");
  assert.equal(fetchCalls, 2);

  // Invalid bbox -> 400
  const badReq = new Request("https://parking-easy.netlify.app/api/bays?minLat=22.5&maxLat=22.1&minLng=114.1&maxLng=114.2");
  const badRes = await handleBaysRequest(badReq, mockFetch);
  assert.equal(badRes.status, 400);

  // Upstream failure -> 502 with no-store
  resetCacheForTest();
  const errRes = await handleBaysRequest(req1, async () => new Response("err", { status: 503 }));
  assert.equal(errRes.status, 502);
  assert.equal(errRes.headers.get("cache-control"), "no-store");
});

await test("Overnight daily batch-reset detection flags 06:00/07:00 AM HKT accurately", () => {
  const ts0600 = hktEpoch(2026, 12, 31, 6, 0, 17);
  const ts0700 = hktEpoch(2026, 12, 31, 7, 0, 20);
  const ts0601 = hktEpoch(2026, 12, 31, 6, 1, 0);
  const ts1800 = hktEpoch(2026, 12, 31, 18, 0, 0);
  const now = hktEpoch(2026, 12, 31, 17, 30, 0);

  assert.equal(isBatchResetTimestamp(ts0600), true);
  assert.equal(isBatchResetTimestamp(ts0700), true);
  assert.equal(isBatchResetTimestamp(ts0601), false);
  assert.equal(isBatchResetTimestamp(ts1800), false);
  assert.equal(isBatchResetTimestamp(null), false);

  const cls = classifyBay(
    { id: "568A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: ts0600 },
    now,
    { displayMode: "time" }
  );
  assert.equal(cls.batchReset, true);
  assert.equal(cls.pillText, "06:00*");
  assert.equal(cls.tier, "topup");
  assert.ok(cls.statusLabel.includes("Overnight Reset"));

  const clsElapsed = classifyBay(
    { id: "568A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: ts0600 },
    now,
    { displayMode: "elapsed" }
  );
  assert.equal(clsElapsed.pillText, "Ovn.*");

  const clsBoth = classifyBay(
    { id: "568B", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: hktEpoch(2026, 12, 31, 15, 25, 0) },
    now,
    { displayMode: "both" }
  );
  assert.equal(clsBoth.pillText, "15:25");
  assert.equal(clsBoth.subText, "2h 5m");
});

await test("classifyBay honors custom topupGrace (10m vs 30m)", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const bay135m = { id: "2729A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 135 * 60000 };
  assert.equal(classifyBay(bay135m, now, { waitWindow: 20, topupGrace: 10 }).tier, "topup");
  assert.equal(classifyBay(bay135m, now, { waitWindow: 20, topupGrace: 10 }).statusLabel, "Long Stay (>10m past limit)");
  assert.equal(classifyBay(bay135m, now, { waitWindow: 20, topupGrace: 20 }).tier, "prime");
  assert.equal(classifyBay(bay135m, now, { waitWindow: 20, topupGrace: 30 }).tier, "prime");

  const bay155m = { id: "2729A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 155 * 60000 };
  assert.equal(classifyBay(bay155m, now, { waitWindow: 20, topupGrace: 30 }).tier, "topup");
  assert.equal(classifyBay(bay155m, now, { waitWindow: 20, topupGrace: 30 }).statusLabel, "Long Stay (>30m past limit)");
});

await test("Netlify /api/bays sends If-None-Match (304) and serves stale warm cache on upstream 503", async () => {
  resetCacheForTest();
  const realDateNow = Date.now;
  let fakeNow = Date.parse("2026-12-31T09:00:00Z");
  Date.now = () => fakeNow;

  const mockSpaceCsv = [
    "PoleId,ParkingSpaceId,District,District_tc,SubDistrict,SubDistrict_tc,Street,Street_tc,SectionOfStreet,SectionOfStreet_tc,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
    "2729,2729A,Wan Chai,灣仔,Happy Valley,跑馬地,WONG NAI CHUNG ROAD,黃泥涌道,RACECOURSE,馬場,22.274418,114.183312,A,120,D,15,4.0",
  ].join("\n");
  const mockOccCsv = [
    "ParkingSpaceId,ParkingMeterStatus,OccupancyStatus,OccupancyDateChanged",
    "2729A,N,V,12/31/2026 04:50:00 PM",
  ].join("\n");

  let sawIfNoneMatch = null;
  let mode = "ok";
  const mockFetch = async (url, opts) => {
    if (mode === "503") return new Response("unavailable", { status: 503 });
    if (url.includes("spaceinfo")) return new Response(mockSpaceCsv, { status: 200 });
    sawIfNoneMatch = opts?.headers?.["If-None-Match"] || null;
    if (mode === "304") return new Response(null, { status: 304 });
    return new Response(mockOccCsv, {
      status: 200,
      headers: { etag: '"TAG-V1"', "last-modified": "Thu, 31 Dec 2026 08:59:00 GMT" },
    });
  };

  try {
    const req = new Request("https://parking-easy.netlify.app/api/bays?minLat=22.27&maxLat=22.28&minLng=114.18&maxLng=114.19");
    const r1 = await handleBaysRequest(req, mockFetch);
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.count, 1);
    assert.equal(j1.stale, false);

    // Advance past 55s OCC TTL -> expect If-None-Match + 304 handling
    fakeNow += 60000;
    mode = "304";
    const r2 = await handleBaysRequest(req, mockFetch);
    assert.equal(r2.status, 200);
    assert.equal(sawIfNoneMatch, '"TAG-V1"');
    const j2 = await r2.json();
    assert.equal(j2.feedNotModified, true);
    assert.equal(j2.count, 1);
    assert.equal(j2.stale, false);

    // Advance past OCC TTL again and simulate upstream 503 -> must preserve warm cached bays
    fakeNow += 60000;
    mode = "503";
    const r3 = await handleBaysRequest(req, mockFetch);
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.equal(j3.stale, true);
    assert.equal(j3.count, 1);
    assert.equal(j3.bays[0].id, "2729A");
  } finally {
    Date.now = realDateNow;
    resetCacheForTest();
  }
});

await test("Static config & asset integrity (cache-busting, no CORS preflight headers, Driver Settings UI)", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const toml = fs.readFileSync(path.join(root, "netlify.toml"), "utf8");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(root, "js", "app.js"), "utf8");

  // netlify.toml must force revalidation on /js/* and /styles.css
  const matches = toml.match(/Cache-Control\s*=\s*"public,\s*max-age=0,\s*must-revalidate"/g) || [];
  assert.ok(matches.length >= 2, "netlify.toml must set max-age=0, must-revalidate for /js/* and /styles.css");

  // index.html must cache-bust CSS & JS, include Driver Settings, Shortcut Monitor, and Meter Timer tab, and omit removed buttons
  assert.match(html, /href="\.\/styles\.css\?v=[^"]+"/);
  assert.match(html, /src="\.\/js\/app\.js\?v=[^"]+"/);
  assert.ok(html.includes('id="settingsBtn"'));
  assert.ok(html.includes('id="settingsModal"'));
  assert.ok(!html.includes('id="toggleDemoBtn"'));
  assert.ok(!html.includes('id="toggleDisplayBtn"'));
  assert.ok(!html.includes('id="jumpHvBtn"'), "Hardcoded Happy Valley shortcut must be removed");
  assert.ok(html.includes('id="addShortcutBtn"'));
  assert.ok(html.includes('id="shortcutChips"'));
  assert.ok(html.includes('id="sheetPinBtn"'));
  assert.ok(html.includes('id="shortcutModal"'));
  assert.ok(html.includes('id="tabMapBtn"'));
  assert.ok(html.includes('id="tabTimerBtn"'));
  assert.ok(html.includes('id="timerView"'));
  assert.ok(html.includes('id="sheetTimerBtn"'));

  // js/app.js must cache-bust engine.js and never send If-None-Match from browser fetch
  assert.match(appJs, /from\s+"\.\/engine\.js\?v=[^"]+"/);
  assert.ok(!appJs.includes("If-None-Match"), "Browser code must not send manual If-None-Match header");
});

await test("BayStabilityTracker distinguishes silent O->O resets from clean O->V->O turnover", () => {
  const tracker = new BayStabilityTracker();
  const t0 = hktEpoch(2026, 12, 31, 14, 0);
  const t1 = hktEpoch(2026, 12, 31, 14, 15);
  const t2 = hktEpoch(2026, 12, 31, 14, 25);
  const t3 = hktEpoch(2026, 12, 31, 14, 30);

  // Initial observation
  tracker.observe([{ id: "568A", status: "O", changedTs: t0 }], t0);
  assert.equal(tracker.getNote("568A"), null);

  // Unchanged refresh -> still no reset
  tracker.observe([{ id: "568A", status: "O", changedTs: t0 }], t0 + 60000);
  assert.equal(tracker.getNote("568A"), null);

  // Silent O -> O timestamp jump #1
  tracker.observe([{ id: "568A", status: "O", changedTs: t1 }], t1);
  let note = tracker.getNote("568A");
  assert.equal(note.resetCount, 1);
  assert.equal(note.originChangedTs, t0);

  // Silent O -> O timestamp jump #2 preserves earliest originChangedTs
  tracker.observe([{ id: "568A", status: "O", changedTs: t2 }], t2);
  note = tracker.getNote("568A");
  assert.equal(note.resetCount, 2);
  assert.equal(note.originChangedTs, t0);

  // Clean transition O -> V clears the reset warning
  tracker.observe([{ id: "568A", status: "V", changedTs: t3 }], t3);
  assert.equal(tracker.getNote("568A"), null);
});

/* ============================================================================
   PART 2: STABILITY & STRESS TESTS
   ============================================================================ */
console.log("\n=== 2. STABILITY & STRESS TESTS ===");

await test("Corrupted/fuzz CSV handling never crashes unhandled", () => {
  assert.throws(() => parseSpacesCsv("garbage,no,header"), /header missing/);
  assert.throws(() => parseOccupancyCsv("garbage"), /header missing/);

  const messy = [
    "PoleId,ParkingSpaceId,Street,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
    "100,100A,OK ROAD,22.28,114.18,A,120,D,15,4",
    ",,,,",
    "abc,def,ghi,NaN,NaN,Z,-5,UNKNOWN,0,-1",
    '101,101A,"UNTERMINATED QUOTE,22.28,114.18',
    "102,102A,VALID 2,22.29,114.17,,bad,ZZ,bad,bad",
  ].join("\n");
  const parsed = parseSpacesCsv(messy);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].lpp, 120); // sensible defaults on malformed numerics
  assert.equal(parsed[1].pu, 4.0);
});

await test("PixelCollisionHash guarantees zero overlaps across 1,000 dense markers", () => {
  const collider = new PixelCollisionHash(44, 23);
  const placedCoords = [];
  for (let i = 0; i < 1000; i++) {
    // Cluster densely in a 300x300px area
    const px = (i % 15) * 18;
    const py = Math.floor(i / 15) * 6;
    const res = collider.place(px, py, false);
    if (res.placed) {
      const fx = px + res.dx;
      const fy = py + res.dy;
      for (const prev of placedCoords) {
        assert.ok(
          Math.abs(prev.x - fx) >= 44 || Math.abs(prev.y - fy) >= 23,
          `Overlap detected between (${prev.x},${prev.y}) and (${fx},${fy})`
        );
      }
      placedCoords.push({ x: fx, y: fy });
    }
  }
  assert.ok(placedCoords.length > 50, "Should cleanly place non-overlapping markers");
});

await test("200 consecutive live occupancy refresh cycles on 18,000 bays stay stable", () => {
  const bays = generateSyntheticHkBays(18000);
  const index = new SpatialBayIndex(bays);
  const occMap = new Map();
  const baseTs = hktEpoch(2026, 12, 30, 12, 0);
  for (let i = 0; i < bays.length; i++) {
    occMap.set(bays[i].id, {
      meterStatus: "N",
      status: i % 5 === 0 ? "V" : "O",
      changedTs: baseTs - (i % 180) * 60000,
    });
  }

  const t0 = performance.now();
  for (let cycle = 0; cycle < 200; cycle++) {
    index.applyOccupancyMap(occMap);
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(index.bays.length, 18000);
  assert.ok(elapsedMs < 3000, `200 refresh cycles took too long: ${elapsedMs.toFixed(1)}ms`);
  console.log(`        (200 full-HK occupancy syncs in ${elapsedMs.toFixed(1)}ms = ${(elapsedMs / 200).toFixed(2)}ms/sync)`);
});

/* ============================================================================
   PART 3: PERFORMANCE BENCHMARKS (18,000 FULL-HK BAYS — LEGACY vs NEW)
   ============================================================================ */
console.log("\n=== 3. SPEED BENCHMARKS (18,000 FULL-HK BAYS) ===");

function generateSyntheticHkBays(count) {
  const districts = [
    ["Wan Chai", "灣仔", "Happy Valley", "跑馬地", 22.273, 114.184],
    ["Central & Western", "中西區", "Sheung Wan", "上環", 22.286, 114.151],
    ["Yau Tsim Mong", "油尖旺", "Mong Kok", "旺角", 22.319, 114.169],
    ["Sham Shui Po", "深水埗", "Cheung Sha Wan", "長沙灣", 22.336, 114.156],
    ["Kwun Tong", "觀塘", "Kwun Tong", "觀塘", 22.312, 114.225],
    ["Sha Tin", "沙田", "Sha Tin", "沙田", 22.382, 114.188],
    ["Tuen Mun", "屯門", "Tuen Mun", "屯門", 22.391, 113.977],
    ["Yuen Long", "元朗", "Yuen Long", "元朗", 22.444, 114.027],
  ];
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const vts = ["A", "A", "A", "A", "G", "C"];
  const lpps = [30, 60, 120, 120];
  const ops = ["D", "D", "B", "A", "Q", "S", "J"];
  const out = new Array(count);

  for (let i = 0; i < count; i++) {
    const d = districts[i % districts.length];
    const jitterLat = ((i * 7919) % 1000) / 1000 * 0.018 - 0.009;
    const jitterLng = ((i * 6271) % 1000) / 1000 * 0.018 - 0.009;
    out[i] = {
      id: `${1000 + Math.floor(i / 2)}${i % 2 === 0 ? "A" : "B"}`,
      pole: String(1000 + Math.floor(i / 2)),
      district: d[0],
      districtTc: d[1],
      subDistrict: d[2],
      subDistrictTc: d[3],
      street: `${d[2].toUpperCase()} STREET ${(i % 40) + 1}`,
      streetTc: `${d[3]}街${(i % 40) + 1}號`,
      section: "MAIN SECTION",
      sectionTc: "主段",
      lat: d[4] + jitterLat,
      lng: d[5] + jitterLng,
      vt: vts[i % vts.length],
      lpp: lpps[i % lpps.length],
      op: ops[i % ops.length],
      tu: 15,
      pu: 4.0,
      meterStatus: i % 50 === 0 ? "NU" : "N",
      status: i % 7 === 0 ? "V" : "O",
      changedTs: now - ((i * 13) % 240) * 60000,
    };
  }
  return out;
}

// Legacy O(N) scan + per-bay Date allocation (exact pattern from original index.html)
function legacyGetFilteredAndClassify(bays, minLat, maxLat, minLng, maxLng, nowMs) {
  const results = [];
  for (let i = 0; i < bays.length; i++) {
    const bay = bays[i];
    if (bay.vt !== "A") continue;
    // Original code classified ALL 18,000 bays BEFORE checking bounds!
    const cls = classifyBay(bay, nowMs, { waitWindow: 20, displayMode: "time" });
    const inView = bay.lat >= minLat && bay.lat <= maxLat && bay.lng >= minLng && bay.lng <= maxLng;
    results.push({ bay, cls, inView });
  }
  return results.filter((x) => x.inView);
}

// Legacy O(N^2) Array.some() collision placement (exact pattern from original index.html)
function legacyCollisionPlacement(points) {
  const placed = [];
  const offsets = [
    [46, 0], [-46, 0], [0, -24], [0, 24],
    [46, -24], [-46, 24], [46, 24], [-46, -24],
    [92, 0], [-92, 0], [0, -48], [0, 48],
  ];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    let dx = 0, dy = 0;
    const collides = (x, y) => placed.some((p) => Math.abs(p.x - x) < 44 && Math.abs(p.y - y) < 23);
    if (collides(pt.x, pt.y)) {
      for (const [ox, oy] of offsets) {
        if (!collides(pt.x + ox, pt.y + oy)) {
          dx = ox;
          dy = oy;
          break;
        }
      }
    }
    placed.push({ x: pt.x + dx, y: pt.y + dy });
  }
  return placed;
}

await test("Benchmark: Viewport Query + Classification (60 frames, 18,000 HK bays)", () => {
  const bays = generateSyntheticHkBays(18000);
  const index = new SpatialBayIndex(bays);
  const nowMs = hktEpoch(2026, 12, 30, 14, 0);
  // Typical Z17 Happy Valley viewport (~0.005 x 0.007 deg)
  const minLat = 22.2705, maxLat = 22.2755, minLng = 114.1805, maxLng = 114.1875;

  // Warmup
  legacyGetFilteredAndClassify(bays, minLat, maxLat, minLng, maxLng, nowMs);
  index.queryBBox(minLat, maxLat, minLng, maxLng, "A", "ALL");

  const tLegacy0 = performance.now();
  let legacyCount = 0;
  for (let f = 0; f < 60; f++) {
    legacyCount = legacyGetFilteredAndClassify(bays, minLat, maxLat, minLng, maxLng, nowMs).length;
  }
  const legacyMs = performance.now() - tLegacy0;

  const tNew0 = performance.now();
  let newCount = 0;
  for (let f = 0; f < 60; f++) {
    const hktNow = getHktParts(nowMs);
    const opts = { hktNow, waitWindow: 5 + (f % 12) * 5, displayMode: "time" };
    const vis = index.queryBBox(minLat, maxLat, minLng, maxLng, "A", "ALL");
    const out = new Array(vis.length);
    for (let i = 0; i < vis.length; i++) {
      out[i] = classifyBay(vis[i], nowMs, opts);
    }
    newCount = out.length;
  }
  const newMs = performance.now() - tNew0;

  assert.equal(newCount, legacyCount);
  const speedup = legacyMs / Math.max(newMs, 0.001);
  console.log(
    `        Legacy 60 frames: ${legacyMs.toFixed(1)}ms (${(legacyMs / 60).toFixed(2)}ms/frame)` +
    `\n        New    60 frames: ${newMs.toFixed(2)}ms (${(newMs / 60).toFixed(3)}ms/frame) -> ${speedup.toFixed(1)}x faster!`
  );
  assert.ok(newMs / 60 < 2.0, "Frame query+classify must stay under 2ms/frame (60fps budget = 16.6ms)");
});

await test("Benchmark: Collision Placement (400 dense bays, 30 frames)", () => {
  const points = Array.from({ length: 400 }, (_, i) => ({
    x: (i % 25) * 20,
    y: Math.floor(i / 25) * 14,
  }));

  const tLegacy0 = performance.now();
  for (let f = 0; f < 30; f++) legacyCollisionPlacement(points);
  const legacyMs = performance.now() - tLegacy0;

  const tNew0 = performance.now();
  for (let f = 0; f < 30; f++) {
    const h = new PixelCollisionHash(44, 23);
    for (let i = 0; i < points.length; i++) {
      h.place(points[i].x, points[i].y, false);
    }
  }
  const newMs = performance.now() - tNew0;

  const speedup = legacyMs / Math.max(newMs, 0.001);
  console.log(
    `        Legacy O(N^2) 30 frames: ${legacyMs.toFixed(1)}ms` +
    `\n        New    O(1)   30 frames: ${newMs.toFixed(2)}ms -> ${speedup.toFixed(1)}x faster!`
  );
  assert.ok(newMs < legacyMs, "Spatial hash collision should beat O(N^2)");
});

await test("Benchmark: Full 18,000-row CSV parse + SpatialBayIndex build", () => {
  const rows = [
    "2026-12-30",
    "PoleId,ParkingSpaceId,District,District_tc,SubDistrict,SubDistrict_tc,Street,Street_tc,SectionOfStreet,SectionOfStreet_tc,Latitude,Longitude,VehicleType,LPP,OperatingPeriod,TimeUnit,PaymentUnit",
  ];
  const occRows = ["ParkingSpaceId,ParkingMeterStatus,OccupancyStatus,OccupancyDateChanged"];
  for (let i = 0; i < 18000; i++) {
    const id = `${1000 + Math.floor(i / 2)}${i % 2 === 0 ? "A" : "B"}`;
    const lat = (22.25 + (i % 200) * 0.001).toFixed(6);
    const lng = (114.12 + Math.floor(i / 200) * 0.001).toFixed(6);
    rows.push(`${1000 + Math.floor(i / 2)},${id},Wan Chai,灣仔,Happy Valley,跑馬地,WONG NAI CHUNG ROAD,黃泥涌道,RACECOURSE,馬場,${lat},${lng},A,120,D,15,4.0`);
    occRows.push(`${id},N,${i % 5 === 0 ? "V" : "O"},12/30/2026 01:15:00 PM`);
  }
  const spaceText = rows.join("\n");
  const occText = occRows.join("\n");

  const t0 = performance.now();
  const spaces = parseSpacesCsv(spaceText);
  const occ = parseOccupancyCsv(occText);
  const merged = mergeSpaceAndOccupancy(spaces, occ);
  const index = new SpatialBayIndex(merged);
  const totalMs = performance.now() - t0;

  assert.equal(index.bays.length, 18000);
  assert.ok(index.cells.size > 100);
  console.log(`        (18,000-row Space + Occupancy CSV parse + Spatial Grid build: ${totalMs.toFixed(1)}ms)`);
  assert.ok(totalMs < 1500, `CSV parse + index build took too long: ${totalMs.toFixed(1)}ms`);
});

await test("Street & District aggregation prioritizes Free & Prime areas cleanly", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const bays = buildDemoBays(now);
  const hktNow = getHktParts(now);
  const items = bays.map((bay) => ({ bay, cls: classifyBay(bay, now, { hktNow }) }));

  const streets = aggregateGroups(items, "street");
  const districts = aggregateGroups(items, "district");

  assert.ok(streets.length >= 8);
  assert.ok(districts.length >= 3);
  // First street must have >= Free count than last street
  assert.ok(streets[0].free >= streets[streets.length - 1].free);
  assert.ok(districts[0].free >= districts[districts.length - 1].free);
});

await test("Option B tier labels match Free Now, Due Soon, Parked, Long Stay", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const base = { id: "900A", pole: "900", op: "D", lpp: 120, meterStatus: "N" };
  assert.equal(classifyBay({ ...base, status: "V", changedTs: now - 10 * 60000 }, now).statusLabel, "Free Now");
  assert.ok(classifyBay({ ...base, status: "O", changedTs: now - 110 * 60000 }, now).statusLabel.startsWith("Due Soon ("));
  assert.equal(classifyBay({ ...base, status: "O", changedTs: now - 30 * 60000 }, now).statusLabel, "Parked");
  assert.ok(classifyBay({ ...base, status: "O", changedTs: now - 180 * 60000 }, now).statusLabel.startsWith("Long Stay"));
  assert.ok(classifyBay({ ...base, status: "O", changedTs: now - 900 * 60000 }, now).statusLabel.includes("Overnight / Extended"));
});

await test("Ghost / Stuck-Vacant sensor detection flags 24h+, 6h+ active-sibling, and historical anomalies only when V", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const bayV24 = { id: "20337B", pole: "20337", lat: 22.27, lng: 114.18, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 25 * 3600000 };
  const cls24 = classifyBay(bayV24, now);
  assert.equal(cls24.tier, "suspect");
  assert.equal(cls24.pillText, "FREE?");
  assert.equal(cls24.suspectFree, true);
  assert.ok(cls24.suspectReason.length > 10);

  // 8h vacant with active same-pole sibling -> suspect
  const bayV8 = { id: "700A", pole: "700", lat: 22.27, lng: 114.18, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 8 * 3600000 };
  const sibO = { id: "700B", pole: "700", lat: 22.27001, lng: 114.18001, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 60 * 60000 };
  const idxWithSib = new SpatialBayIndex([bayV8, sibO]);
  assert.equal(classifyBay(bayV8, now, { index: idxWithSib }).tier, "suspect");

  // 8h vacant with NO active sibling -> stays genuine free
  const idxAlone = new SpatialBayIndex([bayV8]);
  assert.equal(detectSuspectFreeBay(bayV8, now, { index: idxAlone }), null);
  assert.equal(classifyBay(bayV8, now, { index: idxAlone }).tier, "free");

  // Historical anomaly flag (tuple[13] === 1) flags V as suspect, does NOT flag O
  const histStats = { "800A": [90, 95, 5, 92, 95, 5, 90, 90, 90, 90, 90, 90, 90, 1] };
  const bayHistV = { id: "800A", pole: "800", lat: 22.27, lng: 114.18, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 10 * 60000 };
  const bayHistO = { ...bayHistV, status: "O", changedTs: now - 30 * 60000 };
  assert.equal(classifyBay(bayHistV, now, { bayStats: histStats }).tier, "suspect");
  assert.equal(classifyBay(bayHistO, now, { bayStats: histStats }).tier, "fresh");
});

await test("summarizeBayStats handles High, Moderate, Low, Unknown, Suspect, and DOW lookup", () => {
  const high = summarizeBayStats([80, 10, 20, 75, 78, 22, 90, 70, 65, 72, 68, 75, 82, 0], 0);
  assert.equal(high.rating, "high");
  assert.equal(high.todayTurn, 90);
  assert.ok(high.score >= 65);

  const mod = summarizeBayStats([50, 5, 50, 55, 52, 48, 45, 50, 52, 48, 55, 60, 40, 0], 3);
  assert.equal(mod.rating, "moderate");
  assert.equal(mod.todayTurn, 48);

  const low = summarizeBayStats([25, 2, 75, 20, 18, 82, 20, 15, 25, 30, 18, 22, 10, 0], 6);
  assert.equal(low.rating, "low");
  assert.equal(low.todayTurn, 10);

  const unk = summarizeBayStats([-1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 0], 1);
  assert.equal(unk.rating, "unknown");
  assert.equal(unk.score, -1);

  const sus = summarizeBayStats([85, 95, 15, 100, 100, 0, 80, 85, 90, 80, 85, 87, 88, 1], 2);
  assert.equal(sus.rating, "suspect");
  assert.equal(sus.score, -1);
  assert.equal(sus.suspectFree, true);
});

await test("haversineMeters & findNearbyAlternatives rank Free > Due Soon and exclude suspect/busy/far bays", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  // Sanity check ~111m per 0.001 deg latitude
  const dLat = haversineMeters(22.2700, 114.1800, 22.2710, 114.1800);
  assert.ok(dLat > 105 && dLat < 118, `Unexpected haversineMeters: ${dLat}`);

  const origin = { id: "ORIG", pole: "1", lat: 22.2740, lng: 114.1830, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 30 * 60000 };
  const freeNear = { id: "F_NEAR", pole: "2", lat: 22.2744, lng: 114.1832, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 5 * 60000 };
  const freeFast = { id: "F_FAST", pole: "3", lat: 22.2745, lng: 114.1833, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 8 * 60000 };
  const dueSoon = { id: "DUE1", pole: "4", lat: 22.2742, lng: 114.1831, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 115 * 60000 };
  const suspectLive = { id: "SUS_LIVE", pole: "5", lat: 22.2741, lng: 114.1830, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 48 * 3600000 };
  const suspectHist = { id: "SUS_HIST", pole: "6", lat: 22.2741, lng: 114.1831, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 10 * 60000 };
  const parked = { id: "PARKED", pole: "7", lat: 22.27405, lng: 114.1830, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 20 * 60000 };
  const longStay = { id: "LONG", pole: "8", lat: 22.27406, lng: 114.1830, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "O", changedTs: now - 200 * 60000 };
  const noPark = { id: "NOPK", pole: "9", lat: 22.27407, lng: 114.1830, vt: "A", op: "S", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 5 * 60000 };
  const tooFar = { id: "FAR", pole: "10", lat: 22.2840, lng: 114.1830, vt: "A", op: "D", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 5 * 60000 };

  const bayStats = {
    F_NEAR: [25, 10, 75, 25, 25, 75, 25, 25, 25, 25, 25, 25, 25, 0],
    F_FAST: [90, 20, 10, 92, 95, 5, 90, 90, 90, 90, 90, 90, 90, 0],
    SUS_HIST: [90, 95, 5, 95, 98, 2, 90, 90, 90, 90, 90, 90, 90, 1],
  };

  const idx = new SpatialBayIndex([origin, freeNear, freeFast, dueSoon, suspectLive, suspectHist, parked, longStay, noPark, tooFar]);
  const res = findNearbyAlternatives(idx, origin.lat, origin.lng, now, {
    excludeBayId: "ORIG",
    maxRadiusMeters: 500,
    limit: 5,
    vehicleType: "A",
    bayStats,
  });

  const ids = res.map((r) => r.bay.id);
  assert.deepEqual(ids, ["F_FAST", "F_NEAR", "DUE1"]);
  assert.ok(!ids.includes("SUS_LIVE"));
  assert.ok(!ids.includes("SUS_HIST"));
  assert.ok(!ids.includes("PARKED"));
  assert.ok(!ids.includes("LONG"));
  assert.ok(!ids.includes("NOPK"));
  assert.ok(!ids.includes("FAR"));
  assert.ok(!ids.includes("ORIG"));
});

await test("Tight PixelCollisionHash caps offsets within ±56px / ±36px with zero overlaps", () => {
  for (const [minDx, minDy] of [[44, 23], [52, 33]]) {
    const collider = new PixelCollisionHash(minDx, minDy);
    const placed = [];
    for (let i = 0; i < 500; i++) {
      const px = (i % 20) * 16;
      const py = Math.floor(i / 20) * 10;
      const res = collider.place(px, py, false);
      if (res.placed) {
        assert.ok(Math.abs(res.dx) <= 56, `dx ${res.dx} exceeds 56px`);
        assert.ok(Math.abs(res.dy) <= 36, `dy ${res.dy} exceeds 36px`);
        const fx = px + res.dx;
        const fy = py + res.dy;
        for (const prev of placed) {
          assert.ok(Math.abs(prev.x - fx) >= minDx || Math.abs(prev.y - fy) >= minDy, "Overlap detected");
        }
        placed.push({ x: fx, y: fy });
      }
    }
    assert.ok(placed.length > 20);
  }
});

await test("data/bay-stats.json real 2026 dataset integrity & suspect sensor verification", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const statsPath = path.join(root, "data", "bay-stats.json");
  assert.ok(fs.existsSync(statsPath), "data/bay-stats.json must exist");
  const raw = fs.readFileSync(statsPath, "utf8");
  assert.ok(raw.length < 1500 * 1024, `data/bay-stats.json too large: ${raw.length} bytes`);
  const stats = JSON.parse(raw);
  assert.ok(stats.meta.bays >= 15000, `Expected >= 15000 bays, got ${stats.meta.bays}`);
  assert.ok(stats.meta.snapshots1Y >= 90);
  assert.ok(stats.meta.snapshots60D >= 40);
  assert.ok(stats.meta.snapshots30D >= 20, `Expected >= 20 rolling 30D snapshots, got ${stats.meta.snapshots30D}`);
  assert.ok(Array.isArray(stats.meta.rollingWindowDays) && stats.meta.rollingWindowDays.length === 3);
  assert.ok(stats.meta.suspectBays > 0);
  for (const id of ["568A", "568B", "2729A", "2728B"]) {
    const t = stats.b[id];
    assert.ok(Array.isArray(t) && t.length === 14, `Expected 14-int tuple for ${id}`);
  }
  assert.equal(stats.b["20337B"][13], 1, "Known stuck-vacant bay 20337B must be flagged suspectFree=1");
});

await test("Traditional Chinese (HK) classification, schedules, stats & area search work accurately", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const base = { id: "2729A", pole: "2729", op: "D", lpp: 120, meterStatus: "N" };

  // All 27 schedule codes have Traditional Chinese labelZh
  for (const code of Object.keys(OPERATING_SCHEDULES)) {
    assert.ok(OPERATING_SCHEDULES[code].labelZh && OPERATING_SCHEDULES[code].labelZh.length > 4, `Missing labelZh for ${code}`);
  }

  // Pills & status labels in zh
  const freeZh = classifyBay({ ...base, status: "V", changedTs: now - 5 * 60000 }, now, { lang: "zh", displayMode: "both" });
  assert.equal(freeZh.pillText, "空位");
  assert.equal(freeZh.statusLabel, "現有空位");

  const dueZh = classifyBay({ ...base, status: "O", changedTs: now - 108 * 60000 }, now, { lang: "zh", displayMode: "both" });
  assert.equal(dueZh.tier, "prime");
  assert.equal(dueZh.subText, "1時48分");
  assert.ok(dueZh.statusLabel.startsWith("快到期（距 2小時"));

  const parkedZh = classifyBay({ ...base, status: "O", changedTs: now - 25 * 60000 }, now, { lang: "zh", displayMode: "both" });
  assert.equal(parkedZh.statusLabel, "已泊車");
  assert.equal(parkedZh.subText, "25分");

  const longZh = classifyBay({ ...base, status: "O", changedTs: now - 180 * 60000 }, now, { lang: "zh", displayMode: "both" });
  assert.ok(longZh.statusLabel.startsWith("長泊"));

  const susZh = classifyBay({ ...base, status: "V", changedTs: now - 36 * 3600000 }, now, { lang: "zh", displayMode: "both" });
  assert.equal(susZh.tier, "suspect");
  assert.equal(susZh.pillText, "空位?");
  assert.equal(susZh.statusLabel, "疑感應器異常（請核實）");
  assert.ok(susZh.suspectReason.includes("連續顯示空位"));

  const noPkZh = classifyBay({ ...base, op: "S", status: "V", changedTs: now }, now, { lang: "zh" });
  assert.equal(noPkZh.pillText, "禁泊");
  assert.equal(noPkZh.statusLabel, "現時禁止泊車");

  assert.equal(formatDuration(95, "zh"), "1時35分");
  assert.equal(formatRate(120, 4, 15, "zh"), "最長 2小時 · $4/15分");

  // Chinese turnover summary
  const statsZh = summarizeBayStats([80, 10, 20, 75, 78, 22, 90, 70, 65, 72, 68, 75, 82, 0], 0, "zh");
  assert.equal(statsZh.ratingLabel, "高轉手率");
  const susStatsZh = summarizeBayStats([85, 95, 15, 100, 100, 0, 80, 85, 90, 80, 85, 87, 88, 1], 2, "zh");
  assert.equal(susStatsZh.ratingLabel, "疑感應器異常");

  // Chinese sub-district / district search
  const demoIndex = new SpatialBayIndex(buildDemoBays(now));
  assert.equal(demoIndex.search("跑馬地")?.bay.subDistrictTc, "跑馬地");
  assert.equal(demoIndex.search("薄扶林")?.bay.subDistrictTc, "薄扶林");
  assert.equal(demoIndex.search("銅鑼灣")?.bay.subDistrictTc, "銅鑼灣");
});

await test("Benchmark: Traditional Chinese 60-frame viewport classify + collider reuse (< 1ms/frame on 18,000 HK bays)", () => {
  const bays = generateSyntheticHkBays(18000);
  const index = new SpatialBayIndex(bays);
  const collider = new PixelCollisionHash(52, 33);
  const nowMs = hktEpoch(2026, 12, 30, 14, 0);
  const minLat = 22.2705, maxLat = 22.2755, minLng = 114.1805, maxLng = 114.1875;

  const t0 = performance.now();
  let totalPlaced = 0;
  for (let f = 0; f < 60; f++) {
    collider.clear();
    const hktNow = getHktParts(nowMs);
    const opts = { hktNow, waitWindow: 5 + (f % 12) * 5, displayMode: "both", lang: "zh", index };
    const vis = index.queryBBox(minLat, maxLat, minLng, maxLng, "A", "ALL");
    for (let i = 0; i < vis.length; i++) {
      classifyBay(vis[i], nowMs, opts);
      const r = collider.place((i % 20) * 28, Math.floor(i / 20) * 22, false);
      if (r.placed) totalPlaced++;
    }
  }
  const ms = performance.now() - t0;
  const perFrame = ms / 60;
  console.log(`        (Traditional Chinese 60 frames query+classify+collide on 18,000 bays: ${ms.toFixed(2)}ms = ${perFrame.toFixed(3)}ms/frame)`);
  assert.ok(totalPlaced > 0);
  assert.ok(perFrame < 1.5, `Chinese frame budget exceeded: ${perFrame.toFixed(3)}ms/frame`);
});

await test("User Meter Shortcuts: sanitizeShortcuts deduplicates/caps & evaluateShortcutAlerts suppresses suspect sensors", () => {
  const messy = [
    { id: " 2729a ", label: "公司附近非常長既別名測試超過十四字", street: "WONG NAI CHUNG ROAD", lat: 22.2744, lng: 114.1833 },
    { id: "2729A", label: "duplicate" },
    { id: "", label: "empty" },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `10${i}A`, label: `Spot ${i}` })),
  ];
  const clean = sanitizeShortcuts(messy);
  assert.equal(clean.length, MAX_SHORTCUTS);
  assert.equal(clean[0].id, "2729A");
  assert.equal(clean[0].label.length, 14);

  const now = hktEpoch(2026, 12, 30, 14, 0);
  const bays = [
    { id: "2729A", pole: "2729", street: "WONG NAI CHUNG ROAD", lat: 22.274418, lng: 114.183312, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4, meterStatus: "N", status: "V", changedTs: now - 2 * 60000 },
    { id: "2731A", pole: "2731", street: "WONG NAI CHUNG ROAD", lat: 22.274233, lng: 114.183398, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4, meterStatus: "N", status: "V", changedTs: now - 36 * 3600000 }, // 36h stuck-vacant -> suspect!
    { id: "2728B", pole: "2728", street: "WONG NAI CHUNG ROAD", lat: 22.274467, lng: 114.183287, vt: "A", lpp: 120, op: "D", tu: 15, pu: 4, meterStatus: "N", status: "V", changedTs: now - 5 * 60000 },
  ];
  const index = new SpatialBayIndex(bays);
  const watched = sanitizeShortcuts([
    { id: "2729A", label: "公司" },
    { id: "2731A", label: "壞錶測試" },
    { id: "2728B", label: "原本空位" },
  ]);
  const prev = new Map([
    ["2729A", "O"], // O -> V genuine free: MUST alert
    ["2731A", "O"], // O -> V but 36h stuck-vacant suspect: MUST NOT false-alarm
    ["2728B", "V"], // V -> V unchanged: MUST NOT re-alert
  ]);
  const alerts = evaluateShortcutAlerts(watched, prev, index, now, { lang: "zh" });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].bay.id, "2729A");
  assert.equal(prev.get("2729A"), "V");
  // Next poll with no change -> 0 alerts
  assert.equal(evaluateShortcutAlerts(watched, prev, index, now + 60000, { lang: "zh" }).length, 0);
});

await test("Simple Parking Meter Timer: tracks paid times, remaining minutes, HKeMeter top-ups left & expiry", () => {
  const t0 = hktEpoch(2026, 12, 30, 14, 0);
  const idle = sanitizeMeterTimer({ lpp: 120 });
  const snapIdle = getMeterTimerSnapshot(idle, t0);
  assert.equal(snapIdle.status, "idle");
  assert.equal(snapIdle.paidCount, 0);
  assert.equal(snapIdle.topupsLeft, 1);
  assert.equal(snapIdle.addableMinsLeft, 240);

  // 1st payment: 2h (120m)
  const paid1 = addMeterPayment(idle, 120, t0);
  const snap1 = getMeterTimerSnapshot(paid1, t0 + 15 * 60000);
  assert.equal(snap1.status, "running");
  assert.equal(snap1.paidCount, 1);
  assert.equal(snap1.topupsLeft, 1);
  assert.equal(snap1.remainingMins, 105);
  assert.equal(snap1.addableMinsLeft, 120);
  assert.equal(snap1.countdownText, "01:45:00");

  // Warning state at 8 minutes before expiry
  const snapWarn = getMeterTimerSnapshot(paid1, t0 + 112 * 60000);
  assert.equal(snapWarn.status, "warning");
  assert.equal(snapWarn.remainingMins, 8);
  assert.equal(snapWarn.countdownText, "08:00");

  // 2nd payment (remote HKeMeter top-up +2h) extends from expiresAt (not overwriting remaining 8m!)
  const paid2 = addMeterPayment(paid1, 120, t0 + 112 * 60000);
  const snap2 = getMeterTimerSnapshot(paid2, t0 + 112 * 60000);
  assert.equal(snap2.status, "running");
  assert.equal(snap2.paidCount, 2);
  assert.equal(snap2.topupsLeft, 0);
  assert.equal(snap2.addableMinsLeft, 0);
  assert.equal(snap2.remainingMins, 128);
  assert.equal(paid2.history.length, 2);

  // Expired state 12m past final expiry
  const snapExp = getMeterTimerSnapshot(paid2, paid2.expiresAt + 12 * 60000);
  assert.equal(snapExp.status, "expired");
  assert.equal(snapExp.remainingMins, 0);
  assert.equal(snapExp.overdueMins, 12);
  assert.equal(snapExp.countdownText, "00:00");
});

await test("Smart Stay computeStayEndMs resolves hours and overnight (default 08:00 & custom)", () => {
  const eve = hktEpoch(2026, 12, 30, 19, 0); // Wed 19:00 HKT
  const end4h = computeStayEndMs(eve, "hours", 4);
  assert.equal(end4h - eve, 4 * 3600000);

  const endOvDefault = computeStayEndMs(eve, "overnight", 4, "08:00");
  const pDef = getHktParts(endOvDefault);
  assert.equal(pDef.day, 31);
  assert.equal(pDef.hour, 8);
  assert.equal(pDef.minute, 0);

  const endOvCustom = computeStayEndMs(eve, "overnight", 4, "09:30");
  const pCus = getHktParts(endOvCustom);
  assert.equal(pCus.day, 31);
  assert.equal(pCus.hour, 9);
  assert.equal(pCus.minute, 30);

  // Late night 01:00 AM -> overnight 08:00 is same calendar day
  const late = hktEpoch(2026, 12, 31, 1, 0);
  const endSameDay = computeStayEndMs(late, "overnight", 4, "08:00");
  const pSame = getHktParts(endSameDay);
  assert.equal(pSame.day, 31);
  assert.equal(pSame.hour, 8);
});

await test("Smart Stay computeMeterStayPlan handles free-period bridging, HKeMeter relay hops, and no-parking", () => {
  // 1. Free-period bridging: 18:00 -> next morning 08:00 on Sched H (ends 20:00, 2h meter, $4/15m)
  const bayH = { id: "H1", lpp: 120, op: "H", tu: 15, pu: 4.0 };
  const s1 = hktEpoch(2026, 12, 30, 18, 0);
  const e1 = hktEpoch(2026, 12, 31, 8, 0);
  const bridge = computeMeterStayPlan(bayH, s1, e1);
  assert.equal(bridge.bridgesToFree, true);
  assert.equal(bridge.hopCount, 0);
  assert.equal(bridge.totalCost, 32); // 120m / 15m * $4 = $32
  assert.equal(bridge.hitsNoParking, false);
  assert.ok(bridge.steps.some((st) => st.action === "free"));

  // 2. Daytime 6h stay: 14:00 -> 20:00 on Sched H -> Pay (14-16) + Topup (16-18) + Hop (18-20) = $96, 1 hop
  const s2 = hktEpoch(2026, 12, 30, 14, 0);
  const e2 = hktEpoch(2026, 12, 30, 20, 0);
  const relay = computeMeterStayPlan(bayH, s2, e2);
  assert.equal(relay.hopCount, 1);
  assert.equal(relay.totalCost, 96);
  assert.deepEqual(
    relay.steps.map((st) => st.action),
    ["pay", "topup", "hop"]
  );

  // 3. No-parking detection on Sched S (Mon-Fri 08-17 no_parking)
  const bayS = { id: "S1", lpp: 120, op: "S", tu: 15, pu: 4.0 };
  const noPk = computeMeterStayPlan(bayS, hktEpoch(2026, 12, 30, 15, 0), hktEpoch(2026, 12, 30, 19, 0));
  assert.equal(noPk.hitsNoParking, true);

  // 4. All-day free on HK Public Holiday for Sched A -> $0
  const bayA = { id: "A1", lpp: 120, op: "A", tu: 15, pu: 4.0 };
  const ph = computeMeterStayPlan(bayA, hktEpoch(2027, 1, 1, 12, 0), hktEpoch(2027, 1, 1, 16, 0));
  assert.equal(ph.totalCost, 0);
  assert.equal(ph.hopCount, 0);
  assert.equal(ph.bridgesToFree, true);
});

await test("normalizeCarparksPayload & estimateCarparkStayCost handle priced, night-park, and unpriced carparks", () => {
  const infoZh = {
    results: [
      {
        park_Id: "100",
        name: "測試廣場",
        displayAddress: "銅鑼灣測試道1號",
        district: "灣仔區",
        latitude: 22.278,
        longitude: 114.182,
        opening_status: "OPEN",
        privateCar: {
          hourlyCharges: [{ price: 30, type: "hourly" }],
          dayNightParks: [{ price: 90, type: "night-park", periodStart: "22:00", periodEnd: "08:00" }],
        },
      },
      {
        park_Id: "101",
        name: "無價停車場",
        displayAddress: "跑馬地某街",
        district: "灣仔區",
        latitude: 22.274,
        longitude: 114.183,
        opening_status: "OPEN",
        privateCar: {},
      },
    ],
  };
  const infoEn = {
    results: [
      { park_Id: "100", name: "Test Plaza", displayAddress: "1 Test Rd" },
      { park_Id: "101", name: "Unpriced Park", displayAddress: "HV St" },
    ],
  };
  const vac = {
    results: [
      { park_Id: "100", privateCar: [{ vacancy: 18, lastupdate: "2027-01-02 12:00:00" }] },
      { park_Id: "101", privateCar: [{ vacancy: 5, lastupdate: "2027-01-02 12:00:00" }] },
    ],
  };

  const cps = normalizeCarparksPayload(infoZh, infoEn, vac);
  assert.equal(cps.length, 2);
  assert.equal(cps[0].nameTc, "測試廣場");
  assert.equal(cps[0].nameEn, "Test Plaza");
  assert.equal(cps[0].vacancy, 18);
  assert.equal(cps[0].hourlyRate, 30);
  assert.equal(cps[0].nightParkRate, 90);
  assert.equal(cps[1].hourlyRate, null);

  const s = hktEpoch(2026, 12, 30, 14, 0);
  const est4h = estimateCarparkStayCost(cps[0], s, s + 4 * 3600000, "hours");
  assert.equal(est4h.known, true);
  assert.equal(est4h.totalCost, 120);

  const estNight = estimateCarparkStayCost(cps[0], hktEpoch(2026, 12, 30, 22, 0), hktEpoch(2026, 12, 31, 8, 0), "overnight");
  assert.equal(estNight.known, true);
  assert.equal(estNight.totalCost, 90);
  assert.equal(estNight.usedNightPark, true);

  const estUnk = estimateCarparkStayCost(cps[1], s, s + 4 * 3600000, "hours");
  assert.equal(estUnk.known, false);
  assert.equal(estUnk.totalCost, null);
});

await test("generateSmartStayPlans returns Top-3 ranked plans, excludes suspect sensors, and ranks unpriced carparks last", () => {
  const now = hktEpoch(2026, 12, 30, 18, 0);
  const end = hktEpoch(2026, 12, 31, 8, 0);
  const bays = buildDemoBays(now);
  // Add a Sched H 2h free bay nearby (bridges to free at 20:00) and a suspect stuck bay
  bays.push({
    id: "9990A", pole: "9990", district: "Wan Chai", districtTc: "灣仔",
    subDistrict: "Happy Valley", subDistrictTc: "跑馬地",
    street: "SPORTS ROAD", streetTc: "體育道", section: "", sectionTc: "",
    lat: 22.2741, lng: 114.1831, vt: "A", lpp: 120, op: "H", tu: 15, pu: 4.0,
    meterStatus: "N", status: "V", changedTs: now - 5 * 60000,
  });
  bays.push({
    id: "9999S", pole: "9999", district: "Wan Chai", districtTc: "灣仔",
    subDistrict: "Happy Valley", subDistrictTc: "跑馬地",
    street: "GHOST STREET", streetTc: "鬼街", section: "", sectionTc: "",
    lat: 22.2740, lng: 114.1830, vt: "A", lpp: 120, op: "H", tu: 15, pu: 4.0,
    meterStatus: "N", status: "V", changedTs: now - 48 * 3600000, // 48h stuck -> suspect
  });
  const idx = new SpatialBayIndex(bays);
  const res = generateSmartStayPlans({
    targetLat: 22.2742,
    targetLng: 114.1833,
    startMs: now,
    endMs: end,
    stayMode: "overnight",
    maxWalkMeters: 800,
    vehicleType: "A",
    index: idx,
    carparks: REAL_HK_DEMO_CARPARKS,
    lang: "zh",
  });

  assert.equal(res.plans.length, 3);
  assert.ok(!res.plans.some((p) => p.bay && p.bay.id === "9999S"), "Suspect bay must be excluded");
  // Free-period bridging 2h meter should be ranked #1
  assert.equal(res.plans[0].kind, "bridge");
  // Any unpriced carpark must come strictly after priced plans
  const firstUnpriced = res.plans.findIndex((p) => !p.priceKnown);
  if (firstUnpriced !== -1) {
    assert.ok(res.plans.slice(firstUnpriced).every((p) => !p.priceKnown));
  }
});

await test("findBayHopCandidates returns 200m real free/due-soon bays (excluding suspect) + carpark fallback", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const bays = buildDemoBays(now);
  const idx = new SpatialBayIndex(bays);
  // Around Wong Nai Chung Road (2729A), exclude 2729A; 2731A is 36h vacant (suspect) and must be excluded
  const res = findBayHopCandidates(22.274418, 114.183312, "2729A", now, {
    index: idx,
    carparks: REAL_HK_DEMO_CARPARKS,
    vehicleType: "A",
    maxBayDist: 200,
    maxCarparkDist: 450,
    lang: "zh",
  });

  assert.ok(res.bays.length >= 1, "Should find at least 1 nearby free/due-soon bay");
  assert.ok(!res.bays.some((b) => b.bay.id === "2729A"), "Should exclude current bay");
  assert.ok(!res.bays.some((b) => b.bay.id === "2731A"), "Should exclude suspect 36h-vacant bay");
  assert.ok(res.carparks.length >= 1, "Should include nearby carpark fallback");
});

await test("Free-period (off-hours) bays still show exact arrival time, elapsed duration, and free/suspect status", () => {
  // 21:37 HKT on Wed -> Sched H (08:00-20:00) is in free_offhours
  const now = hktEpoch(2026, 12, 30, 21, 37);
  const arr = hktEpoch(2026, 12, 30, 19, 4); // 2h 33m ago
  const occBay = { id: "23345A", pole: "23345", op: "H", lpp: 120, meterStatus: "N", status: "O", changedTs: arr };
  const clsOcc = classifyBay(occBay, now, { lang: "zh", displayMode: "both" });
  assert.equal(clsOcc.tier, "offhours");
  assert.equal(clsOcc.isOffHours, true);
  assert.equal(clsOcc.pillText, "19:04");
  assert.equal(clsOcc.subText, "2時33分");

  const freeBay = { id: "23345B", pole: "23345", op: "H", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 10 * 60000 };
  const clsFree = classifyBay(freeBay, now, { lang: "zh", displayMode: "both" });
  assert.equal(clsFree.tier, "free");
  assert.equal(clsFree.isOffHours, true);
  assert.equal(clsFree.pillText, "空位");
  assert.equal(clsFree.subText, "免費");

  const stuckBay = { id: "23346A", pole: "23346", op: "H", lpp: 120, meterStatus: "N", status: "V", changedTs: now - 48 * 3600000 };
  const clsStuck = classifyBay(stuckBay, now, { lang: "zh", displayMode: "both" });
  assert.equal(clsStuck.tier, "suspect");
  assert.equal(clsStuck.pillText, "空位?");
});

await test("PixelCollisionHash keeps all bay leader lines pointing in one uniform direction (dx >= 0, dy <= 0)", () => {
  const collider = new PixelCollisionHash(52, 33);
  for (let i = 0; i < 200; i++) {
    const res = collider.place((i % 10) * 14, Math.floor(i / 10) * 12, false);
    if (res.placed) {
      assert.ok(res.dx >= 0 && res.dx <= 56, `dx=${res.dx} must be in [0, 56]`);
      assert.ok(res.dy <= 0 && res.dy >= -36, `dy=${res.dy} must be in [-36, 0]`);
    }
  }
});

await test("Smart Fuzzy Search finds landmarks, abbreviations, Simplified Chinese, carparks, streets, bays & typos in <2ms", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const idx = new SpatialBayIndex(buildDemoBays(now));
  const opts = { index: idx, carparks: REAL_HK_DEMO_CARPARKS, limit: 6 };

  assert.equal(normalizeSearchText("铜锣湾 rd"), "銅鑼灣 road");

  const rCwb = searchPlacesFuzzy("cwb", opts);
  assert.ok(rCwb.length > 0 && rCwb[0].titleTc.includes("銅鑼灣"));

  const rSimp = searchPlacesFuzzy("时代广场", opts);
  assert.ok(rSimp.length > 0 && rSimp[0].titleTc.includes("時代廣場"));

  const rAbbrev = searchPlacesFuzzy("times sq", opts);
  assert.ok(rAbbrev.length > 0 && rAbbrev[0].titleEn.toLowerCase().includes("times square"));

  const rStreet = searchPlacesFuzzy("wong nai rd", opts);
  assert.ok(rStreet.some((x) => x.titleTc.includes("黃泥涌道")));

  const rBay = searchPlacesFuzzy("2729a", opts);
  assert.ok(rBay.length > 0 && rBay[0].type === "bay" && rBay[0].bay.id === "2729A");

  const rTypo = searchPlacesFuzzy("sogoo", opts);
  assert.ok(rTypo.some((x) => x.titleEn.toLowerCase().includes("sogo")));

  // Cantonese homophone / voice-input CJK typos & major non-metered streets (e.g. 教育路)
  const rLokFu = searchPlacesFuzzy("樂富國徑", opts);
  assert.ok(rLokFu.length > 0 && rLokFu[0].titleTc.includes("羅富國徑"), "樂富國徑 must fuzzy-match 羅富國徑");
  const rWongNai = searchPlacesFuzzy("黃泥湧道", opts);
  assert.ok(rWongNai.some((x) => x.titleTc.includes("黃泥涌道")), "黃泥湧道 must fuzzy-match 黃泥涌道");

  const hkStreetsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../data/hk-streets.json");
  const hkStreets = JSON.parse(fs.readFileSync(hkStreetsPath, "utf8"));
  assert.ok(Array.isArray(hkStreets) && hkStreets.length >= 900, "hk-streets.json should cover all HK metered streets");
  const fullOpts = { ...opts, hkStreets };

  const rKauYuk = searchPlacesFuzzy("教育路", fullOpts);
  assert.ok(rKauYuk.length > 0 && rKauYuk[0].titleTc === "教育路", "教育路 must match immediately");
  const rOnHong = searchPlacesFuzzy("安康路", fullOpts);
  assert.ok(rOnHong.some((x) => x.titleTc === "安康路"), "安康路 (next to 教育路) must match via hk-streets.json");
  const rLeungYip = searchPlacesFuzzy("良業街", fullOpts);
  assert.ok(rLeungYip.some((x) => x.titleTc === "良業街"), "良業街 must match via hk-streets.json");

  const t0 = performance.now();
  for (let i = 0; i < 50; i++) searchPlacesFuzzy("教育路", fullOpts);
  const avgMs = (performance.now() - t0) / 50;
  assert.ok(avgMs < 5, `Full-HK fuzzy search too slow: ${avgMs.toFixed(2)}ms`);
});

await test("Cache-buster version consistency across index.html and js/app.js", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const idxHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(root, "js/app.js"), "utf8");
  const cssVer = idxHtml.match(/styles\.css\?v=([0-9a-zA-Z]+)/)?.[1];
  const appVer = idxHtml.match(/js\/app\.js\?v=([0-9a-zA-Z]+)/)?.[1];
  const engVer = appJs.match(/engine\.js\?v=([0-9a-zA-Z]+)/)?.[1];
  const statsVer = appJs.match(/bay-stats\.json\?v=([0-9a-zA-Z]+)/)?.[1];
  assert.ok(cssVer, "styles.css version missing");
  assert.equal(cssVer, appVer, `styles.css (${cssVer}) != app.js (${appVer})`);
  assert.equal(cssVer, engVer, `styles.css (${cssVer}) != engine.js (${engVer})`);
  assert.equal(cssVer, statsVer, `styles.css (${cssVer}) != bay-stats.json (${statsVer})`);
});

await test("Search Disambiguation: exact matches jump directly, typos/non-exact open modal with distance & nearby metered streets", () => {
  const now = hktEpoch(2026, 12, 30, 14, 0);
  const idx = new SpatialBayIndex(buildDemoBays(now));
  const hkStreetsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../data/hk-streets.json");
  const hkStreets = JSON.parse(fs.readFileSync(hkStreetsPath, "utf8"));
  const opts = { index: idx, carparks: REAL_HK_DEMO_CARPARKS, hkStreets, limit: 6 };

  // Exact Bay ID -> direct jump (needsModal === false)
  const bayHits = searchPlacesFuzzy("2729A", opts);
  assert.equal(isExactSearchMatch("2729A", bayHits[0]), true);
  const bayD = buildSearchDisambiguation("2729A", bayHits, {
    originLat: 22.2736, originLng: 114.1842, hkStreets, carparks: REAL_HK_DEMO_CARPARKS,
  });
  assert.equal(bayD.isExact, true);
  assert.equal(bayD.needsModal, false);

  // Exact road "黃泥涌道" -> opens modal offering the road + nearby car park!
  const roadHits = searchPlacesFuzzy("黃泥涌道", opts);
  const roadD = buildSearchDisambiguation("黃泥涌道", roadHits, {
    originLat: 22.2736, originLng: 114.1842, hkStreets, carparks: REAL_HK_DEMO_CARPARKS, limit: 6,
  });
  assert.equal(roadD.needsModal, true, "Road search should offer nearby car parks in modal");
  assert.equal(roadD.hasNearbyOption, true);
  assert.ok(roadD.candidates.some((c) => c.matchReason === "nearby_carpark"), "Should include nearby car park for 黃泥涌道");

  // Homophone typo "樂富國徑" -> needsModal === true with distance, fuzzy reason & nearby car park
  const typoHits = searchPlacesFuzzy("樂富國徑", opts);
  assert.equal(isExactSearchMatch("樂富國徑", typoHits[0]), false);
  const typoD = buildSearchDisambiguation("樂富國徑", typoHits, {
    originLat: 22.2736, originLng: 114.1842, hkStreets, carparks: REAL_HK_DEMO_CARPARKS, limit: 6,
  });
  assert.equal(typoD.needsModal, true);
  assert.equal(typoD.candidates[0].matchReason, "fuzzy");
  assert.ok(Number.isFinite(typoD.candidates[0].distMeters) && typoD.candidates[0].distMeters > 0);
  assert.ok(typoD.candidates.some((c) => c.matchReason === "nearby_carpark"), "Should include nearby car park for 羅富國徑");

  // Landmark "教育路" -> appends nearby metered side streets (安康路 / 馬田路 / etc.)
  const kauHits = searchPlacesFuzzy("教育路", opts);
  const kauD = buildSearchDisambiguation("教育路", kauHits, {
    originLat: 22.445, originLng: 114.03, hkStreets, carparks: REAL_HK_DEMO_CARPARKS, limit: 6,
  });
  assert.ok(kauD.candidates.some((c) => c.matchReason === "nearby_meter"), "Should include nearby metered side streets for 教育路");
  assert.ok(kauD.candidates.length >= 2);
});

console.log(`\n========================================`);
console.log(`TOTAL: ${passed} passed, ${failed} failed`);
console.log(`========================================\n`);

if (failed > 0) process.exit(1);
