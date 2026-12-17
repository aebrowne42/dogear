// Digest and alert delivery on a schedule. Settings live in each user's prefs (data/prefs/<id>.json, key "digest"):
//   { enabled, frequency: weekly|daily, day: 0-6 (Sunday = 0), hour: 0-23, tz, detail: full|counts, alerts,
//     webhook: {url, format} | null, email | null, ...bookkeeping (last_slot, last_sent, last_status, pushed, seen_insights) }
// Times are the user's own (tz from their browser), not the server's: a container usually runs on UTC.
// A digest that fell due while the server was off goes out on the next check within 24 hours, never twice.
import { readdir } from "node:fs/promises";
import { PREFS_DIR } from "./paths.js";
import { getPrefs, setPref } from "./prefs.js";
import { getUserById } from "./users.js";
import { listResults } from "./store.js";
import { buildDigest, digestText, digestHtml, buildAlerts, alertsText } from "./digest.js";
import { deliver, checkWebhookUrl, FORMATS, allowPrivateFor } from "./notify.js";
import { smtpConfig, EMAIL_RE } from "./smtp.js";
import { sanitizeLayout, DEFAULT_LAYOUT } from "./home.js";
import { HttpError } from "./schemas.js";

const HOUR = 3600e3;
const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmtCache = new Map();
/** Local weekday (0-6), hour and date of an instant in a time zone. */
export function zoned(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { weekday: WEEKDAY[p.weekday], hour: Number(p.hour) % 24, date: `${p.year}-${p.month}-${p.day}` };
}
export const validTimeZone = (tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return typeof tz === "string" && tz.length < 64; } catch { return false; } };

/** The latest scheduled instant at or before `now` (ms), or null. */
export function lastSlot(now, { frequency = "weekly", day = 1, hour = 8, tz = "UTC" } = {}) {
  const top = Math.floor(now / HOUR) * HOUR;
  const span = frequency === "daily" ? 26 : 24 * 8;
  for (let h = 0; h <= span; h++) {
    const t = top - h * HOUR, p = zoned(t, tz);
    if (p.hour === hour && (frequency === "daily" || p.weekday === day)) return t;
  }
  return null;
}

const DEFAULTS = { enabled: false, frequency: "weekly", day: 1, hour: 8, tz: "UTC", detail: "full", alerts: false, webhook: null, email: null };
/** What the settings page may see (no bookkeeping). */
export function publicDigest(dg) {
  const d = { ...DEFAULTS, ...(dg ?? {}) };
  return { enabled: d.enabled, frequency: d.frequency, day: d.day, hour: d.hour, tz: d.tz, detail: d.detail, alerts: d.alerts, webhook: d.webhook, email: d.email,
    last_sent: d.last_sent ?? null, last_status: d.last_status ?? null, last_alert_sent: d.last_alert_sent ?? null, last_alert_status: d.last_alert_status ?? null };
}

/** Validate a settings change on top of the current settings. Network check of the webhook happens here. */
export async function sanitizeDigest(input, current = {}, { user, now = Date.now() } = {}) {
  if (!input || typeof input !== "object") throw new HttpError(400, "Expected digest settings");
  const cur = { ...DEFAULTS, ...current };
  const d = { ...cur };
  const bad = (m) => { throw new HttpError(400, m); };
  if ("enabled" in input) d.enabled = input.enabled === true;
  if ("alerts" in input) d.alerts = input.alerts === true;
  if ("frequency" in input) d.frequency = ["weekly", "daily"].includes(input.frequency) ? input.frequency : bad("How often: weekly or daily");
  if ("day" in input) d.day = Number.isInteger(input.day) && input.day >= 0 && input.day <= 6 ? input.day : bad("Pick a day of the week");
  if ("hour" in input) d.hour = Number.isInteger(input.hour) && input.hour >= 0 && input.hour <= 23 ? input.hour : bad("Pick an hour (0-23)");
  if ("tz" in input) d.tz = validTimeZone(input.tz) ? input.tz : bad("Unknown time zone");
  if ("detail" in input) d.detail = ["full", "counts"].includes(input.detail) ? input.detail : bad("Detail: full or counts");
  if ("webhook" in input) {
    const w = input.webhook;
    if (!w || !w.url) d.webhook = null;
    else d.webhook = { url: (await checkWebhookUrl(w.url, { allowPrivate: allowPrivateFor(user) })).toString(), format: FORMATS.includes(w.format) ? w.format : "json" };
  }
  if ("email" in input) {
    const e = typeof input.email === "string" ? input.email.trim() : "";
    if (!e) d.email = null;
    else if (!smtpConfig()) bad("Email isn't set up on this server (an admin sets SMTP_HOST and SMTP_FROM)");
    else d.email = EMAIL_RE.test(e) && e.length <= 254 ? e : bad("That email address doesn't look right");
  }
  if ((d.enabled || d.alerts) && !d.webhook && !d.email) bad("Choose where to send it: a webhook address or an email address");
  // just switched on, or the schedule changed: the slot that already passed is not "missed"
  if (d.enabled && (!cur.enabled || d.frequency !== cur.frequency || d.day !== cur.day || d.hour !== cur.hour || d.tz !== cur.tz)) d.last_slot = lastSlot(now, d);
  return d;
}

