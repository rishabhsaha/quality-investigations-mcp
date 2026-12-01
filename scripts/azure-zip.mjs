// Builds the zip that `az webapp deploy --type zip` uploads to Azure App Service (Linux, Node 22+), and checks the two
// settings files that switch the same code between the mock and your real Fabric data agent.
//
//   npm run azure:zip                     -> deploy/build/quality-investigations-mcp-app.zip
//   npm run azure:zip -- --out <file>
//
// The zip holds only what the server runs: package.json, server/ (not server/data/) and the mock host + mock data agent in
// dev/ (served only when QI_DEV_HARNESS=1). Never included: env/ (secrets), test/, appPackage/, scripts/, saved real answers
// (dev/fixtures/real/) and local data. Paths use forward slashes, which App Service on Linux needs (Windows'
// Compress-Archive can write backslashes).
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zip } from "./zip.mjs";

const root = path.resolve(import.meta.dirname, "..");
export const DEFAULT_OUT = path.join(root, "deploy", "build", "quality-investigations-mcp-app.zip");
export const SETTINGS = {
  mock: path.join(root, "deploy", "azure", "appsettings.mock.json"),
  real: path.join(root, "deploy", "azure", "appsettings.real.json"),
};

// What goes in, relative to the project root. Folders are walked; `skip` wins.
const INCLUDE = ["package.json", "server", "dev/host.html", "dev/mock-fabric-data-agent.mjs", "dev/fixtures"];
const skip = (rel) =>
  rel.startsWith("server/data/") ||      // local store; App Service uses QI_DATA_FILE under /home
  rel.startsWith("dev/fixtures/real/") || // answers saved from your data agent hold real quality data
  /(^|\/)\.[^/]+$/.test(rel) ||          // dotfiles
  /\.(log|zip)$/.test(rel);

async function walk(rel, out) {
  const full = path.join(root, rel);
  if (!existsSync(full)) throw new Error(`${rel} is missing`);
  const entries = await readdir(full, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    if (!skip(rel)) out.push(rel);
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = `${rel}/${e.name}`;
    if (skip(child + (e.isDirectory() ? "/" : ""))) continue;
    await walk(child, out);
  }
}

export async function appFiles() {
  const files = [];
  for (const rel of INCLUDE) await walk(rel, files);
  return files;
}

export async function buildAppZip(out = DEFAULT_OUT) {
  const files = await appFiles();
  const dirs = new Set();
  for (const f of files) {
    const parts = f.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/");
  }
  const entries = [...[...dirs].sort().map((name) => ({ name })),
    ...await Promise.all(files.map(async (name) => ({ name, data: await readFile(path.join(root, name)) })))];
  await mkdir(path.dirname(out), { recursive: true });
  const buf = zip(entries);
  await writeFile(out, buf);
  return { out, files, bytes: buf.length };
}

// ---------------------------------------------------------------- settings files
export const SETTING_NAMES = [
  // read by the server (see env/server.env.example)
  "QI_DEV_HARNESS", "QI_PANEL_POLL_MS", "QI_DATA_FILE", "QI_ID_START", "QI_LOG_MAPPING", "ALLOWED_ORIGINS",
  "FABRIC_DATA_AGENT_MCP_URL", "FABRIC_DATA_AGENT_LABEL", "FABRIC_AUTH", "FABRIC_TENANT_ID", "FABRIC_CLIENT_ID",
  "FABRIC_CLIENT_SECRET", "FABRIC_ACCESS_TOKEN", "FABRIC_SCOPE", "FABRIC_DATA_AGENT_TOOL", "FABRIC_QUESTION_ARG",
  "FABRIC_QUESTION_TEMPLATE", "FABRIC_TIMEOUT_MS",
  // App Service platform
  "SCM_DO_BUILD_DURING_DEPLOYMENT", "WEBSITE_TIME_ZONE",
];

