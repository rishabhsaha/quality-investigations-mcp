// Reads existing quality investigations from a Microsoft Fabric data agent exposed as an MCP server.
//
// A published data agent is an MCP server (Streamable HTTP) at
//   https://api.fabric.microsoft.com/v1/mcp/workspaces/{WorkspaceId}/dataagents/{DataAgentId}/agent
// with ONE tool that takes a natural-language question. This module is an MCP client for it:
// initialize -> tools/list (discover the tool and its question argument) -> tools/call, with a Fabric
// bearer token (scope https://api.fabric.microsoft.com/.default) on every request.
// The answer is text, so the question asks for one JSON object with the quality event columns (Number, EventSource,
// ReportingSiteEventDetail, ... see server/schema.mjs), and the parser also accepts a markdown table or "Key: value"
// lines, then maps column names and values onto the panel's fields.
//
// Configuration (environment variables):
//   FABRIC_DATA_AGENT_MCP_URL   data agent MCP server URL (Settings > Model Context Protocol in Fabric). Unset = Fabric off.
//   FABRIC_AUTH                 obo | client_credentials | azcli | static | none   (default: static if FABRIC_ACCESS_TOKEN is set, else obo)
//   FABRIC_TENANT_ID, FABRIC_CLIENT_ID, FABRIC_CLIENT_SECRET   Entra app for obo / client_credentials (azcli uses FABRIC_TENANT_ID only)
//   azcli                       local testing: the account signed in to the Azure CLI (`az login`); tokens refresh automatically
//   FABRIC_ACCESS_TOKEN         dev only: token from `az account get-access-token --resource https://api.fabric.microsoft.com`
//   FABRIC_DATA_AGENT_TOOL      optional tool name (default: the first tool the server lists)
//   FABRIC_QUESTION_ARG         optional argument name (default: first string property of the tool's input schema)
//   FABRIC_QUESTION_TEMPLATE    optional question; {id} and {fields} are replaced
//   FABRIC_DATA_AGENT_LABEL     name shown in the panel (default "Fabric data agent")
//   FABRIC_TIMEOUT_MS           default 45000
import { createHash } from "node:crypto";
import { exec } from "node:child_process";
import { FIELDS, COLUMNS, ALL_KEYS, ID_FIELD, LABELS, OPTIONS, normalizeValue, norm } from "./schema.mjs";

export class FabricError extends Error {}

export const INVESTIGATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{1,63}$/;

export function fabricConfig(env = process.env) {
  const url = env.FABRIC_DATA_AGENT_MCP_URL;
  if (!url) return null;
  return {
    url,
    auth: (env.FABRIC_AUTH || (env.FABRIC_ACCESS_TOKEN ? "static" : "obo")).toLowerCase(),
    scope: env.FABRIC_SCOPE || "https://api.fabric.microsoft.com/.default",
    tenantId: env.FABRIC_TENANT_ID,
    clientId: env.FABRIC_CLIENT_ID,
    clientSecret: env.FABRIC_CLIENT_SECRET,
    staticToken: env.FABRIC_ACCESS_TOKEN,
    toolName: env.FABRIC_DATA_AGENT_TOOL || null,
    questionArg: env.FABRIC_QUESTION_ARG || null,
    questionTemplate: env.FABRIC_QUESTION_TEMPLATE || null,
    label: env.FABRIC_DATA_AGENT_LABEL || "Fabric data agent",
    timeoutMs: Number(env.FABRIC_TIMEOUT_MS || 45000),
  };
}

// ---------------------------------------------------------------- tokens
const tokenCache = new Map();
const sha = (s) => createHash("sha256").update(s).digest("hex");

function bearerFrom(authorization) {
  const m = /^Bearer\s+(.+)$/i.exec(authorization || "");
  return m ? m[1].trim() : null;
}

async function entraToken(cfg, params, cacheKey) {
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.token;
  if (!cfg.tenantId || !cfg.clientId || !cfg.clientSecret) {
    throw new FabricError("FABRIC_TENANT_ID, FABRIC_CLIENT_ID and FABRIC_CLIENT_SECRET must be set for this FABRIC_AUTH mode");
  }
  let res;
  try {
    res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, scope: cfg.scope, ...params }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new FabricError(`could not reach Microsoft Entra ID (${err.message})`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    // error + error_codes only: never echo tokens or secrets.
    throw new FabricError(`Microsoft Entra ID did not issue a Fabric token (${res.status} ${body.error || ""} ${(body.error_codes || []).join(",")})`.trim());
  }
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(cacheKey, { token: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in || 3600) - 120) * 1000 });
  return body.access_token;
}

