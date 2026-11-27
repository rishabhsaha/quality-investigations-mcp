// Pulls quality event fields (Agile PQM / Fabric column names) out of the user's own chat text.
//
// In Microsoft 365 Copilot the model fills the tool arguments itself. The model also passes the
// user's words verbatim as `chatContext`, and this module fills whatever the model left empty.
// It is also what lets the local mock host (which has no language model) fill the form from chat.
// Everything it fills is tagged "From chat" in the panel so the user reviews it before saving.
//
// It only fills the Event Originator's part of the record (WKI0000232 §7.1). It never infers Classification Level,
// Associated CAPA, Causes, Correction or Disposition: those are Quality Representative / Investigation Lead decisions.
// Root-cause and classification sentences are kept out of the Description, which must be factual.
import { OPTIONS, NO_MATERIAL } from "./schema.mjs";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NAME = String.raw`[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){0,2}`;
const EMAIL = String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`;

export function splitSentences(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z"'(])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const validDate = (y, m, d) => {
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? dt : null;
};

/** First date mentioned in the text, as YYYY-MM-DD (US m/d/y for slashes). */
export function findDate(text, now = new Date()) {
  const s = String(text || "");
  let m;
  if ((m = s.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})(?:[T\s]|\b)/))) {
    const d = validDate(+m[1], +m[2], +m[3]);
    if (d) return ymd(d);
  }
  if ((m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/))) {
    const d = validDate(+m[3], +m[1], +m[2]);
    if (d) return ymd(d);
  }
  if ((m = s.match(/(?<![\w-])(\d{1,2})-(\d{1,2})-(\d{2}|20\d{2})(?![\w-])/))) { // US 06-19-23
    const d = validDate(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
    if (d) return ymd(d);
  }
  const mon = MONTHS.join("|");
  if ((m = s.match(new RegExp(String.raw`(?<![\w-])(\d{1,2})-(${mon})-(\d{2}|20\d{2})(?![\w-])`, "i")))) { // Agile PQM 20-JUN-23
    const d = validDate(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
    if (d) return ymd(d);
  }
  const withYear = (month, day, year) => {
    const y = year ? +year : now.getFullYear();
    let d = validDate(y, month, day);
    if (d && !year && d > now) d = validDate(y - 1, month, day); // "Nov 30" said in January means last year
    return d ? ymd(d) : null;
  };
  if ((m = s.match(new RegExp(String.raw`\b(${mon})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d{2}))?`, "i")))) {
    const r = withYear(MONTHS.indexOf(m[1].toLowerCase()) + 1, +m[2], m[3]);
    if (r) return r;
  }
  if ((m = s.match(new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(${mon})[a-z]*\.?(?:,?\s+(20\d{2}))?\b`, "i")))) {
    const r = withYear(MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1], m[3]);
    if (r) return r;
  }
  if (/\b(today|this (morning|afternoon|evening)|tonight|earlier today)\b/i.test(s)) return ymd(now);
  if (/\b(yesterday|last night)\b/i.test(s)) return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  return null;
}

// ---------------------------------------------------------------- classifiers (WKI0000232 Appendix 3 and 4)
/** Event Source: what triggered the event. Returns null when the text doesn't say clearly. */
export function classifyEventSource(text) {
  const s = String(text || "");
  const complaint = /\bcomplain/i.test(s);
  if (complaint && /\b(consumer|shopper|end[- ]?user|patient|household)s?\b/i.test(s)) return "Consumer Complaint";
  if (complaint && /\b(customer|retailer|distributor|wholesaler|account)s?\b/i.test(s)) return "Customer Complaint";
  if (complaint) return null; // consumer or customer: let the user say
  if (/\b(FDA|regulator|agency|notified body|external)\b.{0,40}\b(audit|inspection)|\b(audit|inspection)\b.{0,40}\b(FDA|regulator|agency|notified body|external)\b|\b483\b/i.test(s)) return "Audit-External";
  if (/\binternal audit|\bself[- ]inspection|\baudit\b.{0,20}\binternal/i.test(s)) return "Audit-Internal";
  if (/\bmanagement review\b/i.test(s)) return "Management Review";
  if (/\bquality trends?\b|\btrigger levels?\b/i.test(s)) return "Quality Trends";
  if (/\bregulatory (change|update|monitoring)|\bnew regulation/i.test(s)) return "Regulatory Monitoring";
  if (/\b(supplier|vendor)s?\b|\bincoming inspection|\breceiving\b|\bcertificate of analysis|\bCoA\b/i.test(s)) return "Supplier";
  if (/\b(line \d|lines?\b|plant|shift|operators?|batch record|production|manufactur\w*|packag\w*|lab|QC|room|filler|mixer|press|sealer|warehouse|check-?weigher)\b/i.test(s) ||
      /\bwe (just )?(found|noticed|discovered|detected|observed|saw)\b/i.test(s)) return "Plant";
  return null;
}

