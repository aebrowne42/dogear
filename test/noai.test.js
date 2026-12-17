// Documents kept away from AI, documents saved while the model is off, and the Library's full-text search. End to end over
// HTTP, with a model server that can be switched off and that keeps every request it got: a marker word printed in the
// private documents must never be in one.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";
import { makePdf } from "./helpers/pdf.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
const ADMIN = { username: "admin", password: "correct horse battery staple" };
const MARKER = "ZEBRAFISH";
let mock, llmPort, server, base, dataDir, cookie = "";
const sent = []; // every request any model server got, also before a restart
const modelOn = async () => { mock = await startMockLlm({ port: llmPort }); llmPort = Number(new URL(mock.url).port); };
const modelOff = async () => { sent.push(...mock.calls); await mock.close(); mock = null; };
const allCalls = () => [...sent, ...(mock?.calls ?? [])];

before(async () => {
  await modelOn();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-noai-"));
  const port = 39000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password,
      INBOX_SCAN_MS: "150", INBOX_SETTLE_MS: "1", INBOX: "", INBOX_DIR: "", INBOX_KEEP: "0", AI_RETRY_MS: "200", BASE_PATH: "", LOCAL_ONLY_USERS: "" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  const res = await post("/api/auth/login", ADMIN, "POST", {});
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true }); // our own temp dir
});

const j = async (path, opts = {}, auth = { Cookie: cookie }) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...auth } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", auth) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, auth);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, tries = 100) {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  assert.fail(`timed out waiting for ${what}`);
}
async function wait(job) {
  for (let i = 0; i < 150 && ["queued", "running"].includes(job.status); i++) { await sleep(60); job = (await j("/api/jobs/" + job.id)).body; }
  return job;
}
const get = async (id) => (await j("/api/results/" + id)).body;
async function upload(filename, buf, params = {}) {
  const res = await j("/api/jobs?" + new URLSearchParams({ filename, ...params }), { method: "POST", body: buf });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const job = await wait(res.body);
  assert.equal(job.status, "done", job.error);
  return { ...(await get(job.result_id)), job };
}
const search = async (q, more = {}) => (await j("/api/results/page?" + new URLSearchParams({ q, ...more }))).body;

const LEASE = `RESIDENTIAL LEASE ${MARKER}\nThe tenant may keep one cat with written consent.\nRent is 1,450.00 USD, due on the first of each month.\nEither party may end this agreement with sixty days notice.`;

test("the model is off: an upload is kept with its text, can be found, and is read by itself once the model is back", async () => {
  await modelOff();
  const r = await upload("lease-offline.txt", LEASE.replace(MARKER, "ORDINARY"), { tags: "Home" });
  assert.match(r.job.unread, /Cannot reach the language model/);
  assert.deepEqual([r.schema_id, r.classification.method, r.needs_review, r.tags], ["text-only", "none", false, ["Home"]]);
  assert.deepEqual([r.unread.retry, r.unread.offline, r.unread.attempts, r.unread.wanted], [true, true, 0, "auto"]);
  assert.equal((await j(`/api/results/${r.id}/source`)).body.toString(), LEASE.replace(MARKER, "ORDINARY"));
  const found = await search("written consent");
  assert.deepEqual([found.total, found.items[0].id, found.waiting], [1, r.id, 1]);

  // dropped in the watched folder with INBOX_KEEP=0, which used to lose the file
  const inbox = join(dataDir, "inbox", "admin");
  writeFileSync(join(inbox, "scanned-notice.txt"), "Public hearing notice about the harbour bridge, 12 May 2026.");
  const notice = await until(async () => (await search("harbour")).items[0], "the file from the watched folder");
  assert.ok(notice.unread); assert.ok(!existsSync(join(inbox, "scanned-notice.txt")));

  await modelOn();
  const read = await until(async () => { const x = await get(r.id); return !x.unread && x; }, "the lease to be read");
  assert.deepEqual([read.schema_id, read.classification.method, read.tags], ["generic", "auto", ["Home"]]);
  assert.ok(!read.reclassified, "its first reading, not a change of type");
  await until(async () => !(await get(notice.id)).unread, "the notice to be read");
  assert.equal((await search("")).waiting, 0);
  assert.equal((await j("/api/results")).body.length, 2, "nothing was stored twice");
});

