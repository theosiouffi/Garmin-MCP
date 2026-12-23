# Garmin Connect MCP 0.4.0

![License: MIT](https://img.shields.io/badge/License-MIT-1473B9?style=for-the-badge)
![MCP: Server](https://img.shields.io/badge/MCP-Server-7157D9?style=for-the-badge)
![Garmin Connect: Read only](https://img.shields.io/badge/Garmin%20Connect-Read%20only-007CC3?style=for-the-badge)
![Cloudflare: Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge)

A single-user, read-only MCP prototype for the official Garmin Connect Personal API. It is designed for a private Cloudflare Worker and Bearer clients such as Vibe. The default setup has no health-data database; optional OAuth uses Workers KV only for authorization state.

## Prototype scope

`tools/list` exposes exactly four static tools:

| Tool | Official Garmin route | Input |
| --- | --- | --- |
| `garmin_profile_settings` | `GET /userprofile-service/userprofile/settings` | None |
| `garmin_activity_search` | `GET /activitylist-service/activities/search/activities` | Official search filters; `start` and `limit` paginate results |
| `garmin_sleep_range` | `GET /sleep-service/sleep/dailySleepSummariesByDate` | Required `startDate` and `endDate`, 1–31 inclusive days |
| `garmin_hrv_range` | `GET /hrv-service/hrv/daily/{fromDate}/{toDate}` | Required `fromDate` and `toDate`, 1–28 inclusive days |

Activity search defaults to `start=0` and `limit=20`; `limit` accepts 1–99. Its optional start and end dates can be used independently. When both are supplied, the inclusive range is limited to 28 days. See [the API contract](docs/PERSONAL-API.md) for response and pagination behavior.

Not exposed in this prototype:

- the generic `garmin_personal_data` selector or `garmin_capabilities`;
- the old recovery, activity, and swim tools;
- FIT download or parsing;
- writes, workouts, training plans, derived scores, trends, or aggregates;
- nutrition, women's health, and the other catalog datasets.

Additional upstream catalog entries and the FIT parser remain in the fork for traceability. Only the four catalog entries above are used, and `worker.mjs` registers no route to the FIT parser.

## Data projection and privacy

Each tool has an explicit `full_garmin_json` projection. Within the response bounds below, it preserves the complete JSON supplied by Garmin rather than applying the upstream global redaction filter. This can include account or activity identifiers, display names, activity titles, notes, media URLs, and GPS coordinates when Garmin returns them.

Only request these tools when that exposure is intended. Review Vibe or another client's retention and model-training settings: **no storage in the Worker does not mean no retention by the client**. The Worker does not log health payloads or add a health database.

Responses are bounded to 2 MiB upstream and 60,000 characters in the MCP result. An oversized result returns `response_too_large`; no truncated document is presented as complete.

## Garmin credential lifecycle

Garmin access tokens are valid for 24 hours or until the Personal API key expires, whichever occurs first. Garmin does not provide refresh tokens.

The Worker automatically exchanges the Personal API key for a new access token when the cached JWT has less than one hour remaining. It also renews after a Garmin `401` or a key rotation. The in-memory session contains the token, its JWT expiration, and a SHA-256 fingerprint used to detect key rotation; it does not contain the raw Garmin key. There is no automatic retry of a failed data call.

Manual work is therefore not needed every 24 hours. It is needed when the Personal API key itself expires, is revoked, or is lost. Garmin keys can be created with a 30-day, 90-day, 180-day, or one-year expiration. Replace the Worker secret when renewing the key. See [Garmin's FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/).

## Deploy it yourself

No deployment is performed by this branch's automated tests. To try the prototype, you need a Garmin Personal API key, a Cloudflare account, and Node.js 22 or newer.

1. Install with `npm ci`.
2. Change `name` in `wrangler.toml` to an unused Worker name in your Cloudflare account.
3. Deploy with `npx wrangler@4.170.0 deploy`.
4. Add two Cloudflare secrets:

| Secret | Value |
| --- | --- |
| `GARMIN_API_KEY` | Your Garmin Personal API key |
| `MCP_ACCESS_TOKEN` | A separate random Bearer token for MCP clients |

Keep both values out of Git, prompts, command arguments, screenshots, and logs. The endpoint is `<worker-origin>/mcp`. Anonymous requests are denied. Browser origins are rejected unless explicitly listed in `MCP_ALLOWED_ORIGINS`; clients that send no `Origin` header can use Bearer authentication directly.

Optional ChatGPT OAuth instructions remain in [docs/OAUTH.md](docs/OAUTH.md). OAuth does not add any tools beyond the four listed above.

For a separated preview with user-managed secrets, device validation, evidence templates, and cleanup steps, follow [the private preview runbook](docs/PREVIEW.md). Its `workers.dev` hostname is publicly reachable but requires Bearer authentication; it is not a private network.

## Connect and validate Vibe

Follow [the client guide](docs/CLIENTS.md). Use the MCP access token, never the Garmin key, as the Bearer credential.

Live Vibe compatibility has **not** been established by this branch. Before real use:

1. Test Vibe on Android first, then macOS if available.
2. Record the MCP protocol version actually negotiated.
3. Verify that exactly four tools are visible and that permissions can be granted or revoked separately.
4. Compare profile, activity, sleep, and HRV results with your authorized Garmin Connect account.
5. Confirm field coverage, date limits, pagination, and Cloudflare Free CPU, memory, and subrequest usage.

## Errors and missing data

- Empty bodies, `null`, empty arrays, and empty objects return `state: "no_data"`.
- A real zero remains numeric `0` and is not converted to `no_data`.
- Invalid MCP Bearer credentials receive HTTP 401 before any Garmin call.
- Garmin `401`, `429`, and `5xx` responses are sanitized and are not retried silently.
- Malformed upstream JSON returns `data_format`.
- Activity pagination returns `garminPage.mayHaveMore` and a possible `nextStart`; a full page does not prove that another record exists.

## Tests and current validation status

```sh
npm ci --ignore-scripts
npm test
npm run test:oauth
```

The tests use synthetic JWTs, Garmin responses, and credentials. They cover the four routes, complete-field preservation, schemas, `no_data` versus zero, pagination, token renewal and rotation, Bearer rejection, origin checks, and sanitized non-retried upstream errors.

`npm run smoke -- <worker-mcp-url>` checks anonymous rejection and, in an interactive terminal, authenticated discovery of the four tools without reading health data.

These checks are not live Garmin, Vibe Android, Vibe macOS, or Cloudflare quota certification. Upstream compatibility claims for the former five-tool interface do not apply to this prototype.

## Status and license

Unofficial personal-use integration. Not affiliated with Garmin or any AI provider. Garmin Personal API use is personal and non-commercial. The MIT license covers this code, not Garmin APIs, data, or trademarks. Read [SECURITY.md](SECURITY.md) before deploying.
