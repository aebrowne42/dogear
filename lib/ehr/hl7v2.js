// HL7 v2.x parser (ADT, ORU, ORM/OML, MDM, VXU, SIU, ACK, ... — any pipe-delimited ER7 message or batch).
// Output: per message, every segment with named fields (`segments`) plus a clinical `summary`.
import { bad, hl7Date, compact } from "./util.js";

// "index:name[:TYPE]" per field. Unlisted fields come out as field_N. Z-segments are never named.
const SEGMENTS = Object.fromEntries(Object.entries({
  MSH: "3:sending_application:HD 4:sending_facility:HD 5:receiving_application:HD 6:receiving_facility:HD 7:message_datetime:DTM 8:security 9:message_type:MSG 10:message_control_id 11:processing_id:PT 12:version_id:VID 13:sequence_number 15:accept_ack_type 16:application_ack_type 17:country_code 18:character_set 20:alt_charset_handling",
  EVN: "1:event_type_code 2:recorded_datetime:DTM 3:planned_event_datetime:DTM 4:event_reason_code 5:operator_id:XCN 6:event_occurred:DTM 7:event_facility:HD",
  PID: "1:set_id 2:patient_id:CX 3:patient_identifier_list:CX 4:alternate_patient_id:CX 5:patient_name:XPN 6:mothers_maiden_name:XPN 7:date_of_birth:DTM 8:administrative_sex 9:patient_alias:XPN 10:race:CWE 11:patient_address:XAD 12:county_code 13:phone_home:XTN 14:phone_business:XTN 15:primary_language:CWE 16:marital_status:CWE 17:religion:CWE 18:patient_account_number:CX 19:ssn 20:drivers_license 21:mothers_identifier:CX 22:ethnic_group:CWE 23:birth_place 24:multiple_birth_indicator 25:birth_order 26:citizenship:CWE 27:veterans_military_status:CWE 28:nationality:CWE 29:death_datetime:DTM 30:death_indicator",
  PD1: "3:primary_facility:XON 4:primary_care_provider:XCN",
  NK1: "1:set_id 2:name:XPN 3:relationship:CWE 4:address:XAD 5:phone_number:XTN 6:business_phone_number:XTN 7:contact_role:CWE 8:start_date:DTM 9:end_date:DTM",
  PV1: "1:set_id 2:patient_class 3:assigned_location:PL 4:admission_type 5:preadmit_number:CX 6:prior_location:PL 7:attending_doctor:XCN 8:referring_doctor:XCN 9:consulting_doctor:XCN 10:hospital_service 11:temporary_location:PL 14:admit_source 17:admitting_doctor:XCN 18:patient_type 19:visit_number:CX 20:financial_class 36:discharge_disposition 37:discharged_to_location 41:account_status 44:admit_datetime:DTM 45:discharge_datetime:DTM",
  PV2: "3:admit_reason:CWE 8:expected_admit_datetime:DTM 9:expected_discharge_datetime:DTM",
  ORC: "1:order_control 2:placer_order_number:EI 3:filler_order_number:EI 4:placer_group_number:EI 5:order_status 7:quantity_timing 9:transaction_datetime:DTM 10:entered_by:XCN 12:ordering_provider:XCN 15:order_effective_datetime:DTM 16:order_control_reason:CWE 21:ordering_facility_name:XON",
  OBR: "1:set_id 2:placer_order_number:EI 3:filler_order_number:EI 4:universal_service_id:CWE 6:requested_datetime:DTM 7:observation_datetime:DTM 8:observation_end_datetime:DTM 13:relevant_clinical_info 14:specimen_received_datetime:DTM 15:specimen_source 16:ordering_provider:XCN 22:results_report_datetime:DTM 24:diagnostic_service_section 25:result_status 31:reason_for_study:CWE",
  OBX: "1:set_id 2:value_type 3:observation_identifier:CWE 4:observation_sub_id 5:observation_value 6:units:CWE 7:reference_range 8:abnormal_flags 9:probability 10:nature_of_abnormal_test 11:observation_result_status 12:reference_range_effective_date:DTM 14:observation_datetime:DTM 15:producer_id:CWE 16:responsible_observer:XCN 17:observation_method:CWE 19:analysis_datetime:DTM",
  NTE: "1:set_id 2:source_of_comment 3:comment 4:comment_type:CWE",
  DG1: "1:set_id 2:coding_method 3:diagnosis_code:CWE 4:description 5:diagnosis_datetime:DTM 6:diagnosis_type 15:priority 16:diagnosing_clinician:XCN",
  PR1: "1:set_id 2:coding_method 3:procedure_code:CWE 4:description 5:procedure_datetime:DTM 6:functional_type 11:surgeon:XCN",
  AL1: "1:set_id 2:allergen_type:CWE 3:allergen_code:CWE 4:severity:CWE 5:reaction 6:identification_date:DTM",
  IN1: "1:set_id 2:plan_id:CWE 3:company_id:CX 4:company_name:XON 5:company_address:XAD 6:contact_person:XPN 7:company_phone:XTN 8:group_number 9:group_name:XON 12:plan_effective_date:DTM 13:plan_expiration_date:DTM 15:plan_type 16:insured_name:XPN 17:insured_relationship:CWE 18:insured_dob:DTM 19:insured_address:XAD 36:policy_number",
  GT1: "1:set_id 3:guarantor_name:XPN 5:guarantor_address:XAD 6:phone_home:XTN 8:date_of_birth:DTM 9:sex 11:relationship:CWE",
  RXA: "1:give_sub_id 2:administration_sub_id 3:administration_start:DTM 4:administration_end:DTM 5:administered_code:CWE 6:administered_amount 7:administered_units:CWE 9:administration_notes:CWE 10:administering_provider:XCN 15:lot_number 16:expiration_date:DTM 17:manufacturer:CWE 18:refusal_reason:CWE 20:completion_status 21:action_code",
  TXA: "1:set_id 2:document_type 3:content_presentation 4:activity_datetime:DTM 5:primary_activity_provider:XCN 6:origination_datetime:DTM 7:transcription_datetime:DTM 9:originator:XCN 12:unique_document_number:EI 17:completion_status 18:confidentiality_status 19:availability_status",
  MSA: "1:acknowledgment_code 2:message_control_id 3:text_message 6:error_condition:CWE",
  ERR: "1:error_code_and_location 2:error_location 3:hl7_error_code:CWE 4:severity 5:application_error_code:CWE 7:diagnostic_information 8:user_message",
}).map(([seg, spec]) => [seg, Object.fromEntries(spec.split(" ").map((f) => {
  const [i, name, type] = f.split(":");
  return [Number(i), { name, type }];
}))]));