test("a file from the watched folder that can't be opened is set aside with the reason, not lost", async () => {
  const failed = join(dataDir, "inbox", "admin", "_failed");
  const broken = Buffer.concat([sample("invoice.pdf").subarray(0, 300), Buffer.from("garbage")]);
  writeFileSync(join(dataDir, "inbox", "admin", "broken.pdf"), broken);
  await until(() => existsSync(join(failed, "broken.pdf.why.txt")), "the damaged file to be set aside");
  assert.match(readFileSync(join(failed, "broken.pdf.why.txt"), "utf8"), /damaged/);
  assert.deepEqual(readFileSync(join(failed, "broken.pdf")), broken);
});

let secret; // the private lease, used by the tests that follow
test("kept away from AI: stored with its text and empty fields, no model call; typed-in values count like read ones", async () => {
  // everything that could send it later is on: automatic summaries and search by meaning
  await post("/api/settings", { auto_summarize: true }, "PUT");
  assert.equal((await post("/api/library/settings", { embeddings: { enabled: true, model: "mock-embed-small" } }, "PUT")).status, 200);
  const before = allCalls().length;
  secret = await upload("private-lease.txt", LEASE, { ai: "off", tags: `Tag${MARKER}` });
  assert.deepEqual([secret.no_ai, secret.schema_id, secret.classification.method, secret.needs_review], [true, "text-only", "none", false]);
  assert.equal(secret.data.total, null);
  const hit = (await search("sixty days")).items.find((x) => x.id === secret.id);
  assert.match(hit.hit.text, /sixty days notice/);
  assert.deepEqual(hit.hit.marks.map(([a, b]) => hit.hit.text.slice(a, b)), ["sixty", "days"]);

  const edited = await post(`/api/results/${secret.id}/data`, { data: { ...secret.data, sender: "Harbor Homes", date: "2026-03-01", total: 1450, currency: "USD" } }, "PUT");
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.core.vendor, edited.body.core.total, edited.body.needs_review, edited.body.original_data], ["Harbor Homes", 1450, false, undefined]);
  // another type, no model: the fields of that type, with what is known already
  const job = await post(`/api/results/${secret.id}/reclassify?schema=invoice`);
  assert.deepEqual([job.status, job.body.status], [200, "done"]);
  const inv = await get(secret.id);
  assert.deepEqual([inv.schema_id, inv.data.issuer.name, inv.data.totals.total_amount, inv.core.date, inv.no_ai, inv.needs_review], ["invoice", "Harbor Homes", 1450, "2026-03-01", true, false]);
  await sleep(300);
  assert.equal(allCalls().length, before, "no model was asked anything");
  for (const type of ["receipt", "statement", "contract", "resume", "generic"]) { // every built-in type can be filled in by hand
    const r = await upload(`blank-${type}.txt`, `${LEASE} ${type}`, { ai: "off", schema: type });
    assert.equal(r.schema_id, type);
    const ok = await post(`/api/results/${r.id}/data`, { data: { ...r.data, extensions: { note: "typed" } } }, "PUT");
    assert.equal(ok.status, 200, `${type}: ${JSON.stringify(ok.body)}`);
    await j(`/api/results/${r.id}`, { method: "DELETE" });
  }
});