async function getToken(cfg, ctx) {
  switch (cfg.auth) {
    case "none":
      return null;
    case "static":
      if (!cfg.staticToken) throw new FabricError("FABRIC_ACCESS_TOKEN is not set");
      return cfg.staticToken;
    case "client_credentials":
      return entraToken(cfg, { grant_type: "client_credentials" }, "app");
    case "azcli":
      return azCliToken(cfg);
    case "obo": {
      // The data agent applies the signed-in user's permissions, so exchange the user's token for a Fabric token.
      const user = bearerFrom(ctx?.authorization);
      if (!user) {
        throw new FabricError("no signed-in user token reached this server, so it can't ask Fabric on the user's behalf. " +
          "Configure Microsoft Entra SSO for the plugin, or set FABRIC_AUTH=client_credentials. " +
          "For local testing with the mock host, set FABRIC_AUTH=azcli and run az login");
      }
      return entraToken(cfg, {
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        requested_token_use: "on_behalf_of",
        assertion: user,
      }, "obo:" + sha(user));
    }
    default:
      throw new FabricError(`unknown FABRIC_AUTH "${cfg.auth}"`);
  }
}

// Local testing: a Fabric token for whoever is signed in to the Azure CLI (`az login`), so the data agent sees
// your own permissions. Cached and re-requested 5 minutes before it expires. Never used with a user's token.
const azPending = new Map();
async function azCliToken(cfg) {
  const resource = cfg.scope.replace(/\/\.default$/, "");
  const tenant = cfg.tenantId || "";
  // Both values go into a shell command line, so only allow plain URL / tenant characters.
  if (!/^https:\/\/[A-Za-z0-9.\-/]+$/.test(resource)) throw new FabricError(`FABRIC_SCOPE "${resource.slice(0, 60)}" is not a plain https URL`);
  if (tenant && !/^[A-Za-z0-9.-]+$/.test(tenant)) throw new FabricError("FABRIC_TENANT_ID must be a tenant id or domain");
  const key = `azcli:${tenant}:${resource}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.token;
  if (!azPending.has(key)) azPending.set(key, azCliFetch(resource, tenant, key).finally(() => azPending.delete(key)));
  return azPending.get(key);
}

function azCliFetch(resource, tenant, key) {
  const command = `az account get-access-token --resource ${resource} --output json` + (tenant ? ` --tenant ${tenant}` : "");
  const login = `az login${tenant ? ` --tenant ${tenant}` : ""}`;
  return new Promise((resolve, reject) => {
    exec(command, { timeout: 60000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        // stderr carries az's error text only (no token); keep its first line.
        const detail = String(stderr || err.message).split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 240) || "";
        if (err.killed) return reject(new FabricError("the Azure CLI didn't return a token within 60 seconds"));
        if (err.code === 127 || /not recognized|command not found|No such file/i.test(detail)) {
          return reject(new FabricError("the Azure CLI (az) isn't installed or isn't on PATH. Install it, run " + login + ", then restart the server"));
        }
        return reject(new FabricError(`the Azure CLI couldn't get a Fabric token. Run ${login} and try again (${detail})`));
      }
      let body;
      try { body = JSON.parse(stdout); } catch { return reject(new FabricError("unreadable output from az account get-access-token")); }
      if (!body?.accessToken) return reject(new FabricError("az account get-access-token returned no token"));
      const expires = Number(body.expires_on) * 1000 || Date.parse(String(body.expiresOn || "").replace(" ", "T")) || Date.now() + 30 * 60 * 1000;
      tokenCache.set(key, { token: body.accessToken, expiresAt: expires - 5 * 60 * 1000 });
      resolve(body.accessToken);
    });
  });
}

// ---------------------------------------------------------------- MCP client (Streamable HTTP)
export function parseSse(text) {
  const out = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try { out.push(JSON.parse(data)); } catch { /* keep-alive or partial event */ }
  }
  return out;
}

let rpcCounter = 1;

