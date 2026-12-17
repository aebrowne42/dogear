// ANSI X12 5010 healthcare EDI: 837 P/I/D claims, 835 remittance, 270/271 eligibility, 834 enrollment.
// Every transaction keeps its raw segments (compact arrays); the transaction types above also get a summary.
import { bad, hl7Date, compact } from "./util.js";

const NAMES = {
  "837": "Health Care Claim", "835": "Health Care Claim Payment/Advice", "270": "Eligibility Inquiry", "271": "Eligibility Response",
  "276": "Claim Status Request", "277": "Claim Status Response", "278": "Prior Authorization / Referral", "834": "Benefit Enrollment and Maintenance",
  "820": "Premium Payment", "999": "Implementation Acknowledgment", "997": "Functional Acknowledgment", "TA1": "Interchange Acknowledgment",
};
const KNOWN_837 = { "222": "professional", "223": "institutional", "224": "dental" };

function tokenize(text) {
  const t = text.replace(/^﻿/, "");
  const at = t.search(/ISA[^A-Za-z0-9\s]/);
  if (at < 0 || t.length < at + 106) throw bad("Not a valid X12 interchange (ISA header is missing or truncated)");
  const el = t[at + 3], sub = t[at + 104], term = t[at + 105];
  if (el === term || sub === term) throw bad("X12 ISA header has inconsistent delimiters");
  const segs = t.slice(at).split(term).map((s) => s.replace(/^[\r\n\s]+|[\r\n\s]+$/g, "")).filter(Boolean)
    .map((s) => s.split(el).map((e) => (e.includes(sub) ? e.split(sub) : e)));
  return { segs, el, sub };
}

const s = (x) => (Array.isArray(x) ? x[0] : x) ?? "";
const num = (x) => { const n = Number(s(x)); return s(x) !== "" && Number.isFinite(n) ? n : undefined; };
const date = (x) => {
  const v = s(x);
  if (/^\d{8}-\d{8}$/.test(v)) return { start: hl7Date(v.slice(0, 8)), end: hl7Date(v.slice(9)) };
  return /^\d{6}$/.test(v) ? hl7Date(`20${v}`) : hl7Date(v);
};
const proc = (c) => { const a = Array.isArray(c) ? c : [c]; return { qualifier: a[0], code: a[1], modifiers: a.slice(2, 6).filter(Boolean) }; };

/** NM1 -> entity (name + id); N3/N4/DMG/REF/PER then fill it in. */
const nm1 = (e) => ({
  entity: e[0], type: e[1] === "1" ? "person" : "organization", last_or_org_name: e[2], first_name: e[3], middle_name: e[4],
  suffix: e[6], id_qualifier: e[7], id: e[8],
});
function fillEntity(ent, seg) {
  const [id, ...e] = seg;
  if (!ent) return;
  if (id === "N3") ent.address = { ...ent.address, line1: s(e[0]), line2: s(e[1]) };
  else if (id === "N4") ent.address = { ...ent.address, city: s(e[0]), state: s(e[1]), postal_code: s(e[2]), country: s(e[3]) };
  else if (id === "DMG") { ent.birth_date = date(e[1]); ent.gender = s(e[2]); }
  else if (id === "REF") (ent.references ??= []).push({ qualifier: s(e[0]), value: s(e[1]) });
  else if (id === "PER") (ent.contacts ??= []).push({ function: s(e[0]), name: s(e[1]), phone: PERVAL(e, "TE"), email: PERVAL(e, "EM") });
}
function PERVAL(e, q) { for (let i = 2; i + 1 < e.length; i += 2) if (s(e[i]) === q) return s(e[i + 1]); }

// HI composites are "qualifier:code[:date-format:date[:amount]]". Only some qualifiers are diagnoses; the rest are
// procedures, DRGs, and institutional occurrence/value/condition codes that must not be reported as diagnoses.
const HI_DIAGNOSIS = new Set(["BK", "ABK", "BF", "ABF", "BJ", "ABJ", "PR", "APR", "BN", "ABN"]);
const HI_PROCEDURE = new Set(["BR", "BBR", "BQ", "BBQ"]);
function hiInfo(claim, [q, c, fmt, d, amt]) {
  if (!c) return;
  if (HI_DIAGNOSIS.has(q)) claim.diagnoses.push({ qualifier: q, code: c });
  else if (HI_PROCEDURE.has(q)) (claim.procedures ??= []).push({ qualifier: q, code: c, date: fmt ? date(d) : undefined });
  else if (q === "DR") claim.drg = c;
  else if (q === "BH" || q === "BI") (claim.occurrence_codes ??= []).push({ qualifier: q, code: c, date: date(d) });
  else if (q === "BE") (claim.value_codes ??= []).push({ code: c, amount: num(amt ?? d) });
  else if (q === "BG") (claim.condition_codes ??= []).push(c);
  else (claim.other_codes ??= []).push({ qualifier: q, code: c });
}

