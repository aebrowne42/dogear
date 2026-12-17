#!/usr/bin/env node
// Update a copy of Dogear that was installed with git. Stop the app first, then:
//
//   npm run update                   back up, get the new version, install packages, check that it starts
//   npm run update -- --check        only say whether there is a new version
//   npm run update -- --full         back up the original files as well
//   npm run update -- --data <dir>   the library is somewhere else (or set DATA_DIR)
//   npm run update -- --no-backup    nothing to back up (no library here yet), or you made one yourself
//
// The library (data/) is never changed here. If anything fails after the code was updated, the version from before is put
// back. Docker has its own way, see docker/README.md. Uses nothing from node_modules: that folder is replaced on the way.
import { spawnSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEEP = 5; // backups made by this script that are kept
const NOT_COPIED = new Set(["backups", "ocr", "library.db", "library.db-shm", "library.db-wal"]); // ocr: downloaded again; library.db: copied below

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const valueOf = (f) => { const i = args.indexOf(f); return i < 0 ? null : args[i + 1]; };
class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };
const say = (m) => console.log(m);

function git(...a) {
  const r = spawnSync("git", a, { cwd: ROOT, encoding: "utf8" });
  if (r.error) stop(`git could not be started (${r.error.code}). Install git and try again.`);
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}
const must = (what, ...a) => { const r = git(...a); if (!r.ok) stop(`${what}\n${r.err}`); return r.out; };

function install() {
  say("Installing packages…");
  const npm = process.env.npm_execpath; // set by "npm run"; started by hand, npm is looked up (a .cmd file on Windows)
  const a = ["ci", "--no-audit", "--no-fund"];
  const r = npm ? spawnSync(process.execPath, [npm, ...a], { cwd: ROOT, stdio: "inherit" })
    : spawnSync("npm", a, { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) stop("npm ci failed (see above).");
  // scripts/serve.sh looks at this to see whether packages have to be installed
  mkdirSync(join(ROOT, "node_modules"), { recursive: true });
  writeFileSync(join(ROOT, "node_modules", ".installed-lock-sha256"), createHash("sha256").update(readFileSync(join(ROOT, "package-lock.json"))).digest("hex") + "\n");
}

const numbers = (v) => (String(v).match(/\d+/g) ?? []).slice(0, 3).map(Number);
/** Whether `have` ("v22.13.1") is at least `want` (">=22.13"). */
function atLeast(have, want) {
  const a = numbers(have), b = numbers(want);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

async function running(port) {
  try { return (await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).json()).ok === true; } catch { return false; }
}

/** Copy the library, except what an update never touches (the originals, unless `full`) or what is made again. */
async function backUp(data, version, full) {
  const dir = join(data, "backups");
  const name = `update-${new Date().toISOString().replace(/[:.]/g, "-")}-v${version}`;
  const to = join(dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(to, { mode: 0o700 });
  for (const e of readdirSync(data)) if (!NOT_COPIED.has(e) && (full || e !== "files")) cpSync(join(data, e), join(to, e), { recursive: true, preserveTimestamps: true });
  if (existsSync(join(data, "library.db"))) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(data, "library.db"));
    try { db.prepare("VACUUM INTO ?").run(join(to, "library.db")); } finally { db.close(); }
  }
  for (const old of readdirSync(dir).filter((n) => n.startsWith("update-")).sort().slice(0, -KEEP)) rmSync(join(dir, old), { recursive: true, force: true });
  return to;
}

