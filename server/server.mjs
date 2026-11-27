// Quality Investigations MCP server with an MCP Apps side-panel widget.
// Zero dependencies: Node 22+ only. Transport: MCP Streamable HTTP (stateless, JSON responses).
// Records follow the Agile PQM quality event (EVT) structure the Fabric data agent returns; see server/schema.mjs.
//
//   node server/server.mjs            -> http://localhost:3000/mcp
//   node server/server.mjs --dev      -> also serves the mock Copilot host at /dev and a mock Fabric data agent
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  OPTIONS, EVENT_PROPERTIES, REQUIRED_FIELDS, REQUIRED_UNLESS_NO_MATERIAL, ALL_KEYS, ORIGINATOR_FIELDS, EDITABLE_FIELDS, LABELS,
  ID_FIELD, NO_MATERIAL, STATUSES, CLASSIFICATION_LEVELS, validateEvent, missingRequired,
} from "./schema.mjs";
import { renderFormSections, panelSchema } from "./form.mjs";
import { listInvestigations, getInvestigation, saveInvestigation } from "./store.mjs";
import { extractFromText } from "./extract.mjs";
import { createDraft, getDraft, updateDraft, changesSince, markAutoOpened, linkDraft, DRAFT_ID_RE } from "./drafts.mjs";
import { fabricConfig, getInvestigationFromFabric, INVESTIGATION_ID_RE } from "./fabric.mjs";

const PORT = Number(process.env.PORT || 3000);
// Mock Copilot host (/dev) and mock Fabric data agent (/dev/fabric/mcp) for local testing. Never enable in production.
const DEV_HARNESS = process.env.QI_DEV_HARNESS === "1" || process.argv.includes("--dev");
// How often the panel checks for details added from chat (ms). 0 = only on focus and the "Sync" actions.
const POLL_MS = Number(process.env.QI_PANEL_POLL_MS ?? 3000);
const SERVER_INFO = { name: "quality-investigations", title: "Quality Investigations", version: "1.3.0" };
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const WIDGET_URI = "ui://quality-investigations/investigation-panel.html";
const WIDGET_MIME = "text/html;profile=mcp-app";
const WIDGET_FILE = path.join(import.meta.dirname, "widget", "investigation-panel.html");
// Fields the chat extractor infers loosely; from chat text they only fill empty fields (the model's own values still overwrite).
const INFERRED_FIELDS = ["Title", "DescriptionEventDetail", "EventSource", "WhereEventOccurredEventDetail", "ItemDescriptionAffectedItems",
  "DateOfDiscoveryEventDetail", "ReportingSiteEventDetail"];
// Text the chat adds to rather than replaces.
const APPEND_FIELDS = ["DescriptionEventDetail", "ContainmentActionEventDetail"];
// Mapping log: which fields came from the model, the chat extractor or Fabric, and which values were dropped. Field names only,
// never values. On with --dev, or QI_LOG_MAPPING=1 (e.g. to check what Copilot's model sends when the server is hosted).
const logMapping = (entry) => {
  if (DEV_HARNESS || process.env.QI_LOG_MAPPING === "1") console.log("[mapping] " + JSON.stringify(entry));
};
const REQUIRED_TEXT = [...REQUIRED_FIELDS, ...REQUIRED_UNLESS_NO_MATERIAL].map((k) => LABELS[k]).join(", ") + ` (Lot Number not needed when Item Number is ${NO_MATERIAL})`;

// Binds a tool to the widget. `openai/outputTemplate` is the OpenAI Apps SDK alias that
// Microsoft 365 Copilot also honours; `ui.resourceUri` is the MCP Apps standard key.
const widgetMeta = (visibility = ["model", "app"]) => ({
  ui: { resourceUri: WIDGET_URI, visibility },
  "openai/outputTemplate": WIDGET_URI,
  "openai/widgetAccessible": true,
});

const CHAT_CONTEXT = {
  type: "string",
  description: "The user's own words from this conversation that describe the event, copied verbatim. Include earlier messages, " +
    "not only the latest one. The server fills any field you did not set from this text.",
};
const EVENT_NUMBER = { type: "string", description: "Quality event number (the Agile PQM EVT number), e.g. EVT00017905." };
const DONT_INFER =
  "Never infer Classification Level, Associated CAPA, Causes, Correction or Disposition (Quality Representative / Investigation " +
  "Lead decisions, WKI0000232 §7.2-7.4); set them only when the user states them. Never invent item or lot numbers.";

