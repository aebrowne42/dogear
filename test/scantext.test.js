// Scans and photos: the words OCR reads go to the model together with the page image (lib/extract.js addScanText).
// Needs the OCR language data (a ~5 MB download, cached in OCR_DATA_DIR); when it cannot be had the tests skip.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "scantext-"));
process.env.OCR_DATA_DIR ??= join(tmpdir(), "dogear-ocr-cache");
mkdirSync(process.env.OCR_DATA_DIR, { recursive: true });
delete process.env.SCAN_TEXT;
const { prepareInput, addScanText, userContent, locateLayout } = await import("../lib/extract.js");
const { shutdownOcr } = await import("../lib/ocr.js");
const { textImage } = await import("./helpers/images.js");
after(() => shutdownOcr());

const LINES = ["Blue Door Bistro", "Date: October 28, 2026", "Burger   14.50", "Garden salad   11.00", "Total   $37.12"];
const scan = async (lines = LINES) => prepareInput(textImage(lines).png, "image/png");
/** OCR may be unavailable (offline on a first run): then there is nothing to test. */
async function ready(input, t) {
  const l = await locateLayout(input);
  if (l.error && !/no readable text/.test(l.error)) { t.skip(`OCR engine unavailable: ${l.error}`); return false; }
  return true;
}

test("scan text: the model gets the OCR text and the image, and is told what each is good for", async (t) => {
  const input = await scan();
  if (!(await ready(input, t))) return;
  await addScanText(input);
  assert.match(input.ocr_text, /Blue Door Bistro/);
  assert.match(input.ocr_text, /37\.12/);
  assert.equal(input.note, "image read via vision, with its OCR text");
  const content = userContent(input, "Extract the data from this document:");
  assert.equal(content.length, 2, "one text part, then the image");
  assert.equal(content[1].type, "image_url");
  assert.match(content[0].text, /^Extract the data from this document:/);
  assert.match(content[0].text, /--- OCR text ---\nBlue Door Bistro\n[\s\S]*37\.12\n--- end of OCR text ---$/);
  assert.match(content[0].text, /exact\s+characters/);
});

test("scan text: OCR runs once for a document (the reading for the model is the one used for highlighting)", async (t) => {
  const input = await scan();
  if (!(await ready(input, t))) return;
  const first = locateLayout(input);
  await addScanText(input);
  assert.equal(locateLayout(input), first, "the same result, not a second OCR run");
  assert.equal((await first).source, "ocr");
});

test("scan text: off sends the image alone", async (t) => {
  const off = await scan();
  if (!(await ready(off, t))) return;
  await addScanText(off, "off");
  assert.equal(off.ocr_text, undefined);
  assert.deepEqual(userContent(off, "Read:").map((p) => p.type), ["text", "image_url"]);
  assert.equal(userContent(off, "Read:")[0].text, "Read:");
  assert.equal(off.note, "image read via vision");
});

test("scan text: the lines are the OCR engine's own, one printed line each", async (t) => {
  const input = await scan();
  if (!(await ready(input, t))) return;
  await addScanText(input);
  const lines = input.ocr_text.split("\n");
  assert.equal(lines.length, LINES.length, input.ocr_text);
  assert.match(lines[2], /^Burger\s+14\.50$/);
  assert.match(lines[4], /^Total\s+\$37\.12$/);
});

test("scan text: on for a local model, off for a hosted one, unless the account says otherwise", async () => {
  const { scanTextMode, SCAN_TEXT_DEFAULT } = await import("../lib/extract.js");
  const { llmScope } = await import("../lib/llm.js");
  const { setPref } = await import("../lib/prefs.js");
  const { setConnection } = await import("../lib/connections.js");
  assert.equal(SCAN_TEXT_DEFAULT, "auto");
  assert.equal(await scanTextMode(null), "on", "no account: the server's own local model");
  const local = { id: "u_scan_local" }, hosted = { id: "u_scan_hosted" };
  await setConnection(hosted.id, { provider: "anthropic", api_key: "sk-ant-test-0000000000", model: "claude-haiku-5-5" });
  const mode = (user) => llmScope.run({ user }, () => scanTextMode(user.id));
  assert.equal(await mode(local), "on", "an account on the server's LM Studio");
  assert.equal(await mode(hosted), "off", "Claude reads the image well alone");
  await setPref(hosted.id, "scan_text", "on");
  assert.equal(await mode(hosted), "on", "the account's own choice wins");
  await setPref(local.id, "scan_text", "off");
  assert.equal(await mode(local), "off");
  await setPref(local.id, "scan_text", null);
  assert.equal(await mode(local), "on", "back to automatic");
});

test("scan text: a picture with next to no words goes to the model as it is", async (t) => {
  const input = await scan(["Hi"]);
  if (!(await ready(input, t))) return;
  await addScanText(input);
  assert.equal(input.ocr_text, undefined, "two letters are not a reading of a document");
  assert.equal(userContent(input, "Read:")[0].text, "Read:");
  const blank = await scan([]);
  await addScanText(blank);
  assert.equal(blank.ocr_text, undefined);
  assert.equal(userContent(blank, "Read:").length, 2);
});

test("scan text: a document that has its own text is untouched", async () => {
  const input = await prepareInput(Buffer.from("Plain words in a text file."), "text/plain");
  await addScanText(input);
  assert.equal(input.ocr_text, undefined);
  assert.equal(userContent(input, "Read:"), "Read:\n\nPlain words in a text file.");
});
