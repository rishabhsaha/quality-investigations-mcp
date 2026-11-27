// Server-side drafts: the unsaved state of an open side panel.
//
// The chat and the panel both write to the draft. When the user adds details in Copilot Chat, the model
// calls update_investigation_draft; the panel picks the change up with investigation_draft_sync (polling)
// and pushes the user's own edits back the same way. The draft also lets a panel that the host re-creates
// (for example when it moves between the chat and the side pane) restore the latest values.
//
// Drafts live in memory. With more than one server instance, move them to a shared store (Redis, a table).
import { randomUUID } from "node:crypto";

const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_DRAFTS = 5000;
const drafts = new Map();

export const DRAFT_ID_RE = /^D-[0-9a-f]{16}$/;

function prune() {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, d] of drafts) if (d.touchedAt < cutoff) drafts.delete(id);
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
}

/**
 * @param {{ investigationId?: string|null, origin: "new"|"fabric"|"local", fields: object, sources: object }} init
 */
export function createDraft({ investigationId = null, origin, fields, sources }) {
  prune();
  const now = Date.now();
  const draft = {
    draftId: "D-" + randomUUID().replace(/-/g, "").slice(0, 16),
    investigationId,
    origin,
    version: 1,
    fields: {},
    sources: {},
    fieldVersions: {},
    autoOpened: false,
    createdAt: now,
    touchedAt: now,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === "") continue;
    draft.fields[k] = v;
    draft.sources[k] = sources[k] || origin;
    draft.fieldVersions[k] = 1;
  }
  drafts.set(draft.draftId, draft);
  return draft;
}

export function getDraft(draftId) {
  const d = drafts.get(draftId);
  if (d) d.touchedAt = Date.now();
  return d || null;
}

/**
 * Apply field values to a draft. Only values that differ from the draft count as changes.
 * @param {"chat"|"user"} source   who changed them
 * @param {{ onlyEmpty?: string[]|boolean, appendTo?: string[] }} opts  onlyEmpty: true = never overwrite; array = these
 *   fields only fill empties. appendTo: text fields that gain new sentences instead of being replaced.
 */
export function updateDraft(draftId, fields, source, { onlyEmpty = false, appendTo = [] } = {}) {
  const d = getDraft(draftId);
  if (!d) return null;
  const changed = [];
  const keepIfSet = (k) => onlyEmpty === true || (Array.isArray(onlyEmpty) && onlyEmpty.includes(k));
  const next = d.version + 1;
  for (const [k, raw] of Object.entries(fields)) {
    if (raw === undefined || raw === null) continue;
    let v = raw;
    const current = d.fields[k];
    if (appendTo.includes(k) && current && v) {
      // Add only sentences the field does not already contain.
      const have = current.toLowerCase();
      const extra = String(v).split(/(?<=[.!?])\s+/).filter((s) => s && !have.includes(s.toLowerCase()));
      if (!extra.length) continue;
      v = `${current} ${extra.join(" ")}`.slice(0, 4000);
    } else if (current && keepIfSet(k)) {
      continue;
    }
    if (current === v) continue;
    if (v === "" && !current) continue;
    d.fields[k] = v;
    d.sources[k] = source;
    d.fieldVersions[k] = next;
    changed.push(k);
  }
  if (changed.length) d.version = next;
  return { draft: d, changed };
}

/** Fields changed after `sinceVersion` (all fields when 0). */
export function changesSince(draftId, sinceVersion = 0) {
  const d = getDraft(draftId);
  if (!d) return null;
  const fields = {}, sources = {};
  for (const [k, ver] of Object.entries(d.fieldVersions)) {
    if (ver > sinceVersion) {
      fields[k] = d.fields[k] ?? "";
      sources[k] = d.sources[k];
    }
  }
  return { version: d.version, fields, sources, investigationId: d.investigationId, autoOpened: d.autoOpened };
}

export function markAutoOpened(draftId) {
  const d = getDraft(draftId);
  if (d) d.autoOpened = true;
}

export function linkDraft(draftId, investigationId) {
  const d = getDraft(draftId);
  if (d && d.investigationId !== investigationId) {
    d.investigationId = investigationId;
    d.version += 1; // so a re-created panel learns the id on its next sync
  }
  return d;
}
