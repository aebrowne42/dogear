// Regenerates the sample Office files (synthetic, built by hand from minimal Office Open XML). Run: node samples/make-office.mjs
//   statement.xlsx  - a bank statement as a spreadsheet: shared + inline strings, date-formatted serials, a hidden sheet
//   letter.docx     - a letter with header, footer, a table, split runs (incl. a whitespace-only one) and a tracked deletion
//   deck.pptx       - two slides
// (An Access sample, accounts.accdb, is not generated: Access files can only be written by Access.)
import { writeFileSync } from "node:fs";
import { makeZip } from "../test/helpers/zip.js";

const NS_MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const HDR = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = (items) => `${HDR}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, t, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${t}" Target="${target}"/>`).join("")}</Relationships>`;

// ---- xlsx
// Excel date serials: 2026-10-03 = 46298 (days since 1899-12-30)
const serial = (iso) => Math.round((Date.parse(iso + "T00:00:00Z") - Date.UTC(1899, 11, 30)) / 86400000);
const strings = ["First Meridian Bank", "Statement Period", "2026-10-01 to 2026-10-31", "Date", "Description", "Category", "Amount", "Balance", "Payroll deposit", "credit", "Grocery Mart", "debit", "Pacific Power & Light"];
const sst = `${HDR}<sst ${NS_MAIN} count="${strings.length}" uniqueCount="${strings.length}">${strings.map((s) => `<si><t>${s.replace(/&/g, "&amp;")}</t></si>`).join("")}</sst>`;
const txn = (r, iso, desc, cat, amt, bal) =>
  `<row r="${r}"><c r="A${r}" s="1"><v>${serial(iso)}</v></c><c r="B${r}" t="s"><v>${desc}</v></c><c r="C${r}" t="s"><v>${cat}</v></c><c r="D${r}"><v>${amt}</v></c><c r="E${r}"><f>D${r}+1</f><v>${bal}</v></c></row>`;
const sheet1 = `${HDR}<worksheet ${NS_MAIN}><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c></row>
<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c></row>
<row r="4">${["3", "4", "5", "6", "7"].map((i, k) => `<c r="${"ABCDE"[k]}4" t="s"><v>${i}</v></c>`).join("")}</row>
${txn(5, "2026-10-03", 8, 9, 1500, 3950)}
${txn(6, "2026-10-09", 10, 11, -300.00000000000006, 3650)}
<row r="7"><c r="A7" s="2"><v>${serial("2026-10-15")}</v></c><c r="B7" t="inlineStr"><is><t>Pacific Power &amp; Light</t></is></c><c r="C7" t="s"><v>11</v></c><c r="D7"><v>-544.5</v></c><c r="E7"><v>3105.5</v></c></row>
</sheetData></worksheet>`;
const sheet2 = `${HDR}<worksheet ${NS_MAIN}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>HIDDEN-LOOKUP-DATA</t></is></c></row></sheetData></worksheet>`;
const xlsx = makeZip({
  "[Content_Types].xml": `${HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
  "_rels/.rels": REL([["rId1", "officeDocument", "xl/workbook.xml"]]),
  "xl/workbook.xml": `${HDR}<workbook ${NS_MAIN} ${NS_R}><workbookPr/><sheets><sheet name="Statement" sheetId="1" r:id="rId1"/><sheet name="Lookup" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": REL([["rId1", "worksheet", "worksheets/sheet1.xml"], ["rId2", "worksheet", "/xl/worksheets/sheet2.xml"]]),
  "xl/sharedStrings.xml": sst,
  "xl/styles.xml": `${HDR}<styleSheet ${NS_MAIN}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
  "xl/worksheets/sheet1.xml": sheet1,
  "xl/worksheets/sheet2.xml": sheet2,
});
writeFileSync(new URL("statement.xlsx", import.meta.url), xlsx);

// ---- docx
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const run = (t) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;
const para = (...runs) => `<w:p>${runs.join("")}</w:p>`;
const cellp = (t) => `<w:tc><w:p>${run(t)}</w:p></w:tc>`;
const docx = makeZip({
  "[Content_Types].xml": `${HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
  "_rels/.rels": REL([["rId1", "officeDocument", "word/document.xml"]]),
  "word/header1.xml": `${HDR}<w:hdr ${W}>${para(run("Pacific Power &amp; Light Company"))}</w:hdr>`,
  "word/footer1.xml": `${HDR}<w:ftr ${W}>${para(run("Customer service 1-800-555-0100"))}</w:ftr>`,
  "word/document.xml": `${HDR}<w:document ${W}><w:body>
${para(run("Notice"), run(" "), run("of rate change"))}
<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>${run("Effective")}<w:r><w:tab/></w:r>${run("January 1, 2027")}</w:p>
<w:p>${run("Your rate is ")}<w:del><w:r><w:delText>wrong</w:delText></w:r></w:del><w:ins><w:r><w:t>$0.12 per kWh</w:t></w:r></w:ins>${run(".")}</w:p>
<w:tbl><w:tr>${cellp("Plan")}${cellp("Rate")}</w:tr><w:tr>${cellp("Residential")}${cellp("0.12")}</w:tr></w:tbl>
</w:body></w:document>`,
});
writeFileSync(new URL("letter.docx", import.meta.url), docx);

// ---- pptx
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const slide = (...paras) => `${HDR}<p:sld ${P} ${A}><p:cSld><p:spTree><p:sp><p:txBody>${paras.map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
const pptx = makeZip({
  "[Content_Types].xml": `${HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
  "_rels/.rels": REL([["rId1", "officeDocument", "ppt/presentation.xml"]]),
  "ppt/presentation.xml": `${HDR}<p:presentation ${P} ${NS_R}><p:sldIdLst><p:sldId id="257" r:id="rId2"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": REL([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"]]),
  "ppt/slides/slide1.xml": slide("Q3 results", "Revenue up 12%"),
  "ppt/slides/slide2.xml": slide("Agenda", "Budget review"),
});
writeFileSync(new URL("deck.pptx", import.meta.url), pptx);
console.log("wrote statement.xlsx, letter.docx, deck.pptx");
