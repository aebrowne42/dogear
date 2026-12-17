// Office and Access files -> text for the model. Fixtures come from samples/make-office.mjs (built by hand from minimal
// Office Open XML) and samples/database.accdb (a real Access 2007+ file from mdb-reader's own test data, MIT licence).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { officeToText, XLSX_MIME, DOCX_MIME, PPTX_MIME, ACCESS_MIME } from "../lib/office/index.js";
import { detectMime, assertAllowedName, ALLOWED_EXTENSIONS } from "../lib/filetypes.js";
import { HttpError } from "../lib/schemas.js";
import { makeZip } from "./helpers/zip.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
const fails = (fn, status, re) => assert.throws(fn, (e) => e instanceof HttpError && e.status === status && re.test(e.message), `expected ${status} ${re}`);

test("xlsx: shared and inline strings, date serials as ISO dates, float noise removed, formula values, hidden sheets skipped", () => {
  const r = officeToText(sample("statement.xlsx"), XLSX_MIME);
  assert.equal(r.text, [
    "## Sheet: Statement",
    "First Meridian Bank",
    "Statement Period | 2026-10-01 to 2026-10-31",
    "Date | Description | Category | Amount | Balance",
    "2026-10-03 | Payroll deposit | credit | 1500 | 3950",
    "2026-10-09 | Grocery Mart | debit | -300 | 3650",   // -300.00000000000006 in the file
    "2026-10-15 | Pacific Power & Light | debit | -544.5 | 3105.5",
  ].join("\n"));
  assert.match(r.note, /1 sheet, 6 rows; 1 hidden sheet skipped/);
  assert.ok(!r.text.includes("HIDDEN-LOOKUP-DATA"));
});

test("xlsx: 1904 date system, prefixed XML namespaces, booleans and times", () => {
  const NS = 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const zip = makeZip({
    "xl/workbook.xml": `<x:workbook ${NS}><x:workbookPr date1904="1"/><x:sheets><x:sheet name="S" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="x"><Relationship Id="rId1" Target="worksheets/s.xml"/></Relationships>',
    "xl/styles.xml": `<x:styleSheet ${NS}><x:cellXfs count="3"><x:xf numFmtId="0"/><x:xf numFmtId="14"/><x:xf numFmtId="21"/></x:cellXfs></x:styleSheet>`,
    "xl/worksheets/s.xml": `<x:worksheet ${NS}><x:sheetData><x:row r="1"><x:c r="A1" s="1"><x:v>0</x:v></x:c><x:c r="B1" t="b"><x:v>1</x:v></x:c><x:c r="D1" s="2"><x:v>0.75</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
  });
  const r = officeToText(zip, XLSX_MIME);
  assert.equal(r.text, "## Sheet: S\n1904-01-01 | TRUE |  | 18:00:00"); // serial 0 in the 1904 system; gap at column C kept; 0.75 = 6pm
});

