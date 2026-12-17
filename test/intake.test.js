// End-to-end, over HTTP: getting documents in without the page (API tokens, the watched folder), the page's own files
// (cached and compressed), a statement of a hand-made type read again when rows were lost, and bills matched to payments.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";
import { makePdf } from "./helpers/pdf.js";

const sample = (n) => readFileSync(new URL(`../samples/${n}`, import.meta.url));
let mock, server, base, dataDir, cookie = "";
const ADMIN = { username: "admin", password: "correct horse battery staple" };

before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-intake-"));
  const port = 39000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, OCR: "off", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password,
      INBOX_SCAN_MS: "150", INBOX_SETTLE_MS: "1", INBOX: "", INBOX_DIR: "", BASE_PATH: "", LOCAL_ONLY_USERS: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  const res = await post("/api/auth/login", ADMIN, "POST", {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true }); // our own temp dir
});

/** `auth`: headers that say who is calling (default: the admin's session cookie). */
const j = async (path, opts = {}, auth = { Cookie: cookie }) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...auth } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", auth) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, auth);
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, tries = 100) {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  assert.fail(`timed out waiting for ${what}`);
}
async function finish(job, auth) {
  for (let i = 0; i < 150 && ["queued", "running"].includes(job.status); i++) { await sleep(100); job = (await j("/api/jobs/" + job.id, {}, auth)).body; }
  assert.equal(job.status, "done", job.error);
  return (await j("/api/results/" + job.result_id)).body;
}
async function upload(filename, buf, schema = "auto", auth) {
  const job = await j("/api/jobs?" + new URLSearchParams({ schema, filename }), { method: "POST", body: buf }, auth);
  assert.equal(job.status, 202, JSON.stringify(job.body));
  return finish(job.body, auth);
}

