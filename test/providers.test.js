// Each account connects its own AI provider (OpenAI or Anthropic) with its own API key. Real server process, stand-ins for
// both providers' APIs (test/helpers/mock-llm.js), and no server-wide model (LLM_URL unset), the way this branch ships.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm, startMockAnthropic, CANNED } from "./helpers/mock-llm.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
const OPENAI_KEY = "sk-test-openai-0123456789abcdef", ANTHROPIC_KEY = "sk-ant-test-0123456789abcdefWXYZ";
const ADMIN = { username: "admin", password: "correct horse battery staple" };
let openai, anthropic, server, base, dataDir, admin = "";

before(async () => {
  openai = await startMockLlm({ apiKey: OPENAI_KEY, models: ["gpt-5", "gpt-5-mini", "text-embedding-3-large", "gpt-realtime"] });
  anthropic = await startMockAnthropic({ apiKey: ANTHROPIC_KEY });
  dataDir = mkdtempSync(join(tmpdir(), "dogear-providers-"));
  const port = 39000 + Math.floor(Math.random() * 1000);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: "", CONNECTION_SECRET: "",
      OPENAI_BASE_URL: openai.url, ANTHROPIC_BASE_URL: anthropic.url, OCR: "0",
      ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  admin = await signIn(ADMIN.username, ADMIN.password);
});
after(async () => {
  server?.kill();
  await openai?.close(); await anthropic?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const j = async (path, opts = {}, as = admin) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = admin) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
async function signIn(username, password) {
  const res = await post("/api/auth/login", { username, password }, "POST", "");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return cookieOf(res);
}
async function uploadJob(filename, buf, as = admin) {
  const q = new URLSearchParams({ schema: "auto", filename });
  let job = (await j("/api/jobs?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf }, as)).body;
  for (let i = 0; i < 150 && ["queued", "running"].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 100));
    job = (await j("/api/jobs/" + job.id, {}, as)).body;
  }
  return job;
}
async function upload(filename, buf, as = admin) {
  const job = await uploadJob(filename, buf, as);
  assert.equal(job.status, "done", job.error);
  return (await j("/api/results/" + job.result_id, {}, as)).body;
}

test("no provider connected: the app says so, and reading a document asks for one", async () => {
  const hh = (await j("/api/health")).body;
  assert.equal(hh.ok, false);
  assert.equal(hh.needs_connection, true);
  assert.equal((await j("/api/connection")).body.connection, null);
  const job = await uploadJob("invoice.pdf", sample("invoice.pdf"));
  assert.equal(job.status, "done", "the document is kept all the same");
  assert.match(job.unread, /Choose an AI provider/);
  const rec = (await j("/api/results/" + job.result_id)).body;
  assert.deepEqual([rec.schema_id, rec.classification.method, rec.unread.retry], ["text-only", "none", false], "waiting for a provider, not retried for nothing");
  assert.equal((await j("/api/results/" + job.result_id, { method: "DELETE" })).status, 200);
});

test("a key is checked with the provider before it is stored, and never comes back to the browser", async () => {
  const providers = (await j("/api/connection")).body.providers.map((p) => p.id).sort();
  assert.deepEqual(providers, ["anthropic", "lmstudio", "openai"]);
  // wrong key: refused by the provider, nothing stored
  const bad = await post("/api/connection", { provider: "anthropic", model: "claude-opus-5-5", api_key: "sk-ant-wrong-000000000000000000" }, "PUT");
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /rejected the API key/);
  assert.equal((await j("/api/connection")).body.connection, null);
  assert.equal((await post("/api/connection", { provider: "anthropic", model: "claude-opus-5-5", api_key: "short" }, "PUT")).status, 400);
  assert.equal((await post("/api/connection", { provider: "azure", model: "x", api_key: ANTHROPIC_KEY }, "PUT")).status, 400);
  // a model this key can't use
  const noModel = await post("/api/connection", { provider: "anthropic", model: "claude-imaginary-9", api_key: ANTHROPIC_KEY }, "PUT");
  assert.equal(noModel.status, 400);
  assert.match(noModel.body.error, /can't use the model/);
  // listing models with a typed key
  const listed = await post("/api/connection/models", { provider: "anthropic", api_key: ANTHROPIC_KEY });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.models.map((m) => m.id), ["claude-opus-5-5", "claude-haiku-5-5"]);
  assert.equal(listed.body.default_model, "claude-haiku-5-5", "the low-cost model is preselected");
  assert.equal((await j("/api/connection")).body.providers.find((p) => p.id === "anthropic").default_model, "claude-haiku-5-5");

  const saved = await post("/api/connection", { provider: "anthropic", model: "claude-opus-5-5", api_key: ANTHROPIC_KEY }, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(Object.keys(saved.body.connection).sort(), ["key_hint", "model", "provider", "provider_label", "updated"]);
  assert.equal(saved.body.connection.key_hint, "WXYZ");
  const got = (await j("/api/connection")).body;
  assert.ok(!JSON.stringify(got).includes(ANTHROPIC_KEY), "the key never comes back");
  const hh = (await j("/api/health")).body;
  assert.equal(hh.ok, true);
  assert.equal(hh.configured_model, "claude-opus-5-5");
  assert.equal(hh.provider, "anthropic");

  // at rest: encrypted, owner-only files
  const dir = join(dataDir, "connections"), files = readdirSync(dir);
  assert.equal(files.length, 1);
  const stored = readFileSync(join(dir, files[0]), "utf8");
  assert.ok(!stored.includes(ANTHROPIC_KEY) && !stored.includes(ANTHROPIC_KEY.slice(4, -4)), "the key is not stored in the clear");
  assert.equal(statSync(join(dir, files[0])).mode & 0o077, 0, "connection file is owner-only");
  assert.equal(statSync(join(dataDir, "secret.key")).mode & 0o077, 0, "the server secret is owner-only");
});

test("Anthropic reads a document: structured output where the schema allows, the schema in the instructions where it is too big", async () => {
  anthropic.calls.length = 0;
  const r = await upload("invoice.pdf", sample("invoice.pdf"));
  assert.equal(r.schema_id, "invoice");
  assert.equal(r.data.invoice_number, CANNED.invoice.invoice_number);
  assert.equal(r.data.totals.total_amount, CANNED.invoice.totals.total_amount);
  assert.deepEqual(r.validation.errors, []);
  const [classify, extract] = anthropic.calls;
  assert.equal(classify.structured, true, "classification is small enough for structured output");
  assert.equal(extract.structured, false, "a document type's schema is past the 16-union limit: sent in the instructions");
  assert.match(extract.body.system, /JSON Schema/);
  for (const c of anthropic.calls) {
    assert.equal(c.model, "claude-opus-5-5");
    assert.equal(c.fallbacks, "default", "refusal fallback is on for models that can decline");
    assert.match(c.beta, /server-side-fallback-2026-07-01/);
    assert.ok(!("temperature" in c.body));
  }
  for (const c of anthropic.calls) assert.ok(c.body.max_tokens === 32000 && !c.body.thinking && !c.body.output_config?.effort, "reading: full room, model's own thinking");
  // a summary, by hand: recorded with the model that wrote it; Opus can't turn thinking off, so it thinks at low effort
  const n = anthropic.calls.length;
  const job = (await post(`/api/results/${r.id}/summary`)).body;
  let s = null;
  for (let i = 0; i < 100 && !s; i++) { await new Promise((res) => setTimeout(res, 100)); s = (await j(`/api/results/${r.id}`)).body.summary; }
  assert.ok(job.id && s, "summarized");
  assert.equal(s.model, "claude-opus-5-5");
  assert.ok(s.tokens > 0 && s.tokens <= 300, `summary within 300 tokens (${s.tokens})`);
  const sum = anthropic.calls.slice(n);
  assert.equal(sum.length, 1);
  assert.deepEqual([sum[0].body.max_tokens, sum[0].body.output_config?.effort, sum[0].body.thinking], [4000, "low", undefined]);
  assert.match(sum[0].body.system, /must stay under 135 words \(300 tokens\)/);
});

test("changing the model keeps the stored key; changing the provider needs that provider's key", async () => {
  const kept = await post("/api/connection", { provider: "anthropic", model: "claude-haiku-5-5" }, "PUT");
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.connection.key_hint, "WXYZ");
  anthropic.calls.length = 0;
  await upload("receipt.pdf", sample("receipt.pdf"));
  assert.ok(anthropic.calls.length >= 2);
  assert.ok(anthropic.calls.every((c) => c.model === "claude-haiku-5-5" && c.fallbacks === null && c.beta === null), "no fallback parameter for a model without it");
  // a summary on Haiku 5.5: thinking off (it is billed as output), no effort setting
  const last = (await j("/api/results")).body.find((x) => x.filename === "receipt.pdf");
  const before = anthropic.calls.length;
  await post(`/api/results/${last.id}/summary`);
  for (let i = 0; i < 100 && anthropic.calls.length === before; i++) await new Promise((res) => setTimeout(res, 100));
  await new Promise((res) => setTimeout(res, 200));
  const hs = anthropic.calls.slice(before);
  assert.equal(hs.length, 1);
  assert.deepEqual([hs[0].body.thinking, hs[0].body.output_config?.effort, hs[0].body.max_tokens], [{ type: "disabled" }, undefined, 4000]);

  const noKey = await post("/api/connection", { provider: "openai", model: "gpt-5" }, "PUT");
  assert.equal(noKey.status, 400, "an Anthropic key isn't sent to OpenAI");
  const models = await post("/api/connection/models", { provider: "openai", api_key: OPENAI_KEY });
  assert.deepEqual(models.body.models.map((m) => m.id), ["gpt-5-mini", "gpt-5"], "chat models only");
  assert.equal(models.body.default_model, "gpt-5-mini", "the mini model is preselected");
  const saved = await post("/api/connection", { provider: "openai", model: "gpt-5-mini", api_key: OPENAI_KEY }, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  openai.calls.length = 0;
  const r = await upload("statement.pdf", sample("statement.pdf"));
  assert.equal(r.schema_id, "statement");
  assert.ok(openai.calls.length >= 2 && openai.calls.every((c) => c.model === "gpt-5-mini"));
  assert.ok(openai.calls.every((c) => !("temperature" in c.body) && c.body.response_format?.json_schema?.strict === true));
});

test("switching provider keeps each provider's key: back to Anthropic without typing it again", async () => {
  const cx = (await j("/api/connection")).body;
  assert.equal(cx.connection.provider, "openai");
  assert.deepEqual(Object.keys(cx.saved).sort(), ["anthropic", "openai"]);
  assert.deepEqual([cx.saved.anthropic.key_hint, cx.saved.anthropic.model], ["WXYZ", "claude-haiku-5-5"]);
  assert.ok(!JSON.stringify(cx).includes(ANTHROPIC_KEY) && !JSON.stringify(cx).includes(OPENAI_KEY), "no key comes back");
  // the saved key lists the models and is used again on save
  const models = await post("/api/connection/models", { provider: "anthropic" });
  assert.equal(models.status, 200, JSON.stringify(models.body));
  const back = await post("/api/connection", { provider: "anthropic", model: "claude-haiku-5-5" }, "PUT");
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.connection.key_hint, "WXYZ");
  assert.equal(back.body.saved.openai.key_hint, OPENAI_KEY.slice(-4));
  const file = readFileSync(join(dataDir, "connections", readdirSync(join(dataDir, "connections"))[0]), "utf8");
  assert.ok(!file.includes(ANTHROPIC_KEY) && !file.includes(OPENAI_KEY), "both keys encrypted at rest");
  // stopping keeps the keys; forgetting one deletes it
  const stopped = await post("/api/connection", null, "DELETE");
  assert.equal(stopped.body.connection, null);
  assert.deepEqual(Object.keys(stopped.body.saved).sort(), ["anthropic", "openai"]);
  assert.equal((await post("/api/connection", { provider: "openai", model: "gpt-5-mini" }, "PUT")).status, 200, "the OpenAI key was kept");
  const forgot = await post("/api/connection/saved/anthropic", null, "DELETE");
  assert.equal(forgot.status, 200);
  assert.deepEqual([forgot.body.connection.provider, Object.keys(forgot.body.saved)], ["openai", ["openai"]]);
  assert.equal((await post("/api/connection", { provider: "anthropic", model: "claude-haiku-5-5" }, "PUT")).status, 400, "its key is gone");
  assert.equal((await post("/api/connection/saved/azure", null, "DELETE")).status, 404);
  // a file in the old one-provider layout still reads
  const f = join(dataDir, "connections", readdirSync(join(dataDir, "connections"))[0]);
  const cur = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ provider: "openai", ...cur.saved.openai }));
  const old = (await j("/api/connection")).body;
  assert.deepEqual([old.connection.provider, old.connection.key_hint, Object.keys(old.saved)], ["openai", OPENAI_KEY.slice(-4), ["openai"]]);
  // put Anthropic back for the tests that follow
  assert.equal((await post("/api/connection", { provider: "anthropic", model: "claude-opus-5-5", api_key: ANTHROPIC_KEY }, "PUT")).status, 200);
  assert.equal((await post("/api/connection", { provider: "openai", model: "gpt-5-mini" }, "PUT")).status, 200);
});

