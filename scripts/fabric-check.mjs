// Checks your Fabric data agent connection without Copilot or the panel, using the same code the server uses.
//
//   npm run fabric:check                         sign in, connect and show the data agent's tool
//   npm run fabric:check -- EVT00017905          look one quality event up: the raw answer and what the form would show
//   npm run fabric:check -- --ask "List 5 quality event numbers"     ask anything, to see how the agent answers
//   npm run fabric:check:mock -- EVT00017905     the same check against the local mock data agent (no settings, no sign-in),
//                                                to compare its mapping with your real data agent's
//   npm run fabric:check -- EVT00017905 --save   also save the exact MCP result to dev/fixtures/real/EVT00017905.json
//                                                (--save=<file> for another path), for npm run fabric:diagnose and npm test
//
// When the answer doesn't map, it prints a step-by-step diagnosis (scripts/fabric-diagnose.mjs).
//
// Settings come from env/server.env (the npm script passes --env-file). Tokens are never printed.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  fabricConfig, describeDataAgent, askDataAgent, buildQuestion, interpretAnswer, INVESTIGATION_ID_RE, REPAIR_LABELS,
} from "../server/fabric.mjs";
import { FIELDS, SECTIONS } from "../server/schema.mjs";
import { diagnoseAnswer } from "./fabric-diagnose.mjs";

const argv = process.argv.slice(2);
const saveArg = argv.find((a) => a === "--save" || a.startsWith("--save="));
const args = argv.filter((a) => a !== saveArg);
const useMock = args.includes("--mock");
const askIndex = args.indexOf("--ask");
const freeQuestion = askIndex >= 0 ? args.slice(askIndex + 1).join(" ").trim() : null;
const id = askIndex >= 0 ? null : args.find((a) => !a.startsWith("-")) || null;
const MAX_RAW = 4000;

const out = (s = "") => console.log(s);
const indent = (text, pad = "    ") => String(text).split(/\r?\n/).map((l) => pad + l).join("\n");
const seconds = (t0) => ((Date.now() - t0) / 1000).toFixed(1) + " s";

function hint(message) {
  if (/access denied/.test(message)) {
    return "The signed-in identity needs access to the data agent (shared with you, or a workspace role) and read access to its data sources.\n" +
      "With FABRIC_AUTH=azcli, check `az account show` is the right account and tenant (set FABRIC_TENANT_ID if you use several).";
  }
  if (/could not connect/.test(message)) return "Check FABRIC_DATA_AGENT_MCP_URL (Fabric > data agent > Settings > Model Context Protocol) and any proxy.";
  if (/lists no tools|HTTP 404/.test(message)) return "Publish the data agent in Fabric, then copy its MCP server URL again.";
  if (/no answer within/.test(message)) return "Data agents can be slow on the first question. Raise FABRIC_TIMEOUT_MS (e.g. 120000) and try again.";
  if (/no signed-in user token/.test(message)) return "Locally there is no Copilot user token. Set FABRIC_AUTH=azcli in env/server.env and run az login.";
  return null;
}

function fail(err) {
  out(`\n✖ ${err.message}`);
  const h = hint(err.message);
  if (h) out(indent(h, "  "));
  process.exit(1);
}

// --mock: start the local mock data agent in this process and check against it instead of env/server.env.
const mock = useMock ? await (await import("../dev/mock-fabric-data-agent.mjs")).startMockFabricServer() : null;
if (mock) mock.server.unref();
const cfg = mock
  ? fabricConfig({ FABRIC_DATA_AGENT_MCP_URL: mock.url, FABRIC_AUTH: "none", FABRIC_DATA_AGENT_LABEL: "Fabric data agent (local mock)" })
  : fabricConfig();
if (!cfg) {
  out("FABRIC_DATA_AGENT_MCP_URL isn't set.");
  out("Copy env/server.env.example to env/server.env, set FABRIC_DATA_AGENT_MCP_URL and FABRIC_AUTH=azcli, run az login, then try again.");
  process.exit(1);
}
if (id && !INVESTIGATION_ID_RE.test(id)) {
  out(`"${id}" isn't a valid quality event number (letters, digits and . _ - / only, 2-64 characters).`);
  process.exit(1);
}

out(mock ? "Fabric data agent check (local mock: dev/mock-fabric-data-agent.mjs)" : "Fabric data agent check");
out(`  URL:  ${cfg.url}`);
out(`  Auth: ${cfg.auth}${cfg.auth === "azcli" && cfg.tenantId ? ` (tenant ${cfg.tenantId})` : ""}`);
out();

