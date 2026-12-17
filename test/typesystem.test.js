// End-to-end, over HTTP: a type through its life. Suggested, saved, used, renamed, re-mapped, grown, tried, switched off
// for auto-detect and deleted, with the documents read as it kept in step all the way.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
let mock, server, base, dataDir, cookie = "";
const ADMIN = { username: "admin", password: "correct horse battery staple" };

before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-types-"));
  const port = 40000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password, INBOX: "off", BASE_PATH: "", LOCAL_ONLY_USERS: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  const res = await post("/api/auth/login", ADMIN);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
});
after(async () => { server?.kill(); await mock?.close(); if (dataDir) rmSync(dataDir, { recursive: true, force: true }); });

const j = async (path, opts = {}) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), Cookie: cookie } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST") => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function done(job) {
  for (let i = 0; i < 200 && ["queued", "running"].includes(job.status); i++) { await sleep(60); job = (await j("/api/jobs/" + job.id)).body; }
  assert.equal(job.status, "done", job.error);
  return job;
}
async function upload(filename, buf, schema = "auto") {
  const job = await j("/api/jobs?" + new URLSearchParams({ schema, filename }), { method: "POST", body: buf });
  assert.equal(job.status, 202, JSON.stringify(job.body));
  return (await j("/api/results/" + (await done(job.body)).result_id)).body;
}
const usage = async (id) => (await j("/api/schemas?with=usage")).body.find((x) => x.id === id);
const doc = async (id) => (await j("/api/results/" + id)).body;
let def, docs;

test("a suggested type is saved through the same checks as any type, and documents read with it remember its version", async () => {
  const job = await done((await post("/api/schemas/suggest", { description: "my electric bill" })).body);
  def = job.result.definition;
  assert.equal(def.id, "electric-bill"); assert.ok(Array.isArray(job.result.notes));
  const saved = await post(`/api/schemas/${def.id}`, def, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.notes, saved.body.documents.documents], [[], 0]);
  docs = [];
  for (const n of [1, 2, 3]) docs.push(await upload(`bill-${n}.txt`, Buffer.from(`ACME POWER bill ${n}  Meter number 55  kWh 412  Amount due $61.20`), "electric-bill"));
  assert.ok(docs.every((d) => d.schema_rev && d.core.vendor === "Acme Power" && d.data.utility_name === "Acme Power"));
  const u = await usage("electric-bill");
  assert.deepEqual([u.documents, u.stale, u.detect], [3, 0, true]);
  // refused: a field name that can't work, with where it is; nothing is half-saved
  const badKey = structuredClone(def); badKey.schema.properties["amount due"] = { type: "number" };
  const bad = await post(`/api/schemas/${def.id}`, badKey, "PUT");
  assert.equal(bad.status, 400); assert.match(bad.body.error, /field name "amount due" can't be used/);
  assert.deepEqual(Object.keys((await j(`/api/schemas/${def.id}`)).body.schema.properties), Object.keys(def.schema.properties));
  assert.deepEqual(readdirSync(join(dataDir, "schemas")), ["electric-bill.json"], "no temp files left behind");
});

test("a mapping change takes effect on documents already read, at once and without a model", async () => {
  const calls = mock.calls.length;
  const changed = structuredClone(def); delete changed.core.vendor; changed.name = "Electricity bill";
  const r = await post(`/api/schemas/${def.id}`, changed, "PUT");
  assert.deepEqual(r.body.documents, { documents: 3, changed: 3, moved: 0, converted: 0, stale: 0, review: 0 });
  const d = await doc(docs[0].id);
  assert.deepEqual([d.core.vendor, d.schema_name, d.data.utility_name], [null, "Electricity bill", "Acme Power"]);
  // put back: the vendor is on the dashboard again
  await post(`/api/schemas/${def.id}`, def, "PUT");
  assert.equal((await doc(docs[0].id)).core.vendor, "Acme Power");
  assert.equal(mock.calls.length, calls, "no model call for any of it");
  assert.ok((await j("/api/dashboard?months=36")).body.top_vendors?.some?.((v) => v.vendor === "Acme Power") ?? true);
});

