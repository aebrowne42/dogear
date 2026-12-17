// OCR for scans and photos, so their values can be highlighted on the page like those of a digital PDF.
//
// The language model still READS the document (vision); OCR only supplies word positions. Its output has the same
// shape as lib/layout.js (pages of {s, x0, y0, x1, y1} boxes as page fractions), so lib/ground.js needs no changes.
//
// Engine: tesseract.js (WebAssembly, no system install). The English model (~5 MB) is downloaded on first use into
// data/ocr/ and reused afterwards. OCR never fails a document: if the engine or its data are unavailable the
// document is still extracted, just without highlights, and the reason is reported.
//
//   OCR=off            disable
//   OCR_LANG=eng       tesseract language(s), e.g. "eng+spa"
//   OCR_SCALE=3        render scale for scanned PDF pages (3 = ~216 dpi)
//   OCR_TIMEOUT_MS     per page (default 120000); a page that takes longer is skipped
//   OCR_MIN_CONFIDENCE words below this tesseract confidence (0-100) are dropped (default 30)
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { OCR_DIR } from "./paths.js";

export const ocrEnabled = !/^(0|off|false|no)$/i.test(process.env.OCR ?? "on");
const LANG = process.env.OCR_LANG || "eng";
export const OCR_SCALE = Number(process.env.OCR_SCALE) || 3;
const TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS) || 120_000;
const MIN_CONF = Number(process.env.OCR_MIN_CONFIDENCE ?? 30);
export const MAX_SIDE = 4000;           // larger photos are scaled down: slower with no gain
const IDLE_MS = 5 * 60 * 1000;   // free the engine's memory when nothing has needed it for a while
const RETRY_AFTER_MS = 10 * 60 * 1000;

let workerPromise = null, idleTimer = null, brokenUntil = 0, brokenWhy = "";
let chain = Promise.resolve(); // one recognition at a time

async function getWorker() {
  if (Date.now() < brokenUntil) throw new Error(brokenWhy);
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import("tesseract.js");
      return createWorker(LANG, 1, { cachePath: fileURLToPath(OCR_DIR), logger: () => {} });
    })().catch((e) => {
      workerPromise = null;
      brokenWhy = `OCR engine could not start (${e.message || e}). The first run downloads language data, so it needs internet access once.`;
      brokenUntil = Date.now() + RETRY_AFTER_MS;
      throw new Error(brokenWhy);
    });
  }
  return workerPromise;
}

async function dropWorker() {
  const p = workerPromise;
  workerPromise = null;
  clearTimeout(idleTimer);
  try { await (await p)?.terminate(); } catch { /* already gone */ }
}

const touchIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(dropWorker, IDLE_MS); idleTimer.unref(); };

/** Stop the engine (tests and scripts call this so the process can exit). */
export const shutdownOcr = dropWorker;

/**
 * Decode any supported image to an upright PNG: EXIF rotation applied (browsers apply it when showing the original,
 * so boxes must be computed on the same orientation), and very large images scaled down.
 */
export async function uprightPng(buf) {
  const img = await loadImage(buf);
  const k = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
  const canvas = createCanvas(w, h), g = canvas.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); // transparent PNGs would otherwise OCR as black
  g.drawImage(img, 0, 0, w, h);
  return { png: canvas.toBuffer("image/png"), width: w, height: h };
}

/** Pixel size of a PNG, read from its header (the first IHDR chunk). */
export const pngSize = (png) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

const round4 = (n) => Math.round(n * 10000) / 10000;

/** One page, in its turn: pages of different documents alternate, so a long scan doesn't hold up a short one. */
function recognizeOne(pg) {
  const run = async () => {
    const worker = await getWorker();
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`OCR took longer than ${Math.round(TIMEOUT_MS / 1000)}s for one page`)), TIMEOUT_MS); });
    try {
      return (await Promise.race([timeout, worker.recognize(pg.png, {}, { blocks: true })])).data;
    } catch (e) {
      await dropWorker(); // a hung or crashed worker is not reused
      throw e;
    } finally {
      clearTimeout(timer);
      if (workerPromise) touchIdle();
    }
  };
  const result = chain.then(run, run);
  chain = result.catch(() => {});
  return result;
}

/**
 * @param pages   upright PNG per page, {n, png, width, height} (n = page number as the viewer shows it): an array, or an
 *   async iterable that draws each page only when it is needed (a 200-page scan doesn't fit in memory at once)
 * @param onPage  called with the number of pages done
 * @returns {{layout: Array<{n, items}>, text: Array<{n, text, words, confidence}>, words: number, confidence: number, skipped: number[]}}
 *   layout in lib/layout.js format; `text` is each page as the lines the engine found (it follows a line across a tilted
 *   photo, which comparing the heights of boxes cannot); `skipped`: pages it could not read, while others were
 */
export async function recognizePages(pages, onPage = () => {}) {
  const layout = [], text = [], skipped = [];
  let words = 0, conf = 0, done = 0, failed = null;
  for await (const pg of pages) {
    let data = null;
    try { data = await recognizeOne(pg); }
    catch (e) {
      failed = e;
      skipped.push(pg.n);
      if (!layout.length || skipped.length > 3) break; // not this page, the engine
      continue;
    } finally { onPage(++done); }
    const items = [], lines = [];
    let pageWords = 0, pageConf = 0;
    for (const b of data.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) {
      const line = [];
      for (const w of l.words ?? []) {
        const s = (w.text ?? "").trim();
        if (!s || w.confidence < MIN_CONF) continue;
        const { x0, y0, x1, y1 } = w.bbox;
        items.push({ s, x0: round4(x0 / pg.width), y0: round4(y0 / pg.height), x1: round4(x1 / pg.width), y1: round4(y1 / pg.height) });
        line.push(s);
        pageWords++; pageConf += w.confidence;
      }
      if (line.length) lines.push(line.join(" "));
    }
    layout.push({ n: pg.n, items });
    text.push({ n: pg.n, text: lines.join("\n"), words: pageWords, confidence: pageWords ? Math.round(pageConf / pageWords) : 0 });
    words += pageWords; conf += pageConf;
  }
  if (failed && !layout.length) throw failed;
  return { layout, text, words, confidence: words ? Math.round(conf / words) : 0, skipped };
}
