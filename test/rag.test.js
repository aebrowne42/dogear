// "Ask your documents": the text index (passages per page), keyword ranking, routing, answering from passages with
// checked quotes, the privacy rule, backfilling old documents, boxes on the page, ownership, and search by meaning.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";
import { makePdf } from "./helpers/pdf.js";

// modules that store files read DATA_DIR when first imported: point it at a temp dir first
const unitDir = mkdtempSync(join(tmpdir(), "dogear-rag-unit-"));
process.env.DATA_DIR = unitDir;
const { chunkPages, documentText, saveText, layoutText, tableText } = await import("../lib/doctext.js");
const { tokenize, stem, searchPassages, filterDocs, markTerms } = await import("../lib/retrieve.js");
const { routeQuestion, verifyQuote, checkAnswer, passagesAllowed, quoteRects, passagesText } = await import("../lib/answer.js");
const { readTable } = await import("../lib/table.js");

// ------------------------------------------------------------------ a three-page lease
const LEASE = [
  ["RESIDENTIAL LEASE AGREEMENT", "Landlord: Harbor Point Properties LLC. Tenant: Jamie Rivera.", "Premises: 412 Elm Street, Apartment 3B, Portland, OR.",
    "Term. This lease begins on March 1, 2026 and ends on February 28, 2027.", "Rent. Monthly rent is $1,450.00, due on the first day of each month."],
  ["Section 7. Pets.", "The Tenant may keep one cat or one small dog with the Landlord's written consent.", "A pet deposit of $300.00 is due before the animal moves in.",
    "Section 8. Smoking.", "Smoking is not allowed anywhere on the property, including balconies."],
  ["Section 12. Renewal.", "This lease renews automatically for twelve months unless either party gives sixty days' written notice.",
    "Section 13. Signatures.", "Signed by Jamie Rivera and Dana Okafor for Harbor Point Properties LLC on February 10, 2026."],
];
const leasePdf = () => makePdf(LEASE.map((lines) => lines.map((text, i) => ({ text, x: 54, y: 720 - i * 22, size: 11 }))));

// ------------------------------------------------------------------ unit
test("passages: whole lines, about the target size, never over the max, one page each, overlapping", () => {
  const long = Array.from({ length: 40 }, (_, i) => `Clause ${i}: the tenant shall keep the premises clean and return the keys on the last day.`).join(" ");
  const pages = [{ n: 1, text: `Heading\n${long}` }, { n: 2, text: "Short page." }];
  const ps = chunkPages(pages, { target: 400, max: 600, overlap: 100 });
  assert.ok(ps.every((p) => p.text.length <= 600), "never over the max");
  assert.ok(ps.filter((p) => p.page === 1).length >= 6);
  assert.equal(ps.at(-1).page, 2); assert.equal(ps.at(-1).text, "Short page.");
  const one = ps.filter((p) => p.page === 1);
  for (let k = 1; k < one.length; k++) assert.ok(one[k].start < one[k - 1].end, "each passage starts inside the one before (overlap)");
  assert.ok(one.every((p) => /^(Heading|Clause)/.test(p.text)), "passages start at a sentence");
  assert.equal(one.at(-1).end, pages[0].text.length, "nothing is lost at the end");
  // a single line far longer than a passage is cut at word breaks
  const cut = chunkPages([{ n: 0, text: "word ".repeat(1000).trim() }], { target: 300, max: 400, overlap: 0 });
  assert.ok(cut.length >= 12 && cut.every((p) => p.text.length <= 400 && !p.text.startsWith(" ")));
});

