import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  parseDataAgentAnswer, mapRow, parseSse, buildQuestion, askDataAgent, fabricConfig, describeDataAgent, interpretAnswer,
} from "../server/fabric.mjs";
import { COLUMNS, parseDate, normalizeValue, validateEvent } from "../server/schema.mjs";
import { startMockFabricServer, createMockFabricHandler } from "../dev/mock-fabric-data-agent.mjs";

const run = promisify(execFile);
const root = path.join(import.meta.dirname, "..");
// The record exactly as the Fabric data agent returned it.
const SAMPLE_TEXT = readFileSync(path.join(root, "dev", "fixtures", "EVT00017905.json"), "utf8");
const SAMPLE = JSON.parse(SAMPLE_TEXT);

test("the data agent's quality event JSON maps completely: every column, Agile dates, 'QC Lab', read-only workflow fields", () => {
  assert.deepEqual(Object.keys(SAMPLE), COLUMNS, "schema columns = the data agent's columns, in its order");
  const r = interpretAnswer("EVT00017905", { text: "```json\n" + SAMPLE_TEXT + "\n```" });
  assert.equal(r.format, "json");
  assert.deepEqual(r.unmapped, []);
  const nonEmpty = Object.entries(SAMPLE).filter(([k, v]) => k !== "Number" && v !== "").map(([k]) => k);
  assert.deepEqual(Object.keys(r.record).sort(), nonEmpty.sort(), "every non-empty value is kept");
  assert.equal(r.record.EventSource, "Plant");
  assert.equal(r.record.WhereEventOccurredEventDetail, "QC Labs");         // "QC Lab"
  assert.equal(r.record.DateOfDiscoveryEventDetail, "2023-06-20");         // "20-JUN-23"
  assert.equal(r.record.InvestigationEndDate, "2023-07-31");               // "31-JUL-23"
  assert.equal(r.record.FinalCompleteDate, "2023-08-02 00:08:26");         // "02-AUG-2023 00:08:26"
  assert.equal(r.record.ClassificationLevelEventClassification, "Annotation");
  assert.equal(r.record.RegulatoryProfileEventClassification, "Dietary Supplement");
  assert.equal(r.record.AssociatedCaPaEventClassification, "No");
  assert.equal(r.record.CostOfPoorQualityEventClassification, "65.5");
  assert.equal(r.record.BusinessImpactEventClassification, "A");
  assert.equal(r.record.Num_of_extns, "0");
  assert.equal(r.record.Status, "Closed");
  // the same JSON without a code fence, wrapped in prose
  assert.equal(interpretAnswer("EVT00017905", { text: "Here you go: " + SAMPLE_TEXT + " Anything else?" }).record.Causes, "Environment");
});

test("Field|Value tables and key-value lines with shortened column names; Agile value variants", () => {
  let p = parseDataAgentAnswer("| Field | Value |\n|---|---|\n| Number | EVT1 |\n| EventSource | Audit – Internal |\n| AssociatedCaPaEventClassification | Y |\n| WhereEventOccurredEventDetail | Receiving |");
  assert.equal(p.format, "table");
  assert.deepEqual(mapRow(p.rows[0]).record, { Number: "EVT1", EventSource: "Audit-Internal", AssociatedCaPaEventClassification: "Yes", WhereEventOccurredEventDetail: "Incoming" });

  p = parseDataAgentAnswer("Quality event EVT2:\n- **ReportingSite**: York_1004\n- **Description**: Torn cartons\n- **Classification Level**: low\n- **Disposition**: accept");
  assert.equal(p.format, "key-value");
  assert.deepEqual(mapRow(p.rows[0]).record, {
    ReportingSiteEventDetail: "York_1004", DescriptionEventDetail: "Torn cartons", ClassificationLevelEventClassification: "Low",
    DispositionAffectedItems: "Accept – Investigation Confirmed in Spec",
  });
});

test("exact column beats alias; values outside the lists and unreadable dates are reported, not guessed", () => {
  assert.equal(mapRow({ notFound: true }).notFound, true);
  const { record, unmapped } = mapRow({ Description: "short", DescriptionEventDetail: "exact", ClassificationLevelEventClassification: "Critical", InvestigationStartDate: "sometime" });
  assert.equal(record.DescriptionEventDetail, "exact");
  assert.deepEqual(unmapped.map((u) => [u.label, u.value, u.reason]), [
    ["Classification Level", "Critical", "isn't a drop-down option"],
    ["Investigation Start Date", "sometime", "isn't a date the panel can read"],
  ]);
});