// ---------------------------------------------------------------- tools
export const TOOLS = [
  {
    name: "open_investigation_panel",
    title: "Open quality event panel",
    description:
      "Open the Quality Event form (Agile PQM EVT record) in the side panel. Use it when the user reports a quality event " +
      "(nonconformance, complaint, lab, audit or supplier finding) or asks to start, log, open, edit or review one. " +
      "New event: fill every field you can from anywhere in the conversation and pass chatContext; leave the rest empty. " + DONT_INFER + " " +
      "Existing event: pass investigationId (the EVT number) only; the record is read from the Fabric data agent.",
    inputSchema: {
      type: "object",
      properties: { investigationId: { ...EVENT_NUMBER, description: EVENT_NUMBER.description + " Omit for a new event." }, chatContext: CHAT_CONTEXT, ...EVENT_PROPERTIES },
      additionalProperties: false,
    },
    annotations: { title: "Open quality event panel", readOnlyHint: true, openWorldHint: false },
    _meta: widgetMeta(),
  },
  {
    name: "update_investigation_draft",
    title: "Update the open quality event form",
    description:
      "Put details from the chat into the quality event form that is already open in the side panel. Call it whenever the user " +
      "gives or corrects details (item, lot, quantity, containment, site, people...) while a panel is open, instead of opening a new panel. " +
      "Pass the draftId from open_investigation_panel or from the panel's context, the fields you can fill, and chatContext with the " +
      "user's message. When the user asks to fill the form from the conversation, pass everything from the conversation with " +
      "onlyEmpty=true so values already in the form are kept. " + DONT_INFER + " Does not save the record.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string", description: "Draft id of the open panel, e.g. D-1a2b3c4d5e6f7a8b." },
        chatContext: CHAT_CONTEXT,
        onlyEmpty: { type: "boolean", description: "true = only fill fields that are empty in the form." },
        ...EVENT_PROPERTIES,
      },
      required: ["draftId"],
      additionalProperties: false,
    },
    // Only changes the unsaved panel draft (nothing is written to the record), so Copilot needn't confirm each update.
    annotations: { title: "Update the open quality event form", readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "investigation_draft_sync",
    title: "Sync the quality event panel",
    description: "Used by the side panel only: sends the user's edits and returns changes made from chat since sinceVersion.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string" },
        sinceVersion: { type: "integer", minimum: 0 },
        edits: { type: "object", properties: EVENT_PROPERTIES, additionalProperties: false },
        markAutoOpened: { type: "boolean" },
      },
      required: ["draftId"],
      additionalProperties: false,
    },
    annotations: { title: "Sync the quality event panel", readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    _meta: widgetMeta(["app"]),
  },
  {
    name: "save_investigation",
    title: "Save quality event",
    description:
      `Create or update a quality event record in this app. Omit investigationId to create a new event (required: ${REQUIRED_TEXT}). ` +
      "Pass investigationId to update only the fields supplied. Status and the workflow dates belong to Agile PQM and can't be set. " +
      "Normally called from the side panel when the user presses Save; call it directly only when the user explicitly asks you to save.",
    inputSchema: {
      type: "object",
      properties: {
        investigationId: { ...EVENT_NUMBER, description: "Number of the record to update. Omit to create." },
        draftId: { type: "string", description: "Draft id of the panel the values come from, if any." },
        ...EVENT_PROPERTIES,
      },
      additionalProperties: false,
    },
    annotations: { title: "Save quality event", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "list_investigations",
    title: "List quality events",
    description: "List quality events saved in this app, newest first. Optionally filter by status, classification level or a search " +
      "term (number, title, description, item, lot, site). Events that are only in Fabric aren't listed; open those by number.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: STATUSES },
        classificationLevel: { type: "string", enum: CLASSIFICATION_LEVELS },
        search: { type: "string", description: "Free-text match on number, title, description, item, lot or site." },
      },
      additionalProperties: false,
    },
    annotations: { title: "List quality events", readOnlyHint: true, openWorldHint: false },
  },
];

