// Document webhooks: the library POSTs a JSON event to the user's own endpoint (Zapier, Make, n8n, a script of their own)
// when a document has been read, or flagged for review. What was read travels with it, so the receiver can put it in a
// spreadsheet, an accounting system or a chat without calling back.
//
// - Each endpoint has its own secret (shown once). Every delivery is signed: X-Library-Signature is
//   "sha256=" + HMAC-SHA256(secret, "<X-Library-Timestamp>.<body>"), so the receiver can check where it came from and
//   refuse old replays.
// - The same network rules as the digest webhook (lib/notify.js): http(s) only, no redirects, a 10 s limit, and no
//   private-network addresses unless the account is an admin (or NOTIFY_ALLOW_PRIVATE=1). Checked when saved and again
//   on every delivery.
// - Delivery never holds up reading: it happens after the document is saved, with two retries (after 10 s and 60 s). The
//   outcome of the last delivery is kept on the endpoint, for the settings page.
// - API tokens can't list, add or change endpoints (lib/tokens.js NEVER): a leaked token must not be able to send every
//   future document somewhere else.
import { createHmac, randomBytes } from "node:crypto";
import { getPrefs, setPref } from "./prefs.js";
import { checkWebhookUrl, allowPrivateFor } from "./notify.js";
import { HttpError } from "./schemas.js";

export const EVENTS = ["document.read", "document.flagged"];
export const MAX_HOOKS = 5;
const DATA_MAX = 256 * 1024; // what was read is left out above this (a statement with thousands of rows); fetch it by id instead
const RETRY_MS = (process.env.WEBHOOK_RETRY_MS ?? "10000,60000").split(",").map(Number).filter((x) => x >= 0);
const KEY = "webhooks";

const view = (x) => ({ id: x.id, url: x.url, events: x.events, created: x.created, hint: x.secret.slice(-4), last: x.last ?? null });
const hooksOf = async (userId) => (await getPrefs(userId))[KEY] ?? [];

export async function listHooks(user) {
  return (await hooksOf(user.id)).map(view);
}

function cleanEvents(events) {
  const list = Array.isArray(events) ? [...new Set(events.filter((e) => EVENTS.includes(e)))] : [];
  if (!list.length) throw new HttpError(400, `Choose at least one event: ${EVENTS.join(", ")}`);
  return list;
}

/** Add an endpoint. Returns it with its secret: the only time the secret is shown. */
export async function addHook(user, { url, events } = {}) {
  const checked = (await checkWebhookUrl(url, { allowPrivate: allowPrivateFor(user) })).toString();
  const evs = cleanEvents(events ?? EVENTS);
  const hook = { id: randomBytes(6).toString("hex"), url: checked, events: evs, secret: `whsec_${randomBytes(24).toString("base64url")}`, created: new Date().toISOString() };
  await setPref(user.id, KEY, (cur = []) => {
    if (cur.length >= MAX_HOOKS) throw new HttpError(429, `At most ${MAX_HOOKS} webhooks per account`);
    if (cur.some((x) => x.url === checked)) throw new HttpError(409, "That address is already set up");
    return [...cur, hook];
  });
  return { ...view(hook), secret: hook.secret };
}

export async function updateHook(user, id, { events } = {}) {
  const evs = cleanEvents(events);
  let found = null;
  await setPref(user.id, KEY, (cur = []) => cur.map((x) => (x.id === id ? (found = { ...x, events: evs }) : x)));
  if (!found) throw new HttpError(404, "No such webhook");
  return view(found);
}

export async function removeHook(user, id) {
  let gone = false;
  await setPref(user.id, KEY, (cur = []) => { const next = cur.filter((x) => x.id !== id); gone = next.length !== cur.length; return next.length ? next : null; });
  if (!gone) throw new HttpError(404, "No such webhook");
}