async function rpc(session, method, params, { notification = false } = {}) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (session.token) headers.Authorization = `Bearer ${session.token}`;
  if (session.sessionId) headers["Mcp-Session-Id"] = session.sessionId;
  if (session.protocolVersion) headers["MCP-Protocol-Version"] = session.protocolVersion;
  const id = notification ? undefined : rpcCounter++;
  const message = { jsonrpc: "2.0", method, ...(params !== undefined && { params }), ...(id !== undefined && { id }) };
  let res;
  try {
    res = await fetch(session.url, { method: "POST", headers, body: JSON.stringify(message), signal: session.signal });
  } catch (err) {
    if (err.name === "TimeoutError" || err.name === "AbortError") throw new FabricError(`no answer within ${Math.round(session.timeoutMs / 1000)} seconds`);
    throw new FabricError(`could not connect (${err.cause?.code || err.message})`);
  }
  const sid = res.headers.get("mcp-session-id");
  if (sid) session.sessionId = sid;
  if (res.status === 401 || res.status === 403) {
    throw new FabricError(`access denied (HTTP ${res.status}); check that the identity can use the data agent and read its data sources`);
  }
  if (notification) {
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new FabricError(`HTTP ${res.status} for ${method}`);
    return null;
  }
  const body = await res.text();
  if (!res.ok) throw new FabricError(`HTTP ${res.status} for ${method}`);
  const type = res.headers.get("content-type") || "";
  let messages;
  try {
    messages = type.includes("text/event-stream") ? parseSse(body) : [JSON.parse(body)].flat();
  } catch {
    throw new FabricError(`unreadable response to ${method}`);
  }
  const reply = messages.find((m) => m && m.id === id && ("result" in m || "error" in m));
  if (!reply) throw new FabricError(`no response to ${method}`);
  if (reply.error) throw new FabricError(`${method} failed: ${reply.error.message}`);
  return reply.result;
}

const toolCache = new Map(); // url -> { name, arg, at }

async function openSession(cfg, ctx) {
  if (!cfg) throw new FabricError("FABRIC_DATA_AGENT_MCP_URL is not set");
  const session = {
    url: cfg.url,
    token: await getToken(cfg, ctx),
    signal: AbortSignal.timeout(cfg.timeoutMs),
    timeoutMs: cfg.timeoutMs,
  };
  const init = await rpc(session, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "quality-investigations-mcp", version: "1.3.0" },
  });
  session.protocolVersion = init?.protocolVersion;
  session.serverInfo = init?.serverInfo || null;
  await rpc(session, "notifications/initialized", undefined, { notification: true });
  return session;
}

function closeSession(session) {
  if (!session.sessionId) return;
  // End the session; best effort.
  fetch(session.url, { method: "DELETE", headers: { "Mcp-Session-Id": session.sessionId, ...(session.token && { Authorization: `Bearer ${session.token}` }) } })
    .then((r) => r.arrayBuffer()).catch(() => {});
}

async function discoverTool(session, cfg, { fresh = false } = {}) {
  let tool = toolCache.get(cfg.url);
  if (fresh || !tool || Date.now() - tool.at > 10 * 60 * 1000) {
    const { tools = [] } = (await rpc(session, "tools/list", {})) || {};
    const t = (cfg.toolName && tools.find((x) => x.name === cfg.toolName)) || tools[0];
    if (!t) throw new FabricError("the data agent MCP server lists no tools; is the data agent published?");
    if (cfg.toolName && t.name !== cfg.toolName) throw new FabricError(`FABRIC_DATA_AGENT_TOOL "${cfg.toolName}" isn't listed (found: ${tools.map((x) => x.name).join(", ")})`);
    const props = t.inputSchema?.properties || {};
    const arg = cfg.questionArg || Object.keys(props).find((k) => props[k]?.type === "string") || Object.keys(props)[0];
    if (!arg) throw new FabricError(`tool ${t.name} has no question argument`);
    tool = { name: t.name, arg, description: t.description || "", allTools: tools.map((x) => x.name), at: Date.now() };
    toolCache.set(cfg.url, tool);
  }
  return tool;
}

/** Connect, sign in and list the data agent's tool, without asking anything (used by `npm run fabric:check`). */
export async function describeDataAgent(ctx = {}, cfg = fabricConfig()) {
  const session = await openSession(cfg, ctx);
  try {
    const tool = await discoverTool(session, cfg, { fresh: true });
    return { serverInfo: session.serverInfo, protocolVersion: session.protocolVersion, tool };
  } finally { closeSession(session); }
}