test("document text: PDF pages, CSV rows as readable lines, OCR boxes as lines, scans without OCR say so", () => {
  const pdf = documentText({ kind: "pdf-text", pages: ["Page one text", "", "Page three"], layout: [{ n: 1, items: [{ s: "Page", x0: 0.1, y0: 0.1, x1: 0.2, y1: 0.12 }] }] });
  assert.deepEqual(pdf.pages, [{ n: 1, text: "Page one text" }, { n: 3, text: "Page three" }]);
  assert.deepEqual(pdf.layout[0].items[0], ["Page", 0.1, 0.1, 0.2, 0.12]);
  const csv = documentText({ kind: "text", text: "Date,Description,Amount\n2026-01-03,Coffee Shop,-4.50\n2026-01-04,,-12" }, null, "text/csv");
  assert.equal(csv.kind, "table");
  assert.equal(csv.pages[0].text, "Date: 2026-01-03 · Description: Coffee Shop · Amount: -4.50\nDate: 2026-01-04 · Amount: -12");
  assert.equal(tableText(readTable("A,B\n1,2\n")), "A: 1 · B: 2");
  assert.equal(layoutText([{ s: "Hello", y0: 0.1, y1: 0.12 }, { s: "world", y0: 0.1, y1: 0.12 }, { s: "Next", y0: 0.2, y1: 0.22 }]), "Hello world\nNext");
  const scan = documentText({ kind: "pdf-scan" }, { layout: null, error: "OCR is turned off" });
  assert.deepEqual(scan.pages, []);
  assert.match(scan.note, /OCR is turned off/);
});

test("words: case, accents, plurals and verb endings meet; numbers keep their value; common words are ignored", () => {
  assert.deepEqual(tokenize("The Tenant's PETS were renewed; renewals… Café 1,296.00"), ["tenant", "pet", "renew", "renewal", "cafe", "1296"]);
  assert.equal(stem("policies"), "policy"); assert.equal(stem("running"), "run"); assert.equal(stem("boxes"), "box"); assert.equal(stem("status"), "status");
  assert.deepEqual(markTerms("Pets: one pet allowed.", new Set(tokenize("pets"))), [[0, 4], [10, 13]]);
});

test("ranking: the passage about the question first, rare words count more, a phrase in quotes as written, filters", async () => {
  const doc = (id, n, filename, pages, extra = {}) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, filename, schema_id: "generic", schema_name: "Generic", created: "2026-01-01T00:00:00Z", core: {}, tags: [], ...extra, _pages: pages });
  const docs = [
    doc("lease", 1, "lease.pdf", LEASE.map((l, i) => ({ n: i + 1, text: l.join("\n") }))),
    doc("pets", 2, "vet-bill.pdf", [{ n: 1, text: "Invoice for pet vaccination. Rabies shot for one dog. Total $85.00." }], { tags: ["Pets"], core: { date: "2025-05-01" } }),
    doc("other", 3, "notes.txt", [{ n: 0, text: "Shopping list: milk, eggs, bread. Call the plumber about the kitchen sink." }]),
  ];
  for (const d of docs) await saveText(d.id, "u1", { kind: "pdf-text", pages: d._pages });
  const metas = docs.map(({ _pages, ...m }) => m);
  const { results, stats } = await searchPassages(metas, "What does my lease say about keeping a cat?");
  assert.equal(stats.documents, 3);
  assert.equal(results[0].filename, "lease.pdf"); assert.equal(results[0].page, 2);
  assert.ok(results[0].marks.length >= 2, "the matching words are marked");
  assert.ok(!results.some((r) => r.filename === "notes.txt"), "a passage sharing no word is not returned");
  const phrase = await searchPassages(metas, '"written notice"');
  assert.equal(phrase.results[0].page, 3);
  assert.equal((await searchPassages(filterDocs(metas, { tags: ["pets"] }), "dog")).results.length, 1);
  assert.equal((await searchPassages(filterDocs(metas, { from: "2026-01-01" }), "dog")).results[0].filename, "lease.pdf");
  assert.equal((await searchPassages(filterDocs(metas, { ids: [docs[2].id] }), "dog")).results.length, 0);
  assert.deepEqual((await searchPassages(metas, "the and of")).results, [], "only common words: nothing to rank");
  const capped = await searchPassages(metas, "lease tenant section rent smoking renewal pets", { perDoc: 2 });
  assert.ok(capped.results.filter((r) => r.filename === "lease.pdf").length <= 2, "one document can't take every slot");
});

