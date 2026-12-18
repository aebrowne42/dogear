// Accounts: data/users.json, one entry per user. Passwords are hashed with scrypt (node:crypto, no dependency).
//
//  - Hash format "scrypt$N$r$p$salt$hash" (base64url), so the cost can be raised later without breaking stored hashes.
//    N=2^15, r=8, p=3 is one of OWASP's recommended scrypt settings (32 MiB per hash).
//  - A login for an unknown username still runs one scrypt, so response time doesn't reveal which usernames exist.
//  - Writes are serialised and atomic (temp file + rename); the file is re-read when its mtime changes, so the CLI
//    (scripts/users.mjs) can edit accounts while the server runs.
//  - An account someone made for themselves while new accounts need approval is saved with `pending: true` and
//    `disabled: true`: everything that keeps a disabled account out keeps it out too, in older versions as well.
//    Enabling it (an admin's "Approve") clears both.
import { scrypt as scryptCb, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, stat } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { promisify } from "node:util";
import { USERS_FILE } from "./paths.js";
import { HttpError } from "./schemas.js";

const scrypt = promisify(scryptCb);
const COST = { N: 1 << 15, r: 8, p: 3 };
const KEYLEN = 32;
const maxmem = (c) => 256 * c.N * c.r; // scrypt needs 128*N*r bytes; leave headroom

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;
const ROLES = ["admin", "user"];

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, KEYLEN, { ...COST, maxmem: maxmem(COST) });
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored ?? "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const expected = Buffer.from(parts[5], "base64url");
  const key = await scrypt(String(password).normalize("NFKC"), Buffer.from(parts[4], "base64url"), expected.length, { N, r, p, maxmem: maxmem({ N, r }) });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// Used when the username doesn't exist, so failed logins take the same time either way.
let dummyHash = null;
const getDummy = async () => (dummyHash ??= await hashPassword(randomBytes(12).toString("hex")));

/** Readable random password for new accounts and resets: 4 groups of 5 from an unambiguous alphabet (~100 bits). */
export function generatePassword() {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const out = [];
  for (let g = 0; g < 4; g++) {
    let s = "";
    while (s.length < 5) {
      const b = randomBytes(1)[0];
      if (b < 256 - (256 % alphabet.length)) s += alphabet[b % alphabet.length]; // no modulo bias
    }
    out.push(s);
  }
  return out.join("-");
}

export function checkPasswordPolicy(password, username) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) throw new HttpError(400, `Password must be at least ${MIN_PASSWORD} characters`);
  if (password.length > MAX_PASSWORD) throw new HttpError(400, `Password must be at most ${MAX_PASSWORD} characters`);
  if (username && password.toLowerCase().includes(username.toLowerCase())) throw new HttpError(400, "Password must not contain the username");
  if (new Set(password).size < 5) throw new HttpError(400, "Password is too repetitive");
}

// ------------------------------------------------------------------ storage
let cache = { sig: null, users: [] };
let writing = Promise.resolve();

async function load() {
  let st;
  try { st = await stat(USERS_FILE); } catch { cache = { sig: "none", users: [] }; return cache.users; }
  const sig = `${st.mtimeMs}:${st.size}`;
  if (cache.sig !== sig) {
    const parsed = JSON.parse(await readFile(USERS_FILE, "utf8"));
    cache = { sig, users: Array.isArray(parsed.users) ? parsed.users : [] };
  }
  return cache.users;
}

async function save(users) {
  const tmp = new URL(`users.json.${process.pid}.${Date.now()}.tmp`, USERS_FILE);
  await writeFile(tmp, JSON.stringify({ users }, null, 2), { mode: 0o600 });
  await replaceFile(tmp, USERS_FILE);
  cache.sig = null; // re-stat on next load
}

/** Run `fn(users)` with exclusive access; whatever it returns is the result. Mutations to `users` are saved. */
function mutate(fn) {
  const run = writing.then(async () => {
    const users = structuredClone(await load());
    const result = await fn(users);
    await save(users);
    return result;
  });
  writing = run.catch(() => {});
  return run;
}

export const publicUser = (u) => u && ({
  id: u.id, username: u.username, role: u.role, disabled: !!u.disabled, created: u.created,
  last_login: u.last_login ?? null, must_change_password: !!u.must_change_password,
  pending: !!u.pending, signed_up: !!u.signed_up,
});

