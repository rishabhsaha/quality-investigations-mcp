// Local stand-in for a published Microsoft Fabric data agent's MCP endpoint, for development and tests only.
// Real endpoint: https://api.fabric.microsoft.com/v1/mcp/workspaces/{WorkspaceId}/dataagents/{DataAgentId}/agent
//
// It behaves like the real one where the client depends on it: MCP over Streamable HTTP with SSE responses,
// a session id issued by initialize, ONE tool whose string argument is the question, and natural-language
// answers. Records use the Agile PQM quality event columns (Number, EventSource, ReportingSiteEventDetail, ...).
// To exercise the parser they come back in the three shapes data agents produce:
//   EVT00017905  a ```json block (the record as the real data agent returned it)
//   EVT00018112  a "Field | Value" markdown table, Agile-style values ("Y", "QC Lab"-like variants)
//   EVT00018240  "Key: value" lines with shortened column names and a value outside the drop-down list
// Like the real data agent (as reported for Fabric data agents' MCP results), structuredContent carries only citation
// metadata ({ deepLinkUrl, artifactName }) and the answer is in the text block.
// Tests can replace the answer: createMockFabricHandler({ answer: (question) => ({ content: [...], structuredContent }) }).
import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const blank = (keys) => Object.fromEntries(keys.map((k) => [k, ""]));
const SAMPLE = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", "EVT00017905.json"), "utf8"));
const COLUMNS = Object.keys(SAMPLE);

const EVENTS = [
  SAMPLE,
  {
    ...blank(COLUMNS),
    Number: "EVT00018112", EventSource: "Plant", ReportingSiteEventDetail: "York_1004", SbuEventDetail: "HW - Laundry",
    Title: "Packaging NC (Underfilled 500 mL bottles, Line 3)",
    DescriptionEventDetail: "On 17-NOV-26 at approximately 0640 the Line 3 check-weigher rejected 4% of 500 mL bottles (spec ≥ 495 mL); fill heads 5 and 6 were filling low. About 800 units affected.",
    Status: "Investigate", DateOfDiscoveryEventDetail: "17-NOV-26", DateEventOccuredEventDetail: "17-NOV-26",
    ClassificationLevelEventClassification: "Medium", ItemNumberAffectedItems: "30012345", LotNumberAffectedItems: "L2611-07A",
    ItemDescriptionAffectedItems: "Liquid detergent 500 mL", ItemTypeAffectedItems: "Finished Good", QuantityOfImpactedMaterialAffectedItems: "800 units",
    DispositionAffectedItems: "Hold", DateOriginated: "17-NOV-26", DateSubmitted: "18-NOV-26",
    Originator: "Jordan Patel", QualityRepresentative: "Priya Shah",
    ContainmentActionEventDetail: "Line 3 stopped at 0650; lot L2611-07A placed on QA hold in cage B; supervisor notified at 0700.",
    WhereEventOccurredEventDetail: "Packaging", InvestigationLeadEventClassification: "Marcus Lee",
    InvestigationDueDateEventClassification: "01-JAN-27", ImpactedQmsAreaEventClassification: "Production & Process Controls",
    RegulatoryProfileEventClassification: "Non Regulated", AssociatedCaPaEventClassification: "Y", AdditionalApprovalRequiredEventClassification: "N",
    BusinessImpactEventClassification: "B", ConsumerCustomerImpactEventClassification: "A", InternalProcessImpactEventClassification: "B",
    RegulatoryImpactEventClassification: "1", CostOfPoorQualityEventClassification: "1,240.00", InvestigationStartDate: "18-NOV-26",
    Investigating_site: "York_1004", Orig_investn_due_date: "01-JAN-27", Num_of_extns: "0",
  },
  {
    ...blank(COLUMNS),
    Number: "EVT00018240", EventSource: "Supplier", ReportingSiteEventDetail: "York_1004", SbuEventDetail: "HW - VMS",
    Title: "Supplier NC (Vitamin C premix assay below spec at receipt)",
    DescriptionEventDetail: "At incoming inspection on 19-NOV-26 the supplier CoA for premix lot R-5512 showed assay 91.2% against a 95.0-105.0% specification.",
    Status: "Evaluate", DateOfDiscoveryEventDetail: "19-NOV-26", ClassificationLevelEventClassification: "Critical",
    ItemNumberAffectedItems: "RM-77810", LotNumberAffectedItems: "R-5512", QuantityOfImpactedMaterialAffectedItems: "1,200 kg",
    DateOriginated: "19-NOV-26", DateSubmitted: "20-NOV-26", Originator: "Dana Whitfield", QualityRepresentative: "Ethan Courtney",
    ContainmentActionEventDetail: "Lot R-5512 quarantined in the receiving cage; supplier notified on 19-NOV-26.",
    WhereEventOccurredEventDetail: "Receiving", RegulatoryProfileEventClassification: "Dietary Supplement", SupplierCms: "Acme Premix Co.",
  },
];