const text = (t) => [{ type: "text", text: t }];
const toolError = (msg) => ({ isError: true, content: text(msg) });
const labels = (keys) => keys.map((k) => LABELS[k] || k).join(", ");
const emptyOriginatorFields = (fields) => ORIGINATOR_FIELDS.filter((k) => !fields[k]);

function summarize(r) {
  const parts = [r[ID_FIELD] ?? "(unsaved)", r.Title || "-", r.Status || "-", r.EventSource || "-", r.WhereEventOccurredEventDetail || "-"];
  if (r.ClassificationLevelEventClassification) parts.push(`classification: ${r.ClassificationLevelEventClassification}`);
  if (r.ReportingSiteEventDetail) parts.push(`site: ${r.ReportingSiteEventDetail}`);
  if (r.ItemNumberAffectedItems) parts.push(`item: ${r.ItemNumberAffectedItems}`);
  if (r.LotNumberAffectedItems) parts.push(`lot: ${r.LotNumberAffectedItems}`);
  return parts.join(" | ");
}

function panelPayload(draft, extra) {
  return {
    ...extra,
    draftId: draft.draftId,
    version: draft.version,
    investigation: { ...(draft.investigationId && { [ID_FIELD]: draft.investigationId }), ...draft.fields },
    fieldSources: draft.sources,
    options: OPTIONS,
    required: REQUIRED_FIELDS,
    requiredUnlessNoMaterial: REQUIRED_UNLESS_NO_MATERIAL,
    pollIntervalMs: POLL_MS,
  };
}

const sourcesFor = (record, kind) => Object.fromEntries(Object.keys(record).map((k) => [k, kind]));
const pick = (record) => Object.fromEntries(ALL_KEYS.filter((k) => record[k]).map((k) => [k, record[k]]));

/** Existing quality event: the Fabric data agent when configured, overlaid with edits saved in this app. */
async function loadExisting(id, ctx) {
  const local = await getInvestigation(id);
  const localFields = local ? pick(local) : null;
  const localResult = (notices = []) => ({ record: localFields, source: { kind: "local", label: "this app's store" }, sources: sourcesFor(localFields, "local"), notices });
  const cfg = fabricConfig();
  if (!cfg) return local ? localResult() : { error: `Quality event ${id} was not found.` };

  let fabric;
  try {
    fabric = await getInvestigationFromFabric(id, ctx, cfg);
  } catch (err) {
    if (local) return localResult([`The ${cfg.label} couldn't be read (${err.message}), so this is the copy saved in this app.`]);
    return { error: `Could not read ${id} from the ${cfg.label}: ${err.message}.` };
  }
  if (fabric.notFound || fabric.unparsed) {
    logMapping({ tool: "open_investigation_panel", id, from: "fabric", result: fabric.notFound ? "notFound" : "unparsed",
      why: `npm run fabric:check -- ${id} --save, then npm run fabric:diagnose -- dev/fixtures/real/${id}.json` });
    if (local) return localResult([`The ${cfg.label} has no readable record for ${id} yet, so this is the copy saved in this app.`]);
    return {
      error: fabric.notFound
        ? `Quality event ${id} was not found by the ${cfg.label}.`
        : `The ${cfg.label} answered, but not with a record the panel can read. Its answer: "${fabric.excerpt}"`,
    };
  }
  const record = { ...fabric.record };
  const sources = sourcesFor(record, "fabric");
  const notices = fabric.unmapped.map((u) => `${u.label}: the ${cfg.label} value "${u.value}" ${u.reason}, so it was left empty.`);
  let overridden = [];
  if (localFields) {
    overridden = Object.keys(localFields).filter((k) => EDITABLE_FIELDS.includes(k) && localFields[k] !== record[k]);
    for (const k of overridden) { record[k] = localFields[k]; sources[k] = "local"; }
    if (overridden.length) notices.push(`Shows changes saved in this app on ${local.updatedAt.slice(0, 10)} that aren't in Fabric yet (${labels(overridden)}).`);
  }
  logMapping({ tool: "open_investigation_panel", id, from: "fabric", format: fabric.format, repaired: fabric.repaired, fabric: Object.keys(fabric.record),
    unmapped: fabric.unmapped.map((u) => `${u.field}: ${u.reason}`), savedInApp: overridden });
  return { record, source: { kind: "fabric", label: cfg.label }, sources, notices };
}

