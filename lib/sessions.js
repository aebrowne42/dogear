// Signed-in sessions. The browser holds a random 256-bit token in an HttpOnly cookie; the server keeps only its SHA-256,
// so a copy of data/sessions.json cannot be replayed as a login. Sessions survive restarts (persisted, debounced).
//
// Expiry: a session ends after IDLE_DAYS without use, and in any case ABSOLUTE_DAYS after sign-in.
// Changing a password ends the user's other sessions; disabling or deleting a user ends all of them.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { SESSIONS_FILE } from "./paths.js";

const IDLE_MS = (Number(process.env.SESSION_IDLE_DAYS) || 7) * 86400_000;
const ABSOLUTE_MS = (Number(process.env.SESSION_MAX_DAYS) || 30) * 86400_000;
const TOUCH_MS = 10 * 60_000; // record "last seen" at most this often (it's what idle expiry uses)

const sha = (t) => createHash("sha256").update(t).digest("hex");
const sessions = new Map(); // sha(token) -> {user_id, created, seen}

try {
  const saved = JSON.parse(readFileSync(SESSIONS_FILE, "utf8"));
  for (const [k, v] of Object.entries(saved.sessions ?? {})) sessions.set(k, v);
} catch { /* first run, or unreadable: everyone signs in again */ }

let timer = null;
function persist() {
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    try {
      const tmp = new URL(`sessions.json.${process.pid}.tmp`, SESSIONS_FILE);
      await writeFile(tmp, JSON.stringify({ sessions: Object.fromEntries(sessions) }), { mode: 0o600 });
      await replaceFile(tmp, SESSIONS_FILE);
    } catch (e) { console.error("Could not save sessions:", e.message); }
  }, 250);
  timer.unref?.();
}

const expired = (s, now) => now - s.seen > IDLE_MS || now - s.created > ABSOLUTE_MS;

export function createSession(userId) {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  sessions.set(sha(token), { user_id: userId, created: now, seen: now });
  persist();
  return token;
}

/** The session for a cookie token, or null. Touches its last-seen time. */
export function getSession(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const k = sha(token), s = sessions.get(k), now = Date.now();
  if (!s) return null;
  if (expired(s, now)) { sessions.delete(k); persist(); return null; }
  if (now - s.seen > TOUCH_MS) { s.seen = now; persist(); }
  return { ...s, key: k };
}

export function destroySession(token) {
  if (typeof token === "string" && sessions.delete(sha(token))) persist();
}

/** End every session of a user, except optionally the one with key `keepKey` (the caller's own, after a password change). */
export function destroyUserSessions(userId, keepKey = null) {
  let n = 0;
  for (const [k, s] of sessions) if (s.user_id === userId && k !== keepKey) { sessions.delete(k); n++; }
  if (n) persist();
  return n;
}

export const SESSION_MAX_AGE_S = Math.floor(ABSOLUTE_MS / 1000);

setInterval(() => {
  const now = Date.now();
  let n = 0;
  for (const [k, s] of sessions) if (expired(s, now)) { sessions.delete(k); n++; }
  if (n) persist();
}, 3600_000).unref();
