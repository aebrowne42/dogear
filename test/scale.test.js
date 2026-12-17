// A library of thousands: uploads that survive a restart and take turns between accounts, duplicates skipped, the
// Library list a page at a time, writes to one record that don't lose each other, and older embedding files moved
// into the database.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";

const ADMIN = { username: "boss", password: "a long enough password 1" };
let mock, dataDir, server, base, cookie;
const port = 40000 + Math.floor(Math.random() * 900);
base = `http://localhost:${port}`;

async function start() {
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
}
async function stop(signal = "SIGTERM") {
  const s = server;
  await new Promise((r) => { s.once("exit", r); s.kill(signal); });
}
before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-scale-"));
  await start();
  cookie = await signIn(ADMIN.username, ADMIN.password);
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const j = async (path, opts = {}, as = cookie) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body };
};
const post = (path, body, method = "POST", as = cookie) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
async function signIn(username, password) {
  const res = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
  assert.equal(res.status, 200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}
const send = (filename, text, extra = {}, as = cookie) =>
  j("/api/jobs?" + new URLSearchParams({ schema: "auto", filename, ...extra }), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from(text) }, as);
async function finish(id, as = cookie) {
  let job;
  for (let i = 0; i < 300; i++) {
    job = (await j("/api/jobs/" + id, {}, as)).body;
    if (!["queued", "running"].includes(job.status)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(job.status, "done", job.error);
  return job;
}

test("the same file again is skipped when asked (duplicates=skip), and read again when not", async () => {
  const first = await send("letter.txt", "A letter about the garden fence, written in May.", { duplicates: "skip" });
  assert.equal(first.status, 202);
  const done = await finish(first.body.id);
  const again = await send("renamed copy.txt", "A letter about the garden fence, written in May.", { duplicates: "skip" });
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.status, again.body.result_id], ["duplicate", done.result_id]);
  const forced = await send("letter.txt", "A letter about the garden fence, written in May.");
  assert.equal(forced.status, 202, "without duplicates=skip the API reads it as before");
  await finish(forced.body.id);
  await j(`/api/results/${done.result_id}`, { method: "DELETE" });
  assert.equal((await send("letter.txt", "A letter about the garden fence, written in May.", { duplicates: "skip" })).status, 200, "the other copy is still there");
});

test("uploads are kept on disk: a crash mid-queue loses nothing, and they finish after the restart", async () => {
  mock.delay("classification", 1500);
  const ids = [];
  for (let k = 0; k < 3; k++) ids.push((await send(`queued-${k}.txt`, `Queued note number ${k} about the boiler service.`)).body.id);
  await new Promise((r) => setTimeout(r, 300)); // the first is being read, the others wait
  assert.equal(readdirSync(join(dataDir, "spool")).filter((f) => f.endsWith(".bin")).length, 3);
  await stop("SIGKILL");
  mock.delay("classification", 0);
  await start();
  cookie = await signIn(ADMIN.username, ADMIN.password);
  for (const id of ids) await finish(id); // the same job ids, so a page polling them carries on
  assert.equal(readdirSync(join(dataDir, "spool")).filter((f) => f.endsWith(".bin")).length, 0, "the spool is emptied");
  const names = (await j("/api/results")).body.map((r) => r.filename);
  for (let k = 0; k < 3; k++) assert.equal(names.filter((n) => n === `queued-${k}.txt`).length, 1, "each read once");
});

test("accounts take turns: one account's long batch doesn't hold up another's file", async () => {
  const made = await post("/api/users", { username: "neighbor", password: "a long enough passphrase 2", role: "user" });
  assert.equal(made.status, 201);
  let other = await signIn("neighbor", "a long enough passphrase 2");
  const pw = await post("/api/auth/password", { current_password: "a long enough passphrase 2", new_password: "a changed long passphrase 3" }, "POST", other);
  if (pw.status === 200) other = await signIn("neighbor", "a changed long passphrase 3");
  mock.delay("classification", 250);
  const mine = [];
  for (let k = 0; k < 5; k++) mine.push((await send(`batch-${k}.txt`, `Batch item ${k} for the turn test.`)).body.id);
  const theirs = (await send("theirs.txt", "Their single note about the turn test.", {}, other)).body.id;
  await finish(theirs, other);
  const left = (await Promise.all(mine.map((id) => j("/api/jobs/" + id)))).filter((r) => r.body.status !== "done").length;
  assert.ok(left >= 2, `the other account's file went ahead of most of the batch (${left} of 5 still waiting)`);
  for (const id of mine) await finish(id);
  mock.delay("classification", 0);
  const list = (await j("/api/jobs")).body;
  assert.ok(list.length >= 5 && list.every((x) => x.id && x.status), "the account's jobs, listed");
  assert.ok(!list.some((x) => x.id === theirs), "only its own");
});

