// Long documents read in parts: splitting and merging (lib/parts.js), and the reading itself (lib/extract.js readInParts)
// against a stand-in model that can refuse a request as too large, cut its answer off, or be down.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomFillSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { makePdf } from "./helpers/pdf.js";

// ---- the stand-in: `answer(request)` decides; a request is {lead, images, text}
let answer = () => ({}), calls = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const content = body.messages[1].content;
  const call = { text: typeof content === "string" ? content : content.filter((p) => p.type === "text").map((p) => p.text).join(""), images: typeof content === "string" ? [] : content.filter((p) => p.type === "image_url").map((p) => p.image_url.url), name: body.response_format.json_schema.name };
  call.span = /This is pages? (\d+)(?:-(\d+))? of/.exec(call.text)?.slice(1).filter(Boolean).map(Number) ?? null;
  calls.push(call);
  const a = answer(call);
  const send = (code, out) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); };
  if (a.status) return send(a.status, { error: { message: a.message } });
  send(200, { choices: [{ message: { content: a.cut ? '{"title": "cut o' : JSON.stringify(a) }, finish_reason: a.cut ? "length" : "stop" }] });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "parts-"));
process.env.LLM_URL = `http://127.0.0.1:${server.address().port}/v1`;
process.env.OCR = "off";
for (const k of ["MAX_VISION_PAGES", "SCAN_BATCH_PAGES", "TEXT_PART_CHARS", "SCAN_TEXT"]) delete process.env[k];
const { splitText, pageRanges, mergeParts } = await import("../lib/parts.js");
const { extract, prepareInput, readingLimits, reviewReasons } = await import("../lib/extract.js");
const { llmScope } = await import("../lib/llm.js");
const { setPref } = await import("../lib/prefs.js");
const { setConnection } = await import("../lib/connections.js");
beforeEach(() => { calls = []; answer = () => ({}); });

const DEF = {
  id: "ledger", name: "Ledger", instructions: "", chunk: false,
  core: { kind: "statement", vendor: "bank", date: "issued", total: "sum", ending_balance: "closing" },
  schema: { type: "object", properties: {
    bank: { type: "string" }, issued: { type: "string", format: "date" }, sum: { type: "number" }, closing: { type: "number" },
    rows: { type: "array", items: { type: "object", properties: { what: { type: "string" }, amount: { type: "number" } } } },
  } },
};
const blank = (n) => makePdf(Array.from({ length: n }, () => [])); // pages without a text layer: a scan
let seq = 0;
const account = async (prefs = {}) => { const user = { id: `u_parts_${++seq}` }; for (const [k, v] of Object.entries(prefs)) await setPref(user.id, k, v); return user; };
const read = (buf, user, opts = {}, mime = "application/pdf") => llmScope.run({ user }, () => extract(buf, mime, "ledger", user, { def: DEF, dry: true, ...opts }));
/** A model that reads one row off each page it is shown, and the bank off page 1 only. */
const perPage = (extra = () => ({})) => (c) => {
  const [a, b = a] = c.span ?? [1, c.images.length];
  return { bank: a === 1 ? "Ledger Bank" : null, issued: null, sum: null, closing: null, rows: Array.from({ length: b - a + 1 }, (_, i) => ({ what: `page ${a + i}`, amount: a + i })), ...extra(a, b) };
};
const pagesRead = (r) => r.data.rows.map((x) => x.amount);
const upTo = (n) => Array.from({ length: n }, (_, i) => i + 1);