test("xlsx: only date-like number formats become dates ([Magenta], currency and percent formats stay numbers; [$-409] locales and [h] elapsed time are dates)", () => {
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const fmts = ["0.00;[Magenta]-0.00", '"$"#,##0.00', "0.0%", "0.00E+00", "[$-409]mmm d, yyyy", "[h]:mm:ss", "General"];
  const styles = `<styleSheet ${NS}><numFmts count="${fmts.length}">${fmts.map((f, i) => `<numFmt numFmtId="${170 + i}" formatCode="${f.replace(/"/g, "&quot;")}"/>`).join("")}</numFmts><cellXfs count="${fmts.length}">${fmts.map((_, i) => `<xf numFmtId="${170 + i}"/>`).join("")}</cellXfs></styleSheet>`;
  const cells = fmts.map((_, i) => `<c r="${"ABCDEFG"[i]}1" s="${i}"><v>45000.5</v></c>`).join("");
  const zip = makeZip({
    "xl/workbook.xml": `<workbook ${NS}><sheets><sheet name="F" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/s.xml"/></Relationships>',
    "xl/styles.xml": styles,
    "xl/worksheets/s.xml": `<worksheet ${NS}><sheetData><row r="1">${cells}</row></sheetData></worksheet>`,
  });
  const [magenta, dollars, percent, sci, locale, elapsed, general] = officeToText(zip, XLSX_MIME).text.split("\n")[1].split(" | ");
  assert.deepEqual([magenta, dollars, percent, sci, general], ["45000.5", "45000.5", "45000.5", "45000.5", "45000.5"]);
  assert.equal(locale, "2023-03-15 12:00:00"); assert.equal(elapsed, "2023-03-15 12:00:00");
});

test("docx: split runs keep their spaces; header, footer, tables; tracked deletions and tab stops are not text", () => {
  const r = officeToText(sample("letter.docx"), DOCX_MIME);
  assert.equal(r.text, [
    "[Header]", "Pacific Power & Light Company",
    "Notice of rate change",            // three runs, the middle one a lone space
    "Effective\tJanuary 1, 2027",       // a real tab character, not the paragraph's tab-stop definition
    "Your rate is $0.12 per kWh.",      // <w:del> text ("wrong") dropped, <w:ins> kept
    "Plan | Rate", "Residential | 0.12",
    "[Footer]", "Customer service 1-800-555-0100",
  ].join("\n"));
  assert.ok(!r.text.includes("wrong"));
});

test("pptx: slides in presentation order, not file-name order", () => {
  const r = officeToText(sample("deck.pptx"), PPTX_MIME);
  assert.equal(r.text, "## Slide 1\nAgenda\nBudget review\n\n## Slide 2\nQ3 results\nRevenue up 12%");
  assert.match(r.note, /2 slides/);
});

test("access: user tables become header + rows; typed values are readable; empty tables are skipped", () => {
  const r = officeToText(sample("database.accdb"), ACCESS_MIME);
  assert.match(r.text, /^## Table: Table1 \(2 rows\)\nA \| B \| C \| D \| E \| F \| G \| H \| I\na \| b \| 0 \| 0 \| 0 \| 0 \| 1981-12-12 \| 0\.0000 \| FALSE\nabcdefg \| hijklmnop \| 2 \| 222 \| 333333333 \| 444\.555 \| 1974-09-21 \| 3\.5000 \| TRUE$/);
  assert.match(r.note, /1 table.*3 empty tables skipped/);
  fails(() => officeToText(Buffer.from("not a database at all"), ACCESS_MIME), 422, /Could not read this Access database/);
});

test("zip safety: a directory that lies about sizes cannot inflate past the limit; encrypted, truncated and wrong-kind files are clean errors", () => {
  // decompression bomb: ~70 MB of zeros in a few KB, with the central directory claiming it is only 100 bytes
  const bomb = makeZip({ "word/document.xml": Buffer.alloc(70 * 1024 * 1024) });
  assert.ok(bomb.length < 200_000, `bomb is tiny on disk (${bomb.length} bytes)`);
  const lie = Buffer.from(bomb);
  lie.writeUInt32LE(100, lie.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
  fails(() => officeToText(lie, DOCX_MIME), 413, /too large once unpacked/);
  fails(() => officeToText(bomb, DOCX_MIME), 413, /too large once unpacked/); // and the honest version is refused up front

  const enc = makeZip({ "word/document.xml": "<w:document/>" });
  enc.writeUInt16LE(1, enc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8); // general-purpose bit 0: encrypted
  fails(() => officeToText(enc, DOCX_MIME), 422, /password-protected/);

  fails(() => officeToText(sample("letter.docx").subarray(0, 40), DOCX_MIME), 422, /not a valid Office file/);
  fails(() => officeToText(makeZip({ "readme.txt": "hi" }), XLSX_MIME), 422, /not a valid \.xlsx/);
  fails(() => officeToText(sample("letter.docx"), XLSX_MIME), 422, /not a valid \.xlsx/);  // a docx renamed .xlsx
  fails(() => officeToText(sample("statement.xlsx"), PPTX_MIME), 422, /not a valid \.pptx/);
  fails(() => officeToText(makeZip({ "word/document.xml": '<w:document xmlns:w="x"><w:body></w:body></w:document>' }), DOCX_MIME), 422, /No readable text/);
  fails(() => officeToText(makeZip({ "word/document.xml": "<w:document><w:body><!DOCTYPE" }), DOCX_MIME), 422, /Malformed XML/);
});

test("xml safety: entities are never expanded (no XXE or entity bombs through a docx)", () => {
  const evil = '<!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd"><!ENTITY a "AAAA">]><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>&x; &a; &amp; ok</w:t></w:r></w:p></w:body></w:document>';
  const r = officeToText(makeZip({ "word/document.xml": evil }), DOCX_MIME);
  assert.equal(r.text, "&x; &a; & ok");
});

test("big spreadsheets stop at the size budget instead of exhausting memory", () => {
  const rows = Array.from({ length: 60_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>row number ${i} with some padding text</t></is></c></row>`).join("");
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const zip = makeZip({
    "xl/workbook.xml": `<workbook ${NS}><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/s.xml"/></Relationships>',
    "xl/worksheets/s.xml": `<worksheet ${NS}><sheetData>${rows}</sheetData></worksheet>`,
  });
  const r = officeToText(zip, XLSX_MIME);
  assert.ok(r.text.length <= 400_100, `length ${r.text.length}`);
  assert.match(r.text, /the rest of this file was not read/);
  assert.ok(r.text.startsWith("## Sheet: Big\nrow number 0 with"));
});

test("upload checks: office extensions are accepted by content, renamed or legacy files get a clear message", () => {
  for (const e of [".xlsx", ".xlsm", ".docx", ".docm", ".pptx", ".mdb", ".accdb", ".tsv"]) assert.ok(ALLOWED_EXTENSIONS.includes(e), e);
  assert.equal(detectMime(sample("statement.xlsx"), "a.xlsx"), XLSX_MIME);
  assert.equal(detectMime(sample("statement.xlsx"), "a.xlsm"), XLSX_MIME);
  assert.equal(detectMime(sample("letter.docx"), "Letter.DOCX"), DOCX_MIME);
  assert.equal(detectMime(sample("deck.pptx"), "d.pptx"), PPTX_MIME);
  assert.equal(detectMime(sample("database.accdb"), "d.accdb"), ACCESS_MIME);
  assert.equal(detectMime(Buffer.from("a\tb\n1\t2\n"), "t.tsv"), "text/tab-separated-values");
  fails(() => detectMime(sample("invoice.pdf"), "x.xlsx"), 415, /do not match its \.xlsx extension/);
  fails(() => detectMime(sample("letter.docx"), "x.accdb"), 415, /do not match/);
  fails(() => detectMime(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]), "locked.docx"), 415, /password-protected or in an old format/);
  for (const [name, hint] of [["old.xls", ".xlsx"], ["old.doc", ".docx"], ["old.ppt", ".pptx"]]) fails(() => assertAllowedName(name), 415, new RegExp(`save it as \\${hint}`));
  fails(() => assertAllowedName("x.exe"), 415, /Unsupported file type/);
});
