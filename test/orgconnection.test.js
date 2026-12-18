// The organization's AI connection: an admin sets one up, and each account may choose it under Settings › AI provider.
// Accounts that choose it have their documents read with it, see the provider and model but never the key or an LM Studio
// address, and must allow sending passages to it on its own. Real server, stand-ins for the providers, no LLM_URL.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm, startMockAnthropic, CANNED } from "./helpers/mock-llm.js";
import { startServer, stopServer, removeDir } from "./helpers/server.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
const ORG_KEY = "sk-ant-test-org-0123456789abcdQRST", OWN_KEY = "sk-test-own-openai-0123456789abcdef", LM_TOKEN = "lm-token-org-123456";
const ADMIN = { username: "chief", password: "correct horse battery staple" };
let anthropic, openai, lmstudio, server, base, dataDir, admin = "", jamie = "", sam = "";

before(async () => {
  anthropic = await startMockAnthropic({ apiKey: ORG_KEY });
  openai = await startMockLlm({ apiKey: OWN_KEY, models: ["gpt-5-mini"] });
  lmstudio = await startMockLlm({ apiKey: LM_TOKEN, models: ["mock-model"] });
  dataDir = mkdtempSync(join(tmpdir(), "dogear-org-"));
  const port = 35000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = await startServer({ PORT: String(port), DATA_DIR: dataDir, LLM_URL: "", CONNECTION_SECRET: "", OCR: "0", INBOX: "off",
    OPENAI_BASE_URL: openai.url, ANTHROPIC_BASE_URL: anthropic.url, ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password });
  admin = await signIn(ADMIN.username, ADMIN.password);
  for (const [name, pw] of [["jamie.rivera", "jamie's long password"], ["sam.acme", "sam's long password here"]]) {
    assert.equal((await post("/api/users", { username: name, password: pw })).status, 201);
    const c = await signIn(name, pw);
    await post("/api/auth/password", { current_password: pw, new_password: `${pw}, changed` }, "POST", c);
  }
  jamie = await signIn("jamie.rivera", "jamie's long password, changed");
  sam = await signIn("sam.acme", "sam's long password here, changed");
});
after(async () => {
  await stopServer(server);
  await anthropic?.close(); await openai?.close(); await lmstudio?.close();
  removeDir(dataDir);
});

const j = async (path, opts = {}, as = admin) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = admin) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
async function signIn(username, password) {
  const res = await post("/api/auth/login", { username, password }, "POST", "");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}
async function uploadJob(filename, buf, as, more = {}) {
  let job = (await j("/api/jobs?" + new URLSearchParams({ schema: "auto", filename, ...more }), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf }, as)).body;
  for (let i = 0; i < 150 && ["queued", "running"].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 100));
    job = (await j("/api/jobs/" + job.id, {}, as)).body;
  }
  return job;
}
const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };

test("only admins set it up; never with an API token; nobody can choose it before there is one", async () => {
  for (const [m, body] of [["GET"], ["PUT", { provider: "anthropic", model: "claude-haiku-5-5", api_key: ORG_KEY }], ["DELETE"]]) {
    const r = body ? await post("/api/org-connection", body, m, jamie) : await j("/api/org-connection", { method: m }, jamie);
    assert.equal(r.status, 403, `${m} as a regular account`);
  }
  assert.equal((await post("/api/org-connection/models", { provider: "anthropic", api_key: ORG_KEY }, "POST", jamie)).status, 403);
  const token = (await post("/api/tokens", { name: "script", scope: "full" })).body.token;
  assert.equal((await j("/api/org-connection", { headers: { Authorization: `Bearer ${token}` } }, "")).status, 403, "not with a token");

  const cx = (await j("/api/connection", {}, jamie)).body;
  assert.equal(cx.org, null);
  const r = await post("/api/connection", { provider: "org" }, "PUT", jamie);
  assert.deepEqual([r.status, r.body.code], [409, "no_org_connection"]);
});