/** The answer in a tools/call result: its text blocks joined (as Microsoft's own client sample does) and structuredContent. */
export function answerFromToolResult(result) {
  const text = (result?.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n").trim();
  return { text, structured: result?.structuredContent ?? null, raw: result ?? null };
}

/** Ask the data agent one question. Returns its text answer, structuredContent if it sends any, and the raw tools/call result. */
export async function askDataAgent(question, ctx = {}, cfg = fabricConfig()) {
  const session = await openSession(cfg, ctx);
  let result, tool;
  try {
    tool = await discoverTool(session, cfg);
    result = await rpc(session, "tools/call", { name: tool.name, arguments: { [tool.arg]: question } });
  } finally { closeSession(session); }
  const answer = answerFromToolResult(result);
  if (result?.isError) throw new FabricError(`the data agent returned an error: ${answer.text.slice(0, 300)}`);
  return { ...answer, tool: { name: tool.name, arg: tool.arg } };
}

// ---------------------------------------------------------------- answer parsing
/** The question for one quality event. Asks for exactly the columns of the Agile PQM / Fabric record. */
export function buildQuestion(id, cfg = {}) {
  const columns = COLUMNS.join(", ");
  if (cfg.questionTemplate) return cfg.questionTemplate.replaceAll("{id}", id).replaceAll("{fields}", columns);
  return `Find the quality event whose Number is exactly "${id}". ` +
    `Return only that one record as a single JSON object and no other text, with exactly these keys: ${columns}. ` +
    `Use "" for values you don't have. If no quality event has that Number, return {"notFound": true}.`;
}

function balancedJson(text) {
  // First parseable {...} or [...] in the text (data agents often wrap JSON in prose).
  for (let from = 0; ; ) {
    const rel = text.slice(from).search(/[[{]/);
    if (rel === -1) return undefined;
    const start = from + rel;
    const open = text[start], close = open === "{" ? "}" : "]";
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { break; }
      }
    }
    from = start + 1;
  }
}

export function rowsFromJson(value) {
  if (Array.isArray(value)) return value.filter((v) => v && typeof v === "object" && !Array.isArray(v));
  if (value && typeof value === "object") {
    const arrays = Object.values(value).filter((v) => Array.isArray(v) && v.every((x) => x && typeof x === "object"));
    if (arrays.length === 1 && Object.keys(value).length <= 2 && arrays[0].length) return arrays[0];
    return [value];
  }
  return [];
}

function splitRow(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|").replace(/^\*\*(.*)\*\*$/, "$1"));
}

// ---------------------------------------------------------------- JSON repairs
// A data agent writes its JSON with a language model, and the text can carry defects that JSON.parse rejects but that
// have only one possible meaning. These are repaired, and only when the strict parse found nothing. Anything ambiguous
// (curly quotes, single quotes, comments, a cut-off answer) is left alone; `npm run fabric:diagnose` explains those.
export const REPAIR_LABELS = {
  "double-encoded": "the answer was a JSON string with the JSON inside it (encoded twice)",
  control: "raw line breaks or tabs inside values",
  "invalid-escape": "backslashes JSON doesn't allow, such as \\_ or \\'",
  invisible: "invisible or non-breaking space characters between the JSON parts",
  "trailing-comma": "a comma just before } or ]",
};
const INVISIBLE = /[\uFEFF\u200B-\u200D\u2060]/;
const ODD_SPACE = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/;
const CONTROL_ESCAPES = { "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };

/** Repair unambiguous JSON defects. Returns the repaired text and which repairs were needed (keys of REPAIR_LABELS). */
export function repairJson(source) {
  const s = String(source ?? "");
  const fixes = new Set();
  const closer = /\s*[}\]]/y;
  let out = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") {
        const n = s[i + 1];
        if (n !== undefined && '"\\/bfnrt'.includes(n)) { out += c + n; i++; continue; }
        if (n === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { out += s.slice(i, i + 6); i += 5; continue; }
        fixes.add("invalid-escape"); // keep the character, drop the backslash
        continue;
      }
      if (c === '"') { inStr = false; out += c; continue; }
      if (c < " ") { out += CONTROL_ESCAPES[c] || "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"); fixes.add("control"); continue; }
      out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (INVISIBLE.test(c)) { fixes.add("invisible"); continue; }
    if (ODD_SPACE.test(c)) { out += " "; fixes.add("invisible"); continue; }
    if (c === ",") { closer.lastIndex = i + 1; if (closer.test(s)) { fixes.add("trailing-comma"); continue; } }
    out += c;
  }
  return { text: out, fixes: [...fixes] };
}

