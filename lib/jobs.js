import { randomUUID } from "node:crypto";
import { writeFile, readFile, rm, stat } from "node:fs/promises";
import { extract } from "./extract.js";
import { saveResult, saveSource, updateResult, getResult } from "./store.js";
import { assertAiAllowed } from "./noai.js";
import { HttpError } from "./schemas.js";
import { llmScope } from "./llm.js";
import { saveText } from "./doctext.js";
import { SPOOL_DIR } from "./paths.js";
import { sql } from "./db.js";

// Work that takes a while becomes a job: the POST returns at once and the page polls. This keeps every HTTP request short
// (Cloudflare drops requests after ~100s) and lets a single local model serve everyone in turn.
//
// Two lanes, each doing one thing at a time:
//   main        model work: reading uploads, summaries, questions, schema suggestions
//   background  long jobs that don't need the reading model: rebuilding text indexes, making embeddings
// so an hour of embedding never holds up an upload or a question.
//
// In the main lane, questions and other things a person is waiting for go first; then accounts take turns, so one
// account's folder of 2,000 files doesn't make everyone else wait for all of it.
//
// Uploads are written to data/spool/ (and listed in SQLite) as they arrive, so the page can be closed and a restart
// picks them up again. Regular accounts have an hourly number of model readings: uploads past it wait in the queue for
// the next free slot instead of being refused, leaving a few readings each hour (HOURLY_RESERVE) for questions.
const MAX_TASKS_TOTAL = Number(process.env.MAX_QUEUED_JOBS) || 20;        // tasks people asked for, waiting, all accounts
const MAX_ACTIVE_PER_USER = Number(process.env.MAX_ACTIVE_PER_USER) || 3; // tasks (questions, summaries...) per account
export const RATE_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR) || 30;
const RESERVE = process.env.HOURLY_RESERVE != null && process.env.HOURLY_RESERVE !== "" ? Math.max(0, Number(process.env.HOURLY_RESERVE) || 0) : Math.floor(RATE_PER_HOUR / 5);
const MAX_UPLOADS_PER_USER = Number(process.env.MAX_QUEUED_UPLOADS) || 5000;
const SPOOL_MAX_BYTES = (Number(process.env.SPOOL_MAX_MB) || 4096) * 2 ** 20; // per account
const JOB_TTL_MS = 60 * 60 * 1000;
const HOUR = 3600_000;

const jobs = new Map(); // id -> job (what the page sees)
const lanes = { main: { pending: [], working: false, timer: null }, background: { pending: [], working: false, timer: null } };
const stamps = new Map(); // user id -> times (ms) of model readings counted this hour
const lastServed = new Map(); // user id -> when the main lane last started one of their bulk tasks (taking turns)
let hooks = { resolveUser: async () => null, afterSave: async () => {}, afterReading: () => {}, inboxFailed: async () => {} };

const isActive = (j) => j.status === "queued" || j.status === "running";
const fresh = (id, now = Date.now()) => (stamps.get(id) ?? []).filter((t) => now - t < HOUR);

/**
 * Set by the server at startup. `resolveUser(id)`: the account a spooled upload belongs to (null if it's gone).
 * `afterSave(user, resultId, {replaced})`: once a document is stored and read (queue its summary, its embeddings).
 * `afterReading(user, worked)`: the model was asked to read an upload; did it work? (lib/retry.js)
 * `inboxFailed(spool, buf, why)`: a file from the watched folder that can't be opened (lib/inbox.js sets it aside).
 */
export function setJobHooks(h) { hooks = { ...hooks, ...h }; }

// ------------------------------------------------------------------ limits
/** Room for one more task (not an upload): the server-wide cap, the account's in-progress cap and its hourly number. */
function checkTaskLimits(user, internal, cost) {
  if (internal) return null;
  const waiting = [...jobs.values()].filter((j) => isActive(j) && j.kind === "task" && !j.internal);
  if (waiting.length >= MAX_TASKS_TOTAL) throw new HttpError(503, "The server is busy; try again in a few minutes");
  if (user.admin) return null;
  const mine = waiting.filter((j) => j.owner === user.id).length;
  if (mine >= MAX_ACTIVE_PER_USER) throw new HttpError(429, `You already have ${mine} things in progress; wait for one to finish`);
  const now = Date.now(), used = fresh(user.id, now);
  if (used.length + cost > RATE_PER_HOUR) {
    const left = Math.max(0, RATE_PER_HOUR - used.length);
    throw new HttpError(429, cost > 1 ? `That needs ${cost} model readings and ${left} ${left === 1 ? "is" : "are"} left this hour; try fewer documents, or later` : "Hourly upload limit reached; try again later", "hourly_limit");
  }
  const marks = Array.from({ length: cost }, (_, k) => now + k * 1e-3); // distinct values, so each can be given back
  stamps.set(user.id, [...used, ...marks]);
  return marks;
}
/** Give back hourly readings a job held but didn't use (a document read without the model, a question answered early). */
function refund(owner, marks) {
  const list = stamps.get(owner);
  if (!list || !marks?.length) return;
  for (const m of marks) { const i = list.indexOf(m); if (i >= 0) list.splice(i, 1); }
}
/** When an upload of this account may start: now (0) or the time a reading frees up. Admins: now. */
function uploadStartsAt(user, now = Date.now()) {
  if (!user || user.admin) return 0;
  const used = fresh(user.id, now).sort((a, b) => a - b);
  const room = Math.max(1, RATE_PER_HOUR - RESERVE);
  if (used.length < room) return 0;
  return used[used.length - room] + HOUR; // the reading that has to age out first
}