const TOOL = {
  name: "QualityInvestigationsDataAgent",
  description: "Answers questions about quality events (EVT records from Agile PQM) stored in the Quality lakehouse.",
  inputSchema: {
    type: "object",
    properties: { userQuestion: { type: "string", description: "The question to ask the data agent." } },
    required: ["userQuestion"],
  },
};

const SHORT = (k) => k.replace(/(EventDetail|EventClassification|AffectedItems)$/, "");

function answerFor(question) {
  const id = (question.match(/\bEVT\d{5,}\b/i) || question.match(/"([A-Za-z0-9._\-/]+)"/) || [])[0]?.replace(/"/g, "").toUpperCase();
  const index = EVENTS.findIndex((r) => r.Number === id);
  if (index === -1) return `I couldn't find any quality event with the Number ${id || "you gave"} in the QualityEvents table.`;
  const row = EVENTS[index];
  if (index === 0) return "```json\n" + JSON.stringify(row, null, 2) + "\n```";
  if (index === 1) {
    const cell = (v) => String(v).replace(/\|/g, "\\|");
    return `Here is quality event ${id}.\n\n| Field | Value |\n|---|---|\n` +
      Object.entries(row).map(([k, v]) => `| ${k} | ${cell(v)} |`).join("\n") + "\n\nLet me know if you need related records.";
  }
  return `Quality event ${id}:\n` + Object.entries(row).filter(([, v]) => v !== "").map(([k, v]) => `- **${SHORT(k)}**: ${v}`).join("\n");
}

const CITATION = { deepLinkUrl: "https://app.fabric.microsoft.com/", artifactName: TOOL.name }; // placeholder link

/** Returns (req, res) => Promise<void>; mount it at any path. `answer(question)` may return a tools/call result to send instead. */
export function createMockFabricHandler({ delayMs = 250, answer = null } = {}) {
  const sessions = new Set();
  const sse = (res, message) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };
  return async (req, res) => {
    if (req.method === "DELETE") { sessions.delete(req.headers["mcp-session-id"]); res.writeHead(200).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    if (!String(req.headers.accept || "").includes("text/event-stream")) {
      res.writeHead(406, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Accept must include text/event-stream" }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let msg;
    try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }

    if (msg.method === "initialize") {
      const sid = randomUUID();
      sessions.add(sid);
      res.setHeader("Mcp-Session-Id", sid);
      return sse(res, { jsonrpc: "2.0", id: msg.id, result: {
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "QualityInvestigationsDataAgent (local mock)", version: "0.0.1" },
      } });
    }
    if (!sessions.has(req.headers["mcp-session-id"])) {
      res.writeHead(400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32000, message: "Bad Request: no valid session ID" } }));
      return;
    }
    if (msg.id === undefined) { res.writeHead(202).end(); return; } // notification
    if (msg.method === "tools/list") return sse(res, { jsonrpc: "2.0", id: msg.id, result: { tools: [TOOL] } });
    if (msg.method === "tools/call") {
      const question = msg.params?.arguments?.userQuestion;
      if (msg.params?.name !== TOOL.name || typeof question !== "string") {
        return sse(res, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid tool call" } });
      }
      await new Promise((r) => setTimeout(r, delayMs)); // data agents take a moment
      const result = answer?.(question) || { content: [{ type: "text", text: answerFor(question) }], structuredContent: CITATION };
      return sse(res, { jsonrpc: "2.0", id: msg.id, result });
    }
    return sse(res, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  };
}

export function startMockFabricServer(port = 0, options = {}) {
  const handler = createMockFabricHandler({ delayMs: 0, ...options });
  const server = http.createServer((req, res) => handler(req, res));
  return new Promise((resolve) => server.listen(port, () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/mcp` })));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const port = Number(process.env.PORT || 3100);
  startMockFabricServer(port).then(({ url }) => console.log(`Mock Fabric data agent MCP server on ${url}`));
}
