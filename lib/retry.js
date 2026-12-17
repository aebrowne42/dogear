// Documents saved while the model was off or failing (`unread`, see lib/noai.js) are read once it answers again.
//
// Every minute, for each account with such documents: is its model there? (LM Studio is asked for its model list; that
// costs nothing.) Then they are queued like uploads, one first and, once that worked, a few at a time.
//   offline   nothing answered: tried again whenever the model is back, however long that takes
//   failed    the model answered but the reading failed (busy, rate-limited, overloaded, an unusable answer): tried again after
//             1, 5, 30, 120 and 360 minutes, then left for a person ("Read now")
//   other     no provider chosen, a wrong key, a document the model declines: only a change in settings can help, so
//             these wait for one (retryNow, when a provider is saved) or for a person
// Documents whose values were typed in by hand meanwhile are left alone.
import { listUnread, readSource, updateResult } from "./store.js";
import { submitJob, beingRead } from "./jobs.js";
import { llmHealth } from "./extract.js";

const WAITS_MIN = [1, 5, 30, 120, 360];
const AT_ONCE = 5;
const CLOUD_OFFLINE_MS = 5 * 60_000; // a cloud provider can't be asked "are you there?" for free, so not every minute
let resolveUser = async () => null;
const works = new Map(); // user id -> did the last reading of one of these succeed?

/** May this document be tried (again) at `now`? `meta`: its list metadata. */
export function isDue(meta, now = Date.now()) {
  const u = meta.unread;
  if (!u?.retry || meta.no_ai || meta.edits?.length) return false;
  if (u.offline || !u.attempts) return true;
  return u.attempts <= WAITS_MIN.length && now - Date.parse(u.last) >= WAITS_MIN[u.attempts - 1] * 60_000;
}

/** Queue one waiting document for reading, as the type it was added with. */
export async function readNow(user, meta, schemaId = null) {
  return submitJob({ user, filename: meta.filename, schemaId: schemaId ?? meta.unread?.wanted ?? "auto", buf: await readSource(meta.id), mime: meta.source.mime, replaceId: meta.id });
}

/** One look at every account's waiting documents. Returns how many were queued. */
export async function retryUnread(now = Date.now()) {
  const byOwner = new Map();
  for (const m of await listUnread()) if (m.source) byOwner.set(m.owner, [...(byOwner.get(m.owner) ?? []), m]);
  let queued = 0;
  for (const [owner, docs] of byOwner) {
    if (docs.some((m) => beingRead(m.id))) continue; // the ones from last time are still being read
    let due = docs.filter((m) => isDue(m, now)).sort((a, b) => a.created.localeCompare(b.created));
    if (!due.length) continue;
    const user = await resolveUser(owner);
    const health = user && await llmHealth(user);
    if (!health?.ok) { works.set(owner, false); continue; }
    if (!health.url) due = due.filter((m) => !m.unread.offline || now - Date.parse(m.unread.last) >= CLOUD_OFFLINE_MS);
    for (const m of due.slice(0, works.get(owner) ? AT_ONCE : 1)) {
      try { await readNow(user, m); queued++; } catch (e) { console.warn(`${m.filename} is still waiting to be read:`, e.message); }
    }
  }
  return queued;
}

/** Try this account's waiting documents again from the start: it asked to, or its AI provider changed. Returns how many wait. */
export async function retryNow(user) {
  let n = 0;
  for (const m of await listUnread()) {
    if (m.owner !== user.id || m.edits?.length) continue;
    await updateResult(m.id, user, (rec) => (rec.unread ? { unread: { ...rec.unread, retry: true, offline: false, attempts: 0 } } : {}));
    n++;
  }
  if (n) soon();
  return n;
}

let running = false, again = null;
async function tick() {
  if (running) return;
  running = true;
  try { await retryUnread(); } catch (e) { console.warn("looking for documents to read again failed:", e.message); }
  running = false;
}
const soon = () => { again ??= setTimeout(() => { again = null; tick(); }, 50); again.unref?.(); };

/** A document of this account was read by the model (or not): when it worked, the waiting ones follow at once. */
export function noteReading(user, ok) { works.set(user.id, ok); if (ok) soon(); }

export function startRetries({ resolve, everyMs = Number(process.env.AI_RETRY_MS) || 60_000 } = {}) {
  resolveUser = resolve;
  setInterval(tick, everyMs).unref();
}