try {
  let t0 = Date.now();
  process.stdout.write("1. Sign in, connect and list the tool … ");
  const info = await describeDataAgent({}, cfg);
  out(`OK (${seconds(t0)})`);
  if (info.serverInfo?.name) out(`   Server:   ${info.serverInfo.name}${info.serverInfo.version ? ` ${info.serverInfo.version}` : ""}`);
  out(`   Tool:     ${info.tool.name}  (question argument: ${info.tool.arg})`);
  if (info.tool.allTools.length > 1) out(`   Also listed: ${info.tool.allTools.filter((n) => n !== info.tool.name).join(", ")} (set FABRIC_DATA_AGENT_TOOL to pick another)`);

  if (!id && !freeQuestion) {
    out("\nConnection works. Next: npm run fabric:check -- <a quality event number, e.g. EVT00017905>");
    process.exit(0);
  }

  const question = freeQuestion || buildQuestion(id, cfg);
  out(`\n2. Ask the data agent${id ? ` for ${id}` : ""} …`);
  out("   Question sent:");
  out(indent(question, "     "));
  t0 = Date.now();
  const answer = await askDataAgent(question, {}, cfg);
  out(`   Answered in ${seconds(t0)}. Raw answer${answer.text.length > MAX_RAW ? ` (first ${MAX_RAW} characters)` : ""}:`);
  out(indent(answer.text.slice(0, MAX_RAW) || "(empty)", "     "));
  if (answer.structured) {
    const keys = Object.keys(answer.structured || {});
    out(`   (also sent structuredContent: ${keys.slice(0, 6).join(", ") || "empty"}${keys.length > 6 ? ", …" : ""}; the panel uses it only if it holds the record)`);
  }

  if (!id) process.exit(0);

  if (saveArg) {
    const file = saveArg.includes("=") ? saveArg.slice(saveArg.indexOf("=") + 1) : path.join(import.meta.dirname, "..", "dev", "fixtures", "real", `${id}.json`);
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    writeFileSync(file, JSON.stringify({ investigationId: id, savedAt: new Date().toISOString(), question, tool: answer.tool, result: answer.raw }, null, 2) + "\n");
    out(`   Saved the exact MCP result to ${path.relative(process.cwd(), path.resolve(file)) || file}`);
    out("   It holds your data: keep it out of shared repositories if it's confidential.");
  }

  out("\n3. What the side panel would show");
  const r = interpretAnswer(id, answer);
  if (r.notFound || r.unparsed) {
    out(r.notFound
      ? `   ✖ Not found: the answer has no record for ${id}.`
      : "   ✖ The answer isn't a record the panel can read (no JSON object, table or Key: value lines with known columns).");
    out("\n4. Why, step by step (npm run fabric:diagnose)\n");
    out(indent(diagnoseAnswer(id, answer).lines.join("\n"), "   "));
    if (!saveArg) out(`\n   To keep this answer for npm run fabric:diagnose and npm test: npm run fabric:check -- ${id} --save`);
    process.exit(2);
  }
  out(`   Parsed as: ${r.format}${r.repaired?.length ? ` (after repairing ${r.repaired.map((k) => REPAIR_LABELS[k]).join("; ")})` : ""}`);
  const width = Math.max(...FIELDS.map((x) => x.label.length));
  for (const sec of SECTIONS) {
    out(`\n   ${sec.title}`);
    for (const x of FIELDS.filter((f) => f.section === sec.id)) {
      const value = r.record[x.key];
      out(`     ${x.label.padEnd(width)}  ${value ? String(value).replace(/\s+/g, " ").slice(0, 90) : "—"}`);
    }
  }
  out();
  for (const u of r.unmapped) out(`   ⚠ ${u.label}: "${u.value}" ${u.reason}, so the panel leaves it empty and says so.`);
  const filled = FIELDS.filter((x) => r.record[x.key]).length;
  out(`   ${filled} of ${FIELDS.length} fields filled.`);
  if (r.repaired?.length) out("   The data agent's JSON needed repairs; details: npm run fabric:diagnose (save the answer with --save first).");
  out(`\n✔ ${id} maps onto the form. Open it at http://localhost:${process.env.PORT || 3000}/dev after npm run ${mock ? "dev" : "dev:env"}.`);
  process.exit(0); // don't wait for keep-alive connections to time out
} catch (err) {
  fail(err);
}
