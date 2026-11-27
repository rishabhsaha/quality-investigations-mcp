// Field catalogue for a quality event (an EVT record in Agile PQM), keyed by the column names the Fabric
// data agent returns, e.g. { "Number": "EVT00017905", "EventSource": "Plant", ... }.
//
// Everything else is generated from FIELDS: the side panel's sections and controls, the tools' input schemas,
// validation, the question sent to the Fabric data agent and the mapping of its answer. To change the panel,
// edit FIELDS; give a field `options` to turn its text box into a drop-down.
//
// Drop-down values: Church & Dwight WKI0000232 "GWKI: Processing Quality Events" Rev 009 (workflow statuses
// Appendix 1, Event Source Appendix 3, Where Event Occurred Appendix 4, Regulatory Profile Appendix 8,
// Disposition Appendix 9, classification levels §7.2.2). The controlled document in Agile is the source of truth.
// Fields whose value lists weren't available (Impacted QMS Area, impact ratings, Causes, sites, SBU) are text boxes.

export const ID_FIELD = "Number";
export const NO_MATERIAL = "NOMATERIAL";

export const STATUSES = ["Initiate", "Evaluate", "Investigate", "Approval", "Additional Approval", "Action", "Verify", "Closed"];
export const EVENT_SOURCES = [
  "Audit-External", "Audit-Internal", "Consumer Complaint", "Customer Complaint", "Management Review",
  "Plant", "Quality Trends", "Regulatory Monitoring", "Supplier", "Other",
];
export const WHERE_OCCURRED = ["Distribution", "Formulation", "Incoming", "Maintenance", "Manufacturing", "Packaging", "Planning", "QC Labs", "Other"];
export const CLASSIFICATION_LEVELS = ["Annotation", "Low", "Medium", "High"];
export const REGULATORY_PROFILES = [
  "Animal Nutrition", "Cosmetic", "Dietary Supplement", "EPA", "Food", "Homeopathic Medicine", "Medical Device",
  "Natural Product", "Non-Regulated", "OTC Drug", "Pharmaceutical Drug",
];
export const DISPOSITIONS = ["Accept – Investigation Confirmed in Spec", "Concession", "Hold", "Regrade", "Return", "Rework", "Scrap"];
const YES_NO = ["Yes", "No"];

/** Panel sections, in order. `later` sections start collapsed for a new event (they're filled after Evaluate). */
export const SECTIONS = [
  { id: "event", title: "Event", note: "Event Originator · WKI0000232 §7.1.4" },
  { id: "items", title: "Affected items", note: "§7.1.5 · item and lot, or NOMATERIAL if no material is impacted" },
  { id: "classification", title: "Classification", note: "Quality Representative · §7.2", later: true },
  { id: "investigation", title: "Investigation and correction", note: "Investigation Lead · §7.3–7.4", later: true },
  { id: "history", title: "Record history", note: "Set by the Agile PQM workflow (read-only)", later: true },
];

// type: text | textarea | select | date | datetime | number.  readOnly: shown, never edited or accepted as input.
// required: true, or "unlessNoMaterial".  hint: placeholder.  model: extra guidance in the tool schema.
const f = (key, section, label, type, extra = {}) => ({ key, section, label, type, ...extra });

