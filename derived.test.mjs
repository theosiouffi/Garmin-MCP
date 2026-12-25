import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {Encoder, Profile} from "@garmin/fitsdk";
import {zipSync} from "fflate";
import {createWorker} from "./worker.mjs";
import {pickNumbers, chunkRange, runBudget, bucketize, TYPE_KEY} from "./derived.mjs";

const env = {GARMIN_API_KEY: "synthetic.key", MCP_ACCESS_TOKEN: "T".repeat(43)};

// ---------- Task 1: shared pieces ----------

test("pickNumbers emits only numbers and allowed enums", () => {
  const spec = {
    ok: "a.ok",
    status: {path: "a.status", enum: new Set(["balanced", "unbalanced", "low", "poor"])},
    name: "a.name", url: "a.url", obj: "a.obj", arr: "a.arr",
    nan: "a.nan", inf: "a.inf", nil: "a.nil", numstr: "a.numstr", bool: "a.bool"
  };
  const source = {a: {ok: 42, status: "BALANCED", name: "Alice", url: "https://x", obj: {lat: 1}, arr: [1, 2],
    nan: NaN, inf: Infinity, nil: null, numstr: "12", bool: true}};
  assert.deepEqual(pickNumbers(source, spec), {ok: 42, status: "balanced"});
});

test("pickNumbers keeps strict ISO dates only", () => {
  const spec = {day: "calendarDate", stamp: "startTime", spaced: "window.end"};
  const source = {calendarDate: "2026-12-06", startTime: "2026-12-06T10:00:00", window: {end: "2026-12-06 10:00:00"}};
  assert.deepEqual(pickNumbers(source, spec), {day: "2026-12-06"});
});

test("pickNumbers ignores inherited and prototype paths", () => {
  Object.prototype.polluted = 42;
  try {
    assert.deepEqual(pickNumbers({}, {a: "polluted", b: "__proto__.x", c: "constructor.name"}), {});
  } finally {
    delete Object.prototype.polluted;
  }
});

test("pickNumbers datePrefix keeps only the date part", () => {
  const spec = {day: {path: "a.stamp", datePrefix: true}};
  assert.deepEqual(pickNumbers({a: {stamp: "2026-12-01 07:00:00"}}, spec), {day: "2026-12-01"});
  assert.deepEqual(pickNumbers({a: {stamp: "2026-12-01T07:00:00.0"}}, spec), {day: "2026-12-01"});
  assert.deepEqual(pickNumbers({a: {stamp: "2026-12-01"}}, spec), {day: "2026-12-01"});
  assert.deepEqual(pickNumbers({a: {stamp: "2026-12-01x"}}, spec), {});
  assert.deepEqual(pickNumbers({a: {stamp: "Monday"}}, spec), {});
  assert.deepEqual(pickNumbers({a: {stamp: 12}}, spec), {});
});

test("pickNumbers slug rejects anything outside the pattern", () => {
  const spec = {type: {path: "a.type", slug: TYPE_KEY}};
  assert.deepEqual(pickNumbers({a: {type: "running"}}, spec), {type: "running"});
  for (const bad of ["Morning Run", "running<script>", "a".repeat(41), "RUNNING"])
    assert.deepEqual(pickNumbers({a: {type: bad}}, spec), {}, "kept: " + bad);
});

test("chunkRange splits inclusively", () => {
  assert.deepEqual(chunkRange("2026-01-01", "2026-03-01", 28), [
    {start: "2026-01-01", end: "2026-01-28"},
    {start: "2026-01-29", end: "2026-02-25"},
    {start: "2026-02-26", end: "2026-03-01"}
  ]);
  assert.deepEqual(chunkRange("2026-06-15", "2026-06-15", 28), [{start: "2026-06-15", end: "2026-06-15"}]);
});

test("runBudget refuses over budget before any call", async () => {
  let calls = 0;
  const tasks = Array.from({length: 16}, () => async () => { calls++; });
  await assert.rejects(runBudget(tasks), {message: "range_too_long"});
  assert.equal(calls, 0);
});

test("runBudget caps concurrency at 4 and keeps order", async () => {
  let inFlight = 0, peak = 0;
  const tasks = Array.from({length: 10}, (_, i) => () => new Promise((resolve, reject) => {
    inFlight++; peak = Math.max(peak, inFlight);
    setTimeout(() => { inFlight--; if (i === 5) reject(new Error("boom")); else resolve(i); }, (i % 3) * 5);
  }));
  const results = await runBudget(tasks);
  assert.equal(peak, 4);
  assert.deepEqual(results.map((r) => (r.ok ? r.value : "err")), [0, 1, 2, 3, 4, "err", 6, 7, 8, 9]);
  assert.equal(results[5].ok, false);
  assert.ok(results[5].error instanceof Error);
});

