import { spawnSync } from "node:child_process";

function endpoint(input) {
  if (!input) throw new Error("Usage: npm run smoke -- https://your-worker.example/mcp");
  const url = new URL(input);
  if (url.protocol !== "https:" || url.pathname !== "/mcp" || url.search || url.hash || url.username || url.password)
    throw new Error("Use an HTTPS Worker URL ending exactly in /mcp.");
  return url;
}
async function call(url, token) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: "Bearer " + token } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    redirect: "error", signal: AbortSignal.timeout(15000)
  });
}
async function verifyAuthenticated(url, token) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error("Invalid MCP token format.");
  const res = await call(url, token);
  if (!res.ok) throw new Error("Authenticated discovery failed: HTTP " + res.status);
  const names = (await res.json()).result?.tools?.map(t => t.name)?.sort();
  if (JSON.stringify(names) !== JSON.stringify(["garmin_activities", "garmin_activity_analysis", "garmin_capabilities", "garmin_day", "garmin_personal_data", "garmin_recovery", "garmin_swim_details", "garmin_trends"]))
    throw new Error("Unexpected tool list.");
  console.log("PASS: all eight read-only tools are discoverable. No health data queried.");
}
try {
  const url = endpoint(process.argv[2]);
  const unauthed = await call(url);
  if (unauthed.status !== 401) throw new Error("Expected unauthenticated access to return 401.");
  console.log("PASS: anonymous MCP access denied.");
  if (process.env.MCP_ACCESS_TOKEN) {
    await verifyAuthenticated(url, process.env.MCP_ACCESS_TOKEN);
  } else if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("Set MCP_ACCESS_TOKEN in the environment to test authenticated tool discovery.");
  } else {
    const prompt = spawnSync("bash", ["-c", "read -rsp 'MCP access token (Enter to skip): ' token; printf '%s' \"$token\""], {
      encoding: "utf8", stdio: ["inherit", "pipe", "inherit"]
    });
    console.log();
    if (prompt.error || prompt.status !== 0) throw new Error("The hidden terminal prompt failed.");
    const token = prompt.stdout;
    if (token) await verifyAuthenticated(url, token);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
