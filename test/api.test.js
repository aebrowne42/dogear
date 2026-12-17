// End-to-end: real server process + mock model + temp data dir, driven over HTTP the way the UI does it.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { startMockLlm, CANNED } from "./helpers/mock-llm.js";
import { makeImagePdf } from "./helpers/pdf.js";
import { textImage, sidewaysJpegWithExif } from "./helpers/images.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
let mock, server, base, dataDir, port, cookie = "";
const ADMIN = { username: "admin", password: "correct horse battery staple" };

before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-test-"));
  port = 38000 + Math.floor(Math.random() * 1000);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR_DATA_DIR: join(tmpdir(), "dogear-ocr-cache"), // OCR language data is cached across runs
      ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  cookie = await signIn(ADMIN.username, ADMIN.password);
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true }); // our own temp dir
});

// Every request carries the admin's session cookie unless `as` names another one ("" = signed out).
const j = async (path, opts = {}, as = cookie) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = cookie) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
async function signIn(username, password) {
  const res = await post("/api/auth/login", { username, password }, "POST", "");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return cookieOf(res);
}

async function upload(filename, buf, schema = "auto", tags = "") {
  const q = new URLSearchParams({ schema, filename, ...(tags ? { tags } : {}) });
  const job = await j("/api/jobs?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf });
  assert.equal(job.status, 202, JSON.stringify(job.body));
  return finish(job.body);
}
async function finish(job) {
  for (let i = 0; i < 100 && ["queued", "running"].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 100));
    job = (await j("/api/jobs/" + job.id)).body;
  }
  assert.equal(job.status, "done", job.error);
  return (await j("/api/results/" + job.result_id)).body;
}

