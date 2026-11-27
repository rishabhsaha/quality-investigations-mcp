// Step-by-step diagnosis of a Fabric data agent answer that the side panel can't read (or reads only in part).
//
//   npm run fabric:diagnose -- dev/fixtures/real/EVT00017905.json   an answer saved by: npm run fabric:check -- EVT00017905 --save
//   npm run fabric:diagnose -- answer.txt EVT00017905               any answer text you copied (for example from the Fabric portal)
//
// It runs the same parser and mapping as the server, and prints each step: what the data agent sent, where the JSON is,
// what JSON.parse says (line, column and the column it's in), the characters and syntax JSON doesn't allow, the repairs
// the server makes, and how the columns map onto the panel's fields. It ends with the cause and the fix.
// npm run fabric:check runs it automatically when an answer doesn't map.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  answerFromToolResult, interpretAnswer, parseDataAgentAnswer, rowsFromJson, mapRow, columnFor, repairJson, REPAIR_LABELS,
} from "../server/fabric.mjs";
import { FIELDS, ID_FIELD, norm } from "../server/schema.mjs";

const fmt = (n) => n.toLocaleString("en-US");
const plural = (n, one, many = one + "s") => `${fmt(n)} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- showing characters and places
const NAMES = {
  "\t": "TAB", "\r": "CARRIAGE RETURN", "\n": "LINE BREAK", "\b": "BACKSPACE", "\f": "FORM FEED",
  "\u00a0": "NO-BREAK SPACE", "\u202f": "NARROW NO-BREAK SPACE", "\u2009": "THIN SPACE", "\u3000": "IDEOGRAPHIC SPACE",
  "\u200b": "ZERO WIDTH SPACE", "\u200c": "ZERO WIDTH NON-JOINER", "\u200d": "ZERO WIDTH JOINER", "\u2060": "WORD JOINER",
  "\ufeff": "BYTE ORDER MARK", "\u201c": "curly quote “", "\u201d": "curly quote ”", "\u201e": "curly quote „",
  "\u2018": "curly quote ‘", "\u2019": "curly quote ’", "\u2033": "double prime ″", "'": "single quote '",
};
const code = (c) => "U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
const charName = (c) => `${NAMES[c] || (c < " " ? "control character" : `"${c}"`)} (${code(c)})`;
const VISIBLE = { "\t": "→", "\r": "␍", "\n": "␊", "\u00a0": "⍽", "\u202f": "⍽", "\ufeff": "¤", "\u200b": "¤", "\u200c": "¤", "\u200d": "¤", "\u2060": "¤" };
const INVISIBLE = /[\uFEFF\u200B-\u200D\u2060\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/;

export function lineCol(text, pos) {
  let line = 1, lineStart = 0;
  for (let i = 0; i < pos && i < text.length; i++) if (text[i] === "\n") { line++; lineStart = i + 1; }
  return { line, col: pos - lineStart + 1, lineStart };
}
const where = (text, pos) => { const { line, col } = lineCol(text, pos); return `line ${line}, column ${col}`; };

/** The line around `pos`, with invisible characters made visible (→ tab, ␍ CR, ␊ line break, ⍽ no-break space, ¤ zero-width) and a caret. */
function showAt(text, pos, pad = "       ") {
  const { line, col, lineStart } = lineCol(text, pos);
  let end = text.indexOf("\n", Math.max(pos, lineStart));
  if (end === -1) end = text.length;
  const raw = text.slice(lineStart, Math.max(end, pos + 1));
  const from = Math.max(0, col - 1 - 50), to = Math.min(raw.length, col - 1 + 30);
  const shown = (from > 0 ? "…" : "") + Array.from(raw.slice(from, to), (c) => VISIBLE[c] || (c < " " ? "¿" : c)).join("") + (to < raw.length ? "…" : "");
  const gutter = `${line} | `;
  return [pad + gutter + shown, pad + " ".repeat(gutter.length + (from > 0 ? 1 : 0) + (col - 1 - from)) + "^"];
}

// ---------------------------------------------------------------- finding the JSON and scanning it
const FENCE_OPEN = /```(?:json)?[ \t]*\r?\n?/i;