/** The signature a receiver should compute to check a delivery. */
export const sign = (secret, timestamp, body) => `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

/** One POST. Resolves {ok, status?, error?}; never throws. */
async function post(hook, event, payload, user, { timeoutMs = 10000 } = {}) {
  const body = JSON.stringify({ event, delivered_at: new Date().toISOString(), ...payload });
  const ts = String(Math.floor(Date.now() / 1000));
  try {
    const url = await checkWebhookUrl(hook.url, { allowPrivate: allowPrivateFor(user) });
    const res = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), body,
      headers: { "Content-Type": "application/json", "User-Agent": "dogear-webhooks", "X-Library-Event": event,
        "X-Library-Delivery": randomBytes(8).toString("hex"), "X-Library-Timestamp": ts, "X-Library-Signature": sign(hook.secret, ts, body) },
    });
    await res.arrayBuffer().catch(() => {}); // let the connection go
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: `answered ${res.status}${res.status >= 300 && res.status < 400 ? " (a redirect; use the final address)" : ""}` };
  } catch (e) {
    return { ok: false, error: e.name === "TimeoutError" ? "took longer than 10 s to answer" : e instanceof HttpError ? e.message : `couldn't be reached (${e.cause?.code ?? e.message})` };
  }
}

async function noteResult(userId, id, event, out) {
  const last = { at: new Date().toISOString(), event, ok: out.ok, ...(out.status ? { status: out.status } : {}), ...(out.error ? { error: out.error } : {}) };
  await setPref(userId, KEY, (cur = []) => (cur.length ? cur.map((x) => (x.id === id ? { ...x, last } : x)) : null)).catch(() => {});
}

/** A sample delivery, for the "Send a test" button. */
export async function testHook(user, id) {
  const hook = (await hooksOf(user.id)).find((x) => x.id === id);
  if (!hook) throw new HttpError(404, "No such webhook");
  const out = await post(hook, "ping", { message: "A test from your Dogear library. Real events carry a document." }, user);
  await noteResult(user.id, id, "ping", out);
  return out;
}

/** What an event says about a document. */
export function documentPayload(rec, { replaced = false } = {}) {
  const json = JSON.stringify(rec.data ?? null);
  const big = json.length > DATA_MAX;
  return {
    document: {
      id: rec.id, filename: rec.filename, created: rec.created, replaced,
      ...(rec.no_ai ? { no_ai: true } : {}), // kept away from AI here: the receiver can do the same
      type: { id: rec.schema_id, name: rec.schema_name },
      tags: rec.tags ?? [], needs_review: !!rec.needs_review && !rec.reviewed, review_reasons: rec.review_reasons ?? [],
      core: rec.core ?? null, summary: rec.summary?.headline ?? null,
      data: big ? null : rec.data ?? null, ...(big ? { data_omitted: `larger than ${DATA_MAX / 1024} KB; fetch it with GET /api/results/${rec.id}` } : {}),
    },
  };
}

/**
 * Tell this account's endpoints that a document was saved. Returns at once; deliveries (and their retries) carry on in
 * the background. `rec` is the full record.
 */
export async function emitDocument(user, rec, { replaced = false } = {}) {
  const hooks = await hooksOf(user.id);
  if (!hooks.length || !rec) return 0;
  const events = ["document.read", ...(rec.needs_review && !rec.reviewed ? ["document.flagged"] : [])];
  const payload = documentPayload(rec, { replaced });
  let sent = 0;
  for (const hook of hooks) for (const event of events.filter((e) => hook.events.includes(e))) {
    sent++;
    (async () => {
      let out = await post(hook, event, payload, user);
      for (const wait of RETRY_MS) {
        if (out.ok || (out.status >= 400 && out.status < 500 && out.status !== 408 && out.status !== 429)) break; // the receiver said no: asking again won't change it
        await new Promise((r) => setTimeout(r, wait).unref?.());
        out = await post(hook, event, payload, user);
      }
      await noteResult(user.id, hook.id, event, out);
    })().catch((e) => console.warn("webhook delivery failed:", e.message));
  }
  return sent;
}
