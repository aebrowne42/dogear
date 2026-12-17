// OCR for highlighting: word boxes from scans and photos feed the same grounding code as a PDF text layer.
// Needs the OCR language data (a ~5 MB download, cached in OCR_DATA_DIR); when it cannot be had (offline, first run) the tests skip.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OCR_DATA_DIR ??= join(tmpdir(), "dogear-ocr-cache"); // shared across runs; must be set before lib/paths.js loads
mkdirSync(process.env.OCR_DATA_DIR, { recursive: true });
const { recognizePages, uprightPng, shutdownOcr } = await import("../lib/ocr.js");
const { groundData } = await import("../lib/ground.js");
const { textImage, sidewaysJpegWithExif } = await import("./helpers/images.js");
after(() => shutdownOcr());

async function ocr(buf, t) {
  const page = await uprightPng(buf);
  try {
    return await recognizePages([{ n: 1, ...page }]);
  } catch (e) {
    t.skip(`OCR engine unavailable: ${e.message}`);
    return null;
  }
}

const LINES = ["Blue Door Bistro", "Date: October 28, 2026", "Burger   14.50", "Total   $37.12"];

test("OCR: words come back as page fractions, and grounding finds values on a scan", async (t) => {
  const { png } = textImage(LINES);
  const r = await ocr(png, t);
  if (!r) return;
  assert.ok(r.words >= 8 && r.confidence > 60, `words=${r.words} conf=${r.confidence}`);
  for (const it of r.layout[0].items) {
    assert.ok(it.x0 >= 0 && it.y0 >= 0 && it.x1 <= 1 && it.y1 <= 1 && it.x1 > it.x0 && it.y1 > it.y0, JSON.stringify(it));
  }
  const g = groundData({ merchant_name: "Blue Door Bistro", transaction_date: "2026-10-28", totals: { total_amount: 37.12 }, ghost: "Not On The Page" }, r.layout);
  assert.equal(g.status, "ok");
  assert.deepEqual(Object.keys(g.fields).sort(), ["merchant_name", "totals.total_amount", "transaction_date"]);
  assert.deepEqual(g.missing, ["ghost"]);
  // y grows downward: the merchant (line 1) is above the total (line 4)
  assert.ok(g.fields.merchant_name.rect[1] < g.fields["totals.total_amount"].rect[1]);
  const [x, y, w, h] = g.fields["totals.total_amount"].rect; // "$37.12" is drawn at x=80+, line 4 of 900px: y ~ (90+210-38)/900
  assert.ok(Math.abs(y - 0.29) < 0.05 && x > 0.05 && w > 0.03 && h > 0.01, JSON.stringify(g.fields["totals.total_amount"].rect));
});

test("OCR: a phone photo stored sideways with an EXIF rotation flag is read upright, so boxes match what the browser shows", async (t) => {
  const { canvas } = textImage(LINES);
  const jpeg = sidewaysJpegWithExif(canvas);
  const up = await uprightPng(jpeg);
  assert.deepEqual([up.width, up.height], [1200, 900], "raw pixels are 900x1200; the oriented image is 1200x900");
  const r = await ocr(jpeg, t);
  if (!r) return;
  const g = groundData({ merchant_name: "Blue Door Bistro", totals: { total_amount: 37.12 } }, r.layout);
  assert.deepEqual(Object.keys(g.fields).sort(), ["merchant_name", "totals.total_amount"]);
  assert.ok(g.fields.merchant_name.rect[1] < g.fields["totals.total_amount"].rect[1]);
});

test("OCR: a blank page yields no words rather than an error", async (t) => {
  const { png } = textImage([]);
  const r = await ocr(png, t);
  if (r) assert.equal(r.words, 0);
});

test("uprightPng: scales very large images down and flattens transparency onto white", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const big = createCanvas(8000, 100).toBuffer("image/png"); // fully transparent
  const up = await uprightPng(big);
  assert.equal(up.width, 4000); assert.equal(up.height, 50);
  const { loadImage } = await import("@napi-rs/canvas");
  const c = createCanvas(up.width, up.height), g = c.getContext("2d");
  g.drawImage(await loadImage(up.png), 0, 0);
  assert.deepEqual([...g.getImageData(10, 10, 1, 1).data], [255, 255, 255, 255]);
});