test("the Library list comes a page at a time; select-all gets every match", async () => {
  const all = (await j("/api/results")).body;
  const page = (await j("/api/results/page?limit=2")).body;
  assert.equal(page.items.length, 2);
  assert.equal(page.total, all.length);
  assert.equal(page.all, all.length);
  assert.deepEqual(page.items.map((r) => r.id), all.slice(0, 2).map((r) => r.id), "newest first, like the full list");
  assert.ok(!("search" in page.items[0]) && !("facts" in page.items[0]), "no index fields in list rows");
  const next = (await j("/api/results/page?limit=2&offset=2")).body;
  assert.deepEqual(next.items.map((r) => r.id), all.slice(2, 4).map((r) => r.id));
  const ids = (await j("/api/results/page?limit=1&ids=1&q=batch")).body;
  assert.equal(ids.ids.length, 5);
  assert.equal(ids.total, 5);
  assert.ok(Array.isArray(ids.review.items) && typeof ids.review.total === "number");
  const untagged = (await j("/api/results/page?untagged=1")).body;
  assert.equal(untagged.total, all.filter((r) => !r.tags?.length).length);
});

test("many changes to one document at once all land (writes take turns)", async () => {
  const id = (await j("/api/results")).body[0].id;
  const tags = Array.from({ length: 12 }, (_, k) => `t${k}`);
  const out = await Promise.all(tags.map((t) => post("/api/results/tags", { ids: [id], add: [t] })));
  assert.ok(out.every((r) => r.status === 200));
  const rec = (await j(`/api/results/${id}`)).body;
  for (const t of tags) assert.ok(rec.tags.includes(t), `${t} kept`);
  assert.ok(!readdirSync(join(dataDir, "results")).some((f) => f.endsWith(".tmp")), "no temp files left");
});

test("a record changed outside the server (a script, a restored backup) is noticed", async () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const owner = (await j("/api/me")).body.id;
  writeFileSync(join(dataDir, "results", `${id}.json`), JSON.stringify({ id, owner, filename: "restored.pdf", created: "2026-01-02T00:00:00Z", schema_id: "generic", schema_name: "Generic document", core: {}, data: { note: "restored from backup" } }));
  const list = (await j("/api/results?q=restored")).body;
  assert.deepEqual(list.map((r) => r.id), [id]);
  rmSync(join(dataDir, "results", `${id}.json`));
  assert.equal((await j("/api/results?q=restored")).body.length, 0);
});

test("embedding files of an older version move into the database at startup", async () => {
  const doc = (await j("/api/results?q=letter")).body[0];
  const textFile = join(dataDir, "text", `${doc.id}.json`);
  assert.ok(existsSync(textFile));
  const st = statSync(textFile);
  const vec = Buffer.from(new Float32Array([0.6, 0.8]).buffer).toString("base64");
  await stop();
  writeFileSync(join(dataDir, "text", `${doc.id}.emb.json`), JSON.stringify({ model: "legacy-embed", text_sig: `${st.mtimeMs}:${st.size}`, dims: 2, vectors: [vec] }));
  await start();
  cookie = await signIn(ADMIN.username, ADMIN.password);
  const status = (await post("/api/library/settings", { embeddings: { enabled: true, model: "legacy-embed" } }, "PUT")).body;
  assert.equal(status.embeddings.embedded, 1, JSON.stringify(status.embeddings));
  assert.ok(!existsSync(join(dataDir, "text", `${doc.id}.emb.json`)), "the old file is gone once imported");
  await post("/api/library/settings", { embeddings: { enabled: false } }, "PUT");
});

test("a question about many documents: each matching document is asked on its own, then the answers are combined", async () => {
  const leases = [["lease-a.txt", "Lease for 1 Oak Lane. Pets: one cat is allowed with a deposit of $200."],
    ["lease-b.txt", "Lease for 9 Pine Road. Pets: no pets of any kind are allowed on the premises."],
    ["lease-c.txt", "Lease for 4 Elm Court. Pets: dogs under 20 pounds are allowed."]];
  for (const [name, text] of leases) await finish((await send(name, text)).body.id);
  const q = "What do all my leases say about pets?";
  const scope = { filters: { ids: [] } };
  let one = (await post("/api/library/answer", { question: q, route: "text", ...scope })).body;
  if (one.id) one = await finish(one.id);
  const res = one.result ?? one;
  assert.ok(res.wide.matching >= 3, JSON.stringify(res.wide));
  assert.equal(res.wide.sounds_wide, true);
  const n = mock.calls.length;
  const started = await post("/api/library/answer-each", { question: q, max_documents: 3 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const done = await finish(started.body.id);
  const out = done.result;
  assert.equal(out.asked, 3);
  assert.deepEqual(out.documents.map((d) => d.filename).sort(), ["lease-a.txt", "lease-b.txt", "lease-c.txt"]);
  assert.deepEqual(mock.calls.slice(n).map((c) => c.name), ["document_answer", "document_answer", "document_answer", "combined_answer"], "one call per document, then one to combine");
  assert.ok(out.documents.every((d) => d.passages.length >= 1 && d.passages.every((p) => p.doc_id === d.doc_id)), "each document is answered from its own passages only");
  assert.equal(out.found, out.documents.filter((d) => d.found).length);
  if (out.found > 1) assert.match(out.answer, /\[\d\]/, "the overall answer cites documents by number");
  assert.equal((await post("/api/library/answer-each", { question: "x" })).status, 400);
});
