// Who is calling. Every API request needs a signed-in session (username + password, see lib/users.js), from
// localhost or anywhere else: there is no "local means admin" shortcut any more (in a container every request
// arrives from the Docker network anyway, so the old loopback test could not work).
//
//  - Cookie: HttpOnly (scripts can't read it), SameSite=Strict (never sent on cross-site requests, which is the CSRF
//    defence, backed by the Origin check below), Secure when the page was served over HTTPS.
//  - Login throttling: 5 wrong passwords for one username lock it for 15 minutes; 30 failures from one address in
//    15 minutes block that address. Counters are in memory (a restart clears them).
//  - Accounts flagged must_change_password can only change their password, see who they are, and sign out.
//  - Creating an account oneself (lib/serversettings.js says whether that is allowed): 10 tries per address an hour, and
//    at most 100 accounts waiting for approval at once.
import { HttpError } from "./schemas.js";
import { getUserById, verifyLogin, userCount, createUser, pendingCount } from "./users.js";
import { serverSettings } from "./serversettings.js";
import { createSession, getSession, destroySession, SESSION_MAX_AGE_S } from "./sessions.js";
import { findToken, tokenMayCall, TOKEN_PREFIX } from "./tokens.js";

export const COOKIE = "dogear_session";
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? "");
const FORCE_SECURE = /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE ?? "");

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Served over HTTPS? Only ever ADDS the Secure flag, so trusting X-Forwarded-Proto here can't weaken anything. */
const isHttps = (req) => FORCE_SECURE || req.socket.encrypted || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";

export function sessionCookie(req, token) {
  return [`${COOKIE}=${token}`, `Path=${req.basePath || "/"}`, "HttpOnly", "SameSite=Strict", `Max-Age=${SESSION_MAX_AGE_S}`, isHttps(req) ? "Secure" : null].filter(Boolean).join("; ");
}
export const clearCookie = (req) => [`${COOKIE}=`, `Path=${req.basePath || "/"}`, "HttpOnly", "SameSite=Strict", "Max-Age=0", isHttps(req) ? "Secure" : null].filter(Boolean).join("; ");

/** The client's address. Proxy headers are only believed with TRUST_PROXY=1 (they are trivially forged otherwise). */
export function clientIp(req) {
  if (TRUST_PROXY) {
    const h = req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (h) return h;
  }
  return req.socket.remoteAddress ?? "unknown";
}

