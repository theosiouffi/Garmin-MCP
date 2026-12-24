import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createWorker} from "./worker.mjs";
import {pickNumbers, chunkRange, runBudget, bucketize} from "./derived.mjs";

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
