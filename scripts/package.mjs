// Builds appPackage/mcp-tools.json from the server's tool definitions, substitutes ${{VARS}}
// from env/.env.<env>, and writes appPackage/build/appPackage.<env>.zip for sideloading.
//
//   node scripts/package.mjs                 (env = dev)
//   node scripts/package.mjs --env prod
//   node scripts/package.mjs --tools-only    (only refresh mcp-tools.json)
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { TOOLS } from "../server/server.mjs";
import { zip } from "./zip.mjs";

const root = path.resolve(import.meta.dirname, "..");
const pkgDir = path.join(root, "appPackage");
const args = process.argv.slice(2);
const envName = args.includes("--env") ? args[args.indexOf("--env") + 1] : "dev";

// 1. Tool descriptions pinned in the plugin manifest (same shape as tools/list).
await writeFile(path.join(pkgDir, "mcp-tools.json"), JSON.stringify({ tools: TOOLS }, null, 2) + "\n");
console.log("Wrote appPackage/mcp-tools.json");
if (args.includes("--tools-only")) process.exit(0);

// 2. Environment values.
const envFile = path.join(root, "env", `.env.${envName}`);
const env = {};
if (existsSync(envFile)) {
  for (const line of (await readFile(envFile, "utf8")).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
Object.assign(env, Object.fromEntries(Object.entries(process.env).filter(([k]) => k in env || k === "MCP_SERVER_URL")));
if (!env.TEAMS_APP_ID) {
  env.TEAMS_APP_ID = randomUUID();
  const original = existsSync(envFile) ? await readFile(envFile, "utf8") : "";
  await writeFile(envFile, original.replace(/^TEAMS_APP_ID=.*$/m, `TEAMS_APP_ID=${env.TEAMS_APP_ID}`));
  console.log(`Generated TEAMS_APP_ID ${env.TEAMS_APP_ID} in env/.env.${envName}`);
}
if (!/^https:\/\//.test(env.MCP_SERVER_URL || "") || env.MCP_SERVER_URL.includes("REPLACE")) {
  console.warn("WARNING: MCP_SERVER_URL is not a public https URL yet; Copilot will not reach the server.");
}

// 3. Substitute and collect files.
const files = [];
for (const name of (await readdir(pkgDir)).sort()) {
  const full = path.join(pkgDir, name);
  if (name === "build" || name.startsWith(".")) continue;
  let data = await readFile(full);
  if (/\.(json|txt)$/.test(name)) {
    const textValue = data.toString("utf8").replace(/\$\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (all, k) => {
      if (env[k] === undefined) throw new Error(`${name}: no value for ${k} in env/.env.${envName}`);
      return env[k];
    });
    if (name.endsWith(".json")) JSON.parse(textValue); // fail fast on broken JSON
    data = Buffer.from(textValue, "utf8");
  }
  files.push({ name, data });
}

// 4. Zip (scripts/zip.mjs).
await mkdir(path.join(pkgDir, "build"), { recursive: true });
const out = path.join(pkgDir, "build", `appPackage.${envName}.zip`);
await writeFile(out, zip(files));
console.log(`Wrote ${path.relative(root, out)} (${files.map((f) => f.name).join(", ")})`);
