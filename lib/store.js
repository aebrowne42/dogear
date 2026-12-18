import { readdir, readFile, writeFile, unlink, stat, rm, mkdir } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { HttpError } from "./schemas.js";
import { RESULTS_DIR as DIR, FILES_DIR, TEXT_DIR } from "./paths.js";
import { deriveFacts } from "./trends.js";
import { sql } from "./db.js";
import { forgetText, noteTextWrite } from "./textindex.js";

const UUID_RE = /^[0-9a-f-]{36}$/;
// Every result belongs to one account (its user id). Results stored before accounts existed have no owner, or "local";
// claimLegacy() hands those to the first admin. Nobody, admins included, sees another account's documents.
export const LEGACY_OWNER = "local";
const ownerOf = (r) => r.owner ?? LEGACY_OWNER;
const canSee = (r, user) => ownerOf(r) === user.id;

// Big, rarely-needed parts of a record are left out of list/dashboard metadata.
const HEAVY = ["data", "grounding", "original_data"];
const stripHeavy = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !HEAVY.includes(k)));

/** Lower-cased text of everything searchable on a record: name, type, tags, and every value that was read off it. */
const SEARCH_MAX = 20000;
export function searchText(rec) {
  const parts = [rec.filename, rec.schema_name, ...(rec.tags ?? [])];
  let size = 0;
  const walk = (v) => {
    if (size > SEARCH_MAX || v == null) return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v === "object") { for (const x of Object.values(v)) walk(x); return; }
    const t = String(v);
    size += t.length + 1;
    parts.push(t);
  };
  if (rec.summary) walk([rec.summary.headline, rec.summary.summary, rec.summary.key_points, rec.summary.watch_out, (rec.summary.action_items ?? []).map((a) => a.action)]); // AI summary words find it too (first: a huge table can fill the budget)
  walk(rec.data);
  return parts.filter(Boolean).join("\n").toLowerCase().slice(0, SEARCH_MAX);
}

// ------------------------------------------------------------------ writing
// Records are written whole to a temp file and renamed over the old one (lib/replace.js), so a crash mid-write never leaves
// half a file.
// Writes to one record take turns (withLock), so two changes at once (a bulk tag while a summary is saved) both land.
const fileOf = (id) => new URL(`${id}.json`, DIR);
async function writeRecord(rec) {
  const tmp = new URL(`${rec.id}.json.${process.pid}.${randomUUID().slice(0, 8)}.tmp`, DIR);
  await writeFile(tmp, JSON.stringify(rec, null, 2));
  await replaceFile(tmp, fileOf(rec.id));
  await noteWritten(rec);
}
const locks = new Map(); // id -> the last queued write's promise
function withLock(id, fn) {
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(id, tail);
  tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
  return run;
}

export async function saveResult(rec) {
  const full = { id: randomUUID(), created: new Date().toISOString(), ...rec };
  await withLock(full.id, () => writeRecord(full));
  return full;
}

async function readRecord(id) {
  if (!UUID_RE.test(id)) throw new HttpError(400, "Bad id");
  try {
    return JSON.parse(await readFile(fileOf(id), "utf8"));
  } catch {
    throw new HttpError(404, "Result not found");
  }
}

// ------------------------------------------------------------------ the metadata index
// Every record's list metadata (no heavy data; plus `facts` for trends and `search` for the text filter), in memory by id
// and in SQLite (lib/db.js) so a restart doesn't re-read every record. Writes made here update it directly. A request
// only stats the results directory: when something outside this process changed it (a script, a restored backup, a
// test writing a file) the files are checked again by mtime+size and only changed ones are read.
//
// A folder's time moves in steps: a few milliseconds on Windows and Linux, a second or two on some network shares. A change
// made in the same step as the last look leaves it as it was, so a look that saw a time that recent isn't trusted: the next
// request looks again, until a look sees the folder quiet for longer than a step.
const index = new Map(); // id -> {sig, meta}
const STEP_MS = 2000;
let dirMtime = null, loaded = false, scanning = null, recent = false;
const gen = new Map(); // id -> writes made here; a scan doesn't overwrite what a write recorded while it was reading
const metaOf = (rec) => ({ ...stripHeavy(rec), facts: deriveFacts(rec), search: searchText(rec) });
// The stored metadata is made by code (deriveFacts, searchText): a new version of that code makes it again.
const CODE = createHash("sha256").update(["store.js", "trends.js", "roles.js", "normalize.js", "validate.js", "schemas.js"]
  .map((f) => { try { return readFileSync(new URL(f, import.meta.url)); } catch { return ""; } }).join("|")).digest("hex").slice(0, 10);