test("an account can't use another account's key", async () => {
  const made = await post("/api/users", { username: "bea", role: "user" });
  assert.equal(made.status, 201);
  const first = await signIn("bea", made.body.password);
  const changed = await post("/api/auth/password", { current_password: made.body.password, new_password: "violet tram umbrella sixty" }, "POST", first);
  assert.equal(changed.status, 200);
  const bea = cookieOf(changed) || first;
  assert.equal((await j("/api/connection", {}, bea)).body.connection, null);
  assert.equal((await j("/api/health", {}, bea)).body.needs_connection, true);
  const job = await uploadJob("invoice.pdf", sample("invoice.pdf"), bea);
  assert.match(job.unread, /Choose an AI provider/);
  // the stored key isn't offered to her either
  assert.equal((await post("/api/connection/models", { provider: "openai" }, "POST", bea)).status, 400);
  // deleting an account deletes its connection
  await post("/api/connection", { provider: "anthropic", model: "claude-opus-5-5", api_key: ANTHROPIC_KEY }, "PUT", bea);
  assert.equal(readdirSync(join(dataDir, "connections")).length, 2);
  const id = made.body.user.id;
  assert.equal((await j(`/api/users/${id}`, { method: "DELETE" })).status, 200);
  assert.equal(readdirSync(join(dataDir, "connections")).length, 1);
});