test("routing: totals and change over time go to Explore / Trends; what documents say is answered from their text", () => {
  const r = (q) => routeQuestion(q).route;
  assert.equal(r("What does my lease say about pets?"), "text");
  assert.equal(r("Which contracts renew automatically?"), "text");
  assert.equal(r("Who signed the NDA?"), "text");
  assert.equal(r("Is smoking allowed on the balcony?"), "text");
  assert.equal(r("How much did I spend per payee this year?"), "explore");
  assert.equal(r("What are my 10 biggest invoices?"), "explore");
  assert.equal(r("How has my grocery spending changed month to month?"), "trend");
  assert.equal(r("What does the lease say about the deposit amount?"), "text", "content wording wins over numbers");
  assert.deepEqual(routeQuestion("How much did I spend per payee?").also, ["trend", "text"]);
});

test("quotes: exact (ignoring case, curly quotes, spacing), with … skipping words, close (tidied punctuation), or not there", () => {
  const t = "Section 7. Pets: The Tenant may keep one (1) cat or small dog, with the Landlord’s written consent.";
  assert.deepEqual(verifyQuote("the tenant may keep one (1) cat", t), { status: "exact", start: 17, end: 48 });
  assert.equal(verifyQuote("“The Tenant may keep … written consent.”", t).status, "exact");
  assert.equal(verifyQuote("Tenant may keep one cat or a small dog with the Landlords written consent", t).status, "close");
  assert.equal(verifyQuote("Dogs are forbidden", t), null);
  assert.equal(verifyQuote("", t), null);
});

test("answers: only checked quotes are kept, markers to missing passages removed, 'not found' is honest", () => {
  const passages = [{ text: "Monthly rent is $1,450.00, due on the first day." }, { text: "Smoking is not allowed anywhere." }];
  const out = checkAnswer({ found: true, answer: "Rent is $1,450.00 [1]. No smoking [2]. Pets ok [7].", citations: [
    { passage: 1, quote: "Monthly rent is $1,450.00" }, { passage: 2, quote: "Smoking is allowed on balconies" }, { passage: 9, quote: "x" }] }, passages);
  assert.equal(out.answer, "Rent is $1,450.00 [1]. No smoking [2]. Pets ok.");
  // what a removed marker leaves behind is tidied; a sentence that was only a reference goes
  for (const [given, want] of [
    ["According to the lease: pets need consent [1]. Also see [99].", "According to the lease: pets need consent [1]."],
    ["Rent is $1,450.00 [1][9].", "Rent is $1,450.00 [1]."],
    ["See [1] and [9] for details.", "See [1] for details."],
    ["Smoking is banned [2] (see [8]).", "Smoking is banned [2]."],
    ["Rent [1], deposit [2], [9]; late fee [5].", "Rent [1], deposit [2]; late fee."],
    ["The total was $1,234.56 [4]. Water damage is covered.", "The total was $1,234.56. Water damage is covered."],
    ["Nothing to remove [1].", "Nothing to remove [1]."],
  ]) assert.equal(checkAnswer({ found: true, answer: given, citations: [] }, passages).answer, want, given);
  assert.deepEqual(out.citations.map((c) => [c.passage, c.status, c.quote]), [[1, "exact", "Monthly rent is $1,450.00"]]);
  assert.deepEqual(out.unverified.map((u) => [u.passage, u.why]), [[2, "not found in that passage"], [9, "no such passage"]]);
  const none = checkAnswer({ found: false, answer: "", citations: [{ passage: 1, quote: "Monthly rent" }] }, passages);
  assert.equal(none.found, false); assert.deepEqual(none.citations, []); assert.match(none.answer, /don't say/);
  assert.match(passagesText([{ filename: "lease.pdf", schema_name: "Lease", page: 2, date: "2026-03-01", text: "Body" }]), /^\[1\] lease\.pdf · Lease · page 2 · 2026-03-01\nBody$/);
});

test("privacy: passages go to a local model unless refused; to a cloud model only once allowed", () => {
  const local = { local: true }, cloud = { local: false };
  assert.equal(passagesAllowed(local, {}), true);
  assert.equal(passagesAllowed(local, { consent: "deny" }), false);
  const openai = { local: false, provider: "openai" };
  assert.equal(passagesAllowed(cloud, {}), false);
  assert.equal(passagesAllowed(openai, { consent: "allow", consent_provider: "openai" }), true);
  assert.equal(passagesAllowed({ local: false, provider: "anthropic" }, { consent: "allow", consent_provider: "openai" }), false, "allowing one provider doesn't allow another");
  assert.equal(passagesAllowed(openai, { consent: "allow", consent_provider: "lmstudio" }), false, "allowing a local model doesn't carry over to a cloud one");
  assert.equal(passagesAllowed(null, { consent: "allow" }), false);
});

test("boxes on the page: one rectangle per line the quote covers", () => {
  const items = [["The", 0.1, 0.1, 0.14, 0.12], ["Tenant may keep one cat", 0.15, 0.1, 0.5, 0.12], ["or one small dog.", 0.1, 0.13, 0.3, 0.15], ["Unrelated", 0.1, 0.3, 0.2, 0.32]];
  const rects = quoteRects(items, "tenant may keep one cat or one small dog");
  assert.equal(rects.length, 2);
  assert.deepEqual(rects[1], [0.1, 0.13, 0.2, 0.02]);
  assert.deepEqual(quoteRects(items, "nowhere to be seen here"), []);
  assert.deepEqual(quoteRects(null, "x"), []);
});

// ------------------------------------------------------------------ the API, with the mock model
let mock, server, base, dataDir, cookie = "";
const ADMIN = { username: "admin", password: "correct horse battery staple" };
before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-rag-"));
  const port = 39000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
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
  for (const d of [dataDir, unitDir]) if (d) rmSync(d, { recursive: true, force: true });
});
const j = async (path, opts = {}, as = cookie) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = cookie) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
async function signIn(username, password) {
  const res = await post("/api/auth/login", { username, password }, "POST", "");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}
