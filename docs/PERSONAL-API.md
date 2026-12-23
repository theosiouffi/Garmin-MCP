# Personal API prototype contract

This branch exposes four official Garmin Connect Personal API reads. An endpoint being documented does not guarantee that a field or record exists for every device or account.

## Tools and limits

| Tool | Dataset | Range and pagination |
| --- | --- | --- |
| `garmin_profile_settings` | `profile_settings` | No arguments |
| `garmin_activity_search` | `activity_search` | Optional official filters; `start` defaults to 0, `limit` to 20 and accepts 1–99; two supplied dates form an inclusive range of at most 28 days |
| `garmin_sleep_range` | `sleep_range` | Required `startDate` and `endDate`; 1–31 inclusive days |
| `garmin_hrv_range` | `hrv_range` | Required `fromDate` and `toDate`; 1–28 inclusive days |

The authoritative argument schemas are returned by `tools/list`. Unknown arguments are rejected before any Garmin request. Activity array filters are sent as repeated query parameters. Activity start and end dates may be supplied independently.

Example activity arguments:

```json
{
  "startDate": "2026-12-01",
  "endDate": "2026-12-06",
  "activityType": "running",
  "start": 0,
  "limit": 20
}
```

Example sleep arguments:

```json
{
  "startDate": "2026-12-01",
  "endDate": "2026-12-06"
}
```

Example HRV arguments:

```json
{
  "fromDate": "2026-12-01",
  "toDate": "2026-12-06"
}
```

## Projection and sensitivity

Every tool declares `projection: "full_garmin_json"`. This is a deliberate per-tool choice to preserve the complete Garmin JSON document instead of using the upstream global `privateField` and `safeString` filters.

Consequently, identifiers, profile names, activity titles, notes, media URLs, and location coordinates can be returned when present. These are sensitive data. Client permissions and retention settings must be reviewed before enabling the tools. No field is promised when Garmin does not return it.

The Worker accepts at most 2 MiB from Garmin and returns at most 60,000 characters in an MCP result. Larger results fail with `response_too_large`; the Worker does not truncate a document and label it complete.

## Missing data and errors

- An empty body, `null`, `[]`, or `{}` produces `state: "no_data"`.
- Zero, false, and empty strings inside a non-empty document are preserved.
- Invalid arguments fail before network access.
- Invalid MCP Bearer credentials receive HTTP 401 before any Garmin request.
- Garmin `401` invalidates the cached access token. The failed call is not retried automatically.
- Garmin `429` and `5xx` responses return sanitized `garmin_http_<status>` errors without automatic retries. Callers must apply backoff before trying again.
- Malformed JSON and an invalid activity-search envelope return `data_format`.
- Upstream redirects are not followed.

## Activity pagination

Activity search uses Garmin's `start` and `limit` parameters. The result includes:

```json
{
  "garminPage": {
    "start": 0,
    "limit": 20,
    "returned": 20,
    "mayHaveMore": true,
    "nextStart": 20
  }
}
```

`mayHaveMore` means the returned page reached the requested limit; it does not prove that another record exists. `nextStart` is null on a short page. Sleep and HRV use bounded date ranges rather than local array truncation.

## Token renewal

The token endpoint is internal and is not an MCP tool. The Worker reads the JWT `exp` claim, renews when less than one hour remains, and renews after key rotation or a Garmin `401`. Only the token, expiration, and a SHA-256 key fingerprint are held in the in-memory session; the raw Garmin key is not cached there.

Garmin access tokens last 24 hours or until key expiration, whichever comes first. Refresh tokens are unsupported. Replacing an expired or revoked Personal API key is a manual step; replacing a 24-hour access token is automatic.

## Validation gates

The automated suite uses synthetic data only. Before deployment or real use:

- validate all four responses against an authorized Garmin Connect account;
- confirm actual fields, range limits, and activity pagination;
- test Vibe Android and then macOS if available, recording the negotiated MCP version;
- verify per-tool permissions and invalid-Bearer rejection;
- measure Cloudflare Free CPU, memory, and subrequest consumption;
- keep real keys, tokens, and health payloads out of the repository, tests, prompts, and logs.

Sources: [Personal API Swagger](https://developer.garmin.com/gc-developer-program/personal/swagger-docs/), [Garmin Personal API FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/), and [Garmin's official Python client](https://github.com/garmin/connect-personal-api-python).
