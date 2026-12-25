# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A single-user, read-only MCP server for Garmin Connect (Personal API), deployed as a Cloudflare Worker. Plain ES modules (`.mjs`), no build step, no TypeScript, no linter. Node 22+. Docs and code comments are English-only.

## Commands

```sh
npm ci                      # CI uses: npm ci --ignore-scripts
npm test                    # node --test worker.test.mjs personal.test.mjs derived.test.mjs fit-analysis.test.mjs
npm run test:oauth          # oauth.test.mjs; needs the cloudflare:workers shim loaded via --import
node --test --test-name-pattern="<name>" worker.test.mjs   # single test
npm run smoke -- https://<worker>/mcp                      # live check against a deployment (Bash, prompts for token)
npx wrangler@4.170.0 deploy                                # Bearer-only deploy (wrangler.toml)
npx wrangler@4.170.0 deploy --config wrangler.oauth.toml   # OAuth deploy
```

Wrangler is pinned to 4.170.0 in the docs; keep that consistent if you touch them. `oauth.test.mjs` must run through `npm run test:oauth`, because `scripts/test-workers-shim.mjs` stubs `cloudflare:workers` and plain `node --test` fails on the import.

## Architecture

Two entrypoints share one core:

- **`worker.mjs`** is the Bearer-mode Worker (`wrangler.toml`). `createWorker(upstream)` returns `{fetch}`, a hand-rolled JSON-RPC MCP handler. It does not use an MCP SDK. It serves only `POST /mcp` over plain JSON (no SSE). It handles `initialize`, `server/discover`, `ping`, `tools/list` and `tools/call`. `upstream` is injectable, and the tests use it to mock Garmin. The module-level `session` caches the Garmin access token for 1 hour in memory.
- **`oauth.mjs`** is the OAuth-mode Worker (`wrangler.oauth.example.toml`, copied locally to the gitignored `wrangler.oauth.toml`). It wraps `@cloudflare/workers-oauth-provider` for ChatGPT, with consent restricted to ChatGPT callback URLs and a pairing-code form. `/mcp` requests carrying the static `MCP_ACCESS_TOKEN` bypass OAuth and go straight to `worker.mjs`, so Bearer clients keep working. KV (`OAUTH_KV`) holds only auth state.

Tools are split across two layers:

- The catalog tools share one request and privacy path. `personal-catalog.mjs` is the catalog of the 28 Personal API endpoints (path, params, `limitDays`, response schema), checked against Garmin's public Swagger. Don't edit it by hand. `buildRequest` validates arguments against it. `project()` in `personal.mjs` is **the only privacy filter for Garmin documents**: it keeps only schema-declared fields that pass the `privateField` blocklist, and `additionalProperties` maps with identifier-shaped keys (at most 200 entries).
- The derived tools (`garmin_trends`, `garmin_day`, `garmin_activity_analysis`) live in `derived.mjs` and never pass Garmin documents through: `pickNumbers` is **the only path for derived numbers** (finite numbers, strict ISO dates, fixed enums or slugs from constant paths). A call-budget runner caps every call at 15 upstream GETs, 4 in flight. The `fit` and `strength` views load `fit.mjs` (`fitMessages`, capped at `FIT_FREE_LIMIT` from `personal.mjs`) and `fit-analysis.mjs` (`needsZoneFloors`, `zoneFloorsFor`, `analyzeRun`, `strengthSets`) lazily via `await import`; `worker.mjs` passes `readBinary` as `derivedRead`'s sixth argument.
- `garmin_recovery` and `garmin_activities` (in `worker.mjs`) map to the `sleep_range`, `hrv_range`, `daily_summaries`/`heart_rate` and `activity_search` datasets. After `project()`, they apply `trim()` (the `fields`, `containers` and `enumValues` sets) to keep the output compact. `trim()` exists for size, not privacy. A non-empty Garmin body that projects to nothing is reported as `unavailable[kind] = "unrecognized_response"`. Recovery sources run in parallel, and `access()` shares one in-flight token exchange between them.
- `garmin_capabilities`, `garmin_personal_data` and `garmin_swim_details` are dispatched through `extendedRead` in `personal.mjs`, which returns `{body, meta}`. `fit.mjs` is loaded lazily (`await import`) and decodes `activity_original` into **one** view per call (`fitViews`). The first `section` segment picks the view. `FIT_LIMIT` lives in `personal.mjs`.
- Every tool result goes through `output()` in `worker.mjs`. It converts arrays of 5 or more objects into `{columns, rows}`, drops null properties, serialises once, and caps the result at 24,000 characters, returning `response_too_large` with sections and a hint when over. Errors go through `toolError()`, which returns `{error, hint, parameter?, allowed?}` from the fixed `HINTS` table.