// ------------------------------------------------------------------ what the page sees
function position(job) {
  if (job.status !== "queued") return 0;
  const k = lanes[job.lane].pending.findIndex((t) => t.job === job);
  return k < 0 ? 0 : k + 1;
}
const view = (job) => ({
  id: job.id, filename: job.filename, status: job.status, kind: job.kind,
  position: position(job),
  result_id: job.result_id ?? null, error: job.error ?? null,
  ...(job.waiting && job.status === "queued" ? { waiting: job.waiting } : {}),
  ...(job.progress ? { progress: job.progress } : {}),
  ...(job.unread ? { unread: job.unread } : {}), // saved, but not read: why
  ...(job.no_ai ? { no_ai: true } : {}),
  ...(job.result !== undefined ? { result: job.result } : {}),
});

// ------------------------------------------------------------------ uploads (spooled)
const spoolFile = (id) => new URL(`${id}.bin`, SPOOL_DIR);
function spoolBytes(owner) {
  let n = 0;
  for (const t of lanes.main.pending) if (t.spool && t.job.owner === owner) n += t.spool.bytes;
  return n;
}

/**
 * Queue an upload. `replaceId`: re-read an already stored document (same result id) under a different schema instead
 * of creating a new result. `tags`: put on the new result (a re-read keeps the document's own tags). `opts`: passed to
 * extract (e.g. {remap: true} to match a table's columns again). `sha256`: the file's fingerprint (for duplicates).
 * `noAi`: keep it away from AI (lib/noai.js). `inbox`: {username, name} of a file that came from the watched folder.
 */
export async function submitJob({ user, filename, schemaId, buf, mime, replaceId = null, tags = [], opts = {}, sha256 = null, noAi = false, inbox = null }) {
  const mine = lanes.main.pending.filter((t) => t.spool && t.job.owner === user.id);
  if (mine.length >= MAX_UPLOADS_PER_USER) throw new HttpError(429, `You already have ${mine.length} files waiting to be read; wait for some to finish`);
  if (spoolBytes(user.id) + buf.length > SPOOL_MAX_BYTES) throw new HttpError(429, "Your files waiting to be read already take up all the space set aside for them; wait for some to finish");
  const id = randomUUID();
  const spool = { id, owner: user.id, filename, schemaId, mime, tags, replaceId, opts, sha256, ...(noAi ? { noAi: true } : {}), ...(inbox ? { inbox } : {}), bytes: buf.length, created: Date.now() };
  await writeFile(spoolFile(id), buf);
  sql("INSERT INTO queue (id, owner, created, json) VALUES (?, ?, ?, ?)").run(id, user.id, spool.created, JSON.stringify(spool));
  return view(enqueueUpload(spool, user));
}
function enqueueUpload(spool, user = null) {
  const job = { id: spool.id, owner: spool.owner, filename: spool.filename, status: "queued", created: spool.created, kind: "upload", lane: "main", replaces: spool.replaceId ?? null, ...(spool.noAi ? { no_ai: true } : {}) };
  jobs.set(job.id, job);
  lanes.main.pending.push({ job, spool, user, priority: 1 });
  pump("main");
  return job;
}
async function unspool(id) {
  sql("DELETE FROM queue WHERE id = ?").run(id);
  await rm(spoolFile(id), { force: true });
}

/** Uploads still waiting from before a restart: queued again, in the order they came. Returns how many. */
export async function resumeUploads() {
  let n = 0;
  for (const row of sql("SELECT id, json FROM queue ORDER BY created").all()) {
    if (jobs.has(row.id)) continue;
    try {
      const spool = JSON.parse(row.json);
      await stat(spoolFile(row.id));
      enqueueUpload(spool);
      n++;
    } catch { await unspool(row.id); } // its bytes are gone: nothing to read
  }
  return n;
}

