// FHIR R4/R5 JSON: a single resource, a Bundle, or NDJSON (bulk $export). Output keeps the raw
// resources and adds a flattened clinical summary grouped by resource type.
import { bad, compact } from "./util.js";

const coding = (c) => ({ system: c.system, code: c.code, display: c.display });
const cc = (x) => x && typeof x === "object"
  ? { text: x.text ?? x.coding?.find((c) => c.display)?.display, codes: (x.coding ?? []).map(coding) }
  : undefined;
const ref = (r) => r && (r.display ?? r.reference);
const qty = (q) => ({ value: q.value, unit: q.unit ?? q.code, system: q.system, code: q.code, comparator: q.comparator });
const ident = (i) => ({ system: i.system, value: i.value, type: cc(i.type)?.text });
const period = (p) => p && { start: p.start, end: p.end };
const humanName = (n) => n.text ?? [n.prefix?.join(" "), n.given?.join(" "), n.family, n.suffix?.join(" ")].filter(Boolean).join(" ");
const address = (a) => ({ text: a.text, line: a.line, city: a.city, state: a.state, postal_code: a.postalCode, country: a.country, use: a.use });
const telecom = (t) => ({ system: t.system, value: t.value, use: t.use });

/** FHIR choice types (value[x], effective[x], ...): find the populated key and normalise it. */
function choice(r, base) {
  const key = Object.keys(r).find((k) => k.startsWith(base) && k.length > base.length && /[A-Z]/.test(k[base.length]));
  if (!key) return undefined;
  const v = r[key], kind = key.slice(base.length);
  if (kind === "Quantity" || kind === "SimpleQuantity") return qty(v);
  if (kind === "CodeableConcept") return cc(v);
  if (kind === "Coding") return coding(v);
  if (kind === "Period") return period(v);
  if (kind === "Reference") return ref(v);
  if (kind === "Range") return { low: v.low && qty(v.low), high: v.high && qty(v.high) };
  return v;
}

const SUMMARIZERS = {
  Patient: (r) => ({
    id: r.id, identifiers: r.identifier?.map(ident), names: r.name?.map(humanName), birth_date: r.birthDate,
    gender: r.gender, deceased: choice(r, "deceased"), addresses: r.address?.map(address),
    telecom: r.telecom?.map(telecom), marital_status: cc(r.maritalStatus)?.text,
    languages: r.communication?.map((c) => cc(c.language)?.text),
  }),
  Condition: (r) => ({
    id: r.id, code: cc(r.code), clinical_status: cc(r.clinicalStatus)?.codes[0]?.code,
    verification_status: cc(r.verificationStatus)?.codes[0]?.code, category: r.category?.map((c) => cc(c)?.text),
    onset: choice(r, "onset"), abatement: choice(r, "abatement"), recorded_date: r.recordedDate, subject: ref(r.subject),
  }),
  Observation: (r) => ({
    id: r.id, status: r.status, category: r.category?.map((c) => cc(c)?.text), code: cc(r.code),
    value: choice(r, "value"), effective: choice(r, "effective"), issued: r.issued,
    interpretation: r.interpretation?.map((c) => cc(c)?.text ?? cc(c)?.codes[0]?.code),
    reference_range: r.referenceRange?.map((x) => ({ low: x.low && qty(x.low), high: x.high && qty(x.high), text: x.text })),
    components: r.component?.map((c) => ({ code: cc(c.code), value: choice(c, "value") })),
    subject: ref(r.subject), encounter: ref(r.encounter),
  }),
  AllergyIntolerance: (r) => ({
    id: r.id, code: cc(r.code), clinical_status: cc(r.clinicalStatus)?.codes[0]?.code, type: r.type,
    category: r.category, criticality: r.criticality, onset: choice(r, "onset"),
    reactions: r.reaction?.map((x) => ({ manifestation: x.manifestation?.map((m) => cc(m)?.text), severity: x.severity })),
  }),
  Encounter: (r) => ({
    id: r.id, status: r.status, class: r.class && (r.class.display ?? r.class.code ?? cc(r.class)?.text), type: r.type?.map((t) => cc(t)?.text),
    period: period(r.period), reason: r.reasonCode?.map((c) => cc(c)?.text),
    participants: r.participant?.map((p) => ref(p.individual)), service_provider: ref(r.serviceProvider), subject: ref(r.subject),
  }),
  Immunization: (r) => ({
    id: r.id, status: r.status, vaccine: cc(r.vaccineCode), occurrence: choice(r, "occurrence"),
    lot_number: r.lotNumber, patient: ref(r.patient),
  }),
  Procedure: (r) => ({
    id: r.id, status: r.status, code: cc(r.code), performed: choice(r, "performed"),
    reason: r.reasonCode?.map((c) => cc(c)?.text), subject: ref(r.subject),
  }),
  DiagnosticReport: (r) => ({
    id: r.id, status: r.status, category: r.category?.map((c) => cc(c)?.text), code: cc(r.code),
    effective: choice(r, "effective"), issued: r.issued, results: r.result?.map(ref), conclusion: r.conclusion, subject: ref(r.subject),
  }),
  Coverage: (r) => ({
    id: r.id, status: r.status, type: cc(r.type)?.text, subscriber_id: r.subscriberId, beneficiary: ref(r.beneficiary),
    relationship: cc(r.relationship)?.text, payors: r.payor?.map(ref), period: period(r.period),
    classes: r.class?.map((c) => ({ type: cc(c.type)?.codes[0]?.code, value: c.value, name: c.name })),
  }),
  Claim: (r) => claimLike(r),
  ExplanationOfBenefit: (r) => ({ ...claimLike(r), outcome: r.outcome, payment: r.payment && { amount: r.payment.amount && qty(r.payment.amount), date: r.payment.date } }),
};
function claimLike(r) {
  return {
    id: r.id, type: cc(r.type)?.codes[0]?.code, status: r.status, use: r.use, created: r.created,
    patient: ref(r.patient), insurer: ref(r.insurer), provider: ref(r.provider), billable_period: period(r.billablePeriod),
    diagnoses: r.diagnosis?.map((d) => ({ sequence: d.sequence, code: cc(d.diagnosisCodeableConcept) })),
    items: r.item?.map((i) => ({ sequence: i.sequence, service: cc(i.productOrService), serviced: choice(i, "serviced"), net: i.net && qty(i.net) })),
    total: Array.isArray(r.total) ? r.total.map((t) => ({ category: cc(t.category)?.text, amount: t.amount && qty(t.amount) })) : r.total && qty(r.total),
  };
}
const MED = (r) => ({
  id: r.id, resource_type: r.resourceType, status: r.status, intent: r.intent,
  medication: choice(r, "medication"), dosage: [].concat(r.dosageInstruction ?? r.dosage ?? []).map((d) => d?.text).filter(Boolean), // MedicationAdministration.dosage is an object, the others are arrays
  authored_on: r.authoredOn, effective: choice(r, "effective"), requester: ref(r.requester), subject: ref(r.subject),
});
for (const t of ["MedicationRequest", "MedicationStatement", "MedicationAdministration"]) SUMMARIZERS[t] = MED;