// ------------------------------------------------------------------ splitting
test("splitText: whole again when joined, cut at page breaks, blank lines, lines, then words", () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} of the text${i % 9 === 0 ? "\n" : ""}`).join("\n");
  const parts = splitText(text, 700);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((p) => p.length <= 700 && p.length > 0));
  assert.ok(parts.slice(0, -1).every((p) => p.endsWith("\n")), "never in the middle of a line");
  assert.deepEqual(splitText("aaaa aaaa\fbbbb", 12), ["aaaa aaaa\f", "bbbb"]);
  assert.deepEqual(splitText("x".repeat(25), 10).map((p) => p.length), [10, 10, 5], "nowhere to cut: at the size");
  assert.deepEqual(splitText("short", 10), ["short"]);
  assert.deepEqual(splitText("", 10), [""]);
});
test("pageRanges", () => {
  assert.deepEqual(pageRanges(1, 10, 4), [{ from: 1, to: 4 }, { from: 5, to: 8 }, { from: 9, to: 10 }]);
  assert.deepEqual(pageRanges(5, 5, 4), [{ from: 5, to: 5 }]);
});

// ------------------------------------------------------------------ merging
test("mergeParts: rows joined in order and never dropped; names lose exact repeats", () => {
  const schema = { type: "object", properties: {
    rows: DEF.schema.properties.rows, topics: { type: "array", items: { type: "string" } },
    people: { type: "array", items: { type: "object", properties: { name: { type: "string" } } } },
  } };
  const coffee = { what: "Coffee", amount: 4.5 };
  const out = mergeParts(schema, [{ rows: [coffee], topics: ["a", "b"], people: [{ name: "Ann" }] }, { rows: [coffee, coffee], topics: ["b", "c"], people: [{ name: "Ann" }, { name: "Bo" }] }]);
  assert.equal(out.rows.length, 3, "two equal purchases are two purchases");
  assert.deepEqual(out.topics, ["a", "b", "c"]);
  assert.deepEqual(out.people, [{ name: "Ann" }, { name: "Bo" }]);
});
test("mergeParts: the first value counts, for totals and closing balances the last; groups and maps merge", () => {
  const schema = { type: "object", properties: {
    number: { type: "string" }, tax_id: { type: "string" }, opening_balance: { type: "number" }, closing_balance: { type: "number" }, paid: { type: "number" }, flag: { type: "boolean" },
    totals: { type: "object", properties: { total_amount: { type: "number" }, currency: { type: "string" } } },
    extra: { type: "object", additionalProperties: { type: "string" } }, summary: { type: "string" },
  } };
  const differ = [];
  const out = mergeParts(schema, [
    { number: "A1", tax_id: "1", opening_balance: 10, closing_balance: 50, paid: 1, flag: false, totals: { total_amount: 5, currency: null }, extra: { Ref: "x", Same: "s" }, summary: "Starts here." },
    { number: "", tax_id: "2", opening_balance: 99, closing_balance: 70, paid: 2, flag: null, totals: { total_amount: 9, currency: "USD" }, extra: { Ref: "y", Same: "s" }, summary: "Ends there." },
    { number: null, tax_id: null, opening_balance: null, closing_balance: null, paid: null, flag: null, totals: null, extra: {}, summary: null },
  ], { last: ["paid"], onDiffer: (path, values, kept) => differ.push([path, kept]) });
  assert.deepEqual(out, {
    number: "A1", tax_id: "1", opening_balance: 10, closing_balance: 70, paid: 2, flag: false,
    totals: { total_amount: 9, currency: "USD" }, extra: { Ref: "x", Same: "s", Ref_: "y" }, summary: "Starts here. Ends there.",
  });
  assert.deepEqual(differ.map((d) => d[0]).sort(), ["closing_balance", "opening_balance", "paid", "tax_id", "totals.total_amount"]);
});
test("mergeParts: the blank row a model gives for a page without rows is dropped, wherever it is", () => {
  const blankRow = { what: null, amount: null }, row = { what: "Tea", amount: 0 };
  const rows = (...parts) => mergeParts(DEF.schema, parts.map((rows) => ({ bank: "B", rows }))).rows;
  assert.deepEqual(rows([row], [blankRow]), [row]);
  assert.deepEqual(rows([blankRow], [row, row], [blankRow, row]), [row, row, row]);
  assert.deepEqual(rows([blankRow], [blankRow]), []);
  const nested = { type: "object", properties: { group: { type: "object", properties: { rows: DEF.schema.properties.rows } } } };
  assert.deepEqual(mergeParts(nested, [{ group: { rows: [blankRow, row] } }, { group: null }]), { group: { rows: [row] } });
});
test("mergeParts: nothing anywhere stays empty (null, [], a zero is a value)", () => {
  assert.deepEqual(mergeParts(DEF.schema, [{ bank: null, sum: 0, rows: [] }, { bank: null, sum: null, rows: [] }]), { bank: null, issued: null, sum: 0, closing: null, rows: [] });
});

// ------------------------------------------------------------------ how much is read
test("limits: a local model reads the first 4 pages, a hosted one all of them; the account's choice wins", async () => {
  const limits = (user) => llmScope.run({ user }, () => readingLimits(user.id));
  const local = await account();
  assert.deepEqual([(await limits(local)).scanPages, (await limits(local)).scanBatch], [4, 4]);
  const hosted = await account();
  await setConnection(hosted.id, { provider: "anthropic", api_key: "sk-ant-test-0000000000", model: "claude-haiku-5-5" });
  assert.deepEqual([(await limits(hosted)).scanPages, (await limits(hosted)).scanBatch], [null, 8]);
  await setPref(hosted.id, "scan_pages", 12); await setPref(hosted.id, "scan_batch", 2);
  assert.deepEqual([(await limits(hosted)).scanPages, (await limits(hosted)).scanBatch], [12, 2]);
  assert.equal((await limits(await account({ scan_pages: 0 }))).scanPages, null, "0: every page");
  assert.deepEqual([(await limits(await account({ scan_pages: -3, scan_batch: 99 }))).scanPages, (await limits(await account({ scan_batch: 99 }))).scanBatch], [4, 4], "nonsense in the file is ignored");
});

test("a short scan is read in one request, worded as it always was", async () => {
  answer = perPage();
  const r = await read(blank(3), await account());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, 3);
  assert.equal(calls[0].text, "Extract the data from this document:");
  assert.equal(r.reading, undefined);
  assert.equal(r.note, "scanned PDF read via vision (3 pages)");
});

test("a long scan on a local model: the first 4 pages, and the document says so", async () => {
  answer = perPage();
  const r = await read(blank(9), await account());
  assert.equal(calls.length, 1);
  assert.deepEqual(pagesRead(r), [1, 2, 3, 4]);
  assert.match(r.note, /pages 1-4 of 9/);
  assert.equal(r.page_count, 9);
  assert.match(r.validation.warnings.find((w) => w.pages).message, /Only the first 4 pages of this 9-page scan were read/);
  assert.deepEqual({ ...r.reading }, { of: 9, read: 4, parts: 1, failed: [] });
  assert.equal(r.needs_review, false, "the account's own limit isn't something to review");
});

test("every page: read a few at a time, in order, later parts told what the first one said", async () => {
  answer = perPage((a) => ({ closing: a === 9 ? 70 : a === 5 ? 50 : null }));
  const progress = [];
  const r = await read(blank(10), await account({ scan_pages: 0 }), { onProgress: (p) => progress.push(p) });
  assert.deepEqual(calls.map((c) => c.span), [[1, 4], [5, 8], [9, 10]]);
  assert.deepEqual(calls.map((c) => c.images.length), [4, 4, 2]);
  assert.doesNotMatch(calls[0].text, /From its first part/);
  assert.match(calls[1].text, /From its first part: vendor: Ledger Bank/);
  assert.deepEqual(pagesRead(r), upTo(10));
  assert.equal(r.data.bank, "Ledger Bank");
  assert.equal(r.data.closing, 70, "the last balance is the closing one");
  assert.match(r.validation.warnings.find((w) => w.path === "closing" && w.parts).message, /different values \(50, 70\); kept 70/);
  assert.match(r.note, /read in 3 parts/);
  assert.deepEqual(progress.map((p) => [p.stage, p.done, p.total]), [["read", 0, 3], ["read", 1, 3], ["read", 2, 3]]);
});

test("pages at a time and pages to read are the account's", async () => {
  answer = perPage();
  const r = await read(blank(9), await account({ scan_pages: 5, scan_batch: 2 }));
  assert.deepEqual(calls.map((c) => c.span), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(pagesRead(r), upTo(5));
  assert.match(r.validation.warnings.find((w) => w.pages).message, /first 5 pages of this 9-page scan/);
});

for (const [what, refusal] of [
  ["its answer is cut off", { cut: true }],
  ["the request is refused as too large", { status: 413, message: "Request exceeds the maximum size" }],
  ["the model's context is too small", { status: 400, message: "Trying to keep the first 9000 tokens when context the overflows. n_ctx: 4096" }],
]) {
  test(`a part that is too much is halved, and the ones after it: ${what}`, async () => {
    const ok = perPage();
    answer = (c) => (c.images.length > 2 ? refusal : ok(c));
    const r = await read(blank(8), await account({ scan_pages: 0 }));
    assert.deepEqual(pagesRead(r), upTo(8), "every page once, in order");
    assert.deepEqual(calls.map((c) => c.images.length), [4, 2, 2, 2, 2], "only the first full part was wasted");
    assert.equal(r.needs_review, false);
  });
}

test("a short document that is too much for one request is split as well; a single page that is gives the reason", async () => {
  const ok = perPage();
  answer = (c) => (c.images.length > 1 ? { cut: true } : ok(c));
  assert.deepEqual(pagesRead(await read(blank(3), await account())), [1, 2, 3]);
  answer = () => ({ cut: true });
  await assert.rejects(read(blank(1), await account()), /cut off/);
});

test("a part that fails: the others are kept, and the document says what is missing and goes to review", async () => {
  const ok = perPage();
  answer = (c) => (c.span?.[0] === 5 ? { status: 503, message: "busy" } : ok(c));
  const user = await account({ scan_pages: 0 });
  const r = await read(blank(12), user);
  assert.deepEqual(pagesRead(r), [1, 2, 3, 4, 9, 10, 11, 12]);
  assert.equal(r.needs_review, true);
  assert.match(r.review_reasons[0], /could not be read \(pages 5-8\)/);
  assert.match(r.validation.warnings.find((w) => w.pages).message, /Not read: pages 5-8 \(.*busy/);
  assert.equal(r.reading.read, 8);
  assert.equal(reviewReasons(r.classification, { errors: [] }, [], r.reading).length, 1, "and still does after the type or a value is changed");
  await assert.rejects(read(blank(12), user, { whole: true }), /busy/, "read again: never half a reading in place of a whole one");
});

test("two failures in a row: the rest of a long document isn't tried", async () => {
  const ok = perPage();
  answer = (c) => ((c.span?.[0] ?? 1) > 4 ? { status: 503, message: "down" } : ok(c));
  const r = await read(blank(40), await account({ scan_pages: 0 }));
  assert.equal(calls.length, 3);
  assert.deepEqual(r.reading.failed.map((f) => f.where), ["pages 5-8", "pages 9-12", "pages 13-40"]);
  assert.equal(r.reading.read, 4);
});

test("nothing read at all is an error, as before", async () => {
  answer = () => ({ status: 503, message: "down" });
  await assert.rejects(read(blank(12), await account({ scan_pages: 0 })), /down/);
  assert.equal(calls.length, 1);
});

// ------------------------------------------------------------------ long texts
test("a long text is read in parts, all of it once", async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `row ${i} something that was bought somewhere`);
  answer = (c) => ({ bank: null, rows: [...c.text.matchAll(/^row (\d+) /gm)].map((m) => ({ what: "x", amount: Number(m[1]) })) });
  const r = await read(Buffer.from(lines.join("\n")), await account(), {}, "text/plain");
  assert.ok(calls.length >= 4 && calls.every((c) => c.text.length < 62_000), `${calls.length} requests`);
  assert.match(calls[1].text, /^This is part 2 of \d of a longer document/);
  assert.deepEqual(r.data.rows.map((x) => x.amount), lines.map((_, i) => i));
});
test("a long text stops at the account's text limit, and a short one is one request", async () => {
  answer = () => ({ bank: "B", rows: [] });
  const r = await read(Buffer.from("word ".repeat(40_000)), await account({ max_text_chars: 90_000 }), {}, "text/plain");
  assert.equal(calls.length, 2);
  assert.match(r.validation.warnings[0].message, /Only the first 90,000 characters/);
  calls = [];
  await read(Buffer.from("word ".repeat(400)), await account(), {}, "text/plain");
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /^Extract the data from this document:\n\nword/);
});
test("a long digital PDF is cut between pages, and its parts name their pages", async () => {
  const page = (n) => Array.from({ length: 45 }, (_, i) => ({ text: `Page ${n} line ${i} ${"lorem ipsum dolor sit amet ".repeat(3)}`, x: 40, y: 760 - i * 16, size: 8 }));
  answer = (c) => ({ bank: null, rows: [...new Set([...c.text.matchAll(/Page (\d+) line 0 /g)].map((m) => Number(m[1])))].map((n) => ({ what: "p", amount: n })) });
  const r = await read(makePdf(upTo(30).map(page)), await account());
  assert.ok(calls.length >= 2);
  assert.equal(calls[0].span[0], 1);
  for (let i = 1; i < calls.length; i++) assert.equal(calls[i].span[0], calls[i - 1].span[1] + 1, "page after page");
  assert.equal(calls.at(-1).span.at(-1), 30);
  assert.deepEqual(pagesRead(r), upTo(30));
  for (const c of calls) assert.ok(!c.text.includes("\f"));
});

// ------------------------------------------------------------------ images a provider will take
const sizeOf = async (part) => { const { loadImage } = await import("@napi-rs/canvas"); const b = Buffer.from(part.image_url.url.split(",")[1], "base64"); const im = await loadImage(b); return { w: im.width, h: im.height, bytes: b.length, mime: /^data:([^;]+)/.exec(part.image_url.url)[1] }; };
test("a page declared several feet wide is drawn at a size providers take", async () => {
  const input = await prepareInput(makePdf([[]], { width: 5100, height: 6600 }), "application/pdf");
  const s = await sizeOf(input.images[0]);
  assert.ok(Math.max(s.w, s.h) <= 2501 && Math.max(s.w, s.h) > 2400, JSON.stringify(s));
});
test("a very large photo is scaled down for the model; a normal one is sent as it is", async () => {
  const c = createCanvas(3600, 2700), g = c.getContext("2d"), d = g.createImageData(3600, 2700);
  randomFillSync(d.data); // noise doesn't compress
  for (let i = 3; i < d.data.length; i += 4) d.data[i] = 255;
  g.putImageData(d, 0, 0);
  const big = c.toBuffer("image/png");
  assert.ok(big.length > 10 * 1024 * 1024);
  const s = await sizeOf((await prepareInput(big, "image/png")).images[0]);
  assert.deepEqual([s.mime, s.w, s.h], ["image/jpeg", 2500, 1875]);
  assert.ok(s.bytes * 4 / 3 < 10 * 1024 * 1024, `${s.bytes} bytes`);
  const small = createCanvas(300, 200).toBuffer("image/png");
  assert.equal((await prepareInput(small, "image/png")).images[0].image_url.url, `data:image/png;base64,${small.toString("base64")}`);
});