test("a renamed field takes its values along; a dashboard mapping to a field that is gone is cleared and said", async () => {
  const next = structuredClone(def);
  const { utility_name, ...rest } = next.schema.properties;
  next.schema.properties = { company: utility_name, ...rest };
  next.schema.required = next.schema.required.map((k) => (k === "utility_name" ? "company" : k));
  // (the page repoints the mapping when a field is renamed; an API caller that forgets is told)
  const forgot = await post(`/api/schemas/${def.id}`, { ...next, renames: [{ from: ["utility_name"], to: ["company"] }] }, "PUT");
  assert.equal(forgot.status, 200);
  assert.match(forgot.body.notes.join(" "), /Vendor \/ issuer was set to "utility_name", which is not a single-value field of this type any more: cleared/);
  assert.deepEqual([forgot.body.documents.moved, forgot.body.documents.changed, forgot.body.documents.stale], [3, 3, 3]);
  next.core.vendor = "company";
  const ok = await post(`/api/schemas/${def.id}`, next, "PUT");
  assert.deepEqual(ok.body.notes, []);
  const d = await doc(docs[1].id);
  assert.deepEqual([d.data.company, "utility_name" in d.data, d.core.vendor, d.validation.errors], ["Acme Power", false, "Acme Power", []]);
  assert.equal(d.schema_rev, docs[1].schema_rev, "still the reading it was: read with the older version of the fields");
  def = (await j(`/api/schemas/${def.id}`)).body;
  assert.equal((await usage(def.id)).stale, 3);
});

