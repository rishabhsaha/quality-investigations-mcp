// Renders the side panel's form sections from the field catalogue (server/schema.mjs), and the compact schema the
// panel's script needs. Both are inlined into the widget HTML when it is served, so the panel stays a static page.
import { FIELDS, SECTIONS, OPTIONS, REQUIRED_FIELDS, REQUIRED_UNLESS_NO_MATERIAL, NO_MATERIAL, ID_FIELD } from "./schema.mjs";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function control(x) {
  const req = x.required === true
    ? ' <span class="req">*</span>'
    : x.required ? ` <span class="req" title="Required unless Item Number is ${NO_MATERIAL}">*</span>` : "";
  const head = `<span>${esc(x.label)}${req}<span class="src" id="src-${x.key}" hidden></span></span>`;
  const ph = x.hint ? ` placeholder="${esc(x.hint)}"` : "";
  let el;
  if (x.readOnly) el = `<input name="${x.key}" readonly tabindex="-1" />`;
  else if (x.type === "select") el = `<select name="${x.key}"></select>`;
  else if (x.type === "textarea") el = `<textarea name="${x.key}" maxlength="4000"${ph}></textarea>`;
  else if (x.type === "date") el = `<input name="${x.key}" type="date" />`;
  else if (x.type === "number") el = `<input name="${x.key}" inputmode="decimal" maxlength="20"${ph} />`;
  else el = `<input name="${x.key}" maxlength="${x.max || 400}"${ph} />`;
  return `<label${x.full || x.type === "textarea" ? ' class="full"' : ""}>${head}${el}</label>`;
}

export function renderFormSections() {
  return SECTIONS.map((s) => {
    const fields = FIELDS.filter((x) => x.section === s.id);
    return `<details class="section" id="sec-${s.id}"${s.later ? "" : " open"}>` +
      `<summary><span class="sec-title">${esc(s.title)}</span><span class="sec-note">${esc(s.note)}</span><span class="sec-count" id="count-${s.id}"></span></summary>` +
      `<div class="grid">\n${fields.map(control).join("\n")}\n</div></details>`;
  }).join("\n");
}

/** What the panel's script needs to know about the fields. */
export function panelSchema() {
  return {
    idField: ID_FIELD,
    noMaterial: NO_MATERIAL,
    fields: FIELDS.map(({ key, label, section, type, readOnly }) => ({ key, label, section, type, ...(readOnly && { readOnly: true }) })),
    sections: SECTIONS.map(({ id, title, later }) => ({ id, title, ...(later && { later: true }) })),
    options: OPTIONS,
    required: REQUIRED_FIELDS,
    requiredUnlessNoMaterial: REQUIRED_UNLESS_NO_MATERIAL,
  };
}