/** Where Event Occurred: where it was detected, observed or took place. */
export function classifyWhereOccurred(text) {
  const s = String(text || "");
  if (/\bcomplain|\bin the field\b|\bleft (the )?site|\balready shipped|\bin distribution\b|\bat (the )?(customer|retailer|store)/i.test(s)) return "Distribution";
  if (/\bincoming\b|\breceiving\b|\breceived from (the |a |our )?(supplier|vendor)|\bgoods receipt/i.test(s)) return "Incoming";
  if (/\b(QC|labs?|laborator\w*|assay\w*|HPLC|stability|micro\w*|OOS|OOT)\b|\bout[- ]of[- ](spec|trend)/i.test(s)) return "QC Labs";
  if (/\b(preventive )?maintenance\b|\bPM\b/i.test(s)) return "Maintenance";
  if (/\b(formulat\w*|premix\w*|pre-mix\w*|base blend|compounding|making tank|batching tank)\b/i.test(s)) return "Formulation";
  if (/\b(packag\w*|filler|filling|fill (line|heads?)|label(l)?(ing|er)|cartons?|capp(er|ing)|sealer|sealing|blister|pouch\w*|check-?weigher|case packer|palleti\w*|underfill\w*|overfill\w*|under-?filled|over-?filled|bottl(e|es|ing))\b/i.test(s)) return "Packaging";
  if (/\b(manufactur\w*|production|gumm\w*|tablet press|compression|encapsulat\w*|coating|extru\w*|granulat\w*|mixer|mixing|pods?)\b/i.test(s)) return "Manufacturing";
  if (/\b(production planning|planning|schedul\w*|MRP)\b/i.test(s)) return "Planning";
  return null;
}

// ---------------------------------------------------------------- extraction
const COMMAND = /\b(start|open|create|log|raise|begin|initiate|file|set up|kick off|new)\b.{0,40}\b(investigation|record|event|deviation|NCR|ticket|form|EVT)\b/i;
const CONTAINMENT = /\b(quarantin\w*|on (qa |quality )?hold|placed on hold|put on hold|blocked|segregat\w*|stopped the line|line (was )?stopped|line stop|recall(ed)?|held back|retained samples|pulled from|maintenance ticket|ticket \d+ was (submitted|raised)|\b(was|were|been) notified\b)/i;
const NOT_DESCRIPTION = /\broot cause\b|\bcaused by\b|\bdue to\b|\b(corrective|preventive) action|\bCAPA\b|\b(annotation|low|medium|high)\s+(classification|event|risk)\b|\bclassif(y|ied|ication)\b/i;

function titleFrom(sentence) {
  let t = sentence
    .replace(/^(so|hi|hey|ok|okay),?\s+/i, "")
    .replace(/^(we|i|the team|operators?|qa|qc)\s+(just\s+)?(found|have|had|noticed|discovered|detected|observed|saw|identified|got|received)\s+(that\s+)?(an?\s+|some\s+|the\s+)?/i, "")
    .replace(/^on\s+[\w/-]+(?:\s+\d{4})?(?:,?\s+at\s+(?:\d{3,4}|\d{1,2}:\d{2})\s*(?:am|pm|hrs?)?)?,?\s+/i, "")
    .replace(/^there\s+(is|are|was|were)\s+(an?\s+|some\s+)?/i, "")
    .split(/,|;|\s[-–—]\s/)[0]
    .replace(/\s+(this (morning|afternoon|evening)|today|tonight|yesterday|last night|earlier today)\b/gi, "")
    .replace(/[.!?]+$/, "")
    .trim();
  if (!t) return null;
  t = t[0].toUpperCase() + t.slice(1);
  if (t.length > 90) t = t.slice(0, 90).replace(/\s+\S*$/, "") + "…";
  return t;
}