test("bucketize weeks are Monday-Sunday in UTC and missing is not zero", () => {
  const rows = [
    {date: "2026-12-02", restingHr: 50},
    {date: "2026-12-08"},
    {date: "2026-12-09", restingHr: 54}
  ];
  const opts = {bucket: "week", startDate: "2026-12-01", endDate: "2026-12-13", metrics: ["restingHr"]};
  const out = bucketize(rows, opts);
  assert.deepEqual(out.buckets, [
    {start: "2026-12-01", end: "2026-12-06", restingHr: 50, restingHrN: 1},
    {start: "2026-12-07", end: "2026-12-13", restingHr: 54, restingHrN: 1}
  ]);
  assert.deepEqual(out.period, {restingHr: {n: 2, mean: 52, min: 50, max: 54}});
  const script = `import {bucketize} from "./derived.mjs";
const rows = [{date:"2026-12-02",restingHr:50},{date:"2026-12-08"},{date:"2026-12-09",restingHr:54}];
console.log(JSON.stringify(bucketize(rows,{bucket:"week",startDate:"2026-12-01",endDate:"2026-12-13",metrics:["restingHr"]})));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: import.meta.dirname, env: {...process.env, TZ: "America/Los_Angeles"}, encoding: "utf8"
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), out);
});

test("bucketize month and day buckets", () => {
  const rows = [{date: "2026-01-30", steps: 100}, {date: "2026-02-02", steps: 200}];
  const month = bucketize(rows, {bucket: "month", startDate: "2026-01-30", endDate: "2026-02-02", metrics: ["steps"]});
  assert.deepEqual(month.buckets, [
    {start: "2026-01-30", end: "2026-01-31", steps: 100, stepsN: 1},
    {start: "2026-02-01", end: "2026-02-02", steps: 200, stepsN: 1}
  ]);
  const day = bucketize(rows, {bucket: "day", startDate: "2026-01-30", endDate: "2026-02-02", metrics: ["steps"]});
  assert.deepEqual(day.buckets, [
    {start: "2026-01-30", end: "2026-01-30", steps: 100, stepsN: 1},
    {start: "2026-01-31", end: "2026-01-31"},
    {start: "2026-02-01", end: "2026-02-01"},
    {start: "2026-02-02", end: "2026-02-02", steps: 200, stepsN: 1}
  ]);
});

// ---------- worker fixture ----------

function fixture(handler) {
  const traffic = [];
  const w = createWorker(async (request) => {
    traffic.push(request);
    if (request.method === "POST") return new Response("fixture.access.token");
    return handler(new URL(request.url), request);
  });
  return {w, traffic};
}

async function call(w, name, args = {}, e = env) {
  const request = new Request("https://mcp.invalid/mcp", {
    method: "POST",
    headers: {Authorization: "Bearer " + e.MCP_ACCESS_TOKEN, "content-type": "application/json"},
    body: JSON.stringify({id: 1, jsonrpc: "2.0", method: "tools/call", params: {name, arguments: args}})
  });
  const msg = await (await w.fetch(request, e)).json();
  return {payload: JSON.parse(msg.result.content[0].text), error: msg.result.isError};
}

// Longest prefix wins; values are bodies, or functions (url) => body | Response.
function router(entries) {
  const sorted = [...entries].sort((a, b) => b[0].length - a[0].length);
  return (url) => {
    for (const [prefix, value] of sorted) {
      if (url.pathname.startsWith(prefix)) {
        const out = typeof value === "function" ? value(url) : value;
        return out instanceof Response ? out : Response.json(out);
      }
    }
    return Response.json({});
  };
}

const gets = (traffic, prefix) => traffic.filter((r) => r.method === "GET" && new URL(r.url).pathname.startsWith(prefix));
const posts = (traffic) => traffic.filter((r) => r.method === "POST");
// output() turns arrays of 5+ objects into {columns, rows}; map them back.
const rowsOf = (b) => (Array.isArray(b) ? b : b.rows.map((r) => Object.fromEntries(b.columns.map((c, i) => [c, r[i]]))));
// output() turns missing keys into null inside columnar rows; absent covers both shapes.
const absent = (v) => v === null || v === undefined;
const SEARCH_PATH = "/activitylist-service/activities/search/activities";
const DETAIL_PATH = "/activity-service/activity/";

// ---------- Task 2: garmin_trends recovery ----------

const D1 = "2026-12-06", D2 = "2026-12-13";
const trendBodies = () => [
  ["/usersummary-service/v2/dailysummaries", {data: [
    {calendarDate: D1, uuid: "uuid-secret-123", userProfilePk: 987654321, startLatitude: 45.12345,
      heartRate: {minValue: 40, maxValue: 150, restingValue: 49},
      stress: {avgLevel: 30, maxLevel: 80},
      bodyBattery: {minValue: 20, maxValue: 90, chargedValue: 60, drainedValue: 40},
      respiration: {avgValue: 14}, pulseOx: {avgValue: 97},
      intensityMinutes: {moderate: 20, vigorous: 10},
      movement: {steps: {goal: 10000, value: 8000}},
      calories: {burnedActive: 500}},
    {calendarDate: D2,
      heartRate: {minValue: 42, maxValue: 155, restingValue: 51},
      stress: {avgLevel: 35, maxLevel: 85},
      bodyBattery: {minValue: 25, maxValue: 95, chargedValue: 65, drainedValue: 45},
      respiration: {avgValue: 15}, pulseOx: {avgValue: 98},
      intensityMinutes: {moderate: 30, vigorous: 15},
      movement: {steps: {goal: 10000, value: 9000}},
      calories: {burnedActive: 600}}
  ]}],
  ["/hrv-service/hrv/daily/", {hrvSummaries: [
    {calendarDate: D1, weeklyAvg: 50, lastNightAvg: 52, lastNight5MinHigh: 60, status: "BALANCED",
      baseline: {lowUpper: 40, balancedLow: 45, balancedUpper: 60, markerValue: 52},
      feedbackPhrase: "feedback-secret", createTimeStamp: "2026-12-06T08:00:00Z"},
    {calendarDate: D2, weeklyAvg: 55, lastNightAvg: 57, lastNight5MinHigh: 65, status: "unbalanced",
      baseline: {lowUpper: 42, balancedLow: 47, balancedUpper: 62, markerValue: 55}}
  ], userProfilePk: 987654321}],
  ["/sleep-service/sleep/dailySleepSummariesByDate", [
    {calendarDate: D1, sleepTimeSeconds: 25700, deepSleepSeconds: 5000, lightSleepSeconds: 12000,
      remSleepSeconds: 6000, awakeSleepSeconds: 2700,
      sleepScores: {overall: {value: 82, qualifierKey: "good"}},
      avgHeartRate: 52, avgSleepStress: 28, averageRespirationValue: 14.5, averageSpO2Value: 96,
      userProfilePK: 987654321, sleepScoreFeedback: "score-feedback-secret", userNote: "note-secret"},
    {calendarDate: D2, sleepTimeSeconds: 26000, deepSleepSeconds: 5200, lightSleepSeconds: 12100,
      remSleepSeconds: 6100, awakeSleepSeconds: 2600,
      sleepScores: {overall: {value: 84}},
      avgHeartRate: 51, avgSleepStress: 26, averageRespirationValue: 14.2, averageSpO2Value: 97}
  ]]
];

test("trends recovery buckets three families", async () => {
  const {w, traffic} = fixture(router(trendBodies()));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-12-01", endDate: "2026-12-14"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "recovery");
  assert.equal(r.payload.bucket, "week");
  assert.equal(r.payload.derived, "Computed by this server from Garmin daily values; not a Garmin score.");
  assert.equal(r.payload.state, "complete");
  assert.deepEqual(r.payload.unavailable, {});
  assert.equal(posts(traffic).length, 1);
  assert.equal(gets(traffic, "/usersummary-service/v2/dailysummaries").length, 1);
  assert.equal(gets(traffic, "/hrv-service/hrv/daily/").length, 1);
  assert.equal(gets(traffic, "/sleep-service/sleep/dailySleepSummariesByDate").length, 1);
  const buckets = r.payload.buckets;
  assert.equal(buckets.length, 3);
  assert.deepEqual(buckets[0], {
    start: "2026-12-01", end: "2026-12-06",
    restingHr: 49, restingHrN: 1, minHr: 40, minHrN: 1, maxHr: 150, maxHrN: 1,
    stressAvg: 30, stressAvgN: 1, stressMax: 80, stressMaxN: 1,
    bodyBatteryMax: 90, bodyBatteryMaxN: 1, bodyBatteryMin: 20, bodyBatteryMinN: 1,
    bodyBatteryCharged: 60, bodyBatteryChargedN: 1, bodyBatteryDrained: 40, bodyBatteryDrainedN: 1,
    respirationAvg: 14, respirationAvgN: 1, spo2Avg: 97, spo2AvgN: 1,
    intensityModerate: 20, intensityModerateN: 1, intensityVigorous: 10, intensityVigorousN: 1,
    steps: 8000, stepsN: 1, activeKcal: 500, activeKcalN: 1,
    hrvLastNight: 52, hrvLastNightN: 1, hrvWeekly: 50, hrvWeeklyN: 1, hrv5MinHigh: 60, hrv5MinHighN: 1,
    hrvBaselineLow: 45, hrvBaselineLowN: 1, hrvBaselineHigh: 60, hrvBaselineHighN: 1,
    sleepSeconds: 25700, sleepSecondsN: 1, deepSeconds: 5000, deepSecondsN: 1,
    lightSeconds: 12000, lightSecondsN: 1, remSeconds: 6000, remSecondsN: 1,
    awakeSeconds: 2700, awakeSecondsN: 1, sleepScore: 82, sleepScoreN: 1,
    sleepHr: 52, sleepHrN: 1, sleepStress: 28, sleepStressN: 1,
    sleepRespiration: 14.5, sleepRespirationN: 1, sleepSpo2: 96, sleepSpo2N: 1
  });
  assert.equal(buckets[1].restingHr, 51);
  assert.equal(buckets[1].hrvLastNight, 57);
  assert.equal(buckets[1].sleepScore, 84);
  assert.deepEqual(buckets[2], {start: "2026-12-14", end: "2026-12-14"});
  assert.deepEqual(r.payload.period.restingHr, {n: 2, mean: 50, min: 49, max: 51});
  assert.deepEqual(r.payload.period.steps, {n: 2, mean: 8500, min: 8000, max: 9000});
  assert.deepEqual(r.payload.period.sleepScore, {n: 2, mean: 83, min: 82, max: 84});
  assert.deepEqual(r.payload.period.hrvStatusDays, {balanced: 1, unbalanced: 1});
});

test("trends recovery never leaks Garmin strings", async () => {
  const {w} = fixture(router(trendBodies()));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-12-01", endDate: "2026-12-14"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const text = JSON.stringify(r.payload);
  for (const s of ["uuid-secret-123", "987654321", "45.12345", "feedback-secret", "score-feedback-secret",
    "note-secret", "BALANCED", "userProfilePk", "userProfilePK", "uuid", "feedbackPhrase", "sleepScoreFeedback",
    "userNote", "startLatitude", "qualifierKey", "createTimeStamp", "markerValue", "lowUpper", "goal", "good"])
    assert.ok(!text.includes(s), "leaked: " + s);
});

test("trends recovery 366 days skips hrv and sleep", async () => {
  const {w, traffic} = fixture(router(trendBodies()));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-01-01", endDate: "2027-01-01", bucket: "month"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(gets(traffic, "/usersummary-service/v2/dailysummaries").length, 2);
  assert.equal(gets(traffic, "/hrv-service/").length, 0);
  assert.equal(gets(traffic, "/sleep-service/").length, 0);
  assert.equal(posts(traffic).length, 1);
  assert.deepEqual(r.payload.unavailable, {hrv: "range_too_long", sleep: "range_too_long"});
  assert.equal(r.payload.state, "partial");
});

test("trends recovery refuses explicit families over range", async () => {
  const {w, traffic} = fixture(router(trendBodies()));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-01-01", endDate: "2026-07-19", families: ["hrv"]});
  assert.equal(r.error, true);
  assert.equal(r.payload.error, "range_too_long");
  assert.ok(typeof r.payload.hint === "string" && r.payload.hint.length > 0);
  assert.equal(traffic.length, 0);
});

test("trends recovery partial chunk", async () => {
  const hrv = (url) => {
    if (url.pathname.includes("2026-10-29")) return new Response("do not echo", {status: 500});
    if (url.pathname.includes("2026-10-01")) return {hrvSummaries: [
      {calendarDate: "2026-10-05", lastNightAvg: 50, weeklyAvg: 50, status: "balanced"},
      {calendarDate: "2026-10-20", lastNightAvg: 54, weeklyAvg: 54, status: "balanced"}]};
    return {hrvSummaries: [{calendarDate: "2026-11-27", lastNightAvg: 58, weeklyAvg: 58, status: "low"}]};
  };
  const {w, traffic} = fixture(router([["/hrv-service/hrv/daily/", hrv]]));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-10-01", endDate: "2026-11-29", families: ["hrv"]});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.unavailable.hrv, "garmin_http_500");
  assert.equal(r.payload.state, "partial");
  assert.deepEqual(r.payload.period.hrvLastNight, {n: 3, mean: 54, min: 50, max: 58});
  const buckets = rowsOf(r.payload.buckets);
  assert.equal(buckets.find((b) => b.start === "2026-10-05").hrvLastNight, 50);
  assert.equal(buckets.find((b) => b.start === "2026-10-19").hrvLastNight, 54);
  assert.equal(gets(traffic, "/hrv-service/hrv/daily/").length, 3);
  assert.ok(!JSON.stringify(r.payload).includes("do not echo"));
});

test("trends recovery duplicate and out-of-range days", async () => {
  const hrv = (url) => url.pathname.includes("2026-10-01")
    ? {hrvSummaries: [
        {calendarDate: "2026-10-10", lastNightAvg: 50, weeklyAvg: 50, status: "balanced"},
        {calendarDate: "2026-09-15", lastNightAvg: 99, weeklyAvg: 99, status: "poor"}]}
    : {hrvSummaries: [
        {calendarDate: "2026-10-10", lastNightAvg: 66, weeklyAvg: 66, status: "unbalanced"},
        {calendarDate: "2026-11-20", lastNightAvg: 77, weeklyAvg: 77, status: "low"}]};
  const {w} = fixture(router([["/hrv-service/hrv/daily/", hrv]]));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-10-01", endDate: "2026-11-15", families: ["hrv"]});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.deepEqual(r.payload.period.hrvLastNight, {n: 1, mean: 66, min: 66, max: 66});
  assert.deepEqual(r.payload.period.hrvStatusDays, {unbalanced: 1});
  assert.equal(rowsOf(r.payload.buckets).find((b) => b.start === "2026-10-05").hrvLastNight, 66);
  assert.equal(r.payload.state, "complete");
  assert.deepEqual(r.payload.unavailable, {});
});

test("trends recovery empty family is no_data, not zero", async () => {
  const entries = trendBodies().map(([p, b]) => (p === "/sleep-service/sleep/dailySleepSummariesByDate" ? [p, []] : [p, b]));
  const {w} = fixture(router(entries));
  const r = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-12-01", endDate: "2026-12-14"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.deepEqual(r.payload.unavailable, {sleep: "no_data"});
  assert.equal(r.payload.state, "partial");
  assert.ok(!("sleepSeconds" in r.payload.period));
  assert.ok(!("sleepScore" in r.payload.period));
  assert.deepEqual(r.payload.period.restingHr, {n: 2, mean: 50, min: 49, max: 51});
  for (const b of rowsOf(r.payload.buckets)) {
    assert.ok(!("sleepSeconds" in b));
    assert.notEqual(b.sleepSeconds, 0);
  }
});

// ---------- Round 2 Task 2: garmin_trends training_load ----------

const edOf = (date) => Math.round(Date.parse(date + "T00:00:00Z") / 86400000);

test("training load rolling values on a known fixture", async () => {
  const PATTERN = [40, 60, 80, 100, 120, 140, 160];
  const pat = (date) => PATTERN[((edOf(date) % 7) + 7) % 7];
  const handler = (url) => {
    const q = url.searchParams;
    const acts = [];
    for (let d = Date.parse(q.get("startDate") + "T00:00:00Z"); d <= Date.parse(q.get("endDate") + "T00:00:00Z"); d += 86400000) {
      const date = new Date(d).toISOString().slice(0, 10);
      if (date === "2026-12-07") continue; // a known day with no activity
      acts.push({activityId: 1000 + edOf(date), startTimeLocal: date + " 07:00:00",
        activityType: {typeKey: "running"}, activityTrainingLoad: pat(date),
        duration: 3600, distance: 10000, hrTimeInZone_2: 600, aerobicTrainingEffect: 3.5, anaerobicTrainingEffect: 2.5});
    }
    return acts;
  };
  const {w, traffic} = fixture(router([[SEARCH_PATH, handler]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-07"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "training_load");
  assert.equal(r.payload.derived, "Computed by this server from Garmin per-activity training load; not Garmin Training Status.");
  assert.equal(r.payload.state, "complete");
  assert.deepEqual(r.payload.unavailable, {});
  assert.equal(gets(traffic, SEARCH_PATH).length, 2);
  assert.equal(posts(traffic).length, 1);
  const days = rowsOf(r.payload.days);
  assert.equal(days.length, 7);
  const d1 = days.find((d) => d.date === "2026-12-01");
  assert.equal(d1.load, pat("2026-12-01"));
  assert.equal(d1.activities, 1);
  assert.equal(d1.acute7, 100);
  assert.equal(d1.chronic28, 100);
  assert.equal(d1.ratio, 1);
  assert.equal(d1.monotony7, 2.5);
  assert.equal(d1.strain7, 1750);
  const d6 = days.find((d) => d.date === "2026-12-06");
  assert.equal(d6.load, pat("2026-12-06"));
  assert.equal(d6.acute7, 100);
  assert.equal(d6.chronic28, 100);
  assert.equal(d6.ratio, 1);
  assert.equal(d6.monotony7, 2.5);
  assert.equal(d6.strain7, 1750);
  const d7 = days.find((d) => d.date === "2026-12-07");
  assert.equal(d7.load, 0);
  assert.equal(d7.activities, 0);
  assert.ok(absent(d7.withoutLoad));
  const weeks = rowsOf(r.payload.weeks);
  assert.equal(weeks.length, 2);
  const weekLoad = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]
    .reduce((a, d) => a + pat(d), 0);
  assert.deepEqual(weeks[0], {start: "2026-12-01", end: "2026-12-06", activities: 6, durationSeconds: 21600,
    distanceM: 60000, load: weekLoad, z1Seconds: 0, z2Seconds: 3600, z3Seconds: 0, z4Seconds: 0, z5Seconds: 0,
    aerobicTeMean: 3.5, anaerobicTeMean: 2.5});
  assert.deepEqual(weeks[1], {start: "2026-12-07", end: "2026-12-07", activities: 0, durationSeconds: 0,
    distanceM: 0, load: 0});
  assert.deepEqual(rowsOf(r.payload.sports), [{weekStart: "2026-12-01", type: "running", activities: 6,
    durationSeconds: 21600, distanceM: 60000, load: weekLoad}]);
});

test("training load sends excludeChildren and limit 99", async () => {
  const {w, traffic} = fixture(router([[SEARCH_PATH, []]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-10-01", endDate: "2026-11-11"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const reqs = gets(traffic, SEARCH_PATH);
  assert.equal(reqs.length, 3);
  assert.equal(posts(traffic).length, 1);
  const ranges = reqs.map((g) => {
    const q = new URL(g.url).searchParams;
    assert.equal(q.get("limit"), "99");
    assert.equal(q.get("start"), "0");
    assert.equal(q.get("excludeChildren"), "true");
    return q.get("startDate") + ".." + q.get("endDate");
  });
  assert.deepEqual(ranges.sort(), ["2026-09-04..2026-10-01", "2026-10-02..2026-10-29", "2026-10-30..2026-11-11"]);
  assert.equal(r.payload.state, "complete");
  const days = rowsOf(r.payload.days);
  assert.equal(days.length, 42);
  assert.equal(days[0].date, "2026-10-01");
  assert.equal(days[0].load, 0);
  assert.equal(days[0].activities, 0);
  assert.equal(days[0].acute7, 0);
  assert.equal(days[0].chronic28, 0);
  assert.ok(absent(days[0].ratio));
  assert.ok(absent(days[0].monotony7));
  assert.ok(absent(days[0].strain7));
});

test("training load failed chunk makes days unknown, not zero", async () => {
  const handler = (url) => {
    const s = url.searchParams.get("startDate");
    if (s === "2026-10-02") return new Response("boom", {status: 500});
    if (s === "2026-09-04") return [{activityId: 1, startTimeLocal: "2026-10-01 08:00:00",
      activityType: {typeKey: "running"}, activityTrainingLoad: 100, duration: 3600, distance: 10000}];
    return [{activityId: 2, startTimeLocal: "2026-11-11 08:00:00",
      activityType: {typeKey: "running"}, activityTrainingLoad: 200, duration: 3600, distance: 10000}];
  };
  const {w, traffic} = fixture(router([[SEARCH_PATH, handler]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-10-01", endDate: "2026-11-11"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.state, "partial");
  assert.deepEqual(r.payload.unavailable, {activities: "garmin_http_500"});
  assert.equal(gets(traffic, SEARCH_PATH).length, 3);
  const days = rowsOf(r.payload.days);
  const byDate = (d) => days.find((x) => x.date === d);
  const d1 = byDate("2026-10-01");
  assert.equal(d1.load, 100);
  assert.equal(d1.activities, 1);
  assert.equal(d1.acute7, 14.3);
  assert.equal(d1.chronic28, 3.6);
  assert.equal(d1.ratio, 4);
  assert.equal(d1.monotony7, 0.41);
  assert.equal(d1.strain7, 40.8);
  const dMid = byDate("2026-10-15");
  for (const k of ["load", "activities", "withoutLoad", "acute7", "chronic28", "ratio", "monotony7", "strain7"])
    assert.ok(absent(dMid[k]), "unexpected " + k + " on unknown day");
  const dGap = byDate("2026-11-04");
  assert.equal(dGap.load, 0);
  assert.equal(dGap.activities, 0);
  assert.ok(absent(dGap.acute7));
  assert.ok(absent(dGap.chronic28));
  assert.ok(absent(dGap.ratio));
  const dLast = byDate("2026-11-11");
  assert.equal(dLast.load, 200);
  assert.equal(dLast.acute7, 28.6);
  assert.equal(dLast.monotony7, 0.41);
  assert.equal(dLast.strain7, 81.6);
  assert.ok(absent(dLast.chronic28));
  assert.ok(absent(dLast.ratio));
  const weeks = rowsOf(r.payload.weeks);
  const wFailed = weeks.find((x) => x.start === "2026-10-05");
  assert.equal(wFailed.end, "2026-10-11");
  for (const k of ["activities", "durationSeconds", "distanceM", "load", "z1Seconds", "aerobicTeMean"])
    assert.ok(absent(wFailed[k]), "unexpected " + k + " on all-unknown week");
  const wFirst = weeks.find((x) => x.start === "2026-10-01");
  assert.equal(wFirst.activities, 1);
  assert.equal(wFirst.load, 100);
});

test("training load pages until 99 rule and budget", async () => {
  const pageHandler = (url) => {
    const start = Number(url.searchParams.get("start"));
    const n = {0: 99, 99: 99, 198: 10}[start] ?? 0;
    const acts = [];
    for (let i = 0; i < n; i++) acts.push({activityId: 5000 + start + i, startTimeLocal: "2026-12-01 07:00:00",
      activityType: {typeKey: "running"}, activityTrainingLoad: 10, duration: 60, distance: 1000});
    return acts;
  };
  const {w, traffic} = fixture(router([[SEARCH_PATH, pageHandler]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-01"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const reqs = gets(traffic, SEARCH_PATH);
  assert.equal(reqs.length, 3);
  assert.deepEqual(reqs.map((g) => new URL(g.url).searchParams.get("start")), ["0", "99", "198"]);
  const days = rowsOf(r.payload.days);
  assert.equal(days.length, 1);
  assert.equal(days[0].activities, 208);
  assert.equal(days[0].load, 2080);
  assert.equal(r.payload.state, "complete");

  const budgetHandler = (url) => {
    const q = url.searchParams;
    const s = q.get("startDate");
    if (s === "2026-09-04") {
      const start = Number(q.get("start"));
      const acts = [];
      for (let i = 0; i < 99; i++) acts.push({activityId: 9000 + start + i, startTimeLocal: "2026-09-15 07:00:00",
        activityType: {typeKey: "running"}, activityTrainingLoad: 10, duration: 60, distance: 1000});
      return acts;
    }
    const date = s === "2026-10-02" ? "2026-10-15" : "2026-11-05";
    return [{activityId: s === "2026-10-02" ? 7001 : 7002, startTimeLocal: date + " 07:00:00",
      activityType: {typeKey: "running"}, activityTrainingLoad: 50, duration: 60, distance: 1000}];
  };
  const {w: w2, traffic: t2} = fixture(router([[SEARCH_PATH, budgetHandler]]));
  const r2 = await call(w2, "garmin_trends", {view: "training_load", startDate: "2026-10-01", endDate: "2026-11-11"});
  assert.equal(r2.error, false, JSON.stringify(r2.payload));
  assert.equal(gets(t2, SEARCH_PATH).length, 15);
  assert.deepEqual(r2.payload.unavailable, {activities: "page_limit"});
  assert.equal(r2.payload.state, "partial");
  const days2 = rowsOf(r2.payload.days);
  const d0 = days2.find((d) => d.date === "2026-10-01");
  assert.ok(absent(d0.load) && absent(d0.activities));
  assert.equal(days2.find((d) => d.date === "2026-10-15").load, 50);
  assert.equal(days2.find((d) => d.date === "2026-11-05").load, 50);
});

test("training load counts activities without load", async () => {
  const acts = [
    {activityId: 11, startTimeLocal: "2026-12-01 07:00:00", activityType: {typeKey: "running"},
      activityTrainingLoad: 50, duration: 3600, distance: 10000, hrTimeInZone_2: 600, aerobicTrainingEffect: 3.5},
    {activityId: 12, startTimeLocal: "2026-12-01 09:00:00", activityType: {typeKey: "running"},
      duration: 1800, distance: 5000, hrTimeInZone_1: 300, aerobicTrainingEffect: 2.5}
  ];
  const {w} = fixture(router([[SEARCH_PATH, acts]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-01"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const days = rowsOf(r.payload.days);
  assert.equal(days[0].load, 50);
  assert.equal(days[0].activities, 2);
  assert.equal(days[0].withoutLoad, 1);
  const weeks = rowsOf(r.payload.weeks);
  assert.equal(weeks.length, 1);
  assert.deepEqual(weeks[0], {start: "2026-12-01", end: "2026-12-01", activities: 2, durationSeconds: 5400,
    distanceM: 15000, load: 50, z1Seconds: 300, z2Seconds: 600, z3Seconds: 0, z4Seconds: 0, z5Seconds: 0,
    aerobicTeMean: 3});
  assert.deepEqual(rowsOf(r.payload.sports), [{weekStart: "2026-12-01", type: "running", activities: 2,
    durationSeconds: 5400, distanceM: 15000, load: 50}]);
});

test("training load never leaks", async () => {
  const acts = [{activityId: 987654321, activityName: "Morning Run", description: "secret-description",
    ownerDisplayName: "Secret Owner", startLatitude: 12.345, startTimeLocal: "2026-12-01 07:00:00",
    activityType: {typeKey: "running"}, activityTrainingLoad: 50, duration: 3600, distance: 10000}];
  const {w} = fixture(router([[SEARCH_PATH, acts]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-01"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const text = JSON.stringify(r.payload);
  for (const s of ["Morning Run", "secret-description", "Secret Owner", "12.345", "987654321",
    "activityName", "description", "ownerDisplayName", "startLatitude", "activityId"])
    assert.ok(!text.includes(s), "leaked: " + s);
});

test("training load date from startTimeLocal", async () => {
  const handler = (url) => {
    const q = url.searchParams;
    const s = q.get("startDate"), e = q.get("endDate");
    const acts = [];
    if (s <= "2026-12-01" && e >= "2026-12-01") acts.push({activityId: 21, startTimeLocal: "2026-12-01 23:30:00",
      startTimeGMT: "2026-12-02 04:30:00", activityType: {typeKey: "running"}, activityTrainingLoad: 75,
      duration: 3600, distance: 10000});
    if (s <= "2026-12-02" && e >= "2026-12-02") acts.push({activityId: 22, startTimeLocal: "2026-12-02T06:00:00.0",
      startTimeGMT: "2026-12-02 11:00:00", activityType: {typeKey: "running"}, activityTrainingLoad: 85,
      duration: 3600, distance: 10000});
    return acts;
  };
  const {w} = fixture(router([[SEARCH_PATH, handler]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-02"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const days = rowsOf(r.payload.days);
  assert.equal(days.length, 2);
  assert.equal(days[0].date, "2026-12-01");
  assert.equal(days[0].load, 75);
  assert.equal(days[0].activities, 1);
  assert.equal(days[1].date, "2026-12-02");
  assert.equal(days[1].load, 85);
  assert.equal(days[1].activities, 1);
});

test("training load argument errors", async () => {
  const {w, traffic} = fixture(router([]));
  const cases = [
    [{view: "training_load", startDate: "2026-01-01", endDate: "2026-05-01"}, "invalid_dates"],
    [{view: "training_load", startDate: "2026-12-01", endDate: "2026-12-07", families: ["daily"]}, "invalid_arguments"],
    [{view: "training_load", startDate: "2026-12-01", endDate: "2026-12-07", activityType: "Running!"}, "invalid_arguments"],
    [{view: "recovery", startDate: "2026-12-01", endDate: "2026-12-07", activityType: "running"}, "invalid_arguments"]
  ];
  for (const [args, code] of cases) {
    const r = await call(w, "garmin_trends", args);
    assert.equal(r.error, true, JSON.stringify(args));
    assert.equal(r.payload.error, code, JSON.stringify(args));
  }
  assert.equal(traffic.length, 0);
});

test("training load zone totals absent without zone data", async () => {
  const handler = (acts) => (url) => {
    const q = url.searchParams;
    return q.get("startDate") <= "2026-12-01" && q.get("endDate") >= "2026-12-01" ? acts : [];
  };
  // A week whose activity carried zone data emits all five zones, real zeros included.
  const withZones = [{activityId: 31, startTimeLocal: "2026-12-01 07:00:00", activityType: {typeKey: "running"},
    activityTrainingLoad: 50, duration: 3600, distance: 10000, hrTimeInZone_3: 120}];
  const {w} = fixture(router([[SEARCH_PATH, handler(withZones)]]));
  const r = await call(w, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-06"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const weeks = rowsOf(r.payload.weeks);
  assert.equal(weeks.length, 1);
  assert.deepEqual(weeks[0], {start: "2026-12-01", end: "2026-12-06", activities: 1, durationSeconds: 3600,
    distanceM: 10000, load: 50, z1Seconds: 0, z2Seconds: 0, z3Seconds: 120, z4Seconds: 0, z5Seconds: 0});
  // A week whose activities carried no zone data emits no z*Seconds keys at all.
  const noZones = [{activityId: 32, startTimeLocal: "2026-12-01 07:00:00", activityType: {typeKey: "running"},
    activityTrainingLoad: 50, duration: 3600, distance: 10000}];
  const {w: w2} = fixture(router([[SEARCH_PATH, handler(noZones)]]));
  const r2 = await call(w2, "garmin_trends", {view: "training_load", startDate: "2026-12-01", endDate: "2026-12-06"});
  assert.equal(r2.error, false, JSON.stringify(r2.payload));
  const weeks2 = rowsOf(r2.payload.weeks);
  assert.equal(weeks2.length, 1);
  assert.equal(weeks2[0].activities, 1);
  assert.equal(weeks2[0].load, 50);
  for (const k of ["z1Seconds", "z2Seconds", "z3Seconds", "z4Seconds", "z5Seconds"])
    assert.ok(!(k in weeks2[0]), "unexpected " + k);
});

// ---------- Round 3b Task 4: garmin_trends bests ----------

const bestsActs = () => [
  {activityId: 1, startTimeLocal: "2026-12-01 07:00:00", activityType: {typeKey: "running"},
    distance: 10000, duration: 3000, elevationGain: 100, averageSpeed: 3.0, activityTrainingLoad: 50,
    maxAvgPower_60: 300, maxAvgPower_300: 250, maxAvgPower_1200: 200, maxAvgPower_3600: 150},
  {activityId: 2, startTimeLocal: "2026-12-02 07:00:00", activityType: {typeKey: "running"},
    distance: 20000, duration: 6000, elevationGain: 200, averageSpeed: 3.5, activityTrainingLoad: 100,
    maxAvgPower_60: 320, maxAvgPower_300: 260, maxAvgPower_1200: 210, maxAvgPower_3600: 160},
  {activityId: 3, startTimeLocal: "2026-12-03 07:00:00", activityType: {typeKey: "running"},
    distance: 30000, duration: 9000, elevationGain: 300, averageSpeed: 3.2, activityTrainingLoad: 150,
    maxAvgPower_60: 310, maxAvgPower_300: 270, maxAvgPower_1200: 220, maxAvgPower_3600: 170},
  {activityId: 4, startTimeLocal: "2026-12-04 07:00:00", activityType: {typeKey: "running"},
    distance: 40000, duration: 12000, elevationGain: 400, averageSpeed: 3.8, activityTrainingLoad: 200},
  {activityId: 5, startTimeLocal: "2026-12-05 07:00:00", activityType: {typeKey: "cycling"},
    distance: 50000, duration: 15000, elevationGain: 500, averageSpeed: 4.0, activityTrainingLoad: 250},
  {activityId: 6, startTimeLocal: "2026-12-06 07:00:00", activityType: {typeKey: "running"},
    distance: 60000, duration: 18000, elevationGain: 600, averageSpeed: 4.2, activityTrainingLoad: 300},
  {activityId: 7, startTimeLocal: "2026-12-07 07:00:00", activityType: {typeKey: "running"},
    distance: 60000, duration: 21000, elevationGain: 700, averageSpeed: 4.5, activityTrainingLoad: 350}
];

test("bests rankings top 5 and ties", async () => {
  const {w} = fixture(router([[SEARCH_PATH, bestsActs()]]));
  const r = await call(w, "garmin_trends", {view: "bests", startDate: "2026-12-01", endDate: "2026-12-07"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "bests");
  assert.equal(r.payload.derived, "Whole-activity values from Garmin activity summaries; not within-activity best efforts.");
  assert.equal(r.payload.state, "complete");
  assert.deepEqual(r.payload.unavailable, {});
  assert.equal(r.payload.activitiesScanned, 7);
  const ids = (ranking) => rowsOf(r.payload.rankings[ranking]).map((e) => e.activityId);
  assert.deepEqual(ids("longestDistance"), [6, 7, 5, 4, 3]);
  assert.deepEqual(ids("longestDuration"), [7, 6, 5, 4, 3]);
  assert.deepEqual(ids("mostElevation"), [7, 6, 5, 4, 3]);
  assert.deepEqual(ids("fastestAverageSpeed"), [7, 6, 5, 4, 2]);
  assert.deepEqual(ids("highestLoad"), [7, 6, 5, 4, 3]);
  // Only 3 activities carry power: a missing power field excludes the activity, never counts as 0.
  assert.deepEqual(ids("bestPower60s"), [2, 3, 1]);
  assert.deepEqual(ids("bestPower300s"), [3, 2, 1]);
  assert.deepEqual(ids("bestPower1200s"), [3, 2, 1]);
  assert.deepEqual(ids("bestPower3600s"), [3, 2, 1]);
  // The distance tie (60000 on 12-06 and 12-07) is broken by the earlier date.
  assert.deepEqual(rowsOf(r.payload.rankings.longestDistance), [
    {activityId: 6, date: "2026-12-06", type: "running", value: 60000},
    {activityId: 7, date: "2026-12-07", type: "running", value: 60000},
    {activityId: 5, date: "2026-12-05", type: "cycling", value: 50000},
    {activityId: 4, date: "2026-12-04", type: "running", value: 40000},
    {activityId: 3, date: "2026-12-03", type: "running", value: 30000}
  ]);
});

test("bests passes distance band and excludeChildren", async () => {
  const {w, traffic} = fixture(router([[SEARCH_PATH, []]]));
  const r = await call(w, "garmin_trends", {view: "bests", startDate: "2026-12-01", endDate: "2026-12-07",
    activityType: "running", minDistance: 5000, maxDistance: 20000});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const reqs = gets(traffic, SEARCH_PATH);
  assert.equal(reqs.length, 1);
  const q = new URL(reqs[0].url).searchParams;
  assert.equal(q.get("minDistance"), "5000");
  assert.equal(q.get("maxDistance"), "20000");
  assert.equal(q.get("activityType"), "running");
  assert.equal(q.get("excludeChildren"), "true");
  assert.equal(q.get("limit"), "99");
  assert.equal(q.get("start"), "0");
  assert.equal(r.payload.activityType, "running");
  assert.equal(r.payload.minDistance, 5000);
  assert.equal(r.payload.maxDistance, 20000);
  assert.equal(r.payload.activitiesScanned, 0);
});

test("bests 366 days uses 14 chunk GETs", async () => {
  const {w, traffic} = fixture(router([[SEARCH_PATH, []]]));
  const r = await call(w, "garmin_trends", {view: "bests", startDate: "2024-01-01", endDate: "2024-12-31"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(gets(traffic, SEARCH_PATH).length, 14);
  assert.equal(posts(traffic).length, 1);
  assert.equal(r.payload.state, "complete");
  assert.equal(r.payload.activitiesScanned, 0);
  assert.deepEqual(r.payload.rankings, {});
});

test("bests never leaks names", async () => {
  const acts = [{activityId: 987654321, activityName: "Morning Run", description: "secret-description",
    ownerDisplayName: "Secret Owner", startLatitude: 12.345, startTimeLocal: "2026-12-01 07:00:00",
    activityType: {typeKey: "running"}, distance: 10000, duration: 3000, averageSpeed: 3.3}];
  const {w} = fixture(router([[SEARCH_PATH, acts]]));
  const r = await call(w, "garmin_trends", {view: "bests", startDate: "2026-12-01", endDate: "2026-12-07"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  const text = JSON.stringify(r.payload);
  for (const s of ["Morning Run", "secret-description", "Secret Owner", "12.345",
    "activityName", "description", "ownerDisplayName", "startLatitude"])
    assert.ok(!text.includes(s), "leaked: " + s);
  // activityId is emitted by design, as the handle for garmin_activity_analysis.
  assert.equal(rowsOf(r.payload.rankings.longestDistance)[0].activityId, 987654321);
});

test("bests argument errors", async () => {
  const {w, traffic} = fixture(router([]));
  const cases = [
    [{view: "recovery", startDate: "2026-12-01", endDate: "2026-12-07", minDistance: 1000}, "invalid_arguments"],
    [{view: "training_load", startDate: "2026-12-01", endDate: "2026-12-07", minDistance: 1000}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", minDistance: -5}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", minDistance: "5000"}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", maxDistance: 1.5}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", minDistance: 5000, maxDistance: 1000}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-01-01", endDate: "2027-01-02"}, "invalid_dates"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", families: ["daily"]}, "invalid_arguments"],
    [{view: "bests", startDate: "2026-12-01", endDate: "2026-12-07", activityType: "Running!"}, "invalid_arguments"]
  ];
  for (const [args, code] of cases) {
    const r = await call(w, "garmin_trends", args);
    assert.equal(r.error, true, JSON.stringify(args));
    assert.equal(r.payload.error, code, JSON.stringify(args));
  }
  assert.equal(traffic.length, 0);
});

// ---------- Task 3: garmin_day ----------

const snapshotBodies = () => [
  ["/usersummary-service/usersummary/daily", {
    restingHeartRate: 49, lastSevenDaysAvgRestingHeartRate: 51, minHeartRate: 40, maxHeartRate: 150,
    averageStressLevel: 30, maxStressLevel: 80, restStressDuration: 3600, lowStressDuration: 7200,
    mediumStressDuration: 3600, highStressDuration: 1800, bodyBatteryHighestValue: 90, bodyBatteryLowestValue: 20,
    bodyBatteryChargedValue: 60, bodyBatteryDrainedValue: 40, bodyBatteryAtWakeTime: 75, totalSteps: 8000,
    moderateIntensityMinutes: 20, vigorousIntensityMinutes: 10, activeKilocalories: 500, floorsAscended: 10,
    userProfilePk: 987654321, displayName: "private name", wellnessDescription: "private description"}],
  ["/sleep-service/sleep/dailySleep", {
    calendarDate: "2026-12-06", sleepTimeSeconds: 25700, deepSleepSeconds: 5000, lightSleepSeconds: 12000,
    remSleepSeconds: 6000, awakeSleepSeconds: 2700, awakeCount: 3, napTimeSeconds: 600,
    sleepScores: {overall: {value: 82, qualifierKey: "good"}}, avgHeartRate: 52, avgSleepStress: 28,
    averageRespirationValue: 14.5, averageSpO2Value: 96,
    userProfilePK: 987654321, sleepScoreFeedback: "private feedback", userNote: "private note"}],
  ["/hrv-service/hrv/2026-12-06", {
    userProfilePk: 987654321,
    hrvSummary: {calendarDate: "2026-12-06", weeklyAvg: 50, lastNightAvg: 52, lastNight5MinHigh: 60,
      status: "BALANCED", baseline: {lowUpper: 40, balancedLow: 45, balancedUpper: 60, markerValue: 52},
      feedbackPhrase: "private words", createTimeStamp: "2026-12-06T08:00:00Z"},
    hrvReadings: [{hrvValue: 55, readingTimeGMT: "2026-12-06T03:00:00Z"}]}]
];

test("day snapshot picks three sources in parallel", async () => {
  const {w, traffic} = fixture(router(snapshotBodies()));
  const r = await call(w, "garmin_day", {date: "2026-12-06"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(posts(traffic).length, 1);
  assert.equal(traffic.filter((x) => x.method === "GET").length, 3);
  assert.equal(r.payload.view, "snapshot");
  assert.equal(r.payload.state, "complete");
  assert.deepEqual(r.payload.unavailable, {});
  assert.deepEqual(r.payload.daily, {
    restingHr: 49, restingHr7d: 51, minHr: 40, maxHr: 150, stressAvg: 30, stressMax: 80,
    restStressSeconds: 3600, lowStressSeconds: 7200, mediumStressSeconds: 3600, highStressSeconds: 1800,
    bodyBatteryHigh: 90, bodyBatteryLow: 20, bodyBatteryCharged: 60, bodyBatteryDrained: 40,
    bodyBatteryAtWake: 75, steps: 8000, intensityModerate: 20, intensityVigorous: 10, activeKcal: 500, floors: 10
  });
  assert.deepEqual(r.payload.sleep, {
    sleepSeconds: 25700, deepSeconds: 5000, lightSeconds: 12000, remSeconds: 6000, awakeSeconds: 2700,
    awakeCount: 3, napSeconds: 600, sleepScore: 82, sleepHr: 52, sleepStress: 28,
    sleepRespiration: 14.5, sleepSpo2: 96
  });
  assert.deepEqual(r.payload.hrv, {
    hrvLastNight: 52, hrvWeekly: 50, hrv5MinHigh: 60, hrvBaselineLow: 45, hrvBaselineHigh: 60, status: "balanced"
  });
  const text = JSON.stringify(r.payload);
  for (const s of ["private", "987654321", "userProfilePk", "userProfilePK", "displayName", "wellnessDescription",
    "feedbackPhrase", "sleepScoreFeedback", "userNote", "qualifierKey", "markerValue", "lowUpper", "BALANCED",
    "hrvReadings", "readingTimeGMT"])
    assert.ok(!text.includes(s), "leaked: " + s);
});

test("day snapshot partial", async () => {
  const entries = snapshotBodies().map(([p, b]) => (p === "/hrv-service/hrv/2026-12-06"
    ? [p, () => new Response("nope", {status: 404})] : [p, b]));
  const {w} = fixture(router(entries));
  const r = await call(w, "garmin_day", {date: "2026-12-06"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.ok(!("hrv" in r.payload));
  assert.deepEqual(r.payload.unavailable, {hrv: "garmin_http_404"});
  assert.equal(r.payload.state, "partial");
  assert.equal(r.payload.daily.restingHr, 49);
  assert.equal(r.payload.sleep.sleepScore, 82);
});

test("day intraday heart rate buckets in local time", async () => {
  const ts = (s) => Date.parse(s + "Z");
  const body = {
    userProfilePK: 987654321,
    startTimestampGMT: "2026-12-01T23:00:00.0",
    startTimestampLocal: "2026-12-02T00:00:00.0",
    heartRateValueDescriptors: [{index: 0, key: "timestamp"}, {index: 1, key: "heartrate"}],
    heartRateValues: [
      [ts("2026-12-01T23:00:00"), 70],
      [ts("2026-12-01T23:05:00"), 80],
      [ts("2026-12-01T23:20:00"), 90],
      [ts("2026-12-01T23:25:00"), null],
      [ts("2026-12-01T23:30:00"), 300],
      [ts("2026-12-02T23:00:00"), 65]
    ]
  };
  const {w, traffic} = fixture(router([["/wellness-service/wellness/dailyHeartRate", body]]));
  const r = await call(w, "garmin_day", {date: "2026-12-02", view: "intraday", series: "heart_rate"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.timeZone, "local");
  assert.equal(r.payload.state, "complete");
  assert.equal(r.payload.note, "Times use the day's starting UTC offset.");
  assert.equal(r.payload.series, "heart_rate");
  assert.equal(r.payload.bucketMinutes, 15);
  assert.deepEqual(r.payload.buckets, [
    {time: "00:00", n: 2, mean: 75, min: 70, max: 80},
    {time: "00:15", n: 1, mean: 90, min: 90, max: 90}
  ]);
  const get = gets(traffic, "/wellness-service/wellness/dailyHeartRate")[0];
  assert.equal(new URL(get.url).searchParams.get("date"), "2026-12-02");
  assert.equal(posts(traffic).length, 1);
  assert.equal(traffic.filter((x) => x.method === "GET").length, 1);
});

test("day intraday body battery uses descriptors", async () => {
  const ts = (s) => Date.parse(s + "Z");
  const body = [{
    date: "2026-12-02",
    startTimestampGMT: "2026-12-02T00:00:00.0",
    startTimestampLocal: "2026-12-02T00:00:00.0",
    bodyBatteryValueDescriptorDTOList: [
      {bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: "timestamp"},
      {bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: "other"},
      {bodyBatteryValueDescriptorIndex: 2, bodyBatteryValueDescriptorKey: "bodyBatteryLevel"}
    ],
    bodyBatteryValuesArray: [
      [ts("2026-12-02T08:00:00"), 50, 80],
      [ts("2026-12-02T08:20:00"), 60, 90]
    ]
  }];
  const {w, traffic} = fixture(router([["/wellness-service/wellness/bodyBattery/reports/daily", body]]));
  const r = await call(w, "garmin_day", {date: "2026-12-02", view: "intraday", series: "body_battery"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.timeZone, "local");
  assert.equal(r.payload.state, "complete");
  assert.equal(r.payload.note, "Times use the day's starting UTC offset.");
  assert.deepEqual(r.payload.buckets, [
    {time: "08:00", n: 1, mean: 80, min: 80, max: 80},
    {time: "08:15", n: 1, mean: 90, min: 90, max: 90}
  ]);
  const q = new URL(gets(traffic, "/wellness-service/wellness/bodyBattery/reports/daily")[0].url).searchParams;
  assert.equal(q.get("startDate"), "2026-12-02");
  assert.equal(q.get("endDate"), "2026-12-02");
});

test("day intraday without descriptors or offset falls back", async () => {
  const ts = (s) => Date.parse(s + "Z");
  const body = {
    userProfilePK: 987654321,
    heartRateValues: [
      [ts("2026-12-02T10:00:00"), 70],
      [ts("2026-12-02T10:30:00"), 80],
      [null, 75],
      ["abc", 85],
      [ts("2026-12-02T11:00:00"), "high"],
      [ts("2026-12-02T11:30:00"), 300]
    ]
  };
  const {w} = fixture(router([["/wellness-service/wellness/dailyHeartRate", body]]));
  const r = await call(w, "garmin_day", {date: "2026-12-02", view: "intraday", series: "heart_rate"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.timeZone, "GMT");
  assert.equal(r.payload.state, "complete");
  assert.ok(!("note" in r.payload));
  assert.deepEqual(r.payload.buckets, [
    {time: "10:00", n: 1, mean: 70, min: 70, max: 70},
    {time: "10:30", n: 1, mean: 80, min: 80, max: 80}
  ]);
});

test("day intraday accepts object-form timestamps", async () => {
  const body = {
    startTimestampGMT: {date: "2026-12-01T23:00:00.0", localDate: "2026-12-01"},
    startTimestampLocal: {date: "2026-12-02T00:00:00.0", localDate: "2026-12-02"},
    heartRateValueDescriptors: [{index: 0, key: "timestamp"}, {index: 1, key: "heartrate"}],
    heartRateValues: [[Date.parse("2026-12-01T23:30:00Z"), 75]]
  };
  const {w} = fixture(router([["/wellness-service/wellness/dailyHeartRate", body]]));
  const r = await call(w, "garmin_day", {date: "2026-12-02", view: "intraday", series: "heart_rate"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.timeZone, "local");
  assert.equal(r.payload.state, "complete");
  assert.equal(r.payload.note, "Times use the day's starting UTC offset.");
  assert.deepEqual(r.payload.buckets, [{time: "00:30", n: 1, mean: 75, min: 75, max: 75}]);
});

test("day rejects bad arguments without network", async () => {
  const {w, traffic} = fixture(router([]));
  const cases = [
    [{date: "2026-12-02", view: "intraday"}, "invalid_series"],
    [{date: "2026-12-02", view: "intraday", series: "heart_rate", bucketMinutes: 7}, "invalid_bucket"],
    [{date: "2026-02-30"}, "invalid_dates"],
    [{date: "2026-12-02", view: "nope"}, "invalid_view"],
    [{date: "2026-12-02", bogus: 1}, "invalid_arguments"]
  ];
  for (const [args, code] of cases) {
    const r = await call(w, "garmin_day", args);
    assert.equal(r.error, true, JSON.stringify(args));
    assert.equal(r.payload.error, code, JSON.stringify(args));
  }
  assert.equal(traffic.length, 0);
});

// ---------- Round 2 Task 3: garmin_activity_analysis ----------

test("activity summary picks only listed metrics", async () => {
  const body = {
    activityId: 123, activityName: "Secret Run", description: "private-description", locationName: "Secret Place",
    startLatitude: 45.5, userProfileId: 987654321, parentName: "Parent Secret",
    activityTypeDTO: {typeId: 1, typeKey: "running"},
    summaryDTO: {
      startTimeLocal: "2026-12-01 07:00:00", trainingEffectLabel: "AEROBIC_BASE",
      aerobicTrainingEffectMessage: "IMPROVING_AEROBIC_BASE_8",
      duration: 3600, movingDuration: 3500, distance: 10000, averageHR: 150, maxHR: 180,
      activityTrainingLoad: 120, calories: 500, steps: 8000, beginPotentialStamina: 60, endPotentialStamina: 45,
      startLatitude: 45.5
    }
  };
  const {w, traffic} = fixture(router([[DETAIL_PATH, body]]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 123});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "summary");
  assert.equal(r.payload.activityId, 123);
  assert.equal(r.payload.type, "running");
  assert.equal(r.payload.date, "2026-12-01");
  assert.equal(r.payload.trainingEffectLabel, "AEROBIC_BASE");
  assert.equal(r.payload.duration, 3600);
  assert.equal(r.payload.movingDuration, 3500);
  assert.equal(r.payload.distance, 10000);
  assert.equal(r.payload.averageHR, 150);
  assert.equal(r.payload.maxHR, 180);
  assert.equal(r.payload.activityTrainingLoad, 120);
  assert.equal(r.payload.calories, 500);
  assert.equal(r.payload.steps, 8000);
  assert.equal(r.payload.beginPotentialStamina, 60);
  assert.equal(r.payload.endPotentialStamina, 45);
  const reqs = traffic.filter((x) => x.method === "GET");
  assert.equal(reqs.length, 1);
  assert.equal(posts(traffic).length, 1);
  assert.ok(new URL(reqs[0].url).pathname.endsWith("/activity-service/activity/123"));
  const text = JSON.stringify(r.payload);
  for (const s of ["Secret Run", "private-description", "Secret Place", "45.5", "987654321", "Parent Secret",
    "IMPROVING_AEROBIC_BASE_8", "activityName", "description", "locationName", "startLatitude", "userProfileId",
    "parentName", "aerobicTrainingEffectMessage"])
    assert.ok(!text.includes(s), "leaked: " + s);
});

test("activity splits per type", async () => {
  const body = {
    activityId: 123,
    splitSummaries: [
      {splitType: "INTERVAL_ACTIVE", noOfSplits: 4, duration: 1200, movingDuration: 1150, distance: 4000,
        elevationGain: 50, averageSpeed: 3.5, maxSpeed: 5, avgGradeAdjustedSpeed: 3.6, averageHR: 165, maxHR: 180,
        averageRunCadence: 85, averageBikeCadence: 80, averagePower: 250, normalizedPower: 260, calories: 300},
      {splitType: "INTERVAL_REST", noOfSplits: 4, duration: 600, distance: 1000, averageHR: 120, calories: 100},
      {splitType: "Bad Type", duration: 999, distance: 999}
    ]
  };
  const {w} = fixture(router([[DETAIL_PATH, body]]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 123, view: "splits"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "splits");
  assert.equal(r.payload.activityId, 123);
  assert.deepEqual(r.payload.splits, [
    {splitType: "INTERVAL_ACTIVE", noOfSplits: 4, duration: 1200, movingDuration: 1150, distance: 4000,
      elevationGain: 50, averageSpeed: 3.5, maxSpeed: 5, avgGradeAdjustedSpeed: 3.6, averageHR: 165, maxHR: 180,
      averageRunCadence: 85, averageBikeCadence: 80, averagePower: 250, normalizedPower: 260, calories: 300},
    {splitType: "INTERVAL_REST", noOfSplits: 4, duration: 600, distance: 1000, averageHR: 120, calories: 100}
  ]);
  const text = JSON.stringify(r.payload);
  assert.ok(!text.includes("Bad Type"));
  assert.ok(!text.includes("999"));
});

test("activity analysis argument errors", async () => {
  const {w, traffic} = fixture(router([]));
  const cases = [
    [{activityId: 0}, "invalid_arguments"],
    [{activityId: "12"}, "invalid_arguments"],
    [{activityId: 1, view: "bogus"}, "invalid_view"],
    [{activityId: 1, view: "summary", unit: "km"}, "invalid_arguments"],
    [{activityId: 1, view: "fit", unit: "yd"}, "invalid_arguments"],
    [{activityId: 1, bogus: 1}, "invalid_arguments"]
  ];
  for (const [args, code] of cases) {
    const r = await call(w, "garmin_activity_analysis", args);
    assert.equal(r.error, true, JSON.stringify(args));
    assert.equal(r.payload.error, code, JSON.stringify(args));
  }
  assert.equal(traffic.length, 0);
});

test("activity analysis 404 is a tool error", async () => {
  const {w} = fixture(router([[DETAIL_PATH, () => new Response("nope", {status: 404})]]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 123});
  assert.equal(r.error, true);
  assert.equal(r.payload.error, "garmin_http_404");
  assert.ok(typeof r.payload.hint === "string" && r.payload.hint.length > 0);
});

// ---------- Task 4: wiring ----------

test("derived tools need GARMIN_API_KEY", async () => {
  const {w, traffic} = fixture(router(trendBodies()));
  const noKey = {MCP_ACCESS_TOKEN: env.MCP_ACCESS_TOKEN};
  const t = await call(w, "garmin_trends", {view: "recovery", startDate: "2026-12-01", endDate: "2026-12-06"}, noKey);
  assert.equal(t.error, true);
  assert.equal(t.payload.error, "not_configured");
  const d = await call(w, "garmin_day", {date: "2026-12-06"}, noKey);
  assert.equal(d.error, true);
  assert.equal(d.payload.error, "not_configured");
  assert.equal(traffic.length, 0);
});

// ---------- Round 3b: FIT views wiring ----------

const M = Profile.MesgNum;
const T0 = new Date("2026-01-03T08:00:00Z");
const at = (s) => new Date(+T0 + s * 1000);
const ORIGINAL_PATH = "/download-service/files/activity/";
const ZONES_PATH = "/biometric-service/heartRateZones/v2";

// Every FIT meant to decode must stay within the Free-plan cap.
function buildFit(fn) {
  const enc = new Encoder();
  enc.onMesg(M.FILE_ID, {type: "activity", manufacturer: "development", product: 1, timeCreated: T0});
  fn(enc);
  return enc.close();
}
const zippedFit = (fn) => zipSync({"activity.fit": buildFit(fn)});

test("fit view zones GET failure keeps the analysis", async () => {
  const fit = zippedFit((enc) => {
    enc.onMesg(M.SESSION, {sport: "running", startTime: T0, totalTimerTime: 60, totalDistance: 240});
    for (let k = 0; k <= 12; k++) enc.onMesg(M.RECORD, {timestamp: at(5 * k), distance: 20 * k, heartRate: 150});
  });
  const {w} = fixture(router([
    [ORIGINAL_PATH, () => new Response(fit)],
    [ZONES_PATH, () => new Response("upstream detail", {status: 500})]
  ]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 42, view: "fit"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.zones, undefined);
  assert.deepEqual(r.payload.unavailable, {zones: "garmin_http_500"});
  assert.equal(r.payload.splits.length, 1);
  assert.ok(!JSON.stringify(r.payload).includes("upstream detail"));
});

test("fit view through the tool", async () => {
  // 240 m in 60 s with HR but no session timeInZone: exactly one zones GET is made.
  const fit = zippedFit((enc) => {
    enc.onMesg(M.SESSION, {sport: "running", startTime: T0, totalTimerTime: 60, totalDistance: 240});
    for (let k = 0; k <= 12; k++) enc.onMesg(M.RECORD, {timestamp: at(5 * k), distance: 20 * k, heartRate: 150});
  });
  const zonesReply = [{sport: "RUNNING", zone1Floor: 100, zone2Floor: 120, zone3Floor: 140, zone4Floor: 160, zone5Floor: 180}];
  const {w, traffic} = fixture(router([
    [ORIGINAL_PATH, () => new Response(fit)],
    [ZONES_PATH, zonesReply]
  ]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 42, view: "fit"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "fit");
  assert.equal(r.payload.activityId, 42);
  assert.equal(r.payload.unit, "km");
  assert.equal(r.payload.state, "complete");
  assert.equal(gets(traffic, ORIGINAL_PATH).length, 1);
  assert.equal(gets(traffic, ZONES_PATH).length, 1);
  assert.equal(posts(traffic).length, 1);
  assert.equal(r.payload.session.sport, "running");
  assert.deepEqual(r.payload.splits, [{index: 1, distanceM: 240, seconds: 60, paceSecPerUnit: 250, avgHr: 150}]);
  assert.deepEqual(r.payload.zones, {source: "computed", z1: 0, z2: 0, z3: 60, z4: 0, z5: 0,
    boundaries: [100, 120, 140, 160, 180]});

  // No heart rate: needsZoneFloors is false, so no zones GET is made; unit mi is honoured.
  const noHr = zippedFit((enc) => {
    enc.onMesg(M.SESSION, {sport: "running", startTime: T0, totalTimerTime: 60, totalDistance: 240});
    for (let k = 0; k <= 12; k++) enc.onMesg(M.RECORD, {timestamp: at(5 * k), distance: 20 * k});
  });
  const {w: w2, traffic: t2} = fixture(router([[ORIGINAL_PATH, () => new Response(noHr)]]));
  const r2 = await call(w2, "garmin_activity_analysis", {activityId: 43, view: "fit", unit: "mi"});
  assert.equal(r2.error, false, JSON.stringify(r2.payload));
  assert.equal(r2.payload.unit, "mi");
  assert.equal(gets(t2, ORIGINAL_PATH).length, 1);
  assert.equal(gets(t2, ZONES_PATH).length, 0);
  assert.equal(r2.payload.zones, undefined);
  assert.equal(r2.payload.splits.length, 1);
  assert.equal(r2.payload.splits[0].distanceM, 240);
  assert.equal(r2.payload.splits[0].seconds, 60);
});

test("fit view too large", async () => {
  // 50 KB of zeros: neither a valid FIT nor a zip, so fit_too_large proves the size
  // cap fires before any decoding.
  const big = new Uint8Array(50 * 1024);
  const {w, traffic} = fixture(router([[ORIGINAL_PATH, () => new Response(big)]]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 44, view: "fit"});
  assert.equal(r.error, true);
  assert.equal(r.payload.error, "fit_too_large");
  assert.ok(r.payload.hint.includes("summary") && r.payload.hint.includes("splits"), r.payload.hint);
  assert.equal(gets(traffic, ORIGINAL_PATH).length, 1);
});

test("strength view through the tool", async () => {
  const fit = zippedFit((enc) => {
    enc.onMesg(M.SET, {timestamp: T0, startTime: T0, messageIndex: 10, setType: "active",
      category: ["benchPress"], repetitions: 10, weight: 60, duration: 30});
    enc.onMesg(M.SET, {timestamp: at(60), startTime: at(60), messageIndex: 11, setType: "active",
      category: ["benchPress"], repetitions: 8, weight: 60, duration: 30});
    enc.onMesg(M.SET, {timestamp: at(120), startTime: at(120), setType: "rest", duration: 60});
  });
  const {w, traffic} = fixture(router([[ORIGINAL_PATH, () => new Response(fit)]]));
  const r = await call(w, "garmin_activity_analysis", {activityId: 45, view: "strength"});
  assert.equal(r.error, false, JSON.stringify(r.payload));
  assert.equal(r.payload.view, "strength");
  assert.equal(r.payload.activityId, 45);
  assert.equal(r.payload.state, "complete");
  assert.equal(gets(traffic, ORIGINAL_PATH).length, 1);
  assert.equal(gets(traffic, ZONES_PATH).length, 0);
  assert.deepEqual(r.payload.sets, [
    {index: 10, setType: "active", category: "benchPress", reps: 10, weightKg: 60, durationSeconds: 30, start: T0.toISOString()},
    {index: 11, setType: "active", category: "benchPress", reps: 8, weightKg: 60, durationSeconds: 30, start: at(60).toISOString()},
    {index: 2, setType: "rest", durationSeconds: 60, start: at(120).toISOString()}
  ]);
  assert.deepEqual(r.payload.byCategory, [{category: "benchPress", sets: 2, reps: 18, volumeKg: 1080, maxWeightKg: 60}]);
});
