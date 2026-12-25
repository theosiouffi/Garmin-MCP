import {buildRequest, FIT_FREE_LIMIT} from "./personal.mjs";

const SOURCE = "Garmin Connect Personal API";
const DAY_MS = 86400000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)?$/;
export const TYPE_KEY = /^[a-z0-9_]{1,40}$/;
export const UPPER_KEY = /^[A-Z0-9_]{1,40}$/;
const HRV_STATUS = new Set(["balanced", "unbalanced", "low", "poor"]);
const SAFE_CODE = /^(?:garmin_http_\d{3}|(?:token|data)_[a-z_]+|unrecognized_response|no_data|range_too_long|page_limit)$/;

const epochDay = (s) => Date.parse(s + "T00:00:00Z") / DAY_MS;
const dateStr = (d) => new Date(d * DAY_MS).toISOString().slice(0, 10);
const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;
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
    } else if (typeof value === "string") {
      if (entry.enum && entry.enum.has(value.toLowerCase())) out[name] = value.toLowerCase();
      else if (entry.datePrefix && DATE_PREFIX.test(value)) out[name] = value.slice(0, 10);
      else if (entry.slug instanceof RegExp && entry.slug.test(value)) out[name] = value;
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
      Object.keys(args).some((k) => !["view", "startDate", "endDate", "bucket", "families", "activityType", "minDistance", "maxDistance"].includes(k))) {
    throw new Error("invalid_arguments");
  }
  const t0 = parseDate(args.startDate), t1 = parseDate(args.endDate);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0 || (t1 - t0) / DAY_MS > 365) throw new Error("invalid_dates");
  if (args.view !== "recovery" && args.view !== "training_load" && args.view !== "bests") throw new Error("invalid_view");
  if (args.view === "training_load") return trainingLoadRead(args, t0, t1, access, send, key);
  if (args.view === "bests") return bestsRead(args, access, send, key);
  if (args.activityType !== undefined || args.minDistance !== undefined || args.maxDistance !== undefined) throw new Error("invalid_arguments");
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

const LOAD_SPEC = {
  date: {path: "startTimeLocal", datePrefix: true},
  type: {path: "activityType.typeKey", slug: TYPE_KEY},
  id: "activityId",
  load: "activityTrainingLoad",
  durationSeconds: "duration",
  distanceM: "distance",
  z1: "hrTimeInZone_1", z2: "hrTimeInZone_2", z3: "hrTimeInZone_3", z4: "hrTimeInZone_4", z5: "hrTimeInZone_5",
  aerobicTe: "aerobicTrainingEffect",
  anaerobicTe: "anaerobicTrainingEffect"
};