function cleanName(v) {
  if (!v) return null;
  if (v.includes("@")) return v.trim();
  const stop = /^(The|This|It|He|She|They|We|I|QA|QC|Line|Quality|Investigation|Lead|Originator|Is|Will)$/;
  const name = [];
  for (const w of v.trim().split(/\s+/)) { if (!/^[A-Z]/.test(w) || stop.test(w)) break; name.push(w); }
  return name.length ? name.join(" ") : null;
}

function findPerson(text, roles) {
  const role = `(?:${roles})`;
  const patterns = [
    new RegExp(String.raw`\b${role}\s*(?:is|will be|should be|:|=|-)\s*(${EMAIL}|${NAME})`, "i"),
    new RegExp(String.raw`(${NAME})\s+(?:is|will be)\s+(?:the\s+|our\s+)?${role}\b`),
  ];
  for (const re of patterns) {
    const m = text.match(re);
    const v = cleanName(m?.[1]);
    if (v) return v;
  }
  return null;
}

function findLead(text) {
  return findPerson(text, String.raw`investigation lead|lead investigator|investigator|IL`) ||
    cleanName((text.match(new RegExp(String.raw`\bassign(?:ed)?\s+(?:it\s+|this\s+|the investigation\s+)?to\s+(${EMAIL}|${NAME})`, "i")) || [])[1]) ||
    cleanName((text.match(new RegExp(String.raw`(${NAME})\s+(?:will|is going to|is to|should)\s+(?:own|lead|investigate)\b`)) || [])[1]);
}

/**
 * @returns {{ fields: Record<string,string>, extracted: string[] }}  keys are Fabric / Agile PQM column names
 */