const sigOf = (st) => `${st.mtimeMs}:${st.size}:${CODE}`;

async function noteWritten(rec) {
  const st = await stat(fileOf(rec.id));
  const meta = metaOf(rec);
  gen.set(rec.id, (gen.get(rec.id) ?? 0) + 1);
  index.set(rec.id, { sig: sigOf(st), meta });
  sql("INSERT OR REPLACE INTO meta (id, owner, sig, json) VALUES (?, ?, ?, ?)").run(rec.id, ownerOf(rec), sigOf(st), JSON.stringify(meta));
  // our own rename changed the directory: note its new mtime so it doesn't look like an outside change
  if (loaded) dirMtime = (await stat(DIR)).mtimeMs;
}
function noteRemoved(id) {
  gen.set(id, (gen.get(id) ?? 0) + 1);
  index.delete(id);
  sql("DELETE FROM meta WHERE id = ?").run(id);
}

/** Bring the index up to date with the results directory: every file is stat-ed, only new or changed ones are read. */
async function rescan() {
  const startedAt = Date.now(), before = (await stat(DIR)).mtimeMs; // taken first: a change during the scan shows up as another change
  const names = await readdir(DIR);
  if (!loaded) for (const n of names) { // left by a crash (an hour old: never one being written now)
    if (!n.endsWith(".tmp")) continue;
    try { if (Date.now() - (await stat(new URL(n, DIR))).mtimeMs > 3600_000) await rm(new URL(n, DIR), { force: true }); } catch { /* gone */ }
  }
  const files = names.filter((f) => f.endsWith(".json") && UUID_RE.test(f.slice(0, -5)));
  const stored = loaded ? null : new Map(sql("SELECT id, sig, json FROM meta").all().map((r) => [r.id, r]));
  const live = new Set(), g0 = new Map(gen);
  for (let k = 0; k < files.length; k += 64) {
    await Promise.all(files.slice(k, k + 64).map(async (f) => {
      const id = f.slice(0, -5), g = gen.get(id);
      live.add(id);
      try {
        const sig = sigOf(await stat(new URL(f, DIR)));
        if (index.get(id)?.sig === sig) return;
        const row = stored?.get(id);
        if (row?.sig === sig) { if (gen.get(id) === g) index.set(id, { sig, meta: JSON.parse(row.json) }); return; }
        const rec = JSON.parse(await readFile(new URL(f, DIR), "utf8"));
        if (gen.get(id) !== g) return; // written meanwhile: that write already recorded it
        const meta = metaOf(rec);
        index.set(id, { sig, meta });
        sql("INSERT OR REPLACE INTO meta (id, owner, sig, json) VALUES (?, ?, ?, ?)").run(id, ownerOf(rec), sig, JSON.stringify(meta));
      } catch { if (gen.get(id) === g) { live.delete(id); index.delete(id); } } // corrupt or just deleted: left out
    }));
  }
  for (const id of index.keys()) if (!live.has(id) && gen.get(id) === g0.get(id)) noteRemoved(id); // not saved during the scan
  if (stored) for (const id of stored.keys()) if (!live.has(id)) sql("DELETE FROM meta WHERE id = ?").run(id);
  dirMtime = before; loaded = true; recent = before > startedAt - STEP_MS;
}
async function readAllMeta() {
  const m = (await stat(DIR)).mtimeMs;
  if (!loaded || m !== dirMtime || recent) { scanning ??= rescan().finally(() => { scanning = null; }); await scanning; }
  return [...index.values()].map((x) => x.meta);
}

/**
 * The account's documents (list metadata), newest first.
 *
 * A statement, bill or receipt whose type reads no currency (many types people make have no such field) is taken to be
 * in the currency most of the account's money documents are in, and marked `core.currency_assumed`. Without that, the
 * dashboard splits into "USD" and "no currency" halves that never show together. When no document has a currency,
 * nothing is assumed.
 */