test("a clean invoice: classified, verified, grounded, originals kept", async () => {
  const r = await upload("invoice.pdf", sample("invoice.pdf"));
  assert.equal(r.schema_id, "invoice");
  assert.equal(r.classification.method, "auto");
  assert.equal(r.classification.confidence, 1);
  assert.equal(r.needs_review, false);
  assert.deepEqual(r.validation.errors, []);
  assert.deepEqual(r.validation.warnings, []);
  assert.equal(r.core.vendor, "Acme Industrial Supply LLC");
  assert.equal(r.core.total, 1296);
  assert.deepEqual(r.data.extensions, { tax_rate: "8%" });           // [{key,value}] became a plain object
  assert.equal(r.data.document_type, "invoice");
  assert.equal(r.grounding.status, "ok");
  for (const p of ["issuer.name", "invoice_number", "dates.issue_date", "dates.due_date", "totals.total_amount", "line_items[1].amount"]) {
    assert.ok(r.grounding.fields[p], `${p} should be located`);
    assert.equal(r.grounding.fields[p].page, 1);
  }
  assert.equal(r.source.pages, 1);

  const png = await j(`/api/results/${r.id}/pages/1`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.deepEqual([...png.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await j(`/api/results/${r.id}/pages/2`)).status, 404);
  assert.ok(existsSync(join(dataDir, "files", r.id, "p1.png")), "rendered page is cached");

  const src = await j(`/api/results/${r.id}/source`);
  assert.deepEqual(src.body, sample("invoice.pdf"));
  assert.match(src.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''invoice\.pdf$/);
});

test("an unsure detection is still read as the detected type, flagged for review; changing the type re-extracts in place", async () => {
  const buf = Buffer.from("Order #5521  2 x Widget  $20.00   Ship to: 14 Oak St   Total $20.00");
  const r = await upload("ambiguous.txt", buf);
  assert.equal(r.schema_id, "invoice", "the detected type is used (it used to be re-routed to generic)");
  assert.equal(r.classification.type, "invoice");
  assert.equal(r.classification.uncertain, true);
  assert.equal(r.classification.routed_to_generic, undefined);
  assert.equal(r.classification.confidence, 0.55);
  assert.equal(r.classification.suggested, "receipt");
  assert.deepEqual(r.classification.alternatives.map((a) => a.type), ["receipt"], "generic is not scored, so it is never an alternative");
  assert.equal(r.needs_review, true);
  assert.match(r.review_reasons[0], /Detected as "invoice" but only 55% sure \(it may be "receipt"\)/);
  assert.equal(r.grounding.status, "unavailable");

  const list = (await j("/api/results")).body;
  assert.equal(list.find((x) => x.id === r.id).data, undefined, "list omits the data");
  assert.equal(list.find((x) => x.id === r.id).grounding, undefined, "list omits grounding");

  const bad = await post(`/api/results/${r.id}/reclassify?schema=nonexistent`);
  assert.equal(bad.status, 404);
  assert.equal((await post(`/api/results/${r.id}/reclassify?schema=auto`)).status, 400);

  const job = await post(`/api/results/${r.id}/reclassify?schema=receipt`);
  assert.equal(job.status, 202);
  const again = await finish(job.body);
  assert.equal(again.id, r.id, "same result id");
  assert.equal(again.created, r.created);
  assert.equal(again.schema_id, "receipt");
  assert.equal(again.classification.method, "manual");
  assert.equal(again.reclassified, true);
  assert.equal(again.reclassified_from, "invoice", "what it was before the change is kept");
  assert.equal(again.needs_review, false);
  assert.equal(again.core.vendor, "Blue Door Bistro");
});

test("reviewed / paid / tags: only booleans and tag lists, only known keys", async () => {
  const r = await upload("invoice2.pdf", sample("invoice.pdf"));
  assert.equal((await post(`/api/results/${r.id}`, { paid: "yes" }, "PATCH")).status, 400);
  assert.equal((await post(`/api/results/${r.id}`, { filename: "x" }, "PATCH")).status, 400);
  assert.equal((await post(`/api/results/${r.id}`, {}, "PATCH")).status, 400);
  assert.equal((await post(`/api/results/${r.id}`, { tags: "Work" }, "PATCH")).status, 400);
  assert.equal((await post(`/api/results/${r.id}`, { tags: ["x".repeat(41)] }, "PATCH")).status, 400);
  assert.equal((await post(`/api/results/${r.id}`, { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, "PATCH")).status, 400);
  const ok = await post(`/api/results/${r.id}`, { paid: true, reviewed: true }, "PATCH");
  assert.deepEqual(ok.body, { id: r.id, paid: true, reviewed: true, tags: [], no_ai: false });
  const tagged = await post(`/api/results/${r.id}`, { tags: ["  Work ", "work", "Taxes,  2026", ""] }, "PATCH");
  assert.deepEqual(tagged.body.tags, ["Work", "Taxes 2026"]); // trimmed, de-duplicated ignoring case, commas can't sneak in
  assert.deepEqual((await post(`/api/results/${r.id}`, { tags: [] }, "PATCH")).body.tags, []);
  assert.equal((await j("/api/results/" + r.id)).body.paid, true);
});

test("dashboard aggregates across document types; duplicates and paid invoices are handled", async () => {
  const rec = await upload("receipt.pdf", sample("receipt.pdf"));
  const stm = await upload("statement.pdf", sample("statement.pdf"));
  assert.equal(rec.schema_id, "receipt"); assert.equal(stm.schema_id, "statement");
  const letter = await upload("letter.pdf", sample("letter.pdf"));
  assert.equal(letter.schema_id, "generic"); assert.equal(letter.needs_review, false, "generic-by-choice is not a review item");

  const d = (await j("/api/dashboard?months=36")).body;
  // Two duplicates, each counted once: invoice.pdf / invoice2.pdf, and receipt.pdf / the earlier ambiguous.txt that the
  // mock re-extracted as the same Blue Door Bistro receipt.
  assert.equal(d.totals.duplicates_ignored, 2);
  assert.equal(d.currency, "USD");
  assert.deepEqual(d.vendors.map((v) => [v.vendor, v.total]).sort(), [["Acme Industrial Supply LLC", 1296], ["Blue Door Bistro", 37.12]]);
  assert.deepEqual(d.statements.map((x) => [x.institution, x.ending_balance]), [["First Meridian Bank", 3105.5]]);
  assert.ok(d.by_type.some((t) => t.name === "Statement" && t.count === 1));
  // invoice2 (a duplicate) was marked paid above, the original was not: the unpaid original still shows up
  const pay = d.payments;
  assert.equal(pay.overdue.length + pay.due_soon.length + pay.later, 1);
  const total = d.monthly.reduce((a, m) => a + m.total, 0) + d.totals.outside_window.total + d.totals.undated.total;
  assert.equal(Math.round(total * 100) / 100, 1296 + 37.12);
  assert.equal((await j("/api/dashboard?currency=EUR")).body.currency, "USD");
});

test("healthcare files still bypass the model and are not review items", async () => {
  const before = mock.calls.length;
  const r = await upload("adt.hl7", sample("adt-a01.hl7"));
  assert.equal(r.schema_id, "hl7v2");
  assert.equal(r.classification.method, "parser");
  assert.equal(r.needs_review, false);
  assert.equal(r.core ?? null, null);
  assert.equal(mock.calls.length, before, "no model call");
  const bad = await post(`/api/results/${r.id}/reclassify?schema=invoice`);
  assert.equal(bad.status, 400);
});

test("deleting a result removes its original and cached pages", async () => {
  const r = await upload("tmp.pdf", sample("receipt.pdf"));
  await j(`/api/results/${r.id}/pages/1`);
  const dir = join(dataDir, "files", r.id);
  assert.ok(existsSync(join(dir, "original")) && existsSync(join(dir, "p1.png")));
  assert.equal((await j("/api/results/" + r.id, { method: "DELETE" })).status, 200);
  assert.ok(!existsSync(dir));
  assert.equal((await j("/api/results/" + r.id)).status, 404);
  assert.equal((await j(`/api/results/${r.id}/source`)).status, 404);
});

test("ids are validated (no path traversal through the files endpoints)", async () => {
  for (const id of ["..", "../../etc", "not-a-uuid"]) {
    assert.ok([400, 404].includes((await j(`/api/results/${encodeURIComponent(id)}/source`)).status));
  }
  assert.equal((await j("/api/results/00000000-0000-0000-0000-000000000000/pages/1")).status, 404);
});

test("custom schemas: core map and keywords are validated and round-trip", async () => {
  const def = { id: "po", name: "Purchase order", description: "POs", keywords: ["purchase order"], core: { kind: "payable", vendor: "supplier", total: "total" },
    schema: { type: "object", properties: { supplier: { type: "string" }, total: { type: "number" } } } };
  const saved = await post("/api/schemas/po", def, "PUT");
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.core, def.core); assert.deepEqual(saved.body.keywords, def.keywords);
  assert.equal((await post("/api/schemas/po", { ...def, core: { kind: "bogus" } }, "PUT")).status, 400);
  assert.equal((await post("/api/schemas/po", { ...def, core: { vendor: "a b; drop" } }, "PUT")).status, 400);
  assert.equal((await post("/api/schemas/po", { ...def, keywords: "x" }, "PUT")).status, 400);
  // a type given as ["object","null"]-style arrays inside properties is accepted
  const nullable = { ...def, id: "po2", schema: { type: "object", properties: { a: { type: ["string", "null"] }, m: { type: "object", additionalProperties: { type: "string" } } } } };
  assert.equal((await post("/api/schemas/po2", nullable, "PUT")).status, 200);
});

// ---- new in this round: date repair, Office/Access files, OCR highlighting, trends
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

test("statement: the model's unpadded dates are repaired (no date warnings) and credit/debit category is kept", async () => {
  const r = await upload("statement-b.pdf", sample("statement.pdf"));
  assert.equal(r.schema_id, "statement");
  assert.deepEqual(r.data.line_items.map((x) => [x.date, x.category]), [["2026-10-03", "credit"], ["2026-10-09", "debit"], ["2026-10-15", "debit"]]); // the model said "2026-10-3"
  assert.deepEqual(r.validation.warnings.filter((w) => /date/.test(w.message)), []);
  assert.equal(r.needs_review, false);
});

test("Office and Access files are converted to text, then classified and extracted like any text; there is no page to highlight", async () => {
  const before = mock.calls.length;
  const x = await upload("october.xlsx", sample("statement.xlsx"));
  assert.equal(x.schema_id, "statement");
  assert.equal(x.source.mime, XLSX);
  assert.match(x.note, /spreadsheet read as text \(1 sheet, 6 rows; 1 hidden sheet skipped\)/);
  assert.equal(x.grounding.status, "unavailable");
  assert.match(x.grounding.reason, /read as text/);
  assert.equal(x.data.line_items[0].date, "2026-10-03");
  const sent = mock.calls.slice(before).map((c) => c.text).join("\n");
  assert.match(sent, /2026-10-03 \| Payroll deposit \| credit \| 1500 \| 3950/);
  assert.ok(!sent.includes("HIDDEN-LOOKUP-DATA"), "hidden sheets never reach the model");
  const src = await j(`/api/results/${x.id}/source`);
  assert.deepEqual(src.body, sample("statement.xlsx"));
  assert.equal(src.headers.get("content-type"), XLSX);
  assert.equal((await j(`/api/results/${x.id}/pages/1`)).status, 404);

  for (const [file, re] of [["letter.docx", /Word document read as text/], ["deck.pptx", /presentation read as text \(2 slides\)/], ["database.accdb", /Access database read as text/]]) {
    const r = await upload(file, sample(file));
    assert.equal(r.schema_id, "generic", file);
    assert.equal(r.needs_review, false, file);
    assert.match(r.note, re);
    assert.equal(r.classification.method, "auto", `${file} went to the model, not an EHR parser`);
  }
  assert.match(mock.calls.slice(before).map((c) => c.text).join("\n"), /Notice of rate change/);
});

test("web pages (.htm/.html) and XML are read as text: markup, scripts and hidden parts never reach the model", async () => {
  const before = mock.calls.length;
  const page = Buffer.from(`<html><head><title>Q3 Earnings Call</title><style>p{color:red}</style><script>var s="SCRIPT-TEXT";</script></head><body>
    <div style="display:none">HIDDEN-XBRL-HEADER</div>
    <h1>Acme Q3 Earnings Call</h1><p><b>Operator:</b> Good morning, and welcome.</p><p><b>CFO:</b> Revenue grew 12%.</p>
    <table><tr><td>Revenue</td><td>$</td><td>4,200</td></tr><tr><td>Net loss</td><td>$</td><td>(120</td><td>)</td></tr></table></body></html>`);
  const r = await upload("q3-call.htm", page);
  assert.equal(r.schema_id, "generic");
  assert.equal(r.classification.method, "auto", "read by the model");
  assert.equal(r.source.mime, "text/html");
  assert.equal(r.note, "web page read as text (“Q3 Earnings Call”)");
  assert.equal(r.grounding.status, "unavailable");
  assert.equal(r.grounding.reason, "Web pages and XML files are read as text, so there is no page to highlight");
  const sent = mock.calls.slice(before).map((c) => c.text).join("\n");
  assert.match(sent, /# Acme Q3 Earnings Call\n\nOperator: Good morning, and welcome\./);
  assert.match(sent, /Revenue \| \$4,200\nNet loss \| \$\(120\)/);
  for (const gone of ["SCRIPT-TEXT", "HIDDEN-XBRL-HEADER", "<p>", "color:red"]) assert.ok(!sent.includes(gone), gone);
  // the original comes back as it was, as a download that can't run anything
  const src = await j(`/api/results/${r.id}/source`);
  assert.deepEqual(src.body, page);
  assert.equal(src.headers.get("content-type"), "text/html");
  assert.match(src.headers.get("content-disposition"), /^attachment/);
  assert.equal(src.headers.get("content-security-policy"), "default-src 'none'");

  // .html in UTF-16 and in Windows-1252 (as Word saves it)
  const utf16 = await upload("notes.html", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>Meeting notes: café budget</p>", "utf16le")]));
  const cp1252 = await upload("memo.htm", Buffer.concat([Buffer.from('<meta charset="windows-1252"><p>Memo '), Buffer.from([0x96, 0x20, 0x93]), Buffer.from("draft"), Buffer.from([0x94]), Buffer.from("</p>")]));
  const sent2 = mock.calls.slice(before).map((c) => c.text).join("\n");
  assert.match(sent2, /Meeting notes: café budget/);
  assert.match(sent2, /Memo – “draft”/);

  // XML other than healthcare: an outline of its elements
  const xml = await upload("call.xml", Buffer.from('<?xml version="1.0"?><transcript call="Q3"><speaker name="Jane" role="CEO">Revenue grew <em>12%</em>.</speaker></transcript>'));
  assert.equal(xml.classification.method, "auto");
  assert.equal(xml.note, "XML read as an outline (root <transcript>, 3 elements)");
  assert.match(mock.calls.slice(before).map((c) => c.text).join("\n"), /transcript \(call=Q3\)\n  speaker \(name=Jane, role=CEO\): Revenue grew 12% \./);

  // a C-CDA .xml is still parsed directly, without the model
  const n = mock.calls.length;
  const cda = await upload("summary.xml", sample("ccd.xml"));
  assert.equal(cda.schema_id, "cda");
  assert.equal(cda.classification.method, "parser");
  assert.equal(mock.calls.length, n, "no model call for a C-CDA");

  // nothing readable: refused with a reason
  let empty = (await j("/api/jobs?schema=auto&filename=blank.htm", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from("<html><head><title></title><script>x()</script></head><body> </body></html>") })).body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(empty.status); i++) { await new Promise((res) => setTimeout(res, 100)); empty = (await j("/api/jobs/" + empty.id)).body; }
  assert.equal(empty.status, "error");
  assert.equal(empty.error, "No readable text was found in this file");
  for (const x of [r, utf16, cp1252, xml, cda]) await j(`/api/results/${x.id}`, { method: "DELETE" });
});

test("bad Office uploads: refused up front when the name or contents are wrong, a clean job error when the file is damaged", async () => {
  const post = (filename, body) => j("/api/jobs?" + new URLSearchParams({ schema: "auto", filename }), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
  const fake = await post("fake.xlsx", sample("invoice.pdf"));
  assert.equal(fake.status, 415); assert.match(fake.body.error, /do not match its \.xlsx extension/);
  const legacy = await post("old.xls", Buffer.from("x"));
  assert.equal(legacy.status, 415); assert.match(legacy.body.error, /save it as \.xlsx/);
  const damaged = await post("broken.docx", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("garbage")]));
  assert.equal(damaged.status, 202);
  let job = damaged.body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(job.status); i++) { await new Promise((r) => setTimeout(r, 100)); job = (await j("/api/jobs/" + job.id)).body; }
  assert.equal(job.status, "error"); assert.match(job.error, /not a valid Office file/);
  // a damaged PDF: a message saying what to do, not "Internal error"
  const pdf = await post("broken.pdf", Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 9 0 R >>\n%%EOF"));
  assert.equal(pdf.status, 202);
  job = pdf.body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(job.status); i++) { await new Promise((r) => setTimeout(r, 100)); job = (await j("/api/jobs/" + job.id)).body; }
  assert.equal(job.status, "error"); assert.match(job.error, /This PDF is damaged/);
});

const RECEIPT_LINES = ["Blue Door Bistro", "Date: October 28, 2026", "Burger   14.50", "Garden salad   11.00", "Iced tea   3.50", "Subtotal   29.00", "Tax   2.32", "Tip   5.80", "Total   $37.12"];
const PAGE = { width: 1224, height: 1584, size: 56, top: 150, step: 110 };
const OCR_FIELDS = ["merchant_name", "transaction_date", "totals.total_amount", "totals.subtotal", "totals.tax_amount", "line_items[0].amount"];

