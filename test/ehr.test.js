import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseEhr, sniffEhrFormat } from "../lib/ehr/index.js";
import { parseXml } from "../lib/ehr/xml.js";
import { detectMime, decodeText } from "../lib/filetypes.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url), "utf8");

test("HL7 v2 ADT: demographics, typed components, escapes", () => {
  const r = parseEhr(sample("adt-a01.hl7"));
  assert.equal(r.schema_id, "hl7v2");
  const { summary } = r.data.messages[0];
  assert.equal(summary.message.type, "ADT");
  assert.equal(summary.message.trigger_event, "A01");
  assert.equal(summary.message.datetime, "2024-01-15T10:30:00-05:00");
  assert.equal(summary.patient.patient_name.family_name, "DOE");
  assert.equal(summary.patient.date_of_birth, "1985-03-09");
  assert.equal(summary.patient.patient_identifier_list.length, 2);       // repetitions
  assert.equal(summary.patient.patient_identifier_list[0].id, "MRN12345");
  assert.equal(summary.visit.assigned_location.room, "301");
  assert.equal(summary.diagnoses[0].diagnosis_code.identifier, "J18.9");
  assert.equal(summary.next_of_kin[0].relationship.text, "Spouse");
  assert.equal(summary.insurance[0].group_number, "GRP0001");
  assert.equal(summary.insurance[0].policy_number, "W123456789");
  assert.equal(summary.insurance[0].insured_name.family_name, "DOE");
});

test("HL7 v2 ORU: results grouped under orders, numeric values, notes, embedded docs omitted", () => {
  const { summary } = parseEhr(sample("oru-r01.hl7")).data.messages[0];
  const [order] = summary.orders;
  assert.equal(order.request.universal_service_id.text, "Comprehensive metabolic panel");
  assert.equal(order.results[0].observation_value, 105);
  assert.equal(order.results[0].abnormal_flags, "H");
  assert.deepEqual(order.results[0].notes, ["Fasting specimen"]);
  assert.equal(order.results[1].observation_value, "Normal \n see note");
  assert.equal(order.results[2].observation_value.data, "[omitted]");
});

test("HL7 v2: MLLP framing, batches, custom delimiters, Latin-1 text", () => {
  const msg = (id) => `MSH#*~\\&#A#B#C#D#20240101##ADT*A08#${id}#P#2.3\rPID#1##X1||GARCÍA*JOSÉ`;
  const wrapped = `\x0bFHS|^~\\&\r${msg("1")}\r${msg("2")}\x1c\r`;
  const r = parseEhr(wrapped).data;
  assert.equal(r.message_count, 2);
  assert.equal(r.messages[1].summary.message.control_id, "2");
  assert.equal(r.messages[0].summary.patient.patient_name, undefined); // PID-5 empty here (PID-4 skipped)
  assert.equal(decodeText(Buffer.from("N\xe9e", "latin1")), "Née");
});

test("HL7 v2: malformed input gives a 422", () => {
  assert.throws(() => parseEhr("MSH|^~\\&|A\rnot a segment"), (e) => e.status === 422);
});

test("FHIR bundle summary", () => {
  const r = parseEhr(sample("bundle.fhir.json"));
  assert.equal(r.schema_id, "fhir");
  assert.equal(r.data.resource_counts.Patient, 1);
  assert.equal(r.data.summary.patients[0].names[0], "Jane Q Doe");
  assert.equal(r.data.summary.conditions[0].clinical_status, "active");
  assert.deepEqual(r.data.summary.observations[0].value, { value: 105, unit: "mg/dL", system: "http://unitsofmeasure.org", code: "mg/dL" });
  assert.equal(r.data.summary.medications[0].medication.text, "Amoxicillin 500 MG");
  assert.equal(r.data.summary.coverage[0].payors[0], "Aetna");
});

