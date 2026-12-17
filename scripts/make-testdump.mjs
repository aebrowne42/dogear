#!/usr/bin/env node
// Build testdump/: a folder of files for trying the app by hand. It is never committed (see .gitignore).
//
//   node scripts/make-testdump.mjs [out-dir]                 (default: testdump/ in the repo)
//   node scripts/make-testdump.mjs --samples <dir>           use an existing copy of py-pdf/sample-files
//   node scripts/make-testdump.mjs --no-samples              only the generated documents (no download)
//
// 01–10  real-world PDF quirks from https://github.com/py-pdf/sample-files (CC-BY-SA-4.0), sorted by the trouble each
//        causes. Downloaded with git on each run unless --samples is given.
// 11–18  made-up financial documents with an answer key (scripts/testdump-finance.mjs): invoices, statements,
//        receipts, pay stubs, bills, contracts, résumés, and scanned copies. Every name and number is invented.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFinance } from "./testdump-finance.mjs";

const SAMPLES_REPO = "https://github.com/py-pdf/sample-files.git";
const SAMPLES_COMMIT = "80d67b91f3e28909756ca7807bbe8f43b599d12f"; // the version these folders were chosen from (2026-11-05)

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const noSamples = args.includes("--no-samples") && (args.splice(args.indexOf("--no-samples"), 1), true);
let samplesDir = flag("--samples");
const out = resolve(args[0] ?? fileURLToPath(new URL("../testdump/", import.meta.url)));

// folder -> [what it tests, files (paths inside sample-files)]
const SAMPLES = {
  "01-plain-text": ["Ordinary text documents; should read cleanly", [
    "001-trivial/minimal-document.pdf", "002-trivial-libre-office-writer/002-trivial-libre-office-writer.pdf",
    "004-pdflatex-4-pages/pdflatex-4-pages.pdf", "011-google-doc-document/google-doc-document.pdf",
    "021-pdfa/crazyones-pdfa.pdf", "026-latex-multicolumn/multicolumn.pdf"]],
  "02-long-document": ["117-page German lecture notes; tests long input, chunking and search", ["009-pdflatex-geotopo/GeoTopo.pdf"]],
  "03-forms-and-fields": ["Fillable forms and key/value layouts; tests field extraction", [
    "010-pdflatex-forms/pdflatex-forms.pdf", "012-libreoffice-form/libreoffice-form.pdf",
    "013-reportlab-overlay/reportlab-overlay.pdf", "022-pdfkit/pdfkit.pdf"]],
  "04-scans-no-text": ["Image-only pages with no text layer; read by the vision model", [
    "007-imagemagick-images/imagemagick-images.pdf", "007-imagemagick-images/imagemagick-ASCII85Decode.pdf",
    "007-imagemagick-images/imagemagick-CCITTFaxDecode.pdf", "007-imagemagick-images/imagemagick-lzw.pdf",
    "019-grayscale-image/grayscale-image.pdf", "023-cmyk-image/cmyk-image.pdf", "008-reportlab-inline-image/inline-image.pdf"]],
  "05-images": ["Loose image files (JPEG/PNG); tests the image upload path", [
    "003-pdflatex-image/image.jpg", "007-imagemagick-images/smile.jpg", "007-imagemagick-images/smile.png",
    "009-pdflatex-geotopo/page-23-Im2.png", "018-base64-image/page-0-QuickPDFImd32aa1ab.png", "027-cropped-rotated-scaled/censor.png"]],
  "06-non-english": ["Arabic right-to-left text, rotated pages, an odd font map, and an HTML version", [
    "015-arabic/habibi.pdf", "015-arabic/habibi-rotated.pdf", "015-arabic/habibi-oneline-cmap.pdf", "015-arabic/habibi.html"]],
  "07-structure": ["Outlines, links, annotations, an attachment, tagged PDF, rotated/cropped pages", [
    "006-pdflatex-outline/pdflatex-outline.pdf", "014-outlines/mistitled_outlines_example.pdf",
    "016-libre-office-link/libre-office-link.pdf", "024-annotations/annotated_pdf.pdf", "025-attachment/with-attachment.pdf",
    "030-tagged-pdf/tagged.pdf", "027-cropped-rotated-scaled/cropped-rotated-scaled.pdf"]],
  "08-embedded-images": ["Text plus images stored in unusual ways (base64, CMYK, PNG predictors, layers, XMP)", [
    "003-pdflatex-image/pdflatex-image.pdf", "018-base64-image/base64image.pdf", "020-xmp/output_with_metadata_pymupdf.pdf",
    "028-image-references-deduplication/wrong-references.pdf", "029-optional-content-groups/ocg_map_test.pdf",
    "031-png-predictors/png-predictors.pdf", "032-png-predictors-low-bit-depth/png-predictors-low-bit-depth.pdf"]],
  "09-should-fail-cleanly": ["Files the app can't read; each should give a clear message, not a crash", [
    "005-libreoffice-writer-password/libreoffice-writer-password.pdf", "017-unreadable-meta-data/unreadablemetadata.pdf",
    "007-imagemagick-images/smile.tiff", "012-libreoffice-form/libreoffice-form.odt"]],
  "10-duplicates": ["Same text as 02-long-document/GeoTopo.pdf but different bytes (compressed); a near-duplicate", [
    "009-pdflatex-geotopo/GeoTopo-komprimiert.pdf"]],
};
const HEADER = "file,category,tests,source,producer,pages,encrypted,images,forms,annotations,size_kb";
const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

