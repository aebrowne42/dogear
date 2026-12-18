// Updating must never cost anyone their library. 1) Every library in test/fixtures/ (each saved by an older version, see
// scripts/make-fixture.mjs) opens with the code as it is now, with nothing missing. 2) scripts/update.mjs, on throwaway git
// repositories: backs up, updates, and puts the old version back when the new one doesn't work.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = fileURLToPath(new URL("../", import.meta.url)), FIXTURES = join(ROOT, "test", "fixtures");
const temp = (t) => { const d = mkdtempSync(join(tmpdir(), "dogear-upgrade-")); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })); return d; };
const port = () => 37000 + Math.floor(Math.random() * 900);

const libraries = readdirSync(FIXTURES).filter((n) => n.startsWith("library-"));
test("there is a library of an older version to open", () => assert.ok(libraries.length >= 1));
for (const name of libraries) test(`${name} opens with nothing missing`, async (t) => {
  const data = join(temp(t), "data"), p = port(), base = `http://localhost:${p}`;
  cpSync(join(FIXTURES, name), data, { recursive: true });
  const server = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, PORT: String(p), DATA_DIR: data, LLM_URL: "off", OCR: "off", INBOX: "off", BASE_PATH: "", LOCAL_ONLY_USERS: "", ADMIN_USERNAME: "", ADMIN_PASSWORD: "" } });
  const gone = new Promise((r) => server.once("exit", r));
  try {
    await new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("http://") && ok()); server.once("exit", (c) => no(new Error(`server exited early (${c})`))); });
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: "correct horse battery staple" }) });
    assert.equal(login.status, 200, "the account and its password still work");
    const Cookie = login.headers.get("set-cookie").split(";")[0];
    const get = async (path) => { const r = await fetch(base + path, { headers: { Cookie } }); assert.equal(r.status, 200, path); return r; };
    const j = async (path) => (await get(path)).json();

    const list = await j("/api/results");
    assert.deepEqual(list.map((r) => r.filename).sort(), ["invoice.pdf", "private-note.txt", "statement.pdf"]);
    const by = Object.fromEntries(list.map((r) => [r.filename, r]));
    const inv = await j(`/api/results/${by["invoice.pdf"].id}`);
    assert.deepEqual([inv.schema_id, inv.data.invoice_number, inv.core.total, inv.tags], ["invoice", "INV-1042-B", 1296, ["Work"]], "values, the correction by hand and tags");
    assert.equal(inv.original_data.invoice_number, "INV-1042", "the first reading can still be put back");
    assert.equal((await j(`/api/results/${by["statement.pdf"].id}`)).data.line_items.length, 3);
    assert.equal(by["private-note.txt"].no_ai, true, "a document kept away from AI stays so");
    for (const n of ["invoice.pdf", "statement.pdf"]) assert.ok(Buffer.from(await (await get(`/api/results/${by[n].id}/source`)).arrayBuffer()).equals(readFileSync(join(ROOT, "samples", n))), `${n}: the original, byte for byte`);
    assert.deepEqual((await j("/api/results/page?q=flowerpot")).items.map((r) => r.filename), ["private-note.txt"], "found by its text: the search index is made again");
    assert.ok((await j("/api/schemas")).some((s) => s.id === "meter-note"), "a type of one's own");
    assert.equal((await j("/api/settings")).text_limit.chars, 123456, "settings");
    // who may create an account: closed when the library is older than the setting, else as it was left, with a sign-up still waiting
    const saved = existsSync(join(FIXTURES, name, "server-settings.json"));
    assert.equal((await (await fetch(`${base}/api/auth/registration`)).json()).registration, saved ? "approval" : "closed", "registration");
    if (saved) {
      const waiting = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "jamie.rivera", password: "jamie's own long password" }) });
      assert.equal(waiting.status, 403, "an account waiting for approval still waits");
    }
  } finally { server.kill(); await gone; }
});

