// Made-up financial documents for testdump/ (see scripts/make-testdump.mjs): one fictional person and their side
// business, January to June 2026, all consistent with each other: pay stubs -> payroll deposits, receipts -> card
// lines, Visa statement -> Visa payment, invoices -> client deposits. Every name, business and number is invented.
// Writes <out>/11-… to 18-…, expected-values.csv and expected-transactions.csv, and adds its rows to manifest.csv.
// Deterministic: the same code always makes the same documents.
import { PDFDocument, createCanvas, loadImage } from "@napi-rs/canvas";
import { mkdirSync, writeFileSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

// ---------- helpers ----------
const SEED = 20260105;
let seed = SEED;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const pct = (c, p) => Math.round(c * p);
const fmt = (c) => { const s = Math.abs(c); return (c < 0 ? "-" : "") + Math.floor(s / 100).toLocaleString("en-US") + "." + String(s % 100).padStart(2, "0"); };
const usd = (c) => (c < 0 ? "-$" : "$") + fmt(Math.abs(c));
const eur = (c) => { const s = Math.abs(c); return (c < 0 ? "-" : "") + Math.floor(s / 100).toLocaleString("fr-FR").replace(/[  ]/g, " ") + "," + String(s % 100).padStart(2, "0") + " €"; };
const money = (c) => (c / 100).toFixed(2);
const D = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const add = (d, n) => new Date(d.getTime() + n * 864e5);
const iso = (d) => d.toISOString().slice(0, 10);
const MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const mdy = (d) => `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${d.getUTCFullYear()}`;
const md = (d) => `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
const long = (d) => `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
const short = (d) => `${MON[d.getUTCMonth()].slice(0, 3)} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
const dmy = (d) => `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const weekdayBack = (d) => { const w = d.getUTCDay(); return w === 6 ? add(d, -1) : w === 0 ? add(d, -2) : d; };
const clock = () => { const h = ri(8, 20), m = ri(0, 59); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };

// ---------- drawing ----------
const M = createCanvas(10, 10).getContext("2d");
const FACE = { sans: "DejaVu Sans", serif: "DejaVu Serif", mono: "DejaVu Sans Mono", ubuntu: "Ubuntu" };
const font = (o) => `${o.italic ? "italic " : ""}${o.bold ? "bold " : ""}${o.size ?? 10}px '${FACE[o.face ?? "sans"]}'`;
const width = (s, o) => { M.font = font(o); return M.measureText(s).width; };
function wrap(s, w, o) {
  const out = [];
  for (const para of String(s).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) { const t = line ? line + " " + word : word; if (width(t, o) > w && line) { out.push(line); line = word; } else line = t; }
    out.push(line);
  }
  return out;
}
class Doc {
  constructor(w, h, meta = {}) { Object.assign(this, { w, h, meta, pages: [], face: meta.face ?? "sans", top: meta.top ?? 50, bottom: meta.bottom ?? h - 60, header: null }); }
  newPage() { this.ops = []; this.pages.push(this.ops); this.y = this.top; if (this.header) this.header(this, this.pages.length); return this; }
  add(f) { this.ops.push(f); }
  text(x, y, s, o = {}) { const f = { face: this.face, ...o }; this.add((g) => { g.font = font(f); g.fillStyle = f.color ?? "#1a1a1a"; g.textAlign = f.align ?? "left"; g.textBaseline = "alphabetic"; g.fillText(String(s), x, y); }); }
  para(x, s, w, o = {}) { const lh = (o.size ?? 10) * (o.lh ?? 1.45); for (const line of wrap(s, w, { face: this.face, ...o })) { this.need(lh); this.y += lh; this.text(x, this.y, line, o); } }
  need(h) { if (this.y + h > this.bottom) this.newPage(); }
  rect(x, y, w, h, o = {}) { this.add((g) => { if (o.fill) { g.fillStyle = o.fill; g.fillRect(x, y, w, h); } if (o.stroke) { g.strokeStyle = o.stroke; g.lineWidth = o.lw ?? 0.75; g.strokeRect(x, y, w, h); } }); }
  line(x1, y1, x2, y2, o = {}) { this.add((g) => { g.strokeStyle = o.color ?? "#9a9a9a"; g.lineWidth = o.lw ?? 0.5; g.setLineDash(o.dash ?? []); g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.setLineDash([]); }); }
  circle(x, y, r, o = {}) { this.add((g) => { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); if (o.fill) { g.fillStyle = o.fill; g.fill(); } if (o.stroke) { g.strokeStyle = o.stroke; g.lineWidth = o.lw ?? 1; g.stroke(); } }); }
  stamp(x, y, s, o = {}) { this.add((g) => { g.save(); g.translate(x, y); g.rotate((o.angle ?? -12) * Math.PI / 180); g.font = font({ bold: true, size: o.size ?? 28, face: "sans" }); const w = g.measureText(s).width; g.globalAlpha = 0.75; g.strokeStyle = g.fillStyle = o.color ?? "#c62828"; g.lineWidth = 2.5; g.strokeRect(-w / 2 - 10, -(o.size ?? 28) - 4, w + 20, (o.size ?? 28) + 14); g.textAlign = "center"; g.fillText(s, 0, 0); g.restore(); }); }
  footer(s, o = {}) { this.add((g, c) => { g.font = font({ size: 7.5, face: this.face }); g.fillStyle = "#666"; g.textAlign = "left"; g.fillText(s, 50, this.h - 30); g.textAlign = "right"; g.fillText(`Page ${c.page} of ${c.pages}`, this.w - 50, this.h - 30); }); }
  cell(x, c, y, v, o) {
    const pad = 4, s = String(v);
    if (c.align === "right") this.text(x + c.w - pad, y, s, { ...o, align: "right" });
    else if (c.align === "center") this.text(x + c.w / 2, y, s, { ...o, align: "center" });
    else this.text(x + pad, y, s, o);
  }
  table(cols, rows, o = {}) {
    const x0 = o.x ?? 50, rowH = o.rowH ?? 16, size = o.size ?? 9, face = o.face ?? this.face;
    const xs = []; let x = x0; for (const c of cols) { xs.push(x); x += c.w; } const tw = x - x0;
    for (const [i, c] of cols.entries()) for (const r of rows) { const v = typeof c.key === "function" ? c.key(r) : r[c.key ?? i]; if (v != null && width(String(v), { size, face, bold: r.bold }) > c.w - 6) throw new Error(`cell too wide: "${v}" in ${c.h} (${c.w})`); }
    const head = () => {
      this.need(rowH * 2);
      this.rect(x0, this.y, tw, rowH + 2, { fill: o.headFill ?? "#e9edf2" });
      cols.forEach((c, i) => this.cell(xs[i], c, this.y + rowH - 3.5, c.h, { size, bold: true, face, color: o.headColor ?? "#1a1a1a" }));
      this.y += rowH + 2;
    };
    head();
    rows.forEach((r, k) => {
      const before = this.pages.length; this.need(rowH);
      if (this.pages.length !== before) head();
      if (o.zebra && k % 2) this.rect(x0, this.y, tw, rowH, { fill: "#f5f6f8" });
      cols.forEach((c, i) => { const v = typeof c.key === "function" ? c.key(r) : r[c.key ?? i]; if (v != null && v !== "") this.cell(xs[i], c, this.y + rowH - 4.5, v, { size, face, bold: r.bold }); });
      if (o.lines !== false) this.line(x0, this.y + rowH, x0 + tw, this.y + rowH, { color: "#d5d9de" });
      this.y += rowH;
    });
    if (o.box) this.rect(x0, this.y - rows.length * rowH - rowH - 2, tw, rows.length * rowH + rowH + 2, { stroke: "#888" });
  }
}
function pdfOf(doc) {
  const p = new PDFDocument({ title: doc.meta.title, author: doc.meta.author, creator: doc.meta.creator ?? "testdump generator", subject: doc.meta.subject });
  doc.pages.forEach((ops, i) => { const g = p.beginPage(doc.w, doc.h); for (const f of ops) f(g, { page: i + 1, pages: doc.pages.length }); p.endPage(); });
  return p.close();
}
function scan(doc, i, o = {}) {
  const s = o.scale ?? 2, pad = o.pad ?? 0;
  const W = Math.round((doc.w + pad * 2) * s), H = Math.round((doc.h + pad * 2) * s);
  const c = createCanvas(W, H), g = c.getContext("2d");
  g.fillStyle = o.bg ?? "#fff"; g.fillRect(0, 0, W, H);
  g.save(); g.translate(W / 2, H / 2); g.rotate((o.rotate ?? 0) * Math.PI / 180); g.scale(s, s); g.translate(-doc.w / 2, -doc.h / 2);
  if (pad) { g.shadowColor = "rgba(0,0,0,0.45)"; g.shadowBlur = 12 * s; g.shadowOffsetX = 3 * s; g.shadowOffsetY = 4 * s; }
  g.fillStyle = o.paper ?? "#fdfcf7"; g.fillRect(0, 0, doc.w, doc.h);
  g.shadowColor = "transparent";
  for (const f of doc.pages[i]) f(g, { page: i + 1, pages: doc.pages.length });
  g.restore();
  if (o.shade) { const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, "rgba(255,250,235,0)"); gr.addColorStop(1, `rgba(30,20,0,${o.shade})`); g.fillStyle = gr; g.fillRect(0, 0, W, H); }
  const img = g.getImageData(0, 0, W, H), d = img.data, n = o.noise ?? 10, fade = o.fade ?? 0;
  for (let k = 0; k < d.length; k += 4) { const r = (rnd() - 0.5) * n; for (let j = 0; j < 3; j++) { const v = d[k + j] + (255 - d[k + j]) * fade + r; d[k + j] = v < 0 ? 0 : v > 255 ? 255 : v; } }
  g.putImageData(img, 0, 0);
  return c;
}
async function scanPdf(doc, o) {
  const p = new PDFDocument({ title: "Scanned document", creator: "Office scanner" });
  for (let i = 0; i < doc.pages.length; i++) {
    const img = await loadImage(scan(doc, i, o).toBuffer("image/jpeg", 72));
    const g = p.beginPage(doc.w, doc.h); g.drawImage(img, 0, 0, doc.w, doc.h); p.endPage();
  }
  return p.close();
}
const barcode = (d, x, y, w, h) => { let cx = x; while (cx < x + w) { const bw = pick([0.8, 0.8, 1.6, 2.4]); if (rnd() > 0.35) d.rect(cx, y, bw, h, { fill: "#111" }); cx += bw + 0.8; } };