export const FIELDS = [
  // Event (Event Originator)
  f("Title", "event", "Title", "text", { full: true, max: 200, hint: "e.g. Lab NC (BioCold Room OOT for Humidity)", model: "Short title of the quality event." }),
  f("EventSource", "event", "Event Source", "select", {
    options: EVENT_SOURCES, required: true,
    model: "Origin or trigger of the event (WKI0000232 App. 3): Plant = identified at a manufacturing site; Supplier = supplier " +
      "notification or incoming inspection; Consumer Complaint = end user; Customer Complaint = retailer or distributor; " +
      "Audit-Internal; Audit-External; Management Review; Quality Trends; Regulatory Monitoring; Other.",
  }),
  f("WhereEventOccurredEventDetail", "event", "Where Event Occurred", "select", {
    options: WHERE_OCCURRED, required: true,
    model: "Where it was detected, observed or took place (App. 4): Formulation, Manufacturing (inside primary packaging, e.g. gummy, pod), " +
      "Packaging, QC Labs, Incoming (receiving/inspection), Maintenance, Planning, Distribution (left site control), Other.",
  }),
  f("ReportingSiteEventDetail", "event", "Reporting Site", "text", { hint: "e.g. York_1004" }),
  f("SbuEventDetail", "event", "SBU", "text", { hint: "e.g. HW - VMS" }),
  f("DateEventOccuredEventDetail", "event", "Date Event Occurred", "date"),
  f("DateOfDiscoveryEventDetail", "event", "Date of Discovery", "date"),
  f("Originator", "event", "Originator", "text"),
  f("QualityRepresentative", "event", "Quality Representative", "text"),
  f("DescriptionEventDetail", "event", "Description", "textarea", {
    required: true, full: true, hint: "Observed vs. requirement; when, where, how detected, by whom (role), how much. Facts only.",
    model: "Factual description: what was observed vs. the requirement, when, where, how it was detected, by whom (role) and how much. " +
      "No root cause, blame or classification words.",
  }),
  f("ContainmentActionEventDetail", "event", "Containment Action(s)", "textarea", {
    required: true, full: true, hint: "What, when, by whom; where held material is now",
    model: "Containment actions taken: what, when, by whom, and where held material is now.",
  }),
  f("BrandsEventDetail", "event", "Brands", "text"),
  f("OtherPotentiallyImpactedPlantsEventDetail", "event", "Other Potentially Impacted Plants", "text"),

  // Affected items
  f("ItemNumberAffectedItems", "items", "Item Number", "text", {
    required: true, max: 200, hint: "Item number, or NOMATERIAL",
    model: "Affected item number(s). NOMATERIAL only when no material at all is impacted. Never invent one.",
  }),
  f("LotNumberAffectedItems", "items", "Lot Number", "text", {
    required: "unlessNoMaterial", max: 200, model: "Affected lot number(s); required unless the item is NOMATERIAL. Never invent one.",
  }),
  f("ItemDescriptionAffectedItems", "items", "Item Description", "text", { full: true }),
  f("ItemTypeAffectedItems", "items", "Item Type", "text"),
  f("QuantityOfImpactedMaterialAffectedItems", "items", "Quantity of Impacted Material", "text", { hint: "e.g. 800 units" }),
  f("DispositionAffectedItems", "items", "Disposition", "select", {
    options: DISPOSITIONS, model: "Product/material disposition (App. 9), decided by the Investigation Lead / QR. Only when the user states it.",
  }),
  f("SupplierCms", "items", "Supplier / CMS", "text"),

  // Classification (Quality Representative)
  f("ClassificationLevelEventClassification", "classification", "Classification Level", "select", {
    options: CLASSIFICATION_LEVELS, model: "Set by the Quality Representative per WKI0000234. Only when the user states it; never infer it.",
  }),
  f("ImpactedQmsAreaEventClassification", "classification", "Impacted QMS Area", "text", { hint: "e.g. Laboratory Controls" }),
  f("RegulatoryProfileEventClassification", "classification", "Regulatory Profile", "select", { options: REGULATORY_PROFILES }),
  f("RegulatoryImpactEventClassification", "classification", "Regulatory Impact", "text", { max: 40 }),
  f("BusinessImpactEventClassification", "classification", "Business Impact", "text", { max: 40 }),
  f("ConsumerCustomerImpactEventClassification", "classification", "Consumer / Customer Impact", "text", { max: 40 }),
  f("InternalProcessImpactEventClassification", "classification", "Internal Process Impact", "text", { max: 40 }),
  f("CostOfPoorQualityEventClassification", "classification", "Cost of Poor Quality", "number"),
  f("BusinessImpactRationaleEventClassification", "classification", "Business Impact Rationale", "textarea", { full: true }),
  f("AssociatedCaPaEventClassification", "classification", "Associated CAPA", "select", {
    options: YES_NO, model: "Decided by the Quality Representative (Promote to CAPA?). Only when the user states it.",
  }),
  f("AdditionalApprovalRequiredEventClassification", "classification", "Additional Approval Required", "select", { options: YES_NO }),
  f("Impact_to_qms", "classification", "Impact to QMS", "text", { full: true }),

  // Investigation (Investigation Lead)
  f("InvestigationLeadEventClassification", "investigation", "Investigation Lead", "text"),
  f("Investigating_site", "investigation", "Investigating Site", "text"),
  f("InvestigationStartDate", "investigation", "Investigation Start Date", "date"),
  f("InvestigationEndDate", "investigation", "Investigation End Date", "date"),
  f("InvestigationDueDateEventClassification", "investigation", "Investigation Due Date", "date"),
  f("Causes", "investigation", "Causes", "text", { hint: "e.g. Environment", model: "Cause category found by the investigation. Only when the user states it." }),
  f("CorrectionEventClassification", "investigation", "Correction", "textarea", { full: true }),

  // Record history (Agile PQM workflow; read-only)
  f("Status", "history", "Status", "text", { readOnly: true, known: STATUSES }),
  f("DateOriginated", "history", "Date Originated", "date", { readOnly: true }),
  f("DateSubmitted", "history", "Date Submitted", "date", { readOnly: true }),
  f("DateReleased", "history", "Date Released", "date", { readOnly: true }),
  f("Approval_date", "history", "Approval Date", "date", { readOnly: true }),
  f("Additional_approval_date", "history", "Additional Approval Date", "date", { readOnly: true }),
  f("Action_date", "history", "Action Date", "date", { readOnly: true }),
  f("FinalCompleteDate", "history", "Final Complete Date", "datetime", { readOnly: true }),
  f("Orig_investn_due_date", "history", "Original Investigation Due Date", "date", { readOnly: true }),
  f("Num_of_extns", "history", "Number of Extensions", "number", { readOnly: true }),
  f("Last_extn_approval_date", "history", "Last Extension Approval Date", "date", { readOnly: true }),
];

