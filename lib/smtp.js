// Sending one email over SMTP, with no dependency: implicit TLS (port 465) or STARTTLS, AUTH PLAIN / LOGIN, a
// multipart text + HTML body. Only used when the server is configured for it (SMTP_HOST and SMTP_FROM).
//
// Environment: SMTP_HOST, SMTP_PORT (587; 465 = TLS from the start), SMTP_SECURE (1 = TLS from the start),
// SMTP_USER, SMTP_PASS, SMTP_FROM ("Dogear <docs@example.com>" or just the address),
// SMTP_ALLOW_INSECURE_AUTH (1 = allow sending the password without TLS, e.g. a relay on this machine),
// SMTP_TLS_REJECT_UNAUTHORIZED (0 = accept a self-signed server certificate).
import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";

export function smtpConfig(env = process.env) {
  if (!env.SMTP_HOST || !env.SMTP_FROM) return null;
  const port = Number(env.SMTP_PORT) || (env.SMTP_SECURE === "1" ? 465 : 587);
  return {
    host: env.SMTP_HOST, port, secure: env.SMTP_SECURE != null && env.SMTP_SECURE !== "" ? env.SMTP_SECURE === "1" : port === 465,
    user: env.SMTP_USER || null, pass: env.SMTP_PASS || "", from: env.SMTP_FROM,
    allowInsecureAuth: env.SMTP_ALLOW_INSECURE_AUTH === "1", rejectUnauthorized: env.SMTP_TLS_REJECT_UNAUTHORIZED !== "0",
  };
}

export const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
const addressOf = (s) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim();
const noBreaks = (s) => String(s).replace(/[\r\n]+/g, " ");
const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
const b64lines = (s) => Buffer.from(s, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");

export function buildMessage({ from, to, subject, text, html }) {
  const boundary = `b_${randomUUID().replace(/-/g, "")}`;
  const domain = addressOf(from).split("@")[1] ?? "localhost";
  const headers = [
    `From: ${noBreaks(from)}`, `To: ${noBreaks(to)}`, `Subject: ${encodeWord(noBreaks(subject))}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`, "MIME-Version: 1.0", "Auto-Submitted: auto-generated",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type, body) => `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(body)}`;
  return `${headers.join("\r\n")}\r\n\r\n${part("text/plain", text)}${html ? part("text/html", html) : ""}--${boundary}--\r\n`;
}

/** A line-oriented SMTP conversation over a socket that can be upgraded to TLS. */
class Session {
  constructor(socket) { this.replies = []; this.waiters = []; this.lines = []; this.buf = ""; this.use(socket); }
  use(socket) {
    this.socket = socket;
    socket.on("data", (d) => this.data(d.toString("utf8")));
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("The mail server closed the connection")));
  }
  detach() { this.socket.removeAllListeners("data"); this.socket.removeAllListeners("error"); this.socket.removeAllListeners("close"); }
  data(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) { // the last line of a reply ("250 OK"); "250-..." lines continue it
        const reply = { code: Number(line.slice(0, 3)), lines: this.lines.map((l) => l.slice(4)) };
        this.lines = [];
        const w = this.waiters.shift();
        if (w) w.resolve(reply); else this.replies.push(reply);
      }
    }
  }
  fail(e) { this.error ??= e; for (const w of this.waiters.splice(0)) w.reject(e); }
  read() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
  async cmd(line, ok, what = line.split(" ")[0]) {
    if (line != null) this.socket.write(`${line}\r\n`);
    const r = await this.read();
    if (!ok.includes(r.code)) throw new Error(`The mail server refused ${what}: ${r.code} ${r.lines.join(" ").slice(0, 200)}`);
    return r;
  }
}

export async function sendMail({ to, subject, text, html }, cfg = smtpConfig(), { timeoutMs = 30000 } = {}) {
  if (!cfg) throw new Error("Email isn't set up on this server (SMTP_HOST and SMTP_FROM)");
  if (!EMAIL_RE.test(to) || to.length > 254) throw new Error("That email address doesn't look right");
  let socket;
  const timer = setTimeout(() => socket?.destroy(new Error("The mail server took too long to answer")), timeoutMs);
  try {
    socket = await new Promise((resolve, reject) => {
      const s = cfg.secure
        ? tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? undefined : cfg.host, rejectUnauthorized: cfg.rejectUnauthorized }, () => resolve(s))
        : net.connect({ host: cfg.host, port: cfg.port }, () => resolve(s));
      socket = s; // so the timeout can abort a connection that never completes
      s.once("error", reject);
    });
    const s = new Session(socket);
    await s.cmd(null, [220], "the connection");
    const hello = `EHLO ${cfg.helo ?? "dogear.local"}`;
    let caps = (await s.cmd(hello, [250])).lines;
    let secure = cfg.secure;
    if (!secure && caps.some((c) => /^STARTTLS\b/i.test(c))) {
      await s.cmd("STARTTLS", [220]);
      s.detach();
      socket = await new Promise((resolve, reject) => {
        const t = tls.connect({ socket, servername: net.isIP(cfg.host) ? undefined : cfg.host, rejectUnauthorized: cfg.rejectUnauthorized }, () => resolve(t));
        t.once("error", reject);
      });
      s.use(socket);
      secure = true;
      caps = (await s.cmd(hello, [250])).lines;
    }
    if (cfg.user) {
      if (!secure && !cfg.allowInsecureAuth) throw new Error("The mail server offers no encryption; refusing to send the password in clear text (set SMTP_ALLOW_INSECURE_AUTH=1 for a local relay)");
      const auth = caps.find((c) => /^AUTH\b/i.test(c)) ?? "";
      if (/\bPLAIN\b/i.test(auth)) await s.cmd(`AUTH PLAIN ${Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString("base64")}`, [235], "the login");
      else if (/\bLOGIN\b/i.test(auth)) {
        await s.cmd("AUTH LOGIN", [334], "the login");
        await s.cmd(Buffer.from(cfg.user).toString("base64"), [334], "the login");
        await s.cmd(Buffer.from(cfg.pass).toString("base64"), [235], "the login");
      } else throw new Error("The mail server offers no supported login method (PLAIN or LOGIN)");
    }
    await s.cmd(`MAIL FROM:<${addressOf(cfg.from)}>`, [250]);
    await s.cmd(`RCPT TO:<${to}>`, [250, 251]);
    await s.cmd("DATA", [354]);
    const body = buildMessage({ from: cfg.from, to, subject, text, html }).replace(/\r\n\./g, "\r\n.."); // dot-stuffing
    socket.write(`${body}\r\n.\r\n`);
    await s.cmd(null, [250], "the message");
    await s.cmd("QUIT", [221]).catch(() => {});
  } finally {
    clearTimeout(timer);
    socket?.end();
  }
}
