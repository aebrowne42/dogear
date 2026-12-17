// HL7 CDA / C-CDA (CCD, Discharge Summary, Progress Note, ...): header demographics + every section
// with its narrative text and structured entries (problems, meds, allergies, results, vitals, ...).
import { parseXml, child, kids, path, textOf } from "./xml.js";
import { bad, hl7Date, compact } from "./util.js";

const OIDS = {
  "2.16.840.1.113883.6.1": "LOINC", "2.16.840.1.113883.6.96": "SNOMED CT", "2.16.840.1.113883.6.88": "RxNorm",
  "2.16.840.1.113883.6.90": "ICD-10-CM", "2.16.840.1.113883.6.4": "ICD-10-PCS", "2.16.840.1.113883.6.103": "ICD-9-CM",
  "2.16.840.1.113883.6.12": "CPT", "2.16.840.1.113883.6.69": "NDC", "2.16.840.1.113883.12.292": "CVX",
  "2.16.840.1.113883.5.1": "AdministrativeGender", "2.16.840.1.113883.6.8": "UCUM", "2.16.840.1.113883.3.26.1.1": "NCI Thesaurus",
  "2.16.840.1.113883.6.14": "HCPCS", "2.16.840.1.113883.6.285": "HCPCS",
};
const SECTION_KEYS = {
  "48765-2": "allergies", "10160-0": "medications", "11450-4": "problems", "30954-2": "results", "8716-3": "vital_signs",
  "11369-6": "immunizations", "47519-4": "procedures", "46240-8": "encounters", "29762-2": "social_history",
  "18776-5": "plan_of_care", "10157-6": "family_history", "11348-0": "past_medical_history", "10164-2": "history_of_present_illness",
  "29545-1": "physical_exam", "10187-3": "review_of_medications", "42349-1": "reason_for_visit", "8648-8": "hospital_course",
  "46241-6": "admission_diagnosis", "11535-2": "discharge_diagnosis", "10183-2": "discharge_medications", "51848-0": "assessment",
  "51847-2": "assessment_and_plan", "62387-6": "interventions", "47420-5": "functional_status", "10154-3": "chief_complaint",
};
const ENTRY_NAMES = new Set(["act", "encounter", "observation", "organizer", "procedure", "substanceAdministration", "supply"]);
const MAX_ENTRY_DEPTH = 6;

const codeOf = (n) => n && (n.attrs.code || n.attrs.displayName || n.attrs.nullFlavor === undefined)
  ? { code: n.attrs.code, system: OIDS[n.attrs.codeSystem] ?? n.attrs.codeSystemName ?? n.attrs.codeSystem, display: n.attrs.displayName ?? textOf(child(n, "originalText")) }
  : undefined;
const idOf = (n) => n && { root: n.attrs.root, extension: n.attrs.extension };
const timeOf = (n) => {
  if (!n) return undefined;
  const v = (x) => x && hl7Date(x.attrs.value);
  return n.attrs.value ? hl7Date(n.attrs.value) : { low: v(child(n, "low")), high: v(child(n, "high")), center: v(child(n, "center")) };
};
const nameOf = (n) => n && {
  prefix: kids(n, "prefix").map(textOf), given: kids(n, "given").map(textOf), family: textOf(child(n, "family")) || undefined,
  suffix: kids(n, "suffix").map(textOf), text: n.children.length ? undefined : textOf(n),
};
const addrOf = (n) => n && {
  use: n.attrs.use, street: kids(n, "streetAddressLine").map(textOf), city: textOf(child(n, "city")),
  state: textOf(child(n, "state")), postal_code: textOf(child(n, "postalCode")), country: textOf(child(n, "country")),
};
const telecomOf = (n) => ({ value: n.attrs.value, use: n.attrs.use });
const orgOf = (n) => n && { name: textOf(child(n, "name")), ids: kids(n, "id").map(idOf), addresses: kids(n, "addr").map(addrOf), telecom: kids(n, "telecom").map(telecomOf) };

function valueOf(n) {
  if (!n) return undefined;
  const t = n.attrs.type;
  if (t === "PQ" || (n.attrs.unit !== undefined && n.attrs.value !== undefined)) {
    const num = Number(n.attrs.value);
    return { value: n.attrs.value !== "" && Number.isFinite(num) ? num : n.attrs.value, unit: n.attrs.unit };
  }
  if (t === "IVL_PQ") return { low: valueOf(child(n, "low")), high: valueOf(child(n, "high")) };
  if (n.attrs.code || t === "CD" || t === "CE" || t === "CO") return codeOf(n);
  if (t === "TS" || t === "IVL_TS") return timeOf(n);
  if (n.attrs.value !== undefined) return n.attrs.value;
  return textOf(n) || undefined;
}

