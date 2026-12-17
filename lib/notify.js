// Delivering a digest or alerts to where the user wants them: a webhook (ntfy for phone push, Slack, Discord, or plain
// JSON for anything else, e.g. Home Assistant) and/or email when the server has SMTP set up.
//
// Webhook safety: only http(s); no redirects; a 10 s limit; and addresses on private networks (this machine, the LAN,
// cloud metadata) are refused unless the user is an admin or NOTIFY_ALLOW_PRIVATE=1, so an account can't use the server
// to reach things only the server can reach. (The address is checked when resolved; DNS that changes between the check
// and the request is not defended against.)
import dns from "node:dns/promises";
import net from "node:net";
import { HttpError } from "./schemas.js";
import { sendMail, smtpConfig } from "./smtp.js";

export const FORMATS = ["ntfy", "slack", "discord", "json"];

/** Loopback, private (RFC 1918 / ULA), link-local, CGNAT, unspecified, multicast or reserved addresses. */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]);
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8");
  }
  return true; // not an address at all: refuse
}

export async function checkWebhookUrl(raw, { allowPrivate = false } = {}) {
  let url;
  try { url = new URL(String(raw ?? "").trim()); } catch { throw new HttpError(400, "That webhook address isn't a valid URL"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new HttpError(400, "Webhook addresses must start with https:// (or http://)");
  if (url.username || url.password) throw new HttpError(400, "Put credentials in the webhook's own token, not in user:password@ form");
  if (String(raw).length > 500) throw new HttpError(400, "That webhook address is too long");
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addrs;
    try { addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }); }
    catch { throw new HttpError(400, `Can't find the server "${host}"`); }
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new HttpError(400, "That address is on a private network. Only an admin can send to private addresses (or set NOTIFY_ALLOW_PRIVATE=1).");
  }
  return url;
}

/** Admins may target private addresses (their own LAN's ntfy, Home Assistant...). Accepts a session user or a stored account. */
export const allowPrivateFor = (user) => !!user?.admin || user?.role === "admin" || process.env.NOTIFY_ALLOW_PRIVATE === "1";

/** POST one message to a webhook in the chosen format. Throws with a readable reason. */
export async function sendWebhook(target, { title, text, payload }, { user, timeoutMs = 10000 } = {}) {
  const url = await checkWebhookUrl(target.url, { allowPrivate: allowPrivateFor(user) });
  const format = FORMATS.includes(target.format) ? target.format : "json";
  let body, headers = { "User-Agent": "dogear" };
  if (format === "ntfy") {
    url.searchParams.set("title", title.slice(0, 200)); // query parameters carry UTF-8 safely (headers can't)
    url.searchParams.set("tags", "page_facing_up");
    body = text.length > 3800 ? `${text.slice(0, 3800)}\n…` : text; // ntfy turns long messages into attachments
    headers["Content-Type"] = "text/plain; charset=utf-8";
  } else if (format === "slack") {
    body = JSON.stringify({ text: `*${title}*\n${text}`.slice(0, 39000) });
    headers["Content-Type"] = "application/json";
  } else if (format === "discord") {
    const msg = `**${title}**\n${text}`;
    body = JSON.stringify({ username: "Dogear", content: msg.length > 1990 ? `${msg.slice(0, 1990)}…` : msg });
    headers["Content-Type"] = "application/json";
  } else {
    body = JSON.stringify({ title, text, ...payload, sent: new Date().toISOString() });
    headers["Content-Type"] = "application/json";
  }
  let res;
  try { res = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new Error(e.name === "TimeoutError" ? "The webhook took too long to answer" : `Couldn't reach the webhook (${e.cause?.code ?? e.message})`); }
  if (res.status < 200 || res.status >= 300) throw new Error(`The webhook answered ${res.status}${res.status >= 300 && res.status < 400 ? " (a redirect; use the final address)" : ""}`);
}

/**
 * Send to every channel the user set up. Returns [{channel, ok, error?}] (never throws for a single channel).
 * message: {title, text, html?, payload?}
 */
export async function deliver(settings, message, { user } = {}) {
  const results = [];
  if (settings.webhook?.url) {
    try { await sendWebhook(settings.webhook, message, { user }); results.push({ channel: "webhook", ok: true }); }
    catch (e) { results.push({ channel: "webhook", ok: false, error: e.message }); }
  }
  if (settings.email) {
    if (!smtpConfig()) results.push({ channel: "email", ok: false, error: "Email isn't set up on this server" });
    else {
      try { await sendMail({ to: settings.email, subject: message.title, text: message.text, html: message.html }); results.push({ channel: "email", ok: true }); }
      catch (e) { results.push({ channel: "email", ok: false, error: e.message }); }
    }
  }
  return results;
}