async function finish(job, as = cookie) {
  for (let i = 0; i < 200 && ["queued", "running"].includes(job.status); i++) { await new Promise((r) => setTimeout(r, 50)); job = (await j("/api/jobs/" + job.id, {}, as)).body; }
  assert.equal(job.status, "done", job.error);
  return job;
}
async function upload(filename, buf, schema = "auto", as = cookie) {
  const res = await j("/api/jobs?" + new URLSearchParams({ schema, filename }), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf }, as);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return (await j("/api/results/" + (await finish(res.body, as)).result_id, {}, as)).body;
}
/** Ask; a 202 is followed to its result. */
async function ask(question, extra = {}, as = cookie) {
  const res = await post("/api/library/answer", { question, ...extra }, "POST", as);
  if (res.status === 202) return { status: 202, body: (await finish(res.body, as)).result };
  return { status: res.status, body: res.body.result ?? res.body };
}
const textFile = (id) => join(dataDir, "text", `${id}.json`);
let lease, note, csv;

test("saving a document keeps its text (pages, passages, word boxes for PDFs), from what reading had: no extra model call", async () => {
  const n = mock.calls.length;
  lease = await upload("lease.pdf", leasePdf(), "generic");
  note = await upload("kitchen-note.txt", Buffer.from("Note to self: the plumber said the kitchen sink warranty lasts two years from installation."), "generic");
  csv = await upload("checking.csv", Buffer.from("Date,Description,Amount\n2026-01-03,Coffee Shop,-4.50\n2026-01-05,City Water Utility,-61.20\n"), "statement");
  assert.ok(mock.calls.slice(n).every((c) => c.name !== "document_answer"));
  for (const r of [lease, note, csv]) assert.ok(existsSync(textFile(r.id)), r.filename);
  const st = (await j("/api/library/status")).body;
  assert.equal(st.index.documents, 3); assert.equal(st.index.indexed, 3); assert.equal(st.index.missing, 0);
  assert.equal(st.target.local, true); assert.equal(st.allowed, true, "a local model may read passages by default");
  assert.equal(st.embeddings.available, true);
});