/** Start the new version on an empty library of its own and see that it answers: a broken install shows here, not later. */
async function starts() {
  const port = await new Promise((done, fail) => { const s = createServer().once("error", fail).listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => done(p)); }); });
  const dir = mkdtempSync(join(tmpdir(), "dogear-update-"));
  let log = "", ended = false;
  const p = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, INBOX: "off", LLM_URL: "off", ADMIN_USERNAME: "", ADMIN_PASSWORD: "" } });
  p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d));
  const gone = new Promise((r) => p.once("exit", () => { ended = true; r(); }));
  try {
    for (let i = 0; i < 60 && !ended; i++) { if (await running(port)) return; await new Promise((r) => setTimeout(r, 500)); }
    stop(`The new version doesn't start:\n${log.trim().slice(-2000)}`);
  } finally {
    if (!ended) { p.kill(); await gone; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function main() {
  if (!existsSync(join(ROOT, ".git"))) stop("This copy wasn't made with git clone, so it can't update itself. Clone the repository into a new folder and move your data folder there.");
  const branch = must("Can't read this git repository:", "rev-parse", "--abbrev-ref", "HEAD");
  if (!git("rev-parse", "--abbrev-ref", "@{u}").ok) stop(`The branch "${branch}" doesn't follow one on a server. Switch to main first:  git switch main`);
  say("Looking for a new version…");
  must("The new version could not be fetched:", "fetch", "--quiet");
  const behind = Number(must("git failed:", "rev-list", "--count", "HEAD..@{u}")), ahead = Number(must("git failed:", "rev-list", "--count", "@{u}..HEAD"));
  const before = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  if (!behind) return say(`Dogear ${before} is up to date.`);
  const next = JSON.parse(must("git failed:", "show", "@{u}:package.json"));
  say(`\n${next.version === before ? `Changes to Dogear ${before}` : `Dogear ${before} → ${next.version}`}:`);
  say(must("git failed:", "log", "--no-merges", "--format=  - %s", "-n", "20", "HEAD..@{u}") + (behind > 20 ? "\n  …" : "") + "\n");
  if (has("--check")) return say("To install it, stop the app and run:  npm run update");

  // everything that can be refused is refused before anything is changed
  if (ahead) stop("This copy has commits of its own, so it can't simply move to the new version. Merge by hand:  git pull");
  const edited = must("git failed:", "status", "--porcelain", "--untracked-files=no");
  if (edited) stop(`These files of the app were changed here. Put them back (git restore <file>) or keep your changes aside (git stash), then try again:\n${edited}`);
  if (next.engines?.node && !atLeast(process.version, next.engines.node)) stop(`The new version needs Node.js ${next.engines.node}; this is ${process.version}. Update Node.js first.`);
  const port = process.env.PORT || 3000;
  if (await running(port)) stop(`Dogear is running on port ${port}. Stop it first, then try again, so nothing is written during the update.\n(Is that another copy? Set PORT to the one this copy uses.)`);

  const data = resolve(ROOT, valueOf("--data") ?? (process.env.DATA_DIR || "data"));
  let backup = null;
  if (!has("--no-backup")) {
    if (!existsSync(join(data, "users.json"))) stop(`No library found in ${data}. Say where it is with  --data <dir>  (or DATA_DIR), or use  --no-backup  if there is none yet.`);
    say("Backing up the library…");
    backup = await backUp(data, before, has("--full"));
    say(`  ${backup}${has("--full") ? "" : "\n  (without the original files, which an update doesn't touch; --full copies them too)"}`);
  }

  const old = must("git failed:", "rev-parse", "HEAD");
  const lock = () => readFileSync(join(ROOT, "package-lock.json"), "utf8");
  const lockBefore = lock();
  must("The new version could not be put in place; nothing was changed:", "merge", "--ff-only", "--quiet", "@{u}");
  let installed = false;
  try {
    if (lock() !== lockBefore || !existsSync(join(ROOT, "node_modules"))) { installed = true; install(); }
    say("Checking that it starts…");
    await starts();
  } catch (e) {
    say(`\n${e.message}\n\nGoing back to the version from before…`);
    must("That failed too. By hand:  git reset --keep " + old, "reset", "--keep", old);
    try { if (installed) install(); } catch { stop(`The code of Dogear ${before} is back, but its packages could not be installed. Once npm works again:  npm ci\nYour library wasn't touched.`); }
    stop(`Dogear ${before} is back and your library wasn't touched.`);
  }
  say(`\nDone: Dogear ${next.version}. Start the app again.`);
  if (backup) say(`The backup of your library is in ${backup}`);
}

main().catch((e) => { console.error(e instanceof Stop ? `\n${e.message}` : e); process.exitCode = 1; });