test("FHIR NDJSON and non-FHIR JSON", () => {
  const nd = '{"resourceType":"Patient","id":"1"}\n{"resourceType":"Patient","id":"2"}\n';
  assert.equal(parseEhr(nd).data.resource_counts.Patient, 2);
  assert.equal(parseEhr('{"invoice_number": "42"}'), null);
  assert.equal(parseEhr("just some text"), null);
});

test("C-CDA: header, sections, entries; DTD entities are not expanded", () => {
  const r = parseEhr(sample("ccd.xml"));
  assert.equal(r.schema_id, "cda");
  const { header, sections } = r.data;
  assert.equal(header.patient.name.family, "Doe");
  assert.deepEqual(header.patient.name.given, ["Jane", "Q"]);
  assert.equal(header.patient.birth_date, "1985-03-09");
  assert.equal(header.patient.gender.display, "Female");
  assert.equal(header.effective_time, "2024-01-15T10:30:00-05:00");
  const problems = sections.find((s) => s.key === "problems");
  assert.equal(problems.text, "Pneumonia\tActive");
  assert.equal(problems.entries[0].related[0].value.display, "Pneumonia");
  const meds = sections.find((s) => s.key === "medications");
  assert.equal(meds.entries[0].product.system, "RxNorm");
  assert.deepEqual(meds.entries[0].dose, { value: 500, unit: "mg" });
  const vitals = sections.find((s) => s.key === "vital_signs");
  assert.deepEqual(vitals.entries[0].related[0].value, { value: 128, unit: "mm[Hg]" });
  assert.ok(!JSON.stringify(r.data).includes("root:"), "external entity must not be resolved");
});

test("XML parser rejects malformed and absurdly deep documents", () => {
  assert.throws(() => parseXml("<a><b></a>"), (e) => e.status === 422);
  assert.throws(() => parseXml("<a>".repeat(500)), (e) => e.status === 422);
});

test("X12 837P claim", () => {
  const r = parseEhr(sample("claim.837"));
  assert.equal(r.schema_id, "x12");
  const tx = r.data.interchanges[0].groups[0].transactions[0];
  assert.equal(tx.type, "837");
  assert.equal(tx.segment_count_ok, true);
  assert.equal(r.data.interchanges[0].usage, "test");
  const [claim] = tx.summary.claims;
  assert.equal(tx.summary.claim_type, "professional");
  assert.equal(claim.claim_id, "26463774");
  assert.equal(claim.total_charge, 150);
  assert.equal(claim.billing_provider.id, "1234567893");
  assert.equal(claim.billing_provider.address.city, "SPRINGFIELD");
  assert.equal(claim.subscriber.id, "W123456789");
  assert.equal(claim.subscriber.birth_date, "1980-02-14");
  assert.equal(claim.payer.last_or_org_name, "AETNA");
  assert.deepEqual(claim.diagnoses.map((d) => d.code), ["J0300", "E119"]);
  assert.equal(claim.service_lines.length, 2);
  assert.deepEqual(claim.service_lines[0].procedure, { qualifier: "HC", code: "99213", modifiers: ["25"] });
  assert.equal(claim.service_lines[1].charge, 50);
  assert.equal(claim.parties[0].id, "1098765432");
});

test("X12 835 remittance", () => {
  const tx = parseEhr(sample("remittance.835")).data.interchanges[0].groups[0].transactions[0];
  const s = tx.summary;
  assert.equal(s.payment.total_paid, 120);
  assert.equal(s.payment.effective_date, "2024-01-20");
  assert.equal(s.trace.check_or_eft_number, "EFT0000123");
  assert.equal(s.payer.name, "AETNA");
  const [c] = s.claims;
  assert.equal(c.paid, 120);
  assert.equal(c.patient_responsibility, 30);
  assert.equal(c.service_lines.length, 2);
  assert.deepEqual(c.service_lines[0].adjustments[0], { group_code: "PR", reasons: [{ reason_code: "1", amount: 20 }] });
  assert.equal(s.provider_adjustments[0].amount, -5);
});