const layoutOf = (prefs) => { try { return prefs.home ? sanitizeLayout(prefs.home) : DEFAULT_LAYOUT; } catch { return DEFAULT_LAYOUT; } };
const appUrl = () => process.env.APP_URL || null;

/** The digest for one user as a message (title, text, html, payload). */
export function digestMessage(d, { detail = "full" } = {}) {
  const { title, text } = digestText(d, { detail, appUrl: appUrl() });
  const counts = { period: d.period, added: d.added.count, coming_up: d.coming_up.soon, overdue: d.coming_up.overdue, insights: d.insights.items.length, needs_review: d.review.count };
  return { title, text, html: digestHtml(d, { detail, appUrl: appUrl() }), payload: { kind: "digest", ...(detail === "full" ? { digest: d } : { counts }) } };
}

export async function digestFor(user, prefs, { now = Date.now(), days } = {}) {
  const dg = { ...DEFAULTS, ...(prefs.digest ?? {}) };
  const metas = await listResults(user);
  return buildDigest(metas, { today: zoned(now, dg.tz).date, tz: dg.tz, days: days ?? (dg.frequency === "daily" ? 1 : 7), dismissed: prefs.dismissed_insights ?? [], layout: layoutOf(prefs), seenInsights: dg.seen_insights ?? null });
}

/** One pass over every user with a schedule: send what is due. Returns what was attempted (for tests and logs). */
export async function runScheduled(now = Date.now()) {
  let files = [];
  try { files = (await readdir(PREFS_DIR)).filter((f) => f.endsWith(".json")); } catch { return []; }
  const report = [];
  for (const f of files) {
    const userId = f.slice(0, -5);
    try {
      const prefs = await getPrefs(userId);
      const dg = prefs.digest;
      if (!dg?.enabled && !dg?.alerts) continue;
      const user = await getUserById(userId);
      if (!user || user.disabled) continue;
      const patch = {};
      const slot = dg.enabled ? lastSlot(now, dg) : null;
      if (slot && slot !== dg.last_slot && now - slot < 24 * HOUR) {
        const d = await digestFor(user, prefs, { now });
        const results = await deliver(dg, digestMessage(d, dg), { user });
        Object.assign(patch, { last_slot: slot, last_sent: new Date(now).toISOString(), last_status: results, seen_insights: d.insights.ids.slice(0, 500) });
        report.push({ user: userId, kind: "digest", results });
      }
      if (dg.alerts) {
        const metas = await listResults(user);
        const alerts = buildAlerts(metas, { today: zoned(now, dg.tz ?? "UTC").date, dismissed: prefs.dismissed_insights ?? [] }).filter((a) => a.level !== "info");
        const pushed = new Set(dg.pushed ?? []);
        const fresh = alerts.filter((a) => !pushed.has(a.id));
        if (fresh.length) {
          const results = await deliver(dg, { ...alertsText(fresh, { detail: dg.detail, appUrl: appUrl() }), payload: { kind: "alerts", alerts: dg.detail === "full" ? fresh : fresh.length } }, { user });
          Object.assign(patch, { last_alert_sent: new Date(now).toISOString(), last_alert_status: results });
          if (results.some((r) => r.ok)) patch.pushed = [...pushed, ...fresh.map((a) => a.id)].slice(-500); // failed: try again next time
          report.push({ user: userId, kind: "alerts", count: fresh.length, results });
        }
      }
      if (Object.keys(patch).length) await setPref(userId, "digest", { ...((await getPrefs(userId)).digest ?? {}), ...patch });
    } catch (e) { console.warn(`Digest/alerts for ${userId} failed:`, e.message); }
  }
  return report;
}

let running = false;
export function startScheduler({ everyMs = Number(process.env.DIGEST_CHECK_MS) || 5 * 60e3 } = {}) {
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runScheduled(); } catch (e) { console.warn("Scheduled digests failed:", e.message); }
    running = false;
  };
  setTimeout(tick, Math.min(everyMs, 30e3)).unref();
  setInterval(tick, everyMs).unref();
}