// ---- scripts/update.mjs
const haveGit = spawnSync("git", ["--version"]).status === 0;
const SERVER = (body = "res.end('{\"ok\":true}')") => `import http from "node:http"; http.createServer((req, res) => { ${body} }).listen(process.env.PORT, "127.0.0.1");\n`;
function scene(t) {
  const dir = temp(t), dev = join(dir, "dev"), app = join(dir, "app");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "none"), GIT_CONFIG_NOSYSTEM: "1", DATA_DIR: "", PORT: String(port()) };
  for (const k of Object.keys(env)) if (/^npm_/i.test(k) || /^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)) delete env[k];
  const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...a], { cwd, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const release = (version, files = {}) => {
    const pkg = { name: "app", version, type: "module", engines: { node: ">=22.13" }, scripts: { update: "node scripts/update.mjs" }, ...files.pkg };
    writeFileSync(join(dev, "package.json"), JSON.stringify(pkg));
    writeFileSync(join(dev, "package-lock.json"), files.lock ?? JSON.stringify({ name: "app", version, lockfileVersion: 3, requires: true, packages: { "": { name: "app", version } } }));
    writeFileSync(join(dev, "server.js"), files.server ?? SERVER());
    git(dev, "add", "-A"); git(dev, "commit", "-qm", `Release ${version}`);
  };
  mkdirSync(join(dev, "scripts"), { recursive: true });
  cpSync(join(ROOT, "scripts", "update.mjs"), join(dev, "scripts", "update.mjs"));
  writeFileSync(join(dev, ".gitignore"), "node_modules/\ndata/\n");
  git(dir, "init", "-q", "-b", "main", "dev"); release("1.0.0"); git(dir, "clone", "-q", dev, app);
  const data = join(app, "data");
  for (const d of ["results", "files/a", "ocr"]) mkdirSync(join(data, d), { recursive: true });
  writeFileSync(join(data, "users.json"), "{}"); writeFileSync(join(data, "secret.key"), "k"); writeFileSync(join(data, "results", "a.json"), '{"n":1}'); writeFileSync(join(data, "files", "a", "original"), "scan");
  const db = new DatabaseSync(join(data, "library.db")); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE q (x); INSERT INTO q VALUES (7)"); db.close();
  const library = () => ["users.json", "secret.key", "results/a.json", "files/a/original"].map((f) => readFileSync(join(data, f), "utf8")).join("|");
  const update = (...a) => new Promise((done) => { const p = spawn(process.execPath, ["scripts/update.mjs", ...a], { cwd: app, env }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.once("exit", (code) => done({ code, out })); });
  const version = () => JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version;
  const backups = () => (existsSync(join(data, "backups")) ? readdirSync(join(data, "backups")).sort() : []);
  return { app, data, env, git, release, library, update, version, backups };
}

test("update: says what is new, backs up, moves to the new version and leaves the library alone", { skip: !haveGit }, async (t) => {
  const s = scene(t), before = s.library();
  assert.match((await s.update()).out, /1\.0\.0 is up to date/);
  s.release("1.1.0");
  const check = await s.update("--check");
  assert.equal(check.code, 0); assert.match(check.out, /1\.0\.0 → 1\.1\.0[\s\S]*- Release 1\.1\.0/); assert.deepEqual([s.version(), s.backups()], ["1.0.0", []], "--check changes nothing");

  const r = await s.update();
  assert.equal(r.code, 0, r.out); assert.equal(s.version(), "1.1.0"); assert.equal(s.library(), before);
  const b = join(s.data, "backups", s.backups()[0]);
  assert.match(b, /-v1\.0\.0$/);
  assert.deepEqual(readdirSync(b).sort(), ["library.db", "results", "secret.key", "users.json"], "no originals, no OCR data");
  const db = new DatabaseSync(join(b, "library.db"), { readOnly: true }); assert.equal(db.prepare("SELECT x FROM q").get().x, 7); db.close();

  s.release("1.2.0");
  assert.equal((await s.update("--full")).code, 0);
  assert.equal(readFileSync(join(s.data, "backups", s.backups().at(-1), "files", "a", "original"), "utf8"), "scan");
  for (let i = 0; i < 6; i++) mkdirSync(join(s.data, "backups", `update-2020-01-0${i + 1}-v0`)); mkdirSync(join(s.data, "backups", "my-own"));
  s.release("1.3.0"); assert.equal((await s.update()).code, 0);
  assert.equal(s.backups().filter((n) => n.startsWith("update-")).length, 5); assert.ok(s.backups().includes("my-own"), "only its own backups are cleared away");
});

test("update: a version that can't be installed or doesn't start is taken back", { skip: !haveGit }, async (t) => {
  const s = scene(t), before = s.library();
  s.release("2.0.0", { server: "throw new Error('broken release');\n" });
  const r = await s.update();
  assert.equal(r.code, 1); assert.match(r.out, /broken release[\s\S]*1\.0\.0 is back/); assert.deepEqual([s.version(), s.library()], ["1.0.0", before]);
  s.release("2.0.1", { lock: "not a lock file" });
  const q = await s.update();
  assert.equal(q.code, 1); assert.match(q.out, /npm ci failed[\s\S]*1\.0\.0 is back/); assert.deepEqual([s.version(), s.library()], ["1.0.0", before]);
  s.release("2.0.2");
  assert.equal((await s.update()).code, 0); assert.equal(s.version(), "2.0.2", "and the repaired one goes in");
});

test("update: refuses before changing anything: edited files, a running app, an old Node.js, no library found", { skip: !haveGit }, async (t) => {
  const s = scene(t); s.release("1.1.0", { pkg: { engines: { node: ">=99" } } });
  const refused = async (why, ...a) => { const r = await s.update(...a); assert.equal(r.code, 1, r.out); assert.match(r.out, why); assert.deepEqual([s.version(), s.backups()], ["1.0.0", []]); };
  await refused(/needs Node\.js >=99/);
  s.release("1.1.1");
  writeFileSync(join(s.app, "server.js"), "// mine\n"); await refused(/changed here[\s\S]*server\.js/); s.git(s.app, "restore", "server.js");
  const p = spawn(process.execPath, ["server.js"], { cwd: s.app, env: s.env });
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${s.env.PORT}/`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  await refused(/is running on port/); p.kill(); await new Promise((r) => p.once("exit", r));
  await refused(/No library found/, "--data", "nowhere");
  assert.equal((await s.update()).code, 0); assert.equal(s.version(), "1.1.1");
});
