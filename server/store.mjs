// Minimal JSON-file store for quality events saved from the panel, in the same shape the Fabric data agent returns
// ({ Number, EventSource, ... }). Replace with your system of record (Agile PQM integration, Dataverse, SQL) for
// production; the tool handlers only use these three functions.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { ID_FIELD } from "./schema.mjs";

const DATA_FILE = process.env.QI_DATA_FILE || path.join(import.meta.dirname, "data", "quality-events.json");

// Starts empty: existing quality events are read from the Fabric data agent (server/fabric.mjs).
// This store holds records created or edited in the panel.
const SEED = [];

let cache = null;
let writeChain = Promise.resolve();

async function load() {
  if (cache) return cache;
  if (existsSync(DATA_FILE)) {
    cache = JSON.parse(await readFile(DATA_FILE, "utf8"));
  } else {
    cache = structuredClone(SEED);
    await persist();
  }
  return cache;
}

function persist() {
  writeChain = writeChain.then(async () => {
    await mkdir(path.dirname(DATA_FILE), { recursive: true });
    await writeFile(DATA_FILE, JSON.stringify(cache, null, 2));
  });
  return writeChain;
}

// Agile PQM assigns EVT numbers when a record is created there. Events created in this app get a local number
// that can't be mistaken for one: LOCAL-EVT-0001, LOCAL-EVT-0002, ... (QI_ID_START moves the starting point).
const ID_START = Number(process.env.QI_ID_START || 0);
const LOCAL_PREFIX = "LOCAL-EVT-";

function nextId(items) {
  const max = items
    .filter((i) => i[ID_FIELD]?.startsWith(LOCAL_PREFIX))
    .reduce((m, i) => Math.max(m, Number(i[ID_FIELD].slice(LOCAL_PREFIX.length)) || 0), ID_START);
  return LOCAL_PREFIX + String(max + 1).padStart(4, "0");
}

export async function listInvestigations({ status, classificationLevel, search } = {}) {
  const items = await load();
  const q = search?.toLowerCase();
  return items
    .filter((i) => !status || i.Status === status)
    .filter((i) => !classificationLevel || i.ClassificationLevelEventClassification === classificationLevel)
    .filter((i) => !q || [i[ID_FIELD], i.Title, i.DescriptionEventDetail, i.ItemNumberAffectedItems, i.LotNumberAffectedItems,
      i.ItemDescriptionAffectedItems, i.ReportingSiteEventDetail].join(" ").toLowerCase().includes(q))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getInvestigation(id) {
  const items = await load();
  return items.find((i) => i[ID_FIELD] === id) || null;
}

/**
 * Create (no id) or update (id) a record. `upsert` creates a record under a given id, used when the user
 * saves edits to a quality event that was loaded from the Fabric data agent (which is read-only).
 */
export async function saveInvestigation(fields, id, { upsert = false, origin = "app" } = {}) {
  const items = await load();
  const now = new Date().toISOString();
  if (id) {
    const existing = items.find((i) => i[ID_FIELD] === id);
    if (existing) {
      Object.assign(existing, fields, { updatedAt: now });
      await persist();
      return { record: existing, created: false };
    }
    if (!upsert) return null;
    const record = { [ID_FIELD]: id, ...fields, origin, createdAt: now, updatedAt: now };
    items.push(record);
    await persist();
    return { record, created: false, imported: true };
  }
  // A new event starts in the Agile PQM "Initiate" status; it isn't in Agile until someone enters it there.
  const record = { [ID_FIELD]: nextId(items), Status: "Initiate", ...fields, origin, createdAt: now, updatedAt: now };
  items.push(record);
  await persist();
  return { record, created: true };
}