/** Reads an App Service settings file ([{name, value, slotSetting}]) into { values, problems, todo }. */
export async function checkSettings(file) {
  const problems = [], todo = [];
  let list;
  try {
    list = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    return { values: {}, problems: [`not valid JSON (${err.message})`], todo };
  }
  if (!Array.isArray(list)) return { values: {}, problems: ["must be a JSON array of { name, value, slotSetting }"], todo };
  const values = {};
  for (const s of list) {
    if (!s || typeof s.name !== "string" || typeof s.value !== "string") { problems.push(`bad entry ${JSON.stringify(s)}`); continue; }
    if (!SETTING_NAMES.includes(s.name)) problems.push(`${s.name} isn't a setting this server or App Service reads`);
    if (s.name in values) problems.push(`${s.name} is listed twice`);
    values[s.name] = s.value;
    if (/REPLACE/.test(s.value)) todo.push(s.name);
  }
  const auth = values.FABRIC_AUTH;
  const fabricOn = modeOf(values) === "real";
  if (fabricOn && ["azcli", "none"].includes(auth)) problems.push(`FABRIC_AUTH=${auth} can't work on App Service (no az login there); use client_credentials or obo`);
  if (fabricOn && auth === "static") problems.push("FABRIC_AUTH=static expires in about an hour; use client_credentials or obo");
  if (values.FABRIC_CLIENT_SECRET && !values.FABRIC_CLIENT_SECRET.startsWith("@Microsoft.KeyVault(")) {
    problems.push("FABRIC_CLIENT_SECRET is a plain value; keep it in Key Vault and use @Microsoft.KeyVault(VaultName=...;SecretName=...)");
  }
  if (values.QI_DATA_FILE && !values.QI_DATA_FILE.startsWith("/home/")) problems.push("QI_DATA_FILE should be under /home (the only folder that persists on App Service)");
  if (values.FABRIC_DATA_AGENT_MCP_URL && !/^https:\/\/api\.fabric\.microsoft\.com\/v1\/mcp\/workspaces\/[^/]+\/dataagents\/[^/]+\/agent$/.test(values.FABRIC_DATA_AGENT_MCP_URL)) {
    problems.push("FABRIC_DATA_AGENT_MCP_URL doesn't look like https://api.fabric.microsoft.com/v1/mcp/workspaces/<id>/dataagents/<id>/agent");
  }
  return { values, problems, todo };
}

/** Which Fabric the server will use with these settings: "mock", "real" or "store" (no Fabric). */
export function modeOf(values) {
  if (values.QI_DEV_HARNESS === "1" && !values.FABRIC_DATA_AGENT_MCP_URL) return "mock";
  return values.FABRIC_DATA_AGENT_MCP_URL ? "real" : "store";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const out = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : DEFAULT_OUT;
  const { files, bytes } = await buildAppZip(out);
  console.log(`Wrote ${path.relative(process.cwd(), out) || out} (${files.length} files, ${(bytes / 1024).toFixed(0)} KB)`);
  console.log("  " + files.join("\n  "));
  let ready = true;
  console.log("\nSettings files (az webapp config appsettings set --settings \"@<file>\"):");
  for (const [name, file] of Object.entries(SETTINGS)) {
    const { values, problems, todo } = await checkSettings(file);
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const state = problems.length ? "✖" : todo.length ? "…" : "✔";
    console.log(`  ${state} ${rel}: Open quality event reads the ${modeOf(values) === "mock" ? "mock data agent" : modeOf(values) === "real" ? "real data agent" : "app's store"}` +
      `${values.QI_DEV_HARNESS === "1" ? ", mock Copilot host at /dev" : ""}`);
    for (const p of problems) console.log(`      ✖ ${p}`);
    if (todo.length) console.log(`      … replace REPLACE-… in ${todo.join(", ")} before applying it`);
    if (problems.length) ready = false;
  }
  process.exitCode = ready ? 0 : 1;
}