const handlers = {
  async open_investigation_panel(args, ctx) {
    const { investigationId, chatContext, ...prefill } = args;
    if (investigationId) {
      const id = String(investigationId).trim();
      if (!INVESTIGATION_ID_RE.test(id)) return toolError(`"${id.slice(0, 40)}" is not a valid quality event number.`);
      const loaded = await loadExisting(id, ctx);
      if (loaded.error) return toolError(loaded.error);
      const draft = createDraft({ investigationId: id, origin: loaded.source.kind, fields: loaded.record, sources: loaded.sources });
      return {
        content: text(
          `Opened quality event ${id} from the ${loaded.source.label} in the side panel (draftId ${draft.draftId}). ` +
          summarize({ [ID_FIELD]: id, ...loaded.record }) + (loaded.notices.length ? ` Notes: ${loaded.notices.join(" ")}` : "")
        ),
        structuredContent: panelPayload(draft, { mode: "edit", source: loaded.source, notices: loaded.notices }),
      };
    }

    const { clean: fromModel, errors: dropped } = validateEvent(prefill, { partial: true }); // drops invalid drop-down guesses
    const fromChat = typeof chatContext === "string" ? extractFromText(chatContext).fields : {};
    const filled = { ...fromChat, ...fromModel };
    const draft = createDraft({
      origin: "new",
      fields: { Status: "Initiate", ...filled },
      sources: { ...sourcesFor(filled, "chat"), Status: "new" },
    });
    logMapping({ tool: "open_investigation_panel", draftId: draft.draftId, from: "chat", model: Object.keys(fromModel),
      extractor: Object.keys(fromChat).filter((k) => !(k in fromModel)), dropped });
    const keys = Object.keys(filled);
    const missing = missingRequired(draft.fields);
    return {
      content: text(
        `Opened a new quality event form in the side panel (draftId ${draft.draftId}). ` +
        (keys.length ? `Filled from the conversation: ${labels(keys)}. ` : "No details from the conversation yet. ") +
        `Still empty: ${labels(emptyOriginatorFields(draft.fields)) || "none"}. ` +
        (missing.length ? `Required before saving: ${labels(missing)}. ` : "") +
        `When the user gives more details in chat, call update_investigation_draft with draftId ${draft.draftId}. ` +
        "Nothing is saved until the user presses Save."
      ),
      structuredContent: panelPayload(draft, {
        mode: "new",
        source: { kind: keys.length ? "chat" : "new", label: "the conversation" },
        notices: [],
      }),
    };
  },

  async update_investigation_draft(args) {
    const { draftId, chatContext, onlyEmpty = false, ...explicit } = args;
    if (!DRAFT_ID_RE.test(draftId || "")) return toolError("draftId is required (for example D-1a2b3c4d5e6f7a8b). Open a panel with open_investigation_panel first.");
    if (!getDraft(draftId)) return toolError(`Draft ${draftId} was not found or has expired. Call open_investigation_panel to open a new form.`);
    const { clean: fromModel, errors: dropped } = validateEvent(explicit, { partial: true });
    const fromChat = typeof chatContext === "string" ? extractFromText(chatContext).fields : {};
    for (const k of Object.keys(fromModel)) delete fromChat[k];
    // Inferred values only fill gaps (description and containment gain new sentences); explicit values follow the latest message.
    const a = updateDraft(draftId, fromChat, "chat", { onlyEmpty: onlyEmpty ? true : INFERRED_FIELDS, appendTo: onlyEmpty ? [] : APPEND_FIELDS });
    const b = updateDraft(draftId, fromModel, "chat", { onlyEmpty: Boolean(onlyEmpty) });
    const changed = [...new Set([...a.changed, ...b.changed])];
    const draft = b.draft;
    logMapping({ tool: "update_investigation_draft", draftId, onlyEmpty: Boolean(onlyEmpty), model: Object.keys(fromModel),
      extractor: Object.keys(fromChat), dropped, changed });
    const stillEmpty = labels(emptyOriginatorFields(draft.fields)) || "none";
    return {
      content: text(changed.length
        ? `Updated the open quality event form: ${labels(changed)}. The side panel shows the changes; the user saves from the panel. Still empty: ${stillEmpty}.`
        : `No new details for the open quality event form (draftId ${draftId}). Still empty: ${stillEmpty}.`),
      structuredContent: { draftId, version: draft.version, changed, investigation: draft.fields },
    };
  },

  async investigation_draft_sync(args) {
    const { draftId, sinceVersion = 0, edits, markAutoOpened: mark } = args;
    if (!DRAFT_ID_RE.test(draftId || "")) return toolError("draftId is required.");
    if (!getDraft(draftId)) return toolError(`Draft ${draftId} was not found or has expired.`);
    if (edits && typeof edits === "object") {
      const { clean } = validateEvent(edits, { partial: true });
      for (const [k, v] of Object.entries(edits)) if (v === "" && EDITABLE_FIELDS.includes(k)) clean[k] = ""; // user cleared a field
      updateDraft(draftId, clean, "user");
    }
    if (mark) markAutoOpened(draftId);
    const changes = changesSince(draftId, Number(sinceVersion) || 0);
    return { content: text(`Draft ${draftId} is at version ${changes.version}.`), structuredContent: changes };
  },

  async save_investigation(args) {
    const { investigationId, draftId, ...fields } = args;
    const draft = draftId && DRAFT_ID_RE.test(draftId) ? getDraft(draftId) : null;
    const { errors, clean } = validateEvent(fields, { partial: Boolean(investigationId) });
    if (errors.length) return toolError(`Not saved. ${errors.join("; ")}.`);
    // A record loaded from Fabric is saved into this app's store under its EVT number (the data agent is read-only).
    const upsert = Boolean(investigationId && draft && draft.investigationId === investigationId && draft.origin === "fabric");
    const result = await saveInvestigation(clean, investigationId, { upsert, origin: upsert ? "fabric" : "app" });
    if (!result) return toolError(`Quality event ${investigationId} was not found.`);
    const { record, created } = result;
    if (draft) linkDraft(draftId, record[ID_FIELD]);
    return {
      content: text(`${created ? "Created" : "Updated"} quality event ${summarize(record)}` +
        (record.origin === "fabric" ? ". Saved in this app's store; the Fabric data agent is read-only." : ". It is saved in this app, not in Agile PQM.")),
      structuredContent: { saved: true, created, investigation: record },
    };
  },

  async list_investigations(args) {
    const items = await listInvestigations(args);
    return {
      content: text(items.length ? items.map(summarize).join("\n") : "No quality events saved in this app match."),
      structuredContent: { count: items.length, investigations: items },
    };
  },
};