test("dates, validation and the NOMATERIAL rule", () => {
  assert.deepEqual(parseDate("20-JUN-23"), { date: "2023-06-20", time: null });
  assert.deepEqual(parseDate("02-AUG-2023 00:08:26"), { date: "2023-08-02", time: "00:08:26" });
  assert.equal(parseDate("31-FEB-23"), null);
  assert.deepEqual(normalizeValue("DateSubmitted", "31-FEB-23"), { value: "31-FEB-23" }, "read-only dates are shown as given");
  let v = validateEvent({ EventSource: "Plant", WhereEventOccurredEventDetail: "QC Labs", DescriptionEventDetail: "d", ContainmentActionEventDetail: "c", ItemNumberAffectedItems: "30012345" });
  assert.deepEqual(v.errors, ["Lot Number is required (or set Item Number to NOMATERIAL)"]);
  v = validateEvent({ EventSource: "Plant", WhereEventOccurredEventDetail: "QC Labs", DescriptionEventDetail: "d", ContainmentActionEventDetail: "c", ItemNumberAffectedItems: "nomaterial" });
  assert.deepEqual(v.errors, []);
  v = validateEvent({ EventSource: "Factory", Status: "Closed", DateOriginated: "2026-01-01", CostOfPoorQualityEventClassification: "lots" }, { partial: true });
  assert.match(v.errors.join(" "), /Event Source isn't one of/);
  assert.match(v.errors.join(" "), /Cost of Poor Quality must be a number/);
  assert.equal(v.clean.Status, undefined, "Status and workflow dates belong to Agile PQM");
});

test("SSE parsing and the question asks for exactly the quality event columns", () => {
  assert.deepEqual(parseSse('event: message\ndata: {"id":1,"result":{}}\n\n: ping\n\n'), [{ id: 1, result: {} }]);
  const q = buildQuestion("EVT00017905");
  assert.match(q, /Number is exactly "EVT00017905"/);
  assert.match(q, /single JSON object/);
  assert.match(q, /these keys: Number, EventSource, ReportingSiteEventDetail, DescriptionEventDetail, Status,/);
  assert.match(q, /Impact_to_qms/);
  assert.equal(buildQuestion("A1", { questionTemplate: "Show {id}" }), "Show A1");
});

test("MCP client handshake against the mock data agent (session id, SSE, tool discovery)", async () => {
  const { server, url } = await startMockFabricServer();
  try {
    const cfg = fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: url, FABRIC_AUTH: "none" });
    const answer = await askDataAgent("Show EVT00018112", {}, cfg);
    assert.match(answer.text, /L2611-07A/);
  } finally { server.close(); }
});
test("auth modes fail clearly without credentials", async () => {
  await assert.rejects(askDataAgent("q", {}, fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: "http://x", FABRIC_AUTH: "obo" })), /no signed-in user token/);
  await assert.rejects(askDataAgent("q", {}, fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: "http://x", FABRIC_AUTH: "client_credentials" })), /FABRIC_TENANT_ID/);
  await assert.rejects(askDataAgent("q", {}, fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: "http://x", FABRIC_AUTH: "static" })), /FABRIC_ACCESS_TOKEN/);
});
test("azcli auth: token from the Azure CLI, sent as a bearer token, cached; clear error when not signed in",
  { skip: process.platform === "win32" && "uses a POSIX shell script as a stand-in for az" }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qi-az-"));
    const calls = path.join(dir, "calls.log");
    const fakeAz = (body) => { writeFileSync(path.join(dir, "az"), `#!/bin/sh\necho "$@" >> "${calls}"\n${body}\n`, { mode: 0o755 }); };
    const seen = [];
    const mock = createMockFabricHandler({ delayMs: 0 });
    const server = http.createServer((req, res) => { seen.push(req.headers.authorization); mock(req, res); });
    await new Promise((r) => server.listen(0, r));
    const savedPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
    try {
      const cfg = fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp`, FABRIC_AUTH: "azcli", FABRIC_TENANT_ID: "contoso.onmicrosoft.com" });
      fakeAz(`echo "ERROR: Please run 'az login' to setup account." >&2; exit 1`);
      await assert.rejects(askDataAgent("q", {}, cfg), /Run az login --tenant contoso\.onmicrosoft\.com and try again/);

      const expires = Math.floor(Date.now() / 1000) + 3600;
      fakeAz(`echo '{"accessToken":"fake-az-token","expires_on":${expires},"tokenType":"Bearer"}'`);
      await askDataAgent("Show EVT00017905", {}, cfg);
      await askDataAgent("Show EVT00018112", {}, cfg);
      assert.ok(seen.length > 0 && seen.every((h) => h === "Bearer fake-az-token"));
      const log = readFileSync(calls, "utf8").trim().split("\n");
      assert.equal(log.length, 2, "one failed call + one successful call; the token is then cached");
      assert.match(log[1], /^account get-access-token --resource https:\/\/api\.fabric\.microsoft\.com --output json --tenant contoso\.onmicrosoft\.com$/);

      await assert.rejects(askDataAgent("q", {}, fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: "http://x", FABRIC_AUTH: "azcli", FABRIC_TENANT_ID: "a;rm -rf" })), /FABRIC_TENANT_ID must be/);
    } finally {
      process.env.PATH = savedPath;
      server.close();
    }
  });

test("describeDataAgent lists the tool; interpretAnswer maps one answer without asking twice", async () => {
  const { server, url } = await startMockFabricServer();
  try {
    const cfg = fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: url, FABRIC_AUTH: "none" });
    const info = await describeDataAgent({}, cfg);
    assert.equal(info.tool.name, "QualityInvestigationsDataAgent");
    assert.equal(info.tool.arg, "userQuestion");
    const answer = await askDataAgent(buildQuestion("EVT00018112"), {}, cfg);
    assert.deepEqual(answer.tool, { name: "QualityInvestigationsDataAgent", arg: "userQuestion" });
    const r = interpretAnswer("EVT00018112", answer);
    assert.equal(r.format, "table");
    assert.equal(r.record.LotNumberAffectedItems, "L2611-07A");
    assert.equal(interpretAnswer("EVT00099999", answer).notFound, true); // a different record is never shown
    await assert.rejects(describeDataAgent({}, fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: url, FABRIC_AUTH: "none", FABRIC_DATA_AGENT_TOOL: "Nope" })), /isn't listed/);
  } finally { server.close(); }
});

test("npm run fabric:check script: connection, a mapped record with a notice, not found, missing settings", async () => {
  const { server, url } = await startMockFabricServer();
  const script = path.join(root, "scripts", "fabric-check.mjs");
  const env = { ...process.env, FABRIC_DATA_AGENT_MCP_URL: url, FABRIC_AUTH: "none" };
  try {
    let r = await run(process.execPath, [script], { env });
    assert.match(r.stdout, /Tool:\s+QualityInvestigationsDataAgent\s+\(question argument: userQuestion\)/);
    assert.match(r.stdout, /Connection works/);

    r = await run(process.execPath, [script, "EVT00018240"], { env });
    assert.match(r.stdout, /Parsed as: key-value/);
    assert.match(r.stdout, /Affected items\n\s+Item Number\s+RM-77810\n\s+Lot Number\s+R-5512/);
    assert.match(r.stdout, /Where Event Occurred\s+Incoming/);
    assert.match(r.stdout, /⚠ Classification Level: "Critical" isn't a drop-down option/);
    assert.match(r.stdout, /✔ EVT00018240 maps onto the form/);

    r = await run(process.execPath, [script, "EVT00017905"], { env });
    // Counts come from the fixture and the schema, so adding a column only means editing schema.mjs and the fixture.
    const filled = Object.entries(SAMPLE).filter(([k, v]) => k !== "Number" && v !== "").length;
    assert.match(r.stdout, new RegExp(`${filled} of ${COLUMNS.length - 1} fields filled`));

    await assert.rejects(run(process.execPath, [script, "EVT00099999"], { env }), (err) => err.code === 2 && /Not found/.test(err.stdout));
    // --mock needs no settings: it starts the mock data agent itself, and maps the same record the same way.
    const viaMock = await run(process.execPath, [script, "--mock", "EVT00017905"], { env: { ...process.env, FABRIC_DATA_AGENT_MCP_URL: "" } });
    assert.match(viaMock.stdout, /local mock/);
    const section3 = (out) => out.slice(out.indexOf("3. What the side panel would show"), out.indexOf("✔"));
    assert.equal(section3(viaMock.stdout), section3(r.stdout));
    await assert.rejects(run(process.execPath, [script], { env: { ...process.env, FABRIC_DATA_AGENT_MCP_URL: "" } }),
      (err) => err.code === 1 && /FABRIC_DATA_AGENT_MCP_URL isn't set/.test(err.stdout));
    await assert.rejects(run(process.execPath, [script], { env: { ...env, FABRIC_AUTH: "obo" } }),
      (err) => err.code === 1 && /FABRIC_AUTH=azcli/.test(err.stdout));
  } finally { server.close(); }
});