function summary837(segs, flavor) {
  const out = { claim_type: flavor, claims: [] };
  const ctx = {};            // who we're under: billing_provider, subscriber, patient, payer
  let hl = null, ent = null, claim = null, line = null, sbr = null;
  const set = (key, e) => { ent = { ...nm1(e) }; return (ctx[key] = ent); };
  for (const seg of segs) {
    const [id, ...e] = seg;
    if (id === "BHT") out.transaction = { purpose: s(e[0]), reference_id: s(e[2]), date: date(e[3]), time: s(e[4]), type: s(e[5]) };
    else if (id === "HL") {
      hl = s(e[2]); claim = null; line = null; ent = null;
      if (hl === "20") { delete ctx.subscriber; delete ctx.patient; delete ctx.payer; sbr = null; }
      if (hl === "22") { delete ctx.patient; delete ctx.payer; sbr = null; }
    } else if (id === "SBR") {
      sbr = { payer_responsibility: s(e[0]), relationship_code: s(e[1]), group_number: s(e[2]), plan_name: s(e[3]), claim_filing_indicator: s(e[8]) };
    } else if (id === "NM1") {
      const q = s(e[0]);
      if (claim && !line) { // claim-level providers: rendering, facility, referring...
        ent = nm1(e); (claim.parties ??= []).push(ent);
      } else if (line) { ent = nm1(e); (line.parties ??= []).push(ent); }
      else if (q === "41") set("submitter", e);
      else if (q === "40") set("receiver", e);
      else if (q === "85") set("billing_provider", e);
      else if (q === "IL") { set("subscriber", e); if (hl === "22") ctx.patient = ctx.subscriber; }
      else if (q === "QC") set("patient", e);
      else if (q === "PR") set("payer", e);
      else ent = nm1(e);
    } else if (["N3", "N4", "DMG", "PER"].includes(id)) fillEntity(ent, seg);
    else if (id === "REF") {
      if (line) (line.references ??= []).push({ qualifier: s(e[0]), value: s(e[1]) });
      else if (claim) (claim.references ??= []).push({ qualifier: s(e[0]), value: s(e[1]) });
      else fillEntity(ent, seg);
    } else if (id === "CLM") {
      const pos = Array.isArray(e[4]) ? e[4] : [e[4]];
      claim = {
        claim_id: s(e[0]), total_charge: num(e[1]), place_of_service_or_facility_code: s(pos[0]), facility_code_qualifier: s(pos[1]), claim_frequency: s(pos[2]),
        provider_signature: s(e[5]), assignment_code: s(e[6]), benefits_assignment: s(e[7]), release_of_information: s(e[8]),
        billing_provider: ctx.billing_provider, subscriber: ctx.subscriber, patient: ctx.patient ?? ctx.subscriber, payer: ctx.payer, subscriber_info: sbr,
        diagnoses: [], dates: [], service_lines: [],
      };
      line = null; ent = null;
      out.claims.push(claim);
    } else if (id === "HI" && claim) {
      for (const el of e) hiInfo(claim, Array.isArray(el) ? el : [el]);
    } else if (id === "DTP") {
      (line ?? claim)?.dates?.push({ qualifier: s(e[0]), format: s(e[1]), value: date(e[2]) });
    } else if (id === "LX" && claim) {
      line = { line_number: num(e[0]), dates: [] };
      claim.service_lines.push(line);
    } else if (line && id === "SV1") {
      Object.assign(line, { procedure: proc(e[0]), charge: num(e[1]), unit_basis: s(e[2]), units: num(e[3]), place_of_service: s(e[4]), diagnosis_pointers: Array.isArray(e[6]) ? e[6] : [s(e[6])] });
    } else if (line && id === "SV2") {
      Object.assign(line, { revenue_code: s(e[0]), procedure: e[1] ? proc(e[1]) : undefined, charge: num(e[2]), unit_basis: s(e[3]), units: num(e[4]) });
    } else if (line && id === "SV3") {
      Object.assign(line, { procedure: proc(e[0]), charge: num(e[1]), place_of_service: s(e[2]), oral_cavity: e[3], units: num(e[4]) });
    } else if (id === "AMT" && claim) (claim.amounts ??= []).push({ qualifier: s(e[0]), amount: num(e[1]) });
  }
  return out;
}

