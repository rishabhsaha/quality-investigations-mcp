// Checks a hosted server end to end, the way Copilot calls it, without Copilot:
//
//   npm run azure:smoke -- https://<app host> [EVT number]
//
// 1 /health · 2 MCP initialize · 3 tools/list · 4 the panel (ui:// MCP App) · 5 whether /dev (mock Copilot host) is on and
// which data agent it reads · 6 a new event filled from chat text · 7 (with an EVT number) open it from the data agent.
// Exit code 0 when every step passes. Prints field names and the tool's own summary, never settings or tokens.
import { pathToFileURL } from "node:url";

const EXPECTED_TOOLS = ["open_investigation_panel", "update_investigation_draft", "investigation_draft_sync", "save_investigation", "list_investigations"];
const SAMPLE_CHAT = "On 06-19-23 at 0821 the VMS Lab BioCold Room went above the acceptable range for humidity (>65%RH) at the York plant QC lab. " +
  "Maintenance ticket 10581640 was submitted.";

// Hints for errors the server passes through from Entra ID and Fabric (server/fabric.mjs).
// The Entra error codes come from "Microsoft Entra ID did not issue a Fabric token (<status> <error> <codes>)".
const HINTS = [
  [/must be set for this FABRIC_AUTH mode/, "Set FABRIC_TENANT_ID, FABRIC_CLIENT_ID and FABRIC_CLIENT_SECRET (deploy/azure/appsettings.real.json)."],
  [/\b7000215\b|\binvalid_client\b/, "The client secret was rejected. Check that FABRIC_CLIENT_SECRET resolves from Key Vault (portal: Environment variables shows a green tick) and that the secret hasn't expired."],
  [/\b700016\b|\bunauthorized_client\b/, "FABRIC_CLIENT_ID isn't an app in FABRIC_TENANT_ID. Check both values."],
  [/\b(90002|900023)\b/, "FABRIC_TENANT_ID isn't a valid tenant id or domain."],
  [/access denied \(HTTP 40[13]\)/, "The service principal can't use the data agent: a Fabric admin must enable 'Service principals can use Fabric APIs', and the SPN needs a workspace role (Member/Contributor) and read access to every data source of the data agent."],
  [/lists no tools|HTTP 404/, "Publish the data agent and copy its MCP server URL again into FABRIC_DATA_AGENT_MCP_URL."],
  [/no answer within/, "The data agent is slow: raise FABRIC_TIMEOUT_MS (App Service stops a request after 230 seconds)."],
  [/record the panel can read/, "Run npm run fabric:check -- <EVT> --save locally with the same identity, then npm run fabric:diagnose on the saved file (README: When the panel can't read your data agent's answer)."],
  [/was not found by/, "The data agent found no record with that number; list numbers with npm run fabric:check -- --ask \"List 5 quality event numbers\"."],
  [/no signed-in user token/, "FABRIC_AUTH=obo needs Entra SSO on the plugin; use client_credentials until SSO is set up."],
  [/azcli|Azure CLI/, "FABRIC_AUTH=azcli only works on your own machine; use client_credentials on App Service."],
  [/could not reach Microsoft Entra ID|could not connect/, "The app can't reach login.microsoftonline.com or api.fabric.microsoft.com: check outbound rules (VNet integration, NSG, firewall)."],
];

export const hintFor = (msg) => HINTS.find(([re]) => re.test(msg))?.[1];