export async function listResults(user) {
  const mine = (await readAllMeta()).filter((r) => canSee(r, user));
  const n = {};
  for (const m of mine) if (m.core?.currency && m.core.kind !== "document") n[m.core.currency] = (n[m.core.currency] ?? 0) + 1;
  const main = Object.keys(n).sort((a, b) => n[b] - n[a] || a.localeCompare(b))[0] ?? null;
  return mine.map((meta) => ({
    ...meta, owner: ownerOf(meta),
    ...(main && meta.core && !meta.core.currency && meta.core.kind !== "document" ? { core: { ...meta.core, currency: main, currency_assumed: true } } : {}),
  })).sort((a, b) => b.created.localeCompare(a.created));
}

/** Is this document (as it is at this moment) marked to be kept away from AI? For work that was queued before the mark. */
export const isKeptFromAi = (id) => index.get(id)?.meta.no_ai === true;
/** Does this account keep a file with exactly these bytes away from AI? */
export async function isPrivateCopy(user, hash) {
  const ids = sql("SELECT id FROM hashes WHERE owner = ? AND sha256 = ?").all(user.id, hash).map((r) => r.id);
  if (!ids.length) return false;
  await readAllMeta();
  return ids.some(isKeptFromAi);
}
/** List metadata of every account's documents still waiting for a model (lib/retry.js). */
export async function listUnread() {
  return (await readAllMeta()).filter((m) => m.unread && !m.no_ai).map((m) => ({ ...m, owner: ownerOf(m) }));
}

export async function getResult(id, user) {
  const rec = await readRecord(id);
  if (!canSee(rec, user)) throw new HttpError(404, "Result not found"); // don't reveal other users' ids
  return { ...rec, owner: ownerOf(rec) };
}

// Explore reads every record's data on each request (a report, the overview, a board of saved reports). Keep the parsed
// records, keyed by file mtime+size like the metadata, up to a budget of source bytes (EXPLORE_CACHE_MB, default 192);
// past it, read from disk as before, 32 files at a time. Callers get shared objects: read only.
const recCache = new Map(); // id -> {sig, size, rec}
let recBytes = 0;
const REC_BUDGET = (Number(process.env.EXPLORE_CACHE_MB) || 192) * 2 ** 20;
/** Full records for list entries the caller already may see (from listResults). id -> record; unreadable ones are left out. */
export async function readRecordsShared(metas) {
  const out = {};
  const one = async (m) => {
    if (!UUID_RE.test(m.id)) return;
    const url = fileOf(m.id);
    try {
      const st = await stat(url);
      const sig = sigOf(st);
      const hit = recCache.get(m.id);
      if (hit?.sig === sig) { out[m.id] = hit.rec; return; }
      const rec = JSON.parse(await readFile(url, "utf8"));
      if (hit) { recBytes -= hit.size; recCache.delete(m.id); }
      if (recBytes + st.size <= REC_BUDGET) { recCache.set(m.id, { sig, size: st.size, rec }); recBytes += st.size; }
      out[m.id] = rec;
    } catch { /* deleted meanwhile */ }
  };
  for (let k = 0; k < metas.length; k += 32) await Promise.all(metas.slice(k, k + 32).map(one));
  return out;
}

/** Read-modify-write one record the caller may see. `patch` is an object or a function(record) -> object. */
export async function updateResult(id, user, patch) {
  if (!UUID_RE.test(id)) throw new HttpError(400, "Bad id");
  return withLock(id, async () => {
    const rec = await readRecord(id);
    if (!canSee(rec, user)) throw new HttpError(404, "Result not found");
    const next = { ...rec, ...(typeof patch === "function" ? patch(rec) : patch), id: rec.id, created: rec.created };
    if (rec.owner !== undefined) next.owner = rec.owner; // ownership never changes
    await writeRecord(next);
    return { ...next, owner: ownerOf(next) };
  });
}

