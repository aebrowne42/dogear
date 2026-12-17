// Usage: node scripts/try-samples.mjs <dir> [<dir>...]
// Runs every file under the given directories through the EHR detector/parser and prints a summary.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseEhr } from "../lib/ehr/index.js";
import { decodeText } from "../lib/filetypes.js";

const walk = (d) => readdirSync(d).flatMap((n) => {
  if (n === ".git") return [];
  const p = join(d, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

const tally = {};
const problems = [];
for (const root of process.argv.slice(2)) {
  for (const f of walk(root)) {
    if (statSync(f).size > 20 * 1024 * 1024) continue;
    let key;
    try {
      const r = parseEhr(decodeText(readFileSync(f)));
      key = r ? `parsed:${r.schema_id}` : "not-ehr";
    } catch (e) {
      key = "ERROR";
      problems.push(`${relative(root, f)}: ${e.message}`);
    }
    tally[key] = (tally[key] ?? 0) + 1;
  }
}
console.log(tally);
console.log(problems.slice(0, 30).join("\n"));
