// Creating an account oneself, end to end: closed by default, open, or open with an admin's approval. Each new account is a
// plain user with an empty, private library; only admins change the setting; it is kept in data/server-settings.json.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, startServer, stopServer, removeDir } from "./helpers/server.js";

const ADMIN_PW = "a long chief password for tests";
const env = (dataDir, port, more = {}) => ({ PORT: String(port), DATA_DIR: dataDir, LLM_URL: "off", OCR: "off", INBOX: "off", BASE_PATH: "", LOCAL_ONLY_USERS: "", REGISTRATION: "", ADMIN_USERNAME: "admin", ADMIN_PASSWORD: ADMIN_PW, ...more });
let server, base, dataDir, admin = "";

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "dogear-reg-"));
  const port = 36000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = await startServer(env(dataDir, port));
  admin = (await login("admin", ADMIN_PW)).cookie;
});
after(async () => {
  await stopServer(server);
  removeDir(dataDir);
});

const req = async (path, { method = "GET", body, cookie, headers = {}, url = base } = {}) => {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(url + path, {
    method, headers: { ...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: raw || body === undefined ? body : JSON.stringify(body),
  });
  const json = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  return { status: res.status, body: json, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
};
const login = (username, password) => req("/api/auth/login", { method: "POST", body: { username, password } });
const register = (username, password, more = {}) => req("/api/auth/register", { method: "POST", body: { username, password, ...more } });
const setMode = (registration, cookie = admin) => req("/api/registration", { method: "PUT", cookie, body: { registration } });
const users = async () => (await req("/api/users", { cookie: admin })).body;
const stored = () => JSON.parse(readFileSync(join(dataDir, "users.json"), "utf8")).users;

test("closed by default: the sign-in page is told so, and nobody can make an account", async () => {
  assert.equal(existsSync(join(dataDir, "server-settings.json")), false, "nothing is written until an admin chooses");
  assert.deepEqual((await req("/api/auth/registration")).body, { registration: "closed" });
  const r = await register("jamie.rivera", "a perfectly fine password");
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "registration_closed");
  assert.equal(r.cookie, "");
  assert.deepEqual(stored().map((u) => u.username), ["admin"]);
});

test("only an admin changes it, never with an API token, and only to one of the three words", async () => {
  const made = await req("/api/users", { method: "POST", cookie: admin, body: { username: "acme.clerk", password: "the clerk's own password" } });
  assert.equal(made.status, 201);
  const clerk = (await login("acme.clerk", "the clerk's own password")).cookie;
  await req("/api/auth/password", { method: "POST", cookie: clerk, body: { current_password: "the clerk's own password", new_password: "the clerk's newer password" } });
  const clerk2 = (await login("acme.clerk", "the clerk's newer password")).cookie;
  assert.equal((await setMode("open", clerk2)).status, 403);
  assert.equal((await req("/api/registration", { cookie: clerk2 })).status, 403);

  const token = (await req("/api/tokens", { method: "POST", cookie: admin, body: { name: "script", scope: "full" } })).body.token;
  assert.ok(token?.startsWith("dl_"));
  const viaToken = await req("/api/registration", { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: { registration: "open" } });
  assert.equal(viaToken.status, 403, "a token may not open the server");

  for (const bad of ["Open", "yes", "", null, 1]) assert.equal((await setMode(bad)).status, 400, String(bad));
  assert.deepEqual((await req("/api/auth/registration")).body, { registration: "closed" });
});

test("open: a new account is a plain user, signed in at once, with an empty library of its own", async () => {
  // the admin has a document (text only, no AI, so no model is needed)
  let job = (await req("/api/jobs?filename=note.txt&ai=off", { method: "POST", cookie: admin, body: Buffer.from("Blue Door Bistro, table for four on Friday.") })).body;
  while (["queued", "running"].includes(job.status)) { await new Promise((r) => setTimeout(r, 50)); job = (await req(`/api/jobs/${job.id}`, { cookie: admin })).body; }
  assert.equal(job.status, "done");

  const set = await setMode("open");
  assert.deepEqual([set.status, set.body], [200, { registration: "open" }]);
  assert.deepEqual((await req("/api/auth/registration")).body, { registration: "open" });

  const r = await register("Jamie.Rivera", "a perfectly fine password", { role: "admin", admin: true });
  assert.equal(r.status, 201);
  assert.equal(r.body.username, "jamie.rivera");
  assert.equal(r.body.admin, false, "asking to be admin does nothing");
  assert.equal(r.body.must_change_password, false, "they chose the password themselves");
  const me = await req("/api/me", { cookie: r.cookie });
  assert.deepEqual([me.status, me.body.role], [200, "user"]);
  assert.deepEqual((await req("/api/results", { cookie: r.cookie })).body, [], "an empty library");
  assert.equal((await req(`/api/results/${job.result_id}`, { cookie: r.cookie })).status, 404, "not the admin's document");
  assert.equal((await req("/api/users", { cookie: r.cookie })).status, 403);
  const u = stored().find((x) => x.username === "jamie.rivera");
  assert.deepEqual([u.role, !!u.disabled, !!u.pending, u.signed_up], ["user", false, false, true]);
  assert.ok(!JSON.stringify(u).includes("a perfectly fine password"), "only the hash is stored");

  assert.equal((await register("jamie.rivera", "another fine password")).status, 409, "a taken username");
  assert.equal((await register("admin", "another fine password")).status, 409);
  assert.equal((await register("sam", "short")).status, 400, "the usual password rules");
  assert.equal((await register("no spaces allowed", "another fine password")).status, 400, "the usual username rules");
});

test("open with approval: the account waits, can't sign in, and works once an admin approves it", async () => {
  assert.equal((await setMode("approval")).status, 200);
  const r = await register("meridian.teller", "teller password, long enough");
  assert.deepEqual([r.status, r.body, r.cookie], [202, { pending: true, username: "meridian.teller" }, ""]);

  const right = await login("meridian.teller", "teller password, long enough");
  assert.deepEqual([right.status, right.body.code, right.cookie], [403, "pending_approval", ""]);
  const wrong = await login("meridian.teller", "not the password at all");
  assert.equal(wrong.status, 401, "a wrong password says nothing about the account");
  assert.equal(wrong.body.error, "Wrong username or password");

  const waiting = (await users()).find((u) => u.username === "meridian.teller");
  assert.deepEqual([waiting.pending, waiting.disabled, waiting.signed_up, waiting.role], [true, true, true, "user"]);
  const approved = await req(`/api/users/${waiting.id}`, { method: "PATCH", cookie: admin, body: { disabled: false } });
  assert.deepEqual([approved.status, approved.body.user.pending, approved.body.user.disabled], [200, false, false]);
  const ok = await login("meridian.teller", "teller password, long enough");
  assert.equal(ok.status, 200);
  assert.deepEqual((await req("/api/results", { cookie: ok.cookie })).body, []);

  // turning one down: deleting it
  await register("acme.temp", "temporary password here");
  const temp = (await users()).find((u) => u.username === "acme.temp");
  assert.equal((await req(`/api/users/${temp.id}`, { method: "DELETE", cookie: admin })).status, 200);
  assert.equal((await login("acme.temp", "temporary password here")).status, 401);
});

test("closing it again stops new accounts; the ones already made keep working", async () => {
  assert.equal((await setMode("closed")).status, 200);
  assert.equal((await register("late.comer", "a perfectly fine password")).status, 403);
  assert.equal((await login("jamie.rivera", "a perfectly fine password")).status, 200);
  const file = JSON.parse(readFileSync(join(dataDir, "server-settings.json"), "utf8"));
  assert.equal(file.registration, "closed");
});

test("the users CLI changes the setting while the server runs, and approves an account", async () => {
  const cli = (...args) => execFileSync(process.execPath, ["scripts/users.mjs", ...args], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(cli("registration", "approval"), /approval/);
  assert.deepEqual((await req("/api/auth/registration")).body, { registration: "approval" });
  assert.equal((await register("blue.door", "bistro password, long one")).status, 202);
  assert.match(cli("list"), /blue\.door\s+user\s+WAITING FOR APPROVAL/);
  assert.match(cli("approve", "blue.door"), /approved/);
  assert.equal((await login("blue.door", "bistro password, long one")).status, 200);
  assert.match(cli("registration"), /approval/, "no word: show it");
  assert.throws(() => cli("registration", "sometimes"), /registration must be one of/);
});

test("ten tries an hour from one address, made or refused", async () => {
  assert.equal((await setMode("open")).status, 200);
  // this address has used 8 tries in the tests above
  let last;
  for (let i = 0; i < 4; i++) last = await register(`try.${i}`, "x");
  assert.equal(last.status, 429);
  assert.match(last.body.error, /Too many new accounts from this address/);
});

test("REGISTRATION sets it until an admin chooses; a stored choice wins; fields from a newer version are kept", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dogear-reg2-"));
  const port = 36900 + Math.floor(Math.random() * 90), url = `http://localhost:${port}`;
  let s = await startServer(env(dir, port, { REGISTRATION: "approval" }));
  t.after(async () => { await stopServer(s); removeDir(dir); });
  assert.deepEqual((await req("/api/auth/registration", { url })).body, { registration: "approval" });
  await stopServer(s);

  writeFileSync(join(dir, "server-settings.json"), JSON.stringify({ registration: "closed", from_a_newer_version: { x: 1 } }));
  s = await startServer(env(dir, port, { REGISTRATION: "open" }));
  assert.deepEqual((await req("/api/auth/registration", { url })).body, { registration: "closed" }, "the stored choice");
  const cookie = (await req("/api/auth/login", { url, method: "POST", body: { username: "admin", password: ADMIN_PW } })).cookie;
  assert.equal((await req("/api/registration", { url, method: "PUT", cookie, body: { registration: "open" } })).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "server-settings.json"), "utf8")).from_a_newer_version, { x: 1 });

  writeFileSync(join(dir, "server-settings.json"), "{ damaged");
  assert.deepEqual((await req("/api/auth/registration", { url })).body, { registration: "open" }, "a damaged file: REGISTRATION, as if none");
});
