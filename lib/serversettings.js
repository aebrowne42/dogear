// Settings for the whole server, chosen by an admin (Users tab, or `npm run users -- registration`): data/server-settings.json.
// For now one setting: who may create an account.
//
//  - registration: "closed" (only admins add people), "open" (anyone who can reach the page) or "approval" (anyone, but an
//    admin approves each new account before it can sign in). Until an admin chooses, REGISTRATION (env) decides, and
//    without it the server is closed, as it always was. A missing or damaged file means the same.
//  - Fields this version doesn't know are kept when the file is written again, so a newer version's settings survive.
//  - The file is re-read when it changes, so the CLI can change a setting while the server runs.
import { readFile, writeFile, stat } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { SERVER_SETTINGS_FILE } from "./paths.js";
import { HttpError } from "./schemas.js";

export const REGISTRATION_MODES = ["closed", "open", "approval"];

const fromEnv = () => {
  const v = String(process.env.REGISTRATION ?? "").trim().toLowerCase();
  return REGISTRATION_MODES.includes(v) ? v : "closed";
};

let cache = { sig: null, value: {} };

async function load() {
  let st;
  try { st = await stat(SERVER_SETTINGS_FILE); }
  catch (e) { if (e.code === "ENOENT") return {}; throw e; }
  const sig = `${st.mtimeMs}:${st.size}`;
  if (cache.sig !== sig) {
    let value = {};
    try {
      const parsed = JSON.parse(await readFile(SERVER_SETTINGS_FILE, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
    } catch { /* damaged: as if there were no file (REGISTRATION, or closed) */ }
    cache = { sig, value };
  }
  return cache.value;
}

/** The settings in force: { registration }. */
export async function serverSettings() {
  const s = await load();
  return { registration: REGISTRATION_MODES.includes(s.registration) ? s.registration : fromEnv() };
}

let writing = Promise.resolve();

/** Change who may create an account. Returns the settings in force afterwards. */
export function setRegistration(mode) {
  if (!REGISTRATION_MODES.includes(mode)) throw new HttpError(400, `registration must be one of ${REGISTRATION_MODES.join(", ")}`);
  const run = writing.then(async () => {
    const next = { ...(await load()), registration: mode, updated: new Date().toISOString() };
    const tmp = new URL(`server-settings.json.${process.pid}.${Date.now()}.tmp`, SERVER_SETTINGS_FILE);
    await writeFile(tmp, JSON.stringify(next, null, 2));
    await replaceFile(tmp, SERVER_SETTINGS_FILE);
    cache.sig = null;
    return serverSettings();
  });
  writing = run.catch(() => {});
  return run;
}