mkdirSync(out, { recursive: true });
const manifest = [HEADER];
let tmp = null;
if (!noSamples) {
  if (!samplesDir) {
    tmp = mkdtempSync(join(tmpdir(), "sample-files-"));
    samplesDir = join(tmp, "sample-files");
    console.log(`Downloading ${SAMPLES_REPO} …`);
    const git = (...a) => spawnSync("git", a, { stdio: ["ignore", "ignore", "inherit"] }).status === 0;
    if (!git("clone", "--quiet", SAMPLES_REPO, samplesDir) || !git("-C", samplesDir, "checkout", "--quiet", SAMPLES_COMMIT)) {
      console.error("Could not download the sample files (no git or no internet?). Run again with --no-samples to skip them.");
      process.exit(1);
    }
  }
  const meta = Object.fromEntries(JSON.parse(readFileSync(join(samplesDir, "files.json"), "utf8")).data.map((f) => [f.path, f]));
  for (const [folder, [why, files]] of Object.entries(SAMPLES)) {
    rmSync(join(out, folder), { recursive: true, force: true });
    mkdirSync(join(out, folder), { recursive: true });
    for (const p of files) {
      const from = join(samplesDir, p);
      if (!existsSync(from)) { console.warn(`  missing in sample-files, skipped: ${p}`); continue; }
      copyFileSync(from, join(out, folder, basename(p)));
      const m = meta[p] ?? {};
      const ann = m.path ? Object.values(m.annotations ?? {}).reduce((a, b) => a + b, 0) : "";
      manifest.push([`${folder}/${basename(p)}`, folder, why, `py-pdf/sample-files/${p}`, m.producer ?? "", m.pages ?? "", m.encrypted ?? "", m.images ?? "", m.forms ?? "", ann, Math.round(statSync(from).size / 1024)].map(q).join(","));
    }
  }
  copyFileSync(join(samplesDir, "LICENSE"), join(out, "LICENSE-CC-BY-SA-4.0.txt"));
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
writeFileSync(join(out, "manifest.csv"), manifest.join("\n") + "\n"); // the generator adds its own rows to this
const fin = await makeFinance(out);
writeFileSync(join(out, "README.md"), readme());
console.log(`${out}: ${noSamples ? 0 : manifest.length - 1} sample files, ${fin.documents} generated documents, ${fin.expected} expected values, ${fin.transactions} transactions`);

function readme() {
  return `# Test dump

Made by \`node scripts/make-testdump.mjs\`. Run it again to rebuild this folder. The folder is not committed, so keep
your own notes elsewhere: they would be overwritten.

Two halves:

- **01–10: real-world PDF quirks.** Files from [py-pdf/sample-files](https://github.com/py-pdf/sample-files),
  sorted by the kind of trouble each causes. Mostly filler text, so they test whether documents are *read*, not
  whether values are *extracted*. CC-BY-SA-4.0 (see \`LICENSE-CC-BY-SA-4.0.txt\`).
- **11–18: made-up financial documents** with real values to extract. Everything is fictional: people,
  businesses, addresses (\`.example\` domains, 555-01xx phone numbers). It covers one person, Jordan Avery, and their
  side business, Avery Design Studio, from January to June 2026.

## The made-up documents agree with each other

All the documents describe the same six months, so they can be checked against each other:

- **Pay stubs:** net pay = the payroll deposit on the checking statement.
- **Receipts:** each total = a card line on the checking (debit ****6615) or Visa (****7730) statement.
- **Visa:** each statement's new balance is paid from checking on the 22nd of the next month.
- **Invoices:** invoices Avery Design Studio sends are paid into checking. ADS-2026-005 is never paid.
- **Kestrel Print:** invoice K-5531 is paid by bill pay on Mar 30. Credit memo CN-0142 refers back to it.
- **Atelier Brume:** the French invoice in EUR is paid by an international wire in USD, plus a $25 fee.
- **Electric bills:** autopaid on the due date. Usage goes down from winter to spring.
- **Internet bills:** the price rises in April (the April bill says so), and the statement amount changes to match.
- **Lease:** the $1,650 rent appears on every checking statement.
- **Services agreement:** the $85/hour rate and the 10% discount appear on invoices ADS-2026-002 and -004.

Answer keys:

- **\`expected-values.csv\`:** the correct value of each key field per file (file, type, field, expected).
- **\`expected-transactions.csv\`:** every transaction on all three accounts, with running balances. Use it to check
  statement rows, Explore and Trends.

| Folder | Files | What it tests |
|---|---|---|
| \`11-invoices\` | ${fin.byFolder["11-invoices"]} | Four layouts: a 72-line 3-page invoice; discount; past-due stamp; vendor invoice with tax and shipping; credit memo; French A4 invoice in EUR with TVA; an already-paid invoice |
| \`12-bank-statements\` | ${fin.byFolder["12-bank-statements"]} | Checking Jan–Jun (balances carry over), Visa May–Jun, savings Q1–Q2 |
| \`13-receipts\` | ${fin.byFolder["13-receipts"]} | Thermal receipts: groceries with T/N tax flags, fuel, café, restaurant with a "handwritten" tip, pharmacy, hardware |
| \`14-pay-stubs\` | ${fin.byFolder["14-pay-stubs"]} | Semi-monthly stubs with year-to-date columns; Mar 31 has a bonus. There is no built-in pay-stub type |
| \`15-utility-bills\` | ${fin.byFolder["15-utility-bills"]} | Electric bills with a usage chart and tear-off stub; two internet bills |
| \`16-contracts\` | ${fin.byFolder["16-contracts"]} | Residential lease; design services agreement |
| \`17-resumes\` | ${fin.byFolder["17-resumes"]} | Two résumés with different layouts |
| \`18-scanned-copies\` | ${fin.byFolder["18-scanned-copies"]} | Image-only copies of documents above: phone photos (tilted, shadowed), a faded receipt, flatbed scans, a PNG |

\`18-scanned-copies\` contains copies of documents in 11–15. If you upload both, the app sees the same document twice.

## Sample-files folders

| Folder | Files | What to expect |
|---|---|---|
${Object.entries(SAMPLES).map(([f, [why, files]]) => `| \`${f}\` | ${files.length} | ${why} |`).join("\n")}

The password for \`libreoffice-writer-password.pdf\` isn't published, so treat it as a locked file.

\`manifest.csv\` lists every file in both halves, with its folder, what it tests, and its metadata. It's also a small
table you can upload to try the CSV path.
`;
}
