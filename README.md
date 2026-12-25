# Garmin Connect MCP 0.5.0

![License: MIT](https://img.shields.io/badge/License-MIT-1473B9?style=for-the-badge)
![MCP: Server](https://img.shields.io/badge/MCP-Server-7157D9?style=for-the-badge)
![Garmin Connect: Read only](https://img.shields.io/badge/Garmin%20Connect-Read%20only-007CC3?style=for-the-badge)
![Cloudflare: Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge)
![Deployment: Self hosted](https://img.shields.io/badge/Deployment-Self%20hosted-2D9B57?style=for-the-badge)
![GitHub stars](https://img.shields.io/github/stars/VladTepes84/Garmin-MCP?style=for-the-badge)

Read your Garmin Connect data from an AI chat that supports remote MCP. Bring your own account, your own credentials and your own Worker. No dashboard, no always-on computer. The default setup needs no database; optional OAuth uses Workers KV only for login state.

**Example:** “Read yesterday’s sleep and HRV and summarize my recent swims. Say which metrics are missing.”

![Architecture: AI client to private Worker to Garmin Connect](docs/architecture.svg)

[Server setup](#1-deploy-your-server-to-cloudflare-workers) · [ChatGPT setup](docs/OAUTH.md) · [Example chats](#example-chats) · [Security](SECURITY.md)

## 1. Deploy your server to Cloudflare Workers

**You need:** a Garmin Connect account with Personal API access, a Cloudflare account, and Node.js 22+ on your Mac or Windows PC for the one-time setup. After deployment, the server runs on Cloudflare. You can close the terminal and turn off the setup computer. Open ChatGPT in a supported browser to use the connected plugin; your Garmin device syncs to Garmin Connect as usual. There is no shared Garmin server. The project can run within [Workers Free quotas](https://developers.cloudflare.com/workers/platform/pricing/); Garmin access and the AI client have their own eligibility and terms.

### Download and open the project

On GitHub, choose **Code → Download ZIP**, then extract it. Open a shell in the **extracted folder that contains `package.json` and `wrangler.toml`**. If you already have Git, you can clone the repository instead. You do not need Git if you use the ZIP.

**macOS:** Open Terminal, type `cd ` (with a trailing space), drag the extracted folder onto Terminal, then press Enter. Run:

```sh
node --version
npm ci
```

**Windows:** Open the extracted folder in File Explorer, type `powershell` in the address bar and press Enter. Run:

```powershell
node --version
npm.cmd ci
```

Use [Node.js](https://nodejs.org/en/download) 22 or newer. If `node` is not recognized or is older than 22, install/update Node.js, then reopen your shell. In PowerShell, using `npm.cmd` and `npx.cmd` selects the Windows command wrappers; you don't need to change your execution policy.

### Deploy to Cloudflare

Open `wrangler.toml` in a text editor. Change only `name` to an unused Worker name in your account, for example `garmin-mcp-my-setup`. Save the file.

**macOS Terminal**

```sh
npx wrangler@4.170.0 login
npx wrangler@4.170.0 deploy
```

**Windows PowerShell**

```powershell
npx.cmd wrangler@4.170.0 login
npx.cmd wrangler@4.170.0 deploy
```

Approve Cloudflare's login prompt in your browser. Wrangler prints a URL such as `https://your-worker.your-subdomain.workers.dev`. Save it and append `/mcp` to get your MCP URL. Use that URL, not a localhost URL or the Cloudflare dashboard address.

### Add two secrets

1. Read the [Garmin Personal API instructions](https://developer.garmin.com/gc-developer-program/personal/personal-api/) and create a key in [Garmin Connect](https://connect.garmin.com/app/settings/personalApiToken).
2. Generate a separate MCP token: use your password manager, or run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` in a private terminal. Use a fresh value, not your Garmin key.
3. In **Cloudflare → Workers & Pages → your Worker → Settings → Variables and Secrets**, add the entries below as **Secret** values and save/deploy the change. See [Cloudflare's secret setup](https://developers.cloudflare.com/workers/configuration/secrets/) if the dashboard labels differ.

| Secret name | Value |
| --- | --- |
| `GARMIN_API_KEY` | The key you created in Garmin Connect. Only the Worker needs it. |
| `MCP_ACCESS_TOKEN` | The separate random token you generated. Bearer clients use this value. |

Store the values privately. Do not put them in `wrangler.toml`, GitHub, screenshots, command arguments, or chat messages. The server denies anonymous MCP requests.

## 2. Connect an AI client

- **ChatGPT:** follow the [step-by-step OAuth setup](docs/OAUTH.md). Your ChatGPT account or workspace must be allowed to create custom MCP plugins.
- **Claude Code, Gemini CLI, Codex or another Streamable HTTP client:** follow the [client setup guide](docs/CLIENTS.md) and use your MCP URL and separate bearer token. Client support varies.

## 3. Verify that it works

**Optional terminal check (macOS/Linux only):** run `npm run smoke -- https://your-worker.your-subdomain.workers.dev/mcp` with your own URL. The first check should report that anonymous access was denied. Enter the **MCP access token** at the hidden prompt to verify that all eight tools are discoverable; this does not read health data. The terminal checker uses Bash. On Windows, skip it and do the chat check below; Bash or WSL is not required for setup or use. Opening the endpoint in a browser is not a connection test.

Then open a fresh chat with the connected plugin and ask: **“@Garmin, list the available datasets, then read my sleep for [a date you know is synced].”** The catalog check should list 28 documented reads. A successful sleep lookup verifies the separate connection to Garmin. Missing values can be normal; do not treat them as zero.

Optional source tests use synthetic data and work with Node.js on either platform: `npm test` and `npm run test:oauth` on macOS, or `npm.cmd test` and `npm.cmd run test:oauth` in Windows PowerShell.

CI runs these tests on Node.js 22 and 24, audits dependencies, and dry-runs both Wrangler configurations. Pushes to `main` require approval in the `production` GitHub environment before the Bearer Worker is deployed and smoke-tested; see [CI/CD setup](docs/CICD.md).

## What it can read

| Tool | Returns |
| --- | --- |
| `garmin_recovery` | Nightly HRV, weekly average and personal baseline fields; sleep duration, score and stages; resting heart rate. Each field is returned only if Garmin supplies it. |
| `garmin_activities` | Up to 20 recent activities in the requested date range. Returned fields can include duration, distance, speed or pace, elevation, heart rate, power, swim metrics and aerobic/anaerobic Training Effect when recorded. |
| `garmin_capabilities` | Catalog of all 28 documented read-only Personal API endpoints. Without arguments it returns a compact index (dataset, max range, required parameters); pass `dataset` for one endpoint's full parameter list. |
| `garmin_personal_data` | One selected dataset at a time: activities, sleep, HRV, heart rate, Body Battery, stress, VO₂max, SpO₂, nutrition, hydration, weight and more. Required parameters are listed in the tool description. Date and paging limits vary. FIT downloads (`activity_original`) return one of 12 views: `summary`, `sessions`, `laps`, `lengths`, `records`, `events`, `sets`, `devices`, `zones`, `activity`, `strengthExercises`, `swim`. |
| `garmin_swim_details` | Pool lengths, active pace, recorded rests and timer events in separate views. |
| `garmin_trends` | Long-range trends computed by this server, not Garmin scores: recovery buckets (resting HR, HRV, sleep, stress, Body Battery and more) over up to 366 days, daily training load with 7- and 28-day rolling means, and top-5 whole-activity bests. |
| `garmin_day` | One date: a recovery snapshot (sleep, HRV, resting HR, stress, Body Battery, steps, intensity minutes), or intraday heart rate / Body Battery averaged into 5-, 15- or 60-minute buckets. |
| `garmin_activity_analysis` | One activity by its Garmin ID: summary metrics, Garmin's per-split-type summaries, or analysis of the original FIT file (per-km/mile splits, HR zone time, best efforts, HR drift; per-set strength data) for files up to 40 KB. No GPS. |

The two original tools still cover **1–28 days** per call, with at most **20 activities** through `garmin_activities`. Use `garmin_personal_data` with `activity_search` to page through larger results. See [the full API catalog and swim examples](docs/PERSONAL-API.md).

No GPS coordinates, direct profile identifiers, activity titles, notes, health-data database or training-plan writes. The FIT reader extracts recorded swim lengths and session, lap, record, event and strength data where present. Recorded idle intervals are shown separately; missing pauses are not inferred. It does not expose raw FIT files. Matching proprietary readiness scores are not implemented. Missing data can reflect Garmin coverage or an API error; it is not zero. Not a medical assessment.

## Example chats

Recreated English ChatGPT conversations in light mode, using **synthetic data**. They show how ChatGPT can present Garmin MCP results. None of the images is a capture of a live account. See [verified compatibility](#verified-compatibility) for live testing details.

| Morning recovery | Seven-day HRV trend |
| --- | --- |
| [![Example ChatGPT recovery report with sleep stages and overnight HRV](docs/screenshots/recovery.svg)](docs/screenshots/recovery.svg) | [![Example ChatGPT chart of seven nights of HRV](docs/screenshots/hrv.svg)](docs/screenshots/hrv.svg) |

| Recent workouts | Pool swim: active pace versus rests |
| --- | --- |
| [![Example ChatGPT table of Garmin workouts](docs/screenshots/activities.svg)](docs/screenshots/activities.svg) | [![Example ChatGPT swim report with individual lengths and separate rests](docs/screenshots/pool.svg)](docs/screenshots/pool.svg) |

### Remote connection

[![Example ChatGPT check of a remote Cloudflare Worker and a Garmin dataset](docs/screenshots/cloud.svg)](docs/screenshots/cloud.svg)

## Verified compatibility

- **ChatGPT:** a reference deployment was verified in ChatGPT with live Garmin data; discovery listed 28 endpoints. The FIT parser was also tested with a real pool activity. Not every endpoint has been verified with live records. The public OAuth integration tests use synthetic data. Availability depends on your ChatGPT account.
- **Other MCP clients:** the default endpoint supports Streamable HTTP and Bearer authentication. The [client guide](docs/CLIENTS.md) explains how to try it; Claude and Gemini are not certified end to end.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The client lists no tools | Confirm the HTTPS endpoint ends in `/mcp`, your client supports Streamable HTTP, and authentication has completed. |
| HTTP 401 | For Bearer mode, check the separate MCP token. For OAuth mode, disconnect and reconnect if the session has expired. |
| Tools are listed but data is missing | Check the Garmin key, select a known date with synced data and try a single source. Some metrics depend on device and activity type. |
| Fewer than expected activities | Use a smaller date window. Use the paginated activity search for longer histories. |

The AI client receives the metrics you request. Review its privacy and data retention settings; the server does not retain health records. This project provides data, not a medical assessment or training prescription.

## Status and scope

Unofficial personal-use integration. Not affiliated with Garmin or any AI provider. The MIT license covers this code, not Garmin APIs, Garmin data, or trademarks. Read [SECURITY.md](SECURITY.md) before deploying or choosing a client.