test("search: free keyword search with marked words, no model", async () => {
  const n = mock.calls.length;
  const s = (await post("/api/library/search", { question: "pets dog" })).body;
  assert.equal(s.results[0].doc_id, lease.id); assert.equal(s.results[0].page, 2);
  assert.ok(s.results[0].marks.length);
  assert.equal((await post("/api/library/search", { question: "water", filters: { type: "statement" } })).body.results[0].doc_id, csv.id);
  assert.equal(mock.calls.length, n, "no model call");
});

test("answer: from the passages, cited, every quote checked; the cited page can be boxed", async () => {
  const n = mock.calls.length;
  const { status, body: a } = await ask("What does my lease say about keeping a dog?");
  assert.equal(status, 202);
  assert.deepEqual(mock.calls.slice(n).map((c) => c.name), ["document_answer"]);
  const sent = mock.calls.at(-1).text;
  assert.match(sent, /^Question: What does my lease say about keeping a dog\?/);
  assert.match(sent, /\[1\] lease\.pdf · Generic document · page 2/);
  assert.ok(!sent.includes("plumber"), "only matching passages are sent, not whole documents");
  assert.equal(a.found, true);
  assert.equal(a.citations.length, 1);
  const c = a.citations[0], p = a.passages[c.passage - 1];
  assert.equal(c.status, "exact"); assert.equal(p.doc_id, lease.id); assert.equal(p.page, 2); assert.equal(p.cited, true);
  assert.ok(p.text.includes(c.quote));
  assert.ok(!a.answer.includes("[99]"), "a marker to a passage that wasn't sent is removed");
  assert.ok(!/Also see|\s\./.test(a.answer), `and leaves no dangling words behind: ${a.answer}`);
  assert.equal(a.target.local, true); assert.ok(a.sent.passages >= 1 && a.sent.chars > 0);
  const loc = (await j(`/api/results/${lease.id}/locate?` + new URLSearchParams({ page: "2", q: c.quote }))).body;
  assert.ok(loc.rects.length >= 1 && loc.rects.every((r) => r.length === 4 && r[2] > 0));
});

test("answer: an invented quote is dropped and reported; 'not in your documents' is said plainly", async () => {
  const inv = (await ask("invent something about the smoking rules")).body;
  assert.equal(inv.citations.length, 1);
  assert.deepEqual(inv.unverified.map((u) => u.why), ["not found in that passage"]);
  const none = (await ask("What does the nothing clause cover?")).body;
  assert.equal(none.found, false); assert.deepEqual(none.citations, []);
});

test("answer: totals are pointed at Explore / Trends unless asked to answer from the text; nothing matching costs nothing", async () => {
  const n = mock.calls.length;
  const routed = await ask("How much did I spend per payee?");
  assert.equal(routed.status, 200); assert.equal(routed.body.routed.route, "explore");
  const trend = await ask("How has my water bill changed month to month?");
  assert.equal(trend.body.routed.route, "trend");
  assert.ok(trend.body.results.some((r) => r.doc_id === csv.id), "matching passages come along for free");
  const none = await ask("zebra quasar marmalade");
  assert.equal(none.status, 200); assert.equal(none.body.nothing_matched, true);
  assert.equal(mock.calls.length, n, "no model call for any of these");
  const forced = await ask("How much did I spend at the coffee shop?", { route: "text" });
  assert.equal(forced.status, 202); assert.ok(forced.body.passages.some((p) => p.doc_id === csv.id));
  assert.equal((await post("/api/library/answer", { question: "" })).status, 400);
});

