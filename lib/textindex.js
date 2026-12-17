// The text index of lib/doctext.js, in SQLite (lib/db.js) for search: every passage's text, page and length, and an
// FTS5 full-text index over its search terms (lib/terms.js), so a question only touches the passages that share a word
// with it instead of every passage in memory. The data/text/<id>.json files stay the source: saveText() updates this
// as it writes one, and syncTexts() brings it up to date with the files at startup (new, changed or removed files, and
// the embedding files of older versions, which move into SQLite).
import { readdir, readFile, stat, rm } from "node:fs/promises";
import { TEXT_DIR } from "./paths.js";
import { sql, tx } from "./db.js";
import { tokenize } from "./terms.js";

const UUID_RE = /^[0-9a-f-]{36}$/;
/** The signature of a text file (mtime+size): what embeddings are tied to. Same form as lib/doctext.js textSig. */
export const fileSig = (st) => `${st.mtimeMs}:${st.size}`;

function dropRows(id) {
  sql("DELETE FROM passages_fts WHERE rowid IN (SELECT rowid FROM passages WHERE doc_id = ?)").run(id);
  sql("DELETE FROM passages WHERE doc_id = ?").run(id);
}

/** Index one document's passages ([{i, page, text}]) as the text file with signature `sig` has them. */
export function indexText(id, sig, v, passages) {
  const rows = passages.map((p) => { const t = tokenize(p.text); return { p, body: t.join(" "), len: t.length }; });
  tx(() => {
    dropRows(id);
    const ins = sql("INSERT INTO passages (doc_id, i, page, len, text) VALUES (?, ?, ?, ?, ?)");
    const fts = sql("INSERT INTO passages_fts (rowid, body) VALUES (?, ?)");
    let tokens = 0;
    for (const { p, body, len } of rows) {
      const { lastInsertRowid } = ins.run(id, p.i, p.page ?? null, len, String(p.text ?? ""));
      fts.run(lastInsertRowid, body);
      tokens += len;
    }
    sql("INSERT OR REPLACE INTO texts (id, sig, v, passages, tokens) VALUES (?, ?, ?, ?, ?)").run(id, sig, v ?? 0, rows.length, tokens);
    sql("DELETE FROM vectors WHERE doc_id = ? AND text_sig != ?").run(id, sig); // made from the old text
  });
}

/** Remove everything indexed about a document (its passages, search terms, vectors). */
export function forgetText(id) {
  tx(() => {
    dropRows(id);
    sql("DELETE FROM texts WHERE id = ?").run(id);
    sql("DELETE FROM vectors WHERE doc_id = ?").run(id);
  });
}

/** One embedding file of an older version (data/text/<id>.emb.json) into the vectors table, then removed. */
async function importVectors(id, sig) {
  const url = new URL(`${id}.emb.json`, TEXT_DIR);
  try {
    const f = JSON.parse(await readFile(url, "utf8"));
    if (f.text_sig === sig && Array.isArray(f.vectors) && f.vectors.length && f.model) {
      const parts = f.vectors.map((b) => Buffer.from(b, "base64"));
      const dims = parts[0].length / 4;
      if (parts.every((b) => b.length === dims * 4)) {
        sql("INSERT OR REPLACE INTO vectors (doc_id, model, text_sig, dims, n, vecs) VALUES (?, ?, ?, ?, ?, ?)").run(id, f.model, sig, dims, parts.length, Buffer.concat(parts));
      }
    }
  } catch { return; } // unreadable: left alone
  await rm(url, { force: true });
}

// Writes made here (saveText, a deleted document) note the directory's new mtime; any other change to it (a file
// removed by hand, a restored backup) makes the next search check the files again by mtime+size.
let knownMtime = null, scanning = null;
const dirMtime = async () => (await stat(TEXT_DIR)).mtimeMs;
/** After this process changed the text directory: its new mtime, so the change isn't taken for an outside one. */
export async function noteTextWrite() { if (knownMtime !== null) knownMtime = await dirMtime(); }

/** Bring the index up to date with the text files, when the directory changed since the last check. */
export async function syncTexts() {
  if ((await dirMtime()) === knownMtime) return;
  scanning ??= scan().finally(() => { scanning = null; });
  await scanning;
}
async function scan() {
  const before = await dirMtime(); // taken first: a change during the scan shows up as another change
  const names = await readdir(TEXT_DIR).catch(() => []);
  const known = new Map(sql("SELECT id, sig FROM texts").all().map((r) => [r.id, r.sig]));
  const live = new Set();
  for (const n of names) {
    const id = n.slice(0, 36);
    if (!UUID_RE.test(id) || n !== `${id}.json`) continue;
    live.add(id);
    try {
      const sig = fileSig(await stat(new URL(n, TEXT_DIR)));
      if (known.get(id) === sig) continue;
      const t = JSON.parse(await readFile(new URL(n, TEXT_DIR), "utf8"));
      if (fileSig(await stat(new URL(n, TEXT_DIR))) === sig) indexText(id, sig, t.v, t.passages ?? []); // else saved again meanwhile: indexed by that save
      await new Promise((r) => setImmediate(r)); // let requests in between documents
    } catch { live.delete(id); }
  }
  for (const id of known.keys()) if (!live.has(id) && !sql("SELECT 1 FROM texts WHERE id = ? AND sig != ?").get(id, known.get(id))) forgetText(id);
  const sigs = new Map(sql("SELECT id, sig FROM texts").all().map((r) => [r.id, r.sig]));
  for (const n of names) {
    if (!n.endsWith(".emb.json")) continue;
    const id = n.slice(0, 36);
    if (sigs.has(id)) await importVectors(id, sigs.get(id)); else await rm(new URL(n, TEXT_DIR), { force: true });
  }
  knownMtime = before;
}