// ---- original files (and rendered page images) live in data/files/<id>/
const dirFor = (id) => {
  if (!UUID_RE.test(id)) throw new HttpError(400, "Bad id");
  return new URL(`${id}/`, FILES_DIR);
};
/** Keep the original upload. `owner`: also note its fingerprint, so the same file uploaded again is noticed. */
export async function saveSource(id, buf, owner = null) {
  await mkdir(dirFor(id), { recursive: true });
  await writeFile(new URL("original", dirFor(id)), buf);
  if (owner) sql("INSERT OR REPLACE INTO hashes (id, owner, sha256) VALUES (?, ?, ?)").run(id, owner, sha256(buf));
}
export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
/** The id of a document of this account whose original has exactly these bytes (by SHA-256), or null. */
export async function findByHash(user, hash) {
  for (const { id } of sql("SELECT id FROM hashes WHERE owner = ? AND sha256 = ?").all(user.id, hash)) {
    const m = index.get(id)?.meta ?? (await readAllMeta(), index.get(id)?.meta);
    if (m && canSee(m, user)) return id;
  }
  return null;
}
/** Fingerprint the originals of documents stored before fingerprints were kept, a few at a time. Returns how many. */
export async function backfillHashes() {
  const have = new Set(sql("SELECT id FROM hashes").all().map((r) => r.id));
  let n = 0;
  for (const m of await readAllMeta()) {
    if (have.has(m.id) || !m.source?.mime) continue;
    try {
      const buf = await readFile(new URL("original", dirFor(m.id)));
      sql("INSERT OR REPLACE INTO hashes (id, owner, sha256) VALUES (?, ?, ?)").run(m.id, ownerOf(m), sha256(buf));
      n++;
    } catch { /* no original kept */ }
    await new Promise((r) => setImmediate(r));
  }
  return n;
}
export async function readSource(id) {
  try { return await readFile(new URL("original", dirFor(id))); }
  catch { throw new HttpError(404, "The original file is not available"); }
}
export async function readPageCache(id, n) {
  try { return await readFile(new URL(`p${n}.png`, dirFor(id))); } catch { return null; }
}
export async function writePageCache(id, n, png) {
  await mkdir(dirFor(id), { recursive: true });
  await writeFile(new URL(`p${n}.png`, dirFor(id)), png);
}
// the original, its page images, its text index (lib/doctext.js) and every index row about it go with the document
const removeFiles = async (id) => {
  await rm(dirFor(id), { recursive: true, force: true });
  for (const f of [`${id}.json`, `${id}.emb.json`]) await rm(new URL(f, TEXT_DIR), { force: true });
  forgetText(id);
  await noteTextWrite();
  sql("DELETE FROM hashes WHERE id = ?").run(id);
};
async function removeRecord(id) {
  await withLock(id, async () => {
    await unlink(fileOf(id)).catch((e) => { if (e.code !== "ENOENT") throw e; });
    noteRemoved(id);
    if (loaded) dirMtime = (await stat(DIR)).mtimeMs;
  });
  await removeFiles(id);
}

export async function deleteResult(id, user) {
  await getResult(id, user);
  await removeRecord(id);
}

/** Give every result with no owner (stored before accounts existed) to `ownerId`. Returns how many moved. */
export async function claimLegacy(ownerId) {
  let n = 0;
  for (const m of await readAllMeta()) {
    if (ownerOf(m) !== LEGACY_OWNER) continue;
    const moved = await withLock(m.id, async () => {
      const rec = await readRecord(m.id);
      if (ownerOf(rec) !== LEGACY_OWNER) return false;
      await writeRecord({ ...rec, owner: ownerId });
      return true;
    });
    if (moved) { sql("UPDATE hashes SET owner = ? WHERE id = ?").run(ownerId, m.id); n++; }
  }
  return n;
}

/** Remove every result (and original file) of one account; used when the account is deleted. Returns how many. */
export async function deleteAllFor(ownerId) {
  let n = 0;
  for (const m of await readAllMeta()) {
    if (ownerOf(m) !== ownerId) continue;
    await removeRecord(m.id).catch(() => {});
    n++;
  }
  return n;
}

/** How many documents each account has (owner id -> count), for the admin's user list. */
export async function countByOwner() {
  const out = {};
  for (const m of await readAllMeta()) out[ownerOf(m)] = (out[ownerOf(m)] ?? 0) + 1;
  return out;
}