/** Where the server's parser would look for the record: a ```json block first, else the first JSON object (or array of objects). */
function locateJson(text) {
  const fence = FENCE_OPEN.exec(text);
  if (fence) {
    const start = fence.index + fence[0].length;
    const close = text.indexOf("```", start);
    if (/[[{]/.test(text.slice(start, close === -1 ? undefined : close))) {
      return { start, limit: close === -1 ? text.length : close, fenced: true, fenceClosed: close !== -1, fenceAt: fence.index };
    }
  }
  const brace = text.indexOf("{"), bracket = text.indexOf("[");
  const start = bracket !== -1 && (brace === -1 || bracket < brace) && /^\[\s*\{/.test(text.slice(bracket)) ? bracket : brace;
  return start === -1 ? null : { start, limit: text.length, fenced: false };
}

const WORDS_PY = new Set(["None", "True", "False", "NaN", "Infinity", "undefined"]);

/** Walk the JSON like a parser would, and record everything JSON doesn't allow, with its position and column. */
function scanJson(text, start, limit) {
  const found = [];
  const add = (kind, pos, extra = {}) => found.push({ kind, pos, ...extra });
  const stack = [];
  let inStr = false, strStart = -1, strIsKey = false, lastStr = null, key = null, prevSig = "", lastComma = -1, end = -1;
  let pendingKey = [];
  for (let i = start; i < limit; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") {
        const n = text[i + 1];
        if (n !== undefined && '"\\/bfnrt'.includes(n)) { i++; continue; }
        if (n === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { i += 5; continue; }
        const f = { kind: "invalid-escape", pos: i, ch: n ?? "", column: key, inKey: strIsKey };
        found.push(f); if (strIsKey) pendingKey.push(f);
        continue;
      }
      if (c === '"') {
        inStr = false; lastStr = text.slice(strStart + 1, i);
        for (const f of pendingKey) f.column = lastStr.replace(/\\(.)/g, "$1");
        pendingKey = [];
        continue;
      }
      if (c < " ") { const f = { kind: "control", pos: i, ch: c, column: key, inKey: strIsKey }; found.push(f); if (strIsKey) pendingKey.push(f); }
      continue;
    }
    if (c === '"') { inStr = true; strStart = i; strIsKey = stack.at(-1) === "{" && (prevSig === "{" || prevSig === ","); prevSig = '"'; continue; }
    if (c === "{" || c === "[") { stack.push(c); prevSig = c; continue; }
    if (c === "}" || c === "]") {
      if (prevSig === ",") add("trailing-comma", lastComma, { column: key });
      stack.pop(); prevSig = c;
      if (!stack.length) { end = i; break; }
      continue;
    }
    if (c === ",") { lastComma = i; prevSig = c; continue; }
    if (c === ":") { key = lastStr; prevSig = c; continue; }
    if (INVISIBLE.test(c)) { add("invisible", i, { ch: c }); continue; }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
    if ("“”„‟″‘’'".includes(c)) {
      // A string written with the wrong quotes: report it, then skip to its closing quote so its words aren't reported too.
      const closers = c === "'" ? "'" : "‘’".includes(c) ? "’‘" : "”“″";
      let j = i + 1;
      while (j < limit && !closers.includes(text[j]) && text[j] !== "\n") j++;
      add(c === "'" || "‘’".includes(c) ? "single-quote" : "curly-quote", i, { ch: c, column: key });
      lastStr = text.slice(i + 1, j);
      i = j; prevSig = '"';
      continue;
    }
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      add("comment", i);
      const stop = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2) + 1;
      i = stop > 0 ? stop : limit;
      continue;
    }
    if (c === "…" || text.startsWith("...", i)) { add("ellipsis", i, { column: key }); i += c === "…" ? 0 : 2; continue; }
    if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_][\w]*/.exec(text.slice(i, i + 40))[0];
      if (WORDS_PY.has(word)) add("python", i, { word, column: key });
      else if (!["null", "true", "false"].includes(word)) add("bare-word", i, { word, column: key });
      i += word.length - 1; prevSig = "w";
      continue;
    }
    prevSig = c; // numbers and signs
  }
  for (const m of text.slice(start, end === -1 ? limit : end + 1).matchAll(/&(?:quot|#34|#x22|amp|lt|gt|nbsp);/gi)) add("html-entity", start + m.index, { word: m[0] });
  return { found, end, open: end === -1, depth: stack.length, endsInString: inStr };
}

const KINDS = {
  control: { what: (f) => `${charName(f.ch)} inside ${f.inKey ? "a column name" : "a value"}`, repaired: "control" },
  "invalid-escape": { what: (f) => `backslash before "${f.ch}" (\\${f.ch} isn't a JSON escape)`, repaired: "invalid-escape" },
  invisible: { what: (f) => `${charName(f.ch)} between the JSON parts`, repaired: "invisible" },
  "trailing-comma": { what: () => "comma just before } or ]", repaired: "trailing-comma" },
  "curly-quote": { what: (f) => `${charName(f.ch)} used as a JSON quote` },
  "single-quote": { what: (f) => `${charName(f.ch)} used as a JSON quote` },
  python: { what: (f) => `Python-style ${f.word} (JSON uses null, true, false)` },
  "bare-word": { what: (f) => `text without quotes ("${f.word}")` },
  comment: { what: () => "a comment (JSON has none)" },
  ellipsis: { what: () => `"..." where values were left out` },
  "html-entity": { what: (f) => `HTML entity ${f.word} instead of the character` },
};

const FIXES = {
  truncated: "The data agent's answer stops inside the JSON. Ask it for compact JSON (FABRIC_QUESTION_TEMPLATE: \"...as one line of compact JSON...\"), ask for fewer columns, and check its instructions don't ask for extra text.",
  "curly-quote": "Add to the data agent's instructions (Fabric > data agent > instructions): \"Return JSON with straight double quotes (\\\") only.\"",
  "single-quote": "Add to the data agent's instructions: \"Return valid JSON: double quotes, null, true and false.\"",
  python: "Add to the data agent's instructions: \"Return valid JSON: double quotes, null, true and false.\"",
  "bare-word": "Add to the data agent's instructions: \"Put every key and text value in double quotes.\"",
  comment: "Add to the data agent's instructions: \"Return the complete record as valid JSON, without comments.\"",
  ellipsis: "Add to the data agent's instructions: \"Return every column in full; don't shorten values or leave columns out.\"",
  "html-entity": "The JSON arrives HTML-encoded. Add to the data agent's instructions: \"Return plain JSON text, not HTML.\"",
  prose: "The data agent answered in prose. Tune its instructions (\"When asked for a quality event, return only the JSON object\"), or set FABRIC_QUESTION_TEMPLATE in env/server.env.",
  "no-known-columns": "Add aliases next to the alias(…) lines in server/fabric.mjs (COLUMN_INDEX), or tell the data agent to use the exact column names.",
  "id-mismatch": "The data agent returned another record. Check the number format your data uses (npm run fabric:check -- --ask \"List 5 quality event numbers\"), and that FABRIC_QUESTION_TEMPLATE, if set, asks for {id} exactly.",
  nested: "The columns are one level down in the JSON. Tell the data agent to return the record itself as the top-level object.",
  "not-rows": "The JSON has no object with column names. Ask the data agent for one JSON object whose keys are the column names.",
};

// ---------------------------------------------------------------- the diagnosis
/**
 * @param {string} id   the quality event number that was asked for
 * @param {{text: string, structured?: object, raw?: object}} answer   as returned by askDataAgent / answerFromToolResult
 * @returns {{ lines: string[], causes: {code: string, text: string, fix?: string}[], result: object, maps: boolean }}
 */
export function diagnoseAnswer(id, answer) {
  const text = String(answer.text || "");
  const lines = [];
  const causes = [];
  const out = (s = "") => lines.push(s);
  const cause = (c, t, fix = FIXES[c]) => { if (!causes.some((x) => x.code === c)) causes.push({ code: c, text: t, fix }); };
  const result = interpretAnswer(id, answer);

  // 1. What the data agent sent
  out("1. What the data agent sent");
  const raw = answer.raw;
  if (raw) {
    const blocks = (raw.content || []).map((b) => b?.type || "?");
    const texts = (raw.content || []).filter((b) => b?.type === "text").map((b) => String(b.text ?? ""));
    const others = blocks.filter((b) => b !== "text");
    if (raw.isError) { out("   ✖ the tool call returned isError: true (the data agent reported an error)"); cause("tool-error", "The data agent returned an error instead of an answer."); }
    if (texts.length === 1) out(`   ✔ 1 text block`);
    else if (texts.length > 1) out(`   ⚠ ${texts.length} text blocks (${texts.map((t) => fmt(t.length)).join(" + ")} characters), joined with a line break`);
    else out("   ✖ no text block");
    if (others.length) out(`   ⚠ also ${others.join(", ")} block(s), which the panel doesn't read`);
  }
  out(`   ${text ? "✔" : "✖"} answer text: ${plural(text.length, "character")}, ${plural(text ? text.split("\n").length : 0, "line")}`);
  if (answer.structured && typeof answer.structured === "object") {
    const keys = Object.keys(answer.structured);
    const holdsRecord = rowsFromJson(answer.structured).some((r) => Object.keys(mapRow(r).record).some((k) => k !== ID_FIELD));
    out(holdsRecord
      ? `   ✔ structuredContent holds a record (${plural(keys.length, "key")}); the server uses it first`
      : `   ✔ structuredContent: ${keys.slice(0, 6).join(", ") || "(empty)"}${keys.length > 6 ? ", …" : ""}: not a record (citation metadata), so the text is read`);
  }
  if (!text) cause("empty", "The answer text is empty.", "Run npm run fabric:check -- --ask \"Show quality event " + id + "\" to see what the data agent answers.");

  // 2. Where the record is
  out("");
  out("2. Where the record is in the answer");
  const decoded = (() => { const t = text.trim(); if (!/^".*"$/s.test(t)) return null; try { const v = JSON.parse(t); return typeof v === "string" ? v : null; } catch { return null; } })();
  if (decoded !== null) {
    out("   ⚠ the whole answer is one JSON string with the JSON inside it (encoded twice); the server decodes it first");
    cause("double-encoded", "The answer was a JSON string with the JSON inside it.", "Repaired automatically.");
  }
  const body = decoded ?? text;
  const loc = locateJson(body);
  let scan = null, candidate = "", base = 0;
  if (!loc) {
    const parsed = parseDataAgentAnswer(body);
    if (parsed.rows.length) out(`   ✔ no JSON, but ${parsed.format === "table" ? "a markdown table" : "Key: value lines"} (read as ${parsed.format})`);
    else {
      out("   ✖ no JSON object, markdown table or Key: value lines: the answer is prose");
      for (const l of showExcerpt(body)) out(l);
      if (text) cause("prose", "The answer has no record in it, only prose.");
    }
  } else {
    if (loc.fenced) out(`   ✔ a \`\`\`json block starts at ${where(body, loc.fenceAt)}${loc.fenceClosed ? "" : ", and is never closed"}`);
    out(`   ✔ the JSON starts at ${where(body, loc.start)}`);
    scan = scanJson(body, loc.start, loc.limit);
    base = loc.start;
    candidate = body.slice(loc.start, scan.end === -1 ? loc.limit : scan.end + 1);
    if (scan.open) {
      out(`   ✖ it never closes: the answer ends ${scan.endsInString ? "inside a value" : `with ${plural(scan.depth, "bracket")} still open`} after ${plural(body.length, "character")} (cut off)`);
      for (const l of showAt(body, Math.max(loc.start, loc.limit - 1))) out(l);
      cause("truncated", `The answer is cut off inside the JSON after ${plural(body.length, "character")}.`);
    } else {
      out(`   ✔ it closes at ${where(body, scan.end)} (${plural(candidate.length, "character")})`);
    }
  }

  // 3. Strict JSON check
  let strict = null;
  if (loc) {
    out("");
    out("3. Strict JSON check (JSON.parse, what the server tries first)");
    try {
      strict = JSON.parse(candidate);
      out("   ✔ valid JSON");
    } catch (err) {
      const m = /position (\d+)/.exec(err.message);
      const message = err.message.replace(/ in JSON at position.*$/, "").replace(/, ".*" is not valid JSON$/s, "");
      const first = scan.found[0];
      const pos = m ? base + Number(m[1]) : first ? first.pos : base + candidate.length;
      const f = scan.found.find((x) => x.pos === pos || x.pos === pos - 1) || (m ? null : first);
      const column = f?.column ?? columnAt(body, base, pos);
      const place = !column ? "" : f?.inKey ? `, in the column name ${column}` : f && ["control", "invalid-escape"].includes(f.kind) ? `, in the value of ${column}` : `, after the column ${column}`;
      out(`   ✖ ${message} at ${where(body, pos)}${place}`);
      for (const l of showAt(body, pos)) out(l);
      if (f || body[pos]) out(`         ${f ? KINDS[f.kind].what(f) : charName(body[pos])}`);
    }
  }

  // 4. Characters and syntax JSON doesn't allow
  if (scan) {
    out("");
    out("4. Characters and syntax JSON doesn't allow");
    const groups = new Map();
    for (const f of scan.found) {
      const label = KINDS[f.kind].what(f);
      if (!groups.has(label)) groups.set(label, { f, list: [] });
      groups.get(label).list.push(f);
    }
    if (!groups.size) out(scan.open ? "   ✔ none before the point where the answer stops" : "   ✔ none found");
    for (const [label, { f, list }] of groups) {
      const fixed = KINDS[f.kind].repaired;
      const at = list.slice(0, 3).map((x) => `${where(body, x.pos).replace("line ", "").replace(", column ", ":")}${placeOf(x)}`).join(", ");
      out(`   ✖ ${label}: ${list.length}× at ${at}${list.length > 3 ? ", …" : ""}  [${fixed ? "repaired by the server" : "not repaired"}]`);
      if (fixed) cause(fixed, `${REPAIR_LABELS[fixed][0].toUpperCase()}${REPAIR_LABELS[fixed].slice(1)}.`, "Repaired automatically (the server makes the same repair). To avoid it, tell the data agent to return valid JSON.");
      else cause(f.kind, `${label[0].toUpperCase()}${label.slice(1)} (${where(body, f.pos)}).`);
    }
  }

  // 5. Repairs
  let parsedValue = strict;
  if (loc && strict !== null) {
    out("");
    out("5. Repairs the server makes when strict JSON fails");
    out("   ✔ not needed");
  }
  if (loc && strict === null) {
    out("");
    out("5. Repairs the server makes when strict JSON fails");
    const { text: fixedText, fixes } = repairJson(candidate);
    try {
      parsedValue = JSON.parse(fixedText);
      out(`   ✔ after repairing ${fixes.map((k) => REPAIR_LABELS[k]).join("; ") || "nothing"}, it's valid JSON`);
    } catch (err) {
      const message = err.message.replace(/ in JSON at position.*$/, "").replace(/, ".*" is not valid JSON$/s, "");
      out(`   ✖ still not valid JSON after the repairs${fixes.length ? ` (${fixes.map((k) => REPAIR_LABELS[k]).join("; ")})` : ""}: ${message}`);
      out("     The server can't read it; the cause and fix are below.");
      if (!causes.some((c) => !c.fix?.startsWith("Repaired"))) cause("invalid-json", `It isn't valid JSON: ${message}.`, "Add to the data agent's instructions: \"Return only valid JSON.\" Then run this again.");
    }
  }

  // 6. Columns -> fields
  const rows = parsedValue !== null ? rowsFromJson(parsedValue) : loc ? [] : parseDataAgentAnswer(body).rows;
  if (rows.length || parsedValue !== null) {
    out("");
    out("6. Columns → panel fields");
    if (!rows.length) {
      out("   ✖ the JSON has no object with column names in it");
      cause("not-rows", "The JSON has no object with column names.");
    }
    rows.slice(0, 5).forEach((row, i) => {
      const cols = Object.keys(row);
      const known = cols.filter((c) => columnFor(c));
      const unknown = cols.filter((c) => !columnFor(c));
      const m = mapRow(row);
      const number = m.record[ID_FIELD];
      const prefix = rows.length > 1 ? `   record ${i + 1}: ` : "   ";
      if (m.notFound) { out(`${prefix}✖ notFound: true (the data agent says there's no such record)`); return; }
      if (number) out(`${prefix}${norm(number) === norm(id) ? "✔" : "✖"} Number "${number}" ${norm(number) === norm(id) ? "matches" : "isn't"} ${id}`);
      else out(`${prefix}⚠ no Number column (accepted only when it's the only record)`);
      out(`${prefix}${unknown.length ? "⚠" : "✔"} ${plural(cols.length, "column")}: ${fmt(known.length)} known${unknown.length ? `, ${fmt(unknown.length)} unknown and ignored: ${unknown.slice(0, 8).join(", ")}${unknown.length > 8 ? ", …" : ""}` : ""}`);
      const nested = cols.filter((c) => row[c] && typeof row[c] === "object");
      const knownFields = known.filter((c) => columnFor(c) !== ID_FIELD);
      if (!knownFields.length && nested.length) { out(`${prefix}✖ the values under ${nested.slice(0, 3).join(", ")} are objects: the record is nested one level down`); cause("nested", `The record is nested under "${nested[0]}".`); }
      else if (!knownFields.length) cause("no-known-columns", `None of the column names in the answer match a panel field (${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ", …" : ""}).`);
      else if (unknown.length) cause("unknown-columns", `Unknown columns are ignored: ${unknown.slice(0, 5).join(", ")}.`, FIXES["no-known-columns"]);
      const filled = FIELDS.filter((x) => m.record[x.key]).length;
      if (knownFields.length) out(`${prefix}✔ ${fmt(filled)} of ${fmt(FIELDS.length)} fields filled${m.unmapped.length ? `; ⚠ left empty: ${m.unmapped.map((u) => `${u.label} "${u.value}" (${u.reason})`).join("; ")}` : ""}`);
      if (number && norm(number) !== norm(id) && rows.length === 1) cause("id-mismatch", `The record's Number is "${number}", not "${id}", and the panel never shows a different record.`);
    });
    if (rows.length > 5) out(`   … and ${fmt(rows.length - 5)} more records`);
    if (rows.length > 1 && !rows.some((r) => norm(mapRow(r).record[ID_FIELD] || "") === norm(id))) {
      cause("id-mismatch", `None of the ${fmt(rows.length)} records has the Number "${id}".`);
    }
  }

  // Result
  out("");
  const maps = Boolean(result.record);
  if (maps) {
    const filled = FIELDS.filter((x) => result.record[x.key]).length;
    out(`Result: ✔ ${id} maps onto the panel (${fmt(filled)} of ${fmt(FIELDS.length)} fields, read as ${result.format}${result.repaired?.length ? `, after repairing ${result.repaired.map((k) => REPAIR_LABELS[k]).join("; ")}` : ""}).`);
  } else if (result.notFound) {
    out(`Result: ✖ Not found: the panel finds no record for ${id} in this answer.`);
    if (!causes.length && /couldn'?t find|could not find|not found|no (matching )?(record|event|result)/i.test(text)) cause("said-not-found", "The data agent says it couldn't find the record.", FIXES["id-mismatch"]);
  } else {
    out(`Result: ✖ The answer isn't a record the panel can read.`);
  }
  const shown = maps ? causes.filter((c) => c.code !== "id-mismatch") : causes;
  if (shown.length) {
    out("");
    out(maps ? "Notes:" : "Cause and fix:");
    for (const c of shown) {
      out(`   • ${c.text}`);
      if (c.fix) out(`     Fix: ${c.fix}`);
    }
  }
  return { lines, causes, result, maps };
}

const placeOf = (f) => !f.column ? "" : f.inKey ? ` (column name ${f.column})` : ["control", "invalid-escape"].includes(f.kind) ? ` (${f.column})` : ` (after ${f.column})`;

function columnAt(body, base, pos) {
  // The last key before pos (for errors the scan didn't record, such as an unexpected token).
  const before = body.slice(base, pos);
  const m = [...before.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].pop();
  return m ? m[1] : null;
}

function showExcerpt(text) {
  const t = text.slice(0, 300).replace(/\s+/g, " ").trim();
  return t ? [`       "${t}${text.length > 300 ? "…" : ""}"`] : [];
}

// ---------------------------------------------------------------- reading a saved answer
/** Read an answer saved by fabric:check --save, a raw tools/call result or JSON-RPC response, or plain answer text. */
export function readSavedAnswer(file) {
  const content = readFileSync(file, "utf8");
  let json = null;
  try { json = JSON.parse(content); } catch { /* plain text */ }
  const result = json?.result?.content ? json.result : Array.isArray(json?.content) ? json : null;
  if (result) return { answer: answerFromToolResult(result), id: typeof json.investigationId === "string" ? json.investigationId : null, saved: json };
  return { answer: { text: content.trim(), structured: null, raw: null }, id: null, saved: null };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, idArg] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!file) {
    console.log("Usage: npm run fabric:diagnose -- <saved answer file> [quality event number]");
    console.log("Save an answer with: npm run fabric:check -- EVT00017905 --save");
    process.exit(1);
  }
  let saved;
  try { saved = readSavedAnswer(file); } catch (err) { console.log(`Can't read ${file}: ${err.message}`); process.exit(1); }
  const id = idArg || saved.id || (saved.answer.text.match(/\bEVT\d{5,}\b/i) || [])[0];
  if (!id) { console.log("Add the quality event number: npm run fabric:diagnose -- <file> EVT00017905"); process.exit(1); }
  console.log(`Diagnosis of the data agent's answer for ${id} (${file}${saved.saved?.savedAt ? `, saved ${saved.saved.savedAt}` : ""})\n`);
  const d = diagnoseAnswer(id, saved.answer);
  console.log(d.lines.join("\n"));
  process.exit(d.maps ? 0 : 2);
}
