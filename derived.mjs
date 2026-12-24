import {buildRequest} from "./personal.mjs";

const SOURCE = "Garmin Connect Personal API";
const DAY_MS = 86400000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HRV_STATUS = new Set(["balanced", "unbalanced", "low", "poor"]);
const SAFE_CODE = /^(?:garmin_http_\d{3}|(?:token|data)_[a-z_]+|unrecognized_response|no_data|range_too_long)$/;

const epochDay = (s) => Date.parse(s + "T00:00:00Z") / DAY_MS;
const dateStr = (d) => new Date(d * DAY_MS).toISOString().slice(0, 10);
const round1 = (x) => Math.round(x * 10) / 10;
const classify = (e) => {
  const m = String(e?.message ?? "");
  return SAFE_CODE.test(m) ? m : "garmin_response_unavailable";
};
const parseDate = (v) => {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return NaN;
  const t = Date.parse(v + "T00:00:00Z");
  return Number.isFinite(t) && dateStr(t / DAY_MS) === v ? t : NaN;
};

// Narrow picker: only finite numbers, strict ISO dates and fixed enum members survive.
// Own-property walks only; arrays and objects are never emitted.
export function pickNumbers(source, spec) {
  const out = {};
  for (const [name, entry] of Object.entries(spec)) {
    const path = typeof entry === "string" ? entry : entry.path;
    let value = source;
    for (const seg of path.split(".")) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, seg)) { value = undefined; break; }
      value = value[seg];
    }
    if (typeof entry === "string") {
      if (typeof value === "number" && Number.isFinite(value)) out[name] = value;
      else if (typeof value === "string" && ISO_DATE.test(value)) out[name] = value;
    } else if (typeof value === "string" && entry.enum.has(value.toLowerCase())) {
      out[name] = value.toLowerCase();
    }
  }
  return out;
}

export function chunkRange(startDate, endDate, maxDays) {
  const start = epochDay(startDate), end = epochDay(endDate), chunks = [];
  for (let s = start; s <= end; s += maxDays) {
    const e = Math.min(s + maxDays - 1, end);
    chunks.push({start: dateStr(s), end: dateStr(e)});
  }
  return chunks;
}

export async function runBudget(tasks, {maxCalls = 15, concurrency = 4} = {}) {
  if (tasks.length > maxCalls) throw new Error("range_too_long");
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      try { results[i] = {ok: true, value: await tasks[i]()}; }
      catch (error) { results[i] = {ok: false, error}; }
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, tasks.length)}, () => worker()));
  return results;
}

// UTC date arithmetic only, so weeks are Monday-Sunday in any host time zone.
export function bucketize(rows, {bucket, startDate, endDate, metrics}) {
  const start = epochDay(startDate), end = epochDay(endDate);
  const keyOf = (d) => bucket === "day" ? d
    : bucket === "week" ? d - (((d + 4) % 7 + 6) % 7)
    : epochDay(dateStr(d).slice(0, 7) + "-01");
  const buckets = [], byKey = new Map();
  for (let d = start; d <= end; d++) {
    const k = keyOf(d);
    const b = byKey.get(k);
    if (b) b.end = d;
    else { const nb = {start: d, end: d, stats: new Map()}; byKey.set(k, nb); buckets.push(nb); }
  }
  const period = new Map();
  const bump = (stats, m, v) => {
    let s = stats.get(m);
    if (!s) { s = {n: 0, sum: 0, min: Infinity, max: -Infinity}; stats.set(m, s); }
    s.n++; s.sum += v; if (v < s.min) s.min = v; if (v > s.max) s.max = v;
  };
  for (const row of rows) {
    const d = epochDay(row.date);
    if (!Number.isFinite(d) || d < start || d > end) continue;
    const b = byKey.get(keyOf(d));
    for (const m of metrics) {
      const v = row[m];
      if (typeof v === "number" && Number.isFinite(v)) { bump(b.stats, m, v); bump(period, m, v); }
    }
  }
  return {
    buckets: buckets.map((b) => {
      const out = {start: dateStr(b.start), end: dateStr(b.end)};
      for (const [m, s] of b.stats) { out[m] = round1(s.sum / s.n); out[m + "N"] = s.n; }
      return out;
    }),
    period: Object.fromEntries([...period].map(([m, s]) =>
      [m, {n: s.n, mean: round1(s.sum / s.n), min: s.min, max: s.max}]))
  };
}