async function assertOcrHighlights(r, t) {
  if (/OCR engine could not start/.test(r.grounding.reason ?? "")) { t.skip("OCR engine unavailable (offline on first run?)"); return false; }
  assert.equal(r.grounding.status, "ok", r.grounding.reason);
  assert.equal(r.grounding.source, "ocr");
  assert.ok(r.grounding.ocr.words > 15 && r.grounding.ocr.confidence > 60, JSON.stringify(r.grounding.ocr));
  for (const p of OCR_FIELDS) assert.ok(r.grounding.fields[p], `${p} should be located (missing: ${r.grounding.missing})`);
  const f = r.grounding.fields;
  assert.ok(f.merchant_name.rect[1] < f["transaction_date"].rect[1] && f["transaction_date"].rect[1] < f["totals.total_amount"].rect[1], "top-to-bottom order is kept");
  return true;
}

test("OCR: a photographed receipt (PNG) gets highlights", async (t) => {
  const { png } = textImage(RECEIPT_LINES, PAGE);
  const r = await upload("receipt-photo.png", png, "receipt");
  if (!(await assertOcrHighlights(r, t))) return;
  assert.equal(r.page_count, 1);
  assert.equal(r.core.total, 37.12);
  assert.equal((await j(`/api/results/${r.id}/pages/1`)).headers.get("content-type"), "image/png");
});

test("OCR: a scanned PDF (image only, no text layer) gets highlights on its rendered page", async (t) => {
  const { canvas } = textImage(RECEIPT_LINES, PAGE);
  const pdf = makeImagePdf(canvas.toBuffer("image/jpeg", 95), PAGE.width, PAGE.height);
  const r = await upload("receipt-scan.pdf", pdf, "receipt");
  assert.match(r.note, /scanned PDF read via vision/);
  if (!(await assertOcrHighlights(r, t))) return;
  assert.equal(r.grounding.fields["totals.total_amount"].page, 1);
});

test("OCR: a phone photo stored sideways (EXIF rotation) highlights in the orientation the browser shows", async (t) => {
  const { canvas } = textImage(RECEIPT_LINES, PAGE);
  const r = await upload("receipt-phone.jpg", sidewaysJpegWithExif(canvas), "receipt");
  await assertOcrHighlights(r, t);
});

test("OCR failure never fails the document: values are still extracted, highlights are just unavailable", async () => {
  const { png } = textImage([], PAGE); // blank page: OCR finds nothing
  const r = await upload("blank.png", png, "receipt");
  assert.equal(r.schema_id, "receipt");
  assert.equal(r.core.total, 37.12, "extraction is unaffected");
  assert.equal(r.grounding.status, "unavailable");
  assert.match(r.grounding.reason, /OCR found no readable text|OCR engine could not start/);
});

test("dashboard trends: statements are de-duplicated across file types, receipts roll up, and facts stay out of the results list", async () => {
  const d = (await j("/api/dashboard?months=36")).body;
  const st = d.trends.statements;
  assert.equal(st.count, 1, "statement.pdf, statement-b.pdf and october.xlsx are the same statement");
  const oct = st.monthly.find((m) => m.month === "2026-10");
  assert.deepEqual([oct.inflow, oct.outflow, oct.net, oct.count], [1500, 844.5, 655.5, 3]);
  assert.deepEqual(st.payees.map((p) => [p.payee, p.total]), [["Pacific Power utility", 544.5], ["Grocery Mart", 300]]);
  assert.deepEqual(st.sources.map((p) => [p.payee, p.total]), [["Payroll deposit", 1500]]);
  assert.deepEqual(st.balances.series.map((s) => s.label), ["First Meridian Bank …7788"]);
  const rc = d.trends.receipts;
  assert.equal(rc.monthly.find((m) => m.month === "2026-10").total, 37.12);
  assert.deepEqual(rc.categories, []);
  const list = (await j("/api/results")).body;
  assert.ok(list.length > 5 && list.every((x) => !("facts" in x)), "facts are for the dashboard only");
});

test("a confidently-detected document can be changed after the fact too (no review flag needed), and the change sticks", async () => {
  const r = await upload("actually-a-letter.pdf", sample("invoice.pdf"));
  assert.equal(r.schema_id, "invoice"); assert.equal(r.needs_review, false); assert.equal(r.classification.confidence, 1);
  const again = await finish((await post(`/api/results/${r.id}/reclassify?schema=generic`)).body);
  assert.equal(again.schema_id, "generic");
  assert.equal(again.reclassified_from, "invoice");
  assert.equal((await j("/api/results/" + r.id)).body.schema_id, "generic", "stored, not just returned");
  assert.equal((await j("/api/results")).body.find((x) => x.id === r.id).schema_name, "Generic document");
});

test("detection: a clear winner with a stray low score keeps its type; nothing fitting is generic; a weak match is generic but flagged", async () => {
  const stmt = await upload("clear-statement.pdf", sample("statement.pdf"));
  assert.equal(stmt.schema_id, "statement", "statement 10 vs receipt 2 = 83%: this used to be thrown away as generic");
  assert.equal(stmt.classification.confidence, 0.83);
  assert.ok(!stmt.classification.uncertain); assert.equal(stmt.needs_review, false);

  const none = await upload("nothing.pdf", sample("letter.pdf"));
  assert.equal(none.schema_id, "generic"); assert.equal(none.classification.confidence, 1); assert.ok(!none.classification.uncertain); assert.equal(none.needs_review, false);

  const weak = await upload("weak.txt", Buffer.from("Possibly a bill for something"));
  assert.equal(weak.schema_id, "generic", "invoice scored only 4, below the bar");
  assert.equal(weak.classification.uncertain, true); assert.equal(weak.classification.suggested, "invoice");
  assert.equal(weak.classification.confidence, 0.6);
  assert.match(weak.review_reasons[0], /No specific type matched well \(it may be "invoice"\)/);
});


test("a long statement is read in page windows: header once, rows per window, nothing dropped, balances reconcile", async () => {
  const { makePdf } = await import("./helpers/pdf.js");
  const pad = " (card purchase at a merchant with a rather long printed description)";
  let bal = 5000, n = 0;
  const pages = Array.from({ length: 9 }, (_, p) => {
    const items = p === 0 ? [{ text: "Statement Period Oct 1 - Oct 31, 2026", x: 40, y: 750 }] : [];
    for (let i = 0; i < 10; i++) {
      n++; const amt = -(10 + (n % 7)); bal = Math.round((bal + amt) * 100) / 100;
      items.push({ text: `2026-10-${String(1 + (n % 28)).padStart(2, "0")} Txn ${String(n).padStart(3, "0")}${pad} ${amt.toFixed(2)} ${bal.toFixed(2)}`, x: 20, y: 700 - i * 18, size: 6 });
    }
    return items;
  });
  const before = mock.calls.length;
  const r = await upload("long-statement.pdf", makePdf(pages));
  const calls = mock.calls.slice(before).filter((c) => c.name !== "classification");
  assert.deepEqual(calls.map((c) => c.name), ["statement", "statement_rows", "statement_rows", "statement_rows"], "one header call, then one per window");
  assert.match(calls[1].text, /pages 1-\d of 9/); assert.match(calls[3].text, /of 9/);
  assert.equal(r.schema_id, "statement");
  assert.match(r.note, /long table read in 3 parts/);
  assert.equal(r.data.line_items.length, 90, "every row from every page");
  assert.deepEqual(r.data.line_items.map((x) => x.description.slice(0, 7)).filter((d, i) => d !== `Txn ${String(i + 1).padStart(3, "0")}`), [], "in order, none lost or duplicated");
  assert.equal(r.data.institution_name, "First Meridian Bank", "header fields come from the header call");
  // the mock's header balances (2,450.00 to 3,105.50) are not the ones these rows run between: said, but not a reason for review
  const checks = r.validation.warnings.filter((w) => w.check);
  assert.deepEqual(checks.map((w) => [w.soft, w.missing]), [[true, undefined]]);
  assert.match(checks[0].message, /rows run from a balance of 5000\.00 to .* more than one account/);
  assert.equal(r.needs_review, false);
});

