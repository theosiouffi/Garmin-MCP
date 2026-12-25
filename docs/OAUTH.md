# Connect the Cloudflare server to ChatGPT

This guide adds OAuth to the same Worker you deployed in the [server setup](../README.md#1-deploy-your-server-to-cloudflare-workers). ChatGPT's custom MCP feature depends on your plan and permissions; check the [official ChatGPT guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) if the option isn't available. Bearer clients do not need this step.

## 1. Turn on OAuth in your Worker

From the extracted repository folder, where you already installed the dependencies and logged in to Wrangler, use your shell:

**macOS Terminal**

```sh
npx wrangler@4.170.0 kv namespace create OAUTH_KV
cp wrangler.oauth.example.toml wrangler.oauth.toml
```

**Windows PowerShell**

```powershell
npx.cmd wrangler@4.170.0 kv namespace create OAUTH_KV
Copy-Item wrangler.oauth.example.toml wrangler.oauth.toml
```

Copy the namespace ID printed by Wrangler. In your new `wrangler.oauth.toml`:

| Field | What to set |
| --- | --- |
| `name` | Exactly the same Worker name you used in `wrangler.toml`. |
| `MCP_PUBLIC_ORIGIN` | Your Worker origin, e.g. `https://your-worker.your-subdomain.workers.dev`. **No `/mcp` and no trailing slash here.** |
| `id` under `[[kv_namespaces]]` | The namespace ID you just created. Keep the binding name `OAUTH_KV`. |

Leave the entry point and the public-fetch flag in the example unchanged. The local configuration file is ignored by Git. Deploy to the same Worker so the two existing secrets stay in place:

**macOS Terminal**

```sh
npx wrangler@4.170.0 deploy --config wrangler.oauth.toml
```

**Windows PowerShell**

```powershell
npx.cmd wrangler@4.170.0 deploy --config wrangler.oauth.toml
```

In the Cloudflare dashboard, add a third **Secret** named `OAUTH_PAIRING_CODE`. Generate a fresh random value the same way you generated the MCP token; both must be different, and neither is your Garmin key. For future deployments that should preserve OAuth, use the same `--config wrangler.oauth.toml` command.

## 2. Add the custom plugin in ChatGPT

1. In ChatGPT on the web, open **Plugins → + → Add custom MCP server**. If your workspace shows the legacy interface, see the official guide above.
2. Name it **Garmin**. Under **Connection**, enter your endpoint URL **with `/mcp`**, such as `https://your-worker.your-subdomain.workers.dev/mcp`. Select **OAuth**.
3. Review the warning and create the plugin. When ChatGPT opens the authorization page, check the domain matches your own Worker. Enter only the **OAuth pairing code** there and allow `garmin:read`. Do not enter your Garmin key or MCP bearer token into this form.
4. Start a **new chat**, type `@Garmin` and select the plugin. Ask it to list the Garmin datasets (eight tools, 28 documented reads), then to read sleep for a date where Garmin Connect shows a synced record. Tool discovery tests the MCP connection; the sleep request tests the Garmin connection.

The access token expires after one hour and ChatGPT can refresh it automatically. Refresh grants expire only after 180 days without a successful refresh; each refresh restarts that inactivity window. Dynamic registrations are valid for 365 days and renew with continued token exchanges. A revoked or already expired connection may require one new authorization. The Worker does not bypass the initial consent or ChatGPT's own session policies.

Workers KV stores authorization state, not Garmin metrics. Bearer access remains available. To revoke OAuth access, disconnect the plugin and invalidate the grant and associated tokens, or replace its KV namespace with a new empty one and redeploy. Changing only the pairing code does not invalidate existing grants. See the [security notes](../SECURITY.md) for what to rotate if a secret was exposed.