// Shared activity_search fetch: the first page of every chunk through runBudget, then
// further pages sequentially while the 15-GET budget lasts. A chunk left with
// unfetched pages is marked failed with page_limit.
async function fetchActivityPages(chunks, paramsFor, access, send, key) {
  const auth = "Bearer " + await access(key);
  let gets = 0;
  const first = chunks.map((c) => buildRequest("activity_search", paramsFor(c, 0)));
  const results = await runBudget(first.map((r) => async () => {
    gets++;
    return {raw: await send(r.path, auth, r.query)};
  }));
  const st = chunks.map((c) => ({chunk: c, failed: null, pages: []}));
  results.forEach((res, i) => {
    if (!res.ok) { st[i].failed = classify(res.error); return; }
    const raw = res.value.raw;
    if (!raw || !raw.trim()) { st[i].pages = [[]]; return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { st[i].failed = "data_format"; return; }
    st[i].pages = [Array.isArray(parsed) ? parsed : []];
  });
  for (const s of st) {
    if (s.failed) continue;
    let start = 99;
    while (s.pages[s.pages.length - 1].length === 99 && gets < 15) {
      const {path, query} = buildRequest("activity_search", paramsFor(s.chunk, start));
      let raw;
      try { gets++; raw = await send(path, auth, query); }
      catch (e) { s.failed = classify(e); break; }
      if (!raw || !raw.trim()) { s.pages.push([]); break; }
      let parsed;
      try { parsed = JSON.parse(raw); } catch { s.failed = "data_format"; break; }
      const rows = Array.isArray(parsed) ? parsed : [];
      s.pages.push(rows);
      start += 99;
      if (rows.length < 99) break;
    }
    if (!s.failed && s.pages[s.pages.length - 1].length === 99 && gets >= 15) s.failed = "page_limit";
  }
  return st;
}

async function trainingLoadRead(args, t0, t1, access, send, key) {
  const startDate = args.startDate, endDate = args.endDate;
  if ((t1 - t0) / DAY_MS + 1 > 120) throw new Error("invalid_dates");
  if (args.families !== undefined) throw new Error("invalid_arguments");
  if (args.minDistance !== undefined || args.maxDistance !== undefined) throw new Error("invalid_arguments");
  let activityType;
  if (args.activityType !== undefined) {
    if (typeof args.activityType !== "string" || !TYPE_KEY.test(args.activityType)) throw new Error("invalid_arguments");
    activityType = args.activityType;
  }
  const fetchStart = dateStr(t0 / DAY_MS - 27);
  const chunks = chunkRange(fetchStart, endDate, 28);
  const paramsFor = (chunk, start) => {
    const p = {startDate: chunk.start, endDate: chunk.end, start, limit: 99, excludeChildren: true};
    if (activityType) p.activityType = activityType;
    return p;
  };
  const st = await fetchActivityPages(chunks, paramsFor, access, send, key);
  const unavailable = {};
  let anyFailure = false;
  for (const s of st) if (s.failed) { anyFailure = true; if (!unavailable.activities) unavailable.activities = s.failed; }
  const known = new Map();
  for (let d = t0 / DAY_MS - 27; d <= t1 / DAY_MS; d++) known.set(dateStr(d), true);
  for (const s of st) {
    if (!s.failed) continue;
    for (let d = epochDay(s.chunk.start); d <= epochDay(s.chunk.end); d++) known.set(dateStr(d), false);
  }
  const byDay = new Map();
  const seen = new Set();
  let totalRows = 0;
  for (const s of st) {
    if (s.failed) continue;
    for (const page of s.pages) for (const row of page) {
      const picked = pickNumbers(row, LOAD_SPEC);
      if (typeof picked.date !== "string" || picked.date < fetchStart || picked.date > endDate) continue;
      if (typeof picked.id === "number") {
        if (seen.has(picked.id)) continue;
        seen.add(picked.id);
      }
      totalRows++;
      let day = byDay.get(picked.date);
      if (!day) {
        day = {load: 0, activities: 0, withoutLoad: 0, durationSeconds: 0, distanceM: 0,
          z: [0, 0, 0, 0, 0], zoneSeen: false, aerobicTe: [], anaerobicTe: [], types: new Map()};
        byDay.set(picked.date, day);
      }
      day.activities++;
      if (typeof picked.load === "number") day.load += picked.load; else day.withoutLoad++;
      if (typeof picked.durationSeconds === "number") day.durationSeconds += picked.durationSeconds;
      if (typeof picked.distanceM === "number") day.distanceM += picked.distanceM;
      for (let z = 1; z <= 5; z++) if (typeof picked["z" + z] === "number") { day.z[z - 1] += picked["z" + z]; day.zoneSeen = true; }
      if (typeof picked.aerobicTe === "number") day.aerobicTe.push(picked.aerobicTe);
      if (typeof picked.anaerobicTe === "number") day.anaerobicTe.push(picked.anaerobicTe);
      if (typeof picked.type === "string") {
        let t = day.types.get(picked.type);
        if (!t) { t = {activities: 0, durationSeconds: 0, distanceM: 0, load: 0}; day.types.set(picked.type, t); }
        t.activities++;
        if (typeof picked.durationSeconds === "number") t.durationSeconds += picked.durationSeconds;
        if (typeof picked.distanceM === "number") t.distanceM += picked.distanceM;
        if (typeof picked.load === "number") t.load += picked.load;
      }
    }
  }
  const windowStats = (ed, back) => {
    const vals = [];
    for (let k = back; k >= 0; k--) {
      const dk = dateStr(ed - k);
      if (known.get(dk) !== true) return null;
      vals.push(byDay.get(dk)?.load ?? 0);
    }
    const n = vals.length, sum = vals.reduce((a, v) => a + v, 0), mean = sum / n;
    const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / n);
    return {sum, mean, sd};
  };
  const days = [];
  for (let d = t0; d <= t1; d += DAY_MS) {
    const ed = d / DAY_MS, date = dateStr(ed);
    const row = {date};
    if (known.get(date) === true) {
      const day = byDay.get(date);
      row.load = round1(day ? day.load : 0);
      row.activities = day ? day.activities : 0;
      if (day && day.withoutLoad > 0) row.withoutLoad = day.withoutLoad;
      const w7 = windowStats(ed, 6), w28 = windowStats(ed, 27);
      if (w7) row.acute7 = round1(w7.mean);
      if (w28) row.chronic28 = round1(w28.mean);
      if (w7 && w28 && w28.mean > 0) row.ratio = round2(w7.mean / w28.mean);
      if (w7 && w7.sd > 0) {
        const m = w7.mean / w7.sd;
        row.monotony7 = round2(m);
        row.strain7 = round1(w7.sum * m);
      }
    }
    days.push(row);
  }
  const weeks = [], weekByKey = new Map(), sports = [], sportByKey = new Map();
  for (let d = t0; d <= t1; d += DAY_MS) {
    const ed = d / DAY_MS, date = dateStr(ed);
    const wk = ed - (((ed + 4) % 7 + 6) % 7);
    let w = weekByKey.get(wk);
    if (!w) {
      w = {start: ed, end: ed, knownDays: 0, activities: 0, durationSeconds: 0, distanceM: 0, load: 0,
        z: [0, 0, 0, 0, 0], zoneSeen: false, aerobicTe: [], anaerobicTe: []};
      weekByKey.set(wk, w); weeks.push(w);
    }
    w.end = ed;
    if (known.get(date) !== true) continue;
    w.knownDays++;
    const day = byDay.get(date);
    if (!day) continue;
    w.activities += day.activities;
    w.durationSeconds += day.durationSeconds;
    w.distanceM += day.distanceM;
    w.load += day.load;
    for (let z = 0; z < 5; z++) w.z[z] += day.z[z];
    if (day.zoneSeen) w.zoneSeen = true;
    w.aerobicTe.push(...day.aerobicTe);
    w.anaerobicTe.push(...day.anaerobicTe);
    for (const [type, t] of day.types) {
      const key2 = wk + "|" + type;
      let sp = sportByKey.get(key2);
      if (!sp) {
        sp = {weekStart: w.start, type, activities: 0, durationSeconds: 0, distanceM: 0, load: 0};
        sportByKey.set(key2, sp); sports.push(sp);
      }
      sp.activities += t.activities;
      sp.durationSeconds += t.durationSeconds;
      sp.distanceM += t.distanceM;
      sp.load += t.load;
    }
  }
  const mean = (a) => round1(a.reduce((x, v) => x + v, 0) / a.length);
  const weekRows = weeks.map((w) => {
    const out = {start: dateStr(w.start), end: dateStr(w.end)};
    if (w.knownDays > 0) {
      out.activities = w.activities;
      out.durationSeconds = round1(w.durationSeconds);
      out.distanceM = round1(w.distanceM);
      out.load = round1(w.load);
      if (w.zoneSeen) for (let z = 0; z < 5; z++) out["z" + (z + 1) + "Seconds"] = round1(w.z[z]);
      if (w.aerobicTe.length) out.aerobicTeMean = mean(w.aerobicTe);
      if (w.anaerobicTe.length) out.anaerobicTeMean = mean(w.anaerobicTe);
    }
    return out;
  });
  sports.sort((a, b) => a.weekStart - b.weekStart || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  const sportRows = sports.map((s) => ({weekStart: dateStr(s.weekStart), type: s.type, activities: s.activities,
    durationSeconds: round1(s.durationSeconds), distanceM: round1(s.distanceM), load: round1(s.load)}));
  const body = {
    source: SOURCE, view: "training_load",
    derived: "Computed by this server from Garmin per-activity training load; not Garmin Training Status.",
    startDate, endDate,
    state: Object.keys(unavailable).length ? "partial" : "complete",
    unavailable, days, weeks: weekRows, sports: sportRows
  };
  if (activityType) body.activityType = activityType;
  return {body, meta: {sections: ["days", "weeks", "sports", "unavailable"], next: "Use a shorter range or one activityType."},
    isError: totalRows === 0 && anyFailure};
}

const BEST_SPEC = {
  id: "activityId",
  date: {path: "startTimeLocal", datePrefix: true},
  type: {path: "activityType.typeKey", slug: TYPE_KEY},
  distance: "distance",
  duration: "duration",
  elevationGain: "elevationGain",
  averageSpeed: "averageSpeed",
  load: "activityTrainingLoad",
  power60: "maxAvgPower_60",
  power300: "maxAvgPower_300",
  power1200: "maxAvgPower_1200",
  power3600: "maxAvgPower_3600"
};
const BEST_RANKINGS = [
  ["longestDistance", "distance"], ["longestDuration", "duration"], ["mostElevation", "elevationGain"],
  ["fastestAverageSpeed", "averageSpeed"], ["highestLoad", "load"],
  ["bestPower60s", "power60"], ["bestPower300s", "power300"],
  ["bestPower1200s", "power1200"], ["bestPower3600s", "power3600"]
];

async function bestsRead(args, access, send, key) {
  const startDate = args.startDate, endDate = args.endDate;
  if (args.families !== undefined) throw new Error("invalid_arguments");
  let activityType, minDistance, maxDistance;
  if (args.activityType !== undefined) {
    if (typeof args.activityType !== "string" || !TYPE_KEY.test(args.activityType)) throw new Error("invalid_arguments");
    activityType = args.activityType;
  }
  if (args.minDistance !== undefined) {
    if (!Number.isSafeInteger(args.minDistance) || args.minDistance < 0) throw new Error("invalid_arguments");
    minDistance = args.minDistance;
  }
  if (args.maxDistance !== undefined) {
    if (!Number.isSafeInteger(args.maxDistance) || args.maxDistance < 0) throw new Error("invalid_arguments");
    maxDistance = args.maxDistance;
  }
  if (minDistance !== undefined && maxDistance !== undefined && minDistance > maxDistance) throw new Error("invalid_arguments");
  const chunks = chunkRange(startDate, endDate, 28);
  const paramsFor = (chunk, start) => {
    const p = {startDate: chunk.start, endDate: chunk.end, start, limit: 99, excludeChildren: true};
    if (activityType) p.activityType = activityType;
    if (minDistance !== undefined) p.minDistance = minDistance;
    if (maxDistance !== undefined) p.maxDistance = maxDistance;
    return p;
  };
  const st = await fetchActivityPages(chunks, paramsFor, access, send, key);
  const unavailable = {};
  let anyFailure = false;
  for (const s of st) if (s.failed) { anyFailure = true; if (!unavailable.activities) unavailable.activities = s.failed; }
  // Rows need a numeric activityId (the handle for garmin_activity_analysis) and an
  // in-range date; duplicates across pages and chunks are dropped by activityId.
  const seen = new Set();
  const rows = [];
  for (const s of st) {
    if (s.failed) continue;
    for (const page of s.pages) for (const row of page) {
      const picked = pickNumbers(row, BEST_SPEC);
      if (typeof picked.id !== "number" || typeof picked.date !== "string") continue;
      if (picked.date < startDate || picked.date > endDate) continue;
      if (seen.has(picked.id)) continue;
      seen.add(picked.id);
      rows.push(picked);
    }
  }
  const rankings = {};
  for (const [name, field] of BEST_RANKINGS) {
    const top = rows.filter((r) => typeof r[field] === "number")
      .sort((a, b) => b[field] - a[field] || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .slice(0, 5)
      .map((r) => {
        const e = {activityId: r.id, date: r.date};
        if (typeof r.type === "string") e.type = r.type;
        e.value = r[field];
        return e;
      });
    if (top.length) rankings[name] = top;
  }
  const body = {
    source: SOURCE, view: "bests",
    derived: "Whole-activity values from Garmin activity summaries; not within-activity best efforts.",
    startDate, endDate,
    state: Object.keys(unavailable).length ? "partial" : "complete",
    unavailable, activitiesScanned: rows.length, rankings
  };
  if (activityType) body.activityType = activityType;
  if (minDistance !== undefined) body.minDistance = minDistance;
  if (maxDistance !== undefined) body.maxDistance = maxDistance;
  return {body, meta: {sections: ["rankings", "unavailable"], next: "Use a shorter range, one activityType, or a distance band."},
    isError: rows.length === 0 && anyFailure};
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
  if (body.timeZone === "local") body.note = "Times use the day's starting UTC offset.";
  if (!buckets.size) { body.state = "no_data"; return {body, meta: {sections: ["buckets"]}, isError: false}; }
  body.buckets = [...buckets].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([time, b]) => ({
    time, n: b.n, mean: round1(b.sum / b.n), min: b.min, max: b.max
  }));
  body.state = "complete";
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

const SUMMARY_NUMBERS = ("duration movingDuration elapsedDuration distance elevationGain elevationLoss averageSpeed " +
  "averageMovingSpeed maxSpeed avgGradeAdjustedSpeed averageHR maxHR minHR averageRunCadence maxRunCadence " +
  "averageBikeCadence maxBikeCadence averagePower maxPower normalizedPower maxPowerTwentyMinutes " +
  "functionalThresholdPower totalWork trainingEffect anaerobicTrainingEffect activityTrainingLoad trainingStressScore " +
  "intensityFactor calories averageTemperature avgRespirationRate groundContactTime strideLength verticalOscillation " +
  "verticalRatio recoveryHeartRate differenceBodyBattery moderateIntensityMinutes vigorousIntensityMinutes steps " +
  "beginPotentialStamina endPotentialStamina").split(" ");
const SUMMARY_SPEC = {
  type: {path: "activityTypeDTO.typeKey", slug: TYPE_KEY},
  date: {path: "summaryDTO.startTimeLocal", datePrefix: true},
  trainingEffectLabel: {path: "summaryDTO.trainingEffectLabel", slug: UPPER_KEY},
  ...Object.fromEntries(SUMMARY_NUMBERS.map((n) => [n, "summaryDTO." + n]))
};
const SPLIT_NUMBERS = ("noOfSplits duration movingDuration distance elevationGain elevationLoss averageSpeed maxSpeed " +
  "avgGradeAdjustedSpeed averageHR maxHR averageRunCadence averageBikeCadence averagePower normalizedPower calories").split(" ");
const SPLIT_SPEC = {
  splitType: {path: "splitType", slug: UPPER_KEY},
  ...Object.fromEntries(SPLIT_NUMBERS.map((n) => [n, n]))
};

async function activityRead(args, access, send, key, readBinary) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some((k) => !["activityId", "view", "unit"].includes(k))) {
    throw new Error("invalid_arguments");
  }
  if (!Number.isSafeInteger(args.activityId) || args.activityId < 1) throw new Error("invalid_arguments");
  const view = args.view === undefined ? "summary" : args.view;
  if (!["summary", "splits", "fit", "strength"].includes(view)) throw new Error("invalid_view");
  if (args.unit !== undefined && (view !== "fit" || (args.unit !== "km" && args.unit !== "mi"))) {
    throw new Error("invalid_arguments");
  }
  if (view === "fit" || view === "strength") {
    return fitRead(args.activityId, view, args.unit ?? "km", access, send, key, readBinary);
  }
  const {path, query} = buildRequest("activity_detail", {activityId: args.activityId});
  const auth = "Bearer " + await access(key);
  const raw = await send(path, auth, query);
  const body = {source: SOURCE, view, activityId: args.activityId};
  let parsed;
  if (raw && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch { throw new Error("data_format"); }
  }
  if (view === "summary") {
    const picked = pickNumbers(parsed ?? {}, SUMMARY_SPEC);
    if (!Object.keys(picked).length) {
      body.state = "no_data";
      return {body, meta: {sections: []}, isError: false};
    }
    Object.assign(body, picked);
    return {body, meta: {sections: Object.keys(picked)}, isError: false};
  }
  const rows = Array.isArray(parsed?.splitSummaries) ? parsed.splitSummaries : [];
  const splits = [];
  for (const row of rows) {
    const picked = pickNumbers(row, SPLIT_SPEC);
    if (typeof picked.splitType === "string") splits.push(picked);
  }
  if (!splits.length) {
    body.state = "no_data";
    return {body, meta: {sections: ["splits"]}, isError: false};
  }
  body.splits = splits;
  return {body, meta: {sections: ["splits"]}, isError: false};
}

