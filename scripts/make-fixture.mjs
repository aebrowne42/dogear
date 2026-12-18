#!/usr/bin/env node
// Save a small library, made by the version checked out now, as test/fixtures/library-<version>/. test/upgrade.test.js opens every
// one of them with the current code, so a change that can't read older libraries fails. Run it before a release that
// changes how anything in data/ is stored; never edit or delete the older ones. Invented documents and the stand-in model only.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockLlm } from "../test/helpers/mock-llm.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const out = join(ROOT, "test", "fixtures", `library-${version}`);
if (existsSync(out)) { console.error(`${out} exists already: a released library is never made again. Raise the version in package.json first.`); process.exit(1); }

const data = mkdtempSync(join(tmpdir(), "dogear-fixture-"));
const mock = await startMockLlm();
const port = 38000 + Math.floor(Math.random() * 900), base = `http://localhost:${port}`;
const server = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, PORT: String(port), DATA_DIR: data, LLM_URL: mock.url, OCR: "off", INBOX: "off", BASE_PATH: "", LOCAL_ONLY_USERS: "", ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "correct horse battery staple" } });
const gone = new Promise((r) => server.once("exit", r));
try {
  await new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("http://") && ok()); server.once("exit", (c) => no(new Error(`the server ended (${c})`))); });
  let cookie = "";
  const call = async (path, method = "GET", body) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + path, { method, headers: { Cookie: cookie, ...(body && !raw ? { "Content-Type": "application/json" } : {}) }, body: raw || body === undefined ? body : JSON.stringify(body) });
    if (res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const add = async (filename, buf, more = {}) => {
    let job = await call(`/api/jobs?${new URLSearchParams({ filename, ...more })}`, "POST", buf);
    while (["queued", "running"].includes(job.status)) { await new Promise((r) => setTimeout(r, 60)); job = await call(`/api/jobs/${job.id}`); }
    if (job.status !== "done") throw new Error(job.error);
    return job.result_id;
  };
  const sample = (n) => readFileSync(join(ROOT, "samples", n));
  await call("/api/auth/login", "POST", { username: "admin", password: "correct horse battery staple" });
  await call("/api/schemas", "POST", { id: "meter-note", name: "Meter note", core: { kind: "document", date: "read_on" }, schema: { type: "object", properties: { read_on: { type: ["string", "null"], format: "date" }, reading: { type: ["number", "null"] } } } });
  const invoice = await add("invoice.pdf", sample("invoice.pdf"), { tags: "Work" });
  await add("statement.pdf", sample("statement.pdf"), { tags: "Checking" });
  const rec = await call(`/api/results/${invoice}`);
  await call(`/api/results/${invoice}/data`, "PUT", { data: { ...rec.data, invoice_number: "INV-1042-B" }, reviewed: true }); // corrected by hand
  await add("private-note.txt", Buffer.from("The spare key is under the blue flowerpot."), { ai: "off" }); // kept away from AI
  await call("/api/settings", "PUT", { max_text_chars: 123456 });
  await call("/api/registration", "PUT", { registration: "approval" }); // anyone may ask for an account; one is waiting
  const signup = await fetch(`${base}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "jamie.rivera", password: "jamie's own long password" }) });
  if (signup.status !== 202) throw new Error(`sign-up: ${signup.status} ${await signup.text()}`);
} finally { server.kill(); await gone; await mock.close(); }

mkdirSync(out, { recursive: true });
// not the parts that are made again or that belong to one server: the database, sessions, the key, page images, OCR data
for (const e of ["results", "text", "schemas", "prefs", "users.json", "server-settings.json"]) if (existsSync(join(data, e))) cpSync(join(data, e), join(out, e), { recursive: true });
for (const id of readdirSync(join(data, "files"))) { mkdirSync(join(out, "files", id), { recursive: true }); cpSync(join(data, "files", id, "original"), join(out, "files", id, "original")); }
rmSync(data, { recursive: true, force: true });
console.log(`Saved ${out}`);
