# Security and privacy

Single-user only. Do not share a Worker, Garmin key, or MCP bearer token between users. The Worker forwards only to fixed Garmin destinations. Data calls are GET-only, except the internal request that exchanges the Garmin key for an access token.

The four tools use deliberate `full_garmin_json` projections. They can return identifiers, names, notes, media URLs, and GPS coordinates when Garmin supplies them. The upstream global redaction filter is not applied to these tools. Review client permissions, retention, and model-training settings before use.

Do not deploy with real credentials if Garmin's current terms or your privacy requirements disallow the chosen hosting or client. The default setup has no permanent health-data storage; optional OAuth stores authorization state in Workers KV but not Garmin metrics. The client may retain returned metrics under its own settings.

The Worker holds the Garmin access token, JWT expiration, and a SHA-256 key fingerprint in isolate memory. It does not cache the raw Garmin key in that session. It renews the token when less than one hour remains, after key rotation, or after a Garmin `401`. Failed data calls and `429`/`5xx` responses are not retried automatically. Rotate the Personal API key manually when it expires, is revoked, or may have been exposed.

To revoke Bearer access, rotate or delete the Worker's MCP token. For OAuth, also invalidate the grant and associated tokens, or replace its KV namespace. Revoke the Garmin key through Garmin Connect if it may have been exposed; removing the Worker disables that endpoint. Treat disclosure as exposure even without evidence of use.

Browser origins must be explicitly allowed through `MCP_ALLOWED_ORIGINS`. Requests without an Origin header can use Bearer authentication. The Worker code does not log health payloads; observability and preview URLs are disabled in the supplied Wrangler configuration. Response-size limits fail explicitly rather than returning truncated JSON.

For a security report, use the repository's private vulnerability reporting feature if available, without including real keys or personal data.
