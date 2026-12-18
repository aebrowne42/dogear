// Delivery and scheduling: the SMTP client against a fake mail server, webhook formats and the private-address guard,
// schedule times across time zones and daylight saving, and one scheduler pass end to end. Own temp data dir.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const dataDir = mkdtempSync(join(tmpdir(), "dogear-notify-"));
process.env.DATA_DIR = dataDir; // before any lib/ import: paths.js reads it once
const { sendMail, buildMessage } = await import("../lib/smtp.js");
const { sendWebhook, isPrivateAddress, checkWebhookUrl } = await import("../lib/notify.js");
const { lastSlot, zoned, runScheduled, sanitizeDigest } = await import("../lib/schedule.js");
const { createUser } = await import("../lib/users.js");
const { setPref, getPrefs } = await import("../lib/prefs.js");
const { RESULTS_DIR } = await import("../lib/paths.js");
const { closeDb } = await import("../lib/db.js");

after(() => { closeDb(); rmSync(dataDir, { recursive: true, force: true }); }); // closed first: Windows can't delete an open file

// ------------------------------------------------------------------ a fake SMTP server (plain, AUTH advertised)
function fakeSmtp({ rcptCode = 250, auth = true } = {}) {
  const mails = [];
  const server = net.createServer((sock) => {
    let buf = "", inData = false, data = "", mail = { auth: null };
    sock.write("220 fake.test ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      if (inData) {
        data += buf; buf = "";
        const end = data.indexOf("\r\n.\r\n");
        if (end >= 0) { mail.data = data.slice(0, end); mails.push(mail); inData = false; data = ""; mail = { auth: null }; sock.write("250 2.0.0 queued\r\n"); }
        return;
      }
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) sock.write(`250-fake.test greets you\r\n250-SIZE 1000000\r\n${auth ? "250-AUTH PLAIN LOGIN\r\n" : ""}250 8BITMIME\r\n`);
        else if (/^AUTH PLAIN /i.test(line)) { mail.auth = Buffer.from(line.slice(11), "base64").toString(); sock.write("235 ok\r\n"); }
        else if (/^MAIL FROM:/i.test(line)) { mail.from = line; sock.write("250 ok\r\n"); }
        else if (/^RCPT TO:/i.test(line)) { mail.to = line; sock.write(`${rcptCode} ${rcptCode === 250 ? "ok" : "no such user"}\r\n`); }
        else if (/^DATA/i.test(line)) { inData = true; sock.write("354 go ahead\r\n"); if (buf) { data = buf; buf = ""; } }
        else if (/^QUIT/i.test(line)) { sock.write("221 bye\r\n"); sock.end(); }
        else sock.write("500 what\r\n");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, mails, close: () => server.close() })));
}
const decodeParts = (raw) => [...raw.matchAll(/Content-Type: (text\/\w+); charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g)]
  .map((m) => ({ type: m[1], body: Buffer.from(m[2].replace(/\r\n/g, ""), "base64").toString("utf8") }));

test("SMTP: logs in, sends a multipart text + HTML message with a UTF-8 subject", async () => {
  const srv = await fakeSmtp();
  try {
    const cfg = { host: "127.0.0.1", port: srv.port, secure: false, user: "docs", pass: "s3cret", from: "Dogear <docs@example.com>", allowInsecureAuth: true, rejectUnauthorized: true };
    const text = "Your week — 3 new documents\n.a line starting with a dot\nŞ ✓";
    await sendMail({ to: "me@example.com", subject: "Your week — 3 new", text, html: "<p>hello</p>" }, cfg);
    assert.equal(srv.mails.length, 1);
    const m = srv.mails[0];
    assert.equal(m.auth, "\0docs\0s3cret");
    assert.equal(m.from, "MAIL FROM:<docs@example.com>");
    assert.equal(m.to, "RCPT TO:<me@example.com>");
    assert.match(m.data, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/m);
    assert.match(m.data, /^From: Dogear <docs@example.com>$/m);
    const parts = decodeParts(m.data);
    assert.deepEqual(parts.map((p) => p.type), ["text/plain", "text/html"]);
    assert.equal(parts[0].body, text);
  } finally { srv.close(); }
});

