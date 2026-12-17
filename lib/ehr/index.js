// Detects and parses structured healthcare files without a language model.
// Formats are standards, not vendors: Epic, Cerner/Oracle Health, Meditech, athenahealth etc. emit HL7 v2 / C-CDA / FHIR,
// and payers such as Aetna exchange X12 EDI (837/835/270/271/834) and FHIR (Coverage, ExplanationOfBenefit).
import { parseHl7v2 } from "./hl7v2.js";
import { parseFhir } from "./fhir.js";
import { parseCda } from "./cda.js";
import { parseX12 } from "./x12.js";

const FORMATS = {
  hl7v2: { schema_name: "HL7 v2 message", parse: parseHl7v2 },
  x12: { schema_name: "X12 EDI (claims / eligibility / enrollment)", parse: parseX12 },
  cda: { schema_name: "C-CDA clinical document", parse: parseCda },
  fhir: { schema_name: "FHIR resources", parse: parseFhir },
};

export function sniffEhrFormat(text) {
  const t = text.replace(/^﻿/, "").replace(/^[\s\x0b\x1c]+/, "");
  if (/^(MSH|FHS|BHS)[^A-Za-z0-9\s]/.test(t)) return "hl7v2";
  if (/^ISA[^A-Za-z0-9\s]/.test(t)) return "x12";
  if (t[0] === "<" && /<([\w.-]+:)?ClinicalDocument[\s>]/.test(t.slice(0, 16384))) return "cda";
  if (t[0] === "{") return "fhir"; // confirmed (or rejected) by parseFhir
  return null;
}

/**
 * Returns {schema_id, schema_name, data} for a recognised healthcare file, or null if `text` isn't one.
 * Throws an HttpError(422) if the file is clearly one of these formats but malformed.
 */
export function parseEhr(text) {
  const format = sniffEhrFormat(text);
  if (!format) return null;
  const data = FORMATS[format].parse(text);
  if (!data) return null; // JSON that isn't FHIR
  return { schema_id: format, schema_name: FORMATS[format].schema_name, data };
}
