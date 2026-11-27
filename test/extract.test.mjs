import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFromText, findDate, classifyEventSource, classifyWhereOccurred } from "../server/extract.mjs";

const now = new Date("2026-11-25T10:00:00");
const x = (t) => extractFromText(t, { now }).fields;

test("event description: lot, quantity, discovery date, Event Source, Where Event Occurred, title; the 'start' command is ignored", () => {
  const f = x("We found underfilled 500 mL bottles on Line 3 this morning, lot L2611-07A, about 800 units. " +
    "Check-weigher rejects jumped to 4% on fill heads 5 and 6.\nStart a new quality event.");
  assert.equal(f.LotNumberAffectedItems, "L2611-07A");
  assert.equal(f.QuantityOfImpactedMaterialAffectedItems, "800 units");
  assert.equal(f.DateOfDiscoveryEventDetail, "2026-11-25");
  assert.equal(f.EventSource, "Plant");
  assert.equal(f.WhereEventOccurredEventDetail, "Packaging");
  assert.equal(f.Title, "Underfilled 500 mL bottles on Line 3");
  assert.doesNotMatch(f.DescriptionEventDetail, /Start a new/);
  assert.equal(f.ClassificationLevelEventClassification, undefined, "classification is the Quality Representative's call");
});

test("follow-up details: containment (incl. notification), item number, site, SBU, people", () => {
  const f = x("The lot is on QA hold and the line was stopped. Item number is 30012345. Reporting site is York_1004, SBU HW - Laundry. " +
    "Priya Shah is the quality representative. Jordan Patel is the originator. The supervisor was notified at 07:00.");
  assert.equal(f.ContainmentActionEventDetail, "The lot is on QA hold and the line was stopped. The supervisor was notified at 07:00.");
  assert.equal(f.ItemNumberAffectedItems, "30012345");
  assert.equal(f.ReportingSiteEventDetail, "York_1004");
  assert.equal(f.SbuEventDetail, "HW - Laundry");
  assert.equal(f.QualityRepresentative, "Priya Shah");
  assert.equal(f.Originator, "Jordan Patel");
  assert.equal(f.DescriptionEventDetail, undefined, "role and site statements are not the event description");
});

test("the sample event's own words: US date, lab location, NOMATERIAL, title without the date prefix", () => {
  const f = x("On 06-19-23 at 0821 the VMS Lab BioCold Room went above the acceptable range for humidity (>65%RH) and remains out of range " +
    "for a timeframe exceeding 24 hours. No material was impacted. VMS Manager and Maintenance team were notified. Maintenance ticket 10581640 was submitted.");
  assert.equal(f.DateOfDiscoveryEventDetail, "2023-06-19");
  assert.equal(f.WhereEventOccurredEventDetail, "QC Labs");
  assert.equal(f.ItemNumberAffectedItems, "NOMATERIAL");
  assert.equal(f.LotNumberAffectedItems, undefined);
  assert.match(f.Title, /^The VMS Lab BioCold Room went above/);
  assert.match(f.ContainmentActionEventDetail, /Maintenance team were notified\. Maintenance ticket 10581640/);
});

test("complaints, supplier and audit sources; root cause and classification stay out of the description", () => {
  let f = x("A consumer complained about leaking caps on Fabric Softener 1 L, batch FS-2610-114. Root cause is probably the capper. This is a High classification.");
  assert.equal(f.EventSource, "Consumer Complaint");
  assert.equal(f.WhereEventOccurredEventDetail, "Distribution");
  assert.equal(f.ItemDescriptionAffectedItems, "Fabric Softener 1 L");
  assert.equal(f.DescriptionEventDetail, "A consumer complained about leaking caps on Fabric Softener 1 L, batch FS-2610-114.");
  f = x("Supplier CoA for premix lot R-5512 showed assay 91.2% at incoming inspection.");
  assert.equal(f.EventSource, "Supplier");
  assert.equal(f.WhereEventOccurredEventDetail, "Incoming");
  assert.equal(classifyEventSource("Walmart reported a complaint about torn cartons"), null, "complaint without consumer/customer words: let the user pick");
  assert.equal(classifyEventSource("Retailer complaint about torn cartons"), "Customer Complaint");
  assert.equal(classifyEventSource("FDA inspection observation on cleaning records"), "Audit-External");
  assert.equal(classifyEventSource("Finding from the internal audit of the warehouse"), "Audit-Internal");
  assert.equal(classifyWhereOccurred("gummies stuck together after the depositor"), "Manufacturing");
  assert.equal(classifyWhereOccurred("base blend viscosity out of range in the making tank"), "Formulation");
});

test("nothing to extract from a bare command", () => {
  assert.deepEqual(x("Start a new quality event."), {});
});

test("findDate formats, including Agile PQM's 20-JUN-23", () => {
  assert.equal(findDate("on 2026-11-02", now), "2026-11-02");
  assert.equal(findDate("on 11/02/2026", now), "2026-11-02");
  assert.equal(findDate("found 06-19-23 at 0821", now), "2023-06-19");
  assert.equal(findDate("discovered 20-JUN-23", now), "2023-06-20");
  assert.equal(findDate("Nov 19", now), "2026-11-19");
  assert.equal(findDate("yesterday", now), "2026-11-24");
  assert.equal(findDate("fill heads 5-6, lot L2611-07A, lot FS-2610-114", now), null);
});