// ------------------------------------------------------------------ accounts usable only from this machine
const LOCAL_ONLY = new Set((process.env.LOCAL_ONLY_USERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

/** Straight from this machine? Cloudflare always adds these headers and a visitor can't remove them, so anything through the tunnel fails this. Independent of TRUST_PROXY. */
function isDirectLocal(req) {
  const a = req.socket.remoteAddress ?? "";
  const loopback = a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
  return loopback && !req.headers["cf-connecting-ip"] && !req.headers["cf-ray"] && !req.headers["x-forwarded-for"];
}
const blockedHere = (req, username) => LOCAL_ONLY.has(username) && !isDirectLocal(req);

// ------------------------------------------------------------------ throttling
const USER_MAX = 5, IP_MAX = 30, WINDOW_MS = 15 * 60_000;
const failures = new Map(); // "u:<name>" | "ip:<addr>" -> {count, first, until}

function blockedFor(key, max) {
  const f = failures.get(key), now = Date.now();
  if (!f) return 0;
  if (f.until && f.until > now) return f.until - now;
  if (now - f.first > WINDOW_MS) failures.delete(key);
  else if (f.count >= max) return WINDOW_MS - (now - f.first);
  return 0;
}
function recordFailure(key, max) {
  const now = Date.now();
  const f = failures.get(key);
  const next = !f || now - f.first > WINDOW_MS ? { count: 1, first: now } : { ...f, count: f.count + 1 };
  if (next.count >= max) next.until = now + WINDOW_MS;
  failures.set(key, next);
}
const SIGNUP_MAX = 10, SIGNUP_WINDOW_MS = 60 * 60_000, MAX_WAITING = 100;
const signups = new Map(); // address -> {count, first}: every try counts, made or refused
setInterval(() => {
  const now = Date.now();
  for (const [k, f] of failures) if (now - f.first > WINDOW_MS && !(f.until > now)) failures.delete(k);
  for (const [k, s] of signups) if (now - s.first > SIGNUP_WINDOW_MS) signups.delete(k);
}, 5 * 60_000).unref();

/** Check a username/password and start a session. Returns {user, token}. Throws 401 / 429 with a generic message. */
export async function login(req, { username, password }) {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  const ipKey = `ip:${clientIp(req)}`, userKey = `u:${name}`;
  const wait = Math.max(blockedFor(ipKey, IP_MAX), blockedFor(userKey, USER_MAX));
  if (wait > 0) throw new HttpError(429, `Too many failed sign-in attempts. Try again in ${Math.ceil(wait / 60_000)} minute(s).`);
  // A blocked account never has its password checked (no way to test guesses from outside), takes the same time as a
  // wrong password, and doesn't count toward its lockout (so strangers can't lock the owner out at this machine).
  const blocked = blockedHere(req, name);
  const user = await verifyLogin(blocked ? "" : name, password);
  if (!user) {
    recordFailure(ipKey, IP_MAX);
    if (name && !blocked) recordFailure(userKey, USER_MAX);
    throw new HttpError(401, "Wrong username or password");
  }
  failures.delete(userKey);
  return { user, token: createSession(user.id) };
}

/**
 * Create an account oneself, when the server allows it. Always a plain user, with the password they chose. Returns
 * {user, token} (signed in) when registration is open, {user, pending: true} when an admin must approve it first.
 */
export async function register(req, { username, password } = {}) {
  const { registration } = await serverSettings();
  if (registration === "closed") throw new HttpError(403, "This library doesn't take new accounts. Ask the person who runs it to create one for you.", "registration_closed");
  const ip = clientIp(req), now = Date.now();
  let s = signups.get(ip);
  if (!s || now - s.first > SIGNUP_WINDOW_MS) s = { count: 0, first: now };
  if (s.count >= SIGNUP_MAX) throw new HttpError(429, `Too many new accounts from this address. Try again in ${Math.ceil((SIGNUP_WINDOW_MS - (now - s.first)) / 60_000)} minute(s).`);
  s.count++;
  signups.set(ip, s);
  const pending = registration === "approval";
  if (pending && (await pendingCount()) >= MAX_WAITING) throw new HttpError(503, "Too many new accounts are waiting for approval. Try again later.");
  const user = await createUser({ username, password, role: "user", mustChange: false, signedUp: true, pending });
  return pending ? { user, pending: true } : { user, token: createSession(user.id) };
}

export function logout(req) {
  destroySession(parseCookies(req)[COOKIE]);
}

/** The signed-in user ({id, username, role, must_change_password, session}) or null. */
export async function currentUser(req) {
  const s = getSession(parseCookies(req)[COOKIE]);
  if (!s) return null;
  const u = await getUserById(s.user_id);
  const revoked = u?.sessions_valid_after && s.created < Date.parse(u.sessions_valid_after); // signed in before a password change
  if (!u || u.disabled || revoked) { destroySession(parseCookies(req)[COOKIE]); return null; }
  if (blockedHere(req, u.username)) return null; // the session stays valid at this machine
  return { id: u.id, username: u.username, role: u.role, admin: u.role === "admin", must_change_password: !!u.must_change_password, session: s.key };
}

/**
 * The account an API token belongs to, for a request that carries one ("Authorization: Bearer dl_…"); null when the
 * request has no token. Throws 401 for a token that doesn't work, 403 for a call its scope doesn't cover. A wrong token
 * counts against the caller's address like a wrong password does.
 */
async function tokenUser(req, method, path) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
  if (!m || !m[1].startsWith(TOKEN_PREFIX)) return null;
  const ipKey = `ip:${clientIp(req)}`;
  const wait = blockedFor(ipKey, IP_MAX);
  if (wait > 0) throw new HttpError(429, `Too many failed attempts. Try again in ${Math.ceil(wait / 60_000)} minute(s).`);
  const t = await findToken(m[1]);
  const u = t ? await getUserById(t.user_id) : null;
  // the same answer for every reason a token doesn't work: revoked, its account gone or disabled, or used from outside by a local-only account
  if (!u || u.disabled || u.must_change_password || blockedHere(req, u.username)) { recordFailure(ipKey, IP_MAX); throw new HttpError(401, "This API token is not valid"); }
  if (!tokenMayCall(t.scope, method, path)) {
    throw new HttpError(403, t.scope === "upload" ? "This token can only add documents (its scope is “upload”)" : "API tokens can't manage the account itself; sign in for that", "token_scope");
  }
  return { id: u.id, username: u.username, role: u.role, admin: u.role === "admin", must_change_password: false, token: { id: t.id, name: t.name, scope: t.scope } };
}

/** Resolves the caller or throws 401. `method` and `path`: what is being called, for a token's scope. */
export async function authenticate(req, method = req.method, path = "") {
  const viaToken = await tokenUser(req, method, path);
  if (viaToken) return viaToken;
  const u = await currentUser(req);
  if (!u) throw new HttpError(401, (await userCount()) ? "Sign in required" : "No accounts exist yet: create one with `npm run users -- add <name> --admin`");
  return u;
}

export function requireAdmin(user) {
  if (!user.admin) throw new HttpError(403, "Only an admin can do that");
}

/** Block cross-site writes: if the browser sent an Origin, it must be this host. */
export function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  let ok = false;
  try { ok = new URL(origin).host === req.headers.host; } catch { /* fall through */ }
  if (!ok) throw new HttpError(403, "Cross-origin request blocked");
}