test("LM Studio: each account sets its own server address and model; an optional token is kept encrypted", async () => {
  const lm = await startMockLlm({ models: ["google/gemma-4-e2b", "qwen3-8b", "text-embedding-nomic-embed-text-v1.5"] });
  const locked = await startMockLlm({ apiKey: "lm-studio-token-123", models: ["qwen3-8b"] });
  const port = new URL(lm.url).port;
  try {
    const cx = (await j("/api/connection")).body;
    const lmInfo = cx.providers.find((p) => p.id === "lmstudio");
    assert.deepEqual([lmInfo.label, lmInfo.key, lmInfo.default_base_url], ["LM Studio (local)", "optional", "http://localhost:1234/v1"]);
    assert.equal(cx.server_default, null, "this server has no default (LLM_URL is empty)");

    // the address as people type it; embedding models are left out; the server's usual model is preselected
    const listed = await post("/api/connection/models", { provider: "lmstudio", base_url: `127.0.0.1:${port}` });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.models.map((m) => m.id), ["google/gemma-4-e2b", "qwen3-8b"]);
    assert.equal(listed.body.default_model, "google/gemma-4-e2b");
    // bad addresses: refused with a reason, nothing stored
    const down = await post("/api/connection/models", { provider: "lmstudio", base_url: "http://127.0.0.1:9" });
    assert.equal(down.status, 400); assert.match(down.body.error, /Cannot reach LM Studio at http:\/\/127\.0\.0\.1:9\/v1/);
    for (const bad of ["ftp://x", "http://user:pw@127.0.0.1:1234", ""]) assert.equal((await post("/api/connection/models", { provider: "lmstudio", base_url: bad })).status, 400, bad);
    assert.equal((await post("/api/connection", { provider: "lmstudio", model: "llama-imaginary", base_url: lm.url }, "PUT")).status, 400, "a model the server doesn't have");

    const saved = await post("/api/connection", { provider: "lmstudio", model: "qwen3-8b", base_url: `http://127.0.0.1:${port}/` }, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.connection.provider, saved.body.connection.model, saved.body.connection.base_url, saved.body.connection.key_hint],
      ["lmstudio", "qwen3-8b", `http://127.0.0.1:${port}/v1`, null]);
    const hh = (await j("/api/health")).body;
    assert.deepEqual([hh.ok, hh.provider, hh.provider_label, hh.configured_model], [true, "lmstudio", "LM Studio (local)", "qwen3-8b"]);

    // documents now go to this account's LM Studio, with its model, temperature 0 and a strict schema
    openai.calls.length = 0; anthropic.calls.length = 0;
    const rec = await upload("lm-invoice.pdf", sample("invoice.pdf"));
    assert.equal(rec.schema_id, "invoice");
    assert.ok(lm.calls.length >= 2 && lm.calls.every((c) => c.model === "qwen3-8b" && c.body.temperature === 0 && c.body.response_format.json_schema.strict === true));
    assert.equal(openai.calls.length + anthropic.calls.length, 0, "nothing went to the cloud providers");

    // a server with authentication: the token is needed, checked, stored encrypted and never shown
    assert.match((await post("/api/connection/models", { provider: "lmstudio", base_url: locked.url })).body.error, /wants an API token/);
    const withToken = await post("/api/connection", { provider: "lmstudio", model: "qwen3-8b", base_url: locked.url, api_key: "lm-studio-token-123" }, "PUT");
    assert.equal(withToken.status, 200, JSON.stringify(withToken.body));
    assert.equal(withToken.body.connection.key_hint, "-123");
    const file = readFileSync(join(dataDir, "connections", readdirSync(join(dataDir, "connections")).find((f) => f.endsWith(".json"))), "utf8");
    assert.ok(!file.includes("lm-studio-token-123"), "the token is encrypted at rest");
    locked.calls.length = 0;
    await upload("lm-locked.pdf", sample("receipt.pdf"));
    assert.ok(locked.calls.length >= 2, "read through the server with the token");
    // keeping the token when only the model is saved again; dropping it on request
    assert.equal((await post("/api/connection", { provider: "lmstudio", model: "qwen3-8b", base_url: locked.url }, "PUT")).body.connection.key_hint, "-123");
    const cleared = await post("/api/connection", { provider: "lmstudio", model: "qwen3-8b", base_url: lm.url, clear_key: true }, "PUT");
    assert.equal(cleared.body.connection.key_hint, null);
    // when it stops answering, the status says so
    await lm.close();
    const off = (await j("/api/health")).body;
    assert.deepEqual([off.ok, off.provider], [false, "lmstudio"]);
  } finally {
    await locked.close();
  }
});

