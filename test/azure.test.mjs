// Azure App Service deployment: the zip `az webapp deploy` uploads, the two settings files that switch the same app between
// the mock and the real Fabric data agent, and the hosted smoke test. The server is started from the extracted zip the way
// App Service starts it (`node server/server.mjs`, app settings as environment variables, PORT set by the platform).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildAppZip, checkSettings, modeOf, SETTINGS } from "../scripts/azure-zip.mjs";
import { unzip } from "../scripts/zip.mjs";
import { smoke, hintFor } from "../scripts/azure-smoke.mjs";
import { startMockFabricServer } from "../dev/mock-fabric-data-agent.mjs";

const root = path.join(import.meta.dirname, "..");
const ID = "EVT00017905";
const work = mkdtempSync(path.join(tmpdir(), "qi-azure-"));
const children = [];
after(() => { for (const c of children) c.kill(); });

const readList = (file) => JSON.parse(readFileSync(file, "utf8"));
/** Applies settings files in order, like running `az webapp config appsettings set --settings "@file"` for each. */
const apply = (...lists) => {
  const m = new Map();
  for (const list of lists) for (const s of list) m.set(s.name, s.value);
  return Object.fromEntries(m);
};
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Starts the extracted app like App Service: cwd = wwwroot, env = app settings + PORT; /home/... maps to a temp folder. */
async function startLikeAppService(wwwroot, settings) {
  const port = await freePort();
  const home = path.join(work, "home-" + port);
  const env = { PATH: process.env.PATH, PORT: String(port) };
  for (const [k, v] of Object.entries(settings)) env[k] = v.replace(/^\/home\//, home + "/");
  const child = spawn(process.execPath, ["server/server.mjs"], { cwd: wwwroot, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server didn't start: " + log)), 10000);
    child.stdout.on("data", (d) => { log += d; if (log.includes("MCP server on")) { clearTimeout(timer); resolve(); } });
    child.stderr.on("data", (d) => { log += d; });
    child.on("exit", (code) => reject(new Error(`server exited (${code}): ${log}`)));
  });
  return { url: `http://localhost:${port}`, home, log: () => log, stop: () => child.kill() };
}

let wwwroot;
test("the App Service zip holds what the server runs and nothing private", async () => {
  const out = path.join(work, "app.zip");
  const { files } = await buildAppZip(out);
  const entries = unzip(readFileSync(out));
  const names = entries.map((e) => e.name);

  for (const f of ["package.json", "server/server.mjs", "server/fabric.mjs", "server/schema.mjs", "server/widget/investigation-panel.html",
    "dev/host.html", "dev/mock-fabric-data-agent.mjs", "dev/fixtures/EVT00017905.json"]) assert.ok(names.includes(f), f);
  for (const mod of readdirSync(path.join(root, "server")).filter((f) => f.endsWith(".mjs"))) assert.ok(names.includes(`server/${mod}`), mod);
  for (const n of names) {
    assert.ok(!n.includes("\\"), `${n}: App Service on Linux needs forward slashes`);
    assert.ok(!/^(env|test|appPackage|scripts|deploy)\//.test(n), `${n} must not be deployed`);
    assert.ok(!n.startsWith("server/data/") && !n.startsWith("dev/fixtures/real/"), `${n} holds local or real data`);
  }
  for (const d of ["server/", "server/widget/", "dev/", "dev/fixtures/"]) assert.ok(names.includes(d), `folder entry ${d}`);
  assert.deepEqual(names.filter((n) => !n.endsWith("/")).sort(), [...files].sort());

  // Extract it the way App Service does, for the tests below.
  wwwroot = path.join(work, "wwwroot");
  for (const e of entries) {
    const target = path.join(wwwroot, ...e.name.split("/"));
    if (e.name.endsWith("/")) mkdirSync(target, { recursive: true });
    else { mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, e.data); }
  }
  assert.equal(readFileSync(path.join(wwwroot, "server", "server.mjs"), "utf8"), readFileSync(path.join(root, "server", "server.mjs"), "utf8"));
});

test("the retained settings files: mock is ready, real only needs your ids, and neither keeps a secret", async () => {
  const mock = await checkSettings(SETTINGS.mock);
  assert.deepEqual(mock.problems, []);
  assert.deepEqual(mock.todo, []);
  assert.equal(modeOf(mock.values), "mock");

  const real = await checkSettings(SETTINGS.real);
  assert.deepEqual(real.problems, []);
  assert.deepEqual(real.todo.sort(), ["FABRIC_CLIENT_ID", "FABRIC_CLIENT_SECRET", "FABRIC_DATA_AGENT_MCP_URL", "FABRIC_TENANT_ID"]);
  assert.equal(modeOf(real.values), "real");
  assert.equal(real.values.FABRIC_AUTH, "client_credentials");
  assert.match(real.values.FABRIC_CLIENT_SECRET, /^@Microsoft\.KeyVault\(VaultName=[^;]+;SecretName=fabric-client-secret\)$/);

  // Separate stores, so events saved against mock data never overlay real Fabric records.
  assert.notEqual(mock.values.QI_DATA_FILE, real.values.QI_DATA_FILE);
  for (const v of [mock.values, real.values]) assert.match(v.QI_DATA_FILE, /^\/home\//);
  // Each file sets the keys that decide the mode, so applying one over the other switches cleanly.
  for (const k of ["QI_DEV_HARNESS", "FABRIC_DATA_AGENT_MCP_URL", "FABRIC_AUTH"]) {
    assert.ok(k in mock.values && k in real.values, k);
  }
  assert.equal(modeOf(apply(readList(SETTINGS.real), readList(SETTINGS.mock))), "mock");
  assert.equal(modeOf(apply(readList(SETTINGS.mock), readList(SETTINGS.real))), "real");
});

test("checkSettings catches settings that can't work on App Service", async () => {
  const file = path.join(work, "bad.json");
  writeFileSync(file, JSON.stringify([
    { name: "FABRIC_DATA_AGENT_MCP_URL", value: "https://example.com/agent" },
    { name: "FABRIC_AUTH", value: "azcli" },
    { name: "FABRIC_CLIENT_SECRET", value: "plain-secret-value" },
    { name: "QI_DATA_FILE", value: "server/data/x.json" },
    { name: "FABRIC_TYPO", value: "1" },
  ]));
  const { problems } = await checkSettings(file);
  const text = problems.join("\n");
  for (const expected of [/FABRIC_AUTH=azcli can't work on App Service/, /FABRIC_CLIENT_SECRET is a plain value/, /QI_DATA_FILE should be under \/home/,
    /FABRIC_TYPO isn't a setting/, /doesn't look like https:\/\/api\.fabric\.microsoft\.com/]) assert.match(text, expected);
  assert.ok(!text.includes("plain-secret-value"), "never echo setting values");
});

test("mock settings: the deployed app serves /dev and reads the mock data agent (smoke test passes)", async () => {
  const app = await startLikeAppService(wwwroot, apply(readList(SETTINGS.mock)));
  const lines = [];
  const { ok, results } = await smoke(app.url, ID, { log: (l) => lines.push(l) });
  assert.ok(ok, lines.join("\n"));
  assert.match(results.find((r) => r.n === 5).detail, /on at .*\/dev; Open quality event reads the mock data agent/);
  assert.match(results.find((r) => r.n === 7).detail, /from the Fabric data agent \(local mock\) in [\d.]+ s: \d+ fields filled/);
  assert.equal((await fetch(app.url + "/dev")).status, 200);
  assert.match(app.log(), /Open quality event reads from: Fabric data agent \(local mock\)/);
  app.stop();
});

test("real settings applied over mock: /dev is off and Open quality event reads the configured data agent", async () => {
  const agent = await startMockFabricServer(0); // stands in for your published data agent
  try {
    const settings = apply(readList(SETTINGS.mock), readList(SETTINGS.real), [
      // what you fill in; auth none only because the stand-in can't validate Entra tokens
      { name: "FABRIC_DATA_AGENT_MCP_URL", value: agent.url }, { name: "FABRIC_AUTH", value: "none" },
      { name: "FABRIC_DATA_AGENT_LABEL", value: "Fabric data agent" },
    ]);
    assert.equal(settings.QI_DEV_HARNESS, "0");
    const app = await startLikeAppService(wwwroot, settings);
    const lines = [];
    const { ok, results } = await smoke(app.url, ID, { log: (l) => lines.push(l) });
    assert.ok(ok, lines.join("\n"));
    assert.equal(results.find((r) => r.n === 5).detail, "off (production mode)");
    assert.match(results.find((r) => r.n === 7).detail, /from the Fabric data agent in/);
    assert.equal((await fetch(app.url + "/dev")).status, 404);
    assert.match(app.log(), new RegExp(`reads from: Fabric data agent at ${agent.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    app.stop();
  } finally {
    agent.server.close();
  }
});

test("smoke test explains a Fabric failure and fails without a reachable server", async () => {
  // Real settings as committed (placeholders): the server is up, but the identity can't be used, and the smoke test says why.
  const settings = apply(readList(SETTINGS.real), [{ name: "FABRIC_CLIENT_SECRET", value: "" }]);
  const app = await startLikeAppService(wwwroot, settings);
  const lines = [];
  const { ok, results } = await smoke(app.url, ID, { log: (l) => lines.push(l) });
  assert.equal(ok, false);
  assert.ok(results.filter((r) => r.n <= 6).every((r) => r.ok), lines.join("\n"));
  assert.match(lines.join("\n"), /✖ 7\. open EVT00017905 .*FABRIC_TENANT_ID, FABRIC_CLIENT_ID and FABRIC_CLIENT_SECRET must be set/);
  assert.match(lines.join("\n"), /→ Set FABRIC_TENANT_ID, FABRIC_CLIENT_ID and FABRIC_CLIENT_SECRET/);
  app.stop();

  const down = await smoke(`http://localhost:${await freePort()}`, ID, { log: () => {} });
  assert.equal(down.ok, false);
  assert.equal(down.results.length, 1);
});

test("each Entra / Fabric error the server passes through gets its own hint", () => {
  const cases = [
    ["Microsoft Entra ID did not issue a Fabric token (401 invalid_client 7000215)", /client secret was rejected/],
    ["Microsoft Entra ID did not issue a Fabric token (400 unauthorized_client 700016)", /FABRIC_CLIENT_ID isn't an app/],
    ["Microsoft Entra ID did not issue a Fabric token (400 invalid_request 900023)", /FABRIC_TENANT_ID isn't a valid tenant/],
    ["FABRIC_TENANT_ID, FABRIC_CLIENT_ID and FABRIC_CLIENT_SECRET must be set for this FABRIC_AUTH mode", /^Set FABRIC_TENANT_ID/],
    ["access denied (HTTP 403); check that the identity can use the data agent", /Service principals can use Fabric APIs/],
    ["the data agent MCP server lists no tools; is the data agent published?", /Publish the data agent/],
    ["no answer within 120 seconds", /FABRIC_TIMEOUT_MS/],
    ["The Fabric data agent answered, but not with a record the panel can read.", /fabric:diagnose/],
    ["could not reach Microsoft Entra ID (fetch failed)", /outbound rules/],
  ];
  for (const [msg, expected] of cases) assert.match(hintFor(msg) || "(no hint)", expected, msg);
});
