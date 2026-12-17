// Usage: node scripts/try-extract.mjs <file> [schema]   - runs one file through the full pipeline against the configured model.
import { readFileSync } from "node:fs";
import { extract } from "../lib/extract.js";
import { SYSTEM_USER } from "../lib/schemas.js";
const [file, schema = "auto"] = process.argv.slice(2);
const mime = file.endsWith(".pdf") ? "application/pdf" : /\.(png)$/.test(file) ? "image/png" : /\.jpe?g$/.test(file) ? "image/jpeg" : "text/plain";
const t0 = Date.now();
try {
  const r = await extract(readFileSync(file), mime, schema, SYSTEM_USER);
  const { data, grounding, _text, ...rest } = r;
  console.log(JSON.stringify({ ...rest, grounded: `${grounding.found}/${grounding.attempted}` }, null, 1));
  console.log("data:", JSON.stringify(data).slice(0, 700));
} catch (e) { console.log(`FAILED after ${((Date.now() - t0) / 1000).toFixed(1)}s: [${e.status ?? "-"}] ${e.message}`); }
