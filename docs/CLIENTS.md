# Connect your AI client

**Transport:** MCP Streamable HTTP. **URL:** `<worker-origin>/mcp`. **Authentication:** HTTPS with `Authorization: Bearer <your-mcp-token>` or optional OAuth for ChatGPT.

| Client | Setup and verification |
| --- | --- |
| Vibe Android | Add a remote MCP connector using the Worker `/mcp` URL and the separate MCP Bearer token. Verify exactly four tools, per-tool permissions, and one known sleep or HRV date. Live compatibility is not yet certified by this branch. |
| Vibe macOS | Repeat the Android checks if the connector is available. Record the MCP protocol version negotiated in each client. |
| ChatGPT | Follow the [OAuth setup](OAUTH.md). Upstream's former five-tool compatibility claim does not apply to this four-tool branch. |
| Claude custom connectors | Use the remote URL and set the Bearer header if your connector supports custom request headers. Configuration recipe, not an end-to-end certification. |
| Claude Code | Configure a remote HTTP MCP server with a Bearer header. Keep the token in a secret environment variable or untracked user-level settings. |
| Gemini CLI | Set the MCP server's `httpUrl` and its `Authorization` header. CLI support does not imply support in the Gemini web or mobile app. |
| OpenAI Codex | Set `url` and `bearer_token_env_var = "MCP_ACCESS_TOKEN"` in user-level MCP settings. |
| Other MCP clients | Confirm remote Streamable HTTP and supported authentication before configuring. |

Use the **MCP token**, never the Garmin key, in client configuration. Keep secrets out of prompts and source control. If a browser-based client sends an Origin header that is rejected, do not disable authentication; add only a specific trusted origin to `MCP_ALLOWED_ORIGINS` or use a client that calls from a back end. Clients without an `Origin` header are supported for Bearer access.

The four tools intentionally preserve complete Garmin JSON, including sensitive fields when supplied. Review the client's privacy, retention, and model-training settings before requesting data. Start with one known date. Missing metrics are not zeros.

For Vibe validation, record the negotiated MCP version and test Android before macOS. Tool discovery checks only the MCP connection; a successful dataset call separately checks Garmin authentication and field coverage.
