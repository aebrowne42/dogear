// Microsoft Office / Access files -> plain text for the model. (The healthcare formats in lib/ehr/ are parsed exactly;
// these are not: spreadsheets, documents, slides and databases have no fixed meaning, so they go to the model as text.)
import { openZip } from "./zip.js";
import { xlsxToText } from "./xlsx.js";
import { docxToText } from "./docx.js";
import { pptxToText } from "./pptx.js";
import { accessToText } from "./access.js";
import { HttpError } from "../schemas.js";

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const ACCESS_MIME = "application/x-msaccess";

const READERS = {
  [XLSX_MIME]: (buf) => xlsxToText(openZip(buf)),
  [DOCX_MIME]: (buf) => docxToText(openZip(buf)),
  [PPTX_MIME]: (buf) => pptxToText(openZip(buf)),
  [ACCESS_MIME]: (buf) => accessToText(buf),
};

export const isOfficeMime = (mime) => mime in READERS;

/** @returns {{text:string, note:string}} */
export function officeToText(buf, mime) {
  const out = READERS[mime](buf);
  if (!out.text.trim()) throw new HttpError(422, "No readable text was found in this file");
  return out;
}