const DAILY_SPEC = {
  date: "calendarDate",
  restingHr: "heartRate.restingValue",
  minHr: "heartRate.minValue",
  maxHr: "heartRate.maxValue",
  stressAvg: "stress.avgLevel",
  stressMax: "stress.maxLevel",
  bodyBatteryMax: "bodyBattery.maxValue",
  bodyBatteryMin: "bodyBattery.minValue",
  bodyBatteryCharged: "bodyBattery.chargedValue",
  bodyBatteryDrained: "bodyBattery.drainedValue",
  respirationAvg: "respiration.avgValue",
  spo2Avg: "pulseOx.avgValue",
  intensityModerate: "intensityMinutes.moderate",
  intensityVigorous: "intensityMinutes.vigorous",
  steps: "movement.steps.value",
  activeKcal: "calories.burnedActive"
};
const HRV_SPEC = {
  date: "calendarDate",
  hrvLastNight: "lastNightAvg",
  hrvWeekly: "weeklyAvg",
  hrv5MinHigh: "lastNight5MinHigh",
  hrvBaselineLow: "baseline.balancedLow",
  hrvBaselineHigh: "baseline.balancedUpper",
  status: {path: "status", enum: HRV_STATUS}
};
const SLEEP_SPEC = {
  date: "calendarDate",
  sleepSeconds: "sleepTimeSeconds",
  deepSeconds: "deepSleepSeconds",
  lightSeconds: "lightSleepSeconds",
  remSeconds: "remSleepSeconds",
  awakeSeconds: "awakeSleepSeconds",
  sleepScore: "sleepScores.overall.value",
  sleepHr: "avgHeartRate",
  sleepStress: "avgSleepStress",
  sleepRespiration: "averageRespirationValue",
  sleepSpo2: "averageSpO2Value"
};
const metricsOf = (spec) => Object.keys(spec).filter((k) => k !== "date" && typeof spec[k] === "string");

const FAMILIES = {
  daily: {dataset: "daily_summaries", params: (s, e) => ({startDate: s, endDate: e}), chunkDays: 365, maxDays: 366,
    rows: (p) => (Array.isArray(p?.data) ? p.data : []), spec: DAILY_SPEC},
  hrv: {dataset: "hrv_range", params: (s, e) => ({fromDate: s, toDate: e}), chunkDays: 28, maxDays: 182,
    rows: (p) => (Array.isArray(p?.hrvSummaries) ? p.hrvSummaries : []), spec: HRV_SPEC},
  sleep: {dataset: "sleep_range", params: (s, e) => ({startDate: s, endDate: e}), chunkDays: 31, maxDays: 186,
    rows: (p) => (Array.isArray(p) ? p : []), spec: SLEEP_SPEC}
};