test("a server default (LLM_URL) reads documents for accounts that haven't chosen", async () => {
  const lm = await startMockLlm();
  const dir = mkdtempSync(join(tmpdir(), "dogear-default-"));
  const p2 = 39000 + Math.floor(Math.random() * 1000);
  const srv = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(p2), DATA_DIR: dir, LLM_URL: lm.url, LLM_MODEL: "mock-model", OCR: "0", ADMIN_USERNAME: "admin", ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((resolve, reject) => { srv.stdout.on("data", (d) => String(d).includes("http://") && resolve()); srv.on("exit", (c) => reject(new Error(`server exited early (${c})`))); });
    const b2 = `http://localhost:${p2}`;
    const login = await fetch(b2 + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: ADMIN.password }) });
    const c2 = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const get = async (path) => (await fetch(b2 + path, { headers: { Cookie: c2 } })).json();
    const cx = await get("/api/connection");
    assert.deepEqual(cx.server_default, { provider: "lmstudio", label: "LM Studio", base_url: lm.url, model: "mock-model" });
    assert.equal(cx.providers.find((p) => p.id === "lmstudio").default_base_url, lm.url);
    const hh = await get("/api/health");
    assert.deepEqual([hh.ok, hh.server_default, hh.provider_label, hh.configured_model], [true, true, "LM Studio", "mock-model"]);
    let job = await (await fetch(b2 + "/api/jobs?schema=auto&filename=invoice.pdf", { method: "POST", headers: { Cookie: c2, "Content-Type": "application/octet-stream" }, body: sample("invoice.pdf") })).json();
    for (let i = 0; i < 150 && ["queued", "running"].includes(job.status); i++) { await new Promise((r) => setTimeout(r, 100)); job = await get("/api/jobs/" + job.id); }
    assert.equal(job.status, "done", job.error);
    assert.ok(lm.calls.length >= 2 && lm.calls.every((c) => c.model === "mock-model"));
  } finally {
    srv.kill(); await lm.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("removing the key disconnects the account", async () => {
  assert.equal((await post("/api/connection", null, "DELETE")).status, 200);
  assert.equal((await j("/api/connection")).body.connection, null);
  assert.equal((await j("/api/health")).body.needs_connection, true);
});

test("helpers: schema complexity, answers wrapped in prose, images for Anthropic", async () => {
  process.env.DATA_DIR ??= dataDir; // lib/paths.js creates its folders on import
  const { schemaComplexity, parseJsonAnswer, toAnthropicContent, defaultModel } = await import("../lib/llm.js");
  const ids = (...l) => l.map((id) => ({ id, name: id }));
  assert.equal(defaultModel("anthropic", ids("claude-opus-5-5", "claude-haiku-5-5")), "claude-haiku-5-5");
  assert.equal(defaultModel("openai", ids("o4-mini", "gpt-5.1-mini-2026-01-01", "gpt-5.1-mini", "gpt-5.1-nano", "gpt-5.1", "gpt-5-mini")), "gpt-5.1-mini", "newest GPT mini alias, not nano or a snapshot");
  assert.equal(defaultModel("openai", ids("gpt-5", "o4-mini")), "o4-mini");
  assert.equal(defaultModel("openai", ids("gpt-5")), "gpt-5");
  assert.equal(defaultModel("openai", []), null);
  assert.deepEqual(schemaComplexity({ type: "object", required: ["a"], properties: { a: { type: ["string", "null"] }, b: { type: "array", items: { type: "object", required: [], properties: { c: { type: ["number", "null"] } } } } } }), { unions: 2, optional: 2 });
  assert.deepEqual(parseJsonAnswer('Sure.\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonAnswer('The result is {"a":{"b":2}} as requested.'), { a: { b: 2 } });
  assert.throws(() => parseJsonAnswer("no json here"), /invalid JSON/);
  assert.deepEqual(toAnthropicContent([{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }]),
    [{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }]);
});
