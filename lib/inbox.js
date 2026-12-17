// The watched folder: a file put into inbox/<username>/ is read into that account's library, as if it had been dropped
// on the page. This is how a scanner that saves to a folder, a synced folder, or a mail rule that saves attachments
// feeds the library with nobody at the keyboard.
//
//   data/inbox/<username>/              files here are taken
//   data/inbox/<username>/<Tag name>/   files here are taken and given that tag (one level only)
//   data/inbox/<username>/_done/        where a file goes once it is queued (INBOX_KEEP=0 deletes it instead: the
//                                       library keeps its own copy of every original)
//   data/inbox/<username>/_failed/      files that can't be taken (unsupported type, too large, empty) or can't be opened
//                                       (damaged, password-protected), each with a .why.txt beside it
//
// A file that can be opened always ends up in the library, also when the model is off: it is saved with its text and read
// later (lib/retry.js). Accounts that keep uploads away from AI by default (Settings) have these kept away too.
//
// A file is taken once it has stopped changing (same size and time on two looks, and not touched for a few seconds), so
// a scan still being written is left alone. The same file twice (same bytes) is not read twice. Links are never
// followed: a link in an inbox must not make the server read some other file.
import { readdir, lstat, mkdir, rename, rm, writeFile, open, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { INBOX_DIR } from "./paths.js";
import { listUsers } from "./users.js";
import { assertAllowedName, detectMime, MAX_UPLOAD_BYTES as MAX_BYTES } from "./filetypes.js";
import { normalizeTags } from "./tags.js";
import { findByHash, sha256 } from "./store.js";
import { submitJob, queuedWithHash, getJob } from "./jobs.js";
import { keepsUploadsFromAi } from "./prefs.js";
import { HttpError } from "./schemas.js";

export const inboxEnabled = !!INBOX_DIR;
const KEEP = !/^(0|off|false|no)$/i.test(process.env.INBOX_KEEP ?? "");
const SETTLE_MS = Number(process.env.INBOX_SETTLE_MS) || 5000;
const MAX_PER_SCAN = 200;           // per account and look: a folder of thousands is taken over several looks
const RESERVED = new Set(["_done", "_failed"]);

const seen = new Map(); // path -> "size:mtime" at the previous look
/** Where an account's inbox is, as a person would say it ("inbox/alex/"). */
export const inboxFolderName = (username) => `inbox/${username}/`;
const dirOf = (username, ...sub) => new URL([username, ...sub].map(encodeURIComponent).join("/") + "/", INBOX_DIR);

async function moveInto(dir, file, name) {
  await mkdir(dir, { recursive: true });
  let target = new URL(encodeURIComponent(name), dir);
  try { await lstat(target); target = new URL(encodeURIComponent(`${Date.now()}-${name}`), dir); } catch { /* the name is free */ }
  await rename(file, target);
  return target;
}

/** Read a regular file without following a link at its last step. */
async function readPlain(file) {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await fh.readFile(); } finally { await fh.close(); }
}

const sameFile = async (file, hash) => { try { return sha256(await readFile(file)) === hash; } catch { return false; } };
/**
 * A file that was taken but then couldn't be opened (lib/jobs.js): put in _failed with the reason, and taken out of _done,
 * where it would look as if it had been read.
 */
export async function setAside({ inbox: { username, name }, sha256: hash }, buf, why) {
  const failed = dirOf(username, "_failed"), done = new URL(encodeURIComponent(name), dirOf(username, "_done"));
  await mkdir(failed, { recursive: true });
  let target = new URL(encodeURIComponent(name), failed);
  if (!(await sameFile(target, hash))) {
    try { await lstat(target); target = new URL(encodeURIComponent(`${Date.now()}-${name}`), failed); } catch { /* the name is free */ }
    await writeFile(target, buf);
  }
  await writeFile(new URL(`${target.href}.why.txt`), `${why}\n`);
  if (await sameFile(done, hash)) await rm(done, { force: true });
}

