// Runs the widget's real <script> against a small fake DOM and a simulated MCP Apps host that proxies
// tools/call to the real server. No browser or npm packages needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.QI_DATA_FILE = path.join(mkdtempSync(path.join(tmpdir(), "qiw-")), "data.json");
const { createServer } = await import("../server/server.mjs");
const { startMockFabricServer } = await import("../dev/mock-fabric-data-agent.mjs");

let server, url, fabric, n = 1;
before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, r));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
  fabric = await startMockFabricServer();
  process.env.FABRIC_DATA_AGENT_MCP_URL = fabric.url;
  process.env.FABRIC_AUTH = "none";
  process.env.FABRIC_DATA_AGENT_LABEL = "Fabric data agent";
});
after(() => { server.close(); fabric.server.close(); });

const mcp = async (method, params) => (await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: n++, method, params }) })).json()).result;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (v) => JSON.parse(JSON.stringify(v)); // objects from the VM sandbox have another realm's prototypes

// ---------------------------------------------------------------- fake DOM
class ClassList {
  constructor() { this.set = new Set(); }
  add(c) { this.set.add(c); } remove(c) { this.set.delete(c); } contains(c) { return this.set.has(c); }
  toggle(c, on) { (on ?? !this.set.has(c)) ? this.set.add(c) : this.set.delete(c); }
}
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.id = attrs.id; this.name = attrs.name;
    this.hidden = "hidden" in attrs; this.textContent = ""; this.classList = new ClassList();
    this._className = attrs.class || ""; this.style = { setProperty() {} }; this.listeners = {};
    this._value = ""; this.options = []; this.disabled = false; this.offsetWidth = 100; this.open = "open" in attrs;
  }
  get className() { return this._className; }
  set className(v) { this._className = v; this.classList = new ClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
  get value() { return this._value; }
  set value(v) {
    if (this.tagName === "SELECT" && !this.options.some((o) => o.value === v)) { this._value = ""; return; }
    this._value = String(v);
  }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  dispatch(t, ev = {}) { for (const fn of this.listeners[t] || []) fn({ preventDefault() {}, ...ev }); }
  focus() {} replaceChildren() { this.options = []; this._value = ""; }
  add(o) { this.options.push(o); if (this.options.length === 1) this._value = o.value; }
  click() { this.dispatch("click"); }
}
function buildDocument(html) {
  const byId = {}, elements = {};
  const body = html.slice(html.indexOf("<body"));
  for (const m of body.matchAll(/<(input|select|textarea|button|span|h1|p|form|section|div|details)\b([^>]*)>/g)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? "";
    const el = new El(m[1], attrs);
    if (attrs.id) byId[attrs.id] = el;
    if (attrs.name) elements[attrs.name] = el;
  }
  byId.form.elements = elements;
  const listeners = {};
  const documentElement = new El("html");
  documentElement.scrollWidth = 600; documentElement.scrollHeight = 900;
  return {
    getElementById: (id) => byId[id], body: new El("body"), documentElement, byId, elements,
    activeElement: null, visibilityState: "visible",
    addEventListener: (t, fn) => (listeners[t] ||= []).push(fn),
  };
}