export function extractFromText(text, { now = new Date() } = {}) {
  const raw = String(text || "").slice(0, 20000);
  const fields = {};
  const sentences = splitSentences(raw).filter((s) => !COMMAND.test(s) || s.split(/\s+/).length > 14);
  const factual = sentences.filter((s) => !(s.endsWith("?") && /\byou\b/i.test(s)));
  const body = factual.join(" ");
  let m;

  // Affected items. Lot / item numbers must contain a digit, so "the lot is on hold" is not a lot number.
  const lots = [...body.matchAll(/\b(?:lots?|batch(?:es)?)(?:\s*(?:number|no\.?|#|id|code))?\s*(?:is|was|=|:|#)?\s*((?=[A-Z0-9\-/]*\d)[A-Z0-9][A-Z0-9\-/]{2,30})/gi)]
    .map((x) => x[1].replace(/[-/]+$/, ""));
  if (lots.length) fields.LotNumberAffectedItems = [...new Set(lots)].join(", ");
  if (/\bNOMATERIAL\b|\bno (material|product)s? (was |were |is |are )?(impacted|affected|involved)\b/i.test(body)) {
    fields.ItemNumberAffectedItems = NO_MATERIAL;
  } else {
    const items = [...body.matchAll(/\b(?:item|SKU|material)(?:\s*(?:number|no\.?|#|code))?\s*(?:is|was|=|:|#)?\s*((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,20})/gi)].map((x) => x[1]);
    if (items.length) fields.ItemNumberAffectedItems = [...new Set(items)].join(", ");
  }
  if ((m = body.match(/\b(?:about|approx(?:imately)?\.?|around|roughly|~|some|over|nearly)?\s*(\d[\d,]*(?:\.\d+)?)\s*(units?|bottles?|cases?|pcs|pieces?|kg|kilograms?|lbs?|pounds?|pallets?|tablets?|capsules?|cartons?|pouches?|vials?|boxes?|bags?|drums?|cans?|tubes?|jars?|liters?|litres?|gallons?|gummies)\b/i))) {
    fields.QuantityOfImpactedMaterialAffectedItems = `${m[1]} ${m[2]}`;
  }
  if ((m = body.match(/\bproduct(?:\s+name)?\s*(?:is|was|:|=)\s*([^,.;\n]{3,60})/i))) {
    fields.ItemDescriptionAffectedItems = m[1].trim();
  } else {
    // "bottles of X", "tablets for X", and "caps/labels/lids on X" (packaging components sit on the product).
    const PACK = String.raw`bottles|tablets|capsules|pouches|cartons|tubes|jars|cans|vials|bags|boxes|units|gummies`;
    const TAIL = String.raw`(?:the\s+)?([A-Za-z0-9][\w .%-]{2,50}?)(?=[,.;]|\s+(?:on|in|at|from|were|was|are|is|that)\b|$)`;
    m = body.match(new RegExp(String.raw`\b(?:${PACK})\s+(?:of|for)\s+` + TAIL, "i")) ||
        body.match(new RegExp(String.raw`\b(?:caps|labels|lids|closures)\s+on\s+` + TAIL, "i"));
    if (m && !/\b(line|shift|morning|today|yesterday|night|site|plant|sealer|filler|capper|labeler|press|machine|mixer|station|heads?|conveyor)\b/i.test(m[1])) {
      fields.ItemDescriptionAffectedItems = m[1].trim();
    }
  }

  // Event
  const date = findDate(body, now);
  if (date) fields.DateOfDiscoveryEventDetail = date;
  const source = classifyEventSource(body);
  if (source) fields.EventSource = source;
  const where = classifyWhereOccurred(body);
  if (where) fields.WhereEventOccurredEventDetail = where;
  if ((m = body.match(/\b([A-Z][A-Za-z]+_\d{3,5})\b/)) || (m = body.match(/\b(?:reporting\s+)?site\s*(?:is|:|=)\s*([A-Z][\w-]{2,40})/))) {
    fields.ReportingSiteEventDetail = m[1];
  }
  if ((m = body.match(/\bSBU\s*(?:is|:|=)?\s*([A-Z]{2,}(?:\s*-\s*[A-Z][A-Za-z]+)?)/))) fields.SbuEventDetail = m[1].replace(/\s*-\s*/, " - ");
  if ((m = body.match(/\bbrands?\s*(?:is|are|:|=)\s*([^,.;\n]{2,60})/i))) fields.BrandsEventDetail = m[1].trim();
  const originator = findPerson(body, String.raw`originator|event originator|reported by|raised by`);
  if (originator) fields.Originator = originator;
  const qr = findPerson(body, String.raw`quality representative|quality rep|QR`);
  if (qr) fields.QualityRepresentative = qr;
  const lead = findLead(body);
  if (lead) fields.InvestigationLeadEventClassification = lead;

  // Sentence-level fields; facts that are left describe the event.
  const people = [originator, qr, lead].filter(Boolean);
  const containment = [], description = [];
  for (const s of factual) {
    const words = s.split(/\s+/).length;
    if (CONTAINMENT.test(s)) containment.push(s);
    else if (NOT_DESCRIPTION.test(s)) continue;
    else if (words < 16 && people.some((p) => s.includes(p))) continue;
    else if (words < 12 && /\b(item|SKU|site|SBU|brands?)\b/i.test(s) && !/\b(found|observed|detected|noticed)\b/i.test(s)) continue;
    else description.push(s);
  }
  if (containment.length) fields.ContainmentActionEventDetail = containment.join(" ").slice(0, 4000);
  if (description.length) {
    fields.DescriptionEventDetail = description.join(" ").slice(0, 4000);
    const title = titleFrom(description[0]);
    if (title) fields.Title = title;
  }

  for (const [k, v] of Object.entries(fields)) {
    if (OPTIONS[k] && !OPTIONS[k].includes(v)) delete fields[k];
  }
  return { fields, extracted: Object.keys(fields) };
}