async function takeFile(user, file, name, tags, report) {
  const fail = async (why) => {
    const moved = await moveInto(dirOf(user.username, "_failed"), file, name);
    await writeFile(new URL(`${moved.href}.why.txt`), `${why}\n`).catch(() => {});
    report.failed.push({ user: user.username, name, why });
  };
  let buf;
  try { assertAllowedName(name); buf = await readPlain(file); }
  catch (e) { if (e instanceof HttpError) return fail(e.message); throw e; }
  if (!buf.length) return fail("The file is empty");
  const hash = sha256(buf);
  let job = null;
  const already = (await findByHash(user, hash)) || queuedWithHash(user, hash);
  if (!already) {
    try { job = await submitJob({ user, filename: name.slice(0, 200), schemaId: "auto", buf, mime: detectMime(buf, name), tags, sha256: hash, noAi: await keepsUploadsFromAi(user.id), inbox: { username: user.username, name } }); }
    catch (e) {
      if (e instanceof HttpError && e.status === 429) { report.waiting++; return; } // the queue is full: it stays where it is for the next look
      if (e instanceof HttpError) return fail(e.message);
      throw e;
    }
    report.queued.push({ user: user.username, name });
  } else report.duplicates.push({ user: user.username, name });
  if (!KEEP) return rm(file, { force: true });
  const done = await moveInto(dirOf(user.username, "_done"), file, name);
  if (job && getJob(job.id, user).status === "error") await rm(done, { force: true }); // it failed before it got here: it is in _failed already
}

/** One look at every account's inbox. Returns what was done (for the log and the tests). */
export async function scanInbox(now = Date.now()) {
  const report = { queued: [], duplicates: [], failed: [], waiting: 0 };
  if (!INBOX_DIR) return report;
  const live = new Set();
  for (const u of await listUsers()) {
    if (u.disabled || u.must_change_password) continue;
    const user = { id: u.id, username: u.username, role: u.role, admin: u.role === "admin" };
    const root = dirOf(u.username);
    await mkdir(root, { recursive: true }).catch(() => {}); // so there is somewhere to put files
    let taken = 0;
    const look = async (dir, tags, depth) => {
      let names;
      try { names = (await readdir(dir)).sort(); } catch { return; }
      for (const name of names) {
        if (taken >= MAX_PER_SCAN) return;
        if (name.startsWith(".") || (depth === 0 && RESERVED.has(name))) continue; // hidden and partly written files (.part, .~lock)
        const file = new URL(encodeURIComponent(name), dir);
        let st;
        try { st = await lstat(file); } catch { continue; }
        if (st.isDirectory()) { if (depth === 0) await look(new URL(`${encodeURIComponent(name)}/`, dir), normalizeTags([name]), 1); continue; }
        if (!st.isFile()) continue; // links, devices, sockets
        live.add(file.href);
        const sig = `${st.size}:${st.mtimeMs}`;
        if (seen.get(file.href) !== sig || now - st.mtimeMs < SETTLE_MS) { seen.set(file.href, sig); continue; } // still arriving
        seen.delete(file.href);
        taken++;
        try {
          if (st.size > MAX_BYTES) {
            const moved = await moveInto(dirOf(u.username, "_failed"), file, name);
            const why = `The file is ${(st.size / 2 ** 20).toFixed(1)} MB; the largest file accepted is ${MAX_BYTES / 2 ** 20} MB`;
            await writeFile(new URL(`${moved.href}.why.txt`), `${why}\n`).catch(() => {});
            report.failed.push({ user: u.username, name, why });
          } else await takeFile(user, file, name, tags, report);
        } catch (e) { console.warn(`inbox: ${u.username}/${name} left where it is:`, e.message); }
      }
    };
    await look(root, [], 0);
  }
  for (const k of seen.keys()) if (!live.has(k)) seen.delete(k); // gone again before it settled
  return report;
}

let running = false;
export function startInbox({ everyMs = Number(process.env.INBOX_SCAN_MS) || 15000 } = {}) {
  if (!INBOX_DIR) return false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await scanInbox();
      if (r.queued.length || r.failed.length) console.log(`inbox: ${r.queued.length} file(s) queued${r.failed.length ? `, ${r.failed.length} could not be taken (see _failed)` : ""}`);
    } catch (e) { console.warn("inbox scan failed:", e.message); }
    running = false;
  };
  setTimeout(tick, 2000).unref();
  setInterval(tick, everyMs).unref();
  return true;
}