test("privacy: refusing keeps passages here; the answer asks for permission instead of sending", async () => {
  assert.equal((await post("/api/library/settings", { consent: "deny" }, "PUT")).body.allowed, false);
  const n = mock.calls.length;
  const r = await post("/api/library/answer", { question: "What does my lease say about pets?" });
  assert.equal(r.status, 409); assert.equal(r.body.code, "consent_required"); assert.match(r.body.error, /LM Studio/);
  assert.equal(mock.calls.length, n);
  assert.equal((await post("/api/library/search", { question: "pets" })).status, 200, "keyword search still works: nothing leaves");
  const allowed = (await post("/api/library/settings", { consent: "allow" }, "PUT")).body;
  assert.equal(allowed.allowed, true); assert.equal(allowed.settings.consent_provider, "lmstudio", "allowed for the provider in use");
  assert.equal((await post("/api/library/settings", { consent: "maybe" }, "PUT")).status, 400);
});

test("documents saved before the index existed are indexed from their originals; a deleted document takes its text along", async () => {
  unlinkSync(textFile(note.id));
  assert.equal((await j("/api/library/status")).body.index.missing, 1);
  const n = mock.calls.length;
  const job = (await post("/api/library/index")).body;
  const done = await finish(job);
  assert.equal(done.result.indexed, 1); assert.equal(mock.calls.length, n, "no model call");
  assert.equal((await j("/api/library/status")).body.index.missing, 0);
  assert.equal((await post("/api/library/index")).body.status, "done", "nothing left to do");
  assert.equal((await post("/api/library/search", { question: "warranty plumber" })).body.results[0].doc_id, note.id);
  assert.equal((await j(`/api/results/${note.id}`, { method: "DELETE" })).status, 200);
  assert.ok(!existsSync(textFile(note.id)));
  assert.equal((await post("/api/library/search", { question: "warranty plumber" })).body.results.length, 0);
});

test("another account can't search, ask about or locate in someone else's documents", async () => {
  assert.equal((await post("/api/users", { username: "bea", password: "another long password 42", role: "user" })).status, 201);
  let bea = await signIn("bea", "another long password 42");
  const pw = await post("/api/auth/password", { current_password: "another long password 42", new_password: "a different long passphrase 7" }, "POST", bea);
  if (pw.status === 200) bea = await signIn("bea", "a different long passphrase 7");
  const bs = await post("/api/library/search", { question: "pets dog lease" }, "POST", bea);
  assert.deepEqual(bs.body.results, [], JSON.stringify(bs.body));
  assert.equal((await post("/api/library/search", { question: "pets", filters: { ids: [lease.id] } }, "POST", bea)).body.results.length, 0);
  assert.equal((await ask("What does the lease say about pets?", {}, bea)).body.nothing_matched, true);
  assert.equal((await j(`/api/results/${lease.id}/locate?page=2&q=pets`, {}, bea)).status, 404);
});

test("search by meaning (optional): vectors per passage from the embedding model, merged with keyword ranking", async () => {
  const models = (await j("/api/library/embedding-models")).body.models;
  assert.deepEqual(models, ["mock-embed-small"]);
  const st = (await post("/api/library/settings", { embeddings: { enabled: true, model: "mock-embed-small" } }, "PUT")).body;
  assert.deepEqual([st.embeddings.embedded, st.embeddings.of], [0, 2]);
  const done = await finish((await post("/api/library/embed")).body);
  assert.equal(done.result.documents, 2);
  assert.ok(!existsSync(join(dataDir, "text", `${lease.id}.emb.json`)), "vectors are kept in the database, not in files");
  assert.equal((await j("/api/library/status")).body.embeddings.embedded, 2);
  const n = mock.calls.length;
  const a = (await ask("What does the lease say about the animals?")).body;
  assert.deepEqual(mock.calls.slice(n).map((c) => c.name), ["embeddings", "document_answer"], "the question is embedded, then answered");
  assert.ok(a.passages.length && a.passages.some((p) => p.doc_id === lease.id));
  await post("/api/library/settings", { embeddings: { enabled: false } }, "PUT");
});