// ---------------------------------------------------------------- simulated host
async function mountWidget({ toolName = "open_investigation_panel", args = {}, toolResult, availableDisplayModes = ["inline", "fullscreen"] } = {}) {
  toolResult ||= await mcp("tools/call", { name: toolName, arguments: args });
  const html = (await mcp("resources/read", { uri: "ui://quality-investigations/investigation-panel.html" })).contents[0].text;
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const document = buildDocument(html);
  const hostLog = [];
  const windowListeners = {};
  const intervals = [];
  const parent = {};
  const window = { parent, addEventListener: (t, fn) => (windowListeners[t] ||= []).push(fn) };
  const toView = (msg) => setTimeout(() => (windowListeners.message || []).forEach((fn) => fn({ source: parent, data: { jsonrpc: "2.0", ...msg } })), 0);
  let displayMode = "inline";
  const replies = new Map();
  parent.postMessage = (m) => { handle(m).catch(() => {}); }; // late timers may fire after the server closed
  const handle = async (m) => {
    hostLog.push(m);
    if (m.id !== undefined && !m.method && replies.has(m.id)) { replies.get(m.id)(m); return; }
    const reply = (result) => toView({ id: m.id, result });
    switch (m.method) {
      case "ui/initialize":
        return reply({ protocolVersion: "2026-01-26", hostCapabilities: { serverTools: {} },
          hostContext: { theme: "light", displayMode, availableDisplayModes, styles: { variables: { "--font-sans": "Segoe UI" } } } });
      case "ui/notifications/initialized":
        toView({ method: "ui/notifications/tool-input", params: { arguments: args } });
        toView({ method: "ui/notifications/tool-result", params: toolResult });
        return;
      case "ui/request-display-mode": displayMode = m.params.mode; return reply({ mode: displayMode });
      case "tools/call": return reply(await mcp("tools/call", m.params));
      case "ui/message": case "ui/update-model-context": return reply({});
    }
  };
  const context = vm.createContext({
    window, document, console, clearTimeout,
    // Long request-timeout timers must not keep the test process alive after the server closes.
    setTimeout: (fn, ms, ...a) => { const t = setTimeout(fn, ms, ...a); if (ms >= 4000) t.unref(); return t; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval: () => {},
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    ResizeObserver: class { observe() {} },
  });
  vm.runInContext(script, context);
  const settle = (ms = 200) => wait(ms);
  await settle(300);
  const el = (name) => document.elements[name];
  return {
    document, hostLog, settle, toolResult, el,
    draftId: toolResult.structuredContent?.draftId,
    calls: (name) => hostLog.filter((m) => m.method === "tools/call" && m.params.name === name),
    poll: async () => { intervals.at(-1)?.(); await settle(); },
    type: (name, value) => { el(name).value = value; document.byId.form.dispatch("input", { target: el(name) }); },
    tag: (name) => (document.byId["src-" + name].hidden ? null : document.byId["src-" + name].textContent),
    teardown: () => new Promise((resolve) => { replies.set(999, resolve); toView({ id: 999, method: "ui/resource-teardown", params: { reason: "test" } }); }),
  };
}

test("new event from chat: handshake, filled fields with tags, banner, Originator sections open, side pane opened once", async () => {
  const w = await mountWidget({ args: { chatContext: "We found underfilled 500 mL bottles on Line 3, lot L2611-07A, about 800 units.\nStart a new quality event." } });
  const methods = w.hostLog.map((m) => m.method);
  assert.deepEqual(methods.slice(0, 2), ["ui/initialize", "ui/notifications/initialized"]);
  assert.equal(w.el("LotNumberAffectedItems").value, "L2611-07A");
  assert.equal(w.el("Title").value, "Underfilled 500 mL bottles on Line 3");
  assert.equal(w.el("EventSource").value, "Plant");
  assert.equal(w.el("WhereEventOccurredEventDetail").value, "Packaging");
  assert.equal(w.el("Status").value, "Initiate");
  assert.equal(w.tag("LotNumberAffectedItems"), "From chat");
  assert.equal(w.tag("Status"), null);
  assert.equal(w.document.byId.statusBadge.textContent, "Initiate");
  assert.equal(w.document.byId.reviewBtn.textContent, "Check before Evaluate");
  assert.equal(w.document.byId["sec-event"].open, true);
  assert.equal(w.document.byId["sec-classification"].open, false, "QR section stays collapsed for a new event");
  assert.match(w.document.byId["count-items"].textContent, /^2 of 7 filled$/);
  assert.match(w.document.byId.banner.textContent, /Filled \d+ fields from the conversation/);
  assert.equal(w.calls("investigation_draft_sync")[0].params.arguments.sinceVersion, 0);
  assert.equal(w.hostLog.filter((m) => m.method === "ui/request-display-mode").length, 1);
  assert.ok(w.calls("investigation_draft_sync").some((c) => c.params.arguments.markAutoOpened));
  assert.ok(w.document.body.classList.contains("fixed-height"), "side pane layout scrolls inside the view");
});

test("details given in chat reach the open panel on the next poll; the user's own edits are pushed and kept", async () => {
  const w = await mountWidget({ args: {} });
  assert.equal(w.el("Title").value, "");
  w.type("Title", "Leaking pouches");
  await w.settle(900); // edit debounce
  const pushed = w.calls("investigation_draft_sync").find((c) => c.params.arguments.edits);
  assert.deepEqual(plain(pushed.params.arguments.edits), { Title: "Leaking pouches" });
  assert.equal(w.tag("Title"), null);

  await mcp("tools/call", { name: "update_investigation_draft", arguments: { draftId: w.draftId,
    chatContext: "We found leaking pouches on sealer 2, batch P-2611-22, around 300 pouches. The batch is on QA hold." } });
  await w.poll();
  assert.equal(w.el("LotNumberAffectedItems").value, "P-2611-22");
  assert.equal(w.el("ContainmentActionEventDetail").value, "The batch is on QA hold.");
  assert.equal(w.el("Title").value, "Leaking pouches");
  assert.equal(w.tag("LotNumberAffectedItems"), "From chat");
  assert.ok(w.el("LotNumberAffectedItems").classList.contains("flash"));
  assert.match(w.document.byId.status.textContent, /^Updated from chat: .*Lot Number/);

  await w.settle(1300); // model-context debounce
  const ctx = w.hostLog.filter((m) => m.method === "ui/update-model-context").at(-1);
  assert.match(ctx.params.content[0].text, new RegExp(`update_investigation_draft with draftId "${w.draftId}"`));
  assert.equal(ctx.params.structuredContent.values.LotNumberAffectedItems, "P-2611-22");
  assert.ok(ctx.params.structuredContent.emptyFields.includes("ItemNumberAffectedItems"));
  assert.ok(!ctx.params.structuredContent.emptyFields.includes("CorrectionEventClassification"), "only the Originator's fields are listed as empty");
});

test("Save validates the required fields (lot unless NOMATERIAL), then creates a LOCAL-EVT record; the next save updates it", async () => {
  const w = await mountWidget({ args: { Title: "Wrong label on carton" } });
  w.document.byId.form.dispatch("submit");
  await w.settle();
  assert.match(w.document.byId.status.textContent, /required fields/);
  assert.ok(w.el("EventSource").classList.contains("invalid"));
  assert.ok(w.el("LotNumberAffectedItems").classList.contains("invalid"));
  assert.equal(w.calls("save_investigation").length, 0);

  w.type("EventSource", "Plant");
  w.type("WhereEventOccurredEventDetail", "Packaging");
  w.type("DescriptionEventDetail", "Carton labels show the previous SKU.");
  w.type("ContainmentActionEventDetail", "Cartons segregated.");
  w.type("ItemNumberAffectedItems", "NOMATERIAL");
  w.document.byId.form.dispatch("submit");
  await w.settle(400);
  const save = w.calls("save_investigation")[0].params.arguments;
  assert.equal(save.draftId, w.draftId);
  assert.equal(save.investigationId, undefined);
  assert.equal(save.Status, undefined, "read-only columns are never sent");
  assert.match(w.document.byId.status.textContent, /^Created LOCAL-EVT-\d{4}/);
  assert.equal(w.document.byId.idBadge.hidden, false);

  w.type("QualityRepresentative", "Ethan Courtney");
  w.document.byId.form.dispatch("submit");
  await w.settle(400);
  assert.equal(w.calls("save_investigation")[1].params.arguments.investigationId, w.document.byId.idBadge.textContent);
  assert.match(w.document.byId.status.textContent, /^Saved /);
});

test("Fill from chat and Check before Evaluate ask Copilot (ui/message) about this draft", async () => {
  const w = await mountWidget({ args: { chatContext: "We found torn cartons on Line 2, lot C-1188." } });
  w.document.byId.fillBtn.click();
  await w.settle();
  let msg = w.hostLog.filter((m) => m.method === "ui/message").at(-1);
  assert.match(msg.params.content[0].text, new RegExp(`Fill in the empty fields .*\\(draft ${w.draftId}\\)`));
  w.document.byId.reviewBtn.click();
  await w.settle();
  msg = w.hostLog.filter((m) => m.method === "ui/message").at(-1);
  assert.match(msg.params.content[0].text, /against WKI0000232 §7\.1 before I submit it to Evaluate/);
  assert.match(msg.params.content[0].text, /Lot Number: C-1188; Quantity of Impacted Material: \(empty\)/);
});

test("Fabric record EVT00017905: every section filled, read-only history, badges, sections opened", async () => {
  const w = await mountWidget({ args: { investigationId: "EVT00017905" } });
  assert.equal(w.el("WhereEventOccurredEventDetail").value, "QC Labs");
  assert.equal(w.el("ClassificationLevelEventClassification").value, "Annotation");
  assert.equal(w.el("RegulatoryProfileEventClassification").value, "Dietary Supplement");
  assert.equal(w.el("DateOfDiscoveryEventDetail").value, "2023-06-20");
  assert.equal(w.el("Causes").value, "Environment");
  assert.equal(w.el("FinalCompleteDate").value, "2023-08-02 00:08:26");
  assert.equal(w.tag("Causes"), "Fabric");
  assert.equal(w.document.byId.idBadge.textContent, "EVT00017905");
  assert.equal(w.document.byId.statusBadge.textContent, "Closed");
  assert.equal(w.document.byId.classBadge.textContent, "Annotation");
  assert.equal(w.document.byId.reviewBtn.textContent, "Root cause help");
  for (const id of ["classification", "investigation", "history"]) assert.equal(w.document.byId["sec-" + id].open, true, id);
  assert.equal(w.document.byId["count-history"].textContent, "10 of 11 filled");
  assert.match(w.document.byId.banner.textContent, /Loaded from the Fabric data agent/);
  assert.equal(w.document.byId.banner.className, "banner fabric");
});

test("Fabric value outside the list: left empty with a notice", async () => {
  const w = await mountWidget({ args: { investigationId: "EVT00018240" } });
  assert.equal(w.el("WhereEventOccurredEventDetail").value, "Incoming");
  assert.equal(w.el("ClassificationLevelEventClassification").value, "");
  assert.match(w.document.byId.banner.textContent, /"Critical" isn't a drop-down option/);
});

test("a re-created view restores the latest draft and doesn't pull the user back into the side pane", async () => {
  const a = await mountWidget({ args: { chatContext: "Underfilled bottles on Line 3, lot L2611-07A." } });
  a.type("Originator", "Jordan Patel");
  await a.settle(900);
  const b = await mountWidget({ toolResult: a.toolResult, args: {} });
  assert.equal(b.el("Originator").value, "Jordan Patel");
  assert.equal(b.hostLog.filter((m) => m.method === "ui/request-display-mode").length, 0);
  assert.ok(b.document.body.classList.contains("inline-summary"));
});

test("host without fullscreen: no side-pane request, full form inline", async () => {
  const w = await mountWidget({ args: {}, availableDisplayModes: ["inline"] });
  assert.ok(!w.hostLog.some((m) => m.method === "ui/request-display-mode"));
  assert.equal(w.document.byId.panelBtn.hidden, true);
  assert.ok(!w.document.body.classList.contains("inline-summary"));
  assert.ok(!w.document.body.classList.contains("fixed-height"));
});

test("teardown flushes unsent edits to the draft before the view goes away", async () => {
  const w = await mountWidget({ args: {} });
  w.type("QuantityOfImpactedMaterialAffectedItems", "42 cartons");
  const reply = await w.teardown();
  assert.deepEqual(plain(reply.result), {});
  const draft = await mcp("tools/call", { name: "investigation_draft_sync", arguments: { draftId: w.draftId } });
  assert.equal(draft.structuredContent.fields.QuantityOfImpactedMaterialAffectedItems, "42 cartons");
});