const GROUP = {
  Patient: "patients", Condition: "conditions", Observation: "observations", AllergyIntolerance: "allergies",
  Encounter: "encounters", Immunization: "immunizations", Procedure: "procedures", DiagnosticReport: "diagnostic_reports",
  Coverage: "coverage", Claim: "claims", ExplanationOfBenefit: "explanation_of_benefits",
  MedicationRequest: "medications", MedicationStatement: "medications", MedicationAdministration: "medications",
};

function collect(obj) {
  if (obj?.resourceType === "Bundle") {
    const resources = (obj.entry ?? []).map((e) => e?.resource).filter((r) => r && typeof r === "object");
    return { resources, bundle: { id: obj.id, type: obj.type, timestamp: obj.timestamp, total: obj.total, entries: obj.entry?.length ?? 0 } };
  }
  return { resources: [obj], bundle: null };
}

/** Returns parsed FHIR data, or null if `text` isn't FHIR JSON/NDJSON. */
export function parseFhir(text) {
  const t = text.replace(/^﻿/, "").trim();
  let objs;
  try {
    const one = JSON.parse(t);
    if (typeof one?.resourceType !== "string") return null;
    objs = [one];
  } catch {
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return null;
    try { objs = lines.map((l) => JSON.parse(l)); } catch { return null; }
    if (!objs.every((o) => typeof o?.resourceType === "string")) throw bad("NDJSON file mixes FHIR resources and non-FHIR lines");
  }
  const resources = [];
  let bundle = null;
  for (const o of objs) {
    const c = collect(o);
    resources.push(...c.resources);
    bundle ??= c.bundle;
  }
  const counts = {};
  const summary = {};
  for (const r of resources) {
    const type = r.resourceType ?? "Unknown";
    counts[type] = (counts[type] ?? 0) + 1;
    const group = GROUP[type];
    if (group) (summary[group] ??= []).push(SUMMARIZERS[type](r));
  }
  return { format: "fhir", bundle, resource_counts: counts, summary: compact(summary), resources };
}