Garmin auth is a two-step flow in `access()`. The `GARMIN_API_KEY` is exchanged (POST, `ApiKey` scheme) for a short-lived token, which is then sent as `Bearer` on GETs. A 401 clears the cached session.

## Constraints to preserve

- **Read-only and privacy-filtered.** The only non-GET upstream call is the token exchange. Requests go only to the fixed `personal.connectapi.garmin.com` host and catalog paths, with `redirect:"manual"`. Do not return GPS, profile identifiers, or activity titles or notes.
- **Bounded everything.** Request bodies are capped at 16 KB, upstream bodies at 2 MB, and upstream calls time out at 7 s (12 s for FIT). Use `boundedBody` and the existing limits rather than `res.text()`.
- **Constant-time secret comparison** (SHA-256 digest then XOR loop) for tokens. Reuse `authorized` or `sameSecret`.
- **Error codes are allowlisted** by regex (`ERROR_CODE` and the `unavailable` classifier in `worker.mjs`) before being returned to clients. Don't leak raw upstream error text. Add new codes to the regex and to `HINTS`.
- **Workers Free plan:** 10 ms CPU per request. Keep CPU-heavy work, especially FIT decoding, limited to what the call asked for.
- **Missing data is not zero.** Tools report absent fields as absent, and `unavailable` is a separate map in responses.
- Secrets (`GARMIN_API_KEY`, `MCP_ACCESS_TOKEN`, `OAUTH_PAIRING_CODE`) live only in Cloudflare Worker secrets. Never put them in `wrangler*.toml`. Only variable names go in `.env.example`.
- Tool counts and endpoint counts (8 tools, 28 reads) and the version `0.5.0` are repeated in the README, docs, `worker.mjs` (`serverInfo`) and `package.json`. Update them together.

## Vibe implements - you think

Delegate code, tests and docs to Mistral Vibe. You plan, answer its questions,
review and run tests. Make changes under 10 lines in one file yourself.
Start from a clean `git status`. Write each message to `.vibe-work/msg.md`.

1. ASK (Vibe cannot edit):
   `vibe --prompt-file .vibe-work/msg.md --trust --approval-policy ask --max-turns 60 --max-price 1 --time-limit 900 </dev/null`
   Send the goal, files, constraints and acceptance criteria. End with: "Do not
   edit. Reply with your plan, and numbered questions with your default answer."
2. Answer from the code and our conversation. Ask me about scope, product
   behaviour, dependencies, data or security.
3. WRITE (Vibe can edit, same session):
   `vibe --prompt-file .vibe-work/msg.md --continue --trust --approval-policy accept-edits --max-turns 60 --max-price 1 --time-limit 900 </dev/null`
   Send the answers. End with: "List deviations from the plan, anything you are
   unsure of, and open questions."
4. Review `git diff` and new files, and run the tests. Send specific failures
   back with step 3. Maximum 3 rounds, then report to me.

Run both in the background. Never use `--yolo`. Do not commit until I approve.

**Parallel by default.** When work splits into parts that touch different files,
run one Vibe per part, each in its own git worktree
(`git worktree add ../Garmin-MCP-<part> -b <branch>`), so every folder keeps its
own `--continue` session. Copy the needed `.vibe-work/` files there (it is
gitignored) and run `npm ci --ignore-scripts`. A Claude subagent may run a part's
whole loop (steps 1–4) in its worktree under these same rules. It reports to you,
and you review and merge. Parts that edit the same file stay in sequence.

## Docs

`README.md` covers deployment and the tool table. `docs/OAUTH.md` covers ChatGPT setup, `docs/CLIENTS.md` covers other MCP clients, `docs/PERSONAL-API.md` covers the endpoint catalog, and `SECURITY.md` covers the threat model. Setup instructions give both macOS (`npx`) and Windows (`npx.cmd`) variants, so keep both when editing them.