export const FIELD_BY_KEY = Object.fromEntries(FIELDS.map((x) => [x.key, x]));
export const LABELS = Object.fromEntries([[ID_FIELD, "Number"], ...FIELDS.map((x) => [x.key, x.label])]);
export const ALL_KEYS = FIELDS.map((x) => x.key);
export const EDITABLE_FIELDS = FIELDS.filter((x) => !x.readOnly).map((x) => x.key);
export const READONLY_FIELDS = FIELDS.filter((x) => x.readOnly).map((x) => x.key);
/** The Event Originator's part of the form (what a new event from chat fills). */
export const ORIGINATOR_FIELDS = FIELDS.filter((x) => !x.readOnly && (x.section === "event" || x.section === "items")).map((x) => x.key);
export const OPTIONS = Object.fromEntries(FIELDS.filter((x) => x.options).map((x) => [x.key, x.options]));
export const REQUIRED_FIELDS = FIELDS.filter((x) => x.required === true).map((x) => x.key);
export const REQUIRED_UNLESS_NO_MATERIAL = FIELDS.filter((x) => x.required === "unlessNoMaterial").map((x) => x.key);
/** Columns asked of the Fabric data agent, in the order the data agent returns them (the Agile PQM export). */
export const COLUMNS = [
  "Number", "EventSource", "ReportingSiteEventDetail", "DescriptionEventDetail", "Status", "DateOfDiscoveryEventDetail",
  "ClassificationLevelEventClassification", "Title", "SbuEventDetail", "DateEventOccuredEventDetail", "ItemNumberAffectedItems",
  "LotNumberAffectedItems", "DateOriginated", "DateSubmitted", "DateReleased", "Originator", "QualityRepresentative",
  "ContainmentActionEventDetail", "WhereEventOccurredEventDetail", "OtherPotentiallyImpactedPlantsEventDetail",
  "InvestigationLeadEventClassification", "InvestigationDueDateEventClassification", "ImpactedQmsAreaEventClassification",
  "RegulatoryProfileEventClassification", "CostOfPoorQualityEventClassification", "AssociatedCaPaEventClassification",
  "AdditionalApprovalRequiredEventClassification", "BusinessImpactEventClassification", "BusinessImpactRationaleEventClassification",
  "ConsumerCustomerImpactEventClassification", "CorrectionEventClassification", "InternalProcessImpactEventClassification",
  "FinalCompleteDate", "SupplierCms", "RegulatoryImpactEventClassification", "DispositionAffectedItems", "ItemDescriptionAffectedItems",
  "ItemTypeAffectedItems", "QuantityOfImpactedMaterialAffectedItems", "BrandsEventDetail", "InvestigationStartDate", "InvestigationEndDate",
  "Action_date", "Approval_date", "Additional_approval_date", "Investigating_site", "Causes", "Orig_investn_due_date", "Num_of_extns",
  "Last_extn_approval_date", "Impact_to_qms",
];
if (COLUMNS.length !== ALL_KEYS.length + 1 || ![ID_FIELD, ...ALL_KEYS].every((k) => COLUMNS.includes(k))) {
  throw new Error("schema.mjs: COLUMNS and FIELDS must list the same columns");
}
export const isNoMaterial = (item) => String(item || "").trim().toUpperCase() === NO_MATERIAL;