async function trendsRead(args, access, send, key) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some((k) => !["view", "startDate", "endDate", "bucket", "families"].includes(k))) {
    throw new Error("invalid_arguments");
  }
  const t0 = parseDate(args.startDate), t1 = parseDate(args.endDate);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0 || (t1 - t0) / DAY_MS > 365) throw new Error("invalid_dates");
  if (args.view !== "recovery") throw new Error("invalid_view");
  const bucket = args.bucket === undefined ? "week" : args.bucket;
  if (!["day", "week", "month"].includes(bucket)) throw new Error("invalid_bucket");
  const startDate = args.startDate, endDate = args.endDate;
  const rangeDays = (t1 - t0) / DAY_MS + 1;
  const unavailable = {};
  let active;
  if (args.families === undefined) {
    active = Object.keys(FAMILIES).filter((f) => rangeDays <= FAMILIES[f].maxDays);
    for (const f of Object.keys(FAMILIES)) if (!active.includes(f)) unavailable[f] = "range_too_long";
  } else {
    if (!Array.isArray(args.families) || !args.families.length ||
        args.families.some((f) => typeof f !== "string" || !Object.hasOwn(FAMILIES, f))) {
      throw new Error("invalid_arguments");
    }
    active = [...new Set(args.families)];
    for (const f of active) if (rangeDays > FAMILIES[f].maxDays) throw new Error("range_too_long");
  }
  const requests = [];
  for (const f of active) {
    for (const chunk of chunkRange(startDate, endDate, FAMILIES[f].chunkDays)) {
      const {path, query} = buildRequest(FAMILIES[f].dataset, FAMILIES[f].params(chunk.start, chunk.end));
      requests.push({family: f, path, query});
    }
  }
  if (requests.length > 15) throw new Error("range_too_long");
  const auth = "Bearer " + await access(key);
  const results = await runBudget(requests.map((r) => async () => ({raw: await send(r.path, auth, r.query)})));
  const state = {};
  for (const f of active) state[f] = {failed: null, rows: new Map()};
  let anyFailure = false;
  results.forEach((res, i) => {
    const fam = FAMILIES[requests[i].family], st = state[requests[i].family];
    if (!res.ok) { if (!st.failed) st.failed = classify(res.error); anyFailure = true; return; }
    const raw = res.value.raw;
    if (!raw || !raw.trim()) return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { if (!st.failed) st.failed = "data_format"; anyFailure = true; return; }
    for (const row of fam.rows(parsed)) {
      const picked = pickNumbers(row, fam.spec);
      if (typeof picked.date === "string") st.rows.set(picked.date, picked);
    }
  });
  const allRows = [], metrics = [];
  for (const f of active) {
    const st = state[f];
    for (const d of [...st.rows.keys()]) if (d < startDate || d > endDate) st.rows.delete(d);
    if (st.failed) unavailable[f] = st.failed;
    else if (!st.rows.size) unavailable[f] = "no_data";
    for (const m of metricsOf(FAMILIES[f].spec)) if (!metrics.includes(m)) metrics.push(m);
    for (const row of st.rows.values()) allRows.push(row);
  }
  const {buckets, period} = bucketize(allRows, {bucket, startDate, endDate, metrics});
  if (active.includes("hrv")) {
    const counts = {};
    for (const row of state.hrv.rows.values()) {
      if (typeof row.status === "string") counts[row.status] = (counts[row.status] ?? 0) + 1;
    }
    if (Object.keys(counts).length) period.hrvStatusDays = counts;
  }
  const body = {
    source: SOURCE, view: "recovery",
    derived: "Computed by this server from Garmin daily values; not a Garmin score.",
    startDate, endDate, bucket,
    state: Object.keys(unavailable).length ? "partial" : "complete",
    buckets, period, unavailable
  };
  return {body, meta: {sections: ["buckets", "period", "unavailable"], next: "Use families, a shorter range, or bucket month."},
    isError: allRows.length === 0 && anyFailure};
}

const DAY_DAILY_SPEC = {
  restingHr: "restingHeartRate",
  restingHr7d: "lastSevenDaysAvgRestingHeartRate",
  minHr: "minHeartRate",
  maxHr: "maxHeartRate",
  stressAvg: "averageStressLevel",
  stressMax: "maxStressLevel",
  restStressSeconds: "restStressDuration",
  lowStressSeconds: "lowStressDuration",
  mediumStressSeconds: "mediumStressDuration",
  highStressSeconds: "highStressDuration",
  bodyBatteryHigh: "bodyBatteryHighestValue",
  bodyBatteryLow: "bodyBatteryLowestValue",
  bodyBatteryCharged: "bodyBatteryChargedValue",
  bodyBatteryDrained: "bodyBatteryDrainedValue",
  bodyBatteryAtWake: "bodyBatteryAtWakeTime",
  steps: "totalSteps",
  intensityModerate: "moderateIntensityMinutes",
  intensityVigorous: "vigorousIntensityMinutes",
  activeKcal: "activeKilocalories",
  floors: "floorsAscended"
};
const DAY_SLEEP_SPEC = {
  sleepSeconds: "sleepTimeSeconds",
  deepSeconds: "deepSleepSeconds",
  lightSeconds: "lightSleepSeconds",
  remSeconds: "remSleepSeconds",
  awakeSeconds: "awakeSleepSeconds",
  awakeCount: "awakeCount",
  napSeconds: "napTimeSeconds",
  sleepScore: "sleepScores.overall.value",
  sleepHr: "avgHeartRate",
  sleepStress: "avgSleepStress",
  sleepRespiration: "averageRespirationValue",
  sleepSpo2: "averageSpO2Value"
};
const DAY_HRV_SPEC = {
  hrvLastNight: "hrvSummary.lastNightAvg",
  hrvWeekly: "hrvSummary.weeklyAvg",
  hrv5MinHigh: "hrvSummary.lastNight5MinHigh",
  hrvBaselineLow: "hrvSummary.baseline.balancedLow",
  hrvBaselineHigh: "hrvSummary.baseline.balancedUpper",
  status: {path: "hrvSummary.status", enum: HRV_STATUS}
};
const SNAPSHOT = {
  daily: {dataset: "daily_summary", params: (date) => ({calendarDate: date}), spec: DAY_DAILY_SPEC},
  sleep: {dataset: "sleep_day", params: (date) => ({date}), spec: DAY_SLEEP_SPEC},
  hrv: {dataset: "hrv_day", params: (date) => ({calendarDate: date}), spec: DAY_HRV_SPEC}
};