// Component names for composite data types.
const TYPES = Object.fromEntries(Object.entries({
  CX: "id check_digit check_digit_scheme assigning_authority identifier_type_code assigning_facility",
  XPN: "family_name given_name middle_name suffix prefix degree name_type_code",
  XCN: "id_number family_name given_name middle_name suffix prefix degree source_table assigning_authority name_type_code check_digit check_digit_scheme identifier_type_code",
  XAD: "street other_designation city state postal_code country address_type other_geographic county",
  XTN: "number use_code equipment_type email country_code area_code local_number extension",
  CWE: "identifier text coding_system alt_identifier alt_text alt_coding_system version_id alt_version_id original_text",
  EI: "entity_identifier namespace_id universal_id universal_id_type",
  HD: "namespace_id universal_id universal_id_type",
  PL: "point_of_care room bed facility location_status person_location_type building floor description",
  MSG: "message_code trigger_event message_structure",
  PT: "processing_id processing_mode",
  VID: "version_id internationalization_code international_version_id",
  XON: "organization_name organization_name_type_code id_number check_digit check_digit_scheme assigning_authority identifier_type_code assigning_facility name_representation_code organization_identifier",
  ED: "source_application type_of_data data_subtype encoding data",
}).map(([k, v]) => [k, v.split(" ")]));
const TYPE_ALIAS = { CE: "CWE", CNE: "CWE", DT: "DTM", TS: "DTM", DTM: "DTM" };

const SIMPLE_ESC = { F: "fs", S: "comp", T: "sub", R: "rep", E: "esc" };

function unescapeHl7(s, enc) {
  if (!s.includes(enc.esc)) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== enc.esc) { out += s[i]; continue; }
    const j = s.indexOf(enc.esc, i + 1);
    if (j < 0) { out += s.slice(i); break; }
    const code = s.slice(i + 1, j);
    if (SIMPLE_ESC[code]) out += enc[SIMPLE_ESC[code]];
    else if (code === ".br") out += "\n";
    else if (/^X([0-9A-Fa-f]{2})+$/.test(code)) out += Buffer.from(code.slice(1), "hex").toString("latin1");
    // other escapes are formatting hints (\H\, \N\, \.sp\ ...): dropped
    i = j;
  }
  return out;
}

const trimEnd = (a) => { while (a.length && (a[a.length - 1] === "" || a[a.length - 1] == null)) a.pop(); return a; };

function parseComponent(raw, enc) {
  const subs = trimEnd(raw.split(enc.sub).map((x) => unescapeHl7(x, enc)));
  return subs.length <= 1 ? (subs[0] ?? "") : subs;
}

function parseRepetition(raw, type, enc) {
  const comps = raw.split(enc.comp).map((c) => parseComponent(c, enc));
  const t = TYPE_ALIAS[type] ?? type;
  if (t === "DTM") return comps.length === 1 && typeof comps[0] === "string" ? hl7Date(comps[0]) : comps;
  const names = TYPES[t];
  if (names) {
    const obj = {};
    comps.forEach((c, i) => { if (c !== "") obj[names[i] ?? `component_${i + 1}`] = c; });
    if (t === "ED" && typeof obj.data === "string") { // embedded documents are huge base64 blobs: keep metadata only
      obj.data_length = obj.data.length;
      obj.data = "[omitted]";
    }
    return obj;
  }
  trimEnd(comps);
  return comps.length <= 1 ? (comps[0] ?? "") : comps;
}