// FIT views: download the original file, decode under the Free-plan cap and analyse.
// fit.mjs and fit-analysis.mjs load lazily, so the other views pay no decode cost.
async function fitRead(activityId, view, unit, access, send, key, readBinary) {
  const {path} = buildRequest("activity_original", {activityId});
  const auth = "Bearer " + await access(key);
  const bytes = await readBinary(path, auth);
  const {fitMessages} = await import("./fit.mjs");
  const analysis = await import("./fit-analysis.mjs");
  const msgs = fitMessages(bytes, FIT_FREE_LIMIT);
  if (view === "strength") {
    const body = {source: SOURCE, view: "strength", activityId, ...analysis.strengthSets(msgs)};
    return {body, meta: {sections: ["sets", "byCategory"]}, isError: false};
  }
  let zoneFloors = null, zonesError = null;
  if (analysis.needsZoneFloors(msgs)) {
    // The zones GET is auxiliary: if it fails, return the analysis without zones.
    try {
      const zonesReq = buildRequest("heart_rate_zones", {});
      const raw = await send(zonesReq.path, auth, zonesReq.query);
      zoneFloors = raw && raw.trim() ? analysis.zoneFloorsFor(JSON.parse(raw), msgs.sessions[0]?.sport) : null;
    } catch (e) { zonesError = e instanceof SyntaxError ? "data_format" : classify(e); }
  }
  const body = {source: SOURCE, view: "fit", activityId, unit, ...analysis.analyzeRun(msgs, {unit, zoneFloors})};
  if (zonesError) body.unavailable = {zones: zonesError};
  return {body, meta: {sections: ["session", "splits", "zones", "bests", "drift"]}, isError: false};
}

