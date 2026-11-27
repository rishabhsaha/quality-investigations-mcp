// Answers saved from YOUR Fabric data agent: each one must map onto the side panel.
//
//   npm run fabric:check -- EVT00017905 --save      saves the exact MCP result to dev/fixtures/real/EVT00017905.json
//   npm test                                         runs this test for every saved answer
//
// When one doesn't map, the failure message is the step-by-step diagnosis (the same as npm run fabric:diagnose).
// To also pin the values the panel should show, add dev/fixtures/real/<number>.expected.json with panel values, e.g.
//   { "WhereEventOccurredEventDetail": "QC Labs", "DateOfDiscoveryEventDetail": "2023-06-20", "Status": "Closed" }
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { diagnoseAnswer, readSavedAnswer } from "../scripts/fabric-diagnose.mjs";

const dir = path.join(import.meta.dirname, "..", "dev", "fixtures", "real");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".expected.json")).sort() : [];

if (!files.length) {
  test("answers saved from your Fabric data agent map onto the panel", { skip: "none saved yet: npm run fabric:check -- <EVT number> --save" }, () => {});
}

for (const file of files) {
  test(`${file}: your data agent's saved answer maps onto the panel`, () => {
    const saved = readSavedAnswer(path.join(dir, file));
    const id = saved.id || file.replace(/\.json$/, "");
    const d = diagnoseAnswer(id, saved.answer);
    assert.ok(d.maps, `\n${id} doesn't map onto the panel. Step by step:\n\n${d.lines.join("\n")}\n`);

    const expectedFile = path.join(dir, file.replace(/\.json$/, ".expected.json"));
    if (existsSync(expectedFile)) {
      const expected = JSON.parse(readFileSync(expectedFile, "utf8"));
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(d.result.record[key] ?? "", value, `${id}: ${key} in the panel`);
      }
    }
  });
}
