// API tokens: a way in for things that can't sign in with a password and a cookie: a scanner script, a phone shortcut,
// an automation that forwards attachments. A token belongs to one account and is sent as "Authorization: Bearer dl_…".
//
//  - Shown once, when made. Only its SHA-256 is stored (data/tokens.json, owner-only), so the file can't be replayed.
//  - Two scopes: "upload" can add documents and follow their jobs, nothing else (what a scanner needs, and all a
//    leaked one gives away); "full" can use the library like its owner does in the page.
//  - Neither can touch the account itself: passwords, other tokens, the AI provider's key, other users (lib/auth.js).
//  - A token stops working when it is revoked, when its account is disabled or deleted, or has its password reset by an admin.
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile, stat } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { TOKENS_FILE } from "./paths.js";
import { HttpError } from "./schemas.js";

export const TOKEN_PREFIX = "dl_";
export const SCOPES = ["upload", "full"];
const MAX_PER_USER = 20;
const TOUCH_MS = 10 * 60_000; // "last used" is recorded at most this often
const sha = (t) => createHash("sha256").update(t).digest("hex");

let cache = { sig: null, tokens: [] };
let writing = Promise.resolve();
async function load() {
  let st;
  try { st = await stat(TOKENS_FILE); } catch { cache = { sig: "none", tokens: [] }; return cache.tokens; }
  const sig = `${st.mtimeMs}:${st.size}`;
  if (cache.sig !== sig) {
    let parsed = {};
    try { parsed = JSON.parse(await readFile(TOKENS_FILE, "utf8")); } catch { /* unreadable: no tokens work until it is fixed */ }
    cache = { sig, tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [] };
  }
  return cache.tokens;
}
function mutate(fn) {
  const run = writing.then(async () => {
    const tokens = structuredClone(await load());
    const out = await fn(tokens);
    const tmp = new URL(`tokens.json.${process.pid}.${Date.now()}.tmp`, TOKENS_FILE);
    await writeFile(tmp, JSON.stringify({ tokens }, null, 2), { mode: 0o600 });
    await replaceFile(tmp, TOKENS_FILE);
    cache.sig = null;
    return out;
  });
  writing = run.catch(() => {});
  return run;
}

const view = (t) => ({ id: t.id, name: t.name, scope: t.scope, hint: t.hint, created: t.created, last_used: t.last_used ?? null });

export async function listTokens(userId) {
  return (await load()).filter((t) => t.user_id === userId).map(view);
}

/** Make a token. Returns its public view plus `token`, the secret itself: the only time it is ever available. */
export async function createToken(userId, { name, scope = "upload" } = {}) {
  const label = typeof name === "string" ? name.trim().replace(/\s+/g, " ").slice(0, 60) : "";
  if (!label) throw new HttpError(400, "Give the token a name that says what uses it (e.g. “Scanner”)");
  if (!SCOPES.includes(scope)) throw new HttpError(400, `scope must be one of: ${SCOPES.join(", ")}`);
  const secret = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return mutate((tokens) => {
    if (tokens.filter((t) => t.user_id === userId).length >= MAX_PER_USER) throw new HttpError(429, `You already have ${MAX_PER_USER} tokens; revoke one first`);
    const t = { id: randomBytes(8).toString("hex"), user_id: userId, name: label, scope, hash: sha(secret), hint: secret.slice(-4), created: new Date().toISOString() };
    tokens.push(t);
    return { ...view(t), token: secret };
  });
}

export async function revokeToken(userId, id) {
  return mutate((tokens) => {
    const i = tokens.findIndex((t) => t.id === id && t.user_id === userId);
    if (i < 0) throw new HttpError(404, "No such token");
    tokens.splice(i, 1);
  });
}

/** Every token of an account (the account was deleted, or an admin reset its password). Returns how many. */
export async function revokeTokensFor(userId) {
  if (!(await load()).some((t) => t.user_id === userId)) return 0;
  return mutate((tokens) => {
    const before = tokens.length;
    for (let i = tokens.length - 1; i >= 0; i--) if (tokens[i].user_id === userId) tokens.splice(i, 1);
    return before - tokens.length;
  });
}

/** The token record for a secret sent by a client ({id, user_id, name, scope}), or null. Notes when it was last used. */
export async function findToken(secret) {
  if (typeof secret !== "string" || !secret.startsWith(TOKEN_PREFIX) || secret.length < 40 || secret.length > 100) return null;
  const hash = sha(secret);
  const t = (await load()).find((x) => x.hash === hash); // a 256-bit random secret: nothing to learn from how long the comparison takes
  if (!t) return null;
  if (!t.last_used || Date.now() - Date.parse(t.last_used) > TOUCH_MS) {
    mutate((tokens) => { const x = tokens.find((y) => y.id === t.id); if (x) x.last_used = new Date().toISOString(); }).catch(() => {});
  }
  return { id: t.id, user_id: t.user_id, name: t.name, scope: t.scope };
}

// What a token may call. "upload": add documents and follow them. "full": the library, but never the account itself.
const UPLOAD_ALLOWED = [/^POST \/api\/jobs$/, /^GET \/api\/jobs(\/[^/]+)?$/, /^GET \/api\/(me|filetypes|schemas|health)$/];
const NEVER = [/^\/api\/auth\//, /^\/api\/users(\/|$)/, /^\/api\/registration$/, /^\/api\/connection(\/|$)/, /^\/api\/org-connection(\/|$)/, /^\/api\/tokens(\/|$)/, /^\/api\/webhooks(\/|$)/];
export function tokenMayCall(scope, method, path) {
  if (NEVER.some((re) => re.test(path))) return false;
  return scope === "full" || UPLOAD_ALLOWED.some((re) => re.test(`${method} ${path}`));
}