const annotations = {readOnlyHint: true, destructiveHint: false, openWorldHint: true};
export const derivedTools = [
  {
    name: "garmin_trends",
    description: "Recovery trends over up to 366 days, bucketed by day, week or month: resting HR, HRV, sleep, stress, Body Battery, respiration, SpO2, intensity minutes and steps. Computed by this server from Garmin daily data. Use garmin_recovery for raw records of up to 28 days. training_load: daily load from per-activity training load with 7- and 28-day rolling means, ratio, monotony and strain, plus weekly volume, zones and sports. Computed by this server; not Garmin Training Status. bests: top 5 whole-activity rankings over up to 366 days (distance, duration, elevation gain, average speed, training load, and max average power over 60 s, 300 s, 1200 s and 3600 s), filterable by activityType and a minDistance/maxDistance band in metres. Whole-activity values from Garmin summaries; not within-activity best efforts.",
    inputSchema: {type: "object", properties: {
      view: {type: "string", enum: ["recovery", "training_load", "bests"]},
      startDate: {type: "string", format: "date"},
      endDate: {type: "string", format: "date"},
      bucket: {type: "string", enum: ["day", "week", "month"]},
      families: {type: "array", items: {type: "string", enum: ["daily", "hrv", "sleep"]}},
      activityType: {type: "string", pattern: "^[a-z0-9_]{1,40}$"},
      minDistance: {type: "integer", minimum: 0},
      maxDistance: {type: "integer", minimum: 0}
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
  },
  {
    name: "garmin_activity_analysis",
    description: "One activity from its Garmin activity ID (get it from activity search): summary metrics, or Garmin's per-split-type summaries (intervals active/rest, run/walk, climbs). No GPS. fit: per-km/mile splits, HR zone time, best efforts and HR drift from the original FIT file (Free plan: files up to 40 KB, roughly 20-25 min). strength: per-set exercise category, reps and weight.",
    inputSchema: {type: "object", properties: {
      activityId: {type: "integer", minimum: 1},
      view: {type: "string", enum: ["summary", "splits", "fit", "strength"]},
      unit: {type: "string", enum: ["km", "mi"]}
    }, required: ["activityId"], additionalProperties: false},
    annotations
  }
];
export function isDerivedTool(name) { return derivedTools.some((t) => t.name === name); }
export async function derivedRead(name, args, access, send, key, readBinary) {
  if (name === "garmin_trends") return trendsRead(args, access, send, key);
  if (name === "garmin_day") return dayRead(args, access, send, key);
  if (name === "garmin_activity_analysis") return activityRead(args, access, send, key, readBinary);
  throw new Error("invalid_arguments");
}
