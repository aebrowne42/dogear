// End-to-end, over HTTP: document webhooks. A real server process, the mock model, and a local receiver that records
// what it is sent. The receiver is on 127.0.0.1, which only an admin may target (the private-network rule).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { createHmac } from "node:crypto";
import { startMockLlm } from "./helpers/mock-llm.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
let mock, server, base, dataDir, receiver, recvUrl, cookie = "";
const got = []; // [{headers, body, raw}]
let answer = 200;
const ADMIN = { username: "admin", password: "correct horse battery staple" };

before(async () => {
  mock = await startMockLlm();
  receiver = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    got.push({ headers: req.headers, raw, body: JSON.parse(raw) });
    res.writeHead(answer); res.end();
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  recvUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
  dataDir = mkdtempSync(join(tmpdir(), "dogear-hooks-"));
  const port = 39000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", INBOX: "off", WEBHOOK_RETRY_MS: "50,50", NOTIFY_ALLOW_PRIVATE: "",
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
  receiver?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const j = async (path, opts = {}, as = cookie) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as && !as.startsWith("dl_") ? { Cookie: as } : {}), ...(as?.startsWith("dl_") ? { Authorization: `Bearer ${as}` } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = cookie) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
async function signIn(username, password) {
  let res = await post("/api/auth/login", { username, password }, "POST", "");
  let c = (res.headers.get("set-cookie") ?? "").split(";")[0];
  if (res.body.must_change_password) {
    res = await post("/api/auth/password", { current_password: password, new_password: `${password} again` }, "POST", c);
    c = (res.headers.get("set-cookie") ?? "").split(";")[0] || c;
  }
  return c;
}
const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return null; };
async function upload(name, schema = "auto", body = sample(name)) {
  const job = (await j(`/api/jobs?filename=${encodeURIComponent(name)}&schema=${schema}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body })).body;
  for (let i = 0; i < 200; i++) {
    const s = (await j(`/api/jobs/${job.id}`)).body;
    if (s.status === "done") return s.result_id;
    if (s.status === "error") throw new Error(s.error);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("job did not finish");
}

test("an endpoint is added with a secret shown once; bad input is refused", async () => {
  assert.equal((await post("/api/webhooks", { url: "ftp://example.com/x" })).status, 400);
  assert.equal((await post("/api/webhooks", { url: recvUrl, events: ["nonsense"] })).status, 400);
  const made = await post("/api/webhooks", { url: recvUrl, events: ["document.read", "document.flagged"] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.match(made.body.secret, /^whsec_[\w-]{32}$/);
  assert.equal(made.body.hint, made.body.secret.slice(-4));
  const list = (await j("/api/webhooks")).body;
  assert.deepEqual(list.events, ["document.read", "document.flagged"]);
  assert.equal(list.hooks.length, 1);
  assert.equal(list.hooks[0].secret, undefined, "the secret is never listed");
  assert.equal((await post("/api/webhooks", { url: recvUrl })).status, 409, "the same address twice");
});

test("a test delivery is signed with the endpoint's secret", async () => {
  got.length = 0;
  const hook = (await j("/api/webhooks")).body.hooks[0];
  const secret = JSON.parse(readFileSync(join(dataDir, "prefs", `${hook.id && (await j("/api/me")).body.id}.json`), "utf8")).webhooks[0].secret;
  const out = await post(`/api/webhooks/${hook.id}/test`);
  assert.deepEqual(out.body, { ok: true, status: 200 });
  assert.equal(got.length, 1);
  const d = got[0];
  assert.equal(d.headers["x-library-event"], "ping");
  const expected = "sha256=" + createHmac("sha256", secret).update(`${d.headers["x-library-timestamp"]}.${d.raw}`).digest("hex");
  assert.equal(d.headers["x-library-signature"], expected);
  assert.equal((await j("/api/webhooks")).body.hooks[0].last.ok, true, "the outcome is kept for the settings page");
});

test("reading a document sends document.read with what was read; a flagged one also sends document.flagged", async () => {
  got.length = 0;
  const id = await upload("invoice.pdf", "invoice");
  const ev = await waitFor(() => got.find((x) => x.body.event === "document.read" && x.body.document.id === id));
  assert.ok(ev, "document.read arrived");
  assert.equal(ev.body.document.type.id, "invoice");
  assert.equal(ev.body.document.data.invoice_number, "INV-1042");
  assert.equal(ev.body.document.core.total, 1296);
  assert.equal(got.some((x) => x.body.event === "document.flagged" && x.body.document.id === id), false, "a clean invoice isn't flagged");

  got.length = 0;
  const unsure = await upload("order.txt", "auto", Buffer.from("Order #5521  2 x Widget  $20.00   Ship to: 14 Oak St   Total $20.00")); // the mock is deliberately unsure about this one: it goes to Review
  const flagged = await waitFor(() => got.find((x) => x.body.event === "document.flagged" && x.body.document.id === unsure));
  assert.ok(flagged, "document.flagged arrived");
  assert.equal(flagged.body.document.needs_review, true);
  assert.ok(flagged.body.document.review_reasons.length);
});

test("a failing endpoint is retried, then the failure is recorded; a 4xx is not retried", async () => {
  const hook = (await j("/api/webhooks")).body.hooks[0];
  await post(`/api/webhooks/${hook.id}`, { events: ["document.read"] }, "PATCH");
  got.length = 0; answer = 503;
  await upload("receipt.pdf", "receipt");
  assert.ok(await waitFor(() => got.length >= 3), "three tries");
  let last = null;
  for (let i = 0; i < 100 && !(last?.status === 503); i++) { last = (await j("/api/webhooks")).body.hooks[0].last; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(last.ok, false);
  assert.equal(last.status, 503);
  got.length = 0; answer = 410;
  await upload("statement.pdf", "statement");
  await waitFor(() => got.length >= 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(got.length, 1, "the receiver said no: not asked again");
  answer = 200;
});

test("API tokens can't see or change webhooks; other users and private addresses are refused", async () => {
  const tok = (await post("/api/tokens", { name: "full", scope: "full" })).body.token;
  assert.equal((await j("/api/webhooks", {}, tok)).status, 403);
  assert.equal((await post("/api/webhooks", { url: "https://example.com/x" }, "POST", tok)).status, 403);
  // a non-admin may not point a webhook at this machine or the LAN
  const made = await post("/api/users", { username: "bob", role: "user", password: "a long enough password" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const bob = await signIn("bob", "a long enough password");
  const res = await post("/api/webhooks", { url: recvUrl }, "POST", bob);
  assert.equal(res.status, 400);
  assert.match(res.body.error, /private network/);
  assert.equal((await j("/api/webhooks", {}, bob)).body.hooks.length, 0, "each account has its own");
});

test("an endpoint can be removed", async () => {
  const hook = (await j("/api/webhooks")).body.hooks[0];
  assert.equal((await j(`/api/webhooks/${hook.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await j(`/api/webhooks/${hook.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await j("/api/webhooks")).body.hooks.length, 0);
});
