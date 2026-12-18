// Per-account settings that should follow the user to any browser (the home page layout today).
// One small JSON file per user id in data/prefs/, written atomically (temp file + rename).
import { readFile, writeFile, unlink } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { PREFS_DIR } from "./paths.js";
import { HttpError } from "./schemas.js";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const fileFor = (userId) => {
  if (!ID_RE.test(userId)) throw new HttpError(400, "Bad user id");
  return new URL(`${userId}.json`, PREFS_DIR);
};

export async function getPrefs(userId) {
  try { return JSON.parse(await readFile(fileFor(userId), "utf8")); } catch { return {}; }
}

/** Does this account keep what it adds away from AI unless told otherwise (Settings)? Applies to the watched folder and API uploads too. */
export const keepsUploadsFromAi = async (userId) => (await getPrefs(userId)).uploads_no_ai === true;

// Changes to one account's settings take turns: each reads the file, changes one key and writes it back, so two at once
// (the scheduler noting a digest it sent while the user dismisses an insight) would otherwise lose one of them.
const turns = new Map(); // user id -> the last queued change
let seq = 0;

/**
 * Set one key (value null removes it). Returns the new settings. `value` may be a function of the key's current value,
 * which runs in this account's turn: a change made from what is there now can't lose a change made at the same time.
 */
export function setPref(userId, key, value) {
  const f = fileFor(userId);
  const run = (turns.get(userId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const next = { ...(await getPrefs(userId)) };
    const v = typeof value === "function" ? value(next[key]) : value;
    if (v == null) delete next[key]; else next[key] = v;
    const tmp = new URL(`${f.pathname.split("/").pop()}.${process.pid}.${Date.now()}.${++seq}.tmp`, PREFS_DIR);
    await writeFile(tmp, JSON.stringify(next, null, 2));
    await replaceFile(tmp, f);
    return next;
  });
  const tail = run.catch(() => {});
  turns.set(userId, tail);
  tail.then(() => { if (turns.get(userId) === tail) turns.delete(userId); });
  return run;
}

export async function deletePrefs(userId) {
  await unlink(fileFor(userId)).catch(() => {});
}
