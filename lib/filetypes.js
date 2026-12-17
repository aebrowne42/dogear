import { HttpError } from "./schemas.js";
import { XLSX_MIME, DOCX_MIME, PPTX_MIME, ACCESS_MIME } from "./office/index.js";

// Allowed upload types. To support a new type, add a row here.
// `sniff` checks the file's real contents so a renamed file can't slip through.
const startsWith = (...bytes) => (b) => bytes.every((v, i) => b[i] === v);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

const zipMagic = startsWith(0x50, 0x4b, 0x03, 0x04); // "PK\3\4": Office Open XML files are zip archives
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // legacy Office files, and password-protected modern ones
const isOle = startsWith(...OLE_MAGIC);
// Access databases carry their engine name at byte 4: "Standard Jet DB" (.mdb) or "Standard ACE DB" (.accdb)
const isAccess = (b) => /^Standard (Jet|ACE) DB/.test(b.subarray(4, 19).toString("latin1"));
const LEGACY = { ".xls": ".xlsx", ".doc": ".docx", ".ppt": ".pptx" };

const TYPES = [
  { exts: [".pdf"], mime: "application/pdf", sniff: startsWith(...ascii("%PDF-")) },
  { exts: [".jpg", ".jpeg"], mime: "image/jpeg", sniff: startsWith(0xff, 0xd8, 0xff) },
  { exts: [".png"], mime: "image/png", sniff: startsWith(0x89, 0x50, 0x4e, 0x47) },
  { exts: [".webp"], mime: "image/webp", sniff: (b) => startsWith(...ascii("RIFF"))(b) && b.subarray(8, 12).toString() === "WEBP" },
  { exts: [".txt"], mime: "text/plain", text: true },
  { exts: [".md"], mime: "text/markdown", text: true },
  { exts: [".csv"], mime: "text/csv", text: true },
  { exts: [".tsv"], mime: "text/tab-separated-values", text: true },
  // Microsoft Office / Access: converted to text by lib/office/ and then read by the model like any other text.
  { exts: [".xlsx", ".xlsm"], mime: XLSX_MIME, sniff: zipMagic, office: true },
  { exts: [".docx", ".docm"], mime: DOCX_MIME, sniff: zipMagic, office: true },
  { exts: [".pptx"], mime: PPTX_MIME, sniff: zipMagic, office: true },
  { exts: [".mdb", ".accdb"], mime: ACCESS_MIME, sniff: isAccess },
  { exts: [".json"], mime: "application/json", text: true },
  // Web pages: made into plain text by lib/markup.js (scripts, styles and hidden parts dropped). Often Windows-1252.
  { exts: [".htm", ".html", ".xhtml"], mime: "text/html", text: true, lenient: true },
  // Healthcare (EHR) formats, parsed directly by lib/ehr/ — no model involved.
  // `lenient`: legacy interfaces often send Windows-1252/Latin-1, so non-UTF-8 text is accepted.
  { exts: [".hl7", ".hl7v2", ".er7"], mime: "text/x-hl7", text: true, lenient: true },          // HL7 v2 (ADT, ORU, ORM, MDM, VXU, ...)
  { exts: [".edi", ".x12", ".837", ".835", ".834", ".270", ".271", ".276", ".277", ".278"], mime: "application/edi-x12", text: true, lenient: true },
  // C-CDA / CCD are parsed directly; any other XML is read as an outline of its elements (lib/markup.js). XML may declare
  // a non-UTF-8 encoding.
  { exts: [".xml", ".cda", ".ccd", ".ccda"], mime: "application/xml", text: true, lenient: true },
  { exts: [".ndjson"], mime: "application/x-ndjson", text: true },                               // FHIR bulk export
];

const TEXT_MIMES = new Set(TYPES.filter((t) => t.text).map((t) => t.mime));
export const isTextMime = (mime) => mime.startsWith("text/") || TEXT_MIMES.has(mime);

/** "utf-16le" / "utf-16be" when the text starts with a UTF-16 byte-order mark (Notepad's "Unicode", many Windows exports). */
const utf16Of = (buf) => (buf[0] === 0xff && buf[1] === 0xfe ? "utf-16le" : buf[0] === 0xfe && buf[1] === 0xff ? "utf-16be" : null);

/** The encoding a web page or XML file says it is in (<meta charset>, http-equiv Content-Type, <?xml encoding?>), if any. */
function declaredCharset(buf) {
  const head = buf.subarray(0, 4096).toString("latin1");
  const m = /<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head) ?? /<meta[^>]*\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return m?.[1] ?? null;
}

/**
 * Decode an uploaded text file (never throws; drops a BOM): UTF-16 when it has a UTF-16 byte-order mark; UTF-8 when it is
 * valid UTF-8; otherwise the encoding the file declares (web pages, XML) when there is one; otherwise Windows-1252.
 */
export function decodeText(buf) {
  let s;
  const utf16 = utf16Of(buf);
  if (utf16) s = new TextDecoder(utf16).decode(buf);
  else {
    try {
      s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      const declared = declaredCharset(buf);
      try { s = new TextDecoder(declared && !/^utf-?8$/i.test(declared) ? declared : "windows-1252").decode(buf); }
      catch { s = new TextDecoder("windows-1252").decode(buf); } // an encoding name this server doesn't know
    }
  }
  return s.replace(/^\uFEFF/, "");
}

export const ALLOWED_EXTENSIONS = TYPES.flatMap((t) => t.exts);

const extOf = (filename) => {
  const m = /\.[^./\\]+$/.exec(filename ?? "");
  return m ? m[0].toLowerCase() : "";
};

const typeFor = (filename) => {
  const ext = extOf(filename);
  const type = TYPES.find((t) => t.exts.includes(ext));
  if (!type) {
    if (LEGACY[ext]) throw new HttpError(415, `Old-format ${ext} files are not supported. Open the file and save it as ${LEGACY[ext]}, then upload that.`);
    throw new HttpError(415, `Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`);
  }
  return type;
};

/** Cheap check on the filename alone, so we can reject before reading the upload. */
export const assertAllowedName = (filename) => void typeFor(filename);

/** Validates the file's contents against its extension; returns the mime type to use. */
export function detectMime(buf, filename) {
  const type = typeFor(filename);
  if (buf.length === 0) throw new HttpError(400, "File is empty");
  if (type.text) {
    if (utf16Of(buf)) return type.mime; // UTF-16 text: zero bytes are part of every character, and it decodes as such
    if (buf.includes(0)) throw new HttpError(415, `File does not look like a text ${type.exts[0]} file`);
    if (!type.lenient) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch {
        throw new HttpError(415, "Text files must be UTF-8 encoded");
      }
    }
  } else if (!type.sniff(buf)) {
    if (type.office && isOle(buf)) {
      throw new HttpError(415, `This ${extOf(filename)} file is password-protected or in an old format. Remove the password (or save it as a new ${extOf(filename)}) and upload it again.`);
    }
    throw new HttpError(415, `File contents do not match its ${extOf(filename)} extension`);
  }
  return type.mime;
}

/** The largest file accepted, through the page, the API or the watched folder (MAX_UPLOAD_MB). */
export const MAX_UPLOAD_BYTES = Math.round((Number(process.env.MAX_UPLOAD_MB) || 50) * 1024 * 1024);