function parseField(raw, type, enc) {
  if (raw === "" || raw == null) return null;
  const reps = raw.split(enc.rep).map((r) => parseRepetition(r, type, enc))
    .filter((r) => r !== "" && !(typeof r === "object" && !Object.keys(r).length));
  if (!reps.length) return null;
  return reps.length === 1 ? reps[0] : reps;
}

function parseSegment(line, enc, lineNo) {
  const parts = line.split(enc.fs);
  const id = parts[0];
  if (!/^[A-Z][A-Z0-9]{2}$/.test(id)) throw bad(`Line ${lineNo} is not a valid HL7 segment`);
  const isMsh = id === "MSH";
  const raw = isMsh ? [enc.fs, ...parts.slice(1)] : parts.slice(1); // raw[n-1] is field n (MSH-1 is the separator itself)
  const table = SEGMENTS[id] ?? {};
  const fields = {};
  const valueType = id === "OBX" ? (raw[1] ?? "").split(enc.comp)[0] : null;
  raw.forEach((r, idx) => {
    const n = idx + 1;
    if (isMsh && n <= 2) { fields[n === 1 ? "field_separator" : "encoding_characters"] = r; return; }
    const def = table[n];
    let v;
    if (id === "OBX" && n === 5) {
      v = parseField(r, valueType, enc);
      if (valueType === "NM" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) v = Number(v);
    } else {
      v = parseField(r, def?.type, enc);
    }
    if (v !== null) fields[def?.name ?? `field_${n}`] = v;
  });
  return { segment: id, fields };
}

function splitMessages(text) {
  const lines = text.replace(/[\x0b\x1c]/g, "").split(/\r\n|\r|\n/);
  const messages = [];
  let cur = null;
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    if (/^(FHS|BHS|BTS|FTS)[^A-Za-z0-9]/.test(line)) return; // batch/file envelope
    if (/^MSH[^A-Za-z0-9\s]/.test(line)) {
      cur = { line: i + 1, lines: [] };
      messages.push(cur);
    }
    if (!cur) throw bad(`Line ${i + 1}: segment found before any MSH header`);
    cur.lines.push([line, i + 1]);
  });
  return messages;
}

function summarize(segments) {
  const by = (id) => segments.filter((s) => s.segment === id).map((s) => s.fields);
  const first = (id) => by(id)[0];
  const msh = first("MSH") ?? {};
  const summary = {
    message: {
      type: msh.message_type?.message_code, trigger_event: msh.message_type?.trigger_event,
      structure: msh.message_type?.message_structure, control_id: msh.message_control_id,
      datetime: msh.message_datetime, version: msh.version_id?.version_id ?? msh.version_id,
      processing_id: msh.processing_id?.processing_id ?? msh.processing_id,
      sending_application: msh.sending_application, sending_facility: msh.sending_facility,
      receiving_application: msh.receiving_application, receiving_facility: msh.receiving_facility,
    },
    event: first("EVN"),
    patient: first("PID"),
    primary_care: first("PD1"),
    next_of_kin: by("NK1"),
    visit: first("PV1") || first("PV2") ? { ...first("PV1"), ...first("PV2") } : undefined,
    allergies: by("AL1"),
    diagnoses: by("DG1"),
    procedures: by("PR1"),
    insurance: by("IN1"),
    guarantor: by("GT1"),
    immunizations: by("RXA"),
    document: first("TXA"),
    acknowledgment: first("MSA"),
    errors: by("ERR"),
  };

  // Orders/results: ORC and OBR open a group; OBX rows and NTE comments attach to the most recent one.
  const orders = [];
  const loose = [];
  let order = null, last = null;
  for (const { segment, fields } of segments) {
    if (segment === "ORC") { order = { order: fields, results: [] }; orders.push(order); last = order; }
    else if (segment === "OBR") {
      if (!order || order.request) { order = { results: [] }; orders.push(order); }
      order.request = fields; last = order;
    } else if (segment === "OBX") {
      const row = { ...fields };
      (order ? order.results : loose).push(row);
      last = row;
    } else if (segment === "NTE" && last) (last.notes ??= []).push(fields.comment ?? fields);
  }
  summary.orders = orders;
  summary.observations = loose;
  return compact(summary);
}

export function parseHl7v2(text) {
  const t = text.replace(/^﻿/, "");
  const messages = splitMessages(t).map((m) => {
    const msh = m.lines[0][0];
    if (msh.length < 8) throw bad(`Line ${m.line}: MSH header is too short`);
    const fs = msh[3];
    const encChars = msh.slice(4).split(fs)[0];
    if (encChars.length < 4) throw bad(`Line ${m.line}: MSH-2 must declare four encoding characters`);
    const enc = { fs, comp: encChars[0], rep: encChars[1], esc: encChars[2], sub: encChars[3] };
    const segments = m.lines.map(([line, no]) => parseSegment(line, enc, no));
    return { summary: summarize(segments), segments };
  });
  if (!messages.length) throw bad("No HL7 messages found");
  return {
    format: "hl7v2",
    message_count: messages.length,
    messages,
  };
}