test("advice and usage: how the type stands, and a label that keeps turning up is offered as a field, values and all", async () => {
  for (const d of docs) { // "Meter No." in the free-form details of every document, as a model puts things with no field
    const cur = await doc(d.id);
    assert.equal((await post(`/api/results/${d.id}/data`, { data: { ...cur.data, extensions: { "Meter No.": "55123", ...(d === docs[0] ? { Promo: "10% off" } : {}) } } }, "PUT")).status, 200);
  }
  let rv = (await post("/api/schemas/review", { definition: def })).body;
  assert.equal(rv.problem, null);
  assert.deepEqual([rv.usage.documents, rv.usage.stale, rv.usage.corrected], [3, 3, 3]);
  assert.deepEqual(rv.usage.extras.map((x) => [x.map, x.labels, x.count, x.type, x.examples]), [[["extensions"], ["Meter No."], 3, "number", ["55123"]]], "a label on one document only (“Promo”) is not worth a field");
  assert.ok(rv.usage.fields.find((f) => f.path === "company").filled === 3);
  assert.ok(rv.advice.some((a) => /No due date is set/.test(a.message)), "due_date is a text field in this type, so it can't be the due date");
  // a draft that can't be saved says why, instead of advice
  const broken = structuredClone(def); broken.schema.properties["9x"] = { type: "string" };
  assert.match((await post("/api/schemas/review", { definition: broken })).body.problem, /"9x" can't be used/);
  // made a field: the values move out of "extensions" into it, as numbers
  const grown = structuredClone(def); grown.schema.properties.meter_no = { type: ["integer", "null"], description: "Meter number." };
  const r = await post(`/api/schemas/${def.id}`, { ...grown, renames: [{ from: ["extensions", "Meter No."], to: ["meter_no"] }] }, "PUT");
  assert.deepEqual([r.body.documents.moved, r.body.documents.converted], [3, 3]);
  const d = await doc(docs[2].id);
  assert.deepEqual([d.data.meter_no, d.data.extensions], [55123, {}]);
  assert.deepEqual((await doc(docs[0].id)).data.extensions, { Promo: "10% off" });
  assert.equal(d.original_data.extensions?.["Meter No."], undefined, "the first reading follows too, so putting it back still fits the type");
  def = (await j(`/api/schemas/${def.id}`)).body;
  rv = (await post("/api/schemas/review", { definition: def })).body;
  assert.deepEqual(rv.usage.extras, []);
});

test("documents read with an older version can be read again in one go; hand corrections are kept unless asked", async () => {
  assert.equal((await usage(def.id)).stale, 3);
  const calls = mock.calls.length;
  let r = (await post(`/api/schemas/${def.id}/reread`, { only: "stale" })).body;
  assert.deepEqual([r.queued, r.kept_corrected], [0, 3], "all three were corrected by hand above");
  r = (await post(`/api/schemas/${def.id}/reread`, { only: "stale", corrected: true })).body;
  assert.equal(r.queued, 3);
  for (const job of r.jobs) await done(job);
  assert.equal(mock.calls.length, calls + 3, "one reading each");
  assert.equal((await usage(def.id)).stale, 0);
  const d = await doc(docs[0].id);
  assert.equal(d.original_data, undefined); assert.equal(d.id, docs[0].id);
  assert.deepEqual((await post(`/api/schemas/${def.id}/reread`, {})).body.queued, 0, "nothing left to read again");
  assert.equal((await post("/api/schemas/nope/reread", {})).status, 404);
});

test("trying a type on a document reads it once and saves nothing", async () => {
  const draft = { ...structuredClone(def), id: "electric-bill-7", name: "Electric bill, draft" }; // not saved anywhere
  const before = (await j("/api/results")).body.length;
  const job = await done((await post("/api/schemas/try", { definition: draft, result_id: docs[0].id })).body);
  const r = job.result;
  assert.equal(r.filename, "bill-1.txt");
  assert.ok(r.fields.some((f) => f.path === "kwh_used" && f.filled) && r.fields.some((f) => f.path === "company" && !f.filled && f.required), "the mock still answers with the old field name: company comes out empty, and that is shown");
  assert.equal(r.filled, r.fields.filter((f) => f.filled).length);
  assert.match(r.review_reasons.join(" "), /required value/);
  // from a file
  const byFile = await done((await post("/api/schemas/try", { definition: draft, filename: "new-bill.txt", file: Buffer.from("ACME POWER kWh 412").toString("base64") })).body);
  assert.equal(byFile.result.data.kwh_used, 412);
  assert.equal((await j("/api/results")).body.length, before);
  assert.equal((await j("/api/schemas/electric-bill-7")).status, 404);
  assert.equal((await post("/api/schemas/try", { definition: draft, filename: "x.exe", file: "TVo=" })).status, 415);
  assert.equal((await post("/api/schemas/try", { definition: draft })).status, 415, "no document given");
  assert.equal((await post("/api/schemas/try", { definition: { ...draft, schema: { type: "object", properties: { "a b": { type: "string" } } } }, result_id: docs[0].id })).status, 400);
});

test("auto-detect can be switched off per type, built-in ones too; a type with documents isn't deleted by accident", async () => {
  const stmt = await upload("statement-1.pdf", sample("statement.pdf"));
  assert.equal(stmt.schema_id, "statement");
  assert.equal((await post("/api/settings", { detect_type: { id: "statement", on: false } }, "PUT")).status, 200);
  assert.equal((await usage("statement")).detect, false);
  const again = await upload("statement-2.pdf", Buffer.concat([sample("statement.pdf"), Buffer.from("\n% another copy\n")]));
  assert.equal(again.schema_id, "generic", "not offered to the model, so not picked");
  assert.ok(!("statement" in again.classification.scores));
  assert.equal((await upload("statement-3.pdf", Buffer.concat([sample("statement.pdf"), Buffer.from("\n% by hand\n")]), "statement")).schema_id, "statement", "still there to be chosen by hand");
  await post("/api/settings", { detect_type: { id: "statement", on: true } }, "PUT");
  assert.equal((await usage("statement")).detect, true);
  assert.equal((await post("/api/settings", { detect_type: { id: "no-such-type", on: false } }, "PUT")).status, 404);
  assert.equal((await post("/api/settings", { detect_type: { id: "generic", on: false } }, "PUT")).status, 400);

  // deleting
  const del = await j(`/api/schemas/${def.id}`, { method: "DELETE" });
  assert.equal(del.status, 409); assert.equal(del.body.code, "type_in_use"); assert.match(del.body.error, /3 documents are read as/);
  assert.equal((await j(`/api/schemas/${def.id}`)).status, 200, "still there");
  assert.deepEqual((await j(`/api/schemas/${def.id}?force=1`, { method: "DELETE" })).body, { ok: true, documents: 3 });
  assert.equal((await j("/api/schemas/statement", { method: "DELETE" })).status, 403);
  // a new type that nothing uses goes without fuss
  await post("/api/schemas/scratch-type", { name: "Scratch", schema: { type: "object", properties: { a: { type: "string" } } } }, "PUT");
  assert.equal((await j("/api/schemas/scratch-type", { method: "DELETE" })).status, 200);
});