// ---------------------------------------------------------------- value normalisation (model input and Fabric answers)
export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const singular = (s) => s.replace(/s$/, "");
const SYNONYMS = {
  EventSource: { internalaudit: "Audit-Internal", externalaudit: "Audit-External", selfinspection: "Audit-Internal" },
  WhereEventOccurredEventDetail: {
    lab: "QC Labs", laboratory: "QC Labs", qc: "QC Labs", qclaboratory: "QC Labs", receiving: "Incoming",
    incominginspection: "Incoming", production: "Manufacturing", pm: "Maintenance", preventivemaintenance: "Maintenance",
  },
  DispositionAffectedItems: { accept: "Accept – Investigation Confirmed in Spec", accepted: "Accept – Investigation Confirmed in Spec" },
  RegulatoryProfileEventClassification: { otc: "OTC Drug", nonregulated: "Non-Regulated", supplement: "Dietary Supplement" },
};
const YES = /^(yes|y|true|1|required)$/;
const NO = /^(no|n|false|0|notrequired|none)$/;

/** Canonical drop-down (or known) value for `key`, or null when the value fits no option. */
export function normalizeOption(key, value) {
  const list = OPTIONS[key] || FIELD_BY_KEY[key]?.known;
  if (!list) return null;
  const n = norm(value);
  if (!n) return null;
  const hit = list.find((o) => norm(o) === n) || list.find((o) => singular(norm(o)) === singular(n));
  if (hit) return hit;
  if (list === YES_NO) return YES.test(n) ? "Yes" : NO.test(n) ? "No" : null;
  return SYNONYMS[key]?.[n] || SYNONYMS[key]?.[singular(n)] || null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n) => String(n).padStart(2, "0");
const realDate = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
};

/**
 * Parse the date formats Agile PQM / Fabric use: "20-JUN-23", "02-AUG-2023 00:08:26", ISO "2023-06-20[T…]", US "6/20/2023".
 * @returns {{ date: string, time: string|null } | null}
 */