test("kept away from AI: every other road to a model is closed too", async () => {
  const refused = async (res, what) => { const r = await res; assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.body)}`); assert.equal(r.body.code, "no_ai", what); };
  await refused(post(`/api/results/${secret.id}/summary`), "a summary");
  await refused(post(`/api/results/${secret.id}/read`), "reading it without lifting the mark");
  const def = (await j("/api/schemas/receipt")).body;
  await refused(post("/api/schemas/try", { definition: def, result_id: secret.id }), "trying a type on it");
  await refused(post("/api/schemas/try", { definition: def, filename: "copy.txt", file: Buffer.from(LEASE).toString("base64") }), "trying a type on a copy of the file");
  await refused(j("/api/schemas/suggest?filename=copy.txt", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: LEASE }), "suggesting a type from a copy");
  const bulk = await wait((await post("/api/results/summaries", { ids: [secret.id] })).body);
  assert.deepEqual([bulk.result.done, bulk.result.failed.length], [0, 1]);
  const again = (await post("/api/schemas/invoice/reread", { only: "all", corrected: true })).body;
  assert.deepEqual([again.queued, again.kept_private], [0, 1]);
  // a copy sent by a script that says nothing about AI is kept away as well
  const copy = await upload("same-bytes.txt", LEASE);
  assert.equal(copy.no_ai, true);
  await j(`/api/results/${copy.id}`, { method: "DELETE" });

  // questions: answered from the others, and the page is told that a private one mentions it
  const ask = async (path, extra) => { const r = (await post(path, { question: "May the tenant keep a cat with consent?", ...extra })).body; return r.result ?? (await wait(r)).result; };
  const a = await ask("/api/library/answer", { route: "text" });
  assert.ok(a.kept_private === 1 && a.passages.length && a.passages.every((x) => x.doc_id !== secret.id), JSON.stringify(a).slice(0, 400));
  const each = await ask("/api/library/answer-each", {});
  assert.ok(each.kept_private === 1 && !JSON.stringify(each.documents).includes(secret.id));
  const only = await ask("/api/library/answer", { route: "text", filters: { ids: [secret.id] } });
  assert.deepEqual([only.nothing_matched, only.kept_private], [true, 1]);
  const free = (await post("/api/library/search", { question: "tenant keep a cat" })).body;
  assert.ok(free.results.some((x) => x.doc_id === secret.id && x.no_ai), "plain search still finds it: no model is involved");
  // a question turned into a report: the model sees types, fields and tags, but none that only a private document has
  await wait((await post("/api/explore/ask", { question: "How much did I spend per payee?" })).body);
  await wait((await post("/api/library/embed")).body);
  await until(() => allCalls().some((c) => c.name === "explore_query") && allCalls().some((c) => c.name === "embeddings"), "the other work to reach the model");

  assert.ok(!allCalls().some((c) => JSON.stringify(c.body).toUpperCase().includes(MARKER)), "the marker word never reached a model");
});

test("marking a document that was read before: work waiting for it is refused, its vectors go; lifting the mark reads it", async () => {
  const r = await upload("ordinary-receipt.pdf", sample("receipt.pdf"));
  assert.equal(r.schema_id, "receipt");
  mock.delay("document_summary", 500);
  const slow = (await post(`/api/results/${(await j("/api/results")).body.find((x) => x.filename === "lease-offline.txt").id}/summary`)).body; // keeps the queue busy
  const queued = (await post(`/api/results/${r.id}/reclassify?schema=invoice`)).body;
  const marked = await post(`/api/results/${r.id}`, { no_ai: true }, "PATCH");
  assert.equal(marked.body.no_ai, true);
  await wait(slow); mock.delay("document_summary", 0);
  const job = await wait(queued);
  assert.equal(job.status, "error"); assert.match(job.error, /kept away from AI/);
  const kept = await get(r.id);
  assert.deepEqual([kept.schema_id, kept.core.total], ["receipt", 37.12], "what was read before stays");
  const { embedded, of } = (await j("/api/library/status")).body.embeddings;
  assert.ok(embedded <= of && of === (await j("/api/results")).body.filter((x) => !x.no_ai).length, "private documents aren't counted as missing vectors");

  const one = await upload("change-of-mind.pdf", sample("statement.pdf"), { ai: "off" });
  assert.equal(one.schema_id, "text-only");
  const read = await wait((await post(`/api/results/${one.id}/read`, { allow_ai: true })).body);
  assert.equal(read.status, "done", read.error);
  const now = await get(one.id);
  assert.deepEqual([now.schema_id, now.no_ai, now.unread, now.core.ending_balance], ["statement", undefined, undefined, 3105.5]);
  const b = await post("/api/results/no-ai", { ids: [one.id, r.id], no_ai: true });
  assert.equal(b.body.updated, 2);
  assert.equal((await j("/api/results?ai=off")).body.length, 3);
});

test("the account's default covers API uploads and the watched folder; an upload can say otherwise; saved column matching needs no model", async () => {
  const csv = "Date,Description,Amount\n2026-10-01,Coffee,-4.50\n2026-10-02,Salary,1200.00\n";
  const first = await upload("bank-a.csv", csv, { schema: "statement", ai: "on" });
  assert.equal(first.data.line_items.length, 2);
  await post("/api/settings", { uploads_no_ai: true }, "PUT");
  assert.equal((await j("/api/settings")).body.uploads_no_ai, true);
  const before = allCalls().length;
  const table = await upload("bank-b.csv", csv.replace("Coffee", `Tea ${MARKER}`).replace("-4.50", "-3.25"));
  assert.deepEqual([table.no_ai, table.schema_id, table.data.line_items[0].amount], [true, "statement", -3.25]);
  writeFileSync(join(dataDir, "inbox", "admin", "from-scanner.txt"), `A letter about the orchard. ${MARKER}`);
  const letter = await until(async () => (await search("orchard")).items[0], "the scanned letter");
  assert.equal(letter.no_ai, true);
  await sleep(200);
  assert.equal(allCalls().length, before, "no model was asked anything");
  assert.equal((await upload("read-me.pdf", sample("letter.pdf"), { ai: "on" })).schema_id, "generic");
  assert.equal((await j("/api/jobs?filename=x.txt&ai=maybe", { method: "POST", body: "x" })).status, 400);
  await post("/api/settings", { uploads_no_ai: false }, "PUT");
  assert.ok(!allCalls().some((c) => JSON.stringify(c.body).toUpperCase().includes(MARKER)));
});

test("Library search: words, beginnings of words, amounts and quoted phrases in the text; where it was found; combined with tags and values", async () => {
  const page = (...lines) => lines.map((text, i) => ({ text, x: 72, y: 700 - i * 20 }));
  const pdf = makePdf([page("Service agreement with Northern Lights Cleaning", "The yearly fee is payable in advance and is not refundable."), page("Cancellation", "Notice of cancellation must reach us by registered mail.", "A penalty of 2,375.00 applies.")]);
  const r = await upload("cleaning.pdf", pdf, { ai: "off", tags: "Office" });
  const ids = async (q) => (await search(q)).items.map((x) => x.id);
  for (const q of ["registered mail", "REGISTER", "cancellat", "2375", "2,375.00", '"registered mail"', "the penalty", "office registered", "cleaning.pdf penalty"]) assert.ok((await ids(q)).includes(r.id), q);
  for (const q of ['"mail registered"', "registered zeppelin", "statement registered"]) assert.ok(!(await ids(q)).includes(r.id), q);
  const item = (await search("registered mail")).items.find((x) => x.id === r.id);
  assert.equal(item.hit.page, 2); assert.match(item.hit.text, /registered mail/);
  assert.equal((await search("office")).items.find((x) => x.id === r.id).hit, undefined, "found by its tag: nothing to point at");
  assert.equal((await search("")).items.every((x) => !x.hit), true);
  assert.equal((await search("'); DROP TABLE passages; -- \" * ( NEAR")).total, 0, "search syntax is just text");
  assert.equal((await j("/api/export.xlsx?q=registered")).status, 200);
  // an amount typed in by hand is found the way it is printed, and only as that amount
  const { data } = (await j(`/api/results/${r.id}`)).body;
  assert.equal((await j(`/api/results/${r.id}/data`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: { ...data, total: 8460.5 } }) })).status, 200);
  for (const q of ["8460.5", "8,460.50", "$8,460.50", "8460.50 registered"]) assert.ok((await ids(q)).includes(r.id), q);
  for (const q of ["460.50", "8,460.00", "8460.51"]) assert.ok(!(await ids(q)).includes(r.id), q);
});

test("when a waiting document is tried again", async () => {
  process.env.DATA_DIR ??= dataDir;
  const { isDue } = await import("../lib/retry.js");
  const now = Date.parse("2026-12-17T12:00:00Z"), ago = (min) => new Date(now - min * 60_000).toISOString();
  const doc = (unread, more = {}) => ({ unread: { retry: true, offline: false, attempts: 0, last: ago(0), ...unread }, ...more });
  assert.equal(isDue(doc({ offline: true, attempts: 0 }), now), true, "nothing answered: as soon as the model is back");
  assert.equal(isDue(doc({ attempts: 1 }), now), false); assert.equal(isDue(doc({ attempts: 1, last: ago(2) }), now), true);
  assert.equal(isDue(doc({ attempts: 3, last: ago(20) }), now), false); assert.equal(isDue(doc({ attempts: 3, last: ago(31) }), now), true);
  assert.equal(isDue(doc({ attempts: 6, last: ago(9999) }), now), false, "left for a person after five tries");
  assert.equal(isDue(doc({ retry: false }), now), false);
  assert.equal(isDue(doc({}, { edits: [{}] }), now), false, "filled in by hand meanwhile"); assert.equal(isDue(doc({}, { no_ai: true }), now), false);
  assert.equal(isDue({}, now), false);
});