test("SMTP: no password over an unencrypted connection; a refused recipient is a readable error", async () => {
  const srv = await fakeSmtp({ rcptCode: 550 });
  try {
    const base = { host: "127.0.0.1", port: srv.port, secure: false, from: "docs@example.com", rejectUnauthorized: true };
    await assert.rejects(sendMail({ to: "me@example.com", subject: "x", text: "x" }, { ...base, user: "docs", pass: "p", allowInsecureAuth: false }), /refusing to send the password/);
    await assert.rejects(sendMail({ to: "me@example.com", subject: "x", text: "x" }, { ...base, user: null }), /refused RCPT: 550/);
    await assert.rejects(sendMail({ to: "not an address", subject: "x", text: "x" }, { ...base, user: null }), /doesn't look right/);
  } finally { srv.close(); }
});

test("SMTP message: headers can't be injected through the subject", () => {
  const raw = buildMessage({ from: "a@example.com", to: "b@example.com", subject: "hi\r\nBcc: evil@example.com", text: "x" });
  assert.ok(!/^Bcc:/m.test(raw));
});

// ------------------------------------------------------------------ webhooks
test("webhooks: ntfy / Slack / Discord / JSON bodies; errors and redirects are failures; private addresses guarded", async () => {
  const got = [];
  let status = 200;
  const srv = http.createServer(async (req, res) => {
    const b = []; for await (const c of req) b.push(c);
    got.push({ url: req.url, type: req.headers["content-type"], body: Buffer.concat(b).toString() });
    if (status === 302) res.writeHead(302, { Location: "https://example.com/" }); else res.writeHead(status);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/topic`;
  const admin = { admin: true };
  try {
    const msg = { title: "Your week ✓", text: "• 3 new documents", payload: { kind: "digest" } };
    await sendWebhook({ url, format: "ntfy" }, msg, { user: admin });
    let g = got.pop();
    assert.equal(new URL(g.url, "http://x").searchParams.get("title"), "Your week ✓");
    assert.equal(g.body, "• 3 new documents");
    await sendWebhook({ url, format: "slack" }, msg, { user: admin });
    assert.deepEqual(JSON.parse(got.pop().body), { text: "*Your week ✓*\n• 3 new documents" });
    await sendWebhook({ url, format: "discord" }, { ...msg, text: "x".repeat(5000) }, { user: admin });
    g = JSON.parse(got.pop().body);
    assert.ok(g.content.length <= 2000 && g.content.startsWith("**Your week ✓**"));
    await sendWebhook({ url, format: "json" }, msg, { user: admin });
    g = JSON.parse(got.pop().body);
    assert.equal(g.kind, "digest"); assert.ok(g.sent);
    status = 500;
    await assert.rejects(sendWebhook({ url, format: "json" }, msg, { user: admin }), /answered 500/);
    status = 302;
    await assert.rejects(sendWebhook({ url, format: "json" }, msg, { user: admin }), /redirect/);
    // not an admin: this machine and the LAN are off limits
    await assert.rejects(sendWebhook({ url, format: "json" }, msg, { user: { admin: false } }), /private network/);
  } finally { srv.close(); }
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.5", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::6810:84e5"]) assert.equal(isPrivateAddress(ip), false, ip);
  await assert.rejects(checkWebhookUrl("http://[::1]:8080/x"), /private network/);
  await assert.rejects(checkWebhookUrl("http://user:pw@93.184.216.34/x"), /credentials/);
  assert.equal((await checkWebhookUrl("https://93.184.216.34/hook")).hostname, "93.184.216.34");
});

// ------------------------------------------------------------------ scheduling
test("schedule: the user's own time zone, daylight saving, daily and weekly", () => {
  // Monday 2026-11-02, 09:30 in Chicago (CST, UTC-6): Monday 08:00 local was 14:00 UTC
  const now = Date.parse("2026-11-02T15:30:00Z");
  assert.equal(new Date(lastSlot(now, { frequency: "weekly", day: 1, hour: 8, tz: "America/Chicago" })).toISOString(), "2026-11-02T14:00:00.000Z");
  // before 08:00 local, the last slot is a week earlier (then CDT, UTC-5: 13:00 UTC)
  assert.equal(new Date(lastSlot(Date.parse("2026-11-02T13:30:00Z"), { frequency: "weekly", day: 1, hour: 8, tz: "America/Chicago" })).toISOString(), "2026-10-26T13:00:00.000Z");
  assert.equal(new Date(lastSlot(now, { frequency: "daily", hour: 7, tz: "Europe/Berlin" })).toISOString(), "2026-11-02T06:00:00.000Z");
  assert.deepEqual(zoned(now, "Asia/Tokyo"), { weekday: 2, hour: 0, date: "2026-11-03" });
});

test("scheduler: a due digest goes out once; alerts push only what is new; a schedule just switched on waits for its next time", async () => {
  const got = [];
  const srv = http.createServer(async (req, res) => { const b = []; for await (const c of req) b.push(c); got.push(JSON.parse(Buffer.concat(b).toString())); res.end(); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const user = await createUser({ username: "scheduled", password: "a long enough password", role: "admin" });
    const id = randomUUID();
    writeFileSync(new URL(`${id}.json`, RESULTS_DIR), JSON.stringify({ id, owner: user.id, filename: "power.pdf", created: "2026-10-30T12:00:00Z", schema_id: "invoice", schema_name: "Invoice",
      core: { kind: "payable", vendor: "Power Co", due_date: "2026-10-31", total: 80, currency: "USD" }, data: {} }));
    const settings = await sanitizeDigest({ enabled: true, frequency: "weekly", day: 1, hour: 8, tz: "America/Chicago", alerts: true, detail: "full", webhook: { url: `http://127.0.0.1:${srv.address().port}/h`, format: "json" } }, {}, { user, now: Date.parse("2026-11-02T15:30:00Z") });
    assert.equal(new Date(settings.last_slot).toISOString(), "2026-11-02T14:00:00.000Z", "the slot that already passed is not sent");
    await setPref(user.id, "digest", settings);

    let report = await runScheduled(Date.parse("2026-11-02T15:35:00Z"));
    assert.deepEqual(report.map((r) => r.kind), ["alerts"], "no digest yet; the overdue bill is a new alert");
    assert.match(got.pop().text, /A bill from Power Co is overdue/);
    report = await runScheduled(Date.parse("2026-11-02T15:40:00Z"));
    assert.deepEqual(report, [], "nothing new");

    // next Monday 08:05 Chicago: the digest is due; a second pass doesn't repeat it
    report = await runScheduled(Date.parse("2026-11-09T14:05:00Z"));
    assert.deepEqual(report.map((r) => r.kind), ["digest"]);
    const msg = got.pop();
    assert.equal(msg.kind, "digest");
    assert.match(msg.text, /OVERDUE \d+ days: Power Co — payment due \$80\.00/);
    assert.deepEqual(await runScheduled(Date.parse("2026-11-09T14:10:00Z")), []);
    const after = (await getPrefs(user.id)).digest;
    assert.deepEqual(after.last_status, [{ channel: "webhook", ok: true }]);
    assert.ok(after.seen_insights.length >= 1, "the next digest marks only newer insights as new");
  } finally { srv.close(); }
});