/** An upload of this account waiting with exactly these bytes, or null. */
export function queuedWithHash(user, sha256) {
  const t = lanes.main.pending.find((x) => x.spool && x.job.owner === user.id && x.spool.sha256 === sha256);
  return t ? view(t.job) : null;
}

/** Is this stored document waiting to be read (again), or being read now? */
export const beingRead = (resultId) => [...jobs.values()].some((j) => j.replaces === resultId && isActive(j));

// ------------------------------------------------------------------ tasks (in memory)
/**
 * Other work waits in a lane too: on the main lane (default) model work such as a summary, a schema suggestion or a
 * question; on the "background" lane, long work that doesn't hold up the main one. `run(progress, {refundUnused})` may
 * report progress ({done, total}). `internal`: queued by the server itself (no limits; after what people asked for).
 * `ref`: what the task is about (e.g. "summary:<result id>"), so the page can find work in progress (activeJobFor).
 * `cost`: model readings it counts as this hour (e.g. one per document asked); refundUnused(n) gives back what it
 * didn't need. A task that made no model call at all counts nothing.
 */
export function submitTask({ user, label, run, internal = false, ref = null, lane = "main", cost = 1 }) {
  const marks = checkTaskLimits(user, internal || lane === "background", cost);
  const job = { id: randomUUID(), owner: user.id, filename: label, status: "queued", created: Date.now(), ref, kind: "task", lane, internal: internal || lane === "background" };
  jobs.set(job.id, job);
  lanes[lane].pending.push({ job, run, user, marks, priority: internal ? 1 : 0 });
  pump(lane);
  return view(job);
}

/** The account's queued or running task with this `ref`, or null. `status`: only one in that state. */
export function activeJobFor(user, ref, status = null) {
  for (const job of jobs.values()) if (job.owner === user.id && job.ref === ref && isActive(job) && (!status || job.status === status)) return view(job);
  return null;
}

export function getJob(id, user) {
  const job = jobs.get(id);
  if (!job || job.owner !== user.id) throw new HttpError(404, "Job not found");
  return view(job);
}
/** The account's jobs, oldest first: everything waiting or running, and what finished in the last hour. */
export function listJobs(user) {
  return [...jobs.values()].filter((j) => j.owner === user.id).sort((a, b) => a.created - b.created).map(view);
}

// ------------------------------------------------------------------ running
/** The next task of a lane: interactive work first; then accounts take turns. Uploads over the hour wait. */
async function pick(laneName) {
  const lane = lanes[laneName];
  const now = Date.now();
  let best = -1, wake = Infinity;
  const owners = new Map(); // owner -> index of their first task that may start
  for (let k = 0; k < lane.pending.length; k++) {
    const t = lane.pending[k];
    if (t.priority === 0) { best = k; break; }
    if (t.spool) {
      t.user ??= await hooks.resolveUser(t.spool.owner);
      if (!t.user) { best = k; break; } // the account is gone: taken now, to be dropped
      const at = t.spool.noAi ? 0 : uploadStartsAt(t.user, now); // no model: no hourly number to wait for
      if (at) { t.job.waiting = { reason: "hourly_limit", until: new Date(at).toISOString() }; wake = Math.min(wake, at); continue; }
      delete t.job.waiting;
    }
    if (!owners.has(t.job.owner)) owners.set(t.job.owner, k);
  }
  if (best < 0 && owners.size) {
    let next = null;
    for (const o of owners.keys()) if (next === null || (lastServed.get(o) ?? 0) < (lastServed.get(next) ?? 0)) next = o;
    best = owners.get(next);
    lastServed.set(next, now);
  }
  if (best < 0) {
    if (wake < Infinity) { clearTimeout(lane.timer); lane.timer = setTimeout(() => pump(laneName), Math.max(1000, wake - now + 50)); lane.timer.unref?.(); }
    return null;
  }
  return lane.pending.splice(best, 1)[0];
}

async function pump(laneName) {
  const lane = lanes[laneName];
  if (lane.working) return;
  lane.working = true;
  try {
    for (;;) {
      const task = await pick(laneName);
      if (!task) break;
      task.job.status = "running";
      // lib/extract.js counts the model calls made for this task; none may be made for a document kept away from AI
      const scope = { user: task.user, calls: 0, ...(task.spool?.noAi ? { noModel: true } : {}) };
      await llmScope.run(scope, () => (task.spool ? runUpload(task, scope) : runTask(task, scope)));
    }
  } finally { lane.working = false; }
}

