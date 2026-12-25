# CI/CD

## Pipeline

- Pull requests and pushes to non-`main` branches run the CI workflow. A push to `main` runs the same reusable workflow before deployment, without a duplicate CI run.
- Tests run on Node.js 22 and 24: clean lockfile install, all core tests, and the OAuth integration test.
- Static checks parse every JavaScript module and fail on high or critical npm dependency vulnerabilities.
- Wrangler 4.170.0 dry-runs both the Bearer and example OAuth configurations. These checks bundle the Workers but do not deploy them or require Cloudflare credentials.
- After CI succeeds on `main`, the `production` GitHub environment can require manual approval. The deployment job then deploys the Bearer Worker from `wrangler.toml` and runs the smoke test.
- The production smoke test verifies anonymous access returns 401 and authenticated discovery returns exactly the eight read-only tools. It does not query Garmin or read health data.

## One-time GitHub setup

1. In **Settings → Environments**, create an environment named exactly `production`.
2. Under **Deployment protection rules**, enable **Required reviewers** and add the maintainer who should approve releases. Restrict deployment branches to `main`. Without required reviewers, a `main` push deploys automatically after CI.
3. Add these **environment secrets**:

   | Name | Value |
   | --- | --- |
   | `CLOUDFLARE_API_TOKEN` | A least-privilege Cloudflare API token with **Account → Workers Scripts → Edit** access for the Worker’s account. |
   | `MCP_ACCESS_TOKEN` | The existing Bearer token configured on the Worker. This is not the Garmin API key. |

4. Add these **environment variables**:

   | Name | Value |
   | --- | --- |
   | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID that owns the Worker. |
   | `WORKER_URL` | The full production MCP URL, such as `https://your-worker.your-subdomain.workers.dev/mcp`. |

5. Ensure `wrangler.toml` has the production Worker’s `name`. Configure `GARMIN_API_KEY` and `MCP_ACCESS_TOKEN` directly in Cloudflare before the first automated deployment; GitHub Actions does not upload either Worker secret. Do not add the Garmin key to GitHub.
6. In **Settings → Branches**, protect `main`: require a pull request, require the CI checks reported on the pull request (`test (Node 22)`, `test (Node 24)`, `static`, and `wrangler`), and block force pushes and deletions. The environment’s required-reviewer rule is separate from branch protection and is what gates production release.

## Releases and rollback

Merge a reviewed pull request to `main`, wait for CI, then approve the `production` deployment in GitHub Actions. Deployments are serialized so two releases cannot update the Worker concurrently.

If deployment or its smoke test fails, the workflow fails and the release must be investigated before another approval. There is no automatic rollback; redeploy a previous known-good commit with Wrangler if necessary.

This workflow deploys only the Bearer configuration. OAuth deployments remain manual as described in [OAuth setup](OAUTH.md), while CI continues to bundle-check the example OAuth configuration.