// ---------------------------------------------------------------- JSON-RPC
// The widget is a static template: the form sections and the field catalogue are inlined when it is served.
async function readWidget() {
  const html = await readFile(WIDGET_FILE, "utf8");
  return html
    .replace("<!--__FORM__-->", renderFormSections())
    .replace("/*__SCHEMA__*/ null", JSON.stringify(panelSchema()).replace(/</g, "\\u003c"));
}

async function handleRpc(msg, ctx = {}) {
  const { id, method, params = {} } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      return ok({
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [WIDGET_MIME] } },
        },
        serverInfo: SERVER_INFO,
        instructions:
          "Quality events (Agile PQM EVT records): open the side panel with open_investigation_panel to capture a new event or open an " +
          "existing one by number (read from the Fabric data agent); while it is open, put new chat details into it with update_investigation_draft.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const handler = handlers[params.name];
      if (!handler) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        return ok(await handler(params.arguments ?? {}, ctx));
      } catch (err) {
        console.error(err);
        return ok(toolError(`Tool failed: ${err.message}`));
      }
    }
    case "resources/list":
      return ok({
        resources: [{
          uri: WIDGET_URI,
          name: "investigation_panel",
          title: "Quality event panel",
          description: "Side-panel form for capturing and reviewing a quality event (Agile PQM EVT record).",
          mimeType: WIDGET_MIME,
        }],
      });
    case "resources/templates/list":
      return ok({ resourceTemplates: [] });
    case "resources/read": {
      if (params.uri !== WIDGET_URI) return fail(-32002, `Resource not found: ${params.uri}`);
      return ok({
        contents: [{
          uri: WIDGET_URI,
          mimeType: WIDGET_MIME,
          text: await readWidget(),
          _meta: {
            ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
            "openai/widgetDescription": "Quality event form (Agile PQM EVT record).",
            "openai/widgetPrefersBorder": true,
          },
        }],
      });
    }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------- HTTP
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);

