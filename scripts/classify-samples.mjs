// Shows how the classifier scores documents, to help tune CLASSIFY_THRESHOLD on your own files.
// Usage: node scripts/classify-samples.mjs file.pdf|file.txt [...]      (uses the configured model)
import { readFileSync } from "node:fs";
import { extractText, getDocumentProxy } from "unpdf";
import { classify, CLASSIFY_THRESHOLD } from "../lib/extract.js";

import { SYSTEM_USER as user } from "../lib/schemas.js";
const textOf = async (f) => {
  const buf = readFileSync(f);
  if (f.toLowerCase().endsWith(".pdf")) return (await extractText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: true })).text;
  return buf.toString("utf8");
};
console.log(`threshold ${CLASSIFY_THRESHOLD}`);
for (const f of process.argv.slice(2)) {
  const c = await classify({ kind: "text", text: await textOf(f) }, user);
  const verdict = c.confidence < CLASSIFY_THRESHOLD ? `-> read as ${c.type}, flagged for review${c.suggested ? ` (maybe ${c.suggested})` : ""}` : "ok";
  console.log(`${f.split("/").pop().padEnd(28)} ${c.type.padEnd(10)} conf ${String(c.confidence).padEnd(5)} ${verdict}  scores ${JSON.stringify(c.scores)}`);
}
