// Builds appPackage/mcp-tools.json from the server's tool definitions, substitutes ${{VARS}}
// from env/.env.<env>, and writes appPackage/build/appPackage.<env>.zip for sideloading.
//
//   node scripts/package.mjs                 (env = dev)
//   node scripts/package.mjs --env prod
//   node scripts/package.mjs --tools-only    (only refresh mcp-tools.json)
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import zlib from "node:zlib";
import path from "node:path";
import { TOOLS } from "../server/server.mjs";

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

// 4. Minimal ZIP writer (deflate, flat archive), no dependencies.
function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    local.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

await mkdir(path.join(pkgDir, "build"), { recursive: true });
const out = path.join(pkgDir, "build", `appPackage.${envName}.zip`);
await writeFile(out, zip(files));
console.log(`Wrote ${path.relative(root, out)} (${files.map((f) => f.name).join(", ")})`);