function cors(req, res) {
  const origin = req.headers.origin;
  // Copilot renders widgets on {sha256-of-mcp-domain}.widget-renderer.usercontent.microsoft.com.
  const allowed =
    !origin ||
    ALLOWED_ORIGINS.length === 0 ||
    ALLOWED_ORIGINS.includes(origin) ||
    /\.widget-renderer\.usercontent\.microsoft\.com$/.test(new URL(origin).hostname);
  if (origin && allowed) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new Error("Body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

let mockFabric = null;

export function createServer() {
  return http.createServer(async (req, res) => {
    cors(req, res);
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") return send(res, 204);
    if (DEV_HARNESS && req.method === "GET" && url.pathname === "/dev") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(await readFile(path.join(import.meta.dirname, "..", "dev", "host.html")));
    }
    if (DEV_HARNESS && req.method === "GET" && url.pathname === "/dev/config") {
      // Tells the mock host where "open investigation" reads from (no secrets).
      const f = fabricConfig();
      return send(res, 200, { fabric: f && { label: f.label, url: f.url, auth: f.auth, mock: f.url.endsWith("/dev/fabric/mcp") } });
    }
    if (DEV_HARNESS && url.pathname === "/dev/fabric/mcp") {
      mockFabric ||= (await import("../dev/mock-fabric-data-agent.mjs")).createMockFabricHandler();
      return mockFabric(req, res);
    }
    if (!DEV_HARNESS && (url.pathname === "/dev" || url.pathname.startsWith("/dev/"))) {
      return send(res, 404, { error: "The mock Copilot host is only served in dev mode: run `npm run dev` (mock Fabric) or `npm run dev:env` (settings from env/server.env)." });
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return send(res, 200, { status: "ok", server: SERVER_INFO, mcp: "/mcp" });
    }
    if (url.pathname !== "/mcp") return send(res, 404, { error: "Not found" });
    if (req.method === "GET") return send(res, 405, { error: "SSE stream not offered; use POST." });
    if (req.method === "DELETE") return send(res, 200, {});
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });

    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    const batch = Array.isArray(payload) ? payload : [payload];
    const requests = batch.filter((m) => m && m.method && m.id !== undefined && m.id !== null);
    if (requests.length === 0) return send(res, 202); // notifications / responses only
    // The caller's bearer token (Entra SSO) is passed through for the Fabric on-behalf-of exchange; never logged.
    const ctx = { authorization: req.headers.authorization };
    const results = await Promise.all(requests.map((m) => handleRpc(m, ctx)));
    return send(res, 200, Array.isArray(payload) ? results : results[0]);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (DEV_HARNESS && !process.env.FABRIC_DATA_AGENT_MCP_URL) {
    process.env.FABRIC_DATA_AGENT_MCP_URL = `http://localhost:${PORT}/dev/fabric/mcp`;
    process.env.FABRIC_AUTH = "none";
    process.env.FABRIC_DATA_AGENT_LABEL = "Fabric data agent (local mock)";
  }
  createServer().listen(PORT, () => {
    const fabric = fabricConfig();
    console.log(`Quality Investigations MCP server on http://localhost:${PORT}/mcp`);
    console.log(`Open quality event reads from: ${fabric ? `${fabric.label} at ${fabric.url} (auth: ${fabric.auth})` : "this app's store (FABRIC_DATA_AGENT_MCP_URL not set)"}`);
    if (DEV_HARNESS) {
      console.log(`Mock Copilot host (dev only): http://localhost:${PORT}/dev`);
      if (fabric?.auth === "obo") {
        console.warn("Warning: FABRIC_AUTH=obo needs the signed-in Copilot user's token, which the mock host doesn't send, so opening " +
          "investigations will fail here. For local testing set FABRIC_AUTH=azcli in env/server.env and run az login.");
      }
    } else {
      console.log("Mock Copilot host is off. Use npm run dev (mock Fabric) or npm run dev:env (env/server.env) for http://localhost:" + PORT + "/dev");
    }
  });
}