/** Write the generated documents into `OUT` (the testdump folder). */
export async function makeFinance(OUT) {
  seed = SEED;
  // ---------- the world ----------
  const ME = { name: "Jordan Avery", a1: "418 Larkspur Lane, Apt 3B", a2: "Brookhaven Falls, OH 44921" };
  const STUDIO = { name: "Avery Design Studio", a1: ME.a1, a2: ME.a2, email: "hello@averydesign.example", phone: "(330) 555-0148" };
  const CLIENTS = {
    pinecrest: { name: "Pinecrest Dental Group", attn: "Attn: Helen Marsh, Office Manager", a1: "2200 Ridgeway Blvd, Suite 140", a2: "Brookhaven Falls, OH 44923" },
    tidewater: { name: "Tidewater Books", attn: "Attn: Sam Whitfield", a1: "77 Canal Street", a2: "Port Ellery, OH 44030" },
    okafor: { name: "Okafor & Lin Architects", attn: "Attn: Accounts Payable", a1: "1510 Market Square, 4th Floor", a2: "Wexley, OH 44113" },
  };
  const TAX = 0.0725;
  const checking = [], visa = [], savings = [];
  const docs = []; // {folder, file, doc | bytes, expected, tests, scan?}
  const post = (acct, date, desc, amt) => acct.push({ date, desc, amt });

  // ---- payroll (semi-monthly) ----
  const stubs = []; const ytd = {};
  for (let m = 1; m <= 6; m++) for (const half of [0, 1]) {
    const start = D(2026, m, half ? 16 : 1), end = D(2026, m, half ? lastDay(2026, m) : 15), pay = weekdayBack(end);
    const bonus = m === 3 && half ? 50000 : 0;
    const gross = 325000 + bonus, k401 = pct(gross, 0.05), health = 8640, dental = 920, life = 450;
    const fica = gross - health - dental, taxable = gross - k401 - health - dental;
    const t = { regular: 325000, bonus, gross, k401, health, dental, fed: pct(taxable, 0.112), ss: pct(fica, 0.062), med: pct(fica, 0.0145), state: pct(taxable, 0.0275), city: pct(fica, 0.02), life };
    t.net = gross - (k401 + health + dental + t.fed + t.ss + t.med + t.state + t.city + life);
    for (const [k, v] of Object.entries(t)) ytd[k] = (ytd[k] ?? 0) + v;
    stubs.push({ start, end, pay, cur: t, ytd: { ...ytd }, no: 4400 + stubs.length + 1 });
    post(checking, pay, "HALVORSEN ROBOTICS PAYROLL DIR DEP", t.net);
  }

  // ---- rent, savings, internet, ATM, interest ----
  for (let m = 1; m <= 6; m++) {
    post(checking, D(2026, m, 1), "MAPLE COURT PROPERTIES ACH RENT", -165000);
    post(checking, D(2026, m, 3), "TRANSFER TO SAVINGS ****9054", -20000);
    post(savings, D(2026, m, 3), "TRANSFER FROM CHECKING ****4821", 20000);
    post(checking, D(2026, m, 12), "FERNWAY FIBER AUTOPAY", m >= 4 ? -6999 : -6500);
    post(checking, D(2026, m, ri(5, 27)), "ATM WITHDRAWAL 2ND & ALDER ST", -pick([6000, 8000, 10000]));
  }
  post(checking, D(2026, 3, 9), "CHECK 1047", -12000);

  // ---- electric ----
  const KWH = [880, 815, 690, 560, 510, 640, 610, 702, 640, 520, 655, 840, 912, 845, 701, 588, 534]; // Jan 2025 … May 2026
  const RATE = { cust: 1250, energy: 13.86, dist: 4.12, rider: 0.21, tax: 0.035 };
  const elec = [];
  let meter = 48213;
  for (let k = 0; k < 11; k++) meter += KWH[k];
  for (let m = 1; m <= 6; m++) {
    const used = KWH[11 + m - 1], prev = meter, cur = meter + used; meter = cur;
    const energy = Math.round(used * RATE.energy), dist = Math.round(used * RATE.dist), rider = Math.round(used * RATE.rider);
    const sub = RATE.cust + energy + dist + rider, tax = pct(sub, RATE.tax), total = sub + tax;
    const b = { m, billDate: D(2026, m, 5), due: D(2026, m, 26), from: m === 1 ? D(2025, 12, 2) : D(2026, m - 1, 2), to: D(2026, m, 2), used, prev, cur, energy, dist, rider, sub, tax, total, hist: KWH.slice(m - 1, 11 + m) };
    elec.push(b);
    post(checking, b.due, "BRIGHTWATER POWER & LIGHT AUTOPAY", -total);
  }

  // ---- purchases (with receipts for some) ----
  const GROC = [["BANANAS", 189, 0], ["WHOLE MILK 1 GAL", 389, 0], ["EGGS LARGE DOZEN", 449, 0], ["SOURDOUGH LOAF", 549, 0], ["CHICKEN THIGHS", 1129, 0], ["BABY SPINACH 5OZ", 399, 0], ["CHEDDAR BLOCK 8OZ", 479, 0], ["GREEK YOGURT 32OZ", 599, 0], ["ROLLED OATS 42OZ", 529, 0], ["PASTA PENNE 1LB", 199, 0], ["MARINARA SAUCE", 449, 0], ["GROUND COFFEE 12OZ", 1099, 0], ["APPLES HONEYCRISP", 612, 0], ["AVOCADOS 4CT", 549, 0], ["SALMON FILLET", 1487, 0], ["BLACK BEANS CAN", 129, 0], ["RICE JASMINE 2LB", 449, 0], ["PEANUT BUTTER", 389, 0], ["ORANGE JUICE 52OZ", 529, 0], ["FROZEN PEAS 16OZ", 249, 0], ["TORTILLA CHIPS", 429, 0], ["PAPER TOWELS 6PK", 899, 1], ["DISH SOAP", 349, 1], ["AA BATTERIES 4PK", 679, 1], ["TRASH BAGS 40CT", 1049, 1], ["SPARKLING WATER 12PK", 599, 1], ["LAUNDRY DETERGENT", 1399, 1]];
  const receipts = [];
  function grocery(date, card) {
    const n = ri(6, 13), items = [];
    for (let k = 0; k < n; k++) { const [name, price, tax] = pick(GROC); const q = rnd() < 0.2 ? 2 : 1; items.push({ name, price, q, tax }); }
    const sub = items.reduce((a, it) => a + it.price * it.q, 0), taxable = items.filter((it) => it.tax).reduce((a, it) => a + it.price * it.q, 0);
    const tax = pct(taxable, TAX), total = sub + tax;
    return { kind: "grocery", date, card, items, sub, taxable, tax, total, time: clock(), merchant: "Green Basket Market" };
  }
  const purchases = [];
  for (let m = 1; m <= 6; m++) {
    for (const d of [ri(2, 7), ri(9, 14), ri(16, 21), ri(23, 28)]) purchases.push(grocery(D(2026, m, d), rnd() < 0.75 ? "debit" : "visa"));
    for (const d of [ri(2, 14), ri(16, 28)]) { const gal = ri(9400, 13800) / 1000, ppg = [3019, 3089, 3159, 3249, 3319, 3279][m - 1] / 1000; purchases.push({ kind: "fuel", date: D(2026, m, d), card: "visa", gal, ppg, total: Math.round(gal * ppg * 100), pump: ri(1, 12), time: clock(), merchant: "Summit Fuel Stop" }); }
    for (let k = 0; k < 3; k++) { const items = [[pick(["OAT LATTE 12OZ", "AMERICANO 16OZ", "CHAI LATTE 12OZ", "CAPPUCCINO"]), pick([475, 525, 550])]]; if (rnd() < 0.6) items.push([pick(["BLUEBERRY SCONE", "ALMOND CROISSANT", "EGG BITES 2PC"]), pick([375, 425, 595])]); const sub = items.reduce((a, x) => a + x[1], 0), tax = pct(sub, TAX), tip = pick([0, 100, 200]); purchases.push({ kind: "coffee", date: D(2026, m, ri(1, 28)), card: "visa", items, sub, tax, tip, total: sub + tax + tip, time: clock(), merchant: "Copper Kettle Café" }); }
    { const menu = [["Lamb Biryani", 2200], ["Paneer Tikka Masala", 1850], ["Garlic Naan", 450], ["Samosa Chaat", 1100], ["Mango Lassi", 550], ["Chana Saag", 1600], ["Masala Chai", 400], ["Gulab Jamun", 700]]; const items = []; for (let k = 0; k < ri(3, 6); k++) items.push(pick(menu)); const sub = items.reduce((a, x) => a + x[1], 0), tax = pct(sub, TAX), tip = Math.round(sub * pick([0.18, 0.2, 0.22]) / 100) * 100; purchases.push({ kind: "restaurant", date: D(2026, m, ri(6, 27)), card: "visa", items, sub, tax, tip, total: sub + tax + tip, time: `${ri(6, 8)}:${String(ri(0, 59)).padStart(2, "0")} PM`, guests: ri(2, 3), table: ri(3, 18), server: pick(["Anika", "Marcus", "Dev"]), check: ri(10000, 99999), merchant: "Saffron Table" }); }
    purchases.push({ kind: "sub", date: D(2026, m, 9), card: "visa", total: 1599, desc: "GLIMMER TV 888-555-0199 CA" });
    purchases.push({ kind: "sub", date: D(2026, m, 14), card: "visa", total: 2400, desc: "NORTHPEAK HOSTING GRANITE BLUFF CO" });
  }
  for (const [m, d] of [[2, 11], [5, 7]]) { const items = [["RX #6604821 COPAY", 1000, 0], [pick(["IBUPROFEN 200MG 100CT", "ALLERGY RELIEF 30CT"]), pick([849, 1199]), 1], ["BANDAGES ASSORTED 30CT", 429, 1]]; const taxable = items.filter((x) => x[2]).reduce((a, x) => a + x[1], 0), sub = items.reduce((a, x) => a + x[1], 0), tax = pct(taxable, TAX); purchases.push({ kind: "pharmacy", date: D(2026, m, d), card: "visa", items, sub, tax, total: sub + tax, time: clock(), merchant: "Riverbend Pharmacy" }); }
  { const items = [["DECK SCREWS 1LB", 1149, 1], ["EXTERIOR STAIN 1GAL", 3899, 1], ["PAINT BRUSH 3IN", 899, 2], ["DROP CLOTH 9X12", 1299, 1]]; const sub = items.reduce((a, x) => a + x[1] * x[2], 0), tax = pct(sub, TAX); purchases.push({ kind: "hardware", date: D(2026, 4, 18), card: "visa", items, sub, tax, total: sub + tax, time: clock(), merchant: "Ironwood Hardware" }); }
  const DESC = { grocery: (p) => (p.card === "debit" ? "POS GREEN BASKET MKT #112 BROOKHAVEN OH" : "GREEN BASKET MKT #112 BROOKHAVEN OH"), fuel: () => "SUMMIT FUEL #38 BROOKHAVEN FALLS OH", coffee: () => "COPPER KETTLE CAFE BROOKHAVEN OH", restaurant: () => "SAFFRON TABLE PORT ELLERY OH", pharmacy: () => "RIVERBEND PHARMACY BROOKHAVEN OH", hardware: () => "IRONWOOD HARDWARE WEXLEY OH", sub: (p) => p.desc };
  for (const p of purchases) post(p.card === "debit" ? checking : visa, p.date, DESC[p.kind](p), -p.total);

  // ---- side business: invoices out (paid into checking), vendor bills ----
  const RATE_HR = 8500;
  const okaforLines = []; for (let k = 1; k <= 72; k++) { const lvl = pick(["Basic", "Standard", "Standard", "Complex"]); okaforLines.push({ d: `Retouching, Halden Library photo ${String(k).padStart(3, "0")} (${lvl})`, q: 1, u: { Basic: 1800, Standard: 2800, Complex: 4500 }[lvl] }); }
  const INV = [
    { no: "ADS-2026-001", to: "pinecrest", date: D(2026, 1, 9), terms: 30, lines: [{ d: "Logo design: 3 concepts, 2 revision rounds", q: 1, u: 165000 }, { d: "Brand guidelines (12-page PDF)", q: 1, u: 55000 }, { d: "Business card layout", q: 1, u: 20000 }], paid: D(2026, 2, 3), payDesc: "MOBILE DEPOSIT PINECREST DENTAL" },
    { no: "ADS-2026-002", to: "tidewater", date: D(2026, 2, 27), terms: 30, ref: "Agreement dated January 26, 2026, milestone 1", lines: [{ d: "Discovery workshop and site audit (hours)", q: 12, u: RATE_HR }, { d: "Wireframes, 12 page templates (hours)", q: 26, u: RATE_HR }, { d: "Design system setup (hours)", q: 9.5, u: RATE_HR }], paid: D(2026, 3, 24), payDesc: "ACH CREDIT TIDEWATER BOOKS" },
    { no: "ADS-2026-003", to: "okafor", date: D(2026, 3, 16), terms: 30, po: "OLA-PO-2291", lines: okaforLines, paid: D(2026, 4, 14), payDesc: "ACH CREDIT OKAFOR LIN ARCHITECTS" },
    { no: "ADS-2026-004", to: "tidewater", date: D(2026, 4, 20), terms: 30, ref: "Agreement dated January 26, 2026, milestone 2", lines: [{ d: "Visual design, 12 page templates (hours)", q: 31, u: RATE_HR }, { d: "Front-end build and CMS setup (hours)", q: 22.5, u: RATE_HR }, { d: "Launch support (hours)", q: 4, u: RATE_HR }], discount: 0.1, paid: D(2026, 5, 19), payDesc: "ACH CREDIT TIDEWATER BOOKS" },
    { no: "ADS-2026-005", to: "pinecrest", date: D(2026, 5, 4), terms: 30, lines: [{ d: "Patient newsletter design, spring issue (8 pages)", q: 1, u: 68000 }, { d: "Waiting room poster series (3 posters)", q: 3, u: 15000 }], reminder: D(2026, 6, 18) },
  ];
  for (const inv of INV) {
    inv.due = add(inv.date, inv.terms);
    inv.sub = inv.lines.reduce((a, l) => a + Math.round(l.q * l.u), 0);
    inv.disc = inv.discount ? -pct(inv.sub, inv.discount) : 0;
    inv.total = inv.sub + inv.disc;
    if (inv.paid) post(checking, inv.paid, inv.payDesc, inv.total);
  }
  const KESTREL = { no: "K-5531", date: D(2026, 3, 4), po: "ADS-118", lines: [["BC-16PT", "Business cards, 16pt matte, 2-sided", 500, 9], ["BR-TRI", "Tri-fold brochure, 100lb gloss", 250, 62], ["ENV-10", "#10 envelopes, printed return address", 500, 14], ["PRF-01", "Hard-copy proof", 1, 1500]], ship: 1850 };
  KESTREL.sub = KESTREL.lines.reduce((a, l) => a + l[2] * l[3], 0); KESTREL.tax = pct(KESTREL.sub, TAX); KESTREL.total = KESTREL.sub + KESTREL.ship + KESTREL.tax; KESTREL.due = add(KESTREL.date, 30);
  post(checking, D(2026, 3, 30), "BILL PAY KESTREL PRINT CO", -KESTREL.total);
  const CREDIT = { no: "CN-0142", date: D(2026, 4, 2), ref: "K-5531", lines: [["BR-TRI", "Reprint credit: brochure fold misaligned (50 of 250)", 50, -62]] };
  CREDIT.sub = CREDIT.lines.reduce((a, l) => a + l[2] * l[3], 0); CREDIT.tax = pct(CREDIT.sub, TAX); CREDIT.total = CREDIT.sub + CREDIT.tax;
  const BRUME = { no: "FA-2026-0117", date: D(2026, 2, 6), lines: [["Illustration couverture, catalogue printemps", 1, 95000], ["Illustrations intérieures (pleine page)", 4, 22500], ["Cession de droits, usage web et print, 2 ans", 1, 40000]] };
  BRUME.ht = BRUME.lines.reduce((a, l) => a + l[1] * l[2], 0); BRUME.tva = pct(BRUME.ht, 0.2); BRUME.ttc = BRUME.ht + BRUME.tva; BRUME.due = add(BRUME.date, 30); BRUME.fx = 1.0842;
  post(checking, D(2026, 2, 18), "INTL WIRE OUT ATELIER BRUME SARL", -Math.round(BRUME.ttc * BRUME.fx));
  post(checking, D(2026, 2, 18), "WIRE TRANSFER FEE", -2500);
  const NORTHPEAK = { no: "NP-88213", date: D(2026, 5, 14), total: 2400 };

  // ---- Visa: statement per calendar month, paid in full on the 22nd of the next month ----
  const VISA_LIMIT = 800000; let visaBal = 81240; const visaStmts = [];
  for (let m = 1; m <= 6; m++) {
    const payDate = D(2026, m, 22), payAmt = visaBal;
    post(checking, payDate, "CEDAR RIDGE VISA PAYMENT ****7730", -payAmt);
    post(visa, payDate, "PAYMENT THANK YOU", payAmt);
    const rows = visa.filter((t) => t.date.getUTCMonth() + 1 === m).sort((a, b) => a.date - b.date);
    const prev = visaBal, purch = -rows.filter((t) => t.amt < 0).reduce((a, t) => a + t.amt, 0), pays = rows.filter((t) => t.amt > 0).reduce((a, t) => a + t.amt, 0);
    visaBal = prev - pays + purch;
    visaStmts.push({ m, prev, purch, pays, bal: visaBal, rows });
  }

  // ---- interest at month end, then running balances ----
  for (let m = 1; m <= 6; m++) post(checking, D(2026, m, lastDay(2026, m)), "DIVIDEND EARNED", ri(9, 31));
  const ledger = (acct, open) => { acct.sort((a, b) => a.date - b.date || b.amt - a.amt); let b = open; for (const t of acct) { b += t.amt; t.bal = b; } return acct; };
  ledger(checking, 431218);
  let sb = 605000; for (let m = 1; m <= 6; m++) { const before = savings.filter((t) => t.date.getUTCMonth() + 1 <= m).reduce((a, t) => a + t.amt, sb); post(savings, D(2026, m, lastDay(2026, m)), "DIVIDEND EARNED 0.35% APY", Math.round(before * 0.0035 / 12)); }
  ledger(savings, 605000);
  const month = (acct, m) => acct.filter((t) => t.date.getUTCMonth() + 1 === m);
  const openOf = (acct, m, open) => { const prev = acct.filter((t) => t.date.getUTCMonth() + 1 < m); return prev.length ? prev[prev.length - 1].bal : open; };
  for (const t of checking) if (t.bal < 0) throw new Error("checking overdrawn " + iso(t.date));

  // =====================================================================================================
  // Documents
  // =====================================================================================================
  const exp = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const addDoc = (folder, file, doc, type, expected, tests) => { const r = { folder, file, doc, type, expected: exp(expected), tests }; docs.push(r); return r; };

  // ---------- bank: header ----------
  const bankHead = (title, sub) => (d) => {
    d.circle(70, 60, 18, { fill: "#1f5f4a" }); d.text(70, 65.5, "CR", { color: "#fff", bold: true, size: 13, align: "center" });
    d.text(96, 56, "Cedar Ridge Credit Union", { bold: true, size: 15, color: "#1f5f4a" });
    d.text(96, 71, "PO Box 4410 · Brookhaven Falls, OH 44921 · (330) 555-0100", { size: 7.5, color: "#555" });
    d.text(562, 56, title, { bold: true, size: 11, align: "right" }); d.text(562, 71, sub, { size: 8, align: "right", color: "#333" });
    d.line(50, 86, 562, 86, { color: "#1f5f4a", lw: 1.2 });
    d.footer("Federally insured by NCUA (fictional test document). Questions? Call (330) 555-0100 or write to the address above.");
    d.y = 100;
  };
  const addrBlock = (d, x, y, lines, o = {}) => lines.forEach((l, i) => d.text(x, y + i * 13, l, { size: 9.5, ...o, bold: o.bold && i === 0 }));
  const summaryBox = (d, x, y, w, rows, title) => {
    d.rect(x, y, w, 18 + rows.length * 15 + 6, { stroke: "#9bb5aa", fill: "#f3f8f6" });
    d.text(x + 10, y + 13, title, { bold: true, size: 9.5, color: "#1f5f4a" });
    rows.forEach(([k, v, b], i) => { d.text(x + 10, y + 32 + i * 15, k, { size: 9, bold: b }); d.text(x + w - 10, y + 32 + i * 15, v, { size: 9, bold: b, align: "right" }); });
  };

  // ---------- checking statements ----------
  for (let m = 1; m <= 6; m++) {
    const from = D(2026, m, 1), to = D(2026, m, lastDay(2026, m)), rows = month(checking, m), open = openOf(checking, m, 431218), close = rows[rows.length - 1].bal;
    const dep = rows.filter((t) => t.amt > 0), wd = rows.filter((t) => t.amt < 0);
    const d = new Doc(612, 792, { title: `Statement ${MON[m - 1]} 2026`, author: "Cedar Ridge Credit Union", bottom: 730 });
    d.header = bankHead("Member Statement", `${long(from)} – ${long(to)}`);
    d.newPage();
    addrBlock(d, 60, 118, [ME.name.toUpperCase(), ME.a1.toUpperCase(), ME.a2.toUpperCase()]);
    d.text(380, 118, "Member number: 1088342", { size: 9 }); d.text(380, 131, "Account: Everyday Checking ****4821", { size: 9 }); d.text(380, 144, `Statement date: ${mdy(add(to, 1))}`, { size: 9 });
    summaryBox(d, 60, 170, 492, [["Beginning balance", usd(open)], [`Deposits and other credits (${dep.length})`, "+" + usd(dep.reduce((a, t) => a + t.amt, 0))], [`Withdrawals and other debits (${wd.length})`, "-" + usd(-wd.reduce((a, t) => a + t.amt, 0))], ["Ending balance", usd(close), true]], "Everyday Checking summary");
    d.y = 270; d.text(50, d.y, "Transaction detail", { bold: true, size: 11, color: "#1f5f4a" }); d.y += 8;
    d.table([{ h: "Date", w: 52 }, { h: "Description", w: 230 }, { h: "Withdrawals", w: 76, align: "right" }, { h: "Deposits", w: 76, align: "right" }, { h: "Balance", w: 78, align: "right" }],
      [{ 0: md(from), 1: "Beginning balance", 4: fmt(open) }, ...rows.map((t) => ({ 0: md(t.date), 1: t.desc, 2: t.amt < 0 ? fmt(-t.amt) : "", 3: t.amt > 0 ? fmt(t.amt) : "", 4: fmt(t.bal) })), { 0: md(to), 1: "Ending balance", 4: fmt(close), bold: true }],
      { size: 8, rowH: 15, zebra: true, headFill: "#dcebe5" });
    d.y += 24; d.need(60);
    d.para(50, "Dividend rate on Everyday Checking balances over $1,000: 0.05% APY. To report an error or ask about an electronic transfer, call us within 60 days of the statement date. Keep this statement for your records.", 512, { size: 7.5, color: "#555" });
    addDoc("12-bank-statements", `checking-statement-2026-${String(m).padStart(2, "0")}.pdf`, d, "statement",
      { institution_name: "Cedar Ridge Credit Union", account_last_four: "4821", period_start: iso(from), period_end: iso(to), starting_balance: money(open), ending_balance: money(close), line_items: rows.length, total_deposits: money(dep.reduce((a, t) => a + t.amt, 0)), total_withdrawals: money(-wd.reduce((a, t) => a + t.amt, 0)) },
      "Monthly checking statement; balances carry over month to month");
  }
  // ---------- Visa statements (May, June) ----------
  for (const st of visaStmts.filter((s) => s.m >= 5)) {
    const m = st.m, from = D(2026, m, 1), to = D(2026, m, lastDay(2026, m)), due = D(2026, m + 1, 22), min = Math.max(3500, Math.round(st.bal * 0.02 / 100) * 100);
    const d = new Doc(612, 792, { title: `Visa statement ${MON[m - 1]} 2026`, author: "Cedar Ridge Credit Union", bottom: 730 });
    d.header = bankHead("Visa Rewards Statement", `Card ending 7730 · ${short(from)} – ${short(to)}`);
    d.newPage();
    addrBlock(d, 60, 118, [ME.name.toUpperCase(), ME.a1.toUpperCase(), ME.a2.toUpperCase()]);
    d.rect(330, 108, 232, 70, { fill: "#1f5f4a" });
    d.text(342, 126, "New balance", { color: "#fff", size: 9 }); d.text(550, 126, usd(st.bal), { color: "#fff", size: 13, bold: true, align: "right" });
    d.text(342, 146, "Minimum payment due", { color: "#fff", size: 9 }); d.text(550, 146, usd(min), { color: "#fff", size: 9, align: "right" });
    d.text(342, 164, "Payment due date", { color: "#fff", size: 9 }); d.text(550, 164, long(due), { color: "#fff", size: 9, bold: true, align: "right" });
    summaryBox(d, 60, 196, 240, [["Previous balance", usd(st.prev)], ["Payments and credits", "-" + usd(st.pays)], ["Purchases", "+" + usd(st.purch)], ["Fees charged", "$0.00"], ["Interest charged", "$0.00"], ["New balance", usd(st.bal), true]], "Account summary");
    summaryBox(d, 322, 196, 240, [["Credit limit", usd(VISA_LIMIT)], ["Available credit", usd(VISA_LIMIT - st.bal)], ["Purchase APR", "21.49%"], ["Rewards earned this period", `${Math.floor(st.purch / 100)} pts`], ["Days in billing cycle", String(lastDay(2026, m))]], "Credit and rewards");
    d.y = 330; d.text(50, d.y, "Transactions", { bold: true, size: 11, color: "#1f5f4a" }); d.y += 8;
    d.table([{ h: "Trans date", w: 62 }, { h: "Post date", w: 62 }, { h: "Description", w: 288 }, { h: "Amount", w: 100, align: "right" }],
      st.rows.map((t) => ({ 0: md(t.date), 1: md(t.date.getUTCDate() < lastDay(2026, m) ? add(t.date, 1) : t.date), 2: t.desc, 3: t.amt > 0 ? "-" + fmt(t.amt) : fmt(-t.amt) })), { size: 8, rowH: 15, zebra: true, headFill: "#dcebe5" });
    d.y += 20; d.need(40);
    d.para(50, "Minimum Payment Warning: if you make only the minimum payment each period, you will pay more in interest and it will take you longer to pay off your balance. Paid in full each month: no interest charged.", 512, { size: 7.5, color: "#555" });
    addDoc("12-bank-statements", `visa-statement-2026-${String(m).padStart(2, "0")}.pdf`, d, "statement",
      { institution_name: "Cedar Ridge Credit Union", account_last_four: "7730", period_start: iso(from), period_end: iso(to), starting_balance: money(st.prev), ending_balance: money(st.bal), line_items: st.rows.length, payment_due_date: iso(due), minimum_payment: money(min) },
      "Credit card statement; the new balance is paid from checking on the 22nd of the next month");
  }
  // ---------- savings, quarterly ----------
  for (const q of [1, 2]) {
    const ms = [q * 3 - 2, q * 3 - 1, q * 3], from = D(2026, ms[0], 1), to = D(2026, ms[2], lastDay(2026, ms[2]));
    const rows = savings.filter((t) => ms.includes(t.date.getUTCMonth() + 1)), open = openOf(savings, ms[0], 605000), close = rows[rows.length - 1].bal;
    const d = new Doc(612, 792, { title: `Savings statement Q${q} 2026`, author: "Cedar Ridge Credit Union" });
    d.header = bankHead("Quarterly Savings Statement", `${long(from)} – ${long(to)}`); d.newPage();
    addrBlock(d, 60, 118, [ME.name.toUpperCase(), ME.a1.toUpperCase(), ME.a2.toUpperCase()]);
    d.text(380, 118, "Member number: 1088342", { size: 9 }); d.text(380, 131, "Account: High-Yield Savings ****9054", { size: 9 });
    const div = rows.filter((t) => /DIVIDEND/.test(t.desc)).reduce((a, t) => a + t.amt, 0);
    summaryBox(d, 60, 170, 492, [["Beginning balance", usd(open)], ["Deposits", "+" + usd(rows.filter((t) => !/DIVIDEND/.test(t.desc)).reduce((a, t) => a + t.amt, 0))], ["Dividends earned", "+" + usd(div)], ["Ending balance", usd(close), true]], "High-Yield Savings summary");
    d.y = 270; d.table([{ h: "Date", w: 80 }, { h: "Description", w: 262 }, { h: "Amount", w: 80, align: "right" }, { h: "Balance", w: 90, align: "right" }],
      [{ 0: mdy(from), 1: "Beginning balance", 3: fmt(open) }, ...rows.map((t) => ({ 0: mdy(t.date), 1: t.desc, 2: fmt(t.amt), 3: fmt(t.bal) }))], { size: 8.5, rowH: 16, zebra: true, headFill: "#dcebe5" });
    d.y += 20; d.text(50, d.y, `Year-to-date dividends: ${usd(savings.filter((t) => /DIVIDEND/.test(t.desc) && t.date <= to).reduce((a, t) => a + t.amt, 0))}`, { size: 8.5 });
    addDoc("12-bank-statements", `savings-statement-2026-Q${q}.pdf`, d, "statement", { institution_name: "Cedar Ridge Credit Union", account_last_four: "9054", period_start: iso(from), period_end: iso(to), starting_balance: money(open), ending_balance: money(close), line_items: rows.length }, "Quarterly statement (three months in one period)");
  }

  // ---------- receipts ----------
  function thermal(lines, meta) {
    const W = 227; let h = 50; for (const l of lines) h += l.gap ?? (l.s ?? 8) * 1.5;
    const d = new Doc(W, Math.round(h + 40), { face: "mono", title: meta.title, author: meta.merchant, top: 18, bottom: 1e9 }); d.newPage();
    for (const l of lines) {
      d.y += l.gap ?? (l.s ?? 8) * 1.5;
      if (l.hr) { d.line(10, d.y - 3, W - 10, d.y - 3, { dash: [2, 2], color: "#333", lw: 0.6 }); continue; }
      if (l.bar) { barcode(d, 30, d.y - 6, W - 60, 26); d.y += 26; continue; }
      const o = { size: l.s ?? 8, bold: l.b, face: l.hand ? "serif" : "mono", italic: l.hand, color: l.hand ? "#1d3a8a" : "#111" };
      if (l.c) d.text(W / 2, d.y, l.t, { ...o, align: "center" });
      else { if (l.t) d.text(10, d.y, l.t, o); if (l.r) d.text(W - 10, d.y, l.r, { ...o, align: "right", size: l.hand ? 11 : o.size }); }
    }
    return d;
  }
  const cardLine = (p) => (p.card === "visa" ? "VISA ************7730" : "DEBIT ************6615");
  const recFile = (p) => `receipt-${p.merchant.toLowerCase().replace(/é/g, "e").replace(/[^a-z]+/g, "-")}-${iso(p.date)}.pdf`;
  const recExp = (p, extra = {}) => ({ merchant_name: p.merchant, transaction_date: iso(p.date), total: money(p.total), tax: p.tax != null ? money(p.tax) : undefined, card_last_four: p.card === "visa" ? "7730" : "6615", ...extra });
  function groceryReceipt(p) {
    const L = [{ t: "GREEN BASKET MARKET", c: 1, b: 1, s: 12 }, { t: "Store #112", c: 1 }, { t: "2150 Harmon Ave", c: 1 }, { t: "Brookhaven Falls, OH 44921", c: 1 }, { t: "(330) 555-0172", c: 1 }, { hr: 1 }];
    for (const it of p.items) { if (it.q > 1) L.push({ t: `  ${it.q} @ ${fmt(it.price)}` }); L.push({ t: it.name, r: `${fmt(it.price * it.q)} ${it.tax ? "T" : "N"}` }); }
    L.push({ hr: 1 }, { t: "SUBTOTAL", r: fmt(p.sub) }, { t: `TAX 7.25% ON ${fmt(p.taxable)}`, r: fmt(p.tax) }, { t: "TOTAL", r: fmt(p.total), b: 1, s: 10 }, { gap: 6 }, { t: cardLine(p), r: fmt(p.total) }, { t: `AUTH ${ri(100000, 999999)}  APPROVED` }, { gap: 6 }, { t: `${mdy(p.date)} ${p.time}` }, { t: `REG 0${ri(1, 6)} TRN ${ri(1000, 9999)} CSH ${pick(["MARIA", "DEVON", "LEE"])}` }, { t: `ITEMS SOLD ${p.items.reduce((a, it) => a + it.q, 0)}` }, { hr: 1 }, { t: "T = TAXABLE  N = NON-TAXABLE", c: 1, s: 7 }, { t: "Thank you for shopping local!", c: 1 }, { bar: 1 });
    return thermal(L, { title: "Receipt", merchant: p.merchant });
  }
  function fuelReceipt(p) {
    return thermal([{ t: "SUMMIT FUEL STOP #38", c: 1, b: 1, s: 11 }, { t: "4410 Route 9 North", c: 1 }, { t: "Brookhaven Falls, OH 44922", c: 1 }, { hr: 1 }, { t: `${mdy(p.date)}  ${p.time}` }, { t: `PUMP ${String(p.pump).padStart(2, "0")}   UNLEADED REG` }, { gap: 6 }, { t: "GALLONS", r: p.gal.toFixed(3) }, { t: "PRICE/GAL", r: "$" + p.ppg.toFixed(3) }, { t: "FUEL TOTAL", r: usd(p.total), b: 1 }, { hr: 1 }, { t: cardLine(p) }, { t: "ENTRY: CHIP   AUTH " + ri(100000, 999999) }, { t: "TOTAL CHARGED", r: usd(p.total), b: 1 }, { gap: 8 }, { t: "THANK YOU - DRIVE SAFE", c: 1 }], { title: "Fuel receipt", merchant: p.merchant });
  }
  function restaurantReceipt(p) {
    const L = [{ t: "SAFFRON TABLE", c: 1, b: 1, s: 13 }, { t: "Modern Indian Kitchen", c: 1 }, { t: "31 Harbor Road, Port Ellery, OH", c: 1 }, { hr: 1 }, { t: `Server: ${p.server}   Table ${p.table}   Guests ${p.guests}` }, { t: `Check #${p.check}   ${mdy(p.date)} ${p.time}` }, { hr: 1 }];
    for (const [n, c] of p.items) L.push({ t: n, r: fmt(c) });
    L.push({ hr: 1 }, { t: "Subtotal", r: fmt(p.sub) }, { t: "Sales tax 7.25%", r: fmt(p.tax) }, { t: "Amount", r: fmt(p.sub + p.tax), b: 1 }, { gap: 6 }, { t: cardLine(p) }, { t: `Auth code ${ri(100000, 999999)}` }, { gap: 6 }, { t: "Suggested tip: 18% " + fmt(pct(p.sub, 0.18)) + "  20% " + fmt(pct(p.sub, 0.2)), s: 7 }, { gap: 12 }, { t: "Tip:", r: fmt(p.tip), hand: 1, gap: 18 }, { t: "Total:", r: fmt(p.total), hand: 1, gap: 20 }, { gap: 10 }, { t: "x ____________________________" }, { t: "Customer copy - thank you!", c: 1 });
    return thermal(L, { title: "Guest check", merchant: p.merchant });
  }
  function coffeeReceipt(p) {
    const L = [{ t: "COPPER KETTLE CAFÉ", c: 1, b: 1, s: 11 }, { t: "12 Elm Street · Brookhaven Falls", c: 1 }, { t: `Order #${ri(100, 999)}   ${mdy(p.date)} ${p.time}`, c: 1 }, { hr: 1 }];
    for (const [n, c] of p.items) L.push({ t: n, r: fmt(c) });
    L.push({ hr: 1 }, { t: "Subtotal", r: fmt(p.sub) }, { t: "Tax", r: fmt(p.tax) }, { t: "Tip", r: fmt(p.tip) }, { t: "Total", r: fmt(p.total), b: 1 }, { t: cardLine(p) }, { gap: 8 }, { t: "Rewards: 7 of 10 stamps", c: 1 });
    return thermal(L, { title: "Receipt", merchant: p.merchant });
  }
  function itemReceipt(p, head, foot) {
    const L = [...head, { hr: 1 }, { t: `${mdy(p.date)} ${p.time}` }, { hr: 1 }];
    for (const it of p.items) { const [n, c, t] = it; const q = p.kind === "hardware" ? t : 1; if (q > 1) L.push({ t: `  ${q} @ ${fmt(c)}` }); L.push({ t: n, r: fmt(c * q) + (p.kind === "pharmacy" ? (t ? " T" : " N") : "") }); }
    L.push({ hr: 1 }, { t: "SUBTOTAL", r: fmt(p.sub) }, { t: "SALES TAX 7.25%", r: fmt(p.tax) }, { t: "TOTAL", r: fmt(p.total), b: 1, s: 10 }, { t: cardLine(p), r: fmt(p.total) }, { hr: 1 }, ...foot, { bar: 1 });
    return thermal(L, { title: "Receipt", merchant: p.merchant });
  }
  const RECEIPT = {
    grocery: groceryReceipt, fuel: fuelReceipt, restaurant: restaurantReceipt, coffee: coffeeReceipt,
    pharmacy: (p) => itemReceipt(p, [{ t: "RIVERBEND PHARMACY", c: 1, b: 1, s: 11 }, { t: "880 River Street", c: 1 }, { t: "Brookhaven Falls, OH 44921", c: 1 }, { t: "Pharmacy (330) 555-0190", c: 1 }], [{ t: "Rx items are not taxable.", c: 1, s: 7 }, { t: "Feel better soon!", c: 1 }]),
    hardware: (p) => itemReceipt(p, [{ t: "IRONWOOD HARDWARE", c: 1, b: 1, s: 11 }, { t: "Est. 1962", c: 1 }, { t: "5 Mill Street, Wexley, OH 44113", c: 1 }], [{ t: "Returns within 30 days with receipt", c: 1, s: 7 }]),
  };
  const pickReceipts = [["grocery", 1, 0], ["grocery", 2, 1], ["grocery", 4, 2], ["grocery", 6, 3], ["fuel", 1, 0], ["fuel", 5, 1], ["coffee", 3, 0], ["restaurant", 2, 0], ["restaurant", 6, 0], ["pharmacy", 2, 0], ["hardware", 4, 0], ["coffee", 6, 2]];
  const recDocs = {};
  for (const [kind, m, k] of pickReceipts) {
    const p = purchases.filter((x) => x.kind === kind && x.date.getUTCMonth() + 1 === m).sort((a, b) => a.date - b.date)[k];
    const extra = kind === "grocery" ? { line_items: p.items.length, subtotal: money(p.sub) } : kind === "restaurant" ? { tip: money(p.tip), subtotal: money(p.sub) } : kind === "fuel" ? { gallons: p.gal.toFixed(3), price_per_gallon: p.ppg.toFixed(3) } : { subtotal: money(p.sub) };
    recDocs[`${kind}-${m}-${k}`] = addDoc("13-receipts", recFile(p), RECEIPT[kind](p), "receipt", recExp(p, extra), { grocery: "Long grocery receipt; T/N tax flags, quantities", fuel: "Fuel receipt; gallons and price per gallon", coffee: "Short café receipt with tip", restaurant: "Restaurant check; tip and total look handwritten", pharmacy: "Pharmacy; Rx copay untaxed", hardware: "Hardware store; quantity lines" }[kind] + "; matches a line on the bank or Visa statement");
  }

  // ---------- pay stubs ----------
  function payStub(s) {
    const d = new Doc(612, 792, { title: `Earnings statement ${iso(s.pay)}`, author: "Halvorsen Robotics LLC", face: "ubuntu" });
    d.newPage();
    d.rect(50, 40, 512, 46, { fill: "#263238" });
    d.text(62, 62, "HALVORSEN ROBOTICS LLC", { bold: true, size: 14, color: "#fff" }); d.text(62, 77, "6000 Foundry Road · Brookhaven Falls, OH 44921 · Payroll (330) 555-0130", { size: 7.5, color: "#cfd8dc" });
    d.text(550, 68, "EARNINGS STATEMENT", { bold: true, size: 11, color: "#fff", align: "right" });
    const info = [["Employee", ME.name], ["Employee ID", "HR-20417"], ["Department", "Product Design"], ["Pay frequency", "Semi-monthly"]];
    const info2 = [["Pay period", `${mdy(s.start)} – ${mdy(s.end)}`], ["Pay date", mdy(s.pay)], ["Check / advice no.", String(s.no)], ["Filing status", "Single"]];
    info.forEach(([k, v], i) => { d.text(56, 108 + i * 14, k, { size: 8, color: "#555" }); d.text(150, 108 + i * 14, v, { size: 8.5, bold: i === 0 }); });
    info2.forEach(([k, v], i) => { d.text(330, 108 + i * 14, k, { size: 8, color: "#555" }); d.text(430, 108 + i * 14, v, { size: 8.5 }); });
    const c = s.cur, y = s.ytd;
    d.y = 175;
    d.table([{ h: "Earnings", w: 172 }, { h: "Rate", w: 70, align: "right" }, { h: "Hours", w: 60, align: "right" }, { h: "Current", w: 100, align: "right" }, { h: "Year to date", w: 110, align: "right" }],
      [["Regular salary", "", "86.67", fmt(c.regular), fmt(y.regular)], ...(y.bonus ? [["Quarterly bonus", "", "", c.bonus ? fmt(c.bonus) : "", fmt(y.bonus)]] : []), { 0: "Gross pay", 3: fmt(c.gross), 4: fmt(y.gross), bold: true }], { size: 8.5, headFill: "#eceff1" });
    d.y += 14;
    const ded = [["Pre-tax", "401(k) 5%", "k401"], ["Pre-tax", "Medical (PPO)", "health"], ["Pre-tax", "Dental", "dental"], ["Tax", "Federal income tax", "fed"], ["Tax", "Social Security", "ss"], ["Tax", "Medicare", "med"], ["Tax", "Ohio state income tax", "state"], ["Tax", "Brookhaven Falls city tax 2%", "city"], ["After-tax", "Supplemental life", "life"]];
    const dc = ded.reduce((a, r) => a + c[r[2]], 0), dy = ded.reduce((a, r) => a + y[r[2]], 0);
    d.table([{ h: "Type", w: 70 }, { h: "Deductions", w: 232 }, { h: "Current", w: 100, align: "right" }, { h: "Year to date", w: 110, align: "right" }],
      [...ded.map(([t, n, k]) => [t, n, fmt(c[k]), fmt(y[k])]), { 1: "Total deductions", 2: fmt(dc), 3: fmt(dy), bold: true }], { size: 8.5, headFill: "#eceff1" });
    d.y += 20;
    d.rect(50, d.y, 512, 50, { fill: "#e8f5e9", stroke: "#a5d6a7" });
    d.text(62, d.y + 20, "Gross pay", { size: 8 }); d.text(62, d.y + 36, usd(c.gross), { size: 11, bold: true });
    d.text(200, d.y + 20, "Total deductions", { size: 8 }); d.text(200, d.y + 36, usd(dc), { size: 11, bold: true });
    d.text(550, d.y + 20, "NET PAY", { size: 8, align: "right" }); d.text(550, d.y + 38, usd(c.net), { size: 15, bold: true, align: "right", color: "#1b5e20" });
    d.y += 72;
    d.text(56, d.y, `Direct deposit: Cedar Ridge Credit Union, checking ****4821   ${usd(c.net)}`, { size: 8.5 });
    d.text(56, d.y + 14, `Year to date: gross pay ${usd(y.gross)} · net pay ${usd(y.net)}`, { size: 8.5 });
    d.text(56, d.y + 28, `PTO balance: ${(40 + stubs.indexOf(s) * 3.33).toFixed(2)} hrs   Sick balance: ${(24 + stubs.indexOf(s) * 1.54).toFixed(2)} hrs`, { size: 8.5 });
    d.text(56, 750, "This is a statement of earnings and deductions, not a check. NON-NEGOTIABLE.", { size: 7.5, color: "#777" });
    return d;
  }
  const stubDocs = {};
  for (const [i, s] of stubs.entries()) if (i < 6 || i === 11) stubDocs[i] = addDoc("14-pay-stubs", `pay-stub-${iso(s.pay)}.pdf`, payStub(s), "pay stub (no built-in type)",
    { employer: "Halvorsen Robotics LLC", employee: ME.name, pay_date: iso(s.pay), period_start: iso(s.start), period_end: iso(s.end), gross_pay: money(s.cur.gross), net_pay: money(s.cur.net), ytd_gross: money(s.ytd.gross), ytd_net: money(s.ytd.net) },
    i === 5 ? "Includes a one-off bonus; net pay matches a payroll deposit" : "Semi-monthly pay stub with year-to-date column; net pay matches a payroll deposit");

  // ---------- electric bills ----------
  function electricBill(b) {
    const d = new Doc(612, 792, { title: `Electric bill ${MON[b.m - 1]} 2026`, author: "Brightwater Power & Light" });
    d.newPage();
    d.add((g) => { g.fillStyle = "#f9a825"; g.beginPath(); g.moveTo(62, 72); g.lineTo(76, 42); g.lineTo(74, 60); g.lineTo(86, 60); g.lineTo(70, 92); g.lineTo(73, 72); g.closePath(); g.fill(); });
    d.text(96, 60, "Brightwater", { bold: true, size: 18, color: "#0d47a1" }); d.text(96, 76, "POWER & LIGHT", { size: 9, color: "#0d47a1" });
    d.text(562, 52, "Account number", { size: 8, align: "right", color: "#555" }); d.text(562, 66, "2207-118-604-3", { size: 11, bold: true, align: "right" });
    d.text(562, 82, `Bill date ${mdy(b.billDate)}`, { size: 8.5, align: "right" });
    addrBlock(d, 56, 120, [ME.name, ME.a1, ME.a2]);
    d.text(56, 170, "Service address: 418 Larkspur Ln Apt 3B", { size: 8.5, color: "#444" });
    d.rect(340, 106, 222, 84, { fill: "#e3f2fd", stroke: "#90caf9" });
    d.text(352, 126, "Amount due", { size: 9 }); d.text(550, 130, usd(b.total), { size: 20, bold: true, align: "right", color: "#0d47a1" });
    d.text(352, 152, "Due date", { size: 9 }); d.text(550, 152, long(b.due), { size: 10, bold: true, align: "right" });
    d.text(352, 176, "AutoPay is on: do not pay. We'll draft checking ****4821.", { size: 7, color: "#333" });
    d.text(56, 216, "Your electricity use: last 12 months (kWh)", { bold: true, size: 10 });
    const base = 330, maxK = 1000;
    b.hist.forEach((k, i) => { const h = k / maxK * 90, x = 62 + i * 40; d.rect(x, base - h, 26, h, { fill: i === b.hist.length - 1 ? "#0d47a1" : "#90caf9" }); d.text(x + 13, base + 11, MON[(i + 0 + (b.m - 1)) % 12].slice(0, 3), { size: 7, align: "center", color: "#555" }); d.text(x + 13, base - h - 3, String(k), { size: 6.5, align: "center", color: "#333" }); });
    d.line(56, base, 548, base, { color: "#999" });
    const avg = Math.round(b.hist.reduce((a, k) => a + k, 0) / b.hist.length), days = Math.round((b.to - b.from) / 864e5);
    d.text(56, 362, `This period: ${b.used} kWh over ${days} days (${(b.used / days).toFixed(1)} kWh a day). 12-month average: ${avg} kWh.`, { size: 8.5 });
    d.y = 380; d.text(56, d.y + 10, "Charges for service " + `${mdy(b.from)} – ${mdy(b.to)}`, { bold: true, size: 10 }); d.y += 18;
    d.table([{ h: "Description", w: 300 }, { h: "Quantity", w: 100, align: "right" }, { h: "Amount", w: 112, align: "right" }], [
      ["Meter 7741029: previous read " + b.prev + ", current read " + b.cur, `${b.used} kWh`, ""], ["Customer charge", "", fmt(RATE.cust)], ["Energy charge @ $0.13860/kWh", `${b.used} kWh`, fmt(b.energy)], ["Distribution @ $0.04120/kWh", `${b.used} kWh`, fmt(b.dist)], ["Renewable energy rider @ $0.00210/kWh", `${b.used} kWh`, fmt(b.rider)], { 0: "Subtotal", 2: fmt(b.sub), bold: true }, ["State and local taxes 3.5%", "", fmt(b.tax)], { 0: "Total current charges", 2: fmt(b.total), bold: true }],
    { size: 8.5, rowH: 17, headFill: "#e3f2fd" });
    d.text(56, d.y + 18, `Previous balance ${usd(b.m === 1 ? 17020 : elec[b.m - 2].total)} · Payment received, thank you ${usd(-(b.m === 1 ? 17020 : elec[b.m - 2].total))} · Balance forward $0.00`, { size: 8 });
    d.line(40, 640, 572, 640, { dash: [4, 3], color: "#777" }); d.text(306, 652, "✂  Return this portion with a check payment. AutoPay customers: keep for your records.", { size: 7, align: "center", color: "#555" });
    d.text(56, 680, "Brightwater Power & Light · PO Box 9020 · Columbus, OH 43216", { size: 8.5 }); d.text(56, 694, `Account 2207-118-604-3 · ${ME.name}`, { size: 8.5 });
    d.text(420, 680, "Amount due", { size: 8.5 }); d.text(556, 680, usd(b.total), { size: 10, bold: true, align: "right" }); d.text(420, 694, "Due by", { size: 8.5 }); d.text(556, 694, mdy(b.due), { size: 8.5, align: "right" });
    d.text(56, 730, `<<2207118604300${String(b.total).padStart(7, "0")}${iso(b.due).replace(/-/g, "")}>>`, { face: "mono", size: 9 });
    return d;
  }
  const elecDocs = {};
  for (const b of elec) elecDocs[b.m] = addDoc("15-utility-bills", `electric-bill-2026-${String(b.m).padStart(2, "0")}.pdf`, electricBill(b), "invoice (utility)",
    { issuer: "Brightwater Power & Light", account_number: "2207-118-604-3", bill_date: iso(b.billDate), due_date: iso(b.due), service_from: iso(b.from), service_to: iso(b.to), kwh_used: b.used, tax: money(b.tax), total: money(b.total) },
    "Utility bill with a usage chart and a tear-off stub; autopaid from checking on the due date");
  function internetBill(m) {
    const amt = m >= 4 ? 6999 : 6500, date = D(2026, m, 1), d = new Doc(612, 792, { title: `Fernway Fiber bill ${MON[m - 1]}`, author: "Fernway Fiber" }); d.newPage();
    d.text(50, 66, "fernway", { bold: true, size: 26, color: "#00897b" }); d.text(160, 66, "fiber", { size: 26, color: "#4db6ac" });
    d.text(562, 54, "Monthly bill", { bold: true, size: 12, align: "right" }); d.text(562, 70, `Statement date ${short(date)}`, { size: 8.5, align: "right" }); d.text(562, 83, "Account FF-5512903", { size: 8.5, align: "right" });
    addrBlock(d, 50, 120, [ME.name, ME.a1, ME.a2]);
    d.rect(330, 108, 232, 56, { fill: "#e0f2f1" }); d.text(342, 128, "Total due", { size: 9 }); d.text(550, 132, usd(amt), { size: 18, bold: true, align: "right" }); d.text(342, 152, `AutoPay on ${short(D(2026, m, 12))}`, { size: 8.5 });
    d.y = 200;
    const plan = m >= 4 ? 7499 : 7000;
    d.table([{ h: "Service", w: 262 }, { h: "Period", w: 150 }, { h: "Amount", w: 100, align: "right" }], [["Fiber 500 (500/500 Mbps)", `${md(date)} – ${md(D(2026, m, lastDay(2026, m)))}`, fmt(plan)], ["Wi-Fi gateway rental", "", "0.00"], ["Paperless + AutoPay discount", "", "-5.00"], { 0: "Total due", 2: fmt(amt), bold: true }], { size: 9, rowH: 18, headFill: "#e0f2f1" });
    if (m === 4) { d.y += 24; d.para(50, "Price change: as of April 1, 2026 the monthly price of Fiber 500 rises from $70.00 to $74.99. Your AutoPay discount still applies.", 512, { size: 9, color: "#00695c" }); }
    d.footer("Fernway Fiber · support line (330) 555-0177 · fernway.example");
    return addDoc("15-utility-bills", `internet-bill-2026-${String(m).padStart(2, "0")}.pdf`, d, "invoice (utility)", { issuer: "Fernway Fiber", account_number: "FF-5512903", bill_date: iso(date), total: money(amt) }, m === 4 ? "Internet bill announcing a price rise" : "Short internet bill");
  }
  internetBill(3); internetBill(4);

  // ---------- invoices ----------
  function adsInvoice(inv) {
    const c = CLIENTS[inv.to], d = new Doc(612, 792, { title: `Invoice ${inv.no}`, author: STUDIO.name, bottom: 715 });
    d.header = (d, n) => {
      d.rect(0, 0, 612, 8, { fill: "#d9643a" });
      d.circle(70, 56, 19, { stroke: "#d9643a", lw: 2 }); d.text(70, 62.5, "A", { bold: true, size: 18, color: "#d9643a", align: "center" });
      d.text(100, 53, STUDIO.name, { bold: true, size: 14 }); d.text(100, 67, "Brand · Web · Print", { size: 8.5, color: "#666" });
      d.text(562, 62, n === 1 ? "INVOICE" : `Invoice ${inv.no} (continued)`, { bold: true, size: n === 1 ? 24 : 11, align: "right", color: "#333" });
      d.footer(`${STUDIO.name} · ${STUDIO.email} · ${STUDIO.phone}`);
      d.y = n === 1 ? 100 : 96;
    };
    d.newPage();
    d.text(50, 110, "BILL TO", { size: 7.5, bold: true, color: "#d9643a" }); addrBlock(d, 50, 125, [c.name, c.attn, c.a1, c.a2], { bold: true });
    const meta = [["Invoice number", inv.no], ["Invoice date", long(inv.date)], ["Due date", long(inv.due)], ["Terms", `Net ${inv.terms}`], ...(inv.po ? [["PO number", inv.po]] : [])];
    meta.forEach(([k, v], i) => { d.text(400, 112 + i * 14, k, { size: 8.5, color: "#666" }); d.text(562, 112 + i * 14, v, { size: 8.5, bold: i === 0, align: "right" }); });
    d.y = 200;
    if (inv.ref) { d.text(50, d.y, `Re: ${inv.ref}`, { size: 9, italic: true }); d.y += 12; }
    d.table([{ h: "Description", w: 282 }, { h: "Qty", w: 60, align: "right" }, { h: "Rate", w: 80, align: "right" }, { h: "Amount", w: 90, align: "right" }],
      inv.lines.map((l) => [l.d, String(l.q), fmt(l.u), fmt(Math.round(l.q * l.u))]), { size: 8.5, rowH: inv.lines.length > 20 ? 15 : 20, headFill: "#fbe9e2" });
    d.need(110); d.y += 14;
    const tot = [["Subtotal", fmt(inv.sub)], ...(inv.disc ? [[`Returning-client discount ${inv.discount * 100}%`, fmt(inv.disc)]] : []), ["Sales tax (services, not taxable)", "0.00"], ["Total due (USD)", usd(inv.total), 1]];
    tot.forEach(([k, v, b], i) => { d.text(440, d.y + i * 16, k, { size: 9, bold: b, align: "right" }); d.text(562, d.y + i * 16, v, { size: b ? 11 : 9, bold: b, align: "right" }); });
    d.y += tot.length * 16 + 20; d.need(50);
    d.para(50, `Payment: ACH or check payable to ${STUDIO.name}. Please put the invoice number on your payment. Late payments over 30 days may incur a 1.5% monthly fee. Thank you for your business!`, 512, { size: 8.5, color: "#444" });
    if (inv.reminder) { d.ops = d.pages[0]; d.stamp(306, 600, "PAST DUE", { size: 30 }); d.text(50, 92, `REMINDER sent ${long(inv.reminder)}: this invoice is ${Math.round((inv.reminder - inv.due) / 864e5)} days overdue.`, { size: 9, bold: true, color: "#c62828" }); }
    return d;
  }
  for (const inv of INV) addDoc("11-invoices", `invoice-${inv.no}.pdf`, adsInvoice(inv), "invoice",
    { invoice_number: inv.no, issuer: STUDIO.name, recipient: CLIENTS[inv.to].name, invoice_date: iso(inv.date), due_date: iso(inv.due), po_number: inv.po, subtotal: money(inv.sub), discount: inv.disc ? money(inv.disc) : undefined, total: money(inv.total), currency: "USD", line_items: inv.lines.length, paid_on: inv.paid ? iso(inv.paid) : "unpaid" },
    inv.lines.length > 20 ? "Multi-page invoice with 72 line items and a repeated table header" : inv.reminder ? "Overdue invoice with a rotated PAST DUE stamp; never paid" : inv.discount ? "Invoice with a percentage discount" : "Invoice from the side business; payment shows up as a deposit");
  function kestrelDoc(x, credit) {
    const d = new Doc(612, 792, { title: `${credit ? "Credit memo" : "Invoice"} ${x.no}`, author: "Kestrel Print Co.", face: "serif" }); d.newPage();
    d.rect(50, 40, 512, 70, { stroke: "#333", lw: 1 });
    d.text(62, 66, "KESTREL PRINT CO.", { bold: true, size: 17 }); d.text(62, 82, "950 Industrial Pkwy, Unit 6 · Brookhaven Falls, OH 44921", { size: 8 }); d.text(62, 95, "orders@kestrelprint.example · (330) 555-0163 · Ohio vendor license 77-118204", { size: 8 });
    d.rect(410, 40, 152, 70, { fill: credit ? "#fff3e0" : "#eeeeee", stroke: "#333", lw: 1 });
    d.text(486, 64, credit ? "CREDIT MEMO" : "INVOICE", { bold: true, size: 13, align: "center" }); d.text(486, 82, `No. ${x.no}`, { size: 10, align: "center" }); d.text(486, 98, `Date ${mdy(x.date)}`, { size: 9, align: "center" });
    d.rect(50, 120, 252, 80, { stroke: "#333" }); d.text(58, 134, "SOLD TO", { size: 7.5, bold: true }); addrBlock(d, 58, 150, [STUDIO.name, ME.name, STUDIO.a1, STUDIO.a2], { size: 8.5 });
    d.rect(310, 120, 252, 80, { stroke: "#333" }); d.text(318, 134, credit ? "APPLIES TO" : "SHIP TO", { size: 7.5, bold: true });
    addrBlock(d, 318, 150, credit ? [`Invoice ${x.ref} dated ${mdy(KESTREL.date)}`, "Credit applied to your account balance;", "no refund will be issued."] : [STUDIO.name, STUDIO.a1, STUDIO.a2], { size: 8.5 });
    if (!credit) { d.y = 208; d.table([{ h: "Customer PO", w: 128 }, { h: "Terms", w: 128 }, { h: "Due date", w: 128 }, { h: "Ship via", w: 128 }], [[x.po, "Net 30", mdy(x.due), "Local delivery"]], { size: 8.5, headFill: "#eeeeee", box: true }); }
    d.y = credit ? 216 : 262;
    d.table([{ h: "Item", w: 70 }, { h: "Description", w: 250 }, { h: "Qty", w: 52, align: "right" }, { h: "Unit price", w: 62, align: "right" }, { h: "Extended", w: 78, align: "right" }],
      x.lines.map(([code, desc, q, u]) => [code, desc, String(q), u < 100 && u > -100 ? (u / 100).toFixed(2) : fmt(u), fmt(q * u)]), { size: 8.5, rowH: 18, headFill: "#eeeeee", box: true });
    d.y += 16;
    const rows = credit ? [["Subtotal", fmt(x.sub)], ["Sales tax 7.25%", fmt(x.tax)], ["Total credit", usd(x.total), 1]] : [["Merchandise", fmt(x.sub)], ["Shipping & handling", fmt(x.ship)], ["Sales tax 7.25% (merchandise)", fmt(x.tax)], ["Invoice total", usd(x.total), 1]];
    rows.forEach(([k, v, b], i) => { d.text(470, d.y + i * 16, k, { size: 9, bold: b, align: "right" }); d.text(562, d.y + i * 16, v, { size: 9.5, bold: b, align: "right" }); });
    d.y += rows.length * 16 + 24;
    d.para(50, credit ? "This credit memo reduces the amount you owe Kestrel Print Co. It will be applied to your next order." : "Please remit to Kestrel Print Co. at the address above. 2% service charge per month on balances past due. Thank you!", 512, { size: 8.5 });
    return d;
  }
  addDoc("11-invoices", `kestrel-invoice-${KESTREL.no}.pdf`, kestrelDoc(KESTREL, false), "invoice", { invoice_number: KESTREL.no, issuer: "Kestrel Print Co.", recipient: STUDIO.name, invoice_date: iso(KESTREL.date), due_date: iso(KESTREL.due), po_number: KESTREL.po, subtotal: money(KESTREL.sub), shipping: money(KESTREL.ship), tax: money(KESTREL.tax), total: money(KESTREL.total), currency: "USD", line_items: KESTREL.lines.length, paid_on: "2026-03-30" }, "Vendor invoice in a boxed serif layout with item codes, shipping and tax");
  addDoc("11-invoices", `kestrel-credit-memo-${CREDIT.no}.pdf`, kestrelDoc(CREDIT, true), "invoice", { invoice_number: CREDIT.no, issuer: "Kestrel Print Co.", recipient: STUDIO.name, invoice_date: iso(CREDIT.date), subtotal: money(CREDIT.sub), tax: money(CREDIT.tax), total: money(CREDIT.total), currency: "USD", line_items: 1, refers_to: "K-5531" }, "Credit memo: negative amounts that refer to an earlier invoice");
  {
    const x = BRUME, d = new Doc(595, 842, { title: `Facture ${x.no}`, author: "Atelier Brume SARL" }); d.newPage();
    d.text(50, 70, "Atelier Brume", { size: 24, color: "#5e35b1", face: "serif", italic: true }); d.text(50, 86, "Illustration & direction artistique", { size: 8.5, color: "#666" });
    addrBlock(d, 50, 110, ["Atelier Brume SARL", "14 rue des Tanneurs", "69002 Lyon, France", "SIRET 000 000 000 00017", "TVA intracom. FR 00 000000000"], { size: 8.5 });
    d.text(545, 70, `FACTURE N° ${x.no}`, { size: 14, bold: true, align: "right" });
    d.text(545, 88, `Date : ${dmy(x.date)}`, { size: 9, align: "right" }); d.text(545, 101, `Échéance : ${dmy(x.due)}`, { size: 9, align: "right" });
    d.rect(320, 130, 225, 78, { stroke: "#b39ddb" }); d.text(330, 146, "Client", { size: 8, bold: true, color: "#5e35b1" }); addrBlock(d, 330, 162, [STUDIO.name, STUDIO.a1, STUDIO.a2, "États-Unis"], { size: 9 });
    d.y = 236;
    d.table([{ h: "Désignation", w: 255 }, { h: "Qté", w: 40, align: "right" }, { h: "PU HT", w: 85, align: "right" }, { h: "Total HT", w: 115, align: "right" }], x.lines.map(([n, q, u]) => [n, String(q), eur(u), eur(q * u)]), { size: 8.5, rowH: 20, headFill: "#ede7f6" });
    d.y += 18;
    [["Total HT", eur(x.ht)], ["TVA 20 %", eur(x.tva)], ["Total TTC", eur(x.ttc), 1]].forEach(([k, v, b], i) => { d.text(430, d.y + i * 17, k, { size: 9.5, bold: b, align: "right" }); d.text(545, d.y + i * 17, v, { size: 9.5, bold: b, align: "right" }); });
    d.y += 70;
    d.para(50, "Conditions de paiement : virement à 30 jours. IBAN FR76 0000 0000 0000 0000 0000 000 · BIC TESTFRPPXXX. Pénalités de retard : trois fois le taux d'intérêt légal. Indemnité forfaitaire pour frais de recouvrement : 40 €. Pas d'escompte pour paiement anticipé.", 495, { size: 8 });
    addDoc("11-invoices", `facture-${x.no}.pdf`, d, "invoice", { invoice_number: x.no, issuer: "Atelier Brume SARL", recipient: STUDIO.name, invoice_date: iso(x.date), due_date: iso(x.due), subtotal: (x.ht / 100).toFixed(2), tax: (x.tva / 100).toFixed(2), total: (x.ttc / 100).toFixed(2), currency: "EUR", line_items: x.lines.length, paid_on: "2026-02-18 (wire, USD " + money(Math.round(x.ttc * x.fx)) + ")" }, "French invoice on A4: EUR, VAT (TVA), dd/mm/yyyy dates, comma decimals");
  }
  {
    const d = new Doc(612, 792, { title: `Northpeak invoice ${NORTHPEAK.no}`, author: "Northpeak Web Hosting" }); d.newPage();
    d.add((g) => { g.fillStyle = "#37474f"; g.beginPath(); g.moveTo(50, 80); g.lineTo(68, 46); g.lineTo(86, 80); g.closePath(); g.fill(); g.fillStyle = "#fff"; g.beginPath(); g.moveTo(62, 58); g.lineTo(68, 46); g.lineTo(74, 58); g.closePath(); g.fill(); });
    d.text(96, 70, "Northpeak", { bold: true, size: 18, color: "#37474f" });
    d.text(562, 58, "Invoice / Receipt", { size: 12, bold: true, align: "right" }); d.text(562, 74, NORTHPEAK.no, { size: 9, align: "right" });
    d.stamp(470, 140, "PAID", { color: "#2e7d32", angle: 0, size: 18 });
    [["Billed to", `${STUDIO.name} (${ME.name})`], ["Invoice date", short(NORTHPEAK.date)], ["Service period", `${short(NORTHPEAK.date)} – ${short(D(2026, 6, 13))}`], ["Paid with", "Visa ending in 7730 on " + short(NORTHPEAK.date)]].forEach(([k, v], i) => { d.text(50, 120 + i * 16, k, { size: 9, color: "#666" }); d.text(150, 120 + i * 16, v, { size: 9 }); });
    d.y = 200;
    d.table([{ h: "Item", w: 362 }, { h: "Amount", w: 150, align: "right" }], [["Business Hosting, monthly (averydesign.example)", "19.00"], ["Daily backups add-on", "5.00"], { 0: "Total charged (USD)", 1: "24.00", bold: true }], { size: 9.5, rowH: 22, lines: true, headFill: "#eceff1" });
    d.footer("Northpeak Web Hosting, Inc. · 300 Summit Ave, Granite Bluff, CO 80302 · billing@northpeak.example");
    addDoc("11-invoices", `northpeak-${NORTHPEAK.no}.pdf`, d, "invoice", { invoice_number: NORTHPEAK.no, issuer: "Northpeak Web Hosting, Inc.", recipient: STUDIO.name, invoice_date: iso(NORTHPEAK.date), total: "24.00", currency: "USD", line_items: 2, paid_on: iso(NORTHPEAK.date) + " (Visa 7730)" }, "Already-paid invoice (a receipt in invoice form); charge is on the Visa statement");
  }

  // ---------- contracts ----------
  function contract(title, parties, sections, sigs, meta) {
    const d = new Doc(612, 792, { title, author: meta.author, face: "serif", top: 60, bottom: 720 });
    d.header = (d, n) => { d.footer(`${title} · Initials: ______ / ______`); d.y = 60; };
    d.newPage();
    d.text(306, 80, title.toUpperCase(), { bold: true, size: 15, align: "center" }); d.y = 96;
    d.para(50, parties, 512, { size: 10 }); d.y += 8;
    sections.forEach(([h, body], i) => { d.need(40); d.y += 10; d.text(50, d.y + 10, `${i + 1}. ${h}`, { bold: true, size: 10.5 }); d.y += 10; d.para(50, body, 512, { size: 9.5 }); });
    d.need(120); d.y += 30;
    sigs.forEach((s, i) => { const x = 50 + i * 270; d.line(x, d.y + 30, x + 230, d.y + 30, { color: "#333" }); d.text(x + 6, d.y + 26, s.sig, { face: "serif", italic: true, size: 15, color: "#1d3a8a" }); d.text(x, d.y + 44, s.name, { size: 9 }); d.text(x, d.y + 57, `${s.role} · Date: ${s.date}`, { size: 8.5, color: "#444" }); });
    return d;
  }
  addDoc("16-contracts", "lease-418-larkspur-apt-3b.pdf", contract("Residential Lease Agreement",
    `This Residential Lease Agreement ("Lease") is made on August 12, 2025 between Maple Court Properties LLC, 410 Larkspur Lane, Brookhaven Falls, OH 44921 ("Landlord") and Jordan Avery ("Tenant") for the premises at 418 Larkspur Lane, Apartment 3B, Brookhaven Falls, OH 44921 ("Premises").`,
    [["Term", "The Lease begins on September 1, 2025 and ends on August 31, 2026. After that it continues month to month unless either party gives at least 60 days' written notice."],
     ["Rent", "Tenant shall pay rent of $1,650.00 per month, due on the 1st day of each month, by ACH transfer or check to Landlord. Rent received after the 5th day of the month incurs a late fee of $75.00. A returned payment incurs a fee of $35.00."],
     ["Security deposit", "Tenant has paid a security deposit of $1,650.00. Landlord shall return it, less itemized deductions for damage beyond normal wear and tear, within 30 days after Tenant vacates, as required by Ohio Revised Code 5321.16."],
     ["Utilities", "Tenant pays electricity (Brightwater Power & Light) and internet service. Landlord pays water, sewer, trash collection and gas for the building's central boiler."],
     ["Use and occupancy", "The Premises shall be used only as a private residence for Tenant. Guests may not stay longer than 14 consecutive days without Landlord's written consent. Tenant may operate a home office that does not receive clients at the Premises."],
     ["Pets", "One cat or one dog under 30 lb is permitted with a non-refundable pet fee of $250.00. No other animals without written consent."],
     ["Maintenance and repairs", "Tenant shall keep the Premises clean and promptly report needed repairs. Landlord shall make repairs needed to keep the Premises fit and habitable within a reasonable time, and within 24 hours for loss of heat, water or electricity."],
     ["Entry", "Landlord may enter the Premises at reasonable times with 24 hours' notice to inspect, make repairs or show the unit, and at any time in an emergency."],
     ["Alterations", "Tenant shall not paint, install fixtures or make other alterations without Landlord's written consent. Removable shelving and picture hooks are permitted."],
     ["Parking", "Tenant is assigned one parking space, number 14, at no extra charge."],
     ["Early termination", "Tenant may end the Lease early with 60 days' written notice and payment of an early-termination fee equal to one month's rent ($1,650.00)."],
     ["Governing law", "This Lease is governed by the laws of the State of Ohio. If any part of it is found unenforceable, the rest remains in effect."],
     ["Entire agreement", "This Lease is the entire agreement between the parties and may be changed only in writing signed by both."]],
    [{ sig: "R. Delgado", name: "Rosa Delgado, Property Manager, for Maple Court Properties LLC", role: "Landlord", date: "08/12/2025" }, { sig: "Jordan Avery", name: "Jordan Avery", role: "Tenant", date: "08/12/2025" }], { author: "Maple Court Properties LLC" }),
    "contract", { contract_type: "Residential lease", parties: "Maple Court Properties LLC; Jordan Avery", effective_date: "2025-09-01", end_date: "2026-08-31", rent: "1650.00", security_deposit: "1650.00", late_fee: "75.00", governing_law: "Ohio" }, "Two-page lease; the rent appears on every checking statement");
  addDoc("16-contracts", "services-agreement-tidewater-books.pdf", contract("Design Services Agreement",
    `This Design Services Agreement ("Agreement") is entered into on January 26, 2026 between Avery Design Studio, a sole proprietorship of Jordan Avery, 418 Larkspur Lane, Apt 3B, Brookhaven Falls, OH 44921 ("Designer") and Tidewater Books, 77 Canal Street, Port Ellery, OH 44030 ("Client").`,
    [["Services", "Designer will redesign Client's website: discovery and audit, wireframes, visual design for 12 page templates, front-end build on Client's existing content management system, and launch support (the \"Project\")."],
     ["Schedule", "Milestone 1 (discovery, wireframes, design system) is due by February 27, 2026. Milestone 2 (visual design, build, launch) is due by April 17, 2026."],
     ["Fees", "Client shall pay $85.00 per hour for time spent on the Project, not to exceed $7,500.00 without Client's written approval. Designer will invoice at the end of each milestone. Invoices are due within 30 days. Client receives a 10% returning-client discount on the Milestone 2 invoice."],
     ["Expenses", "Stock photography, fonts and third-party plugins are billed at cost only with Client's prior approval."],
     ["Ownership", "On full payment, Designer assigns to Client all rights in the final deliverables. Designer keeps the right to show the work in a portfolio. Designer's pre-existing tools and code libraries remain Designer's property and are licensed to Client for use in the Project."],
     ["Confidentiality", "Each party will keep the other's non-public business information confidential for two years after the Agreement ends."],
     ["Term and termination", "This Agreement ends on June 30, 2026 or on completion of the Project, whichever is earlier. Either party may end it with 14 days' written notice; Client then pays for hours worked up to the termination date."],
     ["Independent contractor", "Designer is an independent contractor and is responsible for Designer's own taxes and insurance."],
     ["Limitation of liability", "Neither party is liable for indirect or consequential damages. Designer's total liability is limited to the fees paid under this Agreement."],
     ["Governing law", "This Agreement is governed by the laws of the State of Ohio."]],
    [{ sig: "Jordan Avery", name: "Jordan Avery, Avery Design Studio", role: "Designer", date: "01/26/2026" }, { sig: "S. Whitfield", name: "Sam Whitfield, Owner, Tidewater Books", role: "Client", date: "01/27/2026" }], { author: STUDIO.name }),
    "contract", { contract_type: "Design services agreement", parties: "Avery Design Studio; Tidewater Books", effective_date: "2026-01-26", end_date: "2026-06-30", rate: "85.00 per hour", cap: "7500.00", payment_terms: "Net 30", governing_law: "Ohio" }, "Services agreement; invoices ADS-2026-002 and -004 bill against it");

  // ---------- resumes ----------
  function resume(p) {
    const d = new Doc(612, 792, { title: `${p.name} résumé`, author: p.name, face: p.face, top: 50, bottom: 750 }); d.newPage();
    d.text(50, 72, p.name, { bold: true, size: 22, color: p.color }); d.text(50, 90, p.headline, { size: 11, color: "#444" });
    d.text(562, 66, p.email, { size: 8.5, align: "right" }); d.text(562, 79, p.phone, { size: 8.5, align: "right" }); d.text(562, 92, p.loc, { size: 8.5, align: "right" });
    d.line(50, 102, 562, 102, { color: p.color, lw: 1.5 }); d.y = 106;
    const h = (t) => { d.need(40); d.y += 16; d.text(50, d.y, t.toUpperCase(), { bold: true, size: 9.5, color: p.color }); d.y += 2; };
    h("Summary"); d.para(50, p.summary, 512, { size: 9.5 });
    h("Experience");
    for (const j of p.jobs) { d.need(50); d.y += 14; d.text(50, d.y, `${j.title}, ${j.co}`, { bold: true, size: 10 }); d.text(562, d.y, j.when, { size: 9, align: "right", color: "#555" }); d.y += 2; for (const b of j.bullets) d.para(62, "• " + b, 500, { size: 9 }); }
    h("Education"); for (const e of p.edu) { d.y += 13; d.text(50, d.y, e[0], { bold: true, size: 9.5 }); d.text(562, d.y, e[1], { size: 9, align: "right", color: "#555" }); }
    h("Skills"); d.para(50, p.skills.join(" · "), 512, { size: 9.5 });
    return d;
  }
  addDoc("17-resumes", "resume-jordan-avery.pdf", resume({ name: "Jordan Avery", headline: "Senior Product Designer", email: "jordan.avery@mail.example", phone: "(330) 555-0148", loc: "Brookhaven Falls, OH", color: "#d9643a", face: "sans",
    summary: "Product designer with nine years of experience across industrial software and small-business branding. Leads design for robot fleet-management tools at Halvorsen Robotics; runs Avery Design Studio on the side for local clients.",
    jobs: [{ title: "Senior Product Designer", co: "Halvorsen Robotics LLC", when: "Mar 2022 – present", bullets: ["Lead designer for the fleet dashboard used by 140 warehouse customers; cut operator setup time from 3 days to 4 hours.", "Built and maintain the company design system (220 components) shared by four product teams.", "Run monthly usability sessions with warehouse operators and turn findings into the quarterly roadmap."] },
      { title: "Owner and Designer", co: "Avery Design Studio", when: "Jun 2019 – present", bullets: ["Brand, web and print work for local businesses including a dental group, a bookshop and an architecture firm.", "Redesigned the Tidewater Books website in 2026; online orders rose 38% in the first month after launch."] },
      { title: "UX Designer", co: "Lakeshore Health Systems", when: "Jul 2017 – Feb 2022", bullets: ["Designed the patient appointment app (4.7 stars, 60k users).", "Introduced accessibility reviews; brought the portal to WCAG 2.1 AA."] }],
    edu: [["BFA, Graphic Design, Kent Hollow University", "2017"], ["Certificate, Human-Computer Interaction, online", "2019"]],
    skills: ["Figma", "Design systems", "Prototyping", "Usability testing", "HTML/CSS", "Brand identity", "Print production", "Accessibility (WCAG)"] }), "resume", { name: "Jordan Avery", current_title: "Senior Product Designer", current_company: "Halvorsen Robotics LLC", jobs: 3, email: "jordan.avery@mail.example" }, "One-page résumé; employer matches the pay stubs");
  addDoc("17-resumes", "resume-priya-raman.pdf", resume({ name: "Priya Raman", headline: "Data Analyst · SQL, Python, dashboards", email: "priya.raman@mail.example", phone: "(330) 555-0186", loc: "Wexley, OH", color: "#3949ab", face: "serif",
    summary: "Analyst who turns messy operational data into weekly decisions. Five years in retail and logistics; comfortable owning a pipeline from source tables to the executive dashboard.",
    jobs: [{ title: "Data Analyst II", co: "Harrow & Finch Outfitters", when: "Aug 2023 – present", bullets: ["Own the store-performance dashboard for 86 stores; replaced 14 hand-built spreadsheets.", "Built a markdown-timing model that lifted end-of-season margin by 2.1 points.", "Mentor two junior analysts; run the team's SQL review."] },
      { title: "Operations Analyst", co: "Bluegate Logistics", when: "May 2021 – Jul 2023", bullets: ["Automated carrier invoice checks in Python, recovering $310k in overbilling in the first year.", "Forecast weekly dock volume within 6% for three distribution centers."] }],
    edu: [["MS, Business Analytics, Wexley State University", "2021"], ["BA, Economics, Wexley State University", "2019"]],
    skills: ["SQL", "Python (pandas)", "dbt", "Looker", "Excel", "A/B testing", "Forecasting", "Stakeholder reporting"] }), "resume", { name: "Priya Raman", current_title: "Data Analyst II", current_company: "Harrow & Finch Outfitters", jobs: 2, email: "priya.raman@mail.example" }, "Serif résumé with a different structure");

  // =====================================================================================================
  // Write files, scans, expected values
  // =====================================================================================================
  for (const f of ["11-invoices", "12-bank-statements", "13-receipts", "14-pay-stubs", "15-utility-bills", "16-contracts", "17-resumes", "18-scanned-copies"]) { rmSync(join(OUT, f), { recursive: true, force: true }); mkdirSync(join(OUT, f), { recursive: true }); }
  const written = [];
  for (const r of docs) { const buf = pdfOf(r.doc); writeFileSync(join(OUT, r.folder, r.file), buf); written.push({ ...r, pages: r.doc.pages.length, bytes: buf.length, images: 0 }); }
  const byFile = Object.fromEntries(docs.map((r) => [r.file, r]));
  const SCANS = [
    [recDocs["grocery-2-1"], "jpg", { scale: 3, rotate: 3.2, pad: 26, bg: "#5f6368", shade: 0.28, noise: 18 }, "Phone photo of a grocery receipt on a table: tilted, shadowed"],
    [recDocs["restaurant-6-0"], "jpg", { scale: 3, rotate: -2.4, pad: 24, bg: "#7b5b3a", shade: 0.2, noise: 16 }, "Phone photo of a restaurant check with a 'handwritten' tip"],
    [recDocs["fuel-5-1"], "jpg", { scale: 3, rotate: 1.1, pad: 20, bg: "#424242", fade: 0.6, noise: 22 }, "Badly faded thermal fuel receipt"],
    [byFile["kestrel-invoice-K-5531.pdf"], "pdf", { scale: 2, rotate: 0.7, noise: 14 }, "Flatbed scan of an invoice, no text layer, slightly skewed"],
    [byFile["checking-statement-2026-03.pdf"], "pdf", { scale: 2, rotate: -0.4, noise: 12 }, "Scanned bank statement, no text layer"],
    [stubDocs[5], "png", { scale: 1.6, noise: 8 }, "Pay stub saved as a PNG image"],
    [elecDocs[4], "jpg", { scale: 2, rotate: -3.6, pad: 36, bg: "#3d3d3d", shade: 0.32, noise: 16 }, "Phone photo of a utility bill"],
    [byFile["facture-FA-2026-0117.pdf"], "pdf", { scale: 2, rotate: 0.3, noise: 10 }, "Scanned French invoice (vision must read EUR, comma decimals)"],
  ];
  for (const [r, ext, o, why] of SCANS) {
    const name = r.file.replace(/\.pdf$/, `-scan.${ext}`);
    const buf = ext === "pdf" ? await scanPdf(r.doc, o) : ext === "png" ? scan(r.doc, 0, o).toBuffer("image/png") : scan(r.doc, 0, o).toBuffer("image/jpeg", 80);
    writeFileSync(join(OUT, "18-scanned-copies", name), buf);
    written.push({ folder: "18-scanned-copies", file: name, type: r.type, expected: r.expected, tests: `${why}; scan of ${r.folder}/${r.file}`, pages: ext === "pdf" ? r.doc.pages.length : 1, bytes: buf.length, images: ext === "pdf" ? r.doc.pages.length : 1 });
  }
  const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const ev = [["file", "type", "field", "expected"]];
  for (const w of written) for (const [k, v] of Object.entries(w.expected)) ev.push([`${w.folder}/${w.file}`, w.type, k, v]);
  writeFileSync(join(OUT, "expected-values.csv"), ev.map((r) => r.map(q).join(",")).join("\n") + "\n");
  // all statement transactions as a CSV too (ground truth for Explore/Trends)
  const tx = [["account", "date", "description", "amount", "balance"]];
  for (const [name, acct] of [["checking ****4821", checking], ["savings ****9054", savings]]) for (const t of acct) tx.push([name, iso(t.date), t.desc, money(t.amt), money(t.bal)]);
  for (const t of visa.sort((a, b) => a.date - b.date)) tx.push(["visa ****7730", iso(t.date), t.desc, money(t.amt), ""]);
  writeFileSync(join(OUT, "expected-transactions.csv"), tx.map((r) => r.map(q).join(",")).join("\n") + "\n");
  // manifest
  const mf = join(OUT, "manifest.csv");
  const keep = existsSync(mf) ? readFileSync(mf, "utf8").trim().split("\n").filter((l) => !/^"?1[1-8]-/.test(l)) : ["file,category,tests,source,producer,pages,encrypted,images,forms,annotations,size_kb"];
  for (const w of written) keep.push([`${w.folder}/${w.file}`, w.folder, w.tests, "generated (fictional)", w.folder === "18-scanned-copies" ? "Office scanner" : "Skia/PDF", w.pages, false, w.images, 0, 0, Math.max(1, Math.round(w.bytes / 1024))].map(q).join(","));
  writeFileSync(mf, keep.join("\n") + "\n");
  const byFolder = {}; for (const w of written) byFolder[w.folder] = (byFolder[w.folder] ?? 0) + 1;
  return { documents: written.length, expected: ev.length - 1, transactions: tx.length - 1, byFolder };
}