async function snapshotRead(date, access, send, key) {
  const names = Object.keys(SNAPSHOT);
  const requests = names.map((n) => {
    const {path, query} = buildRequest(SNAPSHOT[n].dataset, SNAPSHOT[n].params(date));
    return {name: n, path, query};
  });
  const auth = "Bearer " + await access(key);
  const results = await runBudget(requests.map((r) => async () => ({raw: await send(r.path, auth, r.query)})));
  const body = {source: SOURCE, view: "snapshot", date};
  const unavailable = {};
  let anyFailure = false, withData = 0;
  results.forEach((res, i) => {
    const name = requests[i].name;
    if (!res.ok) { unavailable[name] = classify(res.error); anyFailure = true; return; }
    const raw = res.value.raw;
    if (!raw || !raw.trim()) { unavailable[name] = "no_data"; return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { unavailable[name] = "data_format"; anyFailure = true; return; }
    const picked = pickNumbers(parsed, SNAPSHOT[name].spec);
    if (!Object.keys(picked).length) { unavailable[name] = "no_data"; return; }
    body[name] = picked;
    withData++;
  });
  body.unavailable = unavailable;
  body.state = Object.keys(unavailable).length ? "partial" : "complete";
  return {body, meta: {sections: names}, isError: withData === 0 && anyFailure};
}

const INTRADAY = {
  heart_rate: {
    dataset: "heart_rate", params: (date) => ({date}), min: 20, max: 250,
    samples: (p) => p?.heartRateValues,
    descriptors: (p) => p?.heartRateValueDescriptors,
    descIndex: (d) => d?.index, descKey: (d) => d?.key,
    tsKey: "timestamp", valKey: "heartrate",
    stamps: (p) => [p?.startTimestampGMT, p?.startTimestampLocal]
  },
  body_battery: {
    dataset: "body_battery", params: (date) => ({startDate: date, endDate: date}), min: 0, max: 100,
    samples: (p) => (Array.isArray(p) && p.length ? p[0]?.bodyBatteryValuesArray : undefined),
    descriptors: (p) => (Array.isArray(p) && p.length ? p[0]?.bodyBatteryValueDescriptorDTOList : undefined),
    descIndex: (d) => d?.bodyBatteryValueDescriptorIndex, descKey: (d) => d?.bodyBatteryValueDescriptorKey,
    tsKey: "timestamp", valKey: "bodybatterylevel",
    stamps: (p) => (Array.isArray(p) && p.length ? [p[0]?.startTimestampGMT, p[0]?.startTimestampLocal] : [])
  }
};

// Garmin timestamps arrive with no zone suffix; treat those as GMT, never host-local.
const parseStamp = (v) => {
  const s = typeof v === "string" ? v : v && typeof v === "object" && typeof v.date === "string" ? v.date : null;
  if (s === null) return NaN;
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? Date.parse(s) : Date.parse(s + "Z");
};

async function intradayRead(date, series, bucketMinutes, access, send, key) {
  const cfg = INTRADAY[series];
  const {path, query} = buildRequest(cfg.dataset, cfg.params(date));
  const auth = "Bearer " + await access(key);
  const raw = await send(path, auth, query);
  const body = {source: SOURCE, view: "intraday", date, series, bucketMinutes};
  let parsed;
  if (raw && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch { throw new Error("data_format"); }
  }
  const [gmtRaw, localRaw] = cfg.stamps(parsed);
  const gmt = parseStamp(gmtRaw), local = parseStamp(localRaw);
  let offset = 0;
  body.timeZone = "GMT";
  if (Number.isFinite(gmt) && Number.isFinite(local)) {
    const diff = local - gmt;
    if (diff % 60000 === 0 && Math.abs(diff) <= 14 * 3600000) { offset = diff; body.timeZone = "local"; }
  }
  let tsIndex = 0, valIndex = 1;
  const descriptors = cfg.descriptors(parsed);
  if (Array.isArray(descriptors)) {
    for (const d of descriptors) {
      const idx = cfg.descIndex(d);
      if (!Number.isInteger(idx) || idx < 0) continue;
      const k = String(cfg.descKey(d) ?? "").toLowerCase();
      if (k === cfg.tsKey) tsIndex = idx;
      else if (k === cfg.valKey) valIndex = idx;
    }
  }
  const buckets = new Map();
  const samples = cfg.samples(parsed);
  if (Array.isArray(samples)) {
    for (const sample of samples) {
      if (!Array.isArray(sample)) continue;
      const ts = sample[tsIndex], value = sample[valIndex];
      if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < cfg.min || value > cfg.max) continue;
      const localMs = ts + offset;
      const dayStart = Math.floor(localMs / DAY_MS) * DAY_MS;
      if (dateStr(dayStart / DAY_MS) !== date) continue;
      const bucketStart = dayStart + Math.floor((localMs - dayStart) / 60000 / bucketMinutes) * bucketMinutes * 60000;
      const time = new Date(bucketStart).toISOString().slice(11, 16);
      let b = buckets.get(time);
      if (!b) { b = {n: 0, sum: 0, min: Infinity, max: -Infinity}; buckets.set(time, b); }
      b.n++; b.sum += value; if (value < b.min) b.min = value; if (value > b.max) b.max = value;
    }
  }
  if (!buckets.size) { body.state = "no_data"; return {body, meta: {sections: ["buckets"]}, isError: false}; }
  body.buckets = [...buckets].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([time, b]) => ({
    time, n: b.n, mean: round1(b.sum / b.n), min: b.min, max: b.max
  }));
  return {body, meta: {sections: ["buckets"]}, isError: false};
}

