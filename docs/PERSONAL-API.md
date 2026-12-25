# Personal API coverage

**Scope:** 28 official read-only API endpoints, Garmin Connect Personal API Swagger 1.0.0. Documentation checked 7 December 2026. A listed endpoint is implemented, not an assurance of live availability or field coverage for every Garmin device. This is not a Garmin Business integration.

- **Activity (6):** activity types, detail, performed workouts, paginated activity search, original FIT download, wellness activity summaries.
- **Health (19):** heart-rate zones, fitness age, weight goals, day HRV, range HRV, VO₂max, nutrition, day sleep, range sleep, hydration, steps, stress, daily wellness summary, range daily wellness summaries, all weight entries, range weight summary, Body Battery, SpO₂ and daily heart-rate sample data.
- **Women's health (2):** cycle summary and detailed cycle day, only by direct request. No background collection.
- **Profile (1):** profile settings with direct identifiers omitted.

The catalog tools share one request and projection path: `garmin_capabilities` lists the catalog and accepted parameters (pass `dataset` for one endpoint's full parameter list, otherwise a compact index of dataset, max range and required parameters); `garmin_personal_data` selects one read-only dataset; `garmin_swim_details` reads a pool swim by Garmin activity identifier. The original `garmin_recovery` and `garmin_activities` are built on the same catalog projection, so their returned field names follow the catalog schemas. The API key exchange is internal and never exposed as a tool. No unofficial endpoints are used. The three derived tools (`garmin_trends`, `garmin_day`, `garmin_activity_analysis`) read through a separate narrow path, described under [Derived tools](#derived-tools).

Example arguments:

```json
{"dataset":"activity_search","parameters":{"startDate":"2025-01-03","endDate":"2025-01-03","activityType":"swimming","start":0,"limit":20}}
```

```json
{"activityId":12345,"section":"activeLengths","offset":0,"limit":50}
```

Use a returned activity identifier, not the example ID, on your own deployment. For the swim total use section `summary`; for pauses use `restIntervals`; separate timer stops are listed as `timerEvents`. The time attributed to active lengths uses the FIT timer field when present (elapsed-time fallback); pace uses only lengths with both time and a valid pool distance. Idle lengths are counted separately. Missing or ambiguous lengths are not silently filled. For JSON charts such as `heartRateValues`, use the section selector and offset/limit. Garmin activity pagination uses the inner parameters `start` and `limit`, with `garminPage.nextStart` provided when a further page might exist. Paginators have bounds, and older ranges may require separate requests.

### FIT views and sections

`activity_original` returns one view per call: `summary`, `sessions`, `laps`, `lengths`, `records`, `events`, `sets`, `devices`, `zones`, `activity`, `strengthExercises` or `swim`. With no `section`, `garmin_personal_data` returns the `summary` view plus a `views` list of all available names. The first segment of `section` selects the view and the rest of the path resolves inside it, so `section: "lengths"` returns only lengths and `section: "summary.counts"` returns the counts. An unknown first segment is an `invalid_section` error. `garmin_swim_details` always uses the `swim` view and its `section` resolves inside the swim object, as before. Only the requested view is post-processed, which reduces CPU time and memory; very large activities may still exceed the Workers Free plan's CPU limit.

### Derived tools

Three tools combine and reduce catalog data rather than projecting Garmin documents: `garmin_trends` (views `recovery`, `training_load`, `bests`), `garmin_day` (`snapshot`, `intraday`) and `garmin_activity_analysis` (`summary`, `splits`, `fit`, `strength`). `recovery` buckets resting HR, HRV, sleep, stress, Body Battery, respiration, SpO2, intensity minutes and steps by day, week or month; `training_load` gives daily load with 7- and 28-day rolling means, ratio, monotony and strain, plus weekly volume, zones and sports; `bests` ranks the top 5 whole activities by distance, duration, elevation gain, average speed, load and max average power; `snapshot` and `intraday` cover one date; `summary` and `splits` read one activity's detail; `fit` computes per-km/mile splits, HR zone time, best efforts and HR drift from the original FIT file; `strength` lists per-set category, reps and weight. They read only listed numbers, strict dates and fixed enums through a narrow picker, never whole Garmin replies.

- **Call budget:** at most 15 upstream GETs per call, at most 4 in flight, checked before any network call; longer ranges are refused with `range_too_long`.
- **Range limits:** recovery up to 366 days (daily family), 182 days (HRV) and 186 days (sleep); `training_load` up to 120 days shown; `bests` up to 366 days.
- **FIT limit:** `fit` and `strength` analyse the original file only up to 40 KB of unzipped FIT, roughly 20-25 minutes of a GPS run recorded every second (less with more sensors). Larger files return `fit_too_large`; use `summary` or `splits` instead.
- **CPU:** `bests` over a full year for someone who trains daily, and `training_load` at 120 days, are close to the Free plan's 10 ms CPU limit; a shorter range or one `activityType` is safer.
- All derived values are computed by this server, not Garmin scores. Missing data is absent, not zero.

### Output format

Arrays of five or more objects are returned in columnar form, `{"columns": [...], "rows": [[...]]}`, with the union of keys in first-seen order and missing values as `null` in rows; smaller arrays stay in object form. In object form, properties whose value is `null` or absent are dropped rather than returned as zero. Responses are capped at 24,000 characters after this compaction; over the cap the tools return `state: "response_too_large"` with the available `sections` (and `views` for FIT) and a `next` hint. Tool errors return `{"error": code, "hint": text}`, plus `parameter` (a catalog parameter name) for `invalid_parameter` and `missing_parameter`, or `allowed` (catalog parameter or dataset names) instead of echoing an unknown name.

## Privacy and validation gates

- Endpoints target only the fixed Garmin origin. No arbitrary URLs, no location search filters or raw payloads. Scoped requests discard raw route coordinates, account identifiers, notes and media before returning results. Sensitive wellness categories are available only to the authenticated user and only when requested. Your chat client may retain the data returned to it.
- Original activity ZIP/FIT has bounded input, one FIT file, and integrity checking. No raw file is returned or stored by the Worker. Very large activities may exceed limits or the chosen Cloudflare plan’s runtime limits; this was not benchmarked on all devices.
- To validate the replacement, set up a **separate private preview Worker** with its own tokens and optional OAuth KV. Run local tests with `npm ci && npm test && npm run test:oauth`. Validate live only against the owner's authorized data. Start with one pool swim, compare the distance and values against Garmin Connect, then verify availability and units on other documented endpoints. Keep secrets out of the repo, chat and logs.
- Do not interpret Training Readiness or Training Status as supported merely because a different Garmin integration or the official Connect app displays them. Unavailable data is not zero.

Sources: [Personal API Swagger](https://developer.garmin.com/gc-developer-program/personal/swagger-docs), [Garmin's Personal API client](https://github.com/garmin/connect-personal-api-python), [Garmin FIT activity decoder cookbook](https://developer.garmin.com/fit/articles/cookbook/decoding_activity_files.html).
