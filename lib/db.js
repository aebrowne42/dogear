// One SQLite file, data/library.db, for what has to be fast at thousands of documents:
//
//   meta      each record's list metadata (lib/store.js), so a restart doesn't re-read every record file
//   texts     one row per text index file (lib/doctext.js): its signature and passage count
//   passages  every passage's text, page and length, with passages_fts (SQLite's full-text index) over its search terms
//   vectors   embedding vectors (lib/embed.js): one row per document and model, every passage's vector in one blob
//   hashes    a fingerprint (SHA-256) of each stored original, to notice the same file uploaded twice
//   queue     uploads waiting to be read (their bytes are in data/spool/), so a restart resumes them (lib/jobs.js)
//
// meta, texts, passages and hashes are made from the files in data/ and are rebuilt from them when missing or out of date:
// the record and text files stay the source of truth (and what a backup needs). Vectors came from a model call, so
// they're kept. node:sqlite is synchronous: every statement here is short, and long rebuilds yield between documents.
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { DB_FILE } from "./paths.js";

const VERSION = 1;
let db = null;

function migrate(d) {
  const v = d.prepare("PRAGMA user_version").get().user_version;
  if (v === VERSION) return;
  d.exec(`
    CREATE TABLE IF NOT EXISTS meta (id TEXT PRIMARY KEY, owner TEXT NOT NULL, sig TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS texts (id TEXT PRIMARY KEY, sig TEXT NOT NULL, v INTEGER NOT NULL, passages INTEGER NOT NULL, tokens INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS passages (rowid INTEGER PRIMARY KEY, doc_id TEXT NOT NULL, i INTEGER NOT NULL, page INTEGER, len INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS passages_doc ON passages (doc_id, i);
    CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5 (body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');
    CREATE TABLE IF NOT EXISTS vectors (doc_id TEXT NOT NULL, model TEXT NOT NULL, text_sig TEXT NOT NULL, dims INTEGER NOT NULL, n INTEGER NOT NULL, vecs BLOB NOT NULL, PRIMARY KEY (doc_id, model));
    CREATE TABLE IF NOT EXISTS hashes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, sha256 TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS hashes_owner ON hashes (owner, sha256);
    CREATE TABLE IF NOT EXISTS queue (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, json TEXT NOT NULL);
    PRAGMA user_version = ${VERSION};
  `);
}

/** The open database (opened on first use, so DATA_DIR set by a test before importing still applies). */
export function getDb() {
  if (db) return db;
  db = new DatabaseSync(fileURLToPath(DB_FILE));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;");
  migrate(db);
  return db;
}

/** Close it (tests do, before deleting their folder: Windows can't delete an open file). The next getDb() opens it again. */
export function closeDb() {
  if (!db) return;
  stmts.clear();
  db.close();
  db = null;
}

const stmts = new Map();
/** A prepared statement, cached by its SQL. */
export function sql(text) {
  let s = stmts.get(text);
  if (!s) { s = getDb().prepare(text); stmts.set(text, s); }
  return s;
}

/** Run `fn` in one transaction (all or nothing). `fn` must be synchronous. */
export function tx(fn) {
  const d = getDb();
  d.exec("BEGIN");
  try { const out = fn(); d.exec("COMMIT"); return out; }
  catch (e) { d.exec("ROLLBACK"); throw e; }
}
