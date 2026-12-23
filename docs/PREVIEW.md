# Private preview runbook

Use this guide for a separated, single-user preview of the four-tool prototype. **Private means unadvertised and protected by mandatory Bearer authentication; a `workers.dev` hostname is still publicly reachable and is not a private network.**

The preview must use a dedicated Worker, a dedicated Garmin Personal API key where practical, and a newly generated MCP token. Do not reuse production credentials. You execute the deployment and secret commands yourself; do not paste secret values or raw health responses into chat, GitHub, tests, or evidence notes.

## 1. Establish the verification baseline

No GitHub Actions run is assumed. An empty Actions list is **not** a passing check. Record CI as `not run`, `unavailable`, or `passed` only when you have direct evidence.

Run the manual gate locally:

```sh
npm ci --ignore-scripts
npm test
npm run test:oauth
npx --yes wrangler@4.170.0 deploy --dry-run --outdir .wrangler/preview-dry-run
```

Expected result: 21 source tests, one OAuth test, and a successful dry-run build. The dry-run does not deploy anything. Before production, either enable and pass the repository's Test workflow or preserve equivalent manual evidence and obtain explicit acceptance of that substitution.

## 2. Create a dedicated preview configuration

From the repository root:

```sh
cp wrangler.preview.example.toml wrangler.preview.toml
```

Edit `wrangler.preview.toml` and replace `garmin-connect-mcp-preview-change-me` with an unused Worker name in your Cloudflare account. The local file is ignored by Git. Do not put account IDs, keys, tokens, or health data in it.

Deploy the initial version yourself:

```sh
npx --yes wrangler@4.170.0 deploy --config wrangler.preview.toml
```

Until secrets are configured, the Worker is not usable. Continue only if the deployment output matches the preview Worker you intended to create.

## 3. Set secrets yourself

Generate a fresh MCP token with your password manager. Use a dedicated Garmin Personal API key for the preview where practical. Run these commands locally and enter each value only at Wrangler's hidden prompt:

```sh
npx --yes wrangler@4.170.0 secret put MCP_ACCESS_TOKEN --config wrangler.preview.toml
npx --yes wrangler@4.170.0 secret put GARMIN_API_KEY --config wrangler.preview.toml
```

Never put either value in a command argument, environment file committed to Git, screenshot, or conversation. The Garmin key stays in Cloudflare Secrets; the Worker uses it to obtain short-lived access tokens automatically.

## 4. Run the connection smoke check

Use the preview URL ending exactly in `/mcp`:

```sh
npm run smoke -- <preview-mcp-url>
```

In an interactive terminal, enter the **MCP token**, not the Garmin key, at the hidden prompt. Expected results:

- anonymous access returns HTTP 401;
- authenticated discovery succeeds;
- exactly `garmin_profile_settings`, `garmin_activity_search`, `garmin_sleep_range`, and `garmin_hrv_range` are listed;
- no health data is queried by the smoke script.

If discovery lists a generic dataset selector, FIT, swim, recovery, or legacy activity tools, stop and disable the preview.

## 5. Validate Vibe on Android first

Configure Vibe with the preview `/mcp` URL and the MCP Bearer token. Record only sanitized results:

1. Record the MCP protocol version actually negotiated.
2. Confirm exactly four tools are visible.
3. Grant and revoke each tool permission separately.
4. Confirm an invalid MCP token is rejected.
5. Call `garmin_profile_settings` and compare non-sensitive settings with Garmin Connect.
6. Call `garmin_activity_search` with `limit: 1` for a known activity, then with the default limit of 20 to assess response size.
7. Call `garmin_sleep_range` and `garmin_hrv_range` for one known synced date.
8. Compare availability and values with Garmin Connect without pasting raw health data into chat or GitHub.
9. Record any missing fields, `no_data`, zero values, `response_too_large`, pagination anomalies, or permission failures.

Do not disable authentication or broaden origins to make the client work. If Vibe requires an Origin allowlist entry, add only the documented trusted origin and retest.

## 6. Measure Cloudflare consumption

Using normal single-user calls only, record the preview's CPU time, memory, subrequests, and error rate from Cloudflare. Include the default 20-activity request because full JSON can be substantially larger than the former filtered projection.

Do not run a load test. Confirm the results against your selected Cloudflare plan and record any `response_too_large`, timeout, CPU, memory, or subrequest failure. No quota result is inferred from the local dry-run.

## 7. Repeat on Vibe macOS

If Vibe macOS supports the connector, repeat tool discovery, permission checks, the negotiated-version check, and one known-date read. Record `not available` rather than `passed` when the client or feature is unavailable.

## 8. Exercise rotation and cleanup

For a dedicated preview key only:

1. Create a replacement Garmin key and update `GARMIN_API_KEY` through Wrangler's hidden prompt.
2. Make a new read and confirm that the Worker obtains a usable token without manual token editing.
3. Revoke the old Garmin key only after the replacement works.
4. Rotate the MCP token and confirm that the old client credential fails.
5. When finished, disable or delete the preview Worker, revoke its Garmin key and MCP token, and delete the ignored local `wrangler.preview.toml` if it is no longer needed.

Do not perform destructive rotation on a primary or production key as part of this preview.

## Evidence template

Copy this table into your private notes. Use `passed`, `failed`, `not run`, or `not available`; do not attach raw responses, tokens, keys, or screenshots containing personal data.

| Check | Status | Sanitized evidence or issue |
| --- | --- | --- |
| Local source and OAuth tests | not run | |
| Wrangler dry-run | not run | |
| GitHub Actions or accepted manual substitute | not run | |
| Anonymous and invalid Bearer rejection | not run | |
| Exactly four tools discovered | not run | |
| Vibe Android version and permissions | not run | |
| Profile settings comparison | not run | |
| Activity fields and pagination | not run | |
| Sleep and HRV known-date comparisons | not run | |
| Range and `no_data` behavior | not run | |
| Cloudflare CPU, memory, and subrequests | not run | |
| Vibe macOS version and permissions | not run | |
| Key/token rotation and rollback | not run | |

## Stop conditions

Disable the preview and rotate exposed credentials if you observe an authentication bypass, unexpected tool, unexpected data exposure, secrets in logs, or evidence that the Worker is shared. Pause validation for repeated `response_too_large`, timeout, quota, permission, or protocol-negotiation failures until the cause is understood.

Production requires every applicable gate above to pass, all identified issues to be resolved or explicitly accepted, and a separate explicit production-deployment approval.
