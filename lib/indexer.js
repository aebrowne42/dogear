// Text indexes for documents saved before "Ask your documents" existed (or whose index is from an older version): rebuilt
// from the stored original with the same conversion reading uses (lib/extract.js prepareInput), OCR for scans and photos
// when it is on. No model calls, so it doesn't count toward the hourly limit.
import { readSource } from "./store.js";
import { prepareInput, locateLayout } from "./extract.js";
import { documentText, saveText, TEXT_VERSION } from "./doctext.js";
import { ocrEnabled } from "./ocr.js";
import { sql } from "./db.js";
import { syncTexts } from "./textindex.js";

/** The documents (from the user's own list) with no text index, or one from an older version. */
export async function needsIndex(metas) {
  await syncTexts();
  const have = new Map(sql(`SELECT id, v FROM texts WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(metas.map((m) => m.id))).map((r) => [r.id, r.v]));
  return metas.filter((m) => m.source?.mime && (have.get(m.id) ?? -1) < TEXT_VERSION); // nothing to rebuild from without an original
}

/** Index these documents. `progress({done, total})` after each. Returns counts and the reasons any failed. */
export async function indexDocuments(metas, owner, progress = () => {}) {
  const res = { indexed: 0, empty: 0, failed: 0, passages: 0, errors: [] };
  let done = 0;
  for (const m of metas) {
    try {
      const buf = await readSource(m.id);
      const input = await prepareInput(buf, m.source.mime, { first: 0 });
      const located = (input.kind === "pdf-scan" || input.kind === "image") && ocrEnabled ? await locateLayout(input) : null;
      const s = await saveText(m.id, owner, documentText(input, located, m.source.mime), { mime: m.source.mime });
      if (s.passages) { res.indexed++; res.passages += s.passages; } else res.empty++;
    } catch (e) {
      res.failed++;
      if (res.errors.length < 10) res.errors.push(`${m.filename}: ${e.message}`);
    }
    progress({ done: ++done, total: metas.length });
  }
  return res;
}
