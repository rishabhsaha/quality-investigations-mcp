// When the real Fabric data agent's answer looks like JSON but the panel can't read it.
// Each case below is the EVT00017905 record with one defect a data agent's answer can carry, all of which look like
// ordinary JSON in a terminal. Defects with only one possible meaning are repaired and reported; the others are left
// alone, and the step-by-step diagnosis names the cause, the line, the column and the field.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { interpretAnswer, answerFromToolResult, repairJson } from "../server/fabric.mjs";
import { diagnoseAnswer, readSavedAnswer, lineCol } from "../scripts/fabric-diagnose.mjs";
import { startMockFabricServer } from "../dev/mock-fabric-data-agent.mjs";

const run = promisify(execFile);
const root = path.join(import.meta.dirname, "..");
const SAMPLE = JSON.parse(readFileSync(path.join(root, "dev", "fixtures", "EVT00017905.json"), "utf8"));
const GOOD = JSON.stringify(SAMPLE, null, 2);
const ID = "EVT00017905";
const CITATION = { deepLinkUrl: "https://app.fabric.microsoft.com/", artifactName: "QualityInvestigationsDataAgent" };
const asAgent = (text, structured = CITATION) => answerFromToolResult({ content: [{ type: "text", text }], structuredContent: structured });
const EXPECTED = interpretAnswer(ID, { text: GOOD }).record;
const squash = (v) => String(v).replace(/\s+/g, " ").trim();
const at = (text, needle) => { const { line, col } = lineCol(text, text.indexOf(needle)); return `line ${line}, column ${col}`; };

