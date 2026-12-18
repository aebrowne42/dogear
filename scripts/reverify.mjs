// Re-run the checks (not the model) on stored results, so older documents get the fixes made since they were read:
// unpadded dates repaired, validation and review flags recomputed, values re-located on the page (OCR for scans).
// The extracted data itself is only changed by the date repair; nothing is sent to the language model.
//
//   node scripts/reverify.mjs                 dry run: show what would change
//   node scripts/reverify.mjs --write         apply (first copies data/results to data/results.bak-<timestamp>)
//   node scripts/reverify.mjs --no-ocr        do not OCR stored scans
//   node scripts/reverify.mjs <id> [<id>...]  only these results
import { readdir, readFile, writeFile, cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const write = args.includes("--write");
if (args.includes("--no-ocr")) process.env.OCR = "off";
const only = new Set(args.filter((a) => !a.startsWith("--")));

const { RESULTS_DIR } = await import("../lib/paths.js");
const { replaceFile } = await import("../lib/replace.js");
const { getSchema } = await import("../lib/schemas.js");
const { prepareInput, locateLayout, verifyExtraction, reviewReasons } = await import("../lib/extract.js");
const { normalizeData } = await import("../lib/normalize.js");
const { readSource } = await import("../lib/store.js");
const { shutdownOcr } = await import("../lib/ocr.js");

const dir = fileURLToPath(RESULTS_DIR);
const files = (await readdir(dir)).filter((f) => f.endsWith(".json") && (!only.size || only.has(f.replace(/\.json$/, ""))));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const { SYSTEM_USER: admin } = await import("../lib/schemas.js"); // sees every account's custom types
let changed = 0, backedUp = false;

for (const f of files) {
  const rec = JSON.parse(await readFile(`${dir}/${f}`, "utf8"));
  const name = `${f.slice(0, 8)} ${rec.filename ?? ""}`.slice(0, 48).padEnd(48);
  if (!rec.data || rec.classification?.method === "parser") { console.log(`${name} skipped (parsed directly, nothing to re-check)`); continue; }
  if (rec.classification?.method === "none") { console.log(`${name} skipped (no model read it)`); continue; }
  let def, input;
  try { def = await getSchema(rec.schema_id, admin); } catch { console.log(`${name} skipped (schema "${rec.schema_id}" no longer exists)`); continue; }
  try { input = await prepareInput(await readSource(rec.id), rec.source.mime, { first: 0 }); } catch (e) { console.log(`${name} skipped (original not readable: ${e.message})`); continue; }

  const data = structuredClone(rec.data);
  normalizeData(def.schema, data);
  const fixed = JSON.stringify(data) !== JSON.stringify(rec.data);
  // keep the text limit the document was actually read with (it is only known from the note it left)
  const sent = (rec.validation?.warnings ?? []).map((w) => /^Only the first ([\d,]+) characters/.exec(w.message ?? "")?.[1]).find(Boolean);
  input.max_chars = sent ? Number(sent.replace(/,/g, "")) : null;
  const located = await locateLayout(input);
  const fresh = verifyExtraction(def, data, input, located);
  const { v, checkWarnings, warnings, core } = fresh;
  // If the positions cannot be recomputed now (e.g. --no-ocr on a scan), keep the highlights the record already has rather than erase them.
  const grounding = !located.layout && rec.grounding?.status === "ok" ? rec.grounding : fresh.grounding;
  warnings.push(...(rec.validation?.warnings ?? []).filter((w) => w.pages || w.parts)); // how a long document was read: only known then
  if (rec.table) { // read as a table: what copying the cells reported can't be worked out again from the data
    warnings.push(...(rec.validation?.warnings ?? []).filter((w) => w.table));
    if (rec.grounding?.reason) grounding.reason = rec.grounding.reason;
  }
  const reasons = reviewReasons(rec.classification, v, checkWarnings, rec.reading);

  const was = { warn: rec.validation?.warnings?.length ?? 0, err: rec.validation?.errors?.length ?? 0, found: rec.grounding?.found ?? 0, tried: rec.grounding?.attempted ?? 0 };
  const now = { warn: warnings.length, err: v.errors.length, found: grounding.found ?? 0, tried: grounding.attempted ?? 0 };
  // `source`/`ocr` are new bookkeeping on grounding; a record that differs only by those is not worth rewriting
  const essence = (g) => ({ status: g?.status, fields: g?.fields, missing: g?.missing, found: g?.found, attempted: g?.attempted, reason: g?.reason });
  const same = !fixed && JSON.stringify([rec.validation, rec.core, essence(rec.grounding), rec.needs_review]) === JSON.stringify([{ errors: v.errors, warnings }, core, essence(grounding), reasons.length > 0]);
  console.log(`${name} ${same ? "no change" : `warnings ${was.warn} -> ${now.warn}, errors ${was.err} -> ${now.err}, located ${was.found}/${was.tried} -> ${now.found}/${now.tried}${fixed ? ", dates repaired" : ""}${grounding.source === "ocr" ? " (OCR)" : ""}`}`);
  if (same) continue;
  changed++;
  if (!write) continue;
  if (!backedUp) { await cp(dir, `${dir.replace(/\/$/, "")}.bak-${stamp}`, { recursive: true }); backedUp = true; }
  const next = { ...rec, data, validation: { errors: v.errors, warnings }, core, grounding, needs_review: reasons.length > 0, review_reasons: reasons };
  // temp file + rename: never half a file, and a running server sees the directory change and re-reads it
  await writeFile(`${dir}/${f}.reverify.tmp`, JSON.stringify(next, null, 2));
  await replaceFile(`${dir}/${f}.reverify.tmp`, `${dir}/${f}`);
}
console.log(`\n${changed} of ${files.length} result(s) ${write ? "updated" : "would change; run with --write to apply"}${write && backedUp ? ` (backup: ${dir.replace(/\/$/, "")}.bak-${stamp})` : ""}.`);
await shutdownOcr();