function decodeJsonString(s) {
  const t = s.trim();
  if (t.length < 2 || t[0] !== '"' || t.at(-1) !== '"') return null;
  try { const v = JSON.parse(t); return typeof v === "string" ? v : null; } catch { return null; }
}

function repairedRows(s, depth) {
  const inner = depth < 2 ? decodeJsonString(s) : null;
  if (inner !== null) {
    const r = parseDataAgentAnswer(inner, depth + 1);
    if (r.rows.length) return { ...r, repaired: ["double-encoded", ...(r.repaired || [])] };
  }
  const candidates = [...s.matchAll(FENCE)].map((m) => m[1]);
  for (const [open, close] of [["{", "}"], ["[", "]"]]) {
    const a = s.indexOf(open), b = s.lastIndexOf(close);
    if (a !== -1 && b > a) candidates.push(s.slice(a, b + 1));
  }
  for (const candidate of candidates) {
    const { text, fixes } = repairJson(candidate);
    try { const rows = rowsFromJson(JSON.parse(text)); if (rows.length) return { rows, format: "json", repaired: fixes }; } catch { /* still not JSON */ }
  }
  return null;
}

const FENCE = /```(?:json)?\s*([\s\S]*?)```/gi;

/** Turn a data agent answer into rows of {column: value}. `repaired` lists any JSON repairs that were needed. */
export function parseDataAgentAnswer(text, depth = 0) {
  const s = String(text || "");
  for (const m of s.matchAll(FENCE)) {
    try { const rows = rowsFromJson(JSON.parse(m[1])); if (rows.length) return { rows, format: "json" }; } catch { /* not JSON */ }
  }
  const j = balancedJson(s);
  if (j !== undefined) { const rows = rowsFromJson(j); if (rows.length) return { rows, format: "json" }; }
  const repaired = repairedRows(s, depth);
  if (repaired) return repaired;

  const lines = s.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i]) || !/^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const rows = [];
    for (let k = i + 2; k < lines.length && /^\s*\|/.test(lines[k]); k++) {
      const cells = splitRow(lines[k]);
      rows.push(Object.fromEntries(header.map((h, idx) => [h, cells[idx] ?? ""])));
    }
    // A two-column "Field | Value" table describes one record.
    if (header.length === 2 && /^(field|column|attribute|property|name)$/i.test(header[0])) {
      return { rows: [Object.fromEntries(rows.map((r) => [r[header[0]], r[header[1]]]))], format: "table" };
    }
    if (rows.length) return { rows, format: "table" };
  }

  const kv = {};
  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*•]\s*)?\**([A-Za-z][\w /()#.-]{1,40}?)\**\s*[:：]\s*\**(.+?)\**\s*$/);
    if (m) kv[m[1].trim()] = m[2].trim();
  }
  if (Object.keys(kv).length >= 3) return { rows: [kv], format: "key-value" };
  return { rows: [], format: "text" };
}

// Column name -> field. Exact column names first; then the panel labels ("Event Source") and the names without
// Agile's EventDetail / EventClassification / AffectedItems suffixes ("ReportingSite"), which data agents sometimes use.
const COLUMN_INDEX = new Map();
const alias = (name, key) => { const n = norm(name); if (n && !COLUMN_INDEX.has(n)) COLUMN_INDEX.set(n, key); };
for (const key of COLUMNS) alias(key, key);
for (const x of FIELDS) alias(x.label, x.key);
for (const key of ALL_KEYS) alias(key.replace(/(EventDetail|EventClassification|AffectedItems)$/, ""), key);
for (const a of ["id", "eventnumber", "evtnumber", "eventid", "qualityeventnumber", "qualityevent", "recordnumber"]) alias(a, ID_FIELD);