test("the page and its scripts are compressed and kept by the browser, which asks whether its copy is still current", async () => {
  const first = await fetch(base + "/app.js", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-encoding"), "gzip");
  assert.equal(first.headers.get("cache-control"), "no-cache");
  const etag = first.headers.get("etag");
  assert.match(etag, /^"[\w-]{22}"$/);
  assert.equal((await first.text()).length, readFileSync(new URL("../public/app.js", import.meta.url), "utf8").length, "decompresses to the file");
  const again = await fetch(base + "/app.js", { headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304); assert.equal((await again.arrayBuffer()).byteLength, 0);
  const page = await fetch(base + "/", { headers: { "Accept-Encoding": "identity" } });
  assert.equal(page.headers.get("content-encoding"), null);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/, "the page keeps its policy");
  assert.equal((await j("/api/me")).headers.get("cache-control"), "no-store", "answers from the API are never kept");
});

test("API tokens: shown once, stored hashed; an upload token only adds documents; none can touch the account; revoking ends it", async () => {
  assert.equal((await post("/api/tokens", { name: "  " })).status, 400);
  assert.equal((await post("/api/tokens", { name: "x", scope: "root" })).status, 400);
  const made = (await post("/api/tokens", { name: "Scanner  in the hall" })).body;
  assert.match(made.token, /^dl_[\w-]{43}$/);
  assert.deepEqual([made.name, made.scope, made.hint], ["Scanner in the hall", "upload", made.token.slice(-4)]);
  const stored = readFileSync(join(dataDir, "tokens.json"), "utf8");
  assert.ok(!stored.includes(made.token), "only a hash is kept");
  const listed = (await j("/api/tokens")).body;
  assert.deepEqual(listed.map((t) => [t.name, t.scope, t.last_used, "token" in t]), [["Scanner in the hall", "upload", null, false]]);

  // the upload token: add a document and follow it, nothing else
  const up = bearer(made.token);
  const me = (await j("/api/me", {}, up)).body;
  assert.deepEqual([me.username, me.token.scope], ["admin", "upload"]);
  const doc = await upload("by-token.pdf", sample("invoice.pdf"), "auto", up);
  assert.equal(doc.schema_id, "invoice"); assert.equal(doc.filename, "by-token.pdf");
  for (const [method, path] of [["GET", "/api/results"], ["GET", `/api/results/${doc.id}`], ["DELETE", `/api/results/${doc.id}`], ["GET", "/api/home"], ["PUT", "/api/settings"]]) {
    const r = await j(path, { method }, up);
    assert.equal(r.status, 403, `${method} ${path}`); assert.equal(r.body.code, "token_scope");
  }
  assert.ok((await j("/api/tokens")).body[0].last_used, "use is noted");

  // a full token: the library, but never the account itself
  const full = bearer((await post("/api/tokens", { name: "Automation", scope: "full" })).body.token);
  assert.ok((await j("/api/results", {}, full)).body.some((r) => r.id === doc.id));
  for (const [method, path] of [["GET", "/api/tokens"], ["POST", "/api/tokens"], ["POST", "/api/auth/password"], ["GET", "/api/users"], ["GET", "/api/connection"], ["PUT", "/api/connection"]]) {
    assert.equal((await j(path, { method }, full)).status, 403, `${method} ${path}`);
  }
  // wrong, malformed and revoked tokens
  assert.equal((await j("/api/me", {}, bearer("dl_" + "x".repeat(43)))).status, 401);
  assert.equal((await j("/api/me", {}, bearer("not-a-token"))).status, 401, "not one of ours: treated as signed out");
  assert.equal((await j(`/api/tokens/${made.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await j("/api/me", {}, up)).status, 401);
  assert.equal((await j(`/api/tokens/${made.id}`, { method: "DELETE" })).status, 404);
  // another account can't see or revoke it; an admin's password reset ends that account's tokens
  const other = (await post("/api/users", { username: "tokenuser" })).body;
  const oc = (await post("/api/auth/login", { username: "tokenuser", password: other.password }, "POST", {})).headers.get("set-cookie").split(";")[0];
  await post("/api/auth/password", { current_password: other.password, new_password: "a long enough new password" }, "POST", { Cookie: oc });
  const oc2 = (await post("/api/auth/login", { username: "tokenuser", password: "a long enough new password" }, "POST", {})).headers.get("set-cookie").split(";")[0];
  assert.deepEqual((await j("/api/tokens", {}, { Cookie: oc2 })).body, []);
  const theirs = (await post("/api/tokens", { name: "Phone" }, "POST", { Cookie: oc2 })).body;
  assert.equal((await j(`/api/tokens/${theirs.id}`, { method: "DELETE" })).status, 404, "not the admin's to revoke");
  assert.equal((await j("/api/me", {}, bearer(theirs.token))).body.username, "tokenuser");
  assert.equal((await j("/api/results", {}, bearer(theirs.token))).status, 403);
  await post(`/api/users/${other.user.id}`, { reset_password: true }, "PATCH");
  assert.equal((await j("/api/me", {}, bearer(theirs.token))).status, 401, "a reset account's tokens stop working");
});

test("the watched folder: files dropped in an account's inbox are read into its library; a subfolder is a tag; nothing is read twice", async () => {
  const st = (await j("/api/settings")).body;
  assert.equal(st.inbox.folder, "inbox/admin/"); assert.equal(st.inbox.path, join(dataDir, "inbox", "admin") + "/");
  const inbox = join(dataDir, "inbox", "admin");
  await until(() => existsSync(inbox), "the inbox folder to be made");
  mkdirSync(join(inbox, "Taxes 2026"));
  writeFileSync(join(inbox, "Taxes 2026", "hearing notice.txt"), "Public hearing notice: zoning change on Maple Avenue, 12 May 2026.");
  writeFileSync(join(inbox, "statement-from-scanner.pdf"), sample("statement.pdf"));
  writeFileSync(join(inbox, "virus.exe"), "MZ not a document");
  writeFileSync(join(inbox, "empty.txt"), "");
  writeFileSync(join(inbox, ".partly-written.pdf"), "%PDF-");
  symlinkSync(join(dataDir, "users.json"), join(inbox, "accounts.json")); // a link must never make the server read another file

  const list = await until(async () => { const r = (await j("/api/results")).body; return r.filter((x) => /hearing notice|from-scanner/.test(x.filename)).length === 2 && r; }, "both files to be read");
  const notice = list.find((x) => x.filename === "hearing notice.txt"), stmt = list.find((x) => x.filename === "statement-from-scanner.pdf");
  assert.deepEqual(notice.tags, ["Taxes 2026"]); assert.equal(notice.schema_id, "generic");
  assert.equal(stmt.schema_id, "statement"); assert.deepEqual(stmt.tags ?? [], []);
  await until(() => existsSync(join(inbox, "_failed", "empty.txt.why.txt")) && existsSync(join(inbox, "_failed", "virus.exe.why.txt")), "the files that can't be taken to be set aside");
  assert.match(readFileSync(join(inbox, "_failed", "virus.exe.why.txt"), "utf8"), /Unsupported file type/);
  assert.match(readFileSync(join(inbox, "_failed", "empty.txt.why.txt"), "utf8"), /empty/);
  assert.deepEqual(readdirSync(join(inbox, "_done")).sort(), ["hearing notice.txt", "statement-from-scanner.pdf"]);
  assert.deepEqual(readdirSync(inbox).sort(), [".partly-written.pdf", "Taxes 2026", "_done", "_failed", "accounts.json"], "hidden files and links are left alone");
  assert.ok(!list.some((x) => x.filename === "accounts.json"));

  // the same bytes again, under another name: taken out of the inbox, not read a second time
  const before = (await j("/api/results")).body.length;
  writeFileSync(join(inbox, "statement-again.pdf"), sample("statement.pdf"));
  await until(() => existsSync(join(inbox, "_done", "statement-again.pdf")), "the duplicate to be set aside");
  assert.equal((await j("/api/results")).body.length, before);
});

test("a statement of a hand-made type that loses rows is read again a few pages at a time; chunk: false turns that off", async () => {
  const def = { id: "ledger-statement", name: "Ledger statement", description: "A ledger account statement", core: { kind: "statement", vendor: "bank", date: "period_end", period_end: "period_end", ending_balance: "closing_balance" },
    schema: { type: "object", properties: { bank: { type: "string" }, period_end: { type: "string", format: "date" }, opening_balance: { type: "number" }, closing_balance: { type: "number" },
      entries: { type: "array", items: { type: "object", properties: { date: { type: ["string", "null"] }, description: { type: "string" }, category: { type: ["string", "null"] }, amount: { type: "number" }, balance: { type: ["number", "null"] } } } } } } };
  assert.equal((await post("/api/schemas", def)).status, 201);
  const pad = " (card purchase at a merchant with a rather long printed description)";
  const statement = (seed) => {
    let bal = 5000, n = 0;
    const pages = Array.from({ length: 9 }, () => {
      const items = [];
      for (let i = 0; i < 10; i++) {
        n++; const amt = -(10 + ((n + seed) % 7)); bal = Math.round((bal + amt) * 100) / 100;
        items.push({ text: `2026-10-${String(1 + (n % 28)).padStart(2, "0")} Txn ${String(n).padStart(3, "0")}${pad} ${amt.toFixed(2)} ${bal.toFixed(2)}`, x: 20, y: 690 - i * 18, size: 6 });
      }
      return items;
    });
    pages[0].unshift({ text: "Ledger Bank statement, October 2026", x: 40, y: 760 }, { text: "Opening balance 5000.00", x: 40, y: 742 }, { text: `Closing balance ${bal.toFixed(2)}`, x: 40, y: 724 });
    return makePdf(pages);
  };
  let from = mock.calls.length;
  const r = await upload("ledger-october.pdf", statement(0), "ledger-statement");
  assert.deepEqual(mock.calls.slice(from).map((c) => c.name), ["ledger-statement", "ledger-statement", "ledger-statement_rows", "ledger-statement_rows", "ledger-statement_rows"], "one reading, then the header and three windows");
  assert.equal(r.data.entries.length, 90, "every row");
  assert.match(r.note, /the first reading lost rows, so it was read again in 3 parts/);
  assert.deepEqual(r.validation.warnings.filter((w) => w.check), []); assert.equal(r.needs_review, false);
  const facts = (await j("/api/dashboard?months=36")).body.trends.statements; // this type reads no currency: it is taken to be in the library's main one (USD), with the other statements
  assert.ok(facts.monthly.some((m) => m.month === "2026-10" && m.count >= 90 && m.outflow > 1000), "a hand-made statement type feeds the statement trends");
  assert.equal(facts.currency, "USD");
  const listed = (await j("/api/results")).body.find((x) => x.id === r.id);
  assert.deepEqual([listed.core.currency, listed.core.currency_assumed, r.core.currency], ["USD", true, null], "assumed in lists and totals; the document itself still says what was read");

  // turned off on the type: one reading, and the lost rows are flagged instead
  assert.equal((await post("/api/schemas/ledger-statement", { ...def, chunk: false }, "PUT")).body.chunk, false);
  from = mock.calls.length;
  const flagged = await upload("ledger-october-b.pdf", statement(3), "ledger-statement");
  assert.deepEqual(mock.calls.slice(from).map((c) => c.name), ["ledger-statement"]);
  assert.equal(flagged.data.entries.length, 12); assert.equal(flagged.needs_review, true);
  assert.match(flagged.review_reasons.join(" "), /Transactions may be missing/);
  assert.match(flagged.validation.warnings.find((w) => w.missing).message, /Transactions may be missing at the end of the statement/);
});

test("bills against statements: the payment is found, offered as paid, shown on both documents; marking paid settles it", async () => {
  const stmt = (await j("/api/results")).body.find((x) => x.filename === "statement-from-scanner.pdf"); // Pacific Power, -544.50 on 2026-10-15
  const inv = await upload("power-bill.pdf", sample("invoice.pdf"));
  const d = structuredClone(inv.data);
  d.issuer.name = "Pacific Power & Light"; d.dates = { issue_date: "2026-10-01", due_date: "2026-10-20" }; d.totals.subtotal = 544.5; d.totals.tax_amount = null; d.totals.total_amount = 544.5; d.line_items = [];
  assert.equal((await post(`/api/results/${inv.id}/data`, { data: d, reviewed: true }, "PUT")).status, 200);

  const rel = (await j(`/api/results/${inv.id}/related`)).body;
  assert.deepEqual([rel.payment.date, rel.payment.amount, rel.payment.by, rel.payment.direction, rel.payment.statement.id, rel.paid_flag], ["2026-10-15", 544.5, "payee", "out", stmt.id, false]);
  const onStmt = (await j(`/api/results/${stmt.id}/related`)).body.paid_documents;
  assert.deepEqual(onStmt.map((x) => [x.document.id, x.payee]), [[inv.id, "Pacific Power utility"]]);

  let items = (await j("/api/insights")).body.items;
  const found = items.find((x) => x.kind === "paid_found");
  assert.ok(found.action.ids.includes(inv.id)); assert.match(found.detail, /Pacific Power & Light: \$544\.50 on 2026-10-15 from First Meridian Bank …7788/);
  assert.ok(!items.some((x) => x.kind === "overdue" && x.doc_ids.includes(inv.id)), "its due date has passed, but its payment is on the statement");
  assert.ok(!(await j("/api/alerts")).body.items.some((a) => a.kind === "overdue" && a.doc_ids.includes(inv.id)));
  // what the page's "Mark paid" does
  assert.equal((await post(`/api/results/${inv.id}`, { paid: true }, "PATCH")).body.paid, true);
  items = (await j("/api/insights")).body.items;
  assert.ok(!items.some((x) => x.kind === "paid_found" && x.action.ids.includes(inv.id)));
  assert.equal((await j(`/api/results/${inv.id}/related`)).body.paid_flag, true);
});