export function parseDate(value) {
  const s = String(value ?? "").trim();
  let m, date = null;
  const time = (s.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/) || []).slice(1);
  if ((m = s.match(/^(\d{1,2})[-\s/]([A-Za-z]{3})[A-Za-z]*[-\s/,]+(\d{2}|\d{4})\b/))) {
    const mon = MONTHS.indexOf(m[2].toLowerCase()) + 1;
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    if (mon) date = realDate(y, mon, Number(m[1]));
  } else if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/))) {
    date = realDate(+m[1], +m[2], +m[3]);
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/))) {
    date = realDate(+m[3], +m[1], +m[2]);
  }
  if (!date) return null;
  return { date, time: time.length && time[0] !== undefined ? `${pad(time[0])}:${time[1]}:${time[2] ?? "00"}` : null };
}

/** Normalise one value for a field. Returns { value } or { invalid: reason }. Empty input returns { value: "" }. */
export function normalizeValue(key, raw) {
  const field = FIELD_BY_KEY[key];
  if (!field) return { invalid: "unknown field" };
  if (raw === null || raw === undefined) return { value: "" };
  if (typeof raw === "object") return { invalid: "must be text" };
  const s = String(raw).trim();
  if (!s) return { value: "" };
  if (OPTIONS[key]) {
    const v = normalizeOption(key, s);
    return v ? { value: v } : { invalid: `isn't one of: ${OPTIONS[key].join(", ")}` };
  }
  if (field.known) return { value: normalizeOption(key, s) || s.slice(0, 100) };
  if (field.type === "date" || field.type === "datetime") {
    const d = parseDate(s);
    if (!d) return field.readOnly ? { value: s.slice(0, 40) } : { invalid: "must be a date (YYYY-MM-DD)" };
    return { value: field.type === "datetime" && d.time ? `${d.date} ${d.time}` : d.date };
  }
  if (field.type === "number") {
    const n = s.replace(/[$,\s]/g, "");
    if (/^-?\d+(\.\d+)?$/.test(n)) return { value: n };
    return field.readOnly ? { value: s.slice(0, 40) } : { invalid: "must be a number" };
  }
  const max = field.type === "textarea" ? 4000 : field.max || 400;
  if (s.length > max) return { invalid: `is longer than ${max} characters` };
  return { value: s };
}

// ---------------------------------------------------------------- tool input schema and validation
function propertyFor(x) {
  const desc = [x.label + ".", x.model, x.type === "date" ? "Format YYYY-MM-DD." : ""].filter(Boolean).join(" ");
  return x.options ? { type: "string", enum: x.options, description: desc } : { type: "string", description: desc };
}
/** JSON Schema properties for the editable fields, shared by open_investigation_panel, update_investigation_draft and save_investigation. */
export const EVENT_PROPERTIES = Object.fromEntries(FIELDS.filter((x) => !x.readOnly).map((x) => [x.key, propertyFor(x)]));

/** Missing required fields (labels), applying the NOMATERIAL rule for Lot Number. */
export function missingRequired(values) {
  const missing = REQUIRED_FIELDS.filter((k) => !values[k]);
  if (!isNoMaterial(values.ItemNumberAffectedItems)) missing.push(...REQUIRED_UNLESS_NO_MATERIAL.filter((k) => !values[k]));
  return missing;
}

/**
 * Validate editable fields. Read-only and unknown keys are ignored (the Agile PQM workflow owns them).
 * @returns {{ errors: string[], clean: Record<string,string> }}  clean holds non-empty, normalised values
 */
export function validateEvent(input = {}, { partial = false } = {}) {
  const errors = [];
  const clean = {};
  for (const key of EDITABLE_FIELDS) {
    if (!(key in input)) continue;
    const r = normalizeValue(key, input[key]);
    if (r.invalid) errors.push(`${LABELS[key]} ${r.invalid}`);
    else if (r.value) clean[key] = r.value;
  }
  if (!partial) for (const k of missingRequired(clean)) errors.push(`${LABELS[k]} is required` + (k === "LotNumberAffectedItems" ? ` (or set Item Number to ${NO_MATERIAL})` : ""));
  return { errors, clean };
}