test("an admin shares Anthropic: accounts see the provider and model, never the key", async () => {
  // a document added before: waits for a provider
  const early = await uploadJob("invoice.pdf", sample("invoice.pdf"), jamie);
  assert.match(early.unread ?? "", /Choose an AI provider/);

  const bad = await post("/api/org-connection", { provider: "anthropic", model: "claude-haiku-5-5", api_key: "sk-ant-wrong-000000000000000000" }, "PUT");
  assert.equal(bad.status, 400, "checked with the provider before it is stored");
  const saved = await post("/api/org-connection", { provider: "anthropic", model: "claude-haiku-5-5", api_key: ORG_KEY }, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.connection.provider, saved.body.connection.key_hint, saved.body.used_by], ["anthropic", "QRST", 0]);
  assert.equal((await j("/api/connection")).body.connection, null, "the admin's own setting is separate");

  for (const as of [jamie, sam]) {
    const cx = (await j("/api/connection", {}, as)).body;
    assert.deepEqual(cx.org, { provider: "anthropic", provider_label: "Anthropic (Claude)", model: "claude-haiku-5-5" });
    assert.equal(cx.connection, null, "offered, not chosen for them");
    assert.ok(!JSON.stringify(cx).includes(ORG_KEY) && !JSON.stringify(cx).includes("QRST"), "no key, no hint");
  }
  const stored = readFileSync(join(dataDir, "connections", "org.json"), "utf8");
  assert.ok(!stored.includes(ORG_KEY), "encrypted at rest");

  // Jamie chooses it; Sam doesn't
  anthropic.calls.length = 0;
  const chose = await post("/api/connection", { provider: "org" }, "PUT", jamie);
  assert.equal(chose.status, 200, JSON.stringify(chose.body));
  assert.deepEqual(chose.body.connection, { provider: "org", provider_label: "Shared by your organization", model: "claude-haiku-5-5", org: { provider: "anthropic", provider_label: "Anthropic (Claude)", model: "claude-haiku-5-5" } });
  const hh = (await j("/api/health", {}, jamie)).body;
  assert.deepEqual([hh.ok, hh.provider, hh.configured_model, hh.shared], [true, "anthropic", "claude-haiku-5-5", true]);
  assert.equal((await j("/api/health", {}, sam)).body.needs_connection, true, "Sam still has none");
  assert.equal((await j("/api/org-connection")).body.used_by, 1);

  // the document that waited is read now, and a new one is read at once, with the organization's model
  const read = await waitFor(async () => { const r = (await j(`/api/results/${early.result_id}`, {}, jamie)).body; return r.unread ? null : r; });
  assert.ok(read, "the waiting document was read after choosing");
  const job = await uploadJob("invoice.pdf", sample("invoice.pdf"), jamie);
  assert.equal(job.status, "done", job.error);
  const r = (await j(`/api/results/${job.result_id}`, {}, jamie)).body;
  assert.equal(r.data.invoice_number, CANNED.invoice.invoice_number);
  assert.ok(anthropic.calls.length > 0 && anthropic.calls.every((c) => c.model === "claude-haiku-5-5"));

  // a document kept away from AI still reaches no model
  const n = anthropic.calls.length;
  const kept = await uploadJob("note.txt", Buffer.from("Meridian Bank PIN reminder: never written down."), jamie, { ai: "off" });
  assert.equal(kept.status, "done");
  assert.equal(anthropic.calls.length, n);
});

test("sending passages to the shared connection needs its own permission", async () => {
  // Jamie had allowed passages to Anthropic with their own key once: that doesn't count for the organization's key
  await post("/api/library/settings", { consent: "allow" }, "PUT", jamie);
  let st = (await j("/api/library/status", {}, jamie)).body;
  assert.deepEqual([st.target.shared, st.target.provider, st.allowed, st.settings.consent_provider], [true, "anthropic", true, "org:anthropic"]);
  assert.match(st.target.label, /shared by your organization/);

  // their own key (OpenAI): asked again; the organization's stays saved as a choice, their key stays saved too
  const own = await post("/api/connection", { provider: "openai", model: "gpt-5-mini", api_key: OWN_KEY }, "PUT", jamie);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  st = (await j("/api/library/status", {}, jamie)).body;
  assert.deepEqual([st.target.shared, st.allowed], [undefined, false], "a new provider is asked again");
  assert.equal((await post("/api/connection", { provider: "org" }, "PUT", jamie)).status, 200);
  assert.ok((await j("/api/connection", {}, jamie)).body.saved.openai, "their own key is kept for switching back");
  assert.equal((await post("/api/connection", { provider: "openai", model: "gpt-5-mini" }, "PUT", jamie)).status, 200, "back to their own, no key typed again");
  assert.equal((await post("/api/connection", { provider: "org" }, "PUT", jamie)).status, 200);
});

test("a shared LM Studio: accounts never learn its address or token", async () => {
  const saved = await post("/api/org-connection", { provider: "lmstudio", model: "mock-model", base_url: lmstudio.url, api_key: LM_TOKEN }, "PUT");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.used_by, 1);
  const where = new URL(lmstudio.url).host;
  for (const path of ["/api/connection", "/api/health", "/api/library/status", "/api/me"]) {
    const body = JSON.stringify((await j(path, {}, jamie)).body);
    assert.ok(!body.includes(where) && !body.includes(LM_TOKEN), `${path} doesn't say where it is`);
  }
  assert.equal((await j("/api/health", {}, jamie)).body.ok, true, "and it answers");
  assert.ok(JSON.stringify((await j("/api/org-connection")).body).includes(where), "the admin sees it");
  const job = await uploadJob("receipt.txt", Buffer.from("Blue Door Bistro\nBurger 14.50\nTotal 37.12"), jamie);
  assert.equal(job.status, "done", job.error);
  assert.ok(lmstudio.calls.some((c) => c.model === "mock-model"), "read by the shared LM Studio");
});

test("when an admin stops sharing, the accounts that used it are told, and nothing else changes", async () => {
  const stop = await j("/api/org-connection", { method: "DELETE" });
  assert.deepEqual([stop.status, stop.body.connection, stop.body.used_by], [200, null, 1]);
  const cx = (await j("/api/connection", {}, jamie)).body;
  assert.deepEqual([cx.org, cx.connection.provider, cx.connection.org], [null, "org", null], "still chosen, but gone");
  assert.equal((await j("/api/health", {}, jamie)).body.needs_connection, true);
  assert.ok(cx.saved.openai, "their own key is still there");
  assert.equal((await post("/api/connection", { provider: "org" }, "PUT", jamie)).status, 409);
  // the admin's saved key is kept: sharing again needs no key typed
  const again = await post("/api/org-connection", { provider: "anthropic", model: "claude-haiku-5-5" }, "PUT");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await j("/api/health", {}, jamie)).body.shared, true, "Jamie, who had chosen it, has it back");
});