test("defects with one meaning are repaired, reported, and the record maps exactly as the clean answer does", () => {
  const cases = {
    control: [
      GOOD.replace("went above", "went\tabove"),                                       // TAB inside a value
      GOOD.replace("Maintenance ticket", "\r\nMaintenance ticket"),                    // Agile multi-line text, CR LF
      "```json\n" + GOOD.replace("went above", "went\tabove") + "\n```",                // inside a ```json block
      "Here is the record:\n" + GOOD.replace("Walton", "Walton\n") + "\nAnything else?", // prose around it
    ],
    invisible: [
      GOOD.replace(/\n {2}"/g, "\n\u00a0\u00a0\""),  // no-break spaces as indentation
      GOOD.replace('"Status"', '\u200b"Status"'),    // zero-width space
      GOOD.replace("{\n", "{\ufeff\n"),                // byte order mark inside the object
    ],
    "invalid-escape": [
      GOOD.replace(/Orig_investn_due_date/, "Orig\\_investn\\_due\\_date"), // markdown-escaped underscores in a key
      GOOD.replace("(>65%RH)", "(\\>65%RH)"),                                // \> in a value
    ],
    "trailing-comma": [GOOD.replace(/"\n}$/, '",\n}')],
    "double-encoded": [JSON.stringify(GOOD), JSON.stringify("```json\n" + GOOD + "\n```")],
  };
  for (const [code, texts] of Object.entries(cases)) {
    for (const text of texts) {
      const r = interpretAnswer(ID, asAgent(text));
      assert.ok(r.record, `${code}: should map\n${diagnoseAnswer(ID, asAgent(text)).lines.join("\n")}`);
      assert.ok(r.repaired.includes(code), `${code}: repaired ${r.repaired}`);
      // Same fields and values; a repaired tab or line break stays in its value, as the data agent wrote it.
      assert.deepEqual(Object.keys(r.record).sort(), Object.keys(EXPECTED).sort(), code);
      for (const key of Object.keys(EXPECTED)) assert.equal(squash(r.record[key]), squash(EXPECTED[key]), `${code}: ${key}`);
    }
  }
  assert.deepEqual(interpretAnswer(ID, asAgent(GOOD)).repaired, []); // a clean answer takes the strict path, unchanged
  // A repaired line break stays in the value, as the data agent meant it.
  assert.equal(interpretAnswer(ID, asAgent(cases.control[1])).record.ContainmentActionEventDetail,
    SAMPLE.ContainmentActionEventDetail.replace("Maintenance ticket", "\r\nMaintenance ticket"));
  // Repairs never touch text inside values: quotes, backslashes and unicode escapes that are valid stay as they are.
  assert.equal(repairJson('{"a": "say \\"hi\\" \\\\ \\u00e9", "b": [1, 2,]}').text, '{"a": "say \\"hi\\" \\\\ \\u00e9", "b": [1, 2]}');
});

test("structuredContent holding only citation metadata (as reported for Fabric data agents) doesn't hide the text", () => {
  const r = interpretAnswer(ID, asAgent(GOOD));
  assert.deepEqual(r.record, EXPECTED);
  assert.equal(r.format, "json");
  // A record in structuredContent is still used first.
  const structured = interpretAnswer(ID, { text: "See the record.", structured: SAMPLE });
  assert.equal(structured.format, "structured");
  assert.equal(structured.record.Title, SAMPLE.Title);
  // An explicit {notFound: true} in structuredContent counts when the text holds nothing.
  assert.equal(interpretAnswer(ID, { text: "", structured: { notFound: true } }).notFound, true);
  const d = diagnoseAnswer(ID, asAgent(GOOD));
  assert.ok(d.maps);
  assert.match(d.lines.join("\n"), /structuredContent: deepLinkUrl, artifactName: not a record \(citation metadata\), so the text is read/);
});

test("the diagnosis pinpoints a repaired character: step, line, column, field, and the repair", () => {
  const text = "```json\n" + GOOD.replace("went above", "went\tabove") + "\n```";
  const d = diagnoseAnswer(ID, asAgent(text));
  const out = d.lines.join("\n");
  assert.ok(d.maps);
  assert.match(out, new RegExp(`✖ Bad control character in string literal at ${at(text, "\tabove")}, in the value of DescriptionEventDetail`));
  assert.match(out, /went→above/);  // the TAB made visible, with a caret under it
  assert.match(out, /TAB \(U\+0009\) inside a value: 1× at \d+:\d+ \(DescriptionEventDetail\)\s+\[repaired by the server\]/);
  assert.match(out, /5\. Repairs the server makes when strict JSON fails\n\s+✔ after repairing raw line breaks or tabs inside values, it's valid JSON/);
  assert.match(out, /6\. Columns → panel fields\n\s+✔ Number "EVT00017905" matches EVT00017905\n\s+✔ 51 columns: 51 known\n\s+✔ 39 of 50 fields filled/);
  assert.match(out, /Result: ✔ EVT00017905 maps onto the panel \(39 of 50 fields, read as json, after repairing raw line breaks or tabs inside values\)/);
});

test("defects that are ambiguous aren't guessed: unreadable, with the cause, the place and the fix", () => {
  const cases = [
    ["curly-quote", GOOD.replace('"Status"', "\u201cStatus\u201d"), "\u201cStatus", /straight double quotes/],
    ["single-quote", GOOD.replace('"Causes": "Environment"', "'Causes': 'Environment'"), "'Causes'", /double quotes, null, true and false/],
    ["python", GOOD.replace('"Num_of_extns": "0"', '"Num_of_extns": None'), "None", /double quotes, null, true and false/],
    ["comment", GOOD.replace('"Status": "Closed",', '"Status": "Closed", // from Agile'), "// from", /without comments/],
    ["ellipsis", GOOD.replace(/,\n {2}"Approval_date"[\s\S]*\n}$/, ",\n  ...\n}"), "...", /every column in full/],
    ["truncated", GOOD.slice(0, 1500), null, /compact JSON/],
  ];
  for (const [code, text, needle, fix] of cases) {
    const r = interpretAnswer(ID, asAgent(text));
    assert.equal(r.unparsed, true, `${code} should stay unreadable`);
    const d = diagnoseAnswer(ID, asAgent(text));
    const c = d.causes.find((x) => x.code === code);
    assert.ok(c, `${code}: causes ${d.causes.map((x) => x.code)}\n${d.lines.join("\n")}`);
    assert.match(c.fix, fix);
    if (needle) assert.match(c.text, new RegExp(`\\(${at(text, needle)}\\)`), `${code}: ${c.text}`);
    assert.match(d.lines.join("\n"), /Result: ✖ The answer isn't a record the panel can read\./);
  }
  const cut = diagnoseAnswer(ID, asAgent(GOOD.slice(0, 1500))).lines.join("\n");
  assert.match(cut, /it never closes: the answer ends inside a value after 1,500 characters \(cut off\)/);
});

test("Not found and prose answers are explained too: another Number, a nested record, unknown column names, no record", () => {
  let d = diagnoseAnswer(ID, asAgent(GOOD.replace(`"${ID}"`, '"EVT00017906"')));
  assert.equal(d.result.notFound, true);
  assert.match(d.lines.join("\n"), /✖ Number "EVT00017906" isn't EVT00017905/);
  assert.ok(d.causes.some((c) => c.code === "id-mismatch"));

  d = diagnoseAnswer(ID, asAgent(JSON.stringify({ result: SAMPLE })));
  assert.ok(d.causes.some((c) => c.code === "nested" && /nested under "result"/.test(c.text)));

  const renamed = Object.fromEntries(Object.entries(SAMPLE).map(([k, v]) => [k === "Number" ? k : "col_" + k.toLowerCase(), v]));
  d = diagnoseAnswer(ID, asAgent(JSON.stringify(renamed)));
  assert.ok(d.causes.some((c) => c.code === "no-known-columns" && /alias/.test(c.fix)));

  d = diagnoseAnswer(ID, asAgent(GOOD.replace('"Title"', '"EventTitle"')));
  assert.ok(d.maps);
  assert.match(d.lines.join("\n"), /50 known, 1 unknown and ignored: EventTitle/);

  d = diagnoseAnswer(ID, asAgent("Quality event EVT00017905 was a humidity excursion in the VMS lab, closed on 02-AUG-23."));
  assert.equal(d.result.unparsed, true);
  assert.ok(d.causes.some((c) => c.code === "prose"));
});

test("fabric:check --save keeps the exact MCP result, prints the diagnosis when it doesn't map; fabric:diagnose reads it offline", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "qi-diag-"));
  const check = path.join(root, "scripts", "fabric-check.mjs");
  const diagnose = path.join(root, "scripts", "fabric-diagnose.mjs");
  let reply = GOOD.replace('"Status"', "\u201cStatus\u201d");
  const { server, url } = await startMockFabricServer(0, { answer: () => ({ content: [{ type: "text", text: reply }], structuredContent: CITATION }) });
  const env = { ...process.env, FABRIC_DATA_AGENT_MCP_URL: url, FABRIC_AUTH: "none" };
  try {
    const saved = path.join(dir, "EVT00017905.json");
    const failed = await run(process.execPath, [check, ID, `--save=${saved}`], { env }).catch((e) => e);
    assert.equal(failed.code, 2);
    assert.match(failed.stdout, /✖ The answer isn't a record the panel can read/);
    assert.match(failed.stdout, /4\. Why, step by step/);
    assert.match(failed.stdout, /curly quote “ \(U\+201C\) used as a JSON quote/);
    assert.match(failed.stdout, /Saved the exact MCP result/);

    const file = JSON.parse(readFileSync(saved, "utf8"));
    assert.equal(file.investigationId, ID);
    assert.equal(file.result.content[0].text, reply);  // byte for byte, invisible characters included
    assert.deepEqual(file.result.structuredContent, CITATION);

    const offline = await run(process.execPath, [diagnose, saved]).catch((e) => e);
    assert.equal(offline.code, 2);
    assert.match(offline.stdout, /Diagnosis of the data agent's answer for EVT00017905/);
    assert.match(offline.stdout, new RegExp(`✖ Expected double-quoted property name at ${at(reply, "\u201cStatus")}, after the column DescriptionEventDetail`));
    assert.equal(readSavedAnswer(saved).answer.text, reply);

    // The same data agent with a TAB in a value: repaired, and fabric:check says so.
    reply = GOOD.replace("went above", "went\tabove");
    const repaired = await run(process.execPath, [check, ID], { env });
    assert.match(repaired.stdout, /Parsed as: json \(after repairing raw line breaks or tabs inside values\)/);
    assert.match(repaired.stdout, /✔ EVT00017905 maps onto the form/);

    // Any copied answer text works too.
    const pasted = path.join(dir, "answer.txt");
    writeFileSync(pasted, "Here you go:\n" + GOOD.replace("went above", "went\tabove"));
    const ok = await run(process.execPath, [diagnose, pasted, ID]);
    assert.match(ok.stdout, /Result: ✔ EVT00017905 maps onto the panel/);
  } finally { server.close(); }
});
