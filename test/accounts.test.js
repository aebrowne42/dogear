// Accounts and access control, end to end: a real server on a data directory that already holds a document stored before
// accounts existed. The first admin is created at startup with the password "admin", which must be changed at first sign-in.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";

const ROOT = new URL("..", import.meta.url).pathname;
const LEGACY_ID = "11111111-2222-3333-4444-555555555555";
let mock, server, base, dataDir, log = "";
let boss = ""; // the first admin's cookie

before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-acct-"));
  mkdirSync(join(dataDir, "results"), { recursive: true });
  // a result saved before accounts existed: no owner at all
  writeFileSync(join(dataDir, "results", `${LEGACY_ID}.json`), JSON.stringify({
    id: LEGACY_ID, created: "2026-06-01T10:00:00.000Z", filename: "old-receipt.pdf", schema_id: "receipt", schema_name: "Receipt",
    core: { kind: "receipt", vendor: "Corner Shop", date: "2026-06-01", total: 12.5, currency: "USD" }, data: { merchant_name: "Corner Shop" },
  }));
  const port = 39000 + Math.floor(Math.random() * 1000);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, ADMIN_USERNAME: "Boss", ADMIN_PASSWORD: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => { log += d; if (log.includes("http://")) resolve(); });
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const req = async (path, { method = "GET", body, cookie, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  return { status: res.status, body: json, headers: res.headers, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
};
const login = (username, password, headers) => req("/api/auth/login", { method: "POST", body: { username, password }, headers });
const NEW_BOSS_PW = "a much better chief password";

test("first run: an admin is created with the password \"admin\"; existing documents become theirs after the forced change", async () => {
  const pw = "admin";
  assert.match(log, /Sign in with the password "admin"; you will be asked to choose a new one/);
  assert.match(log, /1 existing document\(s\)/);
  const users = JSON.parse(readFileSync(join(dataDir, "users.json"), "utf8")).users;
  assert.equal(users.length, 1);
  assert.equal(users[0].username, "boss"); // usernames are lower-case
  assert.match(users[0].password_hash, /^scrypt\$32768\$8\$3\$/);
  assert.ok(!Object.entries(users[0]).some(([k, v]) => k !== "role" && String(v).includes(pw)), "only the hash is stored"); // ("admin" is also the role)
  const stored = JSON.parse(readFileSync(join(dataDir, "results", `${LEGACY_ID}.json`), "utf8"));
  assert.equal(stored.owner, users[0].id);

  const r = await login("BOSS", pw);
  assert.equal(r.status, 200);
  assert.equal(r.body.must_change_password, true);
  const c = r.cookie;
  // until the password is changed, nothing else works
  for (const p of ["/api/results", "/api/dashboard", "/api/schemas", "/api/users"]) {
    const x = await req(p, { cookie: c });
    assert.equal(x.status, 403, p);
    assert.equal(x.body.code, "password_change_required");
  }
  assert.equal((await req("/api/me", { cookie: c })).status, 200);
  assert.equal((await req("/api/auth/password", { method: "POST", cookie: c, body: { current_password: "wrong", new_password: NEW_BOSS_PW } })).status, 400);
  for (const weak of ["short", "aaaaaaaaaaaaaaaa", "boss-is-my-password"]) {
    const x = await req("/api/auth/password", { method: "POST", cookie: c, body: { current_password: pw, new_password: weak } });
    assert.equal(x.status, 400, weak);
  }
  const ok = await req("/api/auth/password", { method: "POST", cookie: c, body: { current_password: pw, new_password: NEW_BOSS_PW } });
  assert.equal(ok.status, 200);
  assert.ok(ok.cookie && ok.cookie !== c, "a new session is issued");
  assert.equal((await req("/api/me", { cookie: c })).status, 401, "the old session ended with the password change");
  boss = ok.cookie;
  const docs = (await req("/api/results", { cookie: boss })).body;
  assert.deepEqual(docs.map((d) => d.filename), ["old-receipt.pdf"]);
  assert.equal((await login("boss", pw)).status, 401, "the initial password no longer works");
});

test("signed out: the page loads (to show the sign-in form), but every API call is refused", async () => {
  const page = await req("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.ok(!/<script>(?!<\/script>)/.test(page.body), "no inline script");
  assert.equal((await req("/app.js")).status, 200);
  assert.equal((await req("/fields.js")).status, 200);
  assert.deepEqual((await req("/healthz")).body, { ok: true });
  for (const p of ["/api/me", "/api/results", "/api/dashboard", "/api/schemas", "/api/health", "/api/tags", `/api/results/${LEGACY_ID}/source`]) {
    assert.equal((await req(p)).status, 401, p);
  }
  assert.equal((await req("/api/me", { cookie: "dogear_session=forged-token-forged-token-forged" })).status, 401);
});

test("sign-in: one generic error for bad username or password; cookie is HttpOnly + SameSite=Strict, Secure behind HTTPS", async () => {
  const a = await login("boss", "not the password");
  const b = await login("nobody-here", "not the password");
  assert.equal(a.status, 401); assert.equal(b.status, 401);
  assert.equal(a.body.error, b.body.error);
  const ok = await login("boss", NEW_BOSS_PW);
  const set = ok.headers.get("set-cookie");
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\//);
  assert.doesNotMatch(set, /Secure/);
  assert.match((await login("boss", NEW_BOSS_PW, { "X-Forwarded-Proto": "https" })).headers.get("set-cookie"), /; Secure/);
  // sign out ends that session only
  assert.equal((await req("/api/auth/logout", { method: "POST", cookie: ok.cookie })).status, 200);
  assert.equal((await req("/api/me", { cookie: ok.cookie })).status, 401);
  assert.equal((await req("/api/me", { cookie: boss })).status, 200);
});

test("cross-site writes are refused even with a valid session", async () => {
  const r = await req("/api/results/tags", { method: "POST", cookie: boss, body: { ids: [LEGACY_ID], add: ["x"] }, headers: { Origin: "https://evil.example" } });
  assert.equal(r.status, 403);
});

test("admin creates users; a new user must set their password; users can't manage accounts", async () => {
  const bad = await req("/api/users", { method: "POST", cookie: boss, body: { username: "x" } });
  assert.equal(bad.status, 400);
  const made = await req("/api/users", { method: "POST", cookie: boss, body: { username: "Alice", role: "user" } });
  assert.equal(made.status, 201);
  assert.equal(made.body.user.username, "alice");
  assert.equal(made.body.user.must_change_password, true);
  assert.match(made.body.password, /^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/);
  assert.equal((await req("/api/users", { method: "POST", cookie: boss, body: { username: "alice" } })).status, 409);

  const first = await login("alice", made.body.password);
  const ok = await req("/api/auth/password", { method: "POST", cookie: first.cookie, body: { current_password: made.body.password, new_password: "her own long passphrase" } });
  assert.equal(ok.status, 200);
  const alice = ok.cookie;
  assert.equal((await req("/api/users", { cookie: alice })).status, 403);
  assert.equal((await req("/api/users", { method: "POST", cookie: alice, body: { username: "mallory" } })).status, 403);

  const list = (await req("/api/users", { cookie: boss })).body;
  assert.deepEqual(list.map((u) => [u.username, u.role, u.documents]).sort(), [["alice", "user", 0], ["boss", "admin", 1]]);
  assert.ok(list.every((u) => !("password_hash" in u)), "hashes never leave the server");
});

test("each library is private: another user can't see, change, download or tag someone else's documents", async () => {
  const alice = (await login("alice", "her own long passphrase")).cookie;
  assert.deepEqual((await req("/api/results", { cookie: alice })).body, []);
  assert.equal((await req("/api/dashboard", { cookie: alice })).body.totals.documents, 0);
  for (const p of [`/api/results/${LEGACY_ID}`, `/api/results/${LEGACY_ID}/source`, `/api/results/${LEGACY_ID}/pages/1`]) assert.equal((await req(p, { cookie: alice })).status, 404, p);
  assert.equal((await req(`/api/results/${LEGACY_ID}`, { method: "PATCH", cookie: alice, body: { tags: ["mine"] } })).status, 404);
  assert.equal((await req(`/api/results/${LEGACY_ID}`, { method: "DELETE", cookie: alice })).status, 404);
  assert.equal((await req("/api/results/tags", { method: "POST", cookie: alice, body: { ids: [LEGACY_ID], add: ["mine"] } })).status, 404);
  assert.equal((await req(`/api/results/${LEGACY_ID}/reclassify?schema=invoice`, { method: "POST", cookie: alice })).status, 404);
  assert.deepEqual((await req(`/api/results/${LEGACY_ID}`, { cookie: boss })).body.tags ?? [], [], "nothing was changed");

  // custom schemas are private too, and ids can't collide
  const def = { id: "boss-type", name: "Boss type", schema: { type: "object", properties: { a: { type: "string" } } } };
  assert.equal((await req("/api/schemas/boss-type", { method: "PUT", cookie: boss, body: def })).status, 200);
  assert.ok(!(await req("/api/schemas", { cookie: alice })).body.some((s) => s.id === "boss-type"));
  assert.equal((await req("/api/schemas/boss-type", { cookie: alice })).status, 404);
  assert.equal((await req("/api/schemas/boss-type", { method: "PUT", cookie: alice, body: { ...def, name: "hijack" } })).status, 409);
  assert.equal((await req("/api/schemas/boss-type", { method: "DELETE", cookie: alice })).status, 404);
});

test("disable, reset and delete: sessions end at once; the last admin can't be removed; admins can't lock themselves out", async () => {
  const users = (await req("/api/users", { cookie: boss })).body;
  const alice = users.find((u) => u.username === "alice"), me = users.find((u) => u.username === "boss");
  let aliceCookie = (await login("alice", "her own long passphrase")).cookie;

  assert.equal((await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { disabled: true } })).status, 200);
  assert.equal((await req("/api/me", { cookie: aliceCookie })).status, 401, "a disabled user is signed out at once");
  assert.equal((await login("alice", "her own long passphrase")).status, 401);
  assert.equal((await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { disabled: false } })).status, 200);
  aliceCookie = (await login("alice", "her own long passphrase")).cookie;

  const reset = await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { reset_password: true } });
  assert.equal(reset.status, 200);
  assert.equal((await req("/api/me", { cookie: aliceCookie })).status, 401, "a reset signs the user out");
  const temp = await login("alice", reset.body.password);
  assert.equal(temp.body.must_change_password, true);

  for (const body of [{ disabled: true }, { role: "user" }, { reset_password: true }]) {
    assert.equal((await req(`/api/users/${me.id}`, { method: "PATCH", cookie: boss, body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await req(`/api/users/${me.id}`, { method: "DELETE", cookie: boss })).status, 400);
  assert.equal((await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { password_hash: "x" } })).status, 400);

  // promote alice; then she can't demote the last other admin to zero admins... but two admins: boss can be demoted by alice
  assert.equal((await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { role: "admin" } })).status, 200);
  const alice2 = (await req("/api/auth/password", { method: "POST", cookie: temp.cookie, body: { current_password: reset.body.password, new_password: "her second long passphrase" } })).cookie;
  assert.equal((await req(`/api/users/${me.id}`, { method: "PATCH", cookie: alice2, body: { role: "user" } })).status, 200);
  assert.equal((await req(`/api/users/${me.id}`, { method: "PATCH", cookie: alice2, body: { role: "admin" } })).status, 200);
  assert.equal((await req(`/api/users/${alice.id}`, { method: "PATCH", cookie: boss, body: { role: "user" } })).status, 200);

  // delete alice with a document of her own: it goes with her
  const up = await fetch(`${base}/api/jobs?schema=auto&filename=note.txt`, { method: "POST", headers: { Cookie: alice2, "Content-Type": "application/octet-stream" }, body: "Public hearing notice for the zoning change." });
  let job = await up.json();
  for (let i = 0; i < 100 && ["queued", "running"].includes(job.status); i++) { await new Promise((r) => setTimeout(r, 100)); job = (await req(`/api/jobs/${job.id}`, { cookie: alice2 })).body; }
  assert.equal(job.status, "done", job.error);
  assert.equal((await req(`/api/jobs/${job.id}`, { cookie: boss })).status, 404, "jobs are private too");
  assert.ok(existsSync(join(dataDir, "results", `${job.result_id}.json`)));
  const del = await req(`/api/users/${alice.id}`, { method: "DELETE", cookie: boss });
  assert.equal(del.status, 200);
  assert.equal(del.body.documents_deleted, 1);
  assert.ok(!existsSync(join(dataDir, "results", `${job.result_id}.json`)));
  assert.ok(!existsSync(join(dataDir, "files", job.result_id)));
  assert.equal((await req("/api/me", { cookie: alice2 })).status, 401);
});