function entry(node, depth) {
  const out = {
    type: node.name, class_code: node.attrs.classCode, mood: node.attrs.moodCode, negated: node.attrs.negationInd === "true" || undefined,
    ids: kids(node, "id").map(idOf), code: codeOf(child(node, "code")),
    text: textOf(child(node, "text")) || undefined, status: child(node, "statusCode")?.attrs.code,
    time: timeOf(child(node, "effectiveTime")), value: valueOf(child(node, "value")),
    interpretation: kids(node, "interpretationCode").map(codeOf),
  };
  const product = path(node, "consumable", "manufacturedProduct", "manufacturedMaterial");
  if (product) { out.product = codeOf(child(product, "code")); out.product_name = textOf(child(product, "name")) || undefined; out.lot_number = textOf(child(product, "lotNumberText")) || undefined; }
  const dose = child(node, "doseQuantity"); if (dose) out.dose = valueOf(dose);
  const route = child(node, "routeCode"); if (route) out.route = codeOf(route);
  const target = path(node, "participant", "participantRole", "playingEntity");
  if (target) out.participant = codeOf(child(target, "code"));
  const performer = path(node, "performer", "assignedEntity");
  if (performer) out.performer = nameOf(path(performer, "assignedPerson", "name"));
  if (depth < MAX_ENTRY_DEPTH) {
    const nested = [];
    for (const rel of node.children) {
      if (rel.name === "entryRelationship" || rel.name === "component") {
        for (const g of rel.children) if (ENTRY_NAMES.has(g.name)) nested.push(entry(g, depth + 1));
      }
    }
    if (nested.length) out.related = nested;
  }
  return out;
}

function section(node, depth = 0) {
  const loinc = child(node, "code")?.attrs.code;
  return {
    key: SECTION_KEYS[loinc],
    title: textOf(child(node, "title")) || undefined,
    code: codeOf(child(node, "code")),
    text: textOf(child(node, "text")).slice(0, 20000) || undefined,
    entries: kids(node, "entry").flatMap((e) => e.children.filter((c) => ENTRY_NAMES.has(c.name)).map((c) => entry(c, 0))),
    sections: depth < 4 ? kids(node, "component").flatMap((c) => kids(c, "section")).map((s) => section(s, depth + 1)) : undefined,
  };
}

function person(assigned) {
  return assigned && {
    ids: kids(assigned, "id").map(idOf), name: nameOf(path(assigned, "assignedPerson", "name")),
    organization: orgOf(child(assigned, "representedOrganization")), telecom: kids(assigned, "telecom").map(telecomOf),
  };
}

/** <nonXMLBody>: the document is a PDF/text/image blob or a pointer to one. Keep metadata; decode only plain text. */
function unstructuredBody(body) {
  const t = child(body, "text");
  if (!t) return undefined;
  const media = t.attrs.mediaType, rep = t.attrs.representation;
  const raw = textOf(t);
  const out = { media_type: media, representation: rep, reference: child(t, "reference")?.attrs.value };
  if (rep === "B64" && raw) {
    const buf = Buffer.from(raw, "base64");
    out.data_length = buf.length;
    if (media?.startsWith("text/")) out.text = buf.toString("utf8").slice(0, 20000);
  } else if (raw && !out.reference) out.text = raw.slice(0, 20000);
  return out;
}

export function parseCda(text) {
  const root = parseXml(text.replace(/^﻿/, ""));
  if (root.name !== "ClinicalDocument") throw bad("XML document is not an HL7 CDA ClinicalDocument");
  const role = path(root, "recordTarget", "patientRole");
  const pat = child(role, "patient");
  const encounter = path(root, "componentOf", "encompassingEncounter");
  const body = path(root, "component", "structuredBody");
  const sections = kids(body, "component").flatMap((c) => kids(c, "section")).map((s) => section(s));
  const header = compact({
    document_type: codeOf(child(root, "code")),
    title: textOf(child(root, "title")),
    ids: kids(root, "id").map(idOf),
    template_ids: kids(root, "templateId").map((t) => t.attrs.root + (t.attrs.extension ? `:${t.attrs.extension}` : "")),
    effective_time: timeOf(child(root, "effectiveTime")),
    confidentiality: codeOf(child(root, "confidentialityCode")),
    language: child(root, "languageCode")?.attrs.code,
    set_id: idOf(child(root, "setId")),
    version: child(root, "versionNumber")?.attrs.value,
    patient: pat && {
      ids: kids(role, "id").map(idOf), name: nameOf(child(pat, "name")), birth_date: timeOf(child(pat, "birthTime")),
      gender: codeOf(child(pat, "administrativeGenderCode")), race: codeOf(child(pat, "raceCode")),
      ethnicity: codeOf(child(pat, "ethnicGroupCode")), marital_status: codeOf(child(pat, "maritalStatusCode")),
      languages: kids(pat, "languageCommunication").map((l) => child(l, "languageCode")?.attrs.code),
      addresses: kids(role, "addr").map(addrOf), telecom: kids(role, "telecom").map(telecomOf),
    },
    authors: kids(root, "author").map((a) => ({ time: timeOf(child(a, "time")), ...person(child(a, "assignedAuthor")) })),
    custodian: orgOf(path(root, "custodian", "assignedCustodian", "representedCustodianOrganization")),
    legal_authenticator: person(path(root, "legalAuthenticator", "assignedEntity")),
    encounter: encounter && {
      ids: kids(encounter, "id").map(idOf), code: codeOf(child(encounter, "code")), time: timeOf(child(encounter, "effectiveTime")),
      location: orgOf(path(encounter, "location", "healthCareFacility", "serviceProviderOrganization")),
    },
  });
  const unstructured = unstructuredBody(path(root, "component", "nonXMLBody"));
  return { format: "cda", header, sections: compact(sections), unstructured_body: compact(unstructured) };
}