function summary835(segs) {
  const out = { claims: [], provider_adjustments: [] };
  let claim = null, line = null, ent = null;
  for (const seg of segs) {
    const [id, ...e] = seg;
    if (id === "BPR") out.payment = { handling_code: s(e[0]), total_paid: num(e[1]), credit_debit: s(e[2]), method: s(e[3]), effective_date: date(e[15]) };
    else if (id === "TRN") out.trace = { type: s(e[0]), check_or_eft_number: s(e[1]), payer_identifier: s(e[2]) };
    else if (id === "DTM" && !claim) (out.dates ??= []).push({ qualifier: s(e[0]), value: date(e[1]) });
    else if (id === "N1" && !claim) {
      ent = { entity: s(e[0]), name: s(e[1]), id_qualifier: s(e[2]), id: s(e[3]) };
      if (ent.entity === "PR") out.payer = ent; else if (ent.entity === "PE") out.payee = ent;
    } else if (!claim && ["N3", "N4", "REF", "PER"].includes(id)) fillEntity(ent, seg);
    else if (id === "CLP") {
      claim = {
        claim_id: s(e[0]), status_code: s(e[1]), total_charge: num(e[2]), paid: num(e[3]), patient_responsibility: num(e[4]),
        filing_indicator: s(e[5]), payer_claim_control_number: s(e[6]), facility_type: s(e[7]), frequency: s(e[8]),
        drg: s(e[10]), adjustments: [], service_lines: [], dates: [],
      };
      line = null; ent = null;
      out.claims.push(claim);
    } else if (id === "NM1" && claim) { ent = nm1(e); (claim.parties ??= []).push(ent); }
    else if (claim && ["N3", "N4"].includes(id)) fillEntity(ent, seg);
    else if (id === "CAS" && claim) {
      const adj = { group_code: s(e[0]), reasons: [] };
      for (let i = 1; i + 1 < e.length; i += 3) adj.reasons.push({ reason_code: s(e[i]), amount: num(e[i + 1]), quantity: num(e[i + 2]) });
      (line ?? claim).adjustments.push(adj);
    } else if (id === "SVC" && claim) {
      line = { procedure: proc(e[0]), charge: num(e[1]), paid: num(e[2]), revenue_code: s(e[3]), units_paid: num(e[4]), adjustments: [], dates: [] };
      claim.service_lines.push(line);
    } else if (id === "DTM" && claim) (line ?? claim).dates.push({ qualifier: s(e[0]), value: date(e[1]) });
    else if (id === "AMT" && claim) ((line ?? claim).amounts ??= []).push({ qualifier: s(e[0]), amount: num(e[1]) });
    else if (id === "REF" && claim) ((line ?? claim).references ??= []).push({ qualifier: s(e[0]), value: s(e[1]) });
    else if (id === "LQ" && claim) ((line ?? claim).remarks ??= []).push({ qualifier: s(e[0]), code: s(e[1]) });
    else if (id === "PLB") {
      for (let i = 2; i + 1 < e.length; i += 2) {
        const [reason, ref] = Array.isArray(e[i]) ? e[i] : [e[i]];
        out.provider_adjustments.push({ provider_id: s(e[0]), fiscal_period_date: date(e[1]), reason_code: reason, reference: ref, amount: num(e[i + 1]) });
      }
    }
  }
  return out;
}

const EB01 = {
  "1": "Active Coverage", "2": "Active - Full Risk Capitation", "3": "Active - Services Capitated", "4": "Active - Services Capitated to Primary Care Physician",
  "5": "Active - Pending Investigation", "6": "Inactive", "7": "Inactive - Pending Eligibility Update", "8": "Inactive - Pending Investigation",
  "A": "Co-Insurance", "B": "Co-Payment", "C": "Deductible", "D": "Benefit Description", "E": "Exclusions", "F": "Limitations", "G": "Out of Pocket (Stop Loss)",
  "H": "Unlimited", "I": "Non-Covered", "J": "Cost Containment", "K": "Reserve", "L": "Primary Care Provider", "R": "Other or Additional Payor", "U": "Contact Following Entity for Eligibility or Benefit Information",
  "V": "Not Deemed a Medical Necessity", "W": "Benefit Disclaimer", "Y": "Spend Down",
};
function summaryEligibility(segs, kind) {
  const out = { entities: [], benefits: [], request: [] };
  let ent = null, last = null;
  for (const seg of segs) {
    const [id, ...e] = seg;
    if (id === "NM1") { ent = nm1(e); out.entities.push(ent); }
    else if (["N3", "N4", "DMG", "REF", "PER"].includes(id)) fillEntity(ent, seg);
    else if (id === "TRN") (out.trace ??= []).push({ type: s(e[0]), id: s(e[1]), originator: s(e[2]) });
    else if (id === "DTP") (out.dates ??= []).push({ qualifier: s(e[0]), format: s(e[1]), value: date(e[2]) });
    else if (id === "EQ") out.request.push({ service_type_codes: Array.isArray(e[0]) ? e[0] : [s(e[0])], coverage_level: s(e[2]) });
    else if (kind === "271" && id === "EB") {
      last = {
        info_code: s(e[0]), info: EB01[s(e[0])], coverage_level: s(e[1]),
        service_type_codes: Array.isArray(e[2]) ? e[2] : e[2] ? [e[2]] : [], insurance_type: s(e[3]), plan_description: s(e[4]),
        time_period_qualifier: s(e[5]), amount: num(e[6]), percent: num(e[7]), quantity_qualifier: s(e[8]), quantity: num(e[9]), in_plan_network: s(e[11]),
      };
      out.benefits.push(last);
    } else if (kind === "271" && id === "MSG" && last) (last.messages ??= []).push(s(e[0]));
  }
  return out;
}