export async function listUsers() { return (await load()).map(publicUser); }
export async function userCount() { return (await load()).length; }
/** Accounts made by their owners that wait for an admin's approval. */
export async function pendingCount() { return (await load()).filter((u) => u.pending).length; }
export async function getUserById(id) { return (await load()).find((u) => u.id === id) ?? null; }

const cleanUsername = (u) => {
  const name = String(u ?? "").trim().toLowerCase();
  if (!USERNAME_RE.test(name)) throw new HttpError(400, "Username must be 3-32 characters: letters, digits, dot, dash or underscore, starting with a letter or digit");
  return name;
};

/**
 * `initial`: the built-in first-run password (admin / admin), allowed only because it must be changed at first sign-in.
 * `signedUp`: the person made the account themselves (registration); `pending`: and it waits for an admin's approval.
 */
export async function createUser({ username, password, role = "user", mustChange = true, initial = false, signedUp = false, pending = false }) {
  const name = cleanUsername(username);
  if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
  if (initial && !mustChange) throw new HttpError(500, "An initial password must be changed at first sign-in");
  if (!initial) checkPasswordPolicy(password, name);
  const taken = () => new HttpError(409, `The username "${name}" is taken`);
  if ((await load()).some((u) => u.username === name)) throw taken(); // before the costly hash; checked again below
  const password_hash = await hashPassword(password);
  return publicUser(await mutate((users) => {
    if (users.some((u) => u.username === name)) throw taken();
    const u = { id: `u_${randomUUID().replace(/-/g, "").slice(0, 16)}`, username: name, role, password_hash, created: new Date().toISOString(), must_change_password: !!mustChange,
      ...(signedUp ? { signed_up: true } : {}), ...(pending ? { pending: true, disabled: true } : {}) };
    users.push(u);
    return u;
  }));
}

/**
 * Username + password -> the user, or null. Disabled accounts never sign in. One still waiting for approval is told so,
 * but only when the password is right: that says nothing to someone who doesn't know it.
 */
export async function verifyLogin(username, password) {
  if (typeof username !== "string" || typeof password !== "string" || password.length > MAX_PASSWORD) return null;
  const u = (await load()).find((x) => x.username === username.trim().toLowerCase());
  if (!u) { await verifyPassword(password, await getDummy()); return null; }
  const ok = await verifyPassword(password, u.password_hash);
  if (ok && u.pending) throw new HttpError(403, "Your account is waiting for an admin to approve it. Try again later.", "pending_approval");
  if (!ok || u.disabled) return null;
  await mutate((users) => { const x = users.find((y) => y.id === u.id); if (x) x.last_login = new Date().toISOString(); });
  return u;
}

export async function setPassword(id, password, { mustChange = false } = {}) {
  const u = await getUserById(id);
  if (!u) throw new HttpError(404, "User not found");
  checkPasswordPolicy(password, u.username);
  const password_hash = await hashPassword(password);
  return publicUser(await mutate((users) => {
    const x = users.find((y) => y.id === id);
    if (!x) throw new HttpError(404, "User not found");
    x.password_hash = password_hash;
    x.must_change_password = !!mustChange;
    x.password_changed = x.sessions_valid_after = new Date().toISOString(); // every earlier session ends (works across processes)
    return x;
  }));
}

const activeAdmins = (users) => users.filter((u) => u.role === "admin" && !u.disabled);

export async function updateUser(id, { role, disabled }) {
  if (role !== undefined && !ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
  if (disabled !== undefined && typeof disabled !== "boolean") throw new HttpError(400, "disabled must be true or false");
  return publicUser(await mutate((users) => {
    const x = users.find((y) => y.id === id);
    if (!x) throw new HttpError(404, "User not found");
    const wasAdmin = x.role === "admin" && !x.disabled;
    if (role !== undefined) x.role = role;
    if (disabled !== undefined) x.disabled = disabled;
    if (disabled === false) delete x.pending; // enabling an account that waited for approval approves it
    if (wasAdmin && activeAdmins(users).length === 0) throw new HttpError(409, "There must always be at least one active admin");
    return x;
  }));
}

export async function deleteUser(id) {
  return mutate((users) => {
    const i = users.findIndex((y) => y.id === id);
    if (i < 0) throw new HttpError(404, "User not found");
    const [gone] = users.splice(i, 1);
    if (gone.role === "admin" && !gone.disabled && activeAdmins(users).length === 0) throw new HttpError(409, "There must always be at least one active admin");
    return publicUser(gone);
  });
}
