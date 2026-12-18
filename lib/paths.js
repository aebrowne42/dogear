// Where data lives. DATA_DIR (env) relocates everything; tests use a temp dir.
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";

const root = process.env.DATA_DIR
  ? pathToFileURL(resolve(process.env.DATA_DIR) + "/")
  : new URL("../data/", import.meta.url);

export const RESULTS_DIR = new URL("results/", root);
export const SCHEMAS_DIR = new URL("schemas/", root);
export const FILES_DIR = new URL("files/", root); // originals + rendered page images, one directory per result id
export const USERS_FILE = new URL("users.json", root); // accounts (scrypt password hashes)
export const SERVER_SETTINGS_FILE = new URL("server-settings.json", root); // settings for the whole server, chosen by an admin (lib/serversettings.js)
export const PREFS_DIR = new URL("prefs/", root); // per-account settings (e.g. the home page layout), one file per user id
export const CONNECTIONS_DIR = new URL("connections/", root); // each account's AI provider connection (API key encrypted), one file per user id
export const SECRET_FILE = new URL("secret.key", root); // encrypts stored API keys unless CONNECTION_SECRET is set
export const SESSIONS_FILE = new URL("sessions.json", root); // signed-in sessions (only SHA-256 hashes of the tokens)
export const TOKENS_FILE = new URL("tokens.json", root); // API tokens (only their SHA-256), see lib/tokens.js
// The watched folder: files dropped into inbox/<username>/ are read into that account's library (lib/inbox.js).
// INBOX_DIR puts it elsewhere (a scanner's share); INBOX=off turns it off.
export const INBOX_DIR = /^(off|0|false|no)$/i.test(process.env.INBOX ?? "") ? null
  : process.env.INBOX_DIR ? pathToFileURL(resolve(process.env.INBOX_DIR) + "/") : new URL("inbox/", root);
export const TEXT_DIR = new URL("text/", root); // each document's readable text, split into passages, for "Ask your documents"
export const DB_FILE = new URL("library.db", root); // SQLite: indexes made from the files above (lib/db.js), plus embedding vectors
export const SPOOL_DIR = new URL("spool/", root); // uploads waiting to be read, so they survive a restart (lib/jobs.js)
// OCR language data, downloaded once on first use. OCR_DATA_DIR keeps it elsewhere (tests share one cache across runs).
export const OCR_DIR = process.env.OCR_DATA_DIR ? pathToFileURL(resolve(process.env.OCR_DATA_DIR) + "/") : new URL("ocr/", root);

try {
  for (const d of [RESULTS_DIR, SCHEMAS_DIR, FILES_DIR, PREFS_DIR, CONNECTIONS_DIR, OCR_DIR, TEXT_DIR, SPOOL_DIR]) mkdirSync(d, { recursive: true });
} catch (err) {
  // The usual cause: a data folder made by another user (in Docker: made by root, while the server runs as uid 1000).
  // Say that in a sentence instead of a stack trace; nothing can work without a place to store things.
  if (!["EACCES", "EPERM", "EROFS"].includes(err.code)) throw err;
  const me = typeof process.getuid === "function" ? ` (user ${process.getuid()}:${process.getgid()})` : "";
  console.error(`\nCannot write to the data folder ${fileURLToPath(root)}: ${err.code}.\n` +
    `The server${me} needs to own it. On Linux:  sudo chown -R ${typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid()}` : "<user>"} <that folder>\n` +
    `In Docker that is the folder mounted at /app/data (docker/data by default); see "Permissions" in docker/README.md.\n`);
  process.exit(78); // EX_CONFIG: a setup problem, not a crash
}