test("five wrong passwords lock that username for a while (the right password too); other accounts are unaffected", async () => {
  await req("/api/users", { method: "POST", cookie: boss, body: { username: "carol", password: "a long passphrase for c" } });
  for (let i = 0; i < 5; i++) assert.equal((await login("carol", `wrong ${i}`)).status, 401);
  const locked = await login("carol", "a long passphrase for c");
  assert.equal(locked.status, 429);
  assert.match(locked.body.error, /Too many failed sign-in attempts/);
  assert.equal((await login("boss", NEW_BOSS_PW)).status, 200);
});

test("the users CLI works against a running server: a reset there ends sessions here", async () => {
  const env = { ...process.env, DATA_DIR: dataDir };
  const out = execFileSync(process.execPath, ["scripts/users.mjs", "add", "dave"], { cwd: ROOT, env, encoding: "utf8" });
  const pw = /Password: (\S+)/.exec(out)[1];
  const first = await login("dave", pw);
  assert.equal(first.status, 200);
  assert.equal(first.body.must_change_password, true);
  assert.match(execFileSync(process.execPath, ["scripts/users.mjs", "list"], { cwd: ROOT, env, encoding: "utf8" }), /dave\s+user/);
  execFileSync(process.execPath, ["scripts/users.mjs", "reset", "dave", "--password", "a chosen passphrase for d", "--keep"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal((await req("/api/me", { cookie: first.cookie })).status, 401);
  const again = await login("dave", "a chosen passphrase for d");
  assert.equal(again.status, 200);
  assert.equal(again.body.must_change_password, false);
});