async function dayRead(args, access, send, key) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some((k) => !["date", "view", "series", "bucketMinutes"].includes(k))) {
    throw new Error("invalid_arguments");
  }
  if (!Number.isFinite(parseDate(args.date))) throw new Error("invalid_dates");
  const view = args.view === undefined ? "snapshot" : args.view;
  if (view !== "snapshot" && view !== "intraday") throw new Error("invalid_view");
  if (args.series !== undefined && args.series !== "heart_rate" && args.series !== "body_battery") throw new Error("invalid_series");
  if (args.bucketMinutes !== undefined && ![5, 15, 60].includes(args.bucketMinutes)) throw new Error("invalid_bucket");
  if (view === "intraday") {
    if (args.series === undefined) throw new Error("invalid_series");
    return intradayRead(args.date, args.series, args.bucketMinutes ?? 15, access, send, key);
  }
  return snapshotRead(args.date, access, send, key);
}

const annotations = {readOnlyHint: true, destructiveHint: false, openWorldHint: true};
export const derivedTools = [
  {
    name: "garmin_trends",
    description: "Recovery trends over up to 366 days, bucketed by day, week or month: resting HR, HRV, sleep, stress, Body Battery, respiration, SpO2, intensity minutes and steps. Computed by this server from Garmin daily data. Use garmin_recovery for raw records of up to 28 days.",
    inputSchema: {type: "object", properties: {
      view: {type: "string", enum: ["recovery"]},
      startDate: {type: "string", format: "date"},
      endDate: {type: "string", format: "date"},
      bucket: {type: "string", enum: ["day", "week", "month"]},
      families: {type: "array", items: {type: "string", enum: ["daily", "hrv", "sleep"]}}
    }, required: ["view", "startDate", "endDate"], additionalProperties: false},
    annotations
  },
  {
    name: "garmin_day",
    description: "One date: recovery snapshot (sleep, HRV, resting HR, stress, Body Battery, steps, intensity minutes), or intraday heart rate / Body Battery averaged into 5-, 15- or 60-minute buckets.",
    inputSchema: {type: "object", properties: {
      date: {type: "string", format: "date"},
      view: {type: "string", enum: ["snapshot", "intraday"]},
      series: {type: "string", enum: ["heart_rate", "body_battery"]},
      bucketMinutes: {type: "integer", enum: [5, 15, 60]}
    }, required: ["date"], additionalProperties: false},
    annotations
  }
];
export function isDerivedTool(name) { return derivedTools.some((t) => t.name === name); }
export async function derivedRead(name, args, access, send, key) {
  if (name === "garmin_trends") return trendsRead(args, access, send, key);
  if (name === "garmin_day") return dayRead(args, access, send, key);
  throw new Error("invalid_arguments");
}