function summary834(segs) {
  const out = { members: [] };
  let m = null, ent = null;
  for (const seg of segs) {
    const [id, ...e] = seg;
    if (id === "INS") { m = { subscriber: s(e[0]) === "Y", relationship_code: s(e[1]), maintenance_type: s(e[2]), maintenance_reason: s(e[3]), benefit_status: s(e[4]), coverages: [], dates: [] }; ent = null; out.members.push(m); }
    else if (!m && id === "N1") (out.sponsor ??= { name: s(e[1]), id: s(e[3]) });
    else if (m && id === "NM1") { ent = nm1(e); (m.entities ??= []).push(ent); }
    else if (m && ["N3", "N4", "DMG", "REF", "PER"].includes(id)) fillEntity(ent, seg);
    else if (m && id === "HD") m.coverages.push({ maintenance_type: s(e[0]), insurance_line: s(e[2]), plan_description: s(e[3]), coverage_level: s(e[4]) });
    else if (m && id === "DTP") m.dates.push({ qualifier: s(e[0]), value: date(e[2]) });
  }
  return out;
}

function transactionSummary(type, version, segs) {
  const impl = /X(\d{3})/.exec(version)?.[1];
  if (type === "837") return summary837(segs, KNOWN_837[impl] ?? "unknown");
  if (type === "835") return summary835(segs);
  if (type === "270" || type === "271") return summaryEligibility(segs, type);
  if (type === "834") return summary834(segs);
  return undefined;
}

export function parseX12(text) {
  const { segs } = tokenize(text);
  const interchanges = [];
  let isa = null, gs = null, st = null;
  for (const seg of segs) {
    const [id, ...e] = seg;
    if (id === "ISA") {
      isa = {
        sender: { qualifier: s(e[4]), id: s(e[5]).trim() }, receiver: { qualifier: s(e[6]), id: s(e[7]).trim() },
        date: date(e[8]), time: s(e[9]), version: s(e[11]), control_number: s(e[12]), usage: s(e[14]) === "P" ? "production" : s(e[14]) === "T" ? "test" : s(e[14]),
        groups: [],
      };
      interchanges.push(isa);
    } else if (id === "GS") {
      if (!isa) throw bad("X12: GS segment outside an interchange");
      gs = { functional_id: s(e[0]), sender: s(e[1]), receiver: s(e[2]), date: date(e[3]), time: s(e[4]), control_number: s(e[5]), version: s(e[7]), transactions: [] };
      isa.groups.push(gs);
    } else if (id === "ST") {
      if (!gs) throw bad("X12: ST segment outside a functional group");
      st = { type: s(e[0]), name: NAMES[s(e[0])], control_number: s(e[1]), implementation: s(e[2]) || gs.version, segments: [] };
      gs.transactions.push(st);
    } else if (id === "SE") {
      if (st) {
        const declared = num(e[0]);
        st.segment_count_ok = declared === st.segments.length + 2;
        st.summary = compact(transactionSummary(st.type, st.implementation, st.segments));
      }
      st = null;
    } else if (id === "GE" || id === "IEA") { if (id === "GE") gs = null; else isa = null; }
    else if (st) st.segments.push(seg);
    else if (id === "TA1" && isa) (isa.acknowledgments ??= []).push({ control_number: s(e[0]), status: s(e[3]), note_code: s(e[4]) });
  }
  if (!interchanges.length) throw bad("No X12 interchange found");
  // Raw segments as compact arrays ["CLM","123","500"] with composites joined by ":".
  for (const ic of interchanges) for (const g of ic.groups) for (const t of g.transactions) {
    t.segments = t.segments.map(([id, ...e]) => [id, ...e.map((el) => (Array.isArray(el) ? el.join(":") : el))]);
  }
  return { format: "x12", interchanges };
}