test("a statement whose rows were dropped is flagged for review, with the spot named", async () => {
  const { makePdf } = await import("./helpers/pdf.js");
  // 9 pages (read in windows). After Txn 036 the printed balance falls by 25 more than the row says: what a skipped row looks like.
  const pad = " (card purchase at a merchant with a rather long printed description)";
  let bal = 5000, n = 0;
  const pages = Array.from({ length: 9 }, (_, p) => {
    const items = p === 0 ? [{ text: "Statement Period Oct 1 - Oct 31, 2026", x: 40, y: 750 }] : [];
    for (let i = 0; i < 10; i++) {
      n++; const amt = -12; bal = Math.round((bal + amt - (n === 37 ? 25 : 0)) * 100) / 100;
      items.push({ text: `2026-10-${String(1 + (n % 28)).padStart(2, "0")} Txn ${String(n).padStart(3, "0")}${pad} ${amt.toFixed(2)} ${bal.toFixed(2)}`, x: 20, y: 700 - i * 18, size: 6 });
    }
    return items;
  });
  const r = await upload("gap-statement.pdf", makePdf(pages));
  assert.equal(r.data.line_items.length, 90);
  assert.equal(r.needs_review, true);
  assert.match(r.review_reasons.join(" "), /Transactions may be missing/);
  const w = r.validation.warnings.find((x) => x.missing);
  assert.equal(w.path, "line_items[36]");
  assert.match(w.message, /"Txn 037/);
  assert.equal(r.validation.warnings.filter((x) => x.missing).length, 1, "one gap, reported once");
});

test("custom schemas can opt in to windowed reading; the setting is validated", async () => {
  const def = { id: "ledger", name: "Ledger", description: "x", chunk: { array: "entries", max_chars: 3000 },
    schema: { type: "object", properties: { owner: { type: "string" }, entries: { type: "array", items: { type: "object", properties: { amount: { type: "number" } } } } } } };
  const ok = await post("/api/schemas/ledger", def, "PUT");
  assert.equal(ok.status, 200); assert.deepEqual(ok.body.chunk, def.chunk);
  assert.equal((await j("/api/schemas/statement")).body.chunk.array, "line_items");
  for (const bad of [{ array: "owner", max_chars: 3000 }, { array: "nope", max_chars: 3000 }, { array: "entries", max_chars: 10 }, { array: "entries" }, "entries"]) {
    assert.equal((await post("/api/schemas/ledger", { ...def, chunk: bad }, "PUT")).status, 400, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ tags, search, trends by tag, AI schema suggestion
test("tags: set at upload, suggested from the document, bulk add/remove, and they scope the dashboard and trends", async () => {
  const stmt = await upload("checking.pdf", sample("statement.pdf"), "auto", "Checking, Joint");
  assert.deepEqual(stmt.tags, ["Checking", "Joint"]);
  assert.ok(stmt.suggested_tags.includes("First Meridian Bank …7788"), stmt.suggested_tags.join("|")); // the account, so two accounts can be told apart
  assert.ok(stmt.suggested_tags.includes("2026"));
  const inv = await upload("tagged-invoice.pdf", sample("invoice.pdf"));
  assert.deepEqual(inv.tags ?? [], []);

  // bulk: all-or-nothing on ids, then add + remove
  assert.equal((await post("/api/results/tags", { ids: [inv.id, "00000000-0000-0000-0000-000000000000"], add: ["Work"] })).status, 404);
  assert.deepEqual((await j(`/api/results/${inv.id}`)).body.tags ?? [], []);
  assert.equal((await post("/api/results/tags", { ids: [inv.id], add: [] })).status, 400);
  assert.equal((await post("/api/results/tags", { ids: [inv.id, stmt.id], add: ["Work"] })).body.updated, 2);
  assert.equal((await post("/api/results/tags", { ids: [stmt.id], remove: ["work", "JOINT"] })).body.updated, 1);
  assert.deepEqual((await j(`/api/results/${stmt.id}`)).body.tags, ["Checking"]);
  const tags = (await j("/api/tags")).body;
  assert.deepEqual(tags.find((t) => t.tag === "Work"), { tag: "Work", count: 1 });
  assert.deepEqual(tags.find((t) => t.tag === "Checking"), { tag: "Checking", count: 1 });

  // dashboard scoped by tag
  const months = 36;
  const all = (await j(`/api/dashboard?months=${months}`)).body;
  const checking = (await j(`/api/dashboard?months=${months}&tags=checking`)).body; // case-insensitive
  assert.equal(checking.totals.documents, 1);
  assert.deepEqual(checking.tag_filter, { tags: ["checking"], match: "any", documents: 1, of: all.totals.documents });
  assert.ok(checking.trends.statements, "statement trends for the tagged account");
  assert.equal(checking.trends.invoices, null, "the invoice isn't tagged Checking");
  assert.deepEqual(checking.tags, all.tags, "the tag list always shows every tag");
  const work = (await j(`/api/dashboard?months=${months}&tags=Work`)).body;
  assert.equal(work.totals.documents, 1);
  assert.equal(work.trends.statements, null);
  assert.ok(work.trends.invoices);
  assert.equal((await j(`/api/dashboard?months=${months}&tags=Work,Checking`)).body.totals.documents, 2);
  assert.equal((await j(`/api/dashboard?months=${months}&tags=Work,Checking&match=all`)).body.totals.documents, 0);
  assert.equal((await j(`/api/dashboard?months=${months}&tags=Nope`)).body.totals.documents, 0);
});

test("library search looks inside what was read, plus names and tags; type filter; heavy fields stay out of the list", async () => {
  const hits = (await j("/api/results?q=" + encodeURIComponent("hydraulic PUMP"))).body; // a line item on the invoice
  assert.ok(hits.length >= 1 && hits.every((r) => r.schema_id === "invoice" || r.filename === "actually-a-letter.pdf"), hits.map((r) => r.filename).join()); // the "letter" is the same invoice file read as another type: found by its text
  assert.ok(hits.every((r) => !("search" in r) && !("facts" in r) && !("data" in r)));
  assert.ok((await j("/api/results?q=checking")).body.some((r) => r.filename === "checking.pdf")); // by tag
  assert.deepEqual((await j("/api/results?q=zzz-no-such-thing")).body, []);
  assert.ok((await j("/api/results?type=statement")).body.every((r) => r.schema_id === "statement"));
  assert.deepEqual((await j("/api/results?tags=Work")).body.map((r) => r.filename), ["tagged-invoice.pdf"]);
});

test("trends: invoices (paid vs unpaid, vendors) and any type over time", async () => {
  const d = (await j("/api/dashboard?months=36")).body;
  const inv = d.trends.invoices;
  assert.ok(inv.count >= 1);
  assert.ok(inv.kpis.outstanding >= 1296);
  assert.equal(inv.vendors[0].vendor, "Acme Industrial Supply LLC");
  const jan = inv.monthly.find((r) => r.month === "2026-01");
  assert.equal(jan.paid + jan.unpaid, jan.total);
  // any type over time (the Trends builder): invoice totals per month
  const tr = (await post("/api/trends", { spec: { type: "invoice", trend: { bucket: "month", measures: [{ fn: "sum", path: "totals.total_amount" }, { fn: "count" }] } } })).body;
  assert.equal(tr.bucket, "month");
  const sum = tr.measures[0];
  assert.ok(sum.money && sum.summary.high.value >= 1296, JSON.stringify(sum.summary));
  assert.equal(tr.measures[1].all.reduce((a, b) => a + b, 0), tr.dated);
  assert.equal(tr.periods.length, sum.all.length);
});

test("home board: default layout, per-user saved layout (validated), and widget data for every type", async () => {
  const d0 = (await j("/api/home?months=36")).body;
  assert.equal(d0.customized, false);
  assert.deepEqual(d0.layout.map((w) => w.type), d0.default_layout.map((w) => w.type));
  assert.equal(d0.layout[0].type, "ideas", "the board starts with things to try, not counts");
  assert.ok(!d0.layout.some((w) => ["summary", "activity", "types", "senders"].includes(w.type)), "counting widgets are in the gallery, not the default");
  assert.ok(d0.data.ideas.items.length >= 1 && d0.data.ideas.items.length <= 6);
  // the counting widgets still work when added
  const counting = [{ id: "summary", type: "summary" }, { id: "types", type: "types" }, { id: "senders", type: "senders" }, { id: "activity", type: "activity" }, { id: "upcoming", type: "upcoming" }];
  assert.equal((await post("/api/prefs/home", counting, "PUT")).status, 200);
  const d = (await j("/api/home?months=36")).body;
  assert.equal(d.data.summary.documents, d.documents);
  assert.ok(d.data.types.items.some((t) => t.schema_id === "statement"));
  assert.ok(d.data.senders.items.some((s) => s.name === "Acme Industrial Supply LLC"));
  const act = d.data.activity;
  assert.equal(act.monthly.reduce((a, r) => a + r.total, 0) + act.outside, d.documents, "every document is counted once");
  assert.ok(act.series.length <= 4 && act.series.every((s) => s.slot === null || [0, 1, 2].includes(s.slot)));
  // the unpaid sample invoice has a due date: it is "coming up" (overdue) with a Mark-paid action
  const due = d.data.upcoming.items.find((x) => x.kind === "payment");
  assert.ok(due && due.total === 1296, JSON.stringify(d.data.upcoming));
  const stmtType = d.catalog.find((t) => t.schema_id === "statement");
  assert.ok(stmtType.fields.some((f) => f.path === "ending_balance" && f.money));

  assert.equal((await j("/api/prefs/home", { method: "DELETE" })).status, 200);

  // bad layouts are refused, nothing saved
  for (const bad of [{}, [{ id: "x", type: "nope" }], [{ id: "a", type: "types" }, { id: "a", type: "tags" }], [{ id: "m", type: "metric", options: { schema_id: "statement" } }],
    [{ id: "u", type: "upcoming", options: { days: 7 } }], Array.from({ length: 25 }, (_, i) => ({ id: `t${i}`, type: "tags" }))]) {
    assert.equal((await post("/api/prefs/home", bad, "PUT")).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal((await j("/api/home")).body.customized, false);

  // a saved layout: a balance for one tagged account, a count, and unknown keys dropped
  const layout = [
    { id: "bal", type: "metric", size: "full", title: "Checking balance", options: { schema_id: "statement", field: "ending_balance", agg: "latest", tags: ["Checking"], chart: "line" }, junk: 1 },
    { id: "n", type: "metric", options: { schema_id: "*", agg: "count", field: "ignored" } },
    { id: "s", type: "summary", size: "half" },
  ];
  const saved = await post("/api/prefs/home", layout, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.layout[0].junk, undefined);
  assert.equal(saved.body.layout[1].options.field, undefined, "a count needs no field");
  assert.equal(saved.body.layout[2].size, "full", "the summary is always full width");
  const h2 = (await j("/api/home?months=36")).body;
  assert.equal(h2.customized, true);
  assert.deepEqual(Object.keys(h2.data).sort(), ["bal", "n", "s"]);
  assert.equal(h2.data.bal.value, 3105.5);
  assert.equal(h2.data.bal.documents, 1, "only the statement tagged Checking");
  assert.equal(h2.data.bal.money, true);
  assert.equal(h2.data.n.value, h2.data.n.in_window);
  // the board's tag filter applies on top of the widget's own tags
  assert.equal((await j("/api/home?months=36&tags=Work")).body.data.bal.documents, 0);
  // reset
  assert.equal((await j("/api/prefs/home", { method: "DELETE" })).status, 200);
  assert.equal((await j("/api/home")).body.customized, false);
});

test("things to try: ideas made from the library run as they are, show a peek at their answer, and can be hidden", async () => {
  const d = (await j("/api/home?months=36")).body;
  const ideas = [...d.data.ideas.items, ...d.data.ideas.more];
  assert.ok(ideas.length >= 3, JSON.stringify(ideas.map((x) => x.title)));
  for (const x of ideas) {
    assert.match(x.id, /^[0-9a-f]{16}$/);
    assert.ok(x.title && x.why && x.view, JSON.stringify(x));
    assert.ok(!/^How many .* per (day|week|month)/.test(x.title), `no counting ideas: ${x.title}`);
    // what the page sends is accepted as it is (the strict check a user's own report gets)
    if (x.view === "explore") assert.equal((await post("/api/explore", { spec: x.spec })).status, 200, x.title);
    if (x.view === "trends") assert.equal((await post("/api/trends", { spec: x.spec })).status, 200, x.title);
    if (x.view === "ask") assert.ok(x.question.endsWith("?"));
    if (x.peek?.items) {
      assert.ok(x.peek.items.every((it) => it.name && Number.isFinite(it.value)), `a peek has no empty values: ${x.title}`);
      if (!x.peek.low_last) assert.ok(x.peek.items.every((it, i) => i === 0 || it.value <= x.peek.items[i - 1].value), `highest first: ${x.title}`);
    }
  }
  assert.ok(ideas.some((x) => ["rank", "compare", "trend"].includes(x.kind)), ideas.map((x) => x.kind).join());
  assert.equal(new Set(ideas.map((x) => x.id)).size, ideas.length, "ids are unique");
  // hidden ideas stay hidden, and can come back
  const first = d.data.ideas.items[0];
  assert.equal((await post("/api/insights/dismiss", { id: first.id })).status, 200);
  const after = (await j("/api/home?months=36")).body.data.ideas;
  assert.ok(!after.items.some((x) => x.id === first.id));
  assert.equal(after.dismissed, 1);
  await post("/api/insights/dismiss", { restore: true });
  assert.ok((await j("/api/home?months=36")).body.data.ideas.items.some((x) => x.id === first.id));
});

test("explore: catalogue, reports over documents and over table rows, grouping, validation, saved reports on the board", async () => {
  const cat = (await j("/api/explore/catalog")).body;
  const st = cat.types.find((t) => t.id === "statement");
  assert.ok(st.columns.some((c) => c.path === "ending_balance" && c.type === "number" && c.money));
  const rows = st.tables.find((t) => t.path === "line_items");
  assert.deepEqual(rows.columns.filter((c) => c.scope === "row").map((c) => c.path), ["date", "description", "category", "amount", "balance", "@payee"]);
  assert.ok(rows.columns.some((c) => c.path === "doc:ending_balance" && c.scope === "document"), "a row can show its document's fields");
  assert.ok(cat.specials.some((c) => c.path === "@sender"));

  // documents, default columns, sorted by date (newest first)
  const docs = (await post("/api/explore", { spec: { type: "statement" } })).body;
  assert.equal(docs.grouped, false);
  assert.equal(docs.spec.columns[0], "@date");
  assert.equal(docs.total_rows, st.count);
  // table rows with a condition, ungrouped vs grouped: the same money either way
  const out = { type: "statement", source: "line_items", columns: ["date", "description", "amount"], filters: { where: [{ path: "amount", op: "lt", value: "0" }] } };
  const flat = (await post("/api/explore", { spec: out })).body;
  assert.ok(flat.rows.length >= 2 && flat.rows.every((r) => r.values[2] < 0));
  const flatSum = flat.rows.reduce((a, r) => a + r.values[2], 0);
  assert.equal(flat.totals[2], Math.round(flatSum * 100) / 100);
  const grouped = (await post("/api/explore", { spec: { ...out, group: { by: "@payee", aggs: [{ path: "amount", fn: "sum" }] }, sort: { by: "sum:amount", dir: "asc" } } })).body;
  assert.equal(grouped.columns.map((c) => c.key).join(), "@payee,count,sum:amount");
  assert.equal(grouped.totals[2], flat.totals[2]);
  const grocery = grouped.rows.find((r) => r.values[0] === "Grocery Mart");
  assert.ok(grocery, grouped.rows.map((r) => r.values[0]).join("|"));
  assert.equal(grocery.values[2], -300 * grocery.values[1]);
  assert.ok(grouped.rows[0].values[2] <= grouped.rows[grouped.rows.length - 1].values[2], "sorted by total, ascending");
  // by month, with the date bucket; text + tag filters
  const byMonth = (await post("/api/explore", { spec: { type: "statement", columns: ["@date", "ending_balance"], group: { by: "@date", bucket: "month", aggs: [{ path: "ending_balance", fn: "max" }] } } })).body;
  assert.ok(byMonth.rows.every((r) => /^\d{4}-\d{2}$/.test(r.values[0])));
  assert.equal((await post("/api/explore", { spec: { type: "*", filters: { tags: ["Work"] } } })).body.total_rows, 1);
  assert.ok((await post("/api/explore", { spec: { type: "invoice", filters: { text: "hydraulic" } } })).body.total_rows >= 1);
  assert.equal((await post("/api/explore", { spec: { type: "invoice", filters: { from: "2030-01-01" } } })).body.total_rows, 0);

  // the overview of the same rows
  const prof = (await post("/api/explore/profile", { spec: { type: "statement", source: "line_items", filters: { where: [{ path: "amount", op: "lt", value: "0" }] } } })).body;
  assert.equal(prof.rows, flat.total_rows);
  const amt = prof.fields.find((f) => f.path === "amount");
  assert.ok(amt.number.max < 0 && amt.money, JSON.stringify(amt));
  assert.ok(prof.fields.some((f) => f.path === "@payee" && f.text.top.some((x) => x.value === "Grocery Mart")));
  assert.ok(prof.fields.some((f) => f.scope === "document"), "the statement's own fields, once per statement");
  assert.equal((await post("/api/explore/profile", { spec: { type: "nope" } })).status, 400);

  // a user's own report must be exact: unknown things are errors
  for (const bad of [{ type: "nope" }, { type: "statement", columns: ["nope"] }, { type: "statement", group: { by: "@sender", aggs: [{ path: "@sender", fn: "sum" }] } },
    { type: "statement", filters: { where: [{ path: "amount", op: "lt", value: "0" }] } }, { type: "statement", filters: { from: "yesterday" } }]) {
    assert.equal((await post("/api/explore", { spec: bad })).status, 400, JSON.stringify(bad));
  }

  // saved reports, pinned to the board
  assert.equal((await post("/api/reports", [{ id: "x", name: "", spec: out }], "PUT")).status, 400);
  const saved = await post("/api/reports", [{ id: "spend", name: "Money out by payee", spec: grouped.spec }], "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await j("/api/reports")).body[0].name, "Money out by payee");
  assert.equal((await post("/api/prefs/home", [{ id: "rep", type: "report", options: { report_id: "spend", view: "chart" } }, { id: "gone", type: "report", options: { report_id: "deleted" } }, { id: "ins", type: "insights" }], "PUT")).status, 200);
  const board = (await j("/api/home")).body;
  assert.equal(board.data.rep.name, "Money out by payee");
  assert.equal(board.data.rep.totals[2], grouped.totals[2]);
  assert.equal(board.data.gone.missing, true);
  assert.ok(Array.isArray(board.data.ins.items));
  assert.deepEqual(board.reports, [{ id: "spend", name: "Money out by payee" }]);
  await j("/api/prefs/home", { method: "DELETE" });
});

test("ask: the model only writes the report; the server checks it, fixes what it can, and computes the numbers", async () => {
  const job = await post("/api/explore/ask", { question: "Where did my money go?" });
  assert.equal(job.status, 202);
  let jb = job.body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(jb.status); i++) { await new Promise((r) => setTimeout(r, 100)); jb = (await j("/api/jobs/" + jb.id)).body; }
  assert.equal(jb.status, "done", jb.error);
  const out = jb.result;
  assert.equal(out.spec.type, "statement", "display name mapped to the type id");
  assert.deepEqual(out.spec.columns, ["date", "description", "amount"]);
  assert.ok(out.warnings.some((w) => w.includes("merchant_category")), out.warnings.join());
  const direct = (await post("/api/explore", { spec: out.spec })).body;
  assert.deepEqual(out.result.rows, direct.rows, "the same numbers as running the report directly");
  const asked = mock.calls.filter((c) => c.name === "explore_query").pop();
  assert.ok(asked.text.includes('table "line_items"') && asked.text.includes("Where did my money go?"));
  assert.ok(!asked.text.includes("Grocery Mart"), "the model is not shown document contents");
  assert.equal((await post("/api/explore/ask", { question: "" })).status, 400);
});

test("ask about a trend: the model writes the trend, the server checks and computes it; saved trends pin to the board", async () => {
  const job = await post("/api/trends/ask", { question: "How has my spending at each payee changed by month?" });
  assert.equal(job.status, 202);
  let jb = job.body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(jb.status); i++) { await new Promise((r) => setTimeout(r, 100)); jb = (await j("/api/jobs/" + jb.id)).body; }
  assert.equal(jb.status, "done", jb.error);
  const out = jb.result;
  assert.equal(out.spec.type, "statement");
  assert.equal(out.spec.trend.split, "@payee");
  assert.deepEqual(out.spec.trend.measures, [{ fn: "sum", path: "amount" }, { fn: "count" }]);
  assert.ok(out.warnings.some((w) => w.includes("tip_amount")), out.warnings.join());
  assert.equal(out.result.bucket, "month");
  assert.ok(out.result.split.series.some((x) => x.name === "Grocery Mart"));
  const direct = (await post("/api/trends", { spec: out.spec })).body;
  assert.deepEqual(direct.measures, out.result.measures, "the same numbers as running the trend directly");
  const asked = mock.calls.filter((c) => c.name === "trend_query").pop();
  assert.ok(asked.text.includes("How has my spending") && !asked.text.includes("Grocery Mart"), "the model sees the catalogue, not the documents");
  // a user's own trend is exact
  assert.equal((await post("/api/trends", { spec: { type: "statement", trend: { bucket: "fortnight" } } })).status, 400);
  // saved trends, and one on the board
  assert.equal((await post("/api/trends/saved", [{ id: "t1", name: "Spending", spec: { type: "statement" } }], "PUT")).status, 400, "a saved trend needs a trend");
  assert.equal((await post("/api/trends/saved", [{ id: "t1", name: "Spending by payee", spec: out.spec }], "PUT")).status, 200);
  assert.equal((await j("/api/explore/catalog")).body.trends[0].name, "Spending by payee");
  assert.equal((await post("/api/prefs/home", [{ id: "tw", type: "trend", options: { trend_id: "t1" } }, { id: "gone", type: "trend", options: { trend_id: "nope" } }], "PUT")).status, 200);
  const board = (await j("/api/home")).body;
  assert.equal(board.data.tw.name, "Spending by payee");
  assert.deepEqual(board.data.tw.measures[0].all, direct.measures[0].all);
  assert.equal(board.data.gone.missing, true);
  assert.deepEqual(board.trends, [{ id: "t1", name: "Spending by payee" }]);
  await j("/api/prefs/home", { method: "DELETE" });
});

test("insights: rules over the library, dismiss and restore; related documents for one result", async () => {
  const ins = (await j("/api/insights")).body;
  assert.ok(ins.items.some((x) => x.kind === "overdue" && x.level === "critical"), ins.items.map((x) => x.kind).join());
  assert.ok(ins.items.some((x) => x.kind === "duplicate"));
  const first = ins.items[0];
  assert.equal((await post("/api/insights/dismiss", { id: first.id })).status, 200);
  const after = (await j("/api/insights")).body;
  assert.ok(!after.items.some((x) => x.id === first.id));
  assert.equal(after.dismissed, 1);
  assert.equal((await post("/api/insights/dismiss", { id: "../etc" })).status, 400);
  await post("/api/insights/dismiss", { restore: true });
  assert.ok((await j("/api/insights")).body.items.some((x) => x.id === first.id));

  const list = (await j("/api/results?type=invoice")).body;
  const rel = (await j(`/api/results/${list[0].id}/related`)).body;
  assert.ok(rel.series && rel.series.count >= 2, JSON.stringify(rel).slice(0, 300));
  assert.ok(rel.previous || rel.next);
  assert.equal((await j("/api/results/00000000-0000-0000-0000-000000000000/related")).status, 404);
});

test("Suggest with AI: from a description or a sample, cleaned into a valid type that saves and then reads documents", async () => {
  const bad = await post("/api/schemas/suggest", { description: "  " });
  assert.equal(bad.status, 400);
  const job = await post("/api/schemas/suggest", { description: "my electric bill" });
  assert.equal(job.status, 202);
  let jb = job.body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(jb.status); i++) { await new Promise((r) => setTimeout(r, 50)); jb = (await j("/api/jobs/" + jb.id)).body; }
  assert.equal(jb.status, "done", jb.error);
  const def = jb.result.definition;
  assert.equal(def.id, "electric-bill");
  assert.deepEqual(Object.keys(def.schema.properties), ["utility_name", "account_last_four", "billing_period_end", "kwh_used", "amount_due", "amount_due_2", "due_date", "meter_readings", "notes", "currency", "extensions"]);
  assert.deepEqual(def.schema.required, ["utility_name", "billing_period_end", "amount_due"]);
  assert.equal(def.schema.properties.billing_period_end.format, "date");
  assert.deepEqual(Object.keys(def.schema.properties.meter_readings.items.properties), ["date", "reading"]);
  assert.equal(def.schema.properties.notes.type, "array");
  assert.equal(def.schema.properties.notes.items.type, "string");
  // only mappings to existing fields of a sensible type survive (due_date is text here; invoice_no doesn't exist)
  // ...and a bill gets a currency field when the model gave it none
  assert.deepEqual(def.core, { kind: "payable", vendor: "utility_name", date: "billing_period_end", total: "amount_due", currency: "currency" });
  assert.ok(jb.result.notes.some((n) => /Added what a bill needs.*currency/.test(n)), jb.result.notes.join(" | "));
  assert.equal(jb.result.quality, "ok");
  assert.deepEqual(def.keywords, ["kwh", "meter number", "amount due"]);

  const saved = await post(`/api/schemas/${def.id}`, def, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // a second suggestion doesn't reuse the id now that it is taken
  let jb2 = (await post("/api/schemas/suggest", { description: "another" })).body;
  for (let i = 0; i < 100 && ["queued", "running"].includes(jb2.status); i++) { await new Promise((r) => setTimeout(r, 50)); jb2 = (await j("/api/jobs/" + jb2.id)).body; }
  assert.equal(jb2.result.definition.id, "electric-bill-2");

  // from a sample file (raw body), with a description alongside
  const q = new URLSearchParams({ filename: "bill.txt", description: "electric" });
  const fromFile = await j("/api/schemas/suggest?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "ACME POWER  Meter number 55  kWh 412  Amount due $61.20" });
  assert.equal(fromFile.status, 202);
  assert.equal((await j("/api/schemas/suggest?filename=x.exe", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "MZ" })).status, 415);
  await post(`/api/schemas/${def.id}`, null, "DELETE");
});

test("Suggest with AI, box ticked: saves the type and reads the sample with it, without ever copying or overwriting a document", async () => {
  const wait = async (jb) => {
    for (let i = 0; i < 200 && ["queued", "running"].includes(jb.status); i++) { await new Promise((r) => setTimeout(r, 50)); jb = (await j("/api/jobs/" + jb.id)).body; }
    assert.equal(jb.status, "done", jb.error);
    return jb;
  };
  const suggest = async (filename, body, extra = {}) => {
    const q = new URLSearchParams({ filename, add_to_library: "1", ...extra });
    const res = await j("/api/schemas/suggest?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    return (await wait(res.body)).result;
  };
  const ids = [];
  const bill = "ACME POWER  Meter number 77  kWh 412  Amount due $61.20  auto-add test";
  const first = await suggest("october.txt", bill, { tags: "Power" });
  ids.push(first.added.schema_id);
  assert.equal((await j(`/api/schemas/${first.added.schema_id}`)).status, 200, "the type is saved");
  assert.equal(first.added.schema_name, "Electric Bill");
  const read = await wait(first.added.upload);
  const doc = (await j("/api/results/" + read.result_id)).body;
  assert.equal(doc.schema_id, first.added.schema_id);
  assert.equal(doc.auto_detected, false, "read with the new type, not detected");
  assert.equal(doc.data.kwh_used, 412);
  assert.deepEqual(doc.tags, ["Power"]);
  assert.equal(doc.filename, "october.txt");

  // the same bytes under another name: the one document moves to the newer type, no second copy
  const before = (await j("/api/results")).body.length;
  const again = await suggest("renamed.txt", bill);
  ids.push(again.added.schema_id);
  assert.notEqual(again.added.schema_id, first.added.schema_id);
  assert.equal(again.added.existing_id, doc.id);
  await wait(again.added.upload);
  assert.equal((await j("/api/results")).body.length, before, "not added twice");
  const moved = (await j("/api/results/" + doc.id)).body;
  assert.equal(moved.schema_id, again.added.schema_id);
  assert.equal(moved.filename, "october.txt");

  // once corrected by hand it is left alone; the type is still saved
  const edited = structuredClone(moved.data); edited.kwh_used = 500;
  assert.equal((await post(`/api/results/${doc.id}/data`, { data: edited }, "PUT")).status, 200);
  const third = await suggest("renamed.txt", bill);
  ids.push(third.added.schema_id);
  assert.equal(third.added.left_alone, "corrected");
  assert.equal(third.added.upload, undefined);
  assert.equal((await j(`/api/schemas/${third.added.schema_id}`)).status, 200);
  const kept = (await j("/api/results/" + doc.id)).body;
  assert.equal(kept.data.kwh_used, 500);
  assert.equal(kept.schema_id, again.added.schema_id);

  // without the option nothing is saved, and a description has no document to add
  const taken = (await j("/api/schemas")).body.length;
  const plain = await j("/api/schemas/suggest?filename=x.txt", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bill });
  assert.equal((await wait(plain.body)).result.added, undefined);
  assert.equal((await wait((await post("/api/schemas/suggest?add_to_library=1", { description: "my bill" })).body)).result.added, undefined);
  assert.equal((await j("/api/schemas")).body.length, taken);

  await j(`/api/results/${doc.id}`, { method: "DELETE" });
  for (const id of ids) await j(`/api/schemas/${id}`, { method: "DELETE" });
});

// ------------------------------------------------------------------ summaries, Excel, compare, digest & alerts
const pollJob = async (jb) => {
  for (let i = 0; i < 200 && ["queued", "running"].includes(jb.status); i++) { await new Promise((r) => setTimeout(r, 100)); jb = (await j("/api/jobs/" + jb.id)).body; }
  assert.equal(jb.status, "done", jb.error);
  return jb;
};
const inDays = (n) => { const d = new Date(Date.now() + n * 86400000); return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`; }; // unpadded, as a model writes it

test("AI summaries: one document, several as one job, automatically after upload; tidy, searchable, and dates feed Coming up", async () => {
  CANNED.document_summary.action_items[0].due_date = inDays(10);
  const stmt = (await j("/api/results?type=statement")).body[0];
  const job = await post(`/api/results/${stmt.id}/summary`);
  assert.equal(job.status, 202);
  await pollJob(job.body);
  const r = (await j(`/api/results/${stmt.id}`)).body;
  assert.equal(r.summary.headline, "Acme Industrial Supply invoice INV-1042 for $1,296");
  assert.deepEqual(r.summary.key_points, ["Total $1,296.00", "Net 30 payment terms"], "empty points dropped");
  assert.match(r.summary.action_items[0].due_date, /^\d{4}-\d{2}-\d{2}$/, "an unpadded date is repaired");
  assert.equal(r.summary.action_items[1].due_date, null, "not a date: dropped");
  assert.ok(r.summary.created && r.summary.model);
  const asked = mock.calls.filter((c) => c.name === "document_summary").pop();
  assert.match(asked.text, /Already read off it and checked against the page: from: First Meridian Bank/);
  // kept to 300 tokens: the model is told the budget, its output has a ceiling, and the result is measured
  assert.match(asked.body.messages[0].content, /must stay under 135 words \(300 tokens\)/);
  assert.equal(asked.body.max_tokens, 4000);
  assert.ok(mock.calls.filter((c) => c.name !== "document_summary").every((c) => c.body.max_tokens === undefined), "reading a document has no such ceiling");
  assert.ok(r.summary.tokens > 0 && r.summary.tokens <= 300 && r.summary.trimmed === undefined, JSON.stringify(r.summary.tokens));
  // searchable by what the summary says, listed with it, in Explore, and its dated action shows under Coming up
  assert.ok((await j("/api/results?q=" + encodeURIComponent("delivery address"))).body.some((x) => x.id === stmt.id));
  assert.equal((await j("/api/results?type=statement")).body.find((x) => x.id === stmt.id).summary.headline, r.summary.headline);
  const ex = (await post("/api/explore", { spec: { type: "statement", columns: ["@file", "@summary"] } })).body;
  assert.ok(ex.rows.some((row) => row.values[1] === r.summary.headline));
  const up = (await j("/api/home")).body.data.upcoming;
  assert.ok(up.items.some((x) => x.kind === "task" && x.id === stmt.id && x.label === "Pay invoice INV-1042" && x.days === 10), JSON.stringify(up.items));

  // several at once: one job, with progress, all-or-nothing on ids
  const invs = (await j("/api/results?type=invoice")).body.slice(0, 2).map((x) => x.id);
  assert.equal((await post("/api/results/summaries", { ids: [] })).status, 400);
  assert.equal((await post("/api/results/summaries", { ids: [invs[0], "00000000-0000-0000-0000-000000000000"] })).status, 404);
  const many = await pollJob((await post("/api/results/summaries", { ids: invs })).body);
  assert.deepEqual(many.result, { done: invs.length, failed: [] });
  assert.deepEqual(many.progress, { done: invs.length, total: invs.length });

  // switched on: a new upload is summarized right after it is read
  assert.equal((await post("/api/settings", { auto_summarize: true }, "PUT")).body.auto_summarize, true);
  const rec = await upload("auto-summary.pdf", sample("receipt.pdf"));
  let summarized = null;
  for (let i = 0; i < 100 && !summarized; i++) { await new Promise((res) => setTimeout(res, 100)); summarized = (await j(`/api/results/${rec.id}`)).body.summary; }
  assert.ok(summarized, "summarized after upload");
  assert.equal((await post("/api/settings", { auto_summarize: false }, "PUT")).body.auto_summarize, false);

  // per document type: an explicit choice wins over the general switch (which covers types added later)
  assert.equal((await post("/api/settings", { auto_summarize_types: { receipt: "yes" } }, "PUT")).status, 400);
  assert.equal((await post("/api/settings", { auto_summarize: true, auto_summarize_types: { "Bad Id": true } }, "PUT")).status, 400);
  assert.equal((await j("/api/settings")).body.auto_summarize, false, "a refused save writes nothing");
  const typed = (await post("/api/settings", { auto_summarize: false, auto_summarize_types: { receipt: true, invoice: false } }, "PUT")).body;
  assert.deepEqual(typed.auto_summarize_types, { receipt: true, invoice: false });
  const byId = Object.fromEntries(typed.summary_types.map((t) => [t.id, t.auto]));
  assert.equal(byId.receipt, true); assert.equal(byId.invoice, false); assert.equal(byId.statement, false, "no choice: follows the general switch");
  const rec2 = await upload("auto-summary-typed.pdf", sample("receipt.pdf"));
  let typedSummary = null;
  for (let i = 0; i < 100 && !typedSummary; i++) { await new Promise((res) => setTimeout(res, 100)); typedSummary = (await j(`/api/results/${rec2.id}`)).body.summary; }
  assert.ok(typedSummary, "a receipt is summarized because receipts are switched on, though the general switch is off");
  // one type at a time (the Document types tab): merges, and null goes back to following the general switch
  assert.deepEqual((await post("/api/settings", { auto_summarize_type: { id: "statement", auto: true } }, "PUT")).body.auto_summarize_types, { receipt: true, invoice: false, statement: true });
  assert.deepEqual((await post("/api/settings", { auto_summarize_type: { id: "invoice", auto: null } }, "PUT")).body.auto_summarize_types, { receipt: true, statement: true });
  assert.equal((await post("/api/settings", { auto_summarize_type: { id: "receipt", auto: "on" } }, "PUT")).status, 400);
  assert.equal((await post("/api/settings", { auto_summarize_type: { id: "../x", auto: true } }, "PUT")).status, 400);
  assert.deepEqual((await post("/api/settings", { auto_summarize_types: null }, "PUT")).body.auto_summarize_types, {});
  // and removed again
  assert.equal((await j(`/api/results/${rec.id}/summary`, { method: "DELETE" })).status, 200);
  assert.equal((await j(`/api/results/${rec.id}`)).body.summary, undefined);
});

test("an automatic summary still being written is reported with the document, so the page can wait for it", async () => {
  await post("/api/settings", { auto_summarize_types: { receipt: true } }, "PUT");
  mock.delay("document_summary", 1500);
  try {
    const rec = await upload("summary-on-its-way.pdf", sample("receipt.pdf"));
    // the upload is "done" only once its summary is queued, so the first look at the document already knows about it
    const first = (await j(`/api/results/${rec.id}`)).body;
    assert.equal(first.summary, undefined);
    assert.ok(first.summary_job && ["queued", "running"].includes(first.summary_job.status), JSON.stringify(first.summary_job));
    const again = await post(`/api/results/${rec.id}/summary`);
    assert.equal(again.status, 202);
    assert.equal(again.body.id, first.summary_job.id, "asking again while it is on its way follows the same job");
    let done = first.summary_job;
    for (let i = 0; i < 100 && done.status !== "done"; i++) { await new Promise((res) => setTimeout(res, 100)); done = (await j(`/api/jobs/${done.id}`)).body; }
    assert.equal(done.status, "done");
    const after = (await j(`/api/results/${rec.id}`)).body;
    assert.ok(after.summary?.headline, "summary stored");
    assert.equal(after.summary_job, null, "nothing on its way any more");
    await j(`/api/results/${rec.id}`, { method: "DELETE" });
  } finally {
    mock.delay("document_summary", 0);
    await post("/api/settings", { auto_summarize_types: null }, "PUT");
  }
});

test("a file over the upload limit gets a clear 413 (not a dropped connection), and the page knows the limit", async () => {
  const me = (await j("/api/me")).body;
  assert.equal(me.max_upload_bytes, 50 * 1024 * 1024);
  const big = Buffer.alloc(me.max_upload_bytes + 5 * 1024 * 1024, 0x61); // 55 MB of text
  for (const path of ["/api/jobs?schema=auto&filename=big.txt", "/api/schemas/suggest?filename=big.txt"]) {
    const res = await j(path, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: big });
    assert.equal(res.status, 413, path);
    assert.equal(res.body.error, "That file is 55 MB; the largest file accepted is 50 MB");
  }
});

test("text limit: each account chooses how much of a document is sent to the model, or no limit", async () => {
  const tl = (await j("/api/settings")).body.text_limit;
  assert.deepEqual(tl, { chars: 300000, custom: false, default: 300000, min: 1000, max: 100000000 });
  for (const bad of [999, 1.5, "5000", -1, 100000001, true]) assert.equal((await post("/api/settings", { max_text_chars: bad }, "PUT")).status, 400, `refused: ${bad}`);
  assert.equal((await post("/api/settings", { auto_summarize: true, max_text_chars: 5 }, "PUT")).status, 400);
  assert.equal((await j("/api/settings")).body.auto_summarize, false, "a refused save writes nothing");

  const long = Buffer.from(`Receipt from ACME. Total 10.00\n${"A line of filler text on the receipt.\n".repeat(200)}END-OF-DOCUMENT`); // ~7,400 characters
  const sentFor = async (name) => {
    const before = mock.calls.length;
    const rec = await upload(name, long, "receipt");
    const sent = mock.calls.slice(before).find((c) => c.name === "receipt").text;
    const note = (rec.validation?.warnings ?? []).find((w) => /^Only the first/.test(w.message))?.message ?? null;
    await j(`/api/results/${rec.id}`, { method: "DELETE" });
    return { sent, note };
  };
  assert.equal((await post("/api/settings", { max_text_chars: 2000 }, "PUT")).body.text_limit.chars, 2000);
  const cutOff = await sentFor("limit-2000.txt");
  assert.ok(!cutOff.sent.includes("END-OF-DOCUMENT") && cutOff.sent.length < 2200, "cut at the account's limit");
  assert.equal(cutOff.note, "Only the first 2,000 characters of this document were sent to the model");

  const off = (await post("/api/settings", { max_text_chars: 0 }, "PUT")).body.text_limit;
  assert.deepEqual([off.chars, off.custom], [null, true], "no limit");
  const whole = await sentFor("no-limit.txt");
  assert.ok(whole.sent.includes("END-OF-DOCUMENT"), "sent whole");
  assert.equal(whole.note, null, "no note when nothing was cut");

  const back = (await post("/api/settings", { max_text_chars: null }, "PUT")).body.text_limit;
  assert.deepEqual([back.chars, back.custom], [300000, false], "null goes back to the default");
});

test("Excel export: the library (filtered or selected) as a workbook: overview, one sheet per type, one per table", async () => {
  const { openZip } = await import("../lib/office/zip.js");
  const { xlsxToText } = await import("../lib/office/xlsx.js");
  const read = (buf) => xlsxToText(openZip(buf)).text;
  const res = await j("/api/export.xlsx");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers.get("content-disposition"), /attachment; filename="dogear-\d{4}-\d{2}-\d{2}\.xlsx"/);
  const text = read(res.body);
  for (const sheet of ["Documents", "Statement", "Statement - Line items", "Invoice", "Invoice - Line items", "Receipt"]) assert.ok(text.includes(`## Sheet: ${sheet}\n`), `${sheet} in\n${text.slice(0, 400)}`);
  assert.match(text, /Payroll deposit \| credit \| 1500 \| {2}\| Payroll/, "a transaction row, with its cleaned-up payee");
  assert.match(text, /invoice\.pdf \| Invoice \| 2026-01-05 \| Acme Industrial Supply LLC \| 1296/, "dates stay dates, totals stay numbers");
  const only = read((await j("/api/export.xlsx?type=invoice")).body);
  assert.ok(!only.includes("## Sheet: Statement"));
  const one = (await j("/api/results?type=receipt")).body[0];
  const picked = read((await j(`/api/export.xlsx?ids=${one.id}`)).body);
  const overview = picked.split("## Sheet: ")[1].trim().split("\n");
  assert.equal(overview.length, 3, "header + the one document"); // "Documents", header row, one row
});

test("compare: tags side by side in one currency and window, plus any number; validation", async () => {
  const c = (await j("/api/compare?months=36&sides=Checking,Work&type=statement&field=ending_balance&agg=latest")).body;
  assert.equal(c.sides.length, 2);
  assert.equal(c.currency, "USD");
  const [checking, work] = c.sides;
  assert.equal(checking.label, "Checking");
  assert.equal(checking.statements.money_in, 1500);
  assert.equal(checking.statements.money_out, 844.5);
  assert.equal(checking.balance.latest.value, 3105.5);
  assert.equal(checking.metric.value, 3105.5);
  assert.equal(work.statements, null, "no statements tagged Work");
  assert.equal(work.metric.value, null);
  assert.ok(work.bills.overdue >= 1, "the unpaid invoice is tagged Work");
  assert.equal(checking.monthly_documents.length, 36);
  assert.ok(c.catalog.some((t) => t.schema_id === "statement"));
  const untagged = (await j("/api/compare?sides=@untagged,Checking")).body.sides[0];
  assert.equal(untagged.label, "Untagged");
  assert.equal(untagged.documents, (await j("/api/results")).body.filter((x) => !(x.tags ?? []).length).length);
  for (const bad of ["Checking", "", "a,b,c,d,e", "Checking,checking"]) assert.equal((await j(`/api/compare?sides=${encodeURIComponent(bad)}`)).status, 400, bad);
});

test("settings, digest and alerts: validation, a test message to a webhook, the digest itself, unseen alerts", async () => {
  const got = [];
  const hook = http.createServer(async (req, res) => { const b = []; for await (const c of req) b.push(c); got.push({ url: req.url, headers: req.headers, body: Buffer.concat(b).toString() }); res.end("ok"); });
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  try {
    const s0 = (await j("/api/settings")).body;
    assert.equal(s0.digest.enabled, false);
    assert.equal(s0.email_available, false);
    assert.equal((await post("/api/settings", { digest: { enabled: true } }, "PUT")).status, 400, "nowhere to send it");
    assert.equal((await post("/api/settings", { digest: { email: "me@example.com" } }, "PUT")).status, 400, "email isn't set up");
    assert.equal((await post("/api/settings", { digest: { enabled: true, webhook: { url: "ftp://example.com/x" } } }, "PUT")).status, 400);
    assert.equal((await post("/api/settings", { digest: { enabled: true, tz: "Mars/Olympus", webhook: { url: "https://example.com" } } }, "PUT")).status, 400);
    const url = `http://127.0.0.1:${hook.address().port}/hook`;
    const saved = await post("/api/settings", { digest: { enabled: true, frequency: "weekly", day: 1, hour: 8, tz: "America/Chicago", detail: "full", alerts: true, webhook: { url, format: "json" } } }, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body)); // an admin may send to a private address
    assert.deepEqual(saved.body.digest.webhook, { url, format: "json" });
    assert.equal(saved.body.digest.pushed, undefined, "bookkeeping stays on the server");

    const sent = await post("/api/digest/send");
    assert.deepEqual(sent.body.results, [{ channel: "webhook", ok: true }]);
    const msg = JSON.parse(got.pop().body);
    assert.match(msg.title, /^Dogear: your week/);
    assert.match(msg.text, /New documents: \d+/);
    assert.equal(msg.kind, "digest");
    assert.ok(msg.digest.coming_up.overdue >= 1);
    assert.equal((await post("/api/digest/send")).status, 429, "one test at a time");

    const d = (await j("/api/digest?days=30")).body;
    assert.equal(d.period.days, 30);
    assert.ok(d.added.count >= 1 && d.added.items[0].name);
    assert.ok(d.insights.items.some((x) => x.kind === "overdue"));
    const html = await j("/api/digest.html");
    assert.match(html.headers.get("content-type"), /text\/html/);
    assert.match(html.body.toString(), /<h1[^>]*>Dogear: your week/);

    const a = (await j("/api/alerts")).body;
    assert.ok(a.items.some((x) => x.level === "critical" && x.kind === "overdue"));
    assert.equal(a.unseen, a.items.length);
    assert.equal((await post("/api/alerts/seen", { ids: ["nope"] })).status, 400);
    await post("/api/alerts/seen", { ids: a.items.map((x) => x.id) });
    assert.equal((await j("/api/alerts")).body.unseen, 0);

    // the "This week" widget
    await post("/api/prefs/home", [{ id: "wk", type: "digest", options: { days: 30 } }], "PUT");
    const wk = (await j("/api/home")).body.data.wk;
    assert.equal(wk.period.days, 30);
    assert.ok(wk.added.count >= 1);
    await j("/api/prefs/home", { method: "DELETE" });
    await post("/api/settings", { digest: { enabled: false, alerts: false, webhook: null } }, "PUT");
  } finally { hook.close(); }
});

test("editing what was read: checks and dashboard values recomputed, wrong types refused, original kept, revert", async () => {
  const inv = await upload("to-edit.pdf", sample("invoice.pdf"));
  const put = (data, extra = {}) => post(`/api/results/${inv.id}/data`, { data, ...extra }, "PUT");
  const d = structuredClone(inv.data);
  d.line_items.push({ item_code: "FR-1", description: "Freight", quantity: 1, unit_price: 50, amount: 50 });
  // the line item alone: the arithmetic check notices, so it goes to review
  let r = (await put(d)).body;
  assert.equal(r.data.line_items.length, 3);
  assert.equal(r.needs_review, true);
  assert.ok(r.validation.warnings.some((w) => w.check && w.path === "totals.subtotal"), JSON.stringify(r.validation.warnings));
  assert.deepEqual(r.original_data.line_items.length, 2, "the first reading is kept");
  assert.equal(r.edits.length, 1);
  assert.ok(r.edits[0].changed.includes("line_items[2].amount") && r.edits[0].by === "admin");
  assert.equal(r.grounding.status, "ok", "a text PDF: values located again");
  assert.ok(r.grounding.fields["line_items[0].amount"], "unchanged values are still highlighted");
  assert.ok(r.grounding.missing.includes("line_items[2].description"), "the new item isn't printed on this sample page");
  // fix the totals too (and a date written the short way): back out of review, dashboard total follows
  d.totals.subtotal = 1250; d.totals.total_amount = 1346; d.dates.due_date = "2026-2-14";
  r = (await put(d, { reviewed: true })).body;
  assert.equal(r.needs_review, false);
  assert.equal(r.reviewed, true);
  assert.equal(r.core.total, 1346);
  assert.equal(r.core.due_date, "2026-02-14", "dates are repaired as after a model run");
  assert.equal(r.edits.length, 2);
  assert.equal(r.original_data.totals.total_amount, 1296, "still the first reading");
  assert.ok(!("original_data" in (await j("/api/results?type=invoice")).body.find((x) => x.id === inv.id)), "not sent with the list");
  // refused: wrong kinds of values, nothing changed, healthcare files
  assert.equal((await put({ ...d, totals: { ...d.totals, total_amount: "lots" } })).status, 400);
  assert.match((await put(d)).body.error, /Nothing changed/);
  assert.equal((await put([1, 2])).status, 400);
  const hl7 = (await j("/api/results")).body.find((x) => x.classification?.method === "parser");
  assert.equal((await post(`/api/results/${hl7.id}/data`, { data: { a: 1 } }, "PUT")).status, 400);
  assert.equal((await post("/api/results/00000000-0000-0000-0000-000000000000/data", { data: {} }, "PUT")).status, 404);
  // revert: the first reading again, logged
  r = (await post(`/api/results/${inv.id}/revert`)).body;
  assert.equal(r.core.total, 1296);
  assert.equal(r.data.line_items.length, 2);
  assert.equal(r.original_data, undefined);
  assert.equal(r.edits.at(-1).reverted, true);
  assert.equal((await post(`/api/results/${inv.id}/revert`)).status, 400, "nothing to revert");
  await j(`/api/results/${inv.id}`, { method: "DELETE" });
});