async function runTask(task, scope) {
  const { job } = task;
  try {
    job.result = await task.run((p) => { job.progress = p; }, {
      refundUnused: (n) => { if (n > 0 && task.marks?.length) refund(job.owner, task.marks.splice(Math.max(0, task.marks.length - n))); },
    });
    job.status = "done";
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    job.status = "error";
    job.error = e instanceof HttpError ? e.message : "Internal error while doing this";
  }
  if (task.marks?.length && scope.calls === 0) refund(job.owner, task.marks); // no model call made: nothing counted
  job.finished = Date.now();
}

/** One spooled upload, inside its user's scope so model calls use that account's AI connection. */
async function runUpload(task, scope) {
  const { job, spool, user } = task;
  let mark = null, buf = null;
  try {
    if (!user) throw new HttpError(410, "The account this file belongs to no longer exists");
    const before = spool.replaceId ? await getResult(spool.replaceId, user) : null;
    if (before && !spool.noAi) assertAiAllowed(before); // marked while this reading waited in the queue
    const firstReading = !before || !!before.unread;
    if (!user.admin && !spool.noAi) { mark = Date.now(); stamps.set(user.id, [...fresh(user.id), mark]); }
    buf = await readFile(spoolFile(spool.id)).catch(() => { throw new HttpError(410, "The uploaded file is no longer there; upload it again"); });
    const { _text: text, _unread: failed, ...r } = await extract(buf, spool.mime, spool.schemaId, user, {
      ...(spool.opts ?? {}),
      noAi: !!spool.noAi,
      keepUnread: firstReading, // the model is off, or failed: the document is kept all the same, and read later (lib/retry.js)
      whole: !firstReading, // a second reading never replaces a complete one with half of one
      onProgress: (p) => { job.progress = p; },
    });
    const source = { mime: spool.mime, bytes: buf.length, pages: r.page_count };
    // the text index for "Ask your documents": never fails the document
    const keepText = (id) => saveText(id, job.owner, text, { mime: spool.mime }).catch((e) => console.warn("text index not saved:", e.message));
    if (failed) job.unread = failed.why;
    const now = new Date().toISOString();
    // a failure because nothing answered isn't held against the document: it is tried as soon as the model is back
    const unread = failed && { since: before?.unread?.since ?? now, last: now, ...failed, wanted: spool.schemaId, attempts: (before?.unread?.attempts ?? 0) + (failed.offline ? 0 : 1) };
    if (failed && scope.calls && failed.offline) scope.calls = 0; // no model saw it: not counted
    if (before && failed) {
      await updateResult(before.id, user, (rec) => (rec.no_ai ? {} : { unread })); // still waiting; whatever was typed in by hand stays
      job.result_id = before.id;
    } else if (before) {
      await updateResult(spool.replaceId, user, (rec) => {
        if (!spool.noAi) assertAiAllowed(rec); // marked while the model was reading it: the reading is dropped
        return { table: undefined, reading: undefined, unread: undefined, ...r, source, reviewed: false, original_data: undefined, // a new reading replaces any hand edits (the log stays)
          ...(firstReading ? {} : { reclassified: true, reclassified_from: rec.schema_id }) }; // keeps what it was, for tuning detection later
      });
      job.result_id = spool.replaceId;
      await keepText(spool.replaceId);
    } else {
      const id = randomUUID();
      await saveSource(id, buf, job.owner); // keep the original so the user can check any figure against it
      job.result_id = (await saveResult({ id, owner: job.owner, filename: job.filename, source, ...(spool.tags?.length ? { tags: spool.tags } : {}), ...(spool.noAi ? { no_ai: true } : {}), ...(unread ? { unread } : {}), ...r })).id;
      await keepText(id);
    }
    // awaited, so whatever it queues (the automatic summary) is already in the queue when the page sees "done"
    if (!failed) try { await hooks.afterSave(user, job.result_id, { replaced: !firstReading }); } catch (e) { console.warn("after-save step failed:", e.message); }
    job.status = "done";
    if (failed || scope.calls) hooks.afterReading(user, !failed);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    job.status = "error";
    job.error = e instanceof HttpError ? e.message : "Internal error while processing this document";
    if (spool.inbox && buf) await hooks.inboxFailed(spool, buf, job.error).catch((err) => console.warn(`inbox: ${spool.filename} could not be set aside:`, err.message));
  }
  if (mark && scope.calls === 0) refund(job.owner, [mark]); // read without the model: not counted
  job.finished = Date.now();
  await unspool(spool.id).catch(() => {});
}

setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finished && now - j.finished > JOB_TTL_MS) jobs.delete(id);
  for (const [id] of stamps) { const f = fresh(id, now); if (f.length) stamps.set(id, f); else stamps.delete(id); }
}, 10 * 60 * 1000).unref();