export async function smoke(baseUrl, id, { log = console.log, timeoutMs = 150000 } = {}) {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/mcp$/, "");
  const results = [];
  const step = (n, name, ok, detail) => {
    results.push({ n, name, ok, detail });
    log(`${ok ? "✔" : "✖"} ${n}. ${name.padEnd(28)} ${detail}`);
    return ok;
  };
  const get = async (p) => fetch(base + p, { signal: AbortSignal.timeout(30000) });
  let rpcId = 0;
  const rpc = async (method, params = {}, timeout = 30000) => {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
  const textOf = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join(" ");
  const attempt = async (n, name, fn) => {
    try {
      return await fn();
    } catch (err) {
      const why = err.name === "TimeoutError" ? "no answer in time" : err.cause?.code || err.message;
      step(n, name, false, why);
      return undefined;
    }
  };

  log(`Checking ${base}\n`);
  // 1. Health
  const health = await attempt(1, "GET /health", async () => {
    const res = await get("/health");
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.status !== "ok") throw new Error(`HTTP ${res.status}${res.status >= 500 ? " (the app may still be starting: az webapp log tail)" : ""}`);
    return step(1, "GET /health", true, `${body.server?.name} ${body.server?.version}`);
  });
  if (!health) return { ok: false, results };

  // 2-4. MCP
  const init = await attempt(2, "MCP initialize", async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "azure-smoke", version: "1" } });
    return step(2, "MCP initialize", Boolean(r?.serverInfo), `protocol ${r.protocolVersion}, MCP Apps ${r.capabilities?.extensions?.["io.modelcontextprotocol/ui"] ? "on" : "off"}`);
  });
  await attempt(3, "tools/list", async () => {
    const names = (await rpc("tools/list")).tools.map((t) => t.name);
    const missing = EXPECTED_TOOLS.filter((t) => !names.includes(t));
    return step(3, "tools/list", missing.length === 0, missing.length ? `missing ${missing.join(", ")}` : `${names.length} tools`);
  });
  await attempt(4, "side panel (ui:// resource)", async () => {
    const { resources } = await rpc("resources/list");
    const uri = resources?.[0]?.uri;
    const c = (await rpc("resources/read", { uri })).contents?.[0];
    const ok = c?.mimeType === "text/html;profile=mcp-app" && c.text?.includes("<form");
    return step(4, "side panel (ui:// resource)", ok, ok ? `${uri} (${Math.round(c.text.length / 1024)} KB)` : "the panel HTML wasn't returned");
  });

  // 5. Mode
  await attempt(5, "mock Copilot host /dev", async () => {
    const res = await get("/dev/config");
    if (res.status === 404) return step(5, "mock Copilot host /dev", true, "off (production mode)");
    const cfg = await res.json();
    const fabric = cfg.fabric ? (cfg.fabric.mock ? "the mock data agent" : `${cfg.fabric.label} (auth ${cfg.fabric.auth})`) : "this app's store";
    return step(5, "mock Copilot host /dev", true, `on at ${base}/dev; Open quality event reads ${fabric}`);
  });

  // 6. Chat -> panel
  await attempt(6, "new event from chat", async () => {
    const r = await rpc("tools/call", { name: "open_investigation_panel", arguments: { chatContext: SAMPLE_CHAT } });
    const filled = Object.keys(r.structuredContent?.fieldSources || {}).filter((k) => r.structuredContent.fieldSources[k] === "chat");
    return step(6, "new event from chat", !r.isError && filled.length > 0, r.isError ? textOf(r) : `filled ${filled.join(", ")}`);
  });

  // 7. Fabric -> panel
  if (id) {
    await attempt(7, `open ${id}`, async () => {
      const started = Date.now();
      const r = await rpc("tools/call", { name: "open_investigation_panel", arguments: { investigationId: id } }, timeoutMs);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      if (r.isError) {
        const msg = textOf(r);
        step(7, `open ${id}`, false, `${msg} (${secs} s)`);
        const hint = hintFor(msg);
        if (hint) log(`      → ${hint}`);
        return false;
      }
      const s = r.structuredContent;
      const n = Object.values(s.investigation || {}).filter((v) => v !== "" && v != null).length;
      step(7, `open ${id}`, true, `from the ${s.source?.label} in ${secs} s: ${n} fields filled` + (s.notices?.length ? `, ${s.notices.length} note(s)` : ""));
      for (const note of s.notices || []) log(`      · ${note}`);
      return true;
    });
  } else {
    log("· 7. open an EVT number           skipped (add one, e.g. EVT00017905)");
  }

  const ok = results.every((r) => r.ok) && Boolean(init);
  log(`\n${ok ? "✔ All checks passed." : "✖ Some checks failed (see above)."}`);
  return { ok, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, id] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!url || !/^https?:\/\//.test(url)) {
    console.error("Usage: npm run azure:smoke -- https://<app host> [EVT number]");
    process.exit(2);
  }
  const { ok } = await smoke(url, id);
  process.exitCode = ok ? 0 : 1;
}