const EMPTY = /^(null|none|n\/a|na|-|—|not available)?$/i;
export const FIELD_LABELS = LABELS;
/** The field a column name maps to (exact name, panel label, name without the Agile suffix, or an id alias), or undefined. */
export const columnFor = (name) => COLUMN_INDEX.get(norm(name));

/** Map one answer row onto quality event fields. Values that fit no drop-down option (or aren't dates/numbers) are reported, not guessed. */
export function mapRow(row) {
  const record = {}, unmapped = [], exact = new Set();
  let notFound = false;
  for (const [col, rawValue] of Object.entries(row)) {
    const n = norm(col);
    if (n === "notfound" && (rawValue === true || /^true$/i.test(String(rawValue)))) { notFound = true; continue; }
    const key = COLUMN_INDEX.get(n);
    if (!key) continue;
    const isExact = n === norm(key);
    if (key in record && (exact.has(key) || !isExact)) continue;
    if (rawValue === null || rawValue === undefined || typeof rawValue === "object") continue;
    const value = String(rawValue).trim();
    if (EMPTY.test(value)) continue;
    const r = key === ID_FIELD ? { value: value.slice(0, 64) } : normalizeValue(key, value);
    if (r.value) {
      record[key] = r.value;
      if (isExact) exact.add(key);
      const i = unmapped.findIndex((u) => u.field === key);
      if (i !== -1) unmapped.splice(i, 1);
    } else if (r.invalid && !(key in record) && !unmapped.some((u) => u.field === key)) {
      const reason = OPTIONS[key] ? "isn't a drop-down option" : /date/.test(r.invalid) ? "isn't a date the panel can read" : `can't be used (${r.invalid})`;
      unmapped.push({ field: key, label: LABELS[key] || key, value: value.slice(0, 80), reason });
    }
  }
  return { record, unmapped, notFound };
}

const NOT_FOUND_TEXT = /\b(no (matching )?(quality event|event|investigation|record|result|row)s?|couldn'?t find|could not find|not found|does not exist|doesn'?t exist|no data)\b/i;
const sameId = (a, b) => norm(a) === norm(b);

/**
 * Look one quality event up through the data agent.
 * @returns {{ record, unmapped, format } | { notFound: true } | { unparsed: true, excerpt }}
 */
export async function getInvestigationFromFabric(id, ctx = {}, cfg = fabricConfig()) {
  if (!INVESTIGATION_ID_RE.test(id)) throw new FabricError(`"${String(id).slice(0, 40)}" is not a valid quality event number`);
  return interpretAnswer(id, await askDataAgent(buildQuestion(id, cfg), ctx, cfg));
}

/**
 * Turn a data agent answer into the panel's record for `id` (exported for `npm run fabric:check`).
 * structuredContent is used when it holds the record. Fabric data agents have been seen to put only citation metadata
 * there ({ deepLinkUrl, artifactName }) with the answer in the text, so otherwise the text is read.
 */
export function interpretAnswer(id, answer) {
  const text = String(answer.text || "");
  if (answer.structured && typeof answer.structured === "object") {
    const fromStructured = interpretRows(id, { rows: rowsFromJson(answer.structured), format: "structured" }, "");
    if (fromStructured.record) return fromStructured;
    const fromText = interpretRows(id, parseDataAgentAnswer(text), text);
    return fromText.unparsed && fromStructured.flagged ? fromStructured : fromText;
  }
  return interpretRows(id, parseDataAgentAnswer(text), text);
}

function interpretRows(id, parsed, text) {
  const mapped = parsed.rows.map(mapRow);
  if (mapped.some((m) => m.notFound)) return { notFound: true, flagged: true };
  const withData = mapped.filter((m) => Object.keys(m.record).some((k) => k !== ID_FIELD));
  if (!withData.length) {
    return NOT_FOUND_TEXT.test(text) || parsed.rows.length ? { notFound: true } : { unparsed: true, excerpt: text.slice(0, 400) };
  }
  // Never show a different record than the one asked for.
  const match = withData.find((m) => m.record[ID_FIELD] && sameId(m.record[ID_FIELD], id)) ||
    (withData.length === 1 && !withData[0].record[ID_FIELD] ? withData[0] : null);
  if (!match) return { notFound: true };
  const record = { ...match.record };
  delete record[ID_FIELD];
  return { record, unmapped: match.unmapped, format: parsed.format, repaired: parsed.repaired || [] };
}