test("X12 271 eligibility", () => {
  const s = parseEhr(sample("eligibility.271")).data.interchanges[0].groups[0].transactions[0].summary;
  assert.equal(s.benefits[0].info, "Active Coverage");
  assert.equal(s.benefits[1].info, "Co-Payment");
  assert.equal(s.benefits[1].amount, 25);
  assert.deepEqual(s.benefits[1].messages, ["OFFICE VISIT COPAY"]);
  assert.equal(s.benefits[2].amount, 1500);
});

test("X12: truncated ISA is a 422", () => {
  assert.throws(() => parseEhr("ISA*00*short"), (e) => e.status === 422);
});

test("sniffing and upload validation", () => {
  assert.equal(sniffEhrFormat("﻿MSH|^~\\&|A"), "hl7v2");
  assert.equal(sniffEhrFormat("<?xml version='1.0'?><!-- c --><ns:ClinicalDocument xmlns:ns='urn:hl7-org:v3'/>"), "cda");
  assert.equal(sniffEhrFormat("<Invoice/>"), null);
  assert.equal(detectMime(Buffer.from("MSH|^~\\&|A\r"), "msg.hl7"), "text/x-hl7");
  assert.equal(detectMime(Buffer.from("N\xe9e", "latin1"), "msg.hl7"), "text/x-hl7");     // Latin-1 allowed for HL7/X12
  assert.equal(detectMime(Buffer.from("N\xe9e", "latin1"), "a.xml"), "application/xml");    // XML may declare another encoding
  assert.throws(() => detectMime(Buffer.from("N\xe9e", "latin1"), "a.txt"), (e) => e.status === 415); // plain text stays UTF-8 only
  assert.equal(detectMime(Buffer.from("ISA*00"), "claim.837"), "application/edi-x12");
});

test("X12 837I: HI occurrence/value/condition codes are not diagnoses", () => {
  const tx = parseEhr(sample("institutional.837")).data.interchanges[0].groups[0].transactions[0];
  const [claim] = tx.summary.claims;
  assert.equal(tx.summary.claim_type, "institutional");
  assert.deepEqual(claim.diagnoses.map((d) => d.code), ["I10", "E119"]);
  assert.deepEqual(claim.procedures, [{ qualifier: "BBR", code: "0BH17EZ", date: "2024-01-10" }]);
  assert.deepEqual(claim.occurrence_codes, [{ qualifier: "BH", code: "A1", date: "1926-11-11" }]);
  assert.deepEqual(claim.value_codes, [{ code: "A2", amount: 15.31 }]);
  assert.deepEqual(claim.condition_codes, ["09"]);
  assert.equal(claim.service_lines[0].revenue_code, "0305");
});

test("C-CDA nonXMLBody: embedded text decoded, embedded binary reduced to metadata", () => {
  const doc = (media, b64) => `<ClinicalDocument xmlns="urn:hl7-org:v3"><recordTarget><patientRole><patient><name><family>Doe</family></name></patient></patientRole></recordTarget>` +
    `<component><nonXMLBody><text mediaType="${media}" representation="B64">${b64}</text></nonXMLBody></component></ClinicalDocument>`;
  const txt = parseEhr(doc("text/plain", Buffer.from("Consult note").toString("base64"))).data.unstructured_body;
  assert.deepEqual(txt, { media_type: "text/plain", representation: "B64", data_length: 12, text: "Consult note" });
  const pdf = parseEhr(doc("application/pdf", Buffer.from("%PDF-1.4").toString("base64"))).data.unstructured_body;
  assert.equal(pdf.text, undefined);
  assert.equal(pdf.data_length, 8);
});

test("FHIR MedicationAdministration.dosage is a single object, not an array", () => {
  const r = parseEhr(JSON.stringify({ resourceType: "MedicationAdministration", id: "ma1", status: "completed",
    medicationCodeableConcept: { text: "Saline" }, dosage: { text: "100 mL IV" } }));
  assert.deepEqual(r.data.summary.medications[0].dosage, ["100 mL IV"]);
});
