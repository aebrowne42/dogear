import { FIELD_TYPES, PRIMITIVE_TYPES, TYPE_LABELS, fieldsToSchema, tryFields, fieldProblems, scalarPaths, slugKey } from "./fields.js";
import { buildXlsx, XLSX_TYPE } from "./xlsx.js";

const $ = (id) => document.getElementById(id);
/** DOM builder. Text is only ever set via textContent / text nodes, never innerHTML. */
const h = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return e;
};
/** replaceChildren, minus the null/false children (replaceChildren itself would print them as the text "null"). */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((x) => x != null && x !== false));
const NS = "http://www.w3.org/2000/svg";
const s = (tag, attrs, ...kids) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v);
  e.append(...kids.flat().filter((x) => x != null));
  return e;
};
const api = async (path, opts) => {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith("api/auth/")) { showLogin("Your session ended. Please sign in again."); throw new Error(data?.error || "Sign in required"); }
  if (res.status === 403 && data?.code === "password_change_required") { showPassword(true); throw new Error(data.error); }
  if (data === null) throw new Error(res.ok ? "Unexpected response from the server" : `${res.status} ${res.statusText}`);
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), data.code ? { code: data.code } : {});
  return data;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (path, body, method = "POST") => api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
let me = null;
const MB = 1024 * 1024;
const sizeText = (n) => `${(n / MB).toFixed(n < 10 * MB ? 1 : 0).replace(/\.0$/, "")} MB`;
/** Why the server would refuse this file for its size, or null. Checked before sending: the server can only say so after the whole upload. */
const tooBig = (f) => (me?.max_upload_bytes && f.size > me.max_upload_bytes ? `${f.name} is ${sizeText(f.size)}; the largest file accepted is ${sizeText(me.max_upload_bytes)}` : null);
let schemas = [], history = [];

// Per-browser conveniences (remembered filters). Storage can be unavailable; everything works without it.
const pref = {
  get(k, dflt) { try { const v = localStorage.getItem("dogear." + k); return v == null ? dflt : JSON.parse(v); } catch { return dflt; } },
  set(k, v) { try { localStorage.setItem("dogear." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// ======================================================================= UI KIT (icons, toasts, dialogs, theme)
/** An icon from the sprite in index.html: icon("upload"), icon("x", "sm"). */
const icon = (name, cls = "") => {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", `ico${cls ? " " + cls : ""}`); svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(NS, "use"); use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
};
const TOAST_ICON = { good: "check-circle", error: "alert-circle", warn: "alert", info: "info" };
/** A short message in the corner that goes away by itself. `kind`: good / error / warn / info. */
function toast(message, kind = "info", { title = null, ms = kind === "error" ? 7000 : 3800, action = null } = {}) {
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 180); };
  const el = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" },
    h("span", { class: "ti" }, icon(TOAST_ICON[kind] ?? "info")),
    h("div", { class: "tx" }, title ? h("strong", {}, title) : null, message,
      action ? h("div", { style: "margin-top:.35rem" }, h("button", { class: "link", type: "button", onclick: () => { close(); action.run(); } }, action.label)) : null),
    h("button", { class: "tclose", type: "button", "aria-label": "Dismiss", onclick: close }, icon("x", "sm")));
  $("toasts").append(el);
  if (ms) setTimeout(close, ms);
  return el;
}
const toastError = (message) => toast(String(message), "error");

/** The page's own confirm(): resolves true or false. Destructive wording ("Delete…") gets a red button. */
function ask(text, { ok = null, cancel = "Cancel", danger = null, title = null } = {}) {
  const dlg = $("confirmDlg");
  const destructive = danger ?? /^(delete|remove|revoke|forget|discard|undo|stop|put the default)/i.test(text.trim());
  const okLabel = ok ?? (/^delete/i.test(text) ? "Delete" : /^revoke/i.test(text) ? "Revoke" : /^forget/i.test(text) ? "Forget key" : /^discard/i.test(text) ? "Discard" : /^remove/i.test(text) ? "Remove" : "Continue");
  return new Promise((resolve) => {
    let answer = false;
    const yes = h("button", { class: `btn ${destructive ? "danger solid" : "primary"}`, type: "button", onclick: () => { answer = true; dlg.close(); } }, okLabel);
    dlg.replaceChildren(title ? h("h2", {}, title) : null, h("p", {}, text),
      h("div", { class: "dlg-actions" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, cancel), yes));
    dlg.onclose = () => resolve(answer);
    dlg.showModal(); yes.focus();
  });
}
/** The page's own prompt(): resolves the text typed, or null when cancelled. */
function askText(label, value = "", { ok = "Save", title = null } = {}) {
  const dlg = $("confirmDlg");
  return new Promise((resolve) => {
    let answer = null;
    const input = h("input", { value: value ?? "", "aria-label": label, autocomplete: "off" });
    const form = h("form", { method: "dialog", onsubmit: (e) => { e.preventDefault(); answer = input.value; dlg.close(); } },
      title ? h("h2", {}, title) : null, h("p", {}, label), h("div", { style: "margin-top:.7rem" }, input),
      h("div", { class: "dlg-actions" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel"), h("button", { class: "btn primary", type: "submit" }, ok)));
    dlg.replaceChildren(form);
    dlg.onclose = () => resolve(answer);
    dlg.showModal(); input.focus(); input.select();
  });
}

/** Light, dark, or the system's choice; theme.js applies the saved one before the page is drawn. */
function setTheme(t) {
  pref.set("theme", t);
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}
/** A stable colour (one of eight) for a document type, so a type looks the same everywhere. */
const typeHue = (id) => { let x = 0; for (const c of String(id)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return `c${x % 8}`; };
const typeBadge = (id, name) => h("span", { class: `tb ${typeHue(id)}`, title: name }, h("span", {}, name));
/** What kind of file a document came from, for its icon. */
function fileKind(r) {
  const mime = r.source?.mime ?? "", name = (r.filename ?? "").toLowerCase();
  if (r.classification?.method === "parser" || /\.(hl7|hl7v2|er7|x12|edi|83[4-7]|27[0-8]|cda|ccd|ccda|ndjson)$/.test(name)) return { cls: "health", ico: "heart" };
  if (mime === "application/pdf" || name.endsWith(".pdf")) return { cls: "pdf", ico: "file" };
  if (mime.startsWith("image/")) return { cls: "img", ico: "image" };
  if (r.table || /\.(csv|tsv|xlsx|xlsm|mdb|accdb)$/.test(name)) return { cls: "sheet", ico: "sheet" };
  if (/\.(docx|docm|pptx|txt|md|htm|html|xhtml|xml|json)$/.test(name)) return { cls: "doc", ico: "file" };
  return { cls: "", ico: "file" };
}
const fileIcon = (r, big = false) => { const k = fileKind(r); return h("span", { class: `ficon ${k.cls}${big ? " big" : ""}`, "aria-hidden": "true" }, icon(k.ico)); };
// a date without a time ("2026-01-01") is that day here too, not midnight UTC (the day before, west of Greenwich)
const dateShort = (iso) => { const d = new Date(/^\d{4}-\d\d-\d\d$/.test(iso) ? `${iso}T00:00` : iso); return isNaN(d) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" }); };

// ======================================================================= SIGN IN
function showLogin(msg, kind = "error") {
  $("app").hidden = true; $("auth").hidden = false;
  $("loginForm").hidden = false; $("pwForm").hidden = true; $("signupForm").hidden = true;
  $("loginMsg").textContent = msg || "";
  $("loginMsg").className = `msg ${kind}`;
  $("lPass").value = "";
  setTimeout(() => ($("lUser").value ? $("lPass") : $("lUser")).focus());
  // may people create their own account here? (an admin's choice, Users tab)
  api("api/auth/registration").then(({ registration }) => {
    registrationMode = registration;
    $("toSignup").hidden = registration === "closed";
    $("noAccount").hidden = registration !== "closed";
  }).catch(() => {});
}
let registrationMode = "closed";
function showSignup() {
  $("loginForm").hidden = true; $("signupForm").hidden = false;
  $("suApproval").hidden = registrationMode !== "approval";
  $("suUser").value = $("lUser").value; $("suPass").value = $("suPass2").value = "";
  $("suMsg").textContent = "";
  setTimeout(() => $("suUser").focus());
}
$("showSignup").onclick = showSignup;
$("showLoginBtn").onclick = () => showLogin("");
$("signupForm").onsubmit = async (e) => {
  e.preventDefault();
  if ($("suPass").value !== $("suPass2").value) { $("suMsg").textContent = "The two passwords are not the same"; return; }
  const btn = e.submitter; if (btn) btn.disabled = true;
  $("suMsg").textContent = "";
  try {
    const out = await post("api/auth/register", { username: $("suUser").value, password: $("suPass").value });
    $("suPass").value = $("suPass2").value = "";
    if (out.pending) { $("lUser").value = out.username; showLogin("Account created. You can sign in once an admin approves it.", "ok"); }
    else { me = out; enterApp("Welcome. Choose an AI provider in Settings to have your documents read."); }
  } catch (err) { $("suMsg").textContent = err.message; }
  if (btn) btn.disabled = false;
};
/** Change password. `forced`: an admin set it (or it is the first sign-in), so there is no way around it but signing out. */
function showPassword(forced, current = "") {
  $("app").hidden = true; $("auth").hidden = false;
  $("loginForm").hidden = true; $("pwForm").hidden = false;
  $("pwWhy").hidden = !forced; $("pwCancel").hidden = forced;
  $("pwUser").value = me?.username ?? "";
  $("pwCur").value = current; $("pwNew").value = $("pwNew2").value = "";
  $("pwMsg").textContent = "";
  setTimeout(() => (current ? $("pwNew") : $("pwCur")).focus());
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.submitter; if (btn) btn.disabled = true;
  $("loginMsg").textContent = ""; $("loginMsg").className = "msg error";
  try {
    const password = $("lPass").value;
    me = await post("api/auth/login", { username: $("lUser").value, password });
    if (me.must_change_password) showPassword(true, password); else enterApp();
  } catch (err) { $("loginMsg").textContent = err.message; $("lPass").select(); }
  if (btn) btn.disabled = false;
};
$("pwForm").onsubmit = async (e) => {
  e.preventDefault();
  if ($("pwNew").value !== $("pwNew2").value) { $("pwMsg").textContent = "The two new passwords are not the same"; return; }
  try {
    await post("api/auth/password", { current_password: $("pwCur").value, new_password: $("pwNew").value });
    me.must_change_password = false;
    $("pwCur").value = $("pwNew").value = $("pwNew2").value = "";
    enterApp("Password changed. You are signed out on other devices.");
  } catch (err) { $("pwMsg").textContent = err.message; }
};
$("pwCancel").onclick = () => enterApp();
async function signOut() {
  try { await post("api/auth/logout"); } catch { /* signed out anyway */ }
  location.replace("./");
}
$("pwSignOut").onclick = signOut;

// ---- the user menu (bottom of the sidebar): theme, keyboard shortcuts, password, sign out
function openMenu(anchor, items, { head = null, place = "above" } = {}) {
  document.querySelector(".menu")?.remove();
  const menu = h("div", { class: "menu", role: "menu" }, head, items);
  document.body.append(menu);
  const r = anchor.getBoundingClientRect(), m = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(innerWidth - m.width - 8, r.left))}px`;
  menu.style.top = `${place === "above" ? Math.max(8, r.top - m.height - 6) : r.bottom + 6}px`;
  // A press inside the menu is left alone: an item's own click closes it. (Removing the menu on pointerdown took the item
  // away before its click, so the click never ran.)
  const off = () => { document.removeEventListener("pointerdown", close, true); document.removeEventListener("keydown", esc, true); };
  const close = (e) => {
    if (!menu.isConnected) return off(); // closed already, by one of its items or by another menu
    if (e && menu.contains(e.target)) return;
    menu.remove(); off();
  };
  const esc = (e) => { if (!menu.isConnected) return off(); if (e.key === "Escape") { e.stopPropagation(); close(); anchor.focus(); } };
  setTimeout(() => { document.addEventListener("pointerdown", close, true); document.addEventListener("keydown", esc, true); });
  menu.querySelector("button")?.focus();
  return menu;
}
function openUserMenu() {
  const cur = pref.get("theme", "system");
  const themeBtn = (t, ico, label) => h("button", { type: "button", "aria-pressed": String(cur === t), title: label, "aria-label": `${label} theme`, onclick: () => { setTheme(t); openUserMenu(); } }, icon(ico, "sm"));
  const item = (ico, label, run) => h("button", { type: "button", role: "menuitem", onclick: () => { document.querySelector(".menu")?.remove(); run(); } }, icon(ico, "sm"), label);
  openMenu($("userBtn"), [
    h("div", { class: "theme-seg", role: "group", "aria-label": "Theme" }, themeBtn("light", "sun", "Light"), themeBtn("system", "monitor", "System"), themeBtn("dark", "moon", "Dark")),
    h("div", { class: "msep" }),
    item("settings", "Settings", () => openUserSettings()),
    item("keyboard", "Keyboard shortcuts", showShortcuts),
    item("key", "Change password", () => showPassword(false)),
    h("div", { class: "msep" }),
    item("logout", "Sign out", signOut),
  ], { head: h("div", { class: "mhead" }, h("strong", {}, me.username), h("span", { class: "meta" }, me.admin ? "Administrator" : "Member")) });
}
$("userBtn").onclick = openUserMenu;

function showShortcuts() {
  const dlg = $("dlg"); dlg.className = "";
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const row = (keys, what) => h("tr", {}, h("td", {}, keys.map((k) => h("kbd", { style: "margin-right:.25rem" }, k))), h("td", {}, what));
  dlg.replaceChildren(h("h2", {}, "Keyboard shortcuts"),
    h("table", { class: "t" }, h("tbody", {},
      row([mod, "K"], "Search documents and jump anywhere"), row(["/"], "Search the library"), row(["U"], "Upload documents"),
      row(["G", "H"], "Go to Home"), row(["G", "L"], "Go to Library"), row(["G", "R"], "Go to Review"), row(["G", "A"], "Go to Ask AI"),
      row(["J"], "Next document (in a document or review)"), row(["K"], "Previous document"), row(["Esc"], "Close the document"),
      row(["A"], "Review: looks right, next"), row(["?"], "Show this list"))),
    h("div", { class: "dlg-actions" }, h("button", { class: "btn primary", type: "button", onclick: () => dlg.close() }, "Done")));
  dlg.showModal();
}

// ---- page titles in the top bar, and the address (#library) so a reload comes back to the same page
const TAB_META = {
  dashboard: ["Home", "Your library at a glance"], documents: ["Library", ""], review: ["Review", "Documents to check"],
  ask: ["Ask AI", "Answers from your documents, with sources"], explore: ["Explore", "Reports on any field"], trends: ["Trends", "How things change over time"],
  schemas: ["Document types", ""], users: ["Users", ""], help: ["Help", ""],
};
const HASH_OF = { dashboard: "home", documents: "library" };
const TAB_OF_HASH = { home: "dashboard", library: "documents" };
/** Where the address says to start: "#library", "#review", "#doc/<id>"… */
function startFromAddress() {
  const [page, id] = decodeURIComponent(location.hash.slice(1)).split("/");
  if (page === "doc" && /^[0-9a-f-]{36}$/.test(id ?? "")) { if (shown?.id !== id) { showTab("documents"); openDoc(id); } return; }
  if (shown) closeViewer();
  showTab(TAB_OF_HASH[page] ?? (page || "dashboard"));
  if (page === "help") showHelpPage(id ? `help-${id}` : HELP_HOME); // #help/ask: one page of the help
}
// the address typed or changed by hand (our own changes use replaceState, which doesn't fire this); links inside the help are #faq-… / #help-…
addEventListener("hashchange", () => { if (booted && !/^#(faq|help)-/.test(location.hash)) startFromAddress(); });
function setPageTitle(title, crumb = "") {
  $("pageTitle").textContent = title; $("pageCrumb").textContent = crumb;
  document.title = title === "Home" ? "Dogear" : `${title} · Dogear`;
}
function setAddress(hash) { try { window.history.replaceState(null, "", `#${hash}`); } catch { /* sandboxed */ } }

// ---- mobile: the sidebar slides in over the page
const navOpen = (on) => $("app").classList.toggle("navopen", on);
$("navToggle").onclick = () => navOpen(true);
$("scrim").onclick = () => navOpen(false);

const greeting = () => { const hr = new Date().getHours(); return `${hr < 5 ? "Good evening" : hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening"}, ${me?.username ?? ""}`; };

let booted = false;
function enterApp(flash) {
  $("auth").hidden = true; $("app").hidden = false;
  $("meName").textContent = me.username;
  $("meAvatar").textContent = me.username.slice(0, 2);
  $("meRoleText").textContent = me.admin ? "Administrator" : "Member";
  $("meRole").textContent = me.admin ? "admin" : "";
  $("usersTab").hidden = !me.admin;
  if (me.admin) api("api/users").then(setUsersCount).catch(() => {});
  $("kbdHint").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
  if (flash) toast(flash, "good");
  if (!booted) { booted = true; boot(); }
}

// ---------- formatting
const money = (n, cur) => {
  try {
    return new Intl.NumberFormat(undefined, cur && cur !== "UNK" ? { style: "currency", currency: cur } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  } catch { return n.toFixed(2); }
};
const moneyCompact = (n, cur) => {
  try {
    return new Intl.NumberFormat(undefined, { ...(cur && cur !== "UNK" ? { style: "currency", currency: cur } : {}), notation: "compact", maximumFractionDigits: 1 }).format(n);
  } catch { return String(Math.round(n)); }
};
const monthLabel = (ym, withYear) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleString(undefined, { month: "short", timeZone: "UTC" }) + (withYear ? ` ’${String(y).slice(2)}` : "");
};
const monthLong = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleString(undefined, { month: "long", year: "numeric", timeZone: "UTC" }); };
const pctText = (x) => `${Math.round(x * 100)}%`;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// ---------- tabs
const TABS = ["dashboard", "trends", "explore", "ask", "documents", "review", "schemas", "users", "help"];
let currentTab = "dashboard";
function showTab(name) {
  if (name === "users" && !me?.admin) name = "dashboard";
  if (!TABS.includes(name)) name = "dashboard";
  const changed = currentTab !== name;
  currentTab = name;
  document.querySelectorAll("#nav button").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  for (const t of TABS) $("tab-" + t).hidden = t !== name;
  $("filters").hidden = name !== "dashboard" && name !== "trends";
  if (name === "dashboard") $("homeHead").after($("filters")); else if (name === "trends") $("tab-trends").prepend($("filters"));
  navOpen(false);
  if (changed) scrollTo({ top: 0 });
  if (name !== "documents" || !shown) { setPageTitle(...TAB_META[name]); setAddress(HASH_OF[name] ?? name); }
  if (name === "dashboard") loadHome();
  if (name === "trends") loadDashboard();
  if (name === "explore") loadExplore();
  if (name === "ask") loadAsk();
  if (name === "documents" || name === "review") loadHistory();
  if (name === "schemas") renderSchemaList();
  if (name === "users") { loadUsers(); loadOrgConnection(); }
  if (name === "help") showHelpPage(helpPage, { scroll: false });
}
document.querySelectorAll("#nav button").forEach((b) => b.onclick = () => { if (shown) closeViewer(); showTab(b.dataset.tab); });

// ======================================================================= HELP
// The help is static markup in index.html (tab-help): one <article class="help-page" id="help-…"> per page, in the order of
// #helpToc, with its sections as <h3 id="faq-…">. Here: showing one page at a time (its place in the address is #help/<page>),
// the breadcrumb, "On this page" and previous / next links made from the list, search across every section, and opening any
// id from anywhere (any element with data-faq="<id>", or a #faq-/#help- link inside the help).
const HELP_HOME = "help-home";
let helpPage = HELP_HOME;
const helpPages = () => [...document.querySelectorAll("#tab-help .help-page")];
const helpLinks = () => [...document.querySelectorAll("#helpToc a")];
const plainText = (el) => el.textContent.replace(/\s+/g, " ").trim();
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// once, at start: each page gets its breadcrumb (from its group in the list), "On this page" when it has three sections or
// more, and links to the pages before and after it
(function decorateHelp() {
  const links = helpLinks();
  links.forEach((a, i) => {
    const page = document.getElementById(a.getAttribute("href").slice(1));
    if (!page || page.id === HELP_HOME) return;
    let grp = a.previousElementSibling;
    while (grp && !grp.classList.contains("grp")) grp = grp.previousElementSibling;
    page.prepend(h("div", { class: "help-crumb" }, h("a", { href: `#${HELP_HOME}` }, "Help"), grp ? ` › ${grp.textContent}` : null));
    const heads = [...page.querySelectorAll(":scope > h3[id]")];
    if (heads.length >= 3) page.querySelector(".help-lead")?.after(h("nav", { class: "help-onpage", "aria-label": "On this page" },
      h("strong", {}, "On this page"), h("ul", {}, heads.map((x) => h("li", {}, h("a", { href: `#${x.id}` }, x.textContent))))));
    const prev = links[i - 1], next = links[i + 1];
    const step = (l, cls, label) => l ? h("a", { href: l.getAttribute("href"), class: cls }, h("span", {}, label), l.textContent) : h("span");
    page.append(h("div", { class: "help-pager" }, step(prev, "prev", "Previous"), step(next, "next", "Next")));
  });
})();

/** Show one page of the help (an unknown id shows the overview). */
function showHelpPage(id, { scroll = true } = {}) {
  if (!document.getElementById(id)?.matches(".help-page")) id = HELP_HOME;
  helpPage = id;
  for (const p of helpPages()) p.hidden = p.id !== id;
  $("helpResults").hidden = true;
  for (const a of helpLinks()) {
    const on = a.getAttribute("href") === `#${id}`;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  document.querySelector("#tab-help .help").classList.toggle("reading", id !== HELP_HOME);
  if (currentTab === "help") {
    setPageTitle("Help", id === HELP_HOME ? "" : plainText(document.querySelector(`#${id} .help-title`)));
    setAddress(id === HELP_HOME ? "help" : `help/${id.slice(5)}`);
  }
  if (scroll) scrollTo({ top: 0 });
}

/** Open the help at a page, a section (h3) or a question (details), and briefly highlight it. */
function openFaq(id) {
  if ($("helpSearch").value) { $("helpSearch").value = ""; searchHelp(); }
  if (currentTab !== "help") showTab("help");
  const el = document.getElementById(id);
  const page = el?.closest(".help-page");
  if (!page) return;
  showHelpPage(page.id, { scroll: el === page });
  if (el === page) return;
  if (el.matches("details")) el.open = true;
  const mark = el.matches("details") ? el.querySelector("summary") : el;
  mark.classList.remove("flash"); void mark.offsetWidth; mark.classList.add("flash");
  el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  if (el.matches("details")) mark.focus({ preventScroll: true });
}

// search: every section (an h3 and what follows it, or one question) is an entry; every word typed must be in it
let helpIndex = null;
function buildHelpIndex() {
  const out = [];
  for (const page of helpPages()) {
    if (page.id === HELP_HOME) continue;
    const title = plainText(page.querySelector(".help-title"));
    let cur = { page, el: page, head: "", text: "" };
    const push = () => { if (cur.text.trim()) out.push(cur); };
    for (const node of page.children) {
      if (node.matches(".help-crumb, .help-onpage, .help-pager, .help-title")) continue;
      if (node.matches("h3[id]")) { push(); cur = { page, el: node, head: plainText(node), text: "" }; continue; }
      if (node.matches("details.faq[id]")) {
        push();
        out.push({ page, el: node, head: plainText(node.querySelector("summary")), text: plainText(node.querySelector("summary + *") ?? node) });
        cur = { ...cur, text: "" };
        continue;
      }
      cur.text += ` ${plainText(node)}`;
    }
    push();
    for (const e of out) if (e.page === page) Object.assign(e, { title, text: e.text.trim(), hay: `${title} ${e.head} ${e.text}`.toLowerCase() });
  }
  return out;
}
const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** About 180 characters of the text around the first word found, with every word marked. */
function helpSnippet(text, words) {
  const low = text.toLowerCase();
  const at = Math.max(0, Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0), text.length));
  let from = Math.max(0, at - 60);
  if (from > 0) { const sp = text.indexOf(" ", from); if (sp >= 0 && sp < at) from = sp + 1; } // start on a whole word
  let cut = text.slice(from, from + 180);
  cut = `${from > 0 ? "…" : ""}${cut}${from + 180 < text.length ? "…" : ""}`;
  const re = new RegExp(`(${words.map(escapeRe).join("|")})`, "gi");
  return cut.split(re).map((part, i) => (i % 2 ? h("mark", {}, part) : part));
}
function searchHelp() {
  const raw = $("helpSearch").value.trim();
  const words = [...new Set(raw.toLowerCase().split(/\s+/).filter(Boolean))];
  if (!words.length) { showHelpPage(helpPage, { scroll: false }); return; }
  helpIndex ??= buildHelpIndex();
  const score = (e) => words.reduce((s, w) => s + (e.head.toLowerCase().includes(w) ? 3 : 0) + (e.title.toLowerCase().includes(w) ? 2 : 0) + (e.text.toLowerCase().includes(w) ? 1 : 0), 0);
  const hits = helpIndex.filter((e) => words.every((w) => e.hay.includes(w))).map((e) => [e, score(e)]).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([e]) => e);
  for (const p of helpPages()) p.hidden = true;
  for (const a of helpLinks()) a.classList.remove("active");
  if ($("helpResults").hidden) scrollTo({ top: 0 });
  $("helpResults").hidden = false;
  setPageTitle("Help", "Search");
  $("helpResultsTitle").textContent = hits.length ? `${plural(hits.length, "result")} for “${raw}”` : `No results for “${raw}”`;
  fill($("helpResultList"), hits.map((e) => h("a", { class: "help-hit", href: `#${e.el.id}` },
    h("span", { class: "help-hit-where" }, e.head ? `${e.title} › ` : null, h("strong", {}, e.head || e.title)),
    h("span", { class: "help-hit-snip" }, helpSnippet(e.text, words)))));
  $("helpNone").hidden = hits.length > 0;
}
$("helpSearch").addEventListener("input", searchHelp);
$("helpSearch").addEventListener("keydown", (e) => { if (e.key === "Escape" && e.target.value) { e.target.value = ""; searchHelp(); } });
// links inside the help open the page or section without a full route change (the app routes only by #page/id)
$("tab-help").addEventListener("click", (e) => {
  const a = e.target.closest('a[href^="#faq-"], a[href^="#help-"]');
  if (!a) return;
  e.preventDefault();
  openFaq(a.getAttribute("href").slice(1));
});
// "?" links anywhere in the app
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-faq]");
  if (b) { e.preventDefault(); openFaq(b.dataset.faq); }
});

// ---------- health
let lastHealth = null;
async function health() {
  try {
    const hh = lastHealth = await api("api/health");
    const el = $("health");
    el.className = hh.ok ? "ok" : "bad";
    if (hh.needs_connection) {
      // no AI provider yet: the way to fix it, right where the status shows
      el.replaceChildren(h("span", { class: "hdot" }), h("button", { class: "link htext", type: "button", onclick: () => openUserSettings() }, "Connect an AI provider"));
    } else {
      const who = hh.provider_label ? `${hh.provider_label} · ${hh.configured_model}` : hh.configured_model;
      el.replaceChildren(h("span", { class: "hdot" }), h("span", { class: "htext" }, hh.ok ? who : `${who} (unavailable)`));
      el.title = `${hh.ok ? "AI model answering" : "AI model not answering"}${hh.shared ? ", shared by your organization" : ""}${hh.url ? `: ${hh.server_default ? "server default, " : ""}${hh.url}` : ""}${hh.ok ? "" : ". Is LM Studio's server running?"}`;
    }
    if (currentTab === "dashboard") renderOnboard();
  } catch { /* server down */ }
}

// ---------- tooltip (one shared element; content via textContent)
const tip = $("tip");
function placeTip(anchor) {
  tip.hidden = false;
  const r = anchor.getBoundingClientRect(), t = tip.getBoundingClientRect();
  let x = r.left + r.width / 2 - t.width / 2, y = r.top - t.height - 8;
  if (y < 4) y = r.bottom + 8;
  tip.style.left = Math.max(4, Math.min(innerWidth - t.width - 4, x)) + "px";
  tip.style.top = y + "px";
}
function showTip(anchor, value, label, extra) {
  fill(tip, h("div", { class: "tv" }, h("span", { class: "key" }), value), h("div", { class: "tl" }, label), extra ? h("div", { class: "tl" }, extra) : null);
  placeTip(anchor);
}
/** Tooltip listing several series at one position: value first (strong), name after, a short line key in the series colour. */
function showTipRows(anchor, title, rows) {
  tip.replaceChildren(h("div", { class: "tl", style: "margin-bottom:.2rem" }, title),
    ...rows.map((r) => h("div", { class: "tv", style: "font-size:.9rem" }, r.color ? h("span", { class: "key", style: `background:${r.color}` }) : null, r.value, h("span", { class: "tl", style: "font-weight:400" }, r.label))));
  placeTip(anchor);
}
const hideTip = () => { tip.hidden = true; };

// ======================================================================= DASHBOARD
let dash = null;
// Tag filter for Dashboard + Trends: "any" = documents with at least one selected tag, "all" = with every one.
let tagFilter = pref.get("tagFilter", { tags: [], match: "any" });
if (!Array.isArray(tagFilter?.tags)) tagFilter = { tags: [], match: "any" };
$("fMonths").value = String(pref.get("months", 12));
if (!$("fMonths").value) $("fMonths").value = "12";

/** Trends data (the home board has its own endpoint, see loadHome). */
async function loadDashboard() {
  const frame = $("trends");
  frame.classList.add("loading"); // keep the previous render visible while refetching
  try {
    dash = await api("api/dashboard?" + filterQuery());
    $("fCurrencyWrap").hidden = false;
    syncFilters(dash);
    renderTrends(dash);
    setReviewCount(dash.totals.needs_review);
  } catch (e) {
    frame.replaceChildren(h("div", { class: "error" }, e.message));
  }
  frame.classList.remove("loading");
}
$("fCurrency").onchange = () => reloadScoped();
$("fMonths").onchange = () => { pref.set("months", Number($("fMonths").value)); reloadScoped(); };
$("fMatch").onchange = () => { tagFilter.match = $("fMatch").checked ? "all" : "any"; pref.set("tagFilter", tagFilter); reloadScoped(); };

function setTagFilter(tags) {
  tagFilter = { ...tagFilter, tags };
  pref.set("tagFilter", tagFilter);
  reloadScoped();
}
function renderTagFilter(available) {
  const box = $("fTags");
  const selected = new Set(tagFilter.tags.map((t) => t.toLowerCase()));
  // a selected tag no longer on any document still shows (pressed), so it can be turned off
  const missing = tagFilter.tags.filter((t) => !available.some((a) => a.tag.toLowerCase() === t.toLowerCase())).map((tag) => ({ tag, count: 0 }));
  const list = [...available, ...missing];
  if (!list.length) {
    box.replaceChildren(h("span", { class: "meta" }, "No tags yet. Tag documents in the Library (e.g. one tag per bank account) to look at one slice at a time."));
    $("fMatchWrap").hidden = true;
    return;
  }
  const chip = (label, pressed, onclick, n) => h("button", { class: "tchip", type: "button", "aria-pressed": String(pressed), onclick }, label, n == null ? null : h("span", { class: "n" }, String(n)));
  box.replaceChildren(
    chip("All documents", !selected.size, () => setTagFilter([])),
    ...list.map((t) => {
      const on = selected.has(t.tag.toLowerCase());
      return chip(t.tag, on, () => setTagFilter(on ? tagFilter.tags.filter((x) => x.toLowerCase() !== t.tag.toLowerCase()) : [...tagFilter.tags, t.tag]), t.count);
    }));
  $("fMatchWrap").hidden = tagFilter.tags.length < 2;
  $("fMatch").checked = tagFilter.match === "all";
}
const scopeText = (d) => {
  const f = d.tag_filter;
  if (!f?.tags.length) return null;
  return `${plural(f.documents, "document")} of ${f.of} tagged ${f.tags.map((t) => `“${t}”`).join(f.match === "all" ? " and " : " or ")}`;
};

function setReviewCount(n) {
  $("reviewCount").hidden = !n;
  $("reviewCount").textContent = n;
}

function niceScale(max) {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const raw = max / 4, pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((x) => x >= raw);
  const ticks = [];
  for (let v = 0; v <= max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { top: ticks[ticks.length - 1], ticks };
}

function chartCard(title, note, chartEl, tableEl) {
  const toggle = h("button", { class: "btn", type: "button", "aria-pressed": "false" }, "Table");
  const body = h("div", {}, chartEl), table = h("div", { hidden: true }, tableEl);
  toggle.onclick = () => {
    const on = table.hidden;
    table.hidden = !on; body.hidden = on;
    toggle.setAttribute("aria-pressed", String(on)); toggle.textContent = on ? "Chart" : "Table";
    hideTip();
  };
  return h("div", { class: "card" }, h("div", { class: "chart-head" }, h("h2", {}, title), h("span", { class: "meta" }, note), toggle), body, table);
}

function monthlyChart(d, W = 600) {
  const H = 262, m = { l: 52, r: 8, t: 24, b: 42 }, pw = W - m.l - m.r, ph = H - m.t - m.b;
  const rows = d.monthly, cur = d.currency;
  const max = Math.max(0, ...rows.map((r) => r.total));
  const { top, ticks } = niceScale(max);
  const slot = pw / rows.length, bw = Math.min(24, slot * 0.62);
  const yOf = (v) => m.t + ph - (v / top) * ph;
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Spend by month, ${rows.length} months. Peak ${money(max, cur)}. A table view is available.` });
  const txt = (x, y, str, anchor, fill) => { const t = s("text", { x, y, "text-anchor": anchor }, document.createTextNode(str)); t.style.fill = fill; return t; };
  for (const t of ticks) {
    const l = s("line", { x1: m.l, x2: W - m.r, y1: yOf(t), y2: yOf(t) });
    l.style.stroke = t === 0 ? "var(--axis)" : "var(--grid)"; l.style.strokeWidth = "1";
    svg.append(l, txt(m.l - 8, yOf(t) + 4, moneyCompact(t, cur), "end", "var(--muted)"));
  }
  const peak = rows.reduce((a, r, i) => (r.total > rows[a].total ? i : a), 0);
  const step = Math.max(rows.length > 24 ? 3 : rows.length > 12 ? 2 : 1, Math.ceil(34 / slot));
  rows.forEach((r, i) => {
    const cx = m.l + slot * i + slot / 2, x0 = cx - bw / 2, x1 = cx + bw / 2, y = yOf(r.total), base = m.t + ph;
    const label = `${monthLong(r.month)}: ${money(r.total, cur)}, ${plural(r.count, "document")}`;
    let bar = null;
    if (r.total > 0) {
      const rad = Math.min(4, (base - y) / 2);
      bar = s("path", { d: `M${x0},${base} V${y + rad} Q${x0},${y} ${x0 + rad},${y} H${x1 - rad} Q${x1},${y} ${x1},${y + rad} V${base} Z` });
      bar.style.fill = "var(--series-1)";
      svg.append(bar);
    }
    if (i % step === 0) {
      svg.append(txt(cx, H - 22, monthLabel(r.month), "middle", "var(--muted)"));
      if (i === 0 || r.month.endsWith("-01")) svg.append(txt(cx, H - 8, r.month.slice(0, 4), "middle", "var(--muted)"));
    }
    if (r.total > 0 && (i === peak || i === rows.length - 1)) svg.append(txt(cx, y - 6, moneyCompact(r.total, cur), "middle", "var(--ink2)")); // selective direct labels: the extreme and the latest
    const hit = s("rect", { class: "hit", x: m.l + slot * i, y: m.t, width: slot, height: ph + 2, tabindex: "0", role: "img", "aria-label": label });
    const on = () => { if (bar) bar.style.fill = "var(--series-1-hover)"; showTip(hit, money(r.total, cur), monthLong(r.month), plural(r.count, "document")); };
    const off = () => { if (bar) bar.style.fill = "var(--series-1)"; hideTip(); };
    hit.addEventListener("pointerenter", on); hit.addEventListener("pointerleave", off); hit.addEventListener("focus", on); hit.addEventListener("blur", off);
    svg.append(hit);
  });
  return svg;
}

function monthlyTable(d) {
  return h("table", { class: "t" },
    h("thead", {}, h("tr", {}, h("th", {}, "Month"), h("th", { class: "num" }, "Spend"), h("th", { class: "num" }, "Documents"))),
    h("tbody", {}, d.monthly.map((r) => h("tr", {}, h("td", {}, monthLong(r.month)), h("td", { class: "num" }, money(r.total, d.currency)), h("td", { class: "num" }, String(r.count))))));
}

/** Ranked horizontal bars: one hue (the names are the categories, not series), value at the tip. */
function rankedBars(items, { name, value, text, tipLabel, onClick }) {
  const max = Math.max(...items.map(value), 1e-9);
  return h("div", {}, items.map((it) => {
    const bar = h("div", { class: "vbar", style: `width:max(2px, calc((100% - 104px) * ${(value(it) / max).toFixed(4)}))` });
    const row = h("div", { class: "vrow", tabindex: "0", role: onClick ? "button" : null, "aria-label": `${name(it)}: ${text(it)}` },
      h("div", { class: "vname", title: name(it) }, name(it)), h("div", { class: "vtrack" }, bar, h("span", { class: "vval" }, text(it))));
    row.addEventListener("pointerenter", () => showTip(bar, text(it), name(it), tipLabel?.(it)));
    row.addEventListener("pointerleave", hideTip); row.addEventListener("focus", () => showTip(bar, text(it), name(it), tipLabel?.(it))); row.addEventListener("blur", hideTip);
    if (onClick) row.onclick = () => onClick(it);
    return row;
  }));
}

const statusChip = (kind, _symbol, label) => h("span", { class: `badge ${kind}` }, h("span", { class: "dot", "aria-hidden": "true" }), label);

// ======================================================================= HOME (the widget board)
// Every user arranges their own board: which widgets, in which order, how wide, and how each one is set up. The layout
// is saved on the server (it follows the account to any browser). The shared filter row (tags, window, currency) scopes
// every widget; a "follow a number" widget can also be limited to its own tags (e.g. one bank account).
let home = null, editing = false, saving = Promise.resolve();
const MONEY_WIDGETS = new Set(["spend", "vendors", "balances", "metric"]);
const WIDGET_INFO = {
  ideas: { title: "Things to try", desc: "Rankings, comparisons, charts and questions made from your own documents, each with a peek at the answer.", group: "general" },
  summary: { title: "At a glance", desc: "Document count, types, tags, things to review and what is coming up.", group: "general" },
  digest: { title: "This week", desc: "What arrived, what is due, money in and out, balances: the last 7, 14 or 30 days at a glance.", group: "general" },
  insights: { title: "Insights", desc: "Late or missing recurring documents, unusual numbers, duplicates, overdue bills, incomplete documents.", group: "general" },
  report: { title: "Saved report", desc: "A report you saved in Explore, as a table or chart.", group: "report" },
  trend: { title: "Saved trend", desc: "A trend you saved on the Trends tab, as a chart.", group: "report" },
  activity: { title: "Documents over time", desc: "How many documents per month, split by type.", group: "general" },
  upcoming: { title: "Coming up", desc: "Due, expiry, renewal and appointment dates found on any document, and unpaid bills.", group: "general" },
  types: { title: "By document type", desc: "How many documents of each type. Click one to open it in the Library.", group: "general" },
  senders: { title: "Who sends you documents", desc: "The companies and people your documents come from.", group: "general" },
  tags: { title: "By tag", desc: "How many documents carry each tag. Click one to filter the board.", group: "general" },
  recent: { title: "Recently added", desc: "The newest documents in your library.", group: "general" },
  review: { title: "Needs review", desc: "Documents the system was unsure about.", group: "general" },
  metric: { title: "A number to follow", desc: "Any number read off a document type, over time: a balance, a meter reading, a premium.", group: "number" },
  spend: { title: "Spend by month", desc: "Receipts and bills with a total, per month.", group: "money" },
  vendors: { title: "Top vendors by spend", desc: "Where the money on receipts and bills goes.", group: "money" },
  balances: { title: "Latest statement balances", desc: "The most recent balance of each account.", group: "money" },
};
const AGG_LABEL = { latest: "Latest value", sum: "Total", average: "Average", min: "Lowest", max: "Highest", count: "Number of documents" };
const typeName = (id) => (id === "*" ? "All types" : home?.catalog.find((t) => t.schema_id === id)?.name ?? id);
function widgetTitle(w) {
  if (w.title) return w.title;
  if (w.type === "report") return home?.reports?.find((r) => r.id === w.options?.report_id)?.name ?? "Saved report";
  if (w.type === "trend") return home?.trends?.find((r) => r.id === w.options?.trend_id)?.name ?? "Saved trend";
  if (w.type === "digest") return (w.options?.days ?? 7) === 7 ? "This week" : `Last ${w.options.days} days`;
  if (w.type !== "metric") return WIDGET_INFO[w.type].title;
  const o = w.options ?? {};
  if (o.agg === "count") return `${typeName(o.schema_id)} documents`;
  return o.field ? `${fieldLabel(o.field)} · ${typeName(o.schema_id)}` : WIDGET_INFO.metric.title;
}
const relDay = (days) => (days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : days > 0 ? `in ${days} days` : `${-days} days ago`);
const ago = (iso) => {
  const d = Math.round((Date.now() - Date.parse(iso)) / 86400000);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : d < 30 ? `${d} days ago` : new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};
const num = (v) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(v);
const numCompact = (v) => new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(v);

function filterQuery() {
  const q = new URLSearchParams({ months: $("fMonths").value });
  if ($("fCurrency").value) q.set("currency", $("fCurrency").value);
  if (tagFilter.tags.length) { q.set("tags", tagFilter.tags.join(",")); q.set("match", tagFilter.match); }
  return q;
}
/** Currency choices, tag chips and the note under the filter row: the same for Home and Trends. */
function syncFilters(d) {
  const sel = $("fCurrency");
  const keep = sel.value;
  sel.replaceChildren(...d.currencies.map((c) => new Option(c === "UNK" ? "Unknown currency" : c, c)));
  sel.value = d.currency ?? keep;
  sel.disabled = d.currencies.length < 2;
  renderTagFilter(d.tags);
  $("dashNote").textContent = scopeText(d) ?? "";
}

async function loadHome() {
  const frame = $("dash");
  frame.classList.add("loading");
  try {
    home = await api("api/home?" + filterQuery());
    syncFilters(home);
    setReviewCount(home.needs_review);
    renderHome();
    renderOnboard();
  } catch (e) { frame.replaceChildren(h("div", { class: "error" }, e.message)); }
  frame.classList.remove("loading");
}
const reloadScoped = () => (currentTab === "trends" ? loadDashboard() : loadHome());

/** Save the layout (serialised so quick clicks land in order). `refetch` when widgets need new data (added / options). */
function saveLayout(layout, { refetch = false } = {}) {
  home.layout = layout; home.customized = true;
  renderHome();
  saving = saving.then(() => api("api/prefs/home", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(layout) }))
    .then(() => (refetch ? loadHome() : null))
    .catch((e) => { toastError(`Could not save the layout: ${e.message}`); loadHome(); });
  return saving;
}
const newId = (type) => `${type}-${Math.random().toString(36).slice(2, 8)}`;

function renderHome() {
  const root = $("dash"), d = home;
  $("fCurrencyWrap").hidden = !d.layout.some((w) => MONEY_WIDGETS.has(w.type));
  const bar = h("div", { class: "homebar" },
    h("div", { class: "grow" }, editing ? h("span", { class: "meta" }, "Drag cards, or use the arrows, to reorder. Changes are saved as you go.")
      : [h("h2", { class: "greet" }, greeting()), h("span", { class: "meta" }, [plural(d.documents ?? 0, "document"), d.needs_review ? `${num(d.needs_review)} to review` : null].filter(Boolean).join(" · "))]),
    editing ? [
      h("button", { class: "btn", type: "button", onclick: () => openGallery() }, icon("plus", "sm"), "Add widget"),
      h("button", { class: "btn", type: "button", disabled: !d.customized, onclick: resetLayout }, "Reset to default"),
      h("button", { class: "btn primary", type: "button", onclick: () => { editing = false; renderHome(); } }, "Done"),
    ] : h("button", { class: "btn", type: "button", onclick: () => { editing = true; renderHome(); } }, icon("settings", "sm"), "Customize"));
  if (!d.documents && !editing) {
    const scoped = d.tag_filter?.tags.length;
    fill($("homeHead"), bar); fill(root, h("div", { class: "card empty" }, scoped
      ? [h("p", {}, "No documents carry the selected tags."), h("p", {}, h("button", { class: "link", onclick: () => setTagFilter([]) }, "Show all documents"))]
      : [h("div", { class: "ficon big", style: "margin:0 auto .7rem" }, icon("upload")), h("h2", {}, "Your library is empty"),
        h("p", { class: "meta", style: "max-width:30rem;margin:.2rem auto 1rem" }, "Drop in statements, bills, receipts, contracts, letters or records. They're sorted and read for you, and this page fills with what's in them."),
        h("button", { class: "btn primary", type: "button", onclick: () => openUpload() }, icon("upload", "sm"), "Upload documents")]));
    return;
  }
  lastBoardW = root.clientWidth;
  const board = h("div", { class: `board${editing ? " editing" : ""}` },
    d.layout.map((w, i) => widgetCard(w, i)),
    editing ? h("button", { class: "addcard", type: "button", onclick: () => openGallery() }, h("span", { "aria-hidden": "true" }, "+"), "Add a widget") : null);
  if (!d.layout.length && !editing) board.append(h("div", { class: "card empty span2" }, h("p", {}, "Your board is empty."), h("p", {}, h("button", { class: "link", onclick: () => { editing = true; renderHome(); openGallery(); } }, "Add a widget"))));
  fill($("homeHead"), bar); fill(root, board);
}

async function resetLayout() {
  if (!await ask("Put the default widgets back? Your own widgets and settings on this board will be removed.")) return;
  try { await saving; await api("api/prefs/home", { method: "DELETE" }); } catch (e) { toastError(e.message); }
  loadHome();
}

let dragId = null;
function widgetCard(w, i) {
  const data = home.data[w.id];
  const body = WIDGET_RENDER[w.type](w, data ?? {});
  const layout = home.layout;
  const move = (to) => { const next = [...layout]; const [x] = next.splice(i, 1); next.splice(to, 0, x); saveLayout(next); };
  const tools = editing ? h("div", { class: "wtools" },
    h("button", { type: "button", title: "Move earlier", "aria-label": `Move ${widgetTitle(w)} earlier`, disabled: i === 0, onclick: () => move(i - 1) }, "↑"),
    h("button", { type: "button", title: "Move later", "aria-label": `Move ${widgetTitle(w)} later`, disabled: i === layout.length - 1, onclick: () => move(i + 1) }, "↓"),
    w.type !== "summary" ? h("button", { type: "button", title: w.size === "full" ? "Make half width" : "Make full width", "aria-label": `${widgetTitle(w)}: ${w.size === "full" ? "half" : "full"} width`,
      onclick: () => saveLayout(layout.map((x) => (x.id === w.id ? { ...x, size: x.size === "full" ? "half" : "full" } : x))) }, w.size === "full" ? "⇥⇤" : "⇤⇥") : null,
    h("button", { type: "button", title: "Settings", "aria-label": `Settings for ${widgetTitle(w)}`, onclick: () => openSettings(w) }, "⚙"),
    h("button", { type: "button", title: "Remove", "aria-label": `Remove ${widgetTitle(w)}`, onclick: () => saveLayout(layout.filter((x) => x.id !== w.id)) }, "✕")) : null;
  let toggle = null;
  const main = h("div", {}, body.body);
  const tbl = body.table ? h("div", { hidden: true }, body.table) : null;
  if (tbl && !editing) {
    toggle = h("button", { class: "btn sm", type: "button", "aria-pressed": "false" }, "Table");
    toggle.onclick = () => { const on = tbl.hidden; tbl.hidden = !on; main.hidden = on; toggle.setAttribute("aria-pressed", String(on)); toggle.textContent = on ? "Chart" : "Table"; hideTip(); };
  }
  const card = h("div", { class: `card wcard${w.size === "full" || w.type === "summary" ? " span2" : ""}`, "data-id": w.id },
    w.type === "summary" && !editing ? null : h("div", { class: "chart-head" }, h("h2", {}, widgetTitle(w)), body.note ? h("span", { class: "meta" }, body.note) : null, toggle, tools),
    main, tbl);
  if (editing) {
    card.draggable = true;
    card.addEventListener("dragstart", (e) => { dragId = w.id; card.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", w.id); });
    card.addEventListener("dragend", () => { dragId = null; card.classList.remove("dragging"); document.querySelectorAll(".dropbefore,.dropafter").forEach((x) => x.classList.remove("dropbefore", "dropafter")); });
    const after = (e) => { const r = card.getBoundingClientRect(); return card.classList.contains("span2") ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2; };
    card.addEventListener("dragover", (e) => {
      if (!dragId || dragId === w.id) return;
      e.preventDefault();
      const a = after(e); card.classList.toggle("dropafter", a); card.classList.toggle("dropbefore", !a);
    });
    card.addEventListener("dragleave", () => card.classList.remove("dropbefore", "dropafter"));
    card.addEventListener("drop", (e) => {
      e.preventDefault();
      if (!dragId || dragId === w.id) return;
      const next = layout.filter((x) => x.id !== dragId), moved = layout.find((x) => x.id === dragId);
      const at = next.findIndex((x) => x.id === w.id) + (after(e) ? 1 : 0);
      next.splice(at, 0, moved);
      saveLayout(next);
    });
  }
  return card;
}

// ---- opening other tabs from a widget
function openLibrary({ type = "", q = "", tag = "" } = {}) {
  if (shown) closeViewer();
  $("libType").value = type; $("libSearch").value = q; $("libAi").value = "";
  if (tag && ![...$("libTag").options].some((o) => o.value === tag)) $("libTag").append(new Option(tag, tag));
  $("libTag").value = tag;
  showTab("documents");
}

/** Stacked monthly columns (one segment per type, 2px surface gap between segments, rounded top only). */
function stackedChart(rows, series, { aria, W = 600 }) {
  const H = 250, m = { l: 40, r: 8, t: 22, b: 42 }, pw = W - m.l - m.r, ph = H - m.t - m.b;
  const max = Math.max(0, ...rows.map((r) => r.total));
  const { top, ticks } = niceScale(Math.max(4, max));
  const slot = pw / rows.length, bw = Math.min(24, slot * 0.62);
  const yOf = (v) => m.t + ph - (v / top) * ph, base = m.t + ph;
  const colorOf = (sr) => (sr.slot == null ? "var(--other)" : SERIES[sr.slot]);
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": aria });
  for (const t of ticks) {
    const l = s("line", { x1: m.l, x2: W - m.r, y1: yOf(t), y2: yOf(t) });
    l.style.stroke = t === 0 ? "var(--axis)" : "var(--grid)"; l.style.strokeWidth = "1";
    svg.append(l, svgText(m.l - 8, yOf(t) + 4, String(t), "end", "var(--muted)"));
  }
  const peak = rows.reduce((a, r, i) => (r.total > rows[a].total ? i : a), 0);
  const step = Math.max(rows.length > 24 ? 3 : rows.length > 12 ? 2 : 1, Math.ceil(34 / slot));
  rows.forEach((r, i) => {
    const cx = m.l + slot * i + slot / 2, x0 = cx - bw / 2, x1 = cx + bw / 2, segs = [];
    let acc = 0;
    const present = series.filter((sr) => r.by[sr.key]);
    present.forEach((sr, k) => {
      const v = r.by[sr.key], yb = yOf(acc), yt = yOf(acc + v);
      acc += v;
      const isTop = k === present.length - 1;
      const y1 = isTop ? yt : yt + 1, y0 = k === 0 ? yb : yb - 1; // 2px surface gap between segments
      if (y0 - y1 < 0.5) return;
      const rad = isTop ? Math.min(4, (y0 - y1) / 2) : 0;
      const seg = s("path", { d: rad ? `M${x0},${y0} V${y1 + rad} Q${x0},${y1} ${x0 + rad},${y1} H${x1 - rad} Q${x1},${y1} ${x1},${y1 + rad} V${y0} Z` : `M${x0},${y0} V${y1} H${x1} V${y0} Z` });
      seg.style.fill = colorOf(sr); segs.push(seg); svg.append(seg);
    });
    if (r.total > 0 && (i === peak || i === rows.length - 1)) svg.append(svgText(cx, yOf(r.total) - 6, String(r.total), "middle", "var(--ink2)"));
    if (i % step === 0) {
      svg.append(svgText(cx, H - 22, monthLabel(r.month), "middle", "var(--muted)"));
      if (i === 0 || r.month.endsWith("-01")) svg.append(svgText(cx, H - 8, r.month.slice(0, 4), "middle", "var(--muted)"));
    }
    const tipRowsList = [...series.filter((sr) => r.by[sr.key]).map((sr) => ({ color: colorOf(sr), label: sr.label, value: String(r.by[sr.key]) })), ...(series.length > 1 ? [{ label: "in total", value: String(r.total) }] : [])];
    const hit = s("rect", { class: "hit", x: m.l + slot * i, y: m.t, width: slot, height: ph + 2, tabindex: "0", role: "img",
      "aria-label": `${monthLong(r.month)}: ${plural(r.total, "document")}${tipRowsList.length > 1 ? ` (${tipRowsList.slice(0, -1).map((x) => `${x.label} ${x.value}`).join(", ")})` : ""}` });
    const on = () => { segs.forEach((b) => (b.style.opacity = ".78")); showTipRows(hit, monthLong(r.month), r.total ? tipRowsList : [{ label: "no documents", value: "0" }]); };
    const off = () => { segs.forEach((b) => (b.style.opacity = "")); hideTip(); };
    hit.addEventListener("pointerenter", on); hit.addEventListener("pointerleave", off); hit.addEventListener("focus", on); hit.addEventListener("blur", off);
    svg.append(hit);
  });
  return svg;
}

/** Chart viewBox width = the card's real inner width, so chart text stays ~12px whatever the card size. */
function chartW(w) {
  const bw = $("dash").clientWidth || 1000;
  const inner = innerWidth > 900 && w.size !== "full" && w.type !== "summary" ? (bw - 16) / 2 : bw;
  return Math.max(300, Math.min(1400, Math.round(inner - 40)));
}
let lastBoardW = 0;
addEventListener("resize", () => {
  clearTimeout(chartW.t);
  chartW.t = setTimeout(() => { const bw = $("dash").clientWidth; if (home && currentTab === "dashboard" && Math.abs(bw - lastBoardW) > 40) renderHome(); }, 200);
});
const emptyNote = (text, extra) => h("div", { class: "empty", style: "padding:1.2rem .5rem" }, h("div", {}, text), extra ? h("div", { class: "meta", style: "margin-top:.3rem" }, extra) : null);
async function markPaid(id, btn) {
  btn.disabled = true;
  try { await post(`api/results/${id}`, { paid: true }, "PATCH"); loadHome(); } catch (e) { toastError(e.message); btn.disabled = false; }
}

// ---- "Things to try": ideas made from the library (lib/ideas.js), each opening the place that answers it, already set up
const IDEA_WHERE = { explore: "Explore", trends: "Trends", ask: "Ask", widget: "Board", compare: "Compare", library: "Library", settings: "Settings", export: "Excel" };
const IDEA_GO = { explore: "Show me", trends: "Show the chart", ask: "Ask", widget: "Add to board", compare: "Compare", library: "Open Library", settings: "Set up", export: "Download" };
function ideaPeek(x) {
  const p = x.peek;
  if (!p) return null;
  const v = (n) => (x.money && x.currency && x.currency !== "UNK" ? money(n, x.currency) : num(n));
  const at = (pt) => (/^\d{4}-\d{2}$/.test(pt.period) ? monthLong(pt.period) : pt.period);
  if (p.items) {
    const parts = p.low_last
      ? [`${p.label}: ${p.items[0].name} ${v(p.items[0].value)}`, `lowest: ${p.items[1].name} ${v(p.items[1].value)}`]
      : [`${p.label}: ${p.items.map((it) => `${it.name} ${v(it.value)}`).join(" · ")}`];
    return parts.join(" · ");
  }
  if (p.latest) {
    const dir = p.trend?.direction === "up" ? "rising" : p.trend?.direction === "down" ? "falling" : null;
    return [`Latest: ${v(p.latest.value)} in ${at(p.latest)}`, p.high && p.high.period !== p.latest.period ? `high ${v(p.high.value)} in ${at(p.high)}` : null, dir].filter(Boolean).join(" · ");
  }
  return null;
}
async function runIdea(x, btn) {
  if (x.view === "explore") {
    xspec = structuredClone(x.spec); xReportId = null; pref.set("exploreReport", null); xAsk = null;
    xView = x.overview ? "overview" : "report"; pref.set("exploreView", xView);
    showTab("explore");
  } else if (x.view === "trends") {
    tspec = structuredClone(x.spec); tSavedId = null; pref.set("trendSaved", null); tAsk = null; tCustomRange = false;
    trendTab = "build"; pref.set("trendTab", "build");
    showTab("trends");
  } else if (x.view === "compare") {
    compareSides = [...x.tags]; pref.set("compareSides", compareSides);
    trendTab = "compare"; pref.set("trendTab", "compare");
    showTab("trends");
  } else if (x.view === "ask") {
    ragFilters = x.filter ? { type: x.filter.type } : {}; pref.set("ragFilters", ragFilters);
    showTab("ask"); renderRagFilters();
    $("ragQ").value = x.question;
    ragAsk();
  } else if (x.view === "widget") {
    btn.disabled = true;
    await saving;
    const at = home.layout.findIndex((w) => w.type === "ideas") + 1;
    const next = [...home.layout]; next.splice(at, 0, { id: newId(x.widget.type), ...x.widget });
    saveLayout(next, { refetch: true });
  } else if (x.view === "library") showTab("documents");
  else if (x.view === "settings") openUserSettings();
  else if (x.view === "export") { btn.disabled = true; await downloadFrom("api/export.xlsx", "library.xlsx"); btn.disabled = false; }
}
function ideaRow(x) {
  const go = h("button", { class: "btn sm primary", type: "button" }, IDEA_GO[x.view] ?? "Open");
  go.onclick = () => runIdea(x, go);
  const dismiss = h("button", { class: "btn sm", type: "button", title: "Not interested: hide this idea", "aria-label": `Hide the idea: ${x.title}` }, "✕");
  dismiss.onclick = async () => { dismiss.disabled = true; try { await post("api/insights/dismiss", { id: x.id }); loadHome(); } catch (e) { toastError(e.message); dismiss.disabled = false; } };
  const peek = ideaPeek(x);
  return h("div", { class: "idea" },
    h("span", { class: `where ${x.view}` }, IDEA_WHERE[x.view] ?? ""),
    h("div", { class: "t" }, x.title),
    h("div", { class: "acts" }, go, dismiss),
    peek ? h("div", { class: "peek" }, peek) : null,
    h("div", { class: "d" }, x.why));
}

// Each renderer returns {body, note?, table?}.
const WIDGET_RENDER = {
  ideas(w, x) {
    const items = x.items ?? [], more = x.more ?? [];
    const restore = x.dismissed ? h("button", { class: "link", type: "button", onclick: async () => { await post("api/insights/dismiss", { restore: true }); loadHome(); } }, `Show ${plural(x.dismissed, "hidden idea")} again`) : null;
    if (!items.length) return { body: h("div", {}, emptyNote("No new ideas right now.", "Ideas come from what your documents hold: add a few of one kind (statements, bills, results, readings) and they appear here."), restore) };
    const list = h("div", { class: "ideas" }, items.map(ideaRow));
    const moreBtn = more.length ? h("button", { class: "link", type: "button" }, `${plural(more.length, "more idea")}`) : null;
    if (moreBtn) moreBtn.onclick = () => { list.append(...more.map(ideaRow)); moreBtn.remove(); };
    const how = h("button", { class: "link", type: "button", "data-faq": "faq-ideas" }, "How ideas are chosen");
    return { note: "made from your documents", body: h("div", {}, list, h("div", { class: "row", style: "gap:1rem;margin-top:.4rem;flex-wrap:wrap" }, moreBtn, restore, how)) };
  },
  digest(w, x) {
    if (!x.period) return { body: emptyNote("No data.") };
    const cur = x.currency;
    const tiles = h("div", { class: "tiles" },
      tile("New documents", String(x.added.count), x.added.by_type.slice(0, 2).map((t) => `${t.count} ${t.name.toLowerCase()}`).join(", ") || "nothing new", x.added.count ? () => openDigest(x.period.days) : null),
      h("div", { class: "tile" }, h("div", { class: "label" }, "Due in 2 weeks"), h("div", { class: "value" }, String(x.coming_up.soon)), x.coming_up.overdue ? statusChip("crit", "⚠", `${x.coming_up.overdue} overdue`) : h("div", { class: "sub" }, "bills, renewals, deadlines")),
      x.spend?.count ? tile("Spent", money(x.spend.total, cur), `on ${plural(x.spend.count, "receipt or bill", "receipts and bills")}`) : null,
      x.flows ? tile("Statements", `${moneyCompact(x.flows.money_in, cur)} in`, `${money(x.flows.money_out, cur)} out`) : null,
      x.insights ? tile("Insights", String(x.insights), "worth a look", showAllInsights) : null);
    const bal = x.balances?.length ? h("table", { class: "t", style: "margin-top:.6rem" }, h("tbody", {}, x.balances.map((b) => h("tr", { class: "click", onclick: () => openDoc(b.id) },
      h("td", {}, b.account), h("td", { class: "num" }, money(b.balance, b.currency)), h("td", { class: "num meta" }, b.change == null ? b.as_of : `${b.change >= 0 ? "▲" : "▼"} ${money(Math.abs(b.change), b.currency)}`))))) : null;
    return { note: `${x.period.from} to ${x.period.to}`, body: h("div", {}, tiles, bal, h("div", { style: "margin-top:.5rem" }, h("button", { class: "link", type: "button", onclick: () => openDigest(x.period.days) }, "Open the full digest"), " · ", h("button", { class: "link", type: "button", onclick: openUserSettings }, "Get it by push or email"))) };
  },
  insights(w, x) {
    const items = x.items ?? [];
    const more = h("button", { class: "link", type: "button", onclick: showAllInsights }, x.total > items.length ? `See all ${x.total}` : x.dismissed ? `${x.dismissed} dismissed` : "Details");
    if (!items.length) return { note: x.dismissed ? `${x.dismissed} dismissed` : null, body: h("div", {}, emptyNote("✓ Nothing stands out right now.", "Late or missing recurring documents, unusual numbers, duplicates and overdue bills show up here."), x.dismissed ? more : null) };
    return { note: x.total > items.length ? `${items.length} of ${x.total}` : plural(x.total, "insight"), body: h("div", {}, items.map((it) => insightRow(it, loadHome)), h("div", { style: "margin-top:.4rem" }, more)) };
  },
  report(w, x) {
    const open = h("button", { class: "link", type: "button", onclick: () => { xReportId = w.options?.report_id; pref.set("exploreReport", xReportId); xspec = null; showTab("explore"); } }, "Open in Explore");
    if (x.missing) return { body: emptyNote("This saved report was deleted.", "Remove the widget, or pick another report in its settings (Customize → ⚙).") };
    if (x.error) return { body: h("div", {}, emptyNote(`This report can't run any more: ${x.error}`), open) };
    if (!x.rows?.length) return { body: h("div", {}, emptyNote("Nothing matches this report right now."), open) };
    const r = x, asChart = w.options?.view === "chart" && r.grouped && !r.pivot && r.rows.length > 1;
    const limit = w.size === "full" ? 25 : 10;
    const tbl = h("div", { class: "xtable", style: "max-height:22rem" }, h("table", { class: "t" },
      h("thead", {}, h("tr", {}, r.columns.map((c) => h("th", { class: c.type === "number" ? "num" : "" }, c.label)))),
      h("tbody", {}, r.rows.slice(0, limit).map((row) => { const tr = h("tr", { class: r.grouped ? "" : "click" }, row.values.map((v, i) => h("td", { class: r.columns[i].type === "number" ? "num" : "" }, fmtCell(v, r.columns[i], r.currency)))); if (!r.grouped) tr.onclick = () => openDoc(row.doc); return tr; })),
      r.totals.some((v) => v != null) ? h("tfoot", {}, h("tr", {}, r.totals.map((v, i) => h("td", { class: r.columns[i].type === "number" ? "num" : "" }, i === 0 && v == null ? "Total" : v == null ? "" : fmtCell(v, r.columns[i], r.currency))))) : null));
    let chart = null;
    if (asChart) {
      const vi = r.columns.length > 2 ? 2 : 1, col = r.columns[vi], vals = r.rows.map((z) => z.values[vi] ?? 0);
      const flip = vals.every((v) => v <= 0) && vals.some((v) => v < 0);
      const rows = r.rows.slice(0, 12).map((z) => ({ name: z.values[0] == null ? "(none)" : fmtCell(z.values[0], r.columns[0], r.currency), v: Math.max(0, flip ? -(z.values[vi] ?? 0) : z.values[vi] ?? 0), raw: z.values[vi] }));
      chart = h("div", {}, h("div", { class: "meta", style: "margin-bottom:.3rem" }, col.label + (flip ? " (money out shown as positive)" : "")),
        rankedBars(rows, { name: (z) => z.name, value: (z) => z.v, text: (z) => fmtCell(z.raw, col, r.currency) }));
    }
    return {
      note: `${plural(r.total_rows, r.grouped ? "group" : "row")}${r.total_rows > limit && !asChart ? `, first ${limit}` : ""}`,
      body: h("div", {}, asChart ? chart : tbl, h("div", { style: "margin-top:.4rem" }, open)),
      table: asChart ? tbl : null,
    };
  },
  trend(w, x) {
    const open = h("button", { class: "link", type: "button", onclick: () => { tSavedId = w.options?.trend_id; pref.set("trendSaved", tSavedId); tspec = null; tAsk = null; trendTab = "build"; pref.set("trendTab", "build"); showTab("trends"); } }, "Open in Trends");
    if (x.missing) return { body: emptyNote("This saved trend was deleted.", "Remove the widget, or pick another trend in its settings (Customize → ⚙).") };
    if (x.error) return { body: h("div", {}, emptyNote(`This trend can't run any more: ${x.error}`), open) };
    if (!x.periods?.length) return { body: h("div", {}, emptyNote("Nothing to chart right now."), open) };
    const p = trendParts(x, x.measures[0], { W: chartW(w) });
    return {
      note: `${p.title.toLowerCase()}${x.measures.length > 1 ? ` · +${x.measures.length - 1} more in Trends` : ""}`,
      body: h("div", {}, p.says, p.legend, p.chart, h("div", { style: "margin-top:.4rem" }, open)),
      table: p.table,
    };
  },
  summary(w, x) {
    return { body: h("div", { class: "tiles" },
      tile("Documents", String(x.documents ?? 0), x.added_this_month ? `${x.added_this_month} added this month` : "none added this month", () => openLibrary()),
      tile("Document types", String(x.types ?? 0), "open the Library", () => openLibrary()),
      tile("Tags", String(x.tags ?? 0), x.untagged ? `${plural(x.untagged, "document")} without a tag` : "every document is tagged", x.untagged ? () => openLibrary({ tag: " untagged" }) : null),
      tile("Needs review", String(x.needs_review ?? 0), x.needs_review ? "check what was read" : "all clear", () => showTab("review")),
      h("div", { class: "tile" }, h("div", { class: "label" }, "Coming up (30 days)"), h("div", { class: "value" }, String(x.coming_up ?? 0)),
        x.overdue ? statusChip("crit", "⚠", `${x.overdue} overdue`) : h("div", { class: "sub" }, "dates found on your documents"))) };
  },
  activity(w, x) {
    const series = x.series ?? [];
    const rows = x.monthly ?? [];
    if (!x.in_window) return { body: emptyNote("No documents in this window.", x.outside ? `${plural(x.outside, "document")} fall outside it: pick a longer window above.` : null) };
    const chart = stackedChart(rows, series, { W: chartW(w), aria: `Documents per month${series.length > 1 ? " by type" : ""}, ${rows.length} months. A table view is available.` });
    const head = ["Month", ...(series.length > 1 ? series.map((sr) => sr.label) : []), "Documents"];
    return {
      note: `${x.basis === "added" ? "by date added" : "by document date"}${x.outside ? ` · ${x.outside} outside window` : ""}`,
      body: h("div", {}, series.length > 1 ? legend(series.map((sr) => ({ label: sr.label, color: sr.slot == null ? "var(--other)" : SERIES[sr.slot] }))) : null, chart),
      table: table(head, rows.map((r) => [monthLong(r.month), ...(series.length > 1 ? series.map((sr) => String(r.by[sr.key] ?? 0)) : []), String(r.total)])),
    };
  },
  upcoming(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { note: `next ${x.days} days`, body: emptyNote(`Nothing due, expiring or renewing in the next ${x.days} days.`, "Dates are picked up from any document type: fields named like due, expiry, renewal or appointment, and unpaid bills.") };
    return {
      note: `next ${x.days} days`,
      body: h("div", {}, items.map((it) => {
        const label = it.kind === "payment" ? "Payment due" : it.kind === "task" ? it.label : fieldLabel(it.field);
        const chip = it.payment ? statusChip("good", "✓", `Payment found, ${it.payment.date}`) // on a statement in the library: only waiting to be marked paid
          : it.days < 0 ? statusChip("crit", "⚠", it.kind === "payment" ? `Overdue ${plural(-it.days, "day")}` : `${label} passed ${relDay(it.days)}`)
          : it.days <= 7 ? statusChip("warn", "◷", `${label} ${relDay(it.days)}`) : h("span", { class: "meta" }, `${label} ${relDay(it.days)}`);
        const btn = it.kind === "payment" ? h("button", { class: "btn sm", type: "button" }, "Mark paid") : null;
        if (btn) btn.onclick = () => markPaid(it.id, btn);
        return h("div", { class: "uprow" },
          h("div", { class: "who", onclick: () => openDoc(it.id) }, h("div", { class: "vname" }, it.name), h("div", { class: "sub" }, chip, h("span", { class: "meta" }, `${it.date} · ${it.schema_name}`))),
          h("div", { class: "amt" }, it.total != null ? money(it.total, it.currency) : ""), btn ?? h("span"));
      }), x.more ? h("div", { class: "meta", style: "padding-top:.4rem" }, `and ${x.more} more`) : null),
    };
  },
  types(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No documents yet.") };
    return { note: plural(items.length, "type"),
      body: rankedBars(items, { name: (t) => t.name, value: (t) => t.count, text: (t) => String(t.count), tipLabel: (t) => `last added ${ago(t.last_added)} · click to open`, onClick: (t) => openLibrary({ type: t.schema_id }) }),
      table: table(["Type", "Documents", "Last added"], items.map((t) => [t.name, String(t.count), ago(t.last_added)])) };
  },
  senders(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No sender names read off these documents yet.") };
    return { note: x.total > items.length ? `top ${items.length} of ${x.total}` : plural(x.total, "name"),
      body: rankedBars(items, { name: (v) => v.name, value: (v) => v.count, text: (v) => String(v.count), tipLabel: (v) => `${v.types.join(", ")}${v.last_date ? ` · latest ${v.last_date}` : ""}`, onClick: (v) => openLibrary({ q: v.name }) }),
      table: table(["From", "Documents", "Types", "Latest"], items.map((v) => [v.name, String(v.count), v.types.join(", "), v.last_date ?? "—"]), 1) };
  },
  tags(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No tags yet.", "Tag documents in the Library (for example one tag per bank account) to compare and filter them.") };
    return { note: x.untagged ? `${x.untagged} untagged` : null,
      body: rankedBars(items, { name: (t) => t.tag, value: (t) => t.count, text: (t) => String(t.count), tipLabel: () => "click to filter the board", onClick: (t) => setTagFilter([t.tag]) }),
      table: table(["Tag", "Documents"], items.map((t) => [t.tag, String(t.count)])) };
  },
  recent(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No documents yet.") };
    return { body: h("table", { class: "t fit" }, h("tbody", {}, items.map((r) => h("tr", { class: "click", onclick: () => openDoc(r.id) },
      h("td", {}, h("div", { class: "vname" }, r.name || r.filename), r.name ? h("div", { class: "meta vname" }, r.filename) : null),
      h("td", {}, h("span", { class: "tag" }, r.schema_name)), h("td", { class: "num meta" }, ago(r.created)))))) };
  },
  review(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("✓ Nothing to review.") };
    return { note: x.total > items.length ? `${items.length} of ${x.total}` : null,
      body: h("div", {}, h("table", { class: "t fit" }, h("tbody", {}, items.map((r) => h("tr", { class: "click", onclick: () => openDoc(r.id) },
        h("td", {}, h("div", { class: "vname" }, r.filename), h("div", { class: "meta" }, (r.reasons ?? [])[0] ?? "")), h("td", {}, h("span", { class: "tag" }, r.schema_name)))))),
        h("div", { style: "margin-top:.5rem" }, h("button", { class: "link", type: "button", onclick: () => showTab("review") }, "Open the Review tab"))) };
  },
  metric(w, x) {
    const o = w.options ?? {};
    const isMoney = !!x.money, cur = x.currency;
    const fmt = (v) => (isMoney ? money(v, cur) : num(v)), axis = (v) => (isMoney ? moneyCompact(v, cur) : numCompact(v));
    const scope = o.tags?.length ? `tagged ${o.tags.map((t) => `“${t}”`).join(o.match === "all" ? " and " : " or ")}` : null;
    if (x.value == null && !x.with_value) {
      return { note: scope, body: emptyNote(x.documents ? `None of these ${plural(x.documents, "document")} has this number.` : "No matching documents.", x.documents ? "Pick another field in the widget settings (Customize → ⚙)." : scope ? "Check the tags in the widget settings." : null) };
    }
    const agg = x.agg;
    let sub;
    if (agg === "latest") {
      const p = x.previous;
      const ch = p ? x.value - p.value : null;
      sub = [x.as_of ? `as of ${x.as_of}` : null, p ? `${ch >= 0 ? "▲" : "▼"} ${fmt(Math.abs(ch))}${p.value ? ` (${Math.abs(Math.round((ch / Math.abs(p.value)) * 1000) / 10)}%)` : ""} vs ${p.date}` : null].filter(Boolean).join(" · ");
    } else {
      sub = [`${AGG_LABEL[agg].toLowerCase()} over the last ${home.months} months`, `${plural(x.in_window, "document")}`].join(" · ");
    }
    const months = home.keys, pts = x.points ?? [];
    const label = widgetTitle(w);
    let chart = null;
    if (o.chart !== "none" && pts.some((v) => v != null && v !== 0)) {
      chart = o.chart === "columns" || agg === "count" || agg === "sum"
        ? columnChart(months.map((mo, i) => ({ month: mo, v: Math.max(0, pts[i] ?? 0) })), [{ key: "v", label, color: SERIES[0] }],
          { cur, axis, W: chartW(w), integer: agg === "count", aria: `${label} by month. A table view is available.`, tipRows: (r) => [{ color: SERIES[0], label: AGG_LABEL[agg].toLowerCase(), value: fmt(r.v) }] })
        : balanceChart({ series: [{ label, color: 0, points: pts }] }, months, cur, { fmt, axis, W: chartW(w), directLabels: false, empty: "no document", aria: `${label} by month. A table view is available.` });
    }
    const negatives = (o.chart === "columns" || agg === "count" || agg === "sum") && pts.some((v) => v < 0);
    return {
      note: scope,
      body: h("div", {},
        h("div", { class: "big", style: x.doc_id ? "cursor:pointer" : null, title: x.doc_id ? "Open this document" : null, onclick: x.doc_id ? () => openDoc(x.doc_id) : null }, x.value == null ? "—" : agg === "count" ? String(x.value) : fmt(x.value)),
        h("div", { class: "bigsub" }, sub), chart,
        negatives ? h("div", { class: "meta" }, "Negative values are shown as zero in columns; pick the line chart to see them.") : null),
      table: table(["Month", AGG_LABEL[agg]], months.map((mo, i) => [monthLong(mo), pts[i] == null ? "—" : agg === "count" ? String(pts[i]) : fmt(pts[i])])),
    };
  },
  spend(w, x) {
    if (!x.totals?.spend_documents) return { body: emptyNote("No receipts or bills with a total here yet.") };
    const d = { monthly: x.monthly, currency: x.currency };
    const t = x.totals, change = t.change_vs_last_month;
    return { note: x.currency === "UNK" ? "currency not printed" : x.currency,
      body: h("div", {}, h("div", { class: "big" }, money(t.in_window, x.currency)),
        h("div", { class: "bigsub" }, `last ${home.months} months · ${money(t.this_month, x.currency)} this month${change == null || !t.this_month ? "" : ` · ${change >= 0 ? "▲" : "▼"} ${Math.abs(change)}% vs last month`}`), monthlyChart(d, chartW(w))),
      table: monthlyTable(d) };
  },
  vendors(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No receipts or bills with a total here yet.") };
    return { note: x.total > items.length ? `top ${items.length} of ${x.total}` : plural(x.total, "vendor"),
      body: rankedBars(items, { name: (v) => v.vendor, value: (v) => v.total, text: (v) => money(v.total, x.currency), tipLabel: (v) => `${plural(v.count, "document")}${v.last_date ? ` · last ${v.last_date}` : ""}` }),
      table: table(["Vendor", "Documents", "Total"], items.map((v) => [v.vendor, String(v.count), money(v.total, x.currency)])) };
  },
  balances(w, x) {
    const items = x.items ?? [];
    if (!items.length) return { body: emptyNote("No statements with a balance here yet.") };
    return { body: h("table", { class: "t" }, h("thead", {}, h("tr", {}, h("th", {}, "Account"), h("th", {}, "Period end"), h("th", { class: "num" }, "Balance"))),
      h("tbody", {}, items.map((b) => h("tr", { class: "click", onclick: () => openDoc(b.id) }, h("td", {}, b.institution + (b.account_last_four ? ` …${b.account_last_four}` : "")), h("td", {}, b.period_end || "—"), h("td", { class: "num" }, money(b.ending_balance, b.currency)))))) };
  },
};

// ---- add a widget
function openGallery() {
  const dlg = $("dlg");
  dlg.className = "wide";
  const onBoard = new Set(home.layout.map((w) => w.type));
  const item = (title, desc, onAdd, already) => h("div", { class: "gi" }, h("strong", {}, title), h("span", { class: "d" }, already ? `${desc} (already on your board)` : desc),
    h("button", { class: "btn sm", type: "button", onclick: onAdd }, "Add"));
  const add = (w) => { dlg.close(); saveLayout([...home.layout, w], { refetch: true }); };
  const simple = (type) => item(WIDGET_INFO[type].title, WIDGET_INFO[type].desc, () => add({ id: newId(type), type, size: type === "summary" || type === "insights" || type === "ideas" ? "full" : "half",
    ...(type === "digest" ? { options: { days: 7 } } : type === "insights" ? { options: { limit: 5 } } : type === "ideas" ? { options: { limit: 6 } } : type === "activity" ? { options: { split: "type", basis: "document" } } : type === "upcoming" ? { options: { days: 60 } } : type === "senders" || type === "recent" ? { options: { limit: 8 } } : {}) }), onBoard.has(type));
  // suggestions: the most common number on each type (e.g. a statement's ending balance)
  const sugg = [];
  for (const t of home.catalog) {
    for (const f of t.fields.slice(0, 2)) {
      if (f.docs < Math.min(2, t.count)) continue;
      const agg = LEVELISH.test(f.path) ? "latest" : "sum";
      sugg.push(item(`${fieldLabel(f.path)} · ${t.name}`, `${AGG_LABEL[agg]} over time, from ${plural(f.docs, "document")}`,
        () => add({ id: newId("metric"), type: "metric", size: "half", options: { schema_id: t.schema_id, field: f.path, agg, chart: "line" } })));
    }
    if (sugg.length >= 6) break;
  }
  dlg.replaceChildren(h("h2", {}, "Add a widget"),
    h("div", { class: "gallery" },
      h("div", { class: "grp" }, "Your library"), ...["ideas", "summary", "insights", "digest", "activity", "upcoming", "types", "senders", "tags", "recent", "review"].map(simple),
      h("div", { class: "grp" }, "Saved reports"),
      ...(home.reports?.length ? home.reports.map((r) => item(r.name, "A report from Explore", () => add({ id: newId("report"), type: "report", size: "half", options: { report_id: r.id, view: "table" } })))
        : [h("div", { class: "meta", style: "padding:.2rem .6rem" }, "Build a report in the Explore tab and save it (or press “Pin to Dashboard”) to show it here.")]),
      h("div", { class: "grp" }, "Saved trends"),
      ...(home.trends?.length ? home.trends.map((r) => item(r.name, "A trend from the Trends tab", () => add({ id: newId("trend"), type: "trend", size: "half", options: { trend_id: r.id } })))
        : [h("div", { class: "meta", style: "padding:.2rem .6rem" }, "Build a trend under Trends › Any data and save it (or press “Pin to Dashboard”) to show it here.")]),
      h("div", { class: "grp" }, "Follow a number"),
      item("Choose a number…", "Pick a document type and any number read off it: a balance, a reading, an amount. You can limit it to some tags (e.g. one account).",
        () => { dlg.close(); openSettings({ id: newId("metric"), type: "metric", size: "half", options: { schema_id: home.catalog[0]?.schema_id ?? "*", agg: "latest", chart: "line" } }, { isNew: true }); }),
      ...sugg,
      h("div", { class: "grp" }, "Money"), ...["spend", "vendors", "balances"].map(simple)),
    h("div", { class: "row", style: "justify-content:flex-end" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close")));
  dlg.showModal();
}

// ---- widget settings (also used to set up a new "follow a number" widget)
function openSettings(w, { isNew = false } = {}) {
  const dlg = $("dlg");
  dlg.className = "wide";
  const o = { ...(w.options ?? {}) };
  const sel = (label, value, opts, onchange) => {
    const e = h("select", { "aria-label": label }, opts.map(([v, t]) => new Option(t, String(v))));
    e.value = String(value);
    if (onchange) e.onchange = () => onchange(e.value);
    return [h("label", {}, label), e];
  };
  const title = h("input", { value: w.title ?? "", placeholder: widgetTitle({ ...w, title: undefined }), maxlength: "60" });
  const msg = h("div", { class: "error", role: "alert", style: "min-height:1.2rem;margin-top:.4rem" });
  const box = h("div");
  const render = () => {
    const parts = [h("label", {}, "Title"), title];
    if (w.type !== "summary") parts.push(...sel("Width", w.size ?? "half", [["half", "Half width"], ["full", "Full width"]], (v) => { w = { ...w, size: v }; }));
    if (w.type === "activity") {
      parts.push(...sel("Split", o.split ?? "type", [["type", "By document type"], ["none", "One series (all documents)"]], (v) => { o.split = v; }));
      parts.push(...sel("Place each document by", o.basis ?? "document", [["document", "The date on the document"], ["added", "The day it was added"]], (v) => { o.basis = v; }));
    }
    if (w.type === "upcoming") parts.push(...sel("Look ahead", o.days ?? 60, [14, 30, 60, 90, 180, 365].map((d) => [d, `${d} days`]), (v) => { o.days = Number(v); }));
    if (w.type === "digest") parts.push(...sel("Period", o.days ?? 7, [[7, "Last 7 days"], [14, "Last 14 days"], [30, "Last 30 days"]], (v) => { o.days = Number(v); }));
    if (w.type === "insights") parts.push(...sel("Show", o.limit ?? 5, [3, 5, 8, 12].map((n) => [n, `up to ${n}`]), (v) => { o.limit = Number(v); }));
    if (w.type === "ideas") parts.push(...sel("Show", o.limit ?? 6, [3, 6, 9, 12].map((n) => [n, `${n} ideas`]), (v) => { o.limit = Number(v); }));
    if (w.type === "trend") parts.push(...sel("Trend", o.trend_id ?? "", (home.trends ?? []).map((r) => [r.id, r.name]), (v) => { o.trend_id = v; }));
    if (w.type === "report") {
      parts.push(...sel("Report", o.report_id ?? "", (home.reports ?? []).map((r) => [r.id, r.name]), (v) => { o.report_id = v; }));
      parts.push(...sel("Show as", o.view ?? "table", [["table", "Table"], ["chart", "Bars (grouped reports)"]], (v) => { o.view = v; }));
    }
    if (w.type === "senders" || w.type === "recent") parts.push(...sel("Show", o.limit ?? 8, [5, 8, 12, 20].map((n) => [n, `${n} rows`]), (v) => { o.limit = Number(v); }));
    if (w.type === "metric") {
      const types = [["*", "All types"], ...home.catalog.map((t) => [t.schema_id, `${t.name} (${t.count})`])];
      if (!types.some(([v]) => v === o.schema_id)) types.push([o.schema_id, `${o.schema_id} (no documents)`]);
      parts.push(...sel("Document type", o.schema_id ?? "*", types, (v) => { o.schema_id = v; o.field = undefined; render(); }));
      const fields = o.schema_id === "*" ? [] : home.catalog.find((t) => t.schema_id === o.schema_id)?.fields ?? [];
      parts.push(...sel("Show", o.agg ?? "latest", Object.entries(AGG_LABEL).map(([k, v]) => [k, k === "count" ? v : `${v} of a number`]), (v) => { o.agg = v; render(); }));
      if ((o.agg ?? "latest") !== "count") {
        if (fields.length) {
          if (!fields.some((f) => f.path === o.field)) o.field = fields[0].path;
          parts.push(...sel("Number", o.field, fields.map((f) => [f.path, `${fieldLabel(f.path)} (on ${plural(f.docs, "document")})`]), (v) => { o.field = v; }));
        } else parts.push(h("div", { class: "meta", style: "margin-top:.5rem" }, o.schema_id === "*" ? "Pick one document type to follow one of its numbers, or count documents." : "No numbers have been read off documents of this type yet."));
        parts.push(...sel("Show values as", o.format ?? "auto", [["auto", "Automatic"], ["money", "Money"], ["number", "Plain number"]], (v) => { o.format = v; }));
      }
      parts.push(...sel("Chart", o.chart ?? "line", [["line", "Line"], ["columns", "Columns"], ["none", "Just the number"]], (v) => { o.chart = v; }));
      const tagsIn = h("input", { value: (o.tags ?? []).join(", "), placeholder: "any tag: leave empty for every document", list: "tagList", autocomplete: "off" });
      tagsIn.oninput = () => { o.tags = tagsIn.value.split(",").map((t) => t.trim()).filter(Boolean); };
      const all = h("input", { type: "checkbox" }); all.checked = o.match === "all";
      all.onchange = () => { o.match = all.checked ? "all" : "any"; };
      parts.push(h("label", {}, "Only documents tagged (comma-separated)"), tagsIn, h("label", { class: "check" }, all, "must have every tag listed"),
        h("div", { class: "meta", style: "margin-top:.3rem" }, "Useful with several accounts: one widget per account tag. The tag filter above the board still applies on top."));
    }
    fill(box, parts);
  };
  render();
  const save = h("button", { class: "btn primary", type: "button" }, isNew ? "Add" : "Save");
  save.onclick = () => {
    if (w.type === "metric" && (o.agg ?? "latest") !== "count" && !o.field) { msg.textContent = "Pick a number to follow, or choose “Number of documents”."; return; }
    const next = { ...w, title: title.value.trim() || undefined, ...(Object.keys(o).length ? { options: Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } : {}) };
    if (next.type === "metric" && next.options.agg === "count") delete next.options.field;
    const layout = isNew ? [...home.layout, next] : home.layout.map((x) => (x.id === w.id ? next : x));
    dlg.close();
    saveLayout(layout, { refetch: true });
  };
  dlg.replaceChildren(h("h2", {}, isNew ? "Follow a number" : `Settings: ${widgetTitle(w)}`), box, msg,
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:.6rem" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel"), save));
  dlg.showModal();
}

// ======================================================================= TRENDS
// Statements and receipts over time. Same rules as the rest of the dashboard: filters (currency, window) are the shared row
// above; every chart has a table twin; series colours are fixed slots (blue, orange, aqua, yellow); text never wears them.
const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];
const svgText = (x, y, str, anchor, fill) => { const t = s("text", { x, y, "text-anchor": anchor }, document.createTextNode(str)); t.style.fill = fill; return t; };
let trendTab = null;

function niceRange(min, max) {
  if (!(max > min)) { const v = max || 1; return { lo: Math.min(0, v), hi: Math.max(0, v) || 1, ticks: [Math.min(0, v), Math.max(0, v) || 1] }; }
  const raw = (max - min) / 4, pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((x) => x >= raw); // no 2.5: compact labels would round $2,250 to "$2.3K"
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step, ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

const legend = (items) => h("div", { class: "legend" }, items.map((x) => h("span", {}, h("i", { class: x.line ? "ln" : "", style: `background:${x.color}` }), x.label)));
const delta = (pct, what) => (pct == null ? what : `${pct >= 0 ? "▲" : "▼"} ${Math.abs(pct)}% ${what}`);
const tile = (label, value, sub, onclick) => h(onclick ? "button" : "div", { class: "tile", type: onclick ? "button" : null, onclick },
  h("div", { class: "label" }, label), h("div", { class: "value" }, value), sub ? h("div", { class: "sub" }, sub) : null);
const titleCase = (x) => x.replace(/(^|[\s_-])([a-z])/g, (m, a, b) => (a === "_" || a === "-" ? " " : a) + b.toUpperCase());

/** Month columns, one or two series side by side (bars <= 24px, 2px gap between them, 4px rounded tops, flat on the baseline). */
function columnChart(rows, series, { cur, aria, tipRows, axis = (v) => moneyCompact(v, cur), integer = false, W = 600 }) {
  const H = 262, m = { l: 52, r: 8, t: 24, b: 42 }, pw = W - m.l - m.r, ph = H - m.t - m.b;
  const max = Math.max(0, ...rows.flatMap((r) => series.map((sr) => r[sr.key] ?? 0)));
  const { top, ticks } = niceScale(integer ? Math.max(4, max) : max); // counts: whole-number ticks
  const slot = pw / rows.length, n = series.length, gap = 2;
  const bw = Math.min(24, (slot * 0.72 - gap * (n - 1)) / n), groupW = bw * n + gap * (n - 1);
  const yOf = (v) => m.t + ph - (v / top) * ph, base = m.t + ph;
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": aria });
  for (const t of ticks) {
    const l = s("line", { x1: m.l, x2: W - m.r, y1: yOf(t), y2: yOf(t) });
    l.style.stroke = t === 0 ? "var(--axis)" : "var(--grid)"; l.style.strokeWidth = "1";
    svg.append(l, svgText(m.l - 8, yOf(t) + 4, axis(t), "end", "var(--muted)"));
  }
  const peaks = series.map((sr) => rows.reduce((a, r, i) => ((r[sr.key] ?? 0) > (rows[a][sr.key] ?? 0) ? i : a), 0));
  const step = Math.max(rows.length > 24 ? 3 : rows.length > 12 ? 2 : 1, Math.ceil(34 / slot));
  rows.forEach((r, i) => {
    const cx = m.l + slot * i + slot / 2, x0 = cx - groupW / 2, bars = [];
    series.forEach((sr, k) => {
      const v = r[sr.key] ?? 0, xa = x0 + k * (bw + gap), xb = xa + bw, y = yOf(v);
      if (v > 0) {
        const rad = Math.min(4, (base - y) / 2);
        const bar = s("path", { d: `M${xa},${base} V${y + rad} Q${xa},${y} ${xa + rad},${y} H${xb - rad} Q${xb},${y} ${xb},${y + rad} V${base} Z` });
        bar.style.fill = sr.color; bars.push(bar); svg.append(bar);
        if (i === peaks[k] && n <= 2) { // label the extreme of each series, pushed outward so two labels never collide
          const anchor = n === 1 ? "middle" : k === 0 ? "end" : "start", lx = n === 1 ? cx : k === 0 ? xb : xa;
          svg.append(svgText(lx, y - 6, axis(v), anchor, "var(--ink2)"));
        }
      }
    });
    if (i % step === 0) {
      svg.append(svgText(cx, H - 22, monthLabel(r.month), "middle", "var(--muted)"));
      if (i === 0 || r.month.endsWith("-01")) svg.append(svgText(cx, H - 8, r.month.slice(0, 4), "middle", "var(--muted)"));
    }
    const rowsTip = tipRows(r);
    const hit = s("rect", { class: "hit", x: m.l + slot * i, y: m.t, width: slot, height: ph + 2, tabindex: "0", role: "img", "aria-label": `${monthLong(r.month)}: ${rowsTip.map((x) => `${x.label} ${x.value}`).join(", ")}` });
    const on = () => { bars.forEach((b) => (b.style.opacity = ".78")); showTipRows(hit, monthLong(r.month), rowsTip); };
    const off = () => { bars.forEach((b) => (b.style.opacity = "")); hideTip(); };
    hit.addEventListener("pointerenter", on); hit.addEventListener("pointerleave", off); hit.addEventListener("focus", on); hit.addEventListener("blur", off);
    svg.append(hit);
  });
  return svg;
}

/** One line per account over the window. A hairline follows the pointer to the nearest month; gaps in the data stay gaps. */
function balanceChart(bal, months, cur, { fmt = (v) => money(v, cur), axis = (v) => moneyCompact(v, cur), empty = "no statement", aria, W = 600, directLabels = true } = {}) {
  const H = 262, m = { l: 56, r: 14, t: 24, b: 42 }, pw = W - m.l - m.r, ph = H - m.t - m.b;
  const vals = bal.series.flatMap((sr) => sr.points.filter((v) => v != null));
  const { lo, hi, ticks } = niceRange(Math.min(...vals), Math.max(...vals));
  const slot = pw / months.length, xOf = (i) => m.l + slot * i + slot / 2, yOf = (v) => m.t + ph - ((v - lo) / (hi - lo)) * ph;
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": aria ?? `Balance by month for ${bal.series.map((x) => x.label).join(", ")}. A table view is available.` });
  for (const t of ticks) {
    const l = s("line", { x1: m.l, x2: W - m.r, y1: yOf(t), y2: yOf(t) });
    l.style.stroke = t === 0 ? "var(--axis)" : "var(--grid)"; l.style.strokeWidth = "1";
    svg.append(l, svgText(m.l - 8, yOf(t) + 4, axis(t), "end", "var(--muted)"));
  }
  const step = Math.max(months.length > 24 ? 3 : months.length > 12 ? 2 : 1, Math.ceil(34 / slot));
  months.forEach((mo, i) => {
    if (i % step) return;
    svg.append(svgText(xOf(i), H - 22, monthLabel(mo), "middle", "var(--muted)"));
    if (i === 0 || mo.endsWith("-01")) svg.append(svgText(xOf(i), H - 8, mo.slice(0, 4), "middle", "var(--muted)"));
  });
  const cross = s("line", { y1: m.t, y2: m.t + ph }); cross.style.stroke = "var(--axis)"; cross.style.strokeWidth = "1"; cross.setAttribute("visibility", "hidden");
  svg.append(cross);
  const placed = [];
  for (const sr of bal.series) {
    const color = SERIES[sr.color % SERIES.length];
    let d = "", pen = false, lastI = -1;
    sr.points.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? "L" : "M"}${xOf(i)},${yOf(v)} `; pen = true; lastI = i;
    });
    const path = s("path", { d, fill: "none", "stroke-width": "2", "stroke-linejoin": "round", "stroke-linecap": "round" });
    path.style.stroke = color; svg.append(path);
    sr.points.forEach((v, i) => { // 8px dots with a 2px surface ring: a lone month still shows
      if (v == null) return;
      const dot = s("circle", { cx: xOf(i), cy: yOf(v), r: 4, "stroke-width": "2" });
      dot.style.fill = color; dot.style.stroke = "var(--surface)"; svg.append(dot);
    });
    if (lastI >= 0 && directLabels) { // direct label above the last point, right-aligned; skipped if it would sit on another label (legend + tooltip still carry identity)
      const y = yOf(sr.points[lastI]) - 10, x = xOf(lastI);
      if (!placed.some((p) => Math.abs(p - y) < 14)) { placed.push(y); svg.append(svgText(x, y, sr.label, "end", "var(--ink2)")); }
    }
  }
  months.forEach((mo, i) => {
    const hit = s("rect", { class: "hit", x: m.l + slot * i, y: m.t, width: slot, height: ph + 2, tabindex: "0", role: "img" });
    const rows = bal.series.map((sr) => ({ color: SERIES[sr.color % SERIES.length], label: sr.label, value: sr.points[i] == null ? empty : fmt(sr.points[i]) }));
    hit.setAttribute("aria-label", `${monthLong(mo)}: ${rows.map((r) => `${r.label} ${r.value}`).join(", ")}`);
    const on = () => { cross.setAttribute("x1", xOf(i)); cross.setAttribute("x2", xOf(i)); cross.setAttribute("visibility", "visible"); showTipRows(hit, monthLong(mo), rows); };
    const off = () => { cross.setAttribute("visibility", "hidden"); hideTip(); };
    hit.addEventListener("pointerenter", on); hit.addEventListener("pointerleave", off); hit.addEventListener("focus", on); hit.addEventListener("blur", off);
    svg.append(hit);
  });
  return svg;
}

const table = (head, rows, numFrom = 1) => h("table", { class: "t" },
  h("thead", {}, h("tr", {}, head.map((x, i) => h("th", { class: i >= numFrom ? "num" : "" }, x)))),
  h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c, i) => h("td", { class: i >= numFrom ? "num" : "" }, c))))));

function statementsView(t, cur) {
  const k = t.kpis, parts = [];
  parts.push(h("div", { class: "tiles" },
    tile("Money in, per month", money(k.avg_in ?? 0, cur), `average of ${plural(k.months_with_data, "month")} with statements`),
    tile("Money out, per month", money(k.avg_out ?? 0, cur), k.outflow_change_pct == null ? null : delta(k.outflow_change_pct, `in ${monthLong(k.latest_month)} vs the month before`)),
    tile("Net, per month", money(k.avg_net ?? 0, cur), k.savings_rate == null ? null : `${k.savings_rate >= 0 ? "saved" : "overspent"} ${Math.abs(k.savings_rate)}% of income`),
    tile(k.latest_month ? `Net in ${monthLabel(k.latest_month, true)}` : "Latest net", k.latest_net == null ? "—" : money(k.latest_net, cur))));
  const notes = [];
  for (const g of t.gaps) notes.push(`No statement for ${g.months.map((m) => monthLabel(m, true)).join(", ")} (${g.account}); those months are blank below.`);
  if (t.overlapping_transactions_ignored) notes.push(`${plural(t.overlapping_transactions_ignored, "transaction")} appeared in two overlapping statements and counted once.`);
  notes.push("Transfers between your own accounts count as money out of one and in to the other.");
  parts.push(h("ul", { class: "notes" }, notes.map((x) => h("li", {}, x))));

  const months = t.monthly.map((r) => r.month);
  const flowSeries = [{ key: "inflow", label: "Money in", color: SERIES[0] }, { key: "outflow", label: "Money out", color: SERIES[1] }];
  const flow = chartCard("Money in and out", `${cur} · ${plural(t.count, "statement")}`,
    h("div", {}, legend(flowSeries.map((x) => ({ label: x.label, color: x.color }))),
      columnChart(t.monthly, flowSeries, { cur, aria: `Money in and out by month, ${months.length} months. A table view is available.`,
        tipRows: (r) => [{ color: SERIES[0], label: "in", value: money(r.inflow, cur) }, { color: SERIES[1], label: "out", value: money(r.outflow, cur) }, { label: `net · ${plural(r.count, "transaction")}`, value: money(r.net, cur) }] })),
    table(["Month", "In", "Out", "Net", "Transactions"], t.monthly.map((r) => [monthLong(r.month), money(r.inflow, cur), money(r.outflow, cur), money(r.net, cur), String(r.count)])));
  const bal = t.balances.series.length
    ? chartCard("Balance at month end", t.balances.hidden ? `${t.balances.series.length} of ${t.balances.series.length + t.balances.hidden} accounts` : cur,
      h("div", {}, t.balances.series.length > 1 ? legend(t.balances.series.map((x) => ({ label: x.label, color: SERIES[x.color % SERIES.length], line: true }))) : null, balanceChart(t.balances, months, cur)),
      table(["Month", ...t.balances.series.map((x) => x.label)], months.map((mo, i) => [monthLong(mo), ...t.balances.series.map((x) => (x.points[i] == null ? "—" : money(x.points[i], cur)))])))
    : null;
  parts.push(h("div", { class: "grid cols-2", style: "margin-top:1rem" }, flow, bal));

  const ranked = (title, list, total) => list.length ? chartCard(title, `${plural(total ?? list.length, "payee")}`,
    rankedBars(list, { name: (x) => x.payee, value: (x) => x.total, text: (x) => money(x.total, cur), tipLabel: (x) => `${plural(x.count, "transaction")} · ${plural(x.months, "month")}${x.last_date ? ` · last ${x.last_date}` : ""}` }),
    table(["Payee", "Transactions", "Total"], list.map((x) => [x.payee, String(x.count), money(x.total, cur)]))) : null;
  parts.push(h("div", { class: "grid cols-2", style: "margin-top:1rem" },
    ranked("Where the money goes", t.payees, t.payee_count), ranked("Where it comes from", t.sources)));
  if (t.recurring.length) {
    parts.push(h("div", { class: "card", style: "margin-top:1rem" }, h("h2", {}, "Recurring charges"),
      h("div", { class: "meta", style: "margin-bottom:.4rem" }, "Paid in 3 or more months, about once a month, at a steady amount. Grouped by the name printed on the statement."),
      table(["Payee", "Typical amount", "Months seen", "Last paid"], t.recurring.map((x) => [x.payee, money(x.typical, cur), String(x.months), x.last_date || "—"]))));
  }
  return parts;
}

function receiptsView(t, cur) {
  const k = t.kpis, parts = [];
  parts.push(h("div", { class: "tiles" },
    tile("Spent this month", money(k.this_month, cur), delta(k.change_vs_last_month, "vs last month")),
    tile("Average receipt", k.average_receipt == null ? "—" : money(k.average_receipt, cur), `${plural(t.in_window, "receipt")} in this window`),
    tile("Receipts", String(t.in_window), `${money(k.total, cur)} in total`),
    k.largest ? tile("Largest receipt", money(k.largest.total, cur), `${k.largest.vendor || "Unknown"} · ${k.largest.date}`, () => openDoc(k.largest.id)) : tile("Largest receipt", "—")));
  const monthly = chartCard("Receipts by month", `${cur} · ${plural(t.count, "receipt")}`,
    columnChart(t.monthly, [{ key: "total", label: "Spent", color: SERIES[0] }], { cur, aria: `Receipt spend by month, ${t.monthly.length} months. A table view is available.`,
      tipRows: (r) => [{ color: SERIES[0], label: "spent", value: money(r.total, cur) }, { label: plural(r.count, "receipt"), value: r.average == null ? "" : `avg ${money(r.average, cur)}` }] }),
    table(["Month", "Spent", "Receipts", "Average"], t.monthly.map((r) => [monthLong(r.month), money(r.total, cur), String(r.count), r.average == null ? "—" : money(r.average, cur)])));
  const cats = t.categories.length
    ? chartCard("By category", `${plural(t.itemised_receipts, "itemised receipt")}`,
      rankedBars(t.categories, { name: (x) => titleCase(x.category), value: (x) => x.total, text: (x) => money(x.total, cur),
        tipLabel: (x) => [plural(x.count, "item"), x.change_pct == null ? null : delta(x.change_pct, `last ${t.window_half} full months vs the ${t.window_half} before`)].filter(Boolean).join(" · ") }),
      table(["Category", "Items", "Total", "Recent change"], t.categories.map((x) => [titleCase(x.category), String(x.count), money(x.total, cur), x.change_pct == null ? "—" : `${x.change_pct >= 0 ? "+" : ""}${x.change_pct}%`])))
    : h("div", { class: "card" }, h("h2", {}, "By category"), h("div", { class: "meta" }, t.itemised_receipts ? "The itemised lines on these receipts carry no categories." : "None of these receipts has itemised lines, so there is nothing to categorise."));
  parts.push(h("div", { class: "grid cols-2", style: "margin-top:1rem" }, monthly, cats));
  const half = t.window_half;
  parts.push(h("div", { class: "card", style: "margin-top:1rem" }, h("h2", {}, "Merchants"),
    h("div", { class: "meta", style: "margin-bottom:.4rem" }, `${t.merchant_count > t.merchants.length ? `Top ${t.merchants.length} of ${t.merchant_count}` : plural(t.merchant_count, "merchant")}${half ? ` · change compares the last ${half} full months with the ${half} before` : ""}`),
    table(["Merchant", "Receipts", "Total", "Average", "Change"], t.merchants.map((x) => [x.vendor, String(x.count), money(x.total, cur), money(x.average, cur), x.change_pct == null ? "—" : `${x.change_pct >= 0 ? "▲" : "▼"} ${Math.abs(x.change_pct)}%`]))));
  return parts;
}

function invoicesView(t, cur) {
  const k = t.kpis, parts = [];
  parts.push(h("div", { class: "tiles" },
    tile("Billed in this window", money(k.billed, cur), `${plural(t.in_window, "invoice")}${k.average_invoice == null ? "" : ` · average ${money(k.average_invoice, cur)}`}`),
    tile("Per month", k.avg_per_month == null ? "—" : money(k.avg_per_month, cur), "average of complete months with invoices"),
    tile("Unpaid", money(k.outstanding, cur), plural(k.outstanding_count, "invoice")),
    h("div", { class: "tile" }, h("div", { class: "label" }, "Overdue"), h("div", { class: "value" }, money(k.overdue, cur)),
      k.overdue_count ? statusChip("crit", "⚠", `${plural(k.overdue_count, "invoice")} past due`) : h("div", { class: "sub" }, "nothing past due"))));
  parts.push(h("ul", { class: "notes" }, h("li", {}, "Invoices are placed by their issue date. Unpaid and overdue cover every invoice in this currency, not only this window. Mark an invoice paid from the Dashboard or the document itself.")));
  const ser = [{ key: "paid", label: "Paid", color: SERIES[0] }, { key: "unpaid", label: "Unpaid", color: SERIES[1] }];
  const monthly = chartCard("Invoices by month", `${cur} · ${plural(t.count, "invoice")}`,
    h("div", {}, legend(ser.map((x) => ({ label: x.label, color: x.color }))),
      columnChart(t.monthly, ser, { cur, aria: `Invoice amounts by month, paid and unpaid. A table view is available.`,
        tipRows: (r) => [{ color: SERIES[0], label: "paid", value: money(r.paid, cur) }, { color: SERIES[1], label: "unpaid", value: money(r.unpaid, cur) }, { label: plural(r.count, "invoice"), value: money(r.total, cur) }] })),
    table(["Month", "Paid", "Unpaid", "Total", "Invoices"], t.monthly.map((r) => [monthLong(r.month), money(r.paid, cur), money(r.unpaid, cur), money(r.total, cur), String(r.count)])));
  const vend = t.vendors.length ? chartCard("Who bills you", t.vendor_count > t.vendors.length ? `top ${t.vendors.length} of ${t.vendor_count}` : plural(t.vendor_count, "vendor"),
    rankedBars(t.vendors, { name: (v) => v.vendor, value: (v) => v.total, text: (v) => money(v.total, cur), tipLabel: (v) => `${plural(v.count, "invoice")} · average ${money(v.average, cur)}${v.last_date ? ` · last ${v.last_date}` : ""}` }),
    table(["Vendor", "Invoices", "Average", "Total"], t.vendors.map((v) => [v.vendor, String(v.count), money(v.average, cur), money(v.total, cur)]))) : null;
  parts.push(h("div", { class: "grid cols-2", style: "margin-top:1rem" }, monthly, vend));
  return parts;
}

const MONEYISH = /(amount|total|balance|price|cost|fee|tax|payment|charge|subtotal|credit|debit|paid|due|premium|deductible|salary|wage|income|refund|interest)/i;
const fieldLabel = (path) => {
  const parts = path.split(".");
  const last = titleCase(parts.pop().replace(/_/g, " ").toLowerCase());
  return parts.length ? `${last} · ${parts.map((p) => p.replace(/_/g, " ")).join(" › ")}` : last;
};
// A level (a balance, a meter reading, a rate) is followed by its latest value; a flow (an amount) is summed.
const LEVELISH = /(balance|reading|rate|price|percent|apr|apy|score|level|count|quantity)/i;

const TREND_TABS = [["build", "Any data"], ["statements", "Statements"], ["receipts", "Receipts"], ["invoices", "Invoices"], ["compare", "Compare tags"]];
trendTab = pref.get("trendTab", null);
function renderTrends(d) {
  const root = $("trends"), tr = d.trends, cur = d.currency;
  const has = { build: true, statements: !!tr.statements, receipts: !!tr.receipts, invoices: !!tr.invoices, compare: (d.tags ?? []).length > 0 };
  if (!trendTab || !has[trendTab]) trendTab = "build";
  // "Any data" has its own range and filters; the window / currency / tag row above is for the money views
  if (currentTab === "trends") $("filters").hidden = trendTab === "build";
  if (trendTab !== "build" && !d.totals.documents) {
    root.replaceChildren(h("div", { class: "card empty" }, h("p", {}, d.tag_filter?.tags.length ? "No documents carry the selected tags." : "Nothing here yet."),
      h("p", {}, "Trends are built from your documents. Add some in the ", h("button", { class: "link", onclick: () => showTab("documents") }, "Library"), " tab.")));
    return;
  }
  const tabs = h("div", { class: "tabs2 subtabs" }, TREND_TABS.map(([k, label]) => {
    const b = h("button", { type: "button", class: k === trendTab ? "active" : "", disabled: !has[k], title: has[k] ? null : k === "compare" ? "Tag documents first (e.g. one tag per bank account)" : `No ${label.toLowerCase()} with ${k === "statements" ? "transactions" : "a total"} in ${cur === "UNK" || !cur ? "this selection" : cur}` }, label);
    b.onclick = () => { trendTab = k; pref.set("trendTab", k); renderTrends(d); };
    return b;
  }));
  const view = trendTab === "statements" ? statementsView(tr.statements, cur) : trendTab === "receipts" ? receiptsView(tr.receipts, cur)
    : trendTab === "invoices" ? invoicesView(tr.invoices, cur) : trendTab === "compare" ? compareView(d) : [trendsBuilder()];
  fill(root, tabs, ...view);
}

// ======================================================================= SCHEMAS (document types)
// A visual builder over the same JSON definition the server stores. Built-in types are read-only (clone one to change it).
// The JSON view shows exactly what is saved; anything the builder has no control for is kept as it is.
let draft = null, editorMode = "builder", schemaMsg = { text: "", cls: "meta" };

async function loadSchemas() {
  schemas = await api("api/schemas?with=usage");
  const fill = (sel, first, list = schemas) => {
    const prev = sel.value;
    sel.replaceChildren(...first, ...list.map((x) => new Option(x.name + (x.builtin ? "" : " (custom)"), x.id)));
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  };
  fill($("schemaSel"), [new Option("Auto-detect", "auto")], schemas.filter((x) => !x.manual));
  fill($("libType"), [new Option("All types", "")]);
  renderSchemaList();
  if (!draft && schemas.length) openSchema((schemas.find((x) => !x.builtin) ?? schemas[0]).id);
}

const confirmDiscard = async () => !draft?.dirty || await ask("Discard your unsaved changes to this document type?");

function renderSchemaList() {
  const box = $("schemaList");
  const btn = (x) => {
    const count = x.documents ? `${x.documents}${x.stale ? ` · ${x.stale} to re-read` : ""}` : x.builtin ? "" : "no documents";
    const b = h("button", { type: "button", class: draft && !draft.isNew && draft.id === x.id ? "active" : "", title: x.stale ? `${x.stale} of its documents were read with an older version of its fields` : null }, h("span", {}, x.name), h("span", { class: "meta" }, count));
    b.onclick = async () => { if (await confirmDiscard()) openSchema(x.id); };
    return b;
  };
  const mine = schemas.filter((x) => !x.builtin), built = schemas.filter((x) => x.builtin);
  fill(box,
    h("div", { class: "grp" }, "Your types"),
    ...(mine.length ? mine.map(btn) : [h("div", { class: "meta", style: "padding:0 .6rem" }, "None yet. Create one, or let AI suggest one from a sample document.")]),
    draft?.isNew ? h("button", { type: "button", class: "active" }, h("span", {}, draft.name || "New type"), h("span", { class: "meta" }, "unsaved")) : null,
    h("div", { class: "grp" }, "Built-in"), ...built.map(btn));
}

/** Each field remembers the name it was saved under, so a rename can take the values already read along with it. */
function stampNames(fields) { for (const f of fields) { f._was = f.key; if (f.fields) stampNames(f.fields); } }
/**
 * What the server should move in the documents already read (see lib/retype.js): fields that were renamed since the
 * type was loaded, and labels from "Other details" that were made into fields here.
 */
function draftRenames(fields, now = [], inTable = null) {
  const out = [];
  for (const f of fields) {
    if (!f.key) continue;
    for (const from of f._takes ?? []) out.push({ from, to: [...now, f.key] }); // promoted from a free-form map
    if (inTable) { if (f._was && f._was !== f.key) out.push({ table: inTable, from: f._was, to: f.key }); continue; }
    const before = f._was ? [...now, f._was] : null, after = [...now, f.key];
    if (f._was && f._was !== f.key) out.push({ from: before, to: after });
    if (f.type === "group") out.push(...draftRenames(f.fields ?? [], after));
    else if (f.type === "table") out.push(...draftRenames(f.fields ?? [], after, after));
  }
  return out;
}
/** A field at `path` got a new name, or (to = null) was removed: the dashboard mapping and the windowing follow. */
function repointMapping(path, to) {
  if (!draft || !path) return;
  for (const [k, v] of Object.entries(draft.core ?? {})) {
    if (k === "kind" || typeof v !== "string") continue;
    if (v === path || v.startsWith(`${path}.`)) { if (to) draft.core[k] = to + v.slice(path.length); else delete draft.core[k]; }
  }
  if (draft.chunk && draft.chunk.array === path) { if (to && !to.includes(".")) draft.chunk = { ...draft.chunk, array: to }; else draft.chunk = null; }
}

function fromDef(def, { isNew = false, builtin = false } = {}) {
  const conv = tryFields(def.schema ?? { type: "object", properties: {} }) ?? { fields: [], extra: undefined };
  if (!isNew) stampNames(conv.fields);
  return {
    id: def.id ?? "", name: def.name ?? "", description: def.description ?? "", instructions: def.instructions ?? "",
    keywords: [...(def.keywords ?? [])], core: def.core ? { ...def.core } : null, chunk: def.chunk ?? null,
    fields: conv.fields, rootExtra: conv.extra, isNew, builtin, dirty: isNew, idTouched: !isNew,
  };
}
function toDef(d) {
  const def = { id: d.id, name: d.name.trim(), description: d.description.trim(), instructions: d.instructions.trim() };
  if (d.keywords.length) def.keywords = d.keywords;
  const core = Object.fromEntries(Object.entries(d.core ?? {}).filter(([, v]) => v));
  if (Object.keys(core).some((k) => k !== "kind") || (core.kind && core.kind !== "document") || d.core) def.core = { kind: "document", ...core };
  if (d.chunk || d.chunk === false) def.chunk = d.chunk;
  def.schema = fieldsToSchema(d.fields, d.rootExtra);
  return def;
}
function openSchema(id) {
  const x = schemas.find((v) => v.id === id);
  if (!x) return;
  draft = fromDef(x, { builtin: x.builtin });
  editorMode = "builder"; schemaMsg = { text: "", cls: "meta" };
  renderEditor(); renderSchemaList();
}
function uniqueId(base) {
  let id = slugKey(base).replace(/_/g, "-").slice(0, 50) || "my-type", n = 2;
  const root = id;
  while (schemas.some((x) => x.id === id) || id === "auto") id = `${root}-${n++}`;
  return id;
}
function newDraft(def, msg) {
  suggestionNotes = []; advice = null;
  draft = fromDef(def, { isNew: true });
  editorMode = "builder"; schemaMsg = msg ? { text: msg, cls: "meta" } : { text: "", cls: "meta" };
  renderEditor(); renderSchemaList();
}
$("newSchema").onclick = async () => {
  if (!(await confirmDiscard())) return;
  showTab("schemas");
  newDraft({ id: "", name: "", description: "", instructions: "", core: { kind: "document", title: "title", date: "date" },
    schema: { type: "object", properties: { title: { type: "string", description: "The document's heading or subject." }, date: { type: "string", format: "date", description: "The date the document is dated." } } } });
};
const markDirty = () => { if (draft && !draft.dirty) { draft.dirty = true; renderSchemaList(); } queueAdvice(); };
// leaving the page with a type half-edited: the browser asks first
window.addEventListener("beforeunload", (e) => { if (draft?.dirty && !draft.builtin) { e.preventDefault(); e.returnValue = ""; } });

const KINDS = [["document", "Other document"], ["receipt", "Receipt (already paid)"], ["payable", "Bill or invoice (to pay)"], ["statement", "Account statement"]];
const KIND_HINT = {
  document: "Counted on the dashboard; chart any of its fields over time under Trends › Any data.",
  receipt: "Also adds to Spend (needs a total) and Trends › Receipts.",
  payable: "Also adds to Spend and Payments (needs a total; a due date enables overdue alerts) and Trends › Invoices.",
  statement: "Also shows in Latest statement balances (needs an ending balance).",
};
const MAP_KEYS = [
  ["vendor", "Vendor / issuer", ["text"]], ["date", "Main date", ["date"]], ["total", "Total amount", ["number", "integer"]],
  ["currency", "Currency code", ["text"]], ["number", "Document number", ["text", "integer"]], ["due_date", "Due date", ["date"]],
  ["period_start", "Period start", ["date"]], ["period_end", "Period end", ["date"]], ["ending_balance", "Ending balance", ["number", "integer"]], ["title", "Title", ["text"]],
];

/** `prefix`: the dotted path of the group this list is in ("" at the top; null inside a table, where nothing can be mapped). */
function fieldRow(list, i, depth, ro, prefix = "") {
  const f = list[i];
  const rerender = () => { markDirty(); renderEditor(); };
  const name = h("input", { value: f.key, placeholder: depth ? "column_name" : "field_name", "aria-label": "Field name", spellcheck: "false", autocapitalize: "none" });
  let before = f.key; // as it was when typing started: what the dashboard mapping may still point at
  name.oninput = () => { f.key = name.value.trim(); markDirty(); };
  name.onchange = () => {
    if (f.key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(f.key)) { f.key = slugKey(f.key); name.value = f.key; }
    if (prefix !== null && before && f.key && before !== f.key) repointMapping(prefix + before, prefix + f.key); // the mapping follows the name
    before = f.key;
    renderMapping();
  };
  const types = FIELD_TYPES.filter((t) => t !== "raw" || f.type === "raw").filter((t) => depth < 3 || !["table", "group"].includes(t));
  const type = h("select", { "aria-label": "Field type" }, ...types.map((t) => new Option(TYPE_LABELS[t], t)));
  type.value = f.type;
  type.onchange = () => {
    f.type = type.value;
    if ((f.type === "table" || f.type === "group") && !f.fields?.length) f.fields = [{ key: "", type: "text", description: "", required: false, _new: true }];
    if (f.type === "list" || f.type === "map") f.item ??= "text";
    if (f.type !== "text") delete f.choices;
    delete f.raw;
    rerender();
  };
  const desc = h("input", { value: f.description ?? "", placeholder: "What it holds (helps the AI read it)", "aria-label": "Description" });
  desc.oninput = () => { f.description = desc.value; if (f.type === "raw" && f.raw) f.raw.description = desc.value || undefined; markDirty(); };
  const req = h("input", { type: "checkbox", checked: f.required, "aria-label": "Required" });
  req.onchange = () => { f.required = req.checked; markDirty(); };
  const move = (d) => { const j = i + d; [list[i], list[j]] = [list[j], list[i]]; rerender(); };
  const tools = h("span", { class: "tools" },
    f.type === "text" && !f.choices && !f._choices ? h("button", { type: "button", title: "Limit to a list of allowed values", "aria-label": "Allowed values", onclick: () => { f._choices = true; renderEditor(); } }, "≔") : null,
    h("button", { type: "button", title: "Move up", "aria-label": "Move up", disabled: i === 0, onclick: () => move(-1) }, "↑"),
    h("button", { type: "button", title: "Move down", "aria-label": "Move down", disabled: i === list.length - 1, onclick: () => move(1) }, "↓"),
    h("button", { type: "button", title: "Remove", "aria-label": `Remove ${f.key || "field"}`, onclick: () => { list.splice(i, 1); if (prefix !== null && f.key) repointMapping(prefix + f.key, null); rerender(); } }, "✕"));
  const row = h("div", { class: "frow" }, name, type, desc, h("label", { class: "req" }, req, "required"), ro ? h("span") : tools);

  if (f.type === "text" && (f.choices?.length || f._choices)) {
    const ch = h("input", { value: (f.choices ?? []).join(", "), placeholder: "optional: allowed values, comma-separated", "aria-label": "Allowed values" });
    ch.onchange = () => { const v = ch.value.split(",").map((x) => x.trim()).filter(Boolean); if (v.length) f.choices = v; else delete f.choices; markDirty(); };
    row.append(h("div", { class: "more" }, h("span", {}, "Allowed values"), ch));
  } else if (f.type === "list" || f.type === "map") {
    const it = h("select", { "aria-label": "Value type" }, ...PRIMITIVE_TYPES.map((t) => new Option(TYPE_LABELS[t], t)));
    it.value = f.item ?? "text";
    it.onchange = () => { f.item = it.value; markDirty(); };
    row.append(h("div", { class: "more" }, h("span", {}, f.type === "list" ? "Each value is" : "Each detail is"), it));
  } else if (f.type === "table" || f.type === "group") {
    row.append(fieldsEditor(f.fields, depth + 1, ro, f.type === "table" ? "+ Add column" : "+ Add field to group", f.type === "table" || prefix === null ? null : `${prefix}${f.key}.`));
  } else if (f.type === "raw") {
    const ta = h("textarea", { rows: 4, spellcheck: "false", "aria-label": "JSON Schema for this field" });
    ta.value = JSON.stringify(f.raw, null, 2);
    ta.onchange = () => { try { f.raw = JSON.parse(ta.value); ta.style.borderColor = ""; markDirty(); } catch { ta.style.borderColor = "var(--critical)"; } };
    row.append(h("div", { class: "more" }, "This field uses JSON Schema the builder can't show; edit it directly."), ta);
  }
  if (f._new) { delete f._new; setTimeout(() => name.focus()); }
  return row;
}
function fieldsEditor(list, depth, ro, addLabel, prefix = "") {
  const wrap = h("div", { class: depth ? "nested" : "fields" });
  list.forEach((_, i) => wrap.append(fieldRow(list, i, depth, ro, prefix)));
  if (!ro) wrap.append(h("div", {}, h("button", { class: "btn sm", type: "button", onclick: () => { list.push({ key: "", type: "text", description: "", required: false, _new: true }); markDirty(); renderEditor(); } }, addLabel)));
  return wrap;
}

let mappingBox = null;
function renderMapping() {
  if (!mappingBox || !draft) return;
  const ro = draft.builtin;
  draft.core ??= { kind: "document" };
  const paths = scalarPaths(draft.fields);
  const kind = h("select", { "aria-label": "What kind of document" }, ...KINDS.map(([v, l]) => new Option(l, v)));
  kind.value = draft.core.kind ?? "document";
  const hint = h("div", { class: "meta" }, KIND_HINT[kind.value]);
  kind.onchange = () => { draft.core.kind = kind.value; hint.textContent = KIND_HINT[kind.value]; markDirty(); };
  const rows = MAP_KEYS.map(([k, label, okTypes]) => {
    const opts = paths.filter((p) => okTypes.includes(p.type));
    const sel = h("select", { "aria-label": label }, new Option("— none —", ""), ...opts.map((p) => new Option(p.path, p.path)));
    const cur = draft.core[k];
    if (cur && !opts.some((p) => p.path === cur)) sel.append(new Option(`${cur} (no such ${okTypes.join("/")} field)`, cur));
    sel.value = cur ?? "";
    sel.onchange = () => { if (sel.value) draft.core[k] = sel.value; else delete draft.core[k]; markDirty(); };
    return [h("label", {}, label), sel];
  });
  mappingBox.replaceChildren(h("div", { class: "form2" }, h("label", {}, "This is a"), h("div", {}, kind, hint), ...rows.flat()));
  if (ro) mappingBox.querySelectorAll("select").forEach((x) => (x.disabled = true));
}

function renderEditor() {
  const box = $("schemaEditor");
  if (!draft) { box.replaceChildren(); return; }
  const d = draft, ro = d.builtin;
  const msg = h("span", { class: schemaMsg.cls, role: "status", "data-msg": "schema" }, schemaMsg.text);
  const modeTabs = h("div", { class: "tabs2" }, ["builder", "json"].map((m) => {
    const b = h("button", { type: "button", class: editorMode === m ? "active" : "" }, m === "builder" ? "Builder" : "JSON");
    b.onclick = () => switchMode(m);
    return b;
  }));
  const head = h("div", { class: "row", style: "margin-bottom:.5rem" }, h("h2", { class: "grow", style: "margin:0" }, d.name || (d.isNew ? "New document type" : d.id), ro ? h("span", { class: "tag", style: "margin-left:.5rem" }, "built-in · read-only") : null), modeTabs);
  const clone = h("button", { class: "btn", type: "button", onclick: async () => {
    if (!(await confirmDiscard())) return;
    const def = toDef(d);
    newDraft({ ...def, id: uniqueId(`${d.id}-copy`), name: `${d.name} (copy)` }, "A copy: change what you need, then Save.");
  } }, ro ? "Clone to customize" : "Clone");
  const save = h("button", { class: "btn primary", type: "button", onclick: saveDraft }, "Save");
  const del = h("button", { class: "btn", type: "button", onclick: deleteDraft }, "Delete");
  const tryIt = h("button", { class: "btn", type: "button", title: "Read one document with this type as it stands here, without saving anything", onclick: openTryType }, "Try it on a document");
  const footer = h("div", { class: "row", style: "margin-top:1rem;flex-wrap:wrap" }, ro ? null : save, tryIt, d.isNew ? null : clone, ro || d.isNew ? null : del, msg);

  if (editorMode === "json") {
    const ta = h("textarea", { id: "schemaJson", rows: 26, spellcheck: "false", readonly: ro, "aria-label": "Schema JSON" });
    ta.value = JSON.stringify(toDef(d), null, 2);
    ta.oninput = markDirty;
    box.replaceChildren(head, h("p", { class: "meta" }, "Exactly what is saved. ", h("code", {}, "schema"), " is JSON Schema; ", h("code", {}, "core"), " says which fields feed the dashboard; ", h("code", {}, "keywords"), " help auto-detection."), ta, footer);
    return;
  }

  const inp = (key, attrs = {}) => {
    const e = h(attrs.rows ? "textarea" : "input", { value: attrs.rows ? null : d[key], ...attrs });
    if (attrs.rows) e.value = d[key];
    e.oninput = () => {
      d[key] = e.value; markDirty();
      if (key === "name" && d.isNew && !d.idTouched) { d.id = uniqueId(e.value || "my-type"); idInput.value = d.id; }
      if (key === "name") box.querySelector("h2").firstChild.textContent = e.value || "New document type";
    };
    return e;
  };
  const idInput = h("input", { value: d.id, disabled: !d.isNew, spellcheck: "false", "aria-label": "Id" });
  idInput.oninput = () => { d.id = idInput.value.trim(); d.idTouched = true; markDirty(); };
  const kw = h("input", { value: d.keywords.join(", "), placeholder: "words printed on these documents, comma-separated", "aria-label": "Keywords" });
  kw.oninput = () => { d.keywords = kw.value.split(",").map((x) => x.trim()).filter(Boolean); markDirty(); };
  const about = h("div", { class: "form2" },
    h("label", {}, "Name"), inp("name", { placeholder: "e.g. Electric bill", "aria-label": "Name" }),
    h("label", {}, "Id"), h("div", {}, idInput, h("div", { class: "meta" }, d.isNew ? "Set from the name; it can't change after saving." : "Fixed once saved.")),
    h("label", {}, "Description"), h("div", {}, inp("description", { placeholder: "e.g. Monthly electricity bill with usage in kWh", "aria-label": "Description" }), h("div", { class: "meta" }, "Auto-detect reads this to decide whether a document is of this type.")),
    h("label", {}, "Keywords"), kw,
    h("label", {}, "Instructions"), inp("instructions", { rows: 3, placeholder: "Extra hints for the AI, e.g. how to write dates or amounts", "aria-label": "Instructions" }));
  const fieldsSet = h("fieldset", {}, h("legend", {}, "Fields"),
    h("div", { class: "meta", style: "margin-bottom:.5rem" }, "What to read from each document. Use a Table for repeating rows (line items, transactions, readings). Required fields that are missing get flagged for review."),
    fieldsEditor(d.fields, 0, ro, "+ Add field"));
  mappingBox = h("div");
  const mapSet = h("fieldset", {}, h("legend", {}, "Dashboard & trends"),
    h("div", { class: "meta", style: "margin-bottom:.5rem" }, "Which fields mean what, so these documents can join the dashboard. Any field can be charted over time under Trends › Any data either way."), mappingBox);
  const body = h("fieldset", { disabled: ro, style: "border:0;padding:0;margin:0;min-width:0" }, about, fieldsSet, mapSet);
  const banner = ro ? h("div", { class: "callout" }, "Built-in types can't be changed. ", h("button", { class: "link", type: "button", onclick: () => clone.click() }, "Clone this one"), " to make your own version.") : null;
  adviceBox = h("div", { class: "advice", "aria-live": "polite" });
  fill(box, head, banner, adviceBox, typePrefs(d), body, footer);
  renderMapping();
  renderAdvice();
  if (!advice || advice.forId !== d.id || advice.stale) queueAdvice(0);
}

// ---- how the type stands: what won't work, what could be better, and how it is doing on the documents read with it.
// Made by the server (lib/typecheck.js, lib/retype.js) from the type exactly as it is in the builder, saved or not.
let adviceBox = null, advice = null, adviceTimer = null, adviceSeq = 0;
let suggestionNotes = []; // what was repaired in the model's answer, shown with the unsaved suggestion
function queueAdvice(delay = 700) {
  if (!draft) return;
  if (advice) advice.stale = true;
  clearTimeout(adviceTimer);
  adviceTimer = setTimeout(async () => {
    if (!draft) return;
    const seq = ++adviceSeq, id = draft.id;
    let def;
    try { def = editorMode === "json" && $("schemaJson") ? JSON.parse($("schemaJson").value) : toDef(draft); } catch { return; } // JSON being typed
    try {
      const r = await post("api/schemas/review", { definition: def });
      if (seq !== adviceSeq || !draft || draft.id !== id) return;
      advice = { ...r, forId: id };
      renderAdvice();
    } catch { /* advice is a help, never in the way */ }
  }, delay);
}
function renderAdvice() {
  if (!adviceBox || !draft) return;
  const a = advice && advice.forId === draft.id ? advice : null;
  if (!a) { adviceBox.replaceChildren(); return; }
  const parts = [], ro = draft.builtin, u = a.usage;
  if (a.problem) parts.push(h("div", { class: "adv warn" }, h("span", { class: "ico", "aria-label": "Problem" }, "✕"), h("span", {}, `This can't be saved yet: ${a.problem}`)));
  // the documents read with it
  if (u?.documents) {
    const bits = [plural(u.documents, "document")];
    if (u.corrected) bits.push(`${u.corrected} corrected by hand`);
    if (u.review) bits.push(`${u.review} waiting for review`);
    const line = h("div", { class: "adv use" }, h("span", { class: "ico", "aria-hidden": "true" }, "▤"), h("span", {}, `${bits.join(" · ")}. `));
    if (u.stale && !ro) {
      const again = h("button", { class: "btn sm", type: "button" }, `Read ${u.stale === 1 ? "it" : `those ${u.stale}`} again`);
      again.onclick = () => rereadType(draft.id, again);
      line.lastChild.append(`${u.stale} ${u.stale === 1 ? "was" : "were"} read with an older version of the fields: what you changed since isn't on ${u.stale === 1 ? "it" : "them"} yet. `, again);
    }
    parts.push(line);
    if (u.often_missing?.length) parts.push(h("div", { class: "adv tip" }, h("span", { class: "ico", "aria-hidden": "true" }, "·"), h("span", {}, `Required, but often not on the document: ${u.often_missing.join(", ")}. Each time, the document goes to Review: untick “required” if they are not always printed.`)));
    if (u.never?.length) parts.push(h("div", { class: "adv tip" }, h("span", { class: "ico", "aria-hidden": "true" }, "·"), h("span", {}, `Never filled on any of the ${u.documents} documents: ${u.never.slice(0, 8).join(", ")}${u.never.length > 8 ? "…" : ""}. Remove them, or say in their description where the value is printed.`)));
    // labels that keep turning up in "Other details": worth a field of their own
    for (const x of (ro ? [] : u.extras ?? []).filter((e) => !draft.fields.some((f) => (f._takes ?? []).some((t) => t.join("\u0000") === [...e.map, e.labels[0]].join("\u0000"))))) {
      const add = h("button", { class: "btn sm", type: "button" }, "Make it a field");
      add.onclick = () => {
        let key = slugKey(x.labels[0]) || "field", n = 2;
        while (draft.fields.some((f) => f.key === key)) key = `${slugKey(x.labels[0])}_${n++}`;
        const at = draft.fields.findIndex((f) => f.type === "map");
        const field = { key, type: x.type, description: `“${x.labels[0]}” as printed on the document.`, required: false, _takes: x.labels.map((l) => [...x.map, l]), _new: true };
        draft.fields.splice(at < 0 ? draft.fields.length : at, 0, field);
        markDirty(); renderEditor();
      };
      parts.push(h("div", { class: "adv tip" }, h("span", { class: "ico", "aria-hidden": "true" }, "+"), h("span", {}, `“${x.labels[0]}” turns up in ${x.map.join(".")} on ${x.count} of ${u.documents} documents (e.g. ${x.examples.slice(0, 2).join(", ")}). `, add, h("span", { class: "meta" }, " The values already read move into it when you save."))));
    }
  }
  for (const n of draft.isNew ? suggestionNotes : []) parts.push(h("div", { class: "adv tip" }, h("span", { class: "ico", "aria-hidden": "true" }, "✎"), h("span", {}, n)));
  for (const n of a.notes ?? []) parts.push(h("div", { class: "adv tip" }, h("span", { class: "ico", "aria-hidden": "true" }, "·"), h("span", {}, n)));
  const tips = (a.advice ?? []).filter((x) => ro ? x.about === "detect" : true);
  const shown = draft.adviceOpen ? tips : tips.filter((x) => x.level === "warn").concat(tips.filter((x) => x.level !== "warn").slice(0, 2));
  for (const x of shown) parts.push(h("div", { class: `adv ${x.level}` }, h("span", { class: "ico", "aria-label": x.level === "warn" ? "Won't work as it is" : "Could be better" }, x.level === "warn" ? "⚠" : "·"), h("span", {}, x.message)));
  if (tips.length > shown.length) parts.push(h("button", { class: "link", type: "button", onclick: () => { draft.adviceOpen = true; renderAdvice(); } }, `${tips.length - shown.length} more suggestion${tips.length - shown.length === 1 ? "" : "s"}`));
  fill(adviceBox, parts.length ? h("div", { class: "advlist" }, parts) : null);
}
/** Read the documents of a type again with the type as it is now (a model reading each; they queue like uploads). */
async function rereadType(id, btn) {
  if (draft?.dirty && !await ask("You have unsaved changes: the documents will be read with the type as it was last saved. Go on?")) return;
  btn.disabled = true;
  try {
    let r = await post(`api/schemas/${encodeURIComponent(id)}/reread`, { only: "stale" });
    if (r.kept_corrected && await ask(`${plural(r.kept_corrected, "document")} ${r.kept_corrected === 1 ? "has" : "have"} corrections you made by hand. Reading ${r.kept_corrected === 1 ? "it" : "them"} again replaces those corrections. Read ${r.kept_corrected === 1 ? "it" : "them"} again too?`)) {
      const more = await post(`api/schemas/${encodeURIComponent(id)}/reread`, { only: "stale", corrected: true });
      r = { ...r, queued: r.queued + more.queued, kept_corrected: 0 };
    }
    schemaMsg = { text: r.queued ? `${plural(r.queued, "document")} queued to be read again. They take their turn with uploads; this page shows the new count when they are done.` : "Nothing to read again.", cls: "ok" };
    renderEditorMsg();
    pollSoon(1500);
    setTimeout(async () => { await loadSchemas(); queueAdvice(0); }, 4000);
  } catch (e) { schemaMsg = { text: e.message, cls: "error" }; renderEditorMsg(); btn.disabled = false; }
}

// ---- try a type on one document, as it stands in the builder: nothing is saved, nothing is added to the library
async function openTryType() {
  let def;
  try { def = editorMode === "json" ? JSON.parse($("schemaJson").value) : toDef(draft); }
  catch (e) { schemaMsg = { text: `The JSON is not valid: ${e.message}`, cls: "error" }; renderEditorMsg(); return; }
  if (!def.name) def.name = "New type";
  const dlg = $("dlg");
  dlg.className = "wide";
  const pick = h("select", { "aria-label": "A document from your library" }, new Option("Choose a document from your library…", ""));
  const fileIn = h("input", { type: "file", accept: allowed.join(","), "aria-label": "Or a file from this computer" });
  const status = h("div", { class: "meta", role: "status", style: "min-height:1.3rem;margin-top:.5rem" });
  const out = h("div", {});
  const go = h("button", { class: "btn primary", type: "button" }, "Read it");
  api("api/results/page?limit=60").then((r) => { for (const x of r.items) if (x.classification?.method !== "parser") pick.append(new Option(`${x.filename} — ${x.schema_name ?? ""}`.slice(0, 90), x.id)); }).catch(() => {});
  pick.onchange = () => { if (pick.value) fileIn.value = ""; };
  fileIn.onchange = () => { if (fileIn.files[0]) pick.value = ""; };
  const b64 = async (file) => { const bytes = new Uint8Array(await file.arrayBuffer()); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
  const show = (v) => (v == null || v === "" ? "—" : Array.isArray(v) ? (v.length ? `${plural(v.length, "row")}: ${JSON.stringify(v[0]).slice(0, 140)}${v.length > 1 ? " …" : ""}` : "—") : typeof v === "object" ? (Object.keys(v).length ? JSON.stringify(v).slice(0, 160) : "—") : String(v).slice(0, 160));
  go.onclick = async () => {
    const file = fileIn.files[0];
    if (!pick.value && !file) { status.className = "error"; status.textContent = "Choose a document from your library, or a file."; return; }
    if (file && tooBig(file)) { status.className = "error"; status.textContent = tooBig(file); return; }
    go.disabled = true; status.className = "meta"; status.textContent = "Sending…"; out.replaceChildren();
    try {
      const body = { definition: def, ...(pick.value ? { result_id: pick.value } : { filename: file.name, file: await b64(file) }) };
      const job = await runJob(await post("api/schemas/try", body), (j) => { status.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : "The model is reading the document with this type…"; });
      const r = job.result, empty = r.fields.filter((f) => !f.filled);
      status.textContent = "";
      const at = (path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), r.data);
      fill(out,
        h("div", { class: "callout", style: "margin:.4rem 0" }, h("strong", {}, `${r.filled} of ${r.fields.length} fields filled`), ` from ${r.filename} in ${Math.max(1, Math.round(r.duration_ms / 1000))} s. `,
          empty.length ? `Empty: ${empty.map((f) => f.path).join(", ")}. ` : "Every field has a value. ",
          h("span", { class: "meta" }, "Nothing was saved or added to your library. An empty field is fine when the document doesn't print it; if it does, say in the field's description where.")),
        r.review_reasons?.length ? h("div", { class: "banner" }, h("strong", {}, "It would be flagged for review: "), r.review_reasons.join(" ")) : null,
        (r.validation?.warnings ?? []).length ? h("ul", { class: "meta" }, r.validation.warnings.slice(0, 6).map((w) => h("li", {}, `${w.path ? `${w.path}: ` : ""}${w.message}`))) : null,
        h("div", { style: "max-height:46vh;overflow:auto" }, h("table", { class: "t" }, h("tbody", {}, r.fields.map((f) => h("tr", { class: f.filled ? "" : "dim" }, h("td", {}, f.path, f.required ? h("span", { class: "meta" }, " required") : null), h("td", {}, show(at(f.path)))))))));
    } catch (e) { status.className = "error"; status.textContent = e.message; }
    go.disabled = false; go.textContent = "Read again";
  };
  fill(dlg, h("h2", {}, `Try “${def.name}” on a document`),
    h("p", { class: "meta" }, "One document is read with the type exactly as it stands in the builder, unsaved changes included, and you see what comes out. It costs one model reading; nothing is saved."),
    h("label", {}, "A document"), pick, h("label", {}, "Or a file from this computer"), fileIn, status, out,
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:.6rem" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close"), go));
  dlg.showModal();
}

/** Personal settings for one type, saved on their own, apart from the type's definition: auto-detect, automatic summary. */
function typePrefs(d) {
  const wrap = h("div", {});
  if (schemas.find((v) => v.id === d.id)?.manual) return h("div", { class: "meta", style: "margin:.6rem 0" }, "For documents kept away from AI: no model reads this type, its values are typed in by hand. ", h("button", { class: "link", type: "button", "data-faq": "faq-no-ai" }, "How this works"));
  if (!d.isNew && d.id !== "generic") {
    const x = schemas.find((v) => v.id === d.id);
    const box = h("input", { type: "checkbox" }); box.checked = x?.detect !== false;
    const status = h("span", { class: "meta", role: "status" });
    box.onchange = async () => {
      box.disabled = true; status.className = "meta"; status.textContent = " Saving…";
      try { await post("api/settings", { detect_type: { id: d.id, on: box.checked } }, "PUT"); if (x) x.detect = box.checked; status.textContent = " Saved."; queueAdvice(0); }
      catch (e) { box.checked = !box.checked; status.className = "error"; status.textContent = ` ${e.message}`; }
      box.disabled = false;
    };
    wrap.append(h("div", { class: "sumpref detectpref" }, h("label", { class: "check" }, box, h("span", {}, "Auto-detect may pick this type", status,
      h("div", { class: "meta" }, "Turn this off for a type you only ever choose by hand, or when two types are so alike that auto-detect wavers between them. Your own setting; it doesn't change the type itself.")))));
  }
  wrap.append(summaryPref(d));
  return wrap;
}

// Automatic AI summary for one type: a personal setting (the same one as in Settings), so it works on built-in types too and
// saves on its own, apart from the type's definition.
let summarySettings = null; // GET /api/settings, cached; refreshed when Settings saves
function summaryPref(d) {
  const el = h("div", { class: "sumpref" });
  if (d.isNew) {
    fill(el, h("div", { class: "meta" }, "Automatic AI summary: once saved, this type follows your choice for “Document types added later” in Settings, and can be changed here."));
    return el;
  }
  const draw = () => {
    const t = summarySettings.summary_types.find((x) => x.id === d.id);
    if (!t) return;
    const own = typeof summarySettings.auto_summarize_types?.[d.id] === "boolean";
    const box = h("input", { type: "checkbox" }); box.checked = t.auto;
    const status = h("span", { class: "meta", role: "status" });
    box.onchange = async () => {
      box.disabled = true; status.className = "meta"; status.textContent = "Saving…";
      try { summarySettings = await post("api/settings", { auto_summarize_type: { id: d.id, auto: box.checked } }, "PUT"); draw(); el.querySelector("[role=status]").textContent = "Saved."; }
      catch (e) { box.checked = !box.checked; box.disabled = false; status.className = "error"; status.textContent = e.message; }
    };
    fill(el, h("label", { class: "check" }, box, h("span", {}, "Summarize new documents of this type with AI automatically ", status,
      h("div", { class: "meta" }, "Your own setting, also under Settings › Automatic AI summaries. It doesn't change the type itself.",
        own ? "" : ` Right now it follows your choice for types without one (${summarySettings.auto_summarize ? "on" : "off"}).`))));
  };
  (summarySettings?.summary_types?.some((t) => t.id === d.id) ? Promise.resolve() : api("api/settings").then((st) => { summarySettings = st; }))
    .then(draw).catch((e) => fill(el, h("div", { class: "meta" }, `Automatic AI summary: ${e.message}`)));
  return el;
}

function switchMode(m) {
  if (m === editorMode) return;
  if (m === "builder") {
    let def;
    try { def = JSON.parse($("schemaJson").value); }
    catch (e) { schemaMsg = { text: `The JSON is not valid: ${e.message}`, cls: "error" }; renderEditorMsg(); return; }
    const back = fromDef(def, { isNew: draft.isNew, builtin: draft.builtin });
    if (!draft.isNew) back.id = draft.id;
    back.dirty = draft.dirty; back.idTouched = true;
    draft = back;
  }
  editorMode = m; schemaMsg = { text: "", cls: "meta" };
  renderEditor();
}
const renderEditorMsg = () => { const el = $("schemaEditor").querySelector("[data-msg=schema]"); if (el) { el.textContent = schemaMsg.text; el.className = schemaMsg.cls; } };

async function saveDraft() {
  let def;
  try {
    if (editorMode === "json") {
      def = JSON.parse($("schemaJson").value);
      if (!draft.isNew) def.id = draft.id;
    } else {
      const problems = fieldProblems(draft.fields);
      if (!draft.name.trim()) problems.unshift("Give the type a name");
      if (problems.length) { schemaMsg = { text: problems.slice(0, 4).join(" · "), cls: "error" }; renderEditorMsg(); return; }
      def = toDef(draft);
    }
    if (draft.isNew && schemas.some((x) => x.id === def.id)) throw new Error(`You already have a type with the id "${def.id}"; change the id`);
    // fields renamed here (and labels made into fields): the values already read move with them
    const renames = !draft.isNew && editorMode !== "json" ? draftRenames(draft.fields) : [];
    const wasNew = draft.isNew;
    const saved = await post(`api/schemas/${encodeURIComponent(def.id)}`, { ...def, renames }, "PUT");
    draft = null; advice = null;
    await loadSchemas();
    openSchema(saved.id);
    const d = saved.documents ?? {}, said = [wasNew ? "Saved. New uploads can now be detected as this type." : "Saved."];
    if (d.documents) {
      said.push(`${plural(d.documents, "document")} of this type ${d.documents === 1 ? "was" : "were"} checked against it${d.moved ? `; ${plural(d.moved, "value")} moved to ${d.moved === 1 ? "its" : "their"} new field${d.moved === 1 ? "" : "s"}` : ""}${d.converted ? `; ${plural(d.converted, "value")} converted to ${d.converted === 1 ? "its" : "their"} field's new kind` : ""}.`);
      if (d.stale) said.push(`${d.stale} ${d.stale === 1 ? "was" : "were"} read with an older version of the fields (see above to read ${d.stale === 1 ? "it" : "them"} again).`);
    }
    for (const n of saved.notes ?? []) said.push(n);
    schemaMsg = { text: said.join(" "), cls: "ok" }; renderEditorMsg();
    if (d.changed) { loadHistory(); }
  } catch (e) { schemaMsg = { text: e.message, cls: "error" }; renderEditorMsg(); }
}
async function deleteDraft() {
  const n = schemas.find((x) => x.id === draft.id)?.documents ?? 0;
  // A type with documents: they would be left without a type (no editing, no Explore by field). Said before, not after.
  if (!await ask(n ? `${plural(n, "document")} ${n === 1 ? "is" : "are"} read as “${draft.name}”.\n\nDelete the type anyway? ${n === 1 ? "It keeps" : "They keep"} what was read and ${n === 1 ? "its" : "their"} original file${n === 1 ? "" : "s"}, but can't be edited or explored by field until you give ${n === 1 ? "it" : "them"} another type (open a document, pick a Document type, Change type).\n\nCancel to keep the type.`
    : `Delete the type “${draft.name}”? No documents use it.`)) return;
  try {
    await api(`api/schemas/${encodeURIComponent(draft.id)}${n ? "?force=1" : ""}`, { method: "DELETE" });
    draft = null; advice = null;
    await loadSchemas();
  } catch (e) { schemaMsg = { text: e.message, cls: "error" }; renderEditorMsg(); }
}

// ---- Suggest with AI: from a sample document and/or a description, via the job queue (the local model can take a while)
$("aiSchema").onclick = async () => {
  if (!(await confirmDiscard())) return;
  showTab("schemas");
  const dlg = $("dlg");
  const desc = h("textarea", { rows: 3, placeholder: "e.g. My monthly electric bill: account, billing period, kWh used, amount due, due date", "aria-label": "Describe the document" });
  const fileIn = h("input", { type: "file", accept: allowed.join(","), "aria-label": "Sample document" });
  const status = h("div", { class: "meta", role: "status", style: "min-height:1.3rem;margin-top:.6rem" });
  const go = h("button", { class: "btn primary", type: "button" }, "Suggest");
  const cancel = h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel");
  const add = h("input", { type: "checkbox" });
  const addHint = h("div", { class: "meta" });
  const sync = () => {
    add.disabled = !fileIn.files[0];
    if (add.disabled) add.checked = false;
    addHint.textContent = add.disabled ? "Choose a sample document to use this: that's the file it adds." : add.checked ? "No review step: the type is saved as the AI makes it and this file is read with it." : "";
    go.textContent = add.checked ? "Suggest, save and read" : "Suggest";
  };
  fileIn.onchange = add.onchange = sync; sync();
  go.onclick = async () => {
    const file = fileIn.files[0], text = desc.value.trim(), auto = add.checked;
    if (!file && !text) { status.textContent = "Describe the document, or choose a sample (or both)."; status.className = "error"; return; }
    if (file && tooBig(file)) { status.textContent = `${tooBig(file)}. Use a smaller sample, or describe the document instead.`; status.className = "error"; return; }
    go.disabled = true; status.className = "meta"; status.textContent = "Asking the model…";
    if (auto) cancel.textContent = "Close"; // the server carries on either way: "Cancel" would be untrue
    let closed = false;
    dlg.addEventListener("close", () => { closed = true; }, { once: true });
    const closing = auto ? " You can close this: it finishes on the server." : "";
    try {
      let job;
      if (file) {
        const q = new URLSearchParams({ filename: file.name }); if (text) q.set("description", text);
        if (auto) {
          q.set("add_to_library", "1");
          const tags = $("uploadTags").value.split(",").map((x) => x.trim()).filter(Boolean).join(",");
          if (tags) q.set("tags", tags);
        }
        job = await api("api/schemas/suggest?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
      } else job = await post("api/schemas/suggest", { description: text });
      job = await runJob(job, (j) => { status.textContent = (j.status === "queued" ? `Waiting for the model (position ${j.position})…` : "The model is reading and designing fields (can take a minute)…") + closing; });
      const stayed = !closed; // closed while the model worked: don't take over whatever they're doing now
      if (stayed) dlg.close();
      if (auto) await suggestionAdded(job.result, file.name, stayed);
      else if (stayed) {
        newDraft(job.result.definition, `Suggested by AI${file ? ` from ${file.name}` : ""}. Check the fields and the dashboard mapping, try it on a document, then Save.`);
        suggestionNotes = job.result.notes ?? []; renderAdvice();
      }
    } catch (e) { status.textContent = e.message; status.className = "error"; go.disabled = false; cancel.textContent = "Cancel"; }
  };
  dlg.replaceChildren(h("h2", {}, "Suggest a document type with AI"),
    h("p", { class: "meta" }, "Give a sample document, a description, or both. The model proposes the fields; nothing is saved until you press Save, unless you tick the box below."),
    h("label", {}, "Sample document"), fileIn, h("label", {}, "Description"), desc,
    h("label", { class: "check" }, add, h("span", {}, "Automatically upload this doc to the library with the new schema")), addHint, status,
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:.4rem" }, cancel, go));
  dlg.showModal();
};

/** The box was ticked and the suggestion is back: the type is saved and the file queued (or, rarely, why not). */
async function suggestionAdded({ definition, added }, path, stayed) {
  if (!added.schema_id) { // not saved (e.g. the limit on custom types): the suggestion is still theirs to fix or keep
    if (!stayed) return;
    newDraft(definition, "");
    schemaMsg = { text: `Suggested by AI, but it wasn't saved automatically: ${added.error}. Look it over, then Save.`, cls: "error" }; renderEditorMsg();
    return;
  }
  await loadSchemas();
  const line = h("div", {}), openExisting = h("button", { class: "link", type: "button", onclick: () => openDoc(added.existing_id) }, "open");
  if (added.upload) { line.textContent = `⏳ ${path} — ${waitText(added.upload)}…`; track(added.upload, line, path); }
  else if (added.error) { line.textContent = `❌ ${path}: the type was saved, but the file couldn't be added: ${added.error}`; line.className = "error"; }
  else {
    line.className = "meta";
    if (added.left_alone === "waiting") line.textContent = `↩ ${path}: already waiting to be read, under the type chosen when it was sent, so it wasn't added again.`;
    else line.replaceChildren(`↩ ${path}: already in your library and left as it is${added.left_alone === "corrected" ? " to keep your corrections. To use the new type, open it and change its type" : ""} · `, openExisting);
  }
  const see = h("button", { class: "link", type: "button", onclick: async () => { if (await confirmDiscard()) { showTab("schemas"); openSchema(added.schema_id); } } }, "see its fields");
  $("queue").prepend(line);
  $("queue").prepend(h("div", { class: "meta" }, `AI made the type “${added.schema_name}” and saved it${added.existing_id && added.upload ? `; this file was already in your library, so it's being read again with the new type` : ""} · `, see));
  if (stayed) { openSchema(added.schema_id); showTab("documents"); }
}

// ======================================================================= UPLOAD
const drop = $("drop"), file = $("file"), folder = $("folder");
drop.onclick = (e) => { if (!e.target.closest("input, #pickFolder")) file.click(); }; // the inputs sit inside: their own clicks bubble here
drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); file.click(); } };
$("pickFolder").onclick = () => folder.click();
file.onchange = () => { handle([...file.files].map((f) => ({ file: f, path: f.name }))); file.value = ""; };
// a chosen folder: every file in it and its subfolders (the browser lists them, with their paths)
folder.onchange = () => { handle([...folder.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name, inFolder: true }))); folder.value = ""; };
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");

// ---- the upload panel in the Library, and the Upload buttons in the sidebar and top bar
function setUploadPanel(on, remember = true) {
  $("uploadPanel").hidden = !on;
  $("uploadToggle").setAttribute("aria-expanded", String(on));
  if (remember) pref.set("uploadOpen", on);
}
setUploadPanel(pref.get("uploadOpen", true), false);
function openUpload() {
  if (shown) closeViewer();
  if (currentTab !== "documents") showTab("documents");
  setUploadPanel(true);
  requestAnimationFrame(() => { drop.scrollIntoView({ block: "nearest", behavior: "smooth" }); drop.focus({ preventScroll: true }); });
}
$("uploadToggle").onclick = () => setUploadPanel($("uploadPanel").hidden);
$("uploadTop").onclick = $("uploadSide").onclick = () => openUpload();
$("qClear").onclick = () => {
  const live = new Set([...tracked.values()].map((t) => t.line));
  for (const el of [...$("queue").children]) if (!live.has(el)) el.remove();
};

// Files dragged over any page: a full-window drop target; they're read like a drop on the Library's box.
let dragDepth = 0;
const draggingFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
addEventListener("dragenter", (e) => { if (!draggingFiles(e) || $("app").hidden) return; dragDepth++; $("dropOverlay").hidden = false; });
addEventListener("dragleave", (e) => { if (!draggingFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $("dropOverlay").hidden = true; });
addEventListener("dragover", (e) => { if (draggingFiles(e) && !$("app").hidden) e.preventDefault(); });
addEventListener("drop", (e) => {
  dragDepth = 0; $("dropOverlay").hidden = true;
  if (!draggingFiles(e) || $("app").hidden || e.target.closest?.("#drop")) return;
  e.preventDefault();
  if (shown) closeViewer();
  if (currentTab !== "documents") showTab("documents");
  takeDrop(e);
});
drop.ondrop = (e) => { e.preventDefault(); e.stopPropagation(); dragDepth = 0; $("dropOverlay").hidden = true; drop.classList.remove("over"); takeDrop(e); };
function takeDrop(e) {
  // the entries must be taken during the drop event itself: the list is emptied once the handler returns
  const items = [...(e.dataTransfer.items ?? [])].filter((it) => it.kind === "file");
  const entries = items.map((it) => it.webkitGetAsEntry?.() ?? null);
  if (!entries.length || entries.some((x) => !x)) { handle([...e.dataTransfer.files].map((f) => ({ file: f, path: f.name }))); return; } // no folder support
  if (!entries.some((x) => x.isDirectory)) { handle(items.map((it) => ({ file: it.getAsFile(), path: it.getAsFile().name })).filter((x) => x.file)); return; }
  const note = h("div", { class: "meta" }, "Looking through the folder…");
  $("queue").prepend(note);
  filesIn(entries).then((list) => { note.remove(); handle(list); }, (err) => { note.textContent = `❌ Could not read the folder: ${err.message}`; note.className = "error"; });
};

/** Every file under these dropped entries, folders walked to any depth: [{file, path, inFolder}]. Folders aren't kept,
 * only the files in them; `path` (e.g. "Taxes/2024/w2.pdf") is just for showing where a file came from. */
async function filesIn(entries) {
  const out = [];
  const fileOf = (entry) => new Promise((res, rej) => entry.file(res, rej));
  const children = async (dir) => { // readEntries hands out a folder's contents in batches (100 at a time in Chrome)
    const reader = dir.createReader(), all = [];
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return all;
      all.push(...batch);
    }
  };
  const walk = async (entry, inFolder) => {
    if (entry.isFile) { try { out.push({ file: await fileOf(entry), path: entry.fullPath.replace(/^\//, ""), inFolder }); } catch { /* unreadable (permissions): left out */ } return; }
    if (entry.isDirectory) for (const c of await children(entry)) await walk(c, true);
  };
  for (const entry of entries) await walk(entry, entry.isDirectory);
  return out;
}

let allowed = [];
const extOf = (n) => (/\.[^./\\]+$/.exec(n) || [""])[0].toLowerCase();
// What a folder holds besides documents: hidden files and folders (.DS_Store, .git), and system leftovers. Never shown.
const JUNK = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|~\$[^/]*)(\/|$)/i;
const FOLDER_CONFIRM_AT = 100; // files from folders: ask before reading this many

/** Poll a job until it finishes; `onStatus(job)` is called on each poll. Resolves to the job (status done) or throws. */
async function runJob(job, onStatus) {
  // quick checks first: a table read with a saved column matching, or a parsed healthcare file, is done in a moment
  const waits = [150, 300, 600, 1000];
  for (let i = 0; job.status === "queued" || job.status === "running"; i++) {
    onStatus?.(job);
    await sleep(waits[i] ?? 2000);
    job = await api("api/jobs/" + job.id);
  }
  if (job.status === "error") throw new Error(job.error);
  return job;
}

// Uploads: every file is sent to the server straight away. The server keeps them on disk and reads them in turn, also
// after this page is closed or the server restarts. The page then follows them all with one request every few seconds,
// and on opening picks up files sent earlier that are still waiting.
// Many files at once (a folder): one running tally, the library refreshed every few seconds rather than after every
// file, and only the last document opened.
const batch = { total: 0, done: 0, review: 0, waiting: 0, failed: 0, sending: 0, line: null, timer: null };
function batchProgress() {
  if (batch.total + batch.sending < 2) { if (batch.line) batch.line.textContent = ""; batch.line = null; return; }
  batch.line = $("qSummary");
  const left = batch.total - batch.done - batch.failed;
  batch.line.textContent = `${left || batch.sending ? `Reading ${num(batch.total)} files: ${num(batch.done + batch.failed)} finished` : `Finished ${num(batch.total)} files: ${num(batch.done)} added`}` +
    `${batch.review ? `, ${num(batch.review)} to check` : ""}${batch.waiting ? `, ${num(batch.waiting)} saved and waiting for AI` : ""}${batch.failed ? `, ${num(batch.failed)} failed` : ""}${left ? ` · ${num(left)} to go` : ""}` +
    `${batch.sending ? ` · sending ${num(batch.sending)} more` : left ? " · you can close this page: they're read on the server" : ""}`;
}
function batchFinished(r) {
  batchProgress();
  if (batch.done + batch.failed < batch.total || batch.sending) {
    batch.timer ??= setTimeout(() => { batch.timer = null; loadHistory(); refreshTags(); }, 4000);
    return;
  }
  clearTimeout(batch.timer); batch.timer = null;
  // one file, still in the Library: open it; otherwise say so, with a way to it (opening would cover the upload list)
  if (r && batch.total === 1 && currentTab === "documents" && !shown) view(r);
  else if (r && batch.total === 1) toast(`${r.filename} → ${r.schema_name}${r.needs_review ? " (please check it)" : ""}`, r.needs_review || r.unread ? "warn" : "good", { title: r.unread ? "Saved, not read by AI yet" : r.no_ai ? "Document added without AI" : "Document read", action: { label: "Open it", run: () => openDoc(r.id) } });
  else if (batch.total > 1) toast(`${plural(batch.done, "file")} added${batch.waiting ? `, ${num(batch.waiting)} waiting for AI` : ""}${batch.review ? `, ${num(batch.review)} to check` : ""}${batch.failed ? `, ${num(batch.failed)} failed` : ""}.`, batch.failed || batch.waiting ? "warn" : "good", { title: "Upload finished", action: batch.review ? { label: "Review them", run: () => showTab("review") } : null });
  loadHistory(); refreshTags();
  Object.assign(batch, { total: 0, done: 0, review: 0, waiting: 0, failed: 0 });
}

const tracked = new Map(); // job id -> {line, path}
let pollTimer = null, sending = Promise.resolve();
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/** What a running upload is doing: a long document says how far it is. */
const readingText = (j) => (j.progress?.stage === "read" ? `reading part ${num(j.progress.done + 1)} of ${num(j.progress.total)}`
  : j.progress?.stage === "ocr" ? (j.progress.done < j.progress.total ? `recognizing text: page ${num(j.progress.done + 1)} of ${num(j.progress.total)}` : "reading")
  : j.no_ai ? "reading its text, no AI" : "reading (can take a minute)");
const waitText = (j) => (j.waiting?.reason === "hourly_limit" ? `waiting for a free reading (hourly limit), about ${clock(j.waiting.until)}` : `waiting in line (position ${num(j.position)})`);
function track(job, line, path) {
  tracked.set(job.id, { line, path });
  batch.total++; batchProgress();
  pollSoon(300);
}
function pollSoon(ms) { pollTimer ??= setTimeout(pollJobs, ms); }
async function pollJobs() {
  pollTimer = null;
  if (!tracked.size) return;
  let list;
  try { list = await api("api/jobs"); } catch { pollSoon(5000); return; }
  const byId = new Map(list.map((j) => [j.id, j]));
  for (const [id, t] of tracked) {
    const j = byId.get(id);
    if (!j) { tracked.delete(id); t.line.textContent = `✔ ${t.path}: finished (see the Library)`; batch.done++; batchFinished(null); continue; }
    if (j.status === "queued") t.line.textContent = `⏳ ${t.path} — ${waitText(j)}…`;
    else if (j.status === "running") t.line.textContent = `⏳ ${t.path} — ${readingText(j)}…`;
    else { tracked.delete(id); finishLine(j, t); }
  }
  if (tracked.size) pollSoon(tracked.size > 50 ? 4000 : 1500);
}
async function finishLine(j, { line, path }) {
  if (j.status === "error") { line.textContent = `❌ ${path}: ${j.error}`; line.className = "error"; batch.failed++; batchFinished(null); return; }
  try {
    const r = await api("api/results/" + j.result_id);
    const open = h("button", { class: "link", onclick: () => view(r) }, "open");
    if (r.unread) {
      line.replaceChildren(`🕓 ${path}: saved, not read by AI yet. ${r.unread.why}`, open);
      batch.done++; batch.waiting++;
      batchFinished(r); return;
    }
    if (r.no_ai) {
      line.replaceChildren(`🔒 ${path}: added without AI `, open);
      batch.done++;
      batchFinished(r); return;
    }
    const flag = r.needs_review ? " ⚠ needs review" : "";
    line.replaceChildren(`${r.needs_review ? "⚠️" : "✅"} ${path} → ${r.schema_name}${r.auto_detected && r.classification?.method === "auto" ? ` (${detectText(r)})` : ""}${flag} · ${r.duration_ms < 1000 ? "<1" : Math.round(r.duration_ms / 1000)}s `, open);
    batch.done++; if (r.needs_review) batch.review++;
    batchFinished(r);
  } catch { line.textContent = `✅ ${path}: read`; batch.done++; batchFinished(null); }
}
/** Files sent earlier (another visit, before a reload) that the server is still reading: followed here again. */
async function resumeUploadLines() {
  let list;
  try { list = await api("api/jobs"); } catch { return; }
  const open = list.filter((j) => j.kind === "upload" && (j.status === "queued" || j.status === "running") && !tracked.has(j.id));
  if (!open.length) return;
  $("queue").prepend(h("div", { class: "meta" }, `${plural(open.length, "file")} sent earlier ${open.length === 1 ? "is" : "are"} still being read:`));
  for (const j of open) { const line = h("div", {}, `⏳ ${j.filename} — ${j.status === "running" ? readingText(j) : waitText(j)}…`); $("queue").append(line); track(j, line, j.filename); }
}

/** Send one file. `duplicates`: "skip" (a file already in the library isn't read again) or "allow". */
function sendFile(f, path, line, { schema, tags, ai = null, duplicates = "skip" }) {
  batch.sending++; batchProgress();
  sending = sending.then(async () => {
    try {
      const q = new URLSearchParams({ schema, filename: f.name, duplicates }); // stored by its own name: folders aren't kept
      if (tags) q.set("tags", tags);
      if (ai) q.set("ai", ai);
      const job = await api("api/jobs?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f });
      if (job.status === "duplicate") {
        const again = h("button", { class: "link", type: "button" }, "read it anyway");
        again.onclick = () => { line.className = ""; line.textContent = `⏳ ${path} — sending…`; sendFile(f, path, line, { schema, tags, ai, duplicates: "allow" }); };
        line.className = "meta";
        line.replaceChildren(`↩ ${path}: already ${job.result_id ? "in your library" : "waiting to be read"} (same file) · `,
          ...(job.result_id ? [h("button", { class: "link", type: "button", onclick: () => openDoc(job.result_id) }, "open"), " · "] : []), again);
        return;
      }
      line.textContent = `⏳ ${path} — ${waitText(job)}…`;
      track(job, line, path);
    } catch (e) {
      line.textContent = `❌ ${path}: ${e.message}`; line.className = "error";
    } finally { batch.sending--; batchProgress(); if (!batch.sending && batch.total && batch.done + batch.failed === batch.total) batchFinished(null); }
  });
}

/** Read these files: [{file, path, inFolder}]. Files found inside folders that can't be read (other types, hidden
 * files) are counted on one line instead of an error each; files dropped one by one get their own error. */
async function handle(list) {
  const skipped = {}, take = [];
  for (const x of list) {
    if (x.inFolder && JUNK.test(x.path)) continue;
    if (x.inFolder && !allowed.includes(extOf(x.file.name))) { const k = extOf(x.file.name) || "no extension"; skipped[k] = (skipped[k] ?? 0) + 1; continue; }
    take.push(x);
  }
  const nSkipped = Object.values(skipped).reduce((a, b) => a + b, 0);
  const fromFolders = take.filter((x) => x.inFolder).length;
  const perHour = me?.uploads_per_hour ? ` Your account reads up to ${me.uploads_per_hour} files an hour; the rest wait their turn.` : "";
  if (fromFolders >= FOLDER_CONFIRM_AT && !await ask(`Read ${num(take.length)} files? They're sent now and read one after another on the server, so you can close this page once they're sent.${perHour} Files already in your library are skipped.`)) return;
  if (nSkipped) {
    const kinds = Object.entries(skipped).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(", ");
    $("queue").prepend(h("div", { class: "meta" }, `Skipped ${plural(nSkipped, "file")} in the folder that can't be read: ${kinds}`));
  }
  if (list.length && !take.length && !nSkipped) $("queue").prepend(h("div", { class: "meta" }, "The folder has no files."));
  const schema = $("schemaSel").value; // captured now, for every file of this drop
  const tags = $("uploadTags").value.split(",").map((x) => x.trim()).filter(Boolean).join(",");
  const ai = uploadAi();
  for (const { file: f, path } of take) {
    const line = h("div", {});
    $("queue").prepend(line);
    if (!allowed.includes(extOf(f.name))) {
      line.textContent = `❌ ${path}: unsupported type (allowed: ${allowed.join(", ")})`;
      line.className = "error";
      continue;
    }
    if (tooBig(f)) { line.textContent = `❌ ${path}: ${tooBig(f)}`; line.className = "error"; continue; }
    line.textContent = `⏳ ${path} — sending…`;
    sendFile(f, path, line, { schema, tags, ai });
  }
}

// "Text only, no AI" starts as the account has it under Settings. Only a choice that differs from that is sent as "read it":
// left at the default, the server decides, which also keeps another copy of a private file private.
let uploadsNoAi = null; // null until the settings are here: then the server's own default applies
function setUploadDefault(st) {
  if (typeof st?.uploads_no_ai !== "boolean") return; // a server from before this setting: nothing offered that it can't keep
  uploadsNoAi = st.uploads_no_ai;
  $("noAi").checked = uploadsNoAi; $("noAiWrap").hidden = false;
}
const uploadAi = () => (uploadsNoAi === null ? null : $("noAi").checked ? "off" : uploadsNoAi ? "on" : null);

// ======================================================================= VIEWER
let shown = null, pageNo = 1, hlPath = null;
const LOCATE_KEYS = [["vendor", "Vendor"], ["number", "Number"], ["date", "Date"], ["due_date", "Due"], ["total", "Total"], ["ending_balance", "Ending balance"], ["title", "Title"]];

/** Open a document in the Library viewer; `cite` ({page, quote, passage}) shows a cited passage, boxed on its page. */
async function openDoc(id, cite = null) {
  try {
    const r = await api("api/results/" + id);
    if (currentTab !== "documents") showTab("documents");
    view(r);
    if (cite) showCitation(r, cite);
  }
  catch (e) { toastError(e.message); }
}

function view(r) {
  const fresh = shown?.id !== r.id;
  shown = r; hlPath = null; pageNo = 1;
  $("viewer").hidden = false;
  $("tab-documents").classList.add("viewing");
  if (fresh) scrollTo({ top: 0 });
  $("viewTitle").textContent = r.filename;
  $("viewIcon").replaceWith(Object.assign(fileIcon(r, true), { id: "viewIcon" }));
  const c = r.core;
  fill($("viewBadges"), noTypeYet(r) ? null : typeBadge(r.schema_id, r.schema_name),
    noAiBadge(r),
    r.classification?.method === "none" ? (r.unread ? h("span", { class: "badge warn" }, icon("alert", "sm"), "Waiting for AI") : null)
      : r.needs_review && !r.reviewed ? h("span", { class: "badge warn" }, icon("alert", "sm"), "Needs review") : h("span", { class: "badge good" }, icon("check", "sm"), r.reviewed ? "Checked by you" : "Checks passed"),
    r.original_data ? h("span", { class: "badge brand" }, "Corrected by hand") : null,
    c?.total != null ? h("span", { class: "badge" }, money(c.total, c.currency)) : null,
    h("span", { class: "meta" }, `Added ${ago(r.created)}`));
  $("viewMeta").textContent = [r.note, detectText(r),
    r.grounding?.status === "ok" ? `${r.grounding.found} of ${r.grounding.attempted} values located in the source` : null, r.duration_ms != null && r.classification?.method !== "none" ? `read in ${r.duration_ms < 1000 ? "under a second" : `${Math.round(r.duration_ms / 1000)}s`}` : null].filter(Boolean).join(" · ");
  const isPayable = c?.kind === "payable";
  $("paidWrap").hidden = !isPayable;
  $("paid").checked = !!r.paid;
  $("orig").hidden = !r.source;
  if (r.source) { $("orig").href = `api/results/${r.id}/source`; $("orig").setAttribute("download", r.filename); }
  renderTagEditor(r); renderTypeBar(r); renderBanner(r); renderSource(r); renderCore(r); renderChecks(r); renderFields(r); renderRelated(r); renderSummary(r); endEdit(); renderEditInfo(r);
  showCitation(r, null); renderAskDoc(r);
  $("out").textContent = JSON.stringify(r.data, null, 2);
  setViewTab("fields");
  setPageTitle("Library", `/ ${r.filename}`);
  setAddress(`doc/${r.id}`);
  syncDocNav();
}
/** "3 of 50" and the previous / next buttons: neighbours in the library list as it is filtered now. */
function syncDocNav() {
  const i = shown ? history.findIndex((x) => x.id === shown.id) : -1;
  $("docPos").textContent = i >= 0 ? `${num(i + 1)} of ${num(libTotal)}` : "";
  $("prevDoc").disabled = i <= 0;
  $("nextDoc").disabled = i < 0 || i >= history.length - 1;
}
function stepDoc(d) {
  const i = shown ? history.findIndex((x) => x.id === shown.id) : -1;
  const next = i >= 0 ? history[i + d] : null;
  if (next) openDoc(next.id);
}
function closeViewer() {
  $("viewer").hidden = true; shown = null;
  $("tab-documents").classList.remove("viewing");
  if (currentTab === "documents") { setPageTitle(...TAB_META.documents); setAddress("library"); }
}
$("paid").onchange = async (e) => { try { await post(`api/results/${shown.id}`, { paid: e.target.checked }, "PATCH"); shown.paid = e.target.checked; loadHistory(); toast(e.target.checked ? "Marked as paid" : "Marked as unpaid", "good"); } catch (err) { toastError(err.message); e.target.checked = !e.target.checked; } };
$("dl").onclick = () => {
  const a = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(shown.data, null, 2)], { type: "application/json" })), download: shown.filename.replace(/\.[^.]+$/, "") + ".json" });
  a.click();
};
$("copy").onclick = async () => { try { await navigator.clipboard.writeText(JSON.stringify(shown.data, null, 2)); toast("JSON copied to the clipboard", "good"); } catch { toastError("The browser didn't allow copying"); } };
$("closeViewer").onclick = $("backToLib").onclick = () => closeViewer();
$("prevDoc").onclick = () => stepDoc(-1);
$("nextDoc").onclick = () => stepDoc(1);
$("delDoc").onclick = () => deleteDoc(shown);
$("keepPrivate").onclick = () => keepFromAi(shown);
async function deleteDoc(r) {
  if (!r || !(await ask(`Delete ${r.filename} and its original file? This can't be undone.`, { ok: "Delete" }))) return;
  try { await api("api/results/" + r.id, { method: "DELETE" }); } catch (e) { toastError(e.message); return; }
  if (shown?.id === r.id) closeViewer();
  selected.delete(r.id); selTags.delete(r.id);
  toast(`Deleted ${r.filename}`, "good");
  loadHistory(); refreshTags();
}

/** Tags on the open document: remove with ×, add by typing (Enter or comma), or take a suggestion (account / vendor / year). */
function renderTagEditor(r) {
  const box = $("tagEditor");
  const msg = h("span", { class: "meta", role: "status" });
  const save = async (tags, refocus) => {
    try {
      const out = await post(`api/results/${r.id}`, { tags }, "PATCH");
      r.tags = out.tags;
      r.suggested_tags = (r.suggested_tags ?? []).filter((x) => !out.tags.some((t) => t.toLowerCase() === x.toLowerCase()));
      renderTagEditor(r);
      if (refocus) $("tagEditor").querySelector("input")?.focus();
      loadHistory(); refreshTags();
    } catch (e) { msg.textContent = e.message; msg.className = "error"; }
  };
  const input = h("input", { placeholder: "Add a tag…", list: "tagList", "aria-label": "Add a tag", autocomplete: "off" });
  const add = () => { const v = input.value.split(",").map((x) => x.trim()).filter(Boolean); if (v.length) save([...(r.tags ?? []), ...v], true); };
  input.onkeydown = (e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } };
  input.onchange = () => { if (input.value.trim() && allTags.some((t) => t.tag === input.value.trim())) add(); }; // picked from the list
  box.replaceChildren(h("div", { class: "tagedit" },
    h("span", { class: "meta" }, "Tags"),
    ...(r.tags ?? []).map((t) => h("span", { class: "tchip" }, t, h("button", { class: "x", type: "button", "aria-label": `Remove tag ${t}`, title: "Remove", onclick: () => save(r.tags.filter((x) => x !== t)) }, "×"))),
    input,
    ...(r.suggested_tags ?? []).map((t) => h("button", { class: "tchip sugg", type: "button", title: "Suggested from what was read on this document", onclick: () => save([...(r.tags ?? []), t]) }, `+ ${t}`)),
    msg));
}
document.querySelectorAll("[data-vt]").forEach((b) => b.onclick = () => setViewTab(b.dataset.vt));
function setViewTab(t) {
  if (editState) return; // the editor replaces both views until saved or cancelled
  document.querySelectorAll("[data-vt]").forEach((b) => b.classList.toggle("active", b.dataset.vt === t));
  $("fieldsView").hidden = t !== "fields"; $("out").hidden = t !== "json";
}


/** Plain words for how a document got its type. `confidence` belongs to the DETECTED type, which is what was read. */
function detectText(r) {
  const c = r.classification;
  if (!c) return null;
  if (c.method === "none") return r.no_ai ? "text read on this server, without AI" : "not read by AI yet";
  if (c.method === "parser") return "parsed directly from its format";
  if (c.method === "table") return "recognised by its columns";
  if (c.method === "manual") return r.reclassified ? "type changed by you" : "type chosen by you";
  const name = (id) => schemas.find((x) => x.id === id)?.name || id;
  if (c.routed_to_generic) return `read as ${r.schema_name}; the model thought it was ${name(c.type)} (${pctText(c.confidence)} sure)`; // stored before unsure types were kept
  if (c.type === "generic") return c.uncertain ? `no specific type matched well${c.suggested ? ` (closest: ${name(c.suggested)})` : ""}` : "auto-detected: no specific type fits";
  return `auto-detected as ${name(c.type)} (${pctText(c.confidence)} sure${c.uncertain ? ", please check" : ""})`;
}

/** The change-type control, shared by the viewer and the Review tab. */
function reassignControl(r, { onDone, always = false }) {
  if (r.no_ai) return retypeByHand(r, onDone);
  const sel = h("select", { "aria-label": "Document type" }, ...schemas.filter((x) => !x.manual).map((x) => new Option(x.name + (x.builtin ? "" : " (custom)"), x.id)));
  // Offer the likely alternative when the detection was shaky; otherwise start on the current type.
  const c = r.classification, shaky = c?.uncertain || c?.routed_to_generic;
  const guess = c?.routed_to_generic ? c.type : shaky ? (c.suggested || c.alternatives?.[0]?.type) : null;
  sel.value = guess && schemas.some((x) => x.id === guess) ? guess : r.schema_id;
  const btn = h("button", { class: always ? "btn" : "btn primary", type: "button" }, always ? "Change type" : "Re-extract");
  const msg = h("span", { class: "meta" });
  // Same type picked = read the document again (e.g. after an extraction missed rows); a different type = change it.
  const sync = () => { btn.textContent = sel.value === r.schema_id ? "Read again" : always ? "Change type" : "Re-extract"; };
  sel.onchange = sync; sync();
  btn.onclick = async () => {
    if (r.original_data && !await ask("You corrected this document by hand. Reading it again replaces your corrections with a new reading. Continue?")) return;
    btn.disabled = sel.disabled = true;
    try {
      const job = await runJob(await post(`api/results/${r.id}/reclassify?schema=${encodeURIComponent(sel.value)}`), () => { msg.textContent = "Reading the document again (a long statement can take several minutes)…"; });
      msg.textContent = "";
      await onDone(job.result_id);
    } catch (e) { msg.textContent = e.message; msg.className = "error"; sel.disabled = btn.disabled = false; sync(); }
  };
  return h("span", { class: "row" }, h("span", {}, always ? "Document type" : "Document type"), sel, btn, always ? h("span", { class: "meta" }, "Wrong type, or rows missing? Pick the type and the document is read again.") : null, msg);
}

/** The same for a document kept away from AI: another type only changes which fields there are to fill in. */
function retypeByHand(r, onDone) {
  const sel = h("select", { "aria-label": "Document type" }, ...schemas.map((x) => new Option(x.name + (x.builtin ? "" : " (custom)"), x.id)));
  sel.value = r.schema_id;
  const btn = h("button", { class: "btn", type: "button", disabled: true }, "Change type");
  const msg = h("span", { class: "meta", role: "status" });
  sel.onchange = () => { btn.disabled = sel.value === r.schema_id; };
  btn.onclick = async () => {
    const filled = r.classification?.method !== "none" || r.edits?.length;
    if (filled && !await ask("The new type starts with empty fields: only the sender, date, amounts and similar values are carried over. Change it?", { ok: "Change type" })) return;
    btn.disabled = true;
    try { await post(`api/results/${r.id}/reclassify?schema=${encodeURIComponent(sel.value)}`); await onDone(r.id); }
    catch (e) { msg.textContent = e.message; msg.className = "error"; btn.disabled = false; }
  };
  return h("span", { class: "row" }, h("span", {}, "Document type"), sel, btn, h("span", { class: "meta" }, "Decides which fields you can fill in. No AI is used."), msg);
}

// ---- documents kept away from AI, and documents still waiting for it
const noTypeYet = (r) => !!r.unread && !!schemas.find((x) => x.id === r.schema_id)?.manual; // "Text only" stands in until it's read
const noAiBadge = (r) => (r.no_ai ? h("span", { class: "badge private", title: "Kept away from AI: no model gets this document" }, icon("lock", "sm"), "No AI") : null);
/** Who would read it, in a few words, for the questions below. */
async function aiReaderText() {
  try { const t = (ragInfo ?? await api("api/library/status")).target; return t ? `${t.label}${t.local ? ", on your own network" : ", a cloud service"}` : "your AI model"; }
  catch { return "your AI model"; }
}
async function reopen(id) { const r = await api("api/results/" + id); if (shown?.id === id) view(r); loadHistory(); }
async function keepFromAi(r) {
  if (!r) return;
  const read = r.classification?.method !== "none" && r.classification?.method !== "parser";
  if (!await ask(`From now on no AI model gets ${r.filename}: no summaries, no answers from it, no reading it again. You can still search it and edit its values.${read ? " A model has already read it once; that can't be taken back." : ""}`, { title: "Keep this document away from AI?", ok: "Keep away from AI" })) return;
  try { await post(`api/results/${r.id}`, { no_ai: true }, "PATCH"); await reopen(r.id); toast("Kept away from AI from now on", "good"); } catch (e) { toastError(e.message); }
}
/** The type to read it as: Auto-detect, or the one it was added with. */
function readAsSelect(r) {
  const sel = h("select", { "aria-label": "Read it as" }, new Option("Auto-detect", "auto"), ...schemas.filter((x) => !x.manual).map((x) => new Option(x.name + (x.builtin ? "" : " (custom)"), x.id)));
  const want = r.unread?.wanted ?? r.schema_id;
  sel.value = [...sel.options].some((o) => o.value === want) ? want : "auto";
  return sel;
}
/** At the top of a document no model has read, or may read: what that means, and what can be done. */
function aiStateCard(r) {
  const none = r.classification?.method === "none";
  if (!r.no_ai && !none) return null;
  const msg = h("div", { class: "meta", role: "status" });
  const sel = none && r.source ? readAsSelect(r) : null;
  const byHand = none ? h("button", { class: "btn", type: "button", onclick: () => { startEdit(); $("editView").scrollIntoView({ behavior: "smooth", block: "center" }); } }, r.edits?.length ? "Edit values" : "Fill in values") : null;
  const read = async (btn, body) => {
    if (r.edits?.length && !await ask("You filled in values by hand. Reading the document with AI replaces them. Continue?")) return;
    btn.disabled = true; msg.className = "meta"; msg.textContent = "Waiting for the model…";
    try {
      const job = await runJob(await post(`api/results/${r.id}/read`, { schema: sel.value, ...body }), (j) => { msg.textContent = j.status === "queued" ? `${waitText(j)}…` : `${readingText(j)}…`; });
      await reopen(job.result_id);
      if (job.unread) toast(job.unread, "warn", { title: "Still not read" });
    } catch (e) { msg.className = "error"; msg.textContent = e.message; btn.disabled = false; }
  };
  if (r.no_ai) {
    const allow = h("button", { class: "btn", type: "button" }, none && r.source ? "Read with AI…" : "Allow AI…");
    allow.onclick = async () => {
      const who = await aiReaderText();
      if (!await ask(none && r.source ? `This sends ${r.filename} to ${who} to be read, and allows AI for it from now on.` : `This allows summaries, answers and new readings of ${r.filename} by ${who}. Nothing is sent right now.`,
        { title: none && r.source ? "Read this document with AI?" : "Allow AI for this document?", ok: none && r.source ? "Read with AI" : "Allow AI" })) return;
      if (none && r.source) return read(allow, { allow_ai: true });
      try { await post(`api/results/${r.id}`, { no_ai: false }, "PATCH"); await reopen(r.id); } catch (e) { toastError(e.message); }
    };
    return h("div", { class: "banner calm" },
      h("strong", {}, icon("lock", "sm"), "Kept away from AI"),
      h("p", {}, none ? "No model has read this document, and none will. You can search its text, and fill in the values you want to sort and add up by." : r.classification?.method === "parser" || r.classification?.method === "table" ? "No AI model gets this document from now on. Its values were copied from the file." : "No AI model gets this document from now on. The values below were read before you marked it."),
      h("div", { class: "row" }, byHand, sel ? h("span", { class: "row", style: "gap:.4rem" }, sel, allow) : allow, h("button", { class: "link", type: "button", "data-faq": "faq-no-ai" }, "What this means")), msg);
  }
  const u = r.unread, hand = r.edits?.length;
  const now = h("button", { class: "btn primary", type: "button" }, "Read now");
  now.onclick = () => read(now, {});
  return h("div", { class: `banner${u ? "" : " calm"}` },
    h("strong", {}, icon(u ? "alert" : "info", "sm"), "Not read by AI yet"),
    h("p", {}, u?.why ? `${u.why} ` : "", hand ? "You filled in values by hand, so it's left alone unless you ask." : u?.retry ? "The file is safe here and you can search its text. It's read by itself as soon as that works." : u ? "The file is safe here and you can search its text. It isn't tried again by itself: use Read now." : "You can search its text. Read it now, or fill in the values yourself."),
    h("div", { class: "row" }, sel ? h("span", { class: "row", style: "gap:.4rem" }, sel, now) : null, byHand), msg);
}

/** Under the viewer title for every document the model read (not directly parsed ones): what was detected, and how to change it. */
function renderTypeBar(r) {
  const box = $("typeBar");
  if (r.classification?.method === "parser" || !r.source || (r.classification?.method === "none" && !r.no_ai)) { box.replaceChildren(); return; }
  box.replaceChildren(h("div", { style: "margin:.5rem 0" }, reassignControl(r, { always: true, onDone: async (id) => { view(await api("api/results/" + id)); loadHistory(); } })));
}

function renderBanner(r) {
  const box = $("banner"), state = aiStateCard(r);
  $("keepPrivate").hidden = r.no_ai === true;
  if (!r.needs_review || r.reviewed) { fill(box, state); return; }
  const approve = h("button", { class: "btn", type: "button" }, "Looks right");
  approve.onclick = async () => { await post(`api/results/${r.id}`, { reviewed: true }, "PATCH"); r.reviewed = true; renderBanner(r); loadHistory(); };
  approve.prepend(icon("check", "sm"));
  fill(box, state, h("div", { class: "banner", role: "status" },
    h("strong", { style: "display:flex;gap:.4rem;align-items:center" }, icon("alert", "sm"), "Please check this one"), h("ul", {}, (r.review_reasons || []).map((x) => h("li", {}, x))),
    h("div", { class: "row" }, approve, h("span", { class: "meta" }, "If the type above is wrong, change it there."))));
}

function renderSource(r) {
  const box = $("src");
  if (r.table && r.source) { renderTableSource(r, box); return; }
  const mime = r.source?.mime || "";
  const pages = mime === "application/pdf" ? r.source.pages || 1 : mime.startsWith("image/") ? 1 : 0;
  if (!pages) { box.replaceChildren(h("div", { class: "card meta" }, r.source ? "No page preview for this file type." : "The original file is not available.")); return; }
  const img = h("img", { alt: `Page of ${r.filename}` });
  img.onerror = () => { img.replaceWith(h("div", { class: "meta", style: "padding:2rem;line-height:1.4" }, "Could not load the page preview.")); };
  const wrap = h("div", { class: "page", id: "pageWrap" }, img, h("div", { id: "hlBox", hidden: true }));
  const label = h("span", { class: "meta" });
  const prev = h("button", { class: "btn", type: "button" }, "‹"), next = h("button", { class: "btn", type: "button" }, "›");
  prev.onclick = () => showPage(pageNo - 1); next.onclick = () => showPage(pageNo + 1);
  const bar = pages > 1 ? h("div", { class: "row", style: "margin-bottom:.4rem" }, prev, label, next) : null;
  const note = h("div", { class: "meta", id: "srcNote", style: "margin-top:.4rem" });
  box.replaceChildren(...[bar, wrap, note].filter(Boolean)); // replaceChildren(null) would print the text "null"
  box.pages = pages; box.label = label; box.prev = prev; box.next = next; box.img = img;
  showPage(1);
  if (r.grounding?.status !== "ok") note.textContent = r.grounding?.reason || "";
}
/**
 * A CSV / TSV that was read as a table: its rows as they are in the file, with the field each column went to under its
 * name. "Change matching" turns those into pickers; saving re-reads this file (no model) and is used for every later file
 * with the same columns. "Match again with AI" forgets the matching and asks the model once more.
 */
async function renderTableSource(r, box) {
  const t = r.table;
  const SRC = { model: "columns matched by the model and saved for files with these columns", saved: "saved column matching, no model used", you: "your column matching" };
  const status = h("span", { class: "meta" }, "Loading the table…");
  box.replaceChildren(h("div", { class: "card tview" }, status));
  let d;
  try { d = await api(`api/results/${r.id}/table?rows=200`); } catch (e) { status.textContent = e.message; status.className = "error"; return; }
  if (shown?.id !== r.id) return; // another document was opened meanwhile
  const byCol = new Map(d.mapping.map((c) => [c.column, c]));
  const kept = new Set(t.kept_columns ?? []);
  const label = (c) => (c ? `→ ${c.target}${c.negate ? " (sign flipped)" : ""}` : null);
  let editing = false;
  const msg = h("span", { class: "meta", role: "status" });

  const picker = (col) => {
    const cur = byCol.get(col);
    const sel = h("select", { "aria-label": `Field for column ${col}`, "data-col": col }, new Option("— not used", ""));
    const groups = [["Whole file", d.targets.filter((x) => x.scope === "document")]];
    for (const list of [...new Set(d.targets.filter((x) => x.scope === "row").map((x) => x.list))]) groups.push([`Each row (${list})`, d.targets.filter((x) => x.list === list)]);
    for (const [name, xs] of groups) {
      if (!xs.length) continue;
      const g = h("optgroup", { label: name });
      for (const x of xs) {
        g.append(new Option(x.target, x.target));
        if (x.type === "number" || x.type === "integer") g.append(new Option(`${x.target} (sign flipped)`, `${x.target}|-`));
      }
      sel.append(g);
    }
    sel.value = cur ? `${cur.target}${cur.negate ? "|-" : ""}` : "";
    return sel;
  };
  const draw = () => {
    const head = d.header.map((col) => {
      const c = byCol.get(col);
      return h("th", { class: c ? "" : "unused", title: c?.target ?? (kept.has(col) ? "Not matched to a field; kept under extensions" : "Not matched to a field") }, col,
        editing ? picker(col) : h("span", { class: `to${c ? "" : " none"}` }, label(c) ?? (kept.has(col) ? "kept in extensions" : "not used")));
    });
    const table = h("table", { class: "t" },
      h("thead", {}, h("tr", {}, h("th", { "aria-label": "Row" }, "#"), ...head)),
      h("tbody", {}, d.rows.map((row, i) => h("tr", {}, h("td", { class: "n" }, String(i + 1)), ...row.map((v) => h("td", { title: v.length > 30 ? v : null }, v))))));
    const more = d.total_rows > d.rows.length ? h("div", { class: "meta", style: "margin-top:.3rem" }, `First ${d.rows.length} of ${d.total_rows.toLocaleString()} rows shown; every row was read.`) : null;
    const remapBtn = h("button", { class: "btn sm", type: "button", title: "Forget the saved matching and ask the model to match the columns again (one small model call)" }, "Match again with AI");
    remapBtn.onclick = () => reread(`api/results/${r.id}/reclassify?schema=${encodeURIComponent(r.schema_id)}&remap=1`, "POST", null, "Matching the columns again…");
    const editBtn = h("button", { class: "btn sm", type: "button" }, "Change matching");
    editBtn.onclick = () => { editing = true; draw(); };
    const saveBtn = h("button", { class: "btn sm primary", type: "button" }, "Save and read again");
    saveBtn.onclick = () => {
      const columns = [...box.querySelectorAll("select[data-col]")].filter((s) => s.value).map((s) => {
        const [target, neg] = s.value.split("|");
        return { column: s.dataset.col, target, ...(neg ? { negate: true } : {}) };
      });
      reread(`api/results/${r.id}/table`, "PUT", { columns }, "Reading the file again with your matching…");
    };
    const cancelBtn = h("button", { class: "btn sm", type: "button" }, "Cancel");
    cancelBtn.onclick = () => { editing = false; msg.textContent = ""; draw(); };
    const buttons = editing ? [saveBtn, cancelBtn] : r.no_ai ? [editBtn] : [editBtn, remapBtn];
    box.replaceChildren(h("div", { class: "card tview" },
      h("div", { class: "head" }, h("strong", { class: "grow" }, `Table · ${plural(t.rows, "row")} · ${plural(d.header.length, "column")}`), ...buttons),
      h("div", { class: "meta", style: "margin:-.2rem 0 .5rem" }, editing
        ? "Pick the field for each column. Saved for this type and used for every file with these columns."
        : [`Read from the file cell by cell: ${SRC[t.mapping_source] ?? "columns matched to fields"}. `, h("button", { class: "link", type: "button", "data-faq": "faq-csv-how" }, "How tables are read")]),
      d.preamble?.length ? h("div", { class: "meta", style: "margin-bottom:.4rem" }, `Above the header: ${d.preamble.join(" · ")}`) : null,
      h("div", { class: "ttable" }, table), more, msg));
  };
  const reread = async (url, method, body, text) => {
    if (r.original_data && !await ask("You corrected this document by hand. Reading it again replaces your corrections. Continue?")) return;
    box.querySelectorAll("button, select").forEach((b) => { b.disabled = true; });
    msg.className = "meta"; msg.textContent = text;
    try {
      const job = await runJob(await api(url, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }));
      view(await api("api/results/" + job.result_id)); loadHistory();
    } catch (e) {
      msg.textContent = e.message; msg.className = "error";
      box.querySelectorAll("button, select").forEach((b) => { b.disabled = false; });
    }
  };
  draw();
}
function showPage(n) {
  const box = $("src");
  if (!box.pages) return;
  pageNo = Math.min(box.pages, Math.max(1, n));
  box.img.src = `api/results/${shown.id}/pages/${pageNo}`;
  if (box.label) { box.label.textContent = `Page ${pageNo} of ${box.pages}`; box.prev.disabled = pageNo <= 1; box.next.disabled = pageNo >= box.pages; }
  placeBox(); drawQuoteBoxes();
}
function placeBox() {
  const g = hlPath && shown?.grounding?.fields?.[hlPath];
  const b = $("hlBox");
  if (!b) return;
  if (!g || g.page !== pageNo) { b.hidden = true; return; }
  const [x, y, w, hh] = g.rect, pad = 0.004;
  b.style.left = `${(x - pad) * 100}%`; b.style.top = `${(y - pad) * 100}%`; b.style.width = `${(w + 2 * pad) * 100}%`; b.style.height = `${(hh + 2 * pad) * 100}%`;
  b.hidden = false;
}
function highlight(path) {
  hlPath = path;
  document.querySelectorAll(".val.active").forEach((e) => e.classList.remove("active"));
  document.querySelectorAll(`[data-path="${CSS.escape(path)}"]`).forEach((e) => e.classList.add("active"));
  const g = shown.grounding?.fields?.[path];
  const note = $("srcNote");
  if (!g) { if (note) note.textContent = "That value was not found in the document text — check it against the page."; placeBox(); return; }
  if (note) note.textContent = "";
  if (g.page !== pageNo) showPage(g.page); else placeBox();
  $("pageWrap")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function renderCore(r) {
  const c = r.core, def = schemas.find((x) => x.id === r.schema_id);
  if (!c) { $("ctiles").replaceChildren(); return; }
  const tiles = LOCATE_KEYS.filter(([k]) => c[k] != null).map(([k, label]) => {
    const path = def?.core?.[k], located = path && r.grounding?.fields?.[path];
    const value = (k === "total" || k === "ending_balance") ? money(c[k], c.currency) : String(c[k]);
    return h(located ? "button" : "div", { class: `ctile${located ? " loc" : ""}`, type: located ? "button" : null, title: located ? "Show on the page" : null, onclick: located ? () => highlight(path) : null },
      h("div", { class: "k" }, label), h("div", { class: "v" }, value));
  });
  $("ctiles").replaceChildren(...tiles);
}

function renderChecks(r) {
  const list = [...(r.validation?.errors || []).map((e) => ({ ...e, kind: "e" })), ...(r.validation?.warnings || []).map((e) => ({ ...e, kind: "w" }))];
  $("checks").replaceChildren(...list.map((x) => {
    const located = x.path && r.grounding?.fields?.[x.path];
    return h("li", { class: x.kind },
      h("span", { class: "ico", "aria-label": x.kind === "e" ? "Error" : x.soft ? "Note" : "Warning" }, x.kind === "e" ? "✕" : x.soft ? "ℹ" : "⚠"), // soft: worth saying, not a reason for review
      h("span", {}, x.message, x.path ? [" ", located ? h("button", { class: "link p", type: "button", onclick: () => highlight(x.path) }, x.path) : h("span", { class: "p" }, x.path)] : null));
  }));
}

/** "invoice_number" → "Invoice number", for showing field names as labels. */
const fieldLabelOf = (k) => { const t = String(k).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim(); return t ? t[0].toUpperCase() + t.slice(1) : k; };
const isLeaf = (v) => v === null || v === undefined || typeof v !== "object";
/**
 * What was read, as a readable form: one labelled row per value, groups as sections, lists of rows (line items,
 * transactions) as tables, label/value lists (extensions) as rows. A value that was located on the page can be clicked to
 * box it there (data-path is the same path the grounding uses).
 */
function renderFields(r) {
  const box = $("fieldsView");
  box.classList.remove("raw");
  const count = (v) => (v && typeof v === "object" ? Object.values(v).reduce((a, x) => a + count(x), 1) : 1);
  if (r.classification?.method === "parser" || count(r.data) > 3000) {
    box.classList.add("raw");
    box.replaceChildren(h("div", { class: "meta" }, r.classification?.method === "parser" ? "Healthcare files are parsed exactly; use the JSON tab to browse them." : "Large result: use the JSON tab."));
    setViewTab("json");
    return;
  }
  const fields = r.grounding?.fields || {};
  const leaf = (v, path) => {
    if (v === null || v === undefined || v === "") return h("span", { class: "null" }, "—");
    if (typeof v === "boolean") return h("span", { class: "val", "data-path": path }, v ? "Yes" : "No");
    const located = fields[path];
    return h("span", { class: `val${located ? " loc" : ""}`, "data-path": path, tabindex: located ? "0" : null, role: located ? "button" : null, title: located ? "Show on the page" : null,
      onclick: located ? () => highlight(path) : null, onkeydown: located ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); highlight(path); } } : null },
      typeof v === "number" ? num(v) : String(v));
  };
  const compact = (v) => (v == null ? "—" : typeof v === "object" ? (Array.isArray(v) ? v.map(compact).join(", ") : Object.values(v).filter((x) => x != null).map(compact).join(" · ")) || "—" : String(v));
  const row = (label, value) => h("div", { class: "fr" }, h("div", { class: "fl" }, label), h("div", { class: "fvv" }, value));
  const section = (label, n, body) => h("div", { class: "fsec" }, h("div", { class: "fsh" }, label, n != null ? h("span", { class: "n" }, `· ${num(n)}`) : null), body);
  const isKV = (a) => a.length && a.every((x) => x && typeof x === "object" && !Array.isArray(x) && "key" in x && "value" in x && Object.keys(x).length <= 3);
  const table = (items, path) => {
    const cols = [...new Set(items.flatMap((x) => (x && typeof x === "object" ? Object.keys(x) : [])))];
    const numeric = new Set(cols.filter((c) => items.some((x) => typeof x?.[c] === "number") && items.every((x) => x?.[c] == null || typeof x[c] === "number")));
    const wide = new Set(cols.filter((c) => items.some((x) => typeof x?.[c] === "string" && x[c].length > 26)));
    return h("div", { class: "ftable" }, h("table", { class: "t" },
      h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: numeric.has(c) ? "num" : null }, fieldLabelOf(c))))),
      h("tbody", {}, items.map((x, i) => h("tr", {}, cols.map((c) => {
        const v = x?.[c];
        return h("td", { class: numeric.has(c) ? "num" : wide.has(c) ? "wrap" : null }, isLeaf(v) ? leaf(v, `${path}[${i}].${c}`) : h("span", { class: "meta" }, compact(v)));
      }))))));
  };
  const block = (obj, path) => h("div", { class: "fv" }, Object.entries(obj).map(([k, v]) => {
    const p = path ? `${path}.${k}` : k, label = fieldLabelOf(k);
    if (k === "document_type" && !path) return null; // the type is shown above
    if (isLeaf(v)) return row(label, leaf(v, p));
    if (Array.isArray(v)) {
      if (!v.length) return row(label, h("span", { class: "null" }, "none"));
      if (v.every(isLeaf)) return row(label, h("div", { class: "chips" }, v.map((x, i) => h("span", { class: "tag" }, leaf(x, `${p}[${i}]`)))));
      if (isKV(v)) return section(label, v.length, h("div", { class: "fv" }, v.map((x, i) => row(fieldLabelOf(x.key), leaf(x.value, `${p}[${i}].value`)))));
      if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) return section(label, v.length, table(v, p));
      return section(label, v.length, h("div", { class: "fv" }, v.map((x, i) => (isLeaf(x) ? row(`#${i + 1}`, leaf(x, `${p}[${i}]`)) : section(`#${i + 1}`, null, block(x, `${p}[${i}]`))))));
    }
    const inner = Object.entries(v);
    if (!inner.length) return row(label, h("span", { class: "null" }, "none"));
    return section(label, null, block(v, p));
  }));
  box.replaceChildren(r.data && typeof r.data === "object" ? block(r.data, "") : h("div", { class: "fv" }, row("Value", leaf(r.data, ""))));
}

// ======================================================================= HISTORY & REVIEW
// ---- tags in use (for the filter row, autocomplete and the bulk bar)
let allTags = [];
async function refreshTags() {
  try { allTags = await api("api/tags"); } catch { return; }
  $("tagList").replaceChildren(...allTags.map((t) => h("option", { value: t.tag })));
  const libTag = $("libTag"), prev = libTag.value;
  libTag.replaceChildren(new Option("All tags", ""), new Option("Untagged", " untagged"), ...allTags.map((t) => new Option(`${t.tag} (${t.count})`, t.tag)));
  libTag.value = [...libTag.options].some((o) => o.value === prev) ? prev : "";
  renderBulk();
}

// ---- the library list: search (inside the documents too), type and tag filters, select several to tag at once
const selected = new Set();
let searchTimer = null;
// The list comes a page at a time (a library can hold thousands): "Show more" adds a page. Refreshing after a change
// keeps as many rows as were shown; changing the search or filters starts from the first page again.
const LIB_PAGE = 100;
let libShown = LIB_PAGE, libTotal = 0;
const selTags = new Map(); // id -> tags of each selected document (for "Tag to remove")
function libQuery() {
  const q = new URLSearchParams();
  const text = $("libSearch").value.trim(), type = $("libType").value, tag = $("libTag").value;
  if (text) q.set("q", text);
  if (type) q.set("type", type);
  if (tag === " untagged") q.set("untagged", "1"); else if (tag) q.set("tags", tag);
  if ($("libAi").value) q.set("ai", $("libAi").value);
  return { q, filtered: !!(text || type || tag || $("libAi").value) };
}
async function loadHistory({ reset = false } = {}) {
  if (reset) libShown = LIB_PAGE;
  const { q, filtered } = libQuery();
  q.set("limit", libShown);
  let page;
  try { page = await api("api/results/page?" + q); }
  catch (e) { $("history").replaceChildren(h("li", { class: "error" }, e.message)); return; }
  history = page.items; libTotal = page.total;
  for (const r of history) if (selected.has(r.id)) selTags.set(r.id, r.tags ?? []);
  setReviewCount(page.review.total);
  $("libCount").textContent = filtered ? `${num(page.total)} of ${plural(page.all, "document")}` : plural(page.all, "document");
  $("libNavCount").hidden = !page.all; $("libNavCount").textContent = numCompact(page.all);
  if (!page.all) setUploadPanel(true, false);
  const head = h("li", { class: "lhead", "aria-hidden": "true" }, h("span"), h("span"), h("span", {}, "Document"), h("span", {}, "Type"), h("span", { class: "num" }, "Amount"), h("span", {}, "Status"), h("span", { class: "num" }, "Added"), h("span"));
  renderLibNotice(page);
  const rows = history.length ? [head, ...history.map(libraryRow)] : [h("li", { class: "none" }, page.all
    ? h("div", { class: "empty" }, h("strong", {}, "Nothing matches"), h("div", { class: "meta", style: "margin-top:.3rem" }, "Try other words, or clear the filters."))
    : h("div", { class: "empty" }, h("div", { class: "ficon big", style: "margin:0 auto .6rem" }, icon("library")), h("strong", {}, "Your library is empty"),
      h("div", { class: "meta", style: "margin:.3rem 0 .8rem" }, "Add statements, bills, receipts, contracts, spreadsheets or photos. They're sorted and read for you."),
      h("button", { class: "btn primary", type: "button", onclick: () => openUpload() }, icon("upload", "sm"), "Upload documents")))];
  if (history.length < page.total) {
    const more = h("button", { class: "btn", type: "button" }, `Show more (${num(page.total - history.length)} more)`);
    more.onclick = () => { more.disabled = true; libShown += LIB_PAGE; loadHistory(); };
    rows.push(h("li", { class: "more" }, more));
  }
  $("history").replaceChildren(...rows);
  renderBulk();
  renderReview(page.review.items, page.review.total);
  if (shown) syncDocNav();
}
let waitTimer = null, waitingCount = 0;
/** Above the list: documents a model still has to read, and documents whose text can't be searched yet. */
function renderLibNotice(page) {
  waitingCount = page.waiting ?? 0;
  const sel = $("libAi");
  sel.hidden = !(waitingCount || page.kept_private || sel.value);
  const out = [];
  if (waitingCount) {
    const retry = h("button", { class: "btn sm", type: "button" }, "Try now");
    retry.onclick = async () => {
      retry.disabled = true;
      try { const { waiting } = await post("api/results/retry"); toast(waiting ? `Trying ${plural(waiting, "document")} again. This list updates by itself.` : "Nothing is left to try again.", "info"); } catch (e) { toastError(e.message); }
      retry.disabled = false; watchWaiting(4000);
    };
    out.push(h("div", { class: "notice warn" }, icon("alert", "sm"), h("span", { class: "grow" }, h("strong", {}, `${plural(waitingCount, "document")} not read by AI yet. `), "Saved and searchable; read by itself once the model answers."),
      sel.value === "waiting" ? null : h("button", { class: "link", type: "button", onclick: () => { sel.value = "waiting"; loadHistory({ reset: true }); } }, "Show"), retry));
    watchWaiting();
  }
  if (page.unindexed) {
    const go = h("button", { class: "btn sm", type: "button" }, "Make searchable");
    go.onclick = async () => {
      go.disabled = true;
      try { const job = await post("api/library/index"); if (job.id) await runJob(job, (j) => { if (j.progress) go.textContent = `Reading ${num(j.progress.done)} of ${num(j.progress.total)}…`; }); } catch (e) { toastError(e.message); }
      loadHistory();
    };
    out.push(h("div", { class: "notice" }, icon("info", "sm"), h("span", { class: "grow" }, `The full text of ${plural(page.unindexed, "older document")} can't be searched yet. It's read once from the original, without AI.`), go));
  }
  fill($("libNotice"), ...out);
}
/** While documents wait, look now and then whether that changed; the list is only redrawn when it did. */
function watchWaiting(ms = 20000) {
  clearTimeout(waitTimer);
  waitTimer = setTimeout(async () => {
    if (currentTab === "documents" && !document.hidden) {
      try {
        const p = await api("api/results/page?limit=1");
        if (p.waiting !== waitingCount) {
          await loadHistory();
          if (shown?.unread && !editState) { const r = await api("api/results/" + shown.id); if (!r.unread && shown?.id === r.id) view(r); }
          return;
        }
      } catch { /* next time */ }
    }
    if (waitingCount) watchWaiting();
  }, ms);
}
/** Where the searched words are in a document's text. */
function hitLine(r) {
  const { page, text, marks } = r.hit;
  return h("div", { class: "hitline" }, page ? h("span", { class: "pg" }, `p. ${page}`) : null, markedText(text, marks));
}
const openHit = (r) => {
  const { page, text, marks } = r.hit, [a, b] = marks[0] ?? [0, 0];
  openDoc(r.id, { page, passage: text, quote: text.slice(a, b) || null, found: true });
};
function libraryRow(r) {
  const c = r.core;
  const sub = [c?.vendor, c?.date ? dateShort(c.date) : null].filter(Boolean).join(" · ");
  const status = r.unread ? h("span", { class: "badge warn", title: r.unread.why }, h("span", { class: "dot" }), "Waiting")
    : r.needs_review && !r.reviewed ? h("span", { class: "badge warn" }, h("span", { class: "dot" }), "Review")
    : c?.kind === "payable" && c?.total != null ? (r.paid ? h("span", { class: "badge good" }, h("span", { class: "dot" }), "Paid") : h("span", { class: "badge" }, h("span", { class: "dot" }), "Unpaid"))
    : h("span", { class: "badge good" }, h("span", { class: "dot" }), "Ready");
  const open = () => (r.hit ? openHit(r) : openDoc(r.id));
  const del = h("button", { class: "btn ghost sm icon del", title: "Delete", "aria-label": `Delete ${r.filename}`, type: "button", onclick: () => deleteDoc(r) }, icon("trash", "sm"));
  const box = h("input", { type: "checkbox", "aria-label": `Select ${r.filename}`, checked: selected.has(r.id) });
  const li = h("li", { class: `doc${selected.has(r.id) ? " sel" : ""}` });
  box.onchange = () => { if (box.checked) { selected.add(r.id); selTags.set(r.id, r.tags ?? []); } else { selected.delete(r.id); selTags.delete(r.id); } li.classList.toggle("sel", box.checked); renderBulk(); };
  const tags = (r.tags ?? []).slice(0, 4).map((t) => h("span", { class: "tchip" }, t));
  const headline = r.summary?.headline ? h("div", { class: "headline" }, h("span", { class: "aibadge" }, "AI"), " ", r.summary.headline) : null;
  li.append(box, fileIcon(r),
    h("div", { class: "grow", onclick: () => open(), role: "link", tabindex: "0", onkeydown: (e) => { if (e.key === "Enter") open(); } },
      h("span", { class: "name", title: r.filename }, r.filename), r.hit ? hitLine(r) : headline,
      sub || tags.length || r.no_ai ? h("div", { class: "sub" }, r.no_ai ? h("span", { class: "tchip private", title: "Kept away from AI" }, icon("lock", "sm"), "No AI") : null, sub ? h("span", {}, sub) : null, tags) : null),
    noTypeYet(r) ? h("span", { class: "meta" }, "not sorted yet") : typeBadge(r.schema_id, r.schema_name),
    h("span", { class: "amt" }, c?.total != null ? money(c.total, c.currency) : c?.ending_balance != null ? money(c.ending_balance, c.currency) : h("span", { class: "meta" }, "—")),
    h("span", { class: "stat" }, status),
    h("span", { class: "when", title: new Date(r.created).toLocaleString() }, dateShort(r.created)),
    del);
  return li;
}
$("libSearch").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadHistory({ reset: true }), 250); };
$("libType").onchange = () => loadHistory({ reset: true });
$("libTag").onchange = () => loadHistory({ reset: true });
$("libAi").onchange = () => loadHistory({ reset: true });

function renderBulk() {
  const n = selected.size;
  $("bulk").hidden = !n;
  if (!n) return;
  $("bulkCount").textContent = `${n} selected`;
  const onSel = new Set([...selected].flatMap((id) => selTags.get(id) ?? []));
  $("bulkRemove").replaceChildren(new Option("Tag to remove", ""), ...[...onSel].sort().map((t) => new Option(t, t)));
  $("bulkRemoveBtn").disabled = !onSel.size;
  $("bulkNoAi").textContent = $("libAi").value === "off" ? "Allow AI" : "Keep from AI"; // among the private ones, the way back
}
$("bulkNoAi").onclick = async () => {
  const ids = [...selected], on = $("libAi").value !== "off", n = plural(ids.length, "document");
  if (!ids.length) return;
  if (!await ask(on ? `From now on no AI model gets the ${n}: no summaries, no answers from them, no reading them again. You can still search them and edit their values.`
    : `This allows summaries, answers and readings by ${await aiReaderText()} for the ${n}. Nothing is sent right now: open one and use Read now.`, { title: on ? `Keep ${n} away from AI?` : `Allow AI for ${n}?`, ok: on ? "Keep away from AI" : "Allow AI" })) return;
  try {
    await post("api/results/no-ai", { ids, no_ai: on });
    selected.clear(); selTags.clear();
    toast(on ? `${n} kept away from AI` : `AI allowed for ${n}`, "good");
  } catch (e) { toastError(e.message); }
  loadHistory();
};
async function bulkTag(body) {
  $("bulkMsg").textContent = ""; $("bulkMsg").className = "meta";
  try {
    const out = await post("api/results/tags", { ids: [...selected], ...body });
    $("bulkMsg").textContent = `Updated ${plural(out.updated, "document")}`;
    await loadHistory(); refreshTags();
    if (shown && selected.has(shown.id)) view(await api("api/results/" + shown.id));
  } catch (e) { $("bulkMsg").textContent = e.message; $("bulkMsg").className = "error"; }
}
$("bulkAddBtn").onclick = () => { const v = $("bulkAdd").value.split(",").map((x) => x.trim()).filter(Boolean); if (v.length) { bulkTag({ add: v }); $("bulkAdd").value = ""; } };
$("bulkAdd").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("bulkAddBtn").click(); } };
$("bulkRemoveBtn").onclick = () => { if ($("bulkRemove").value) bulkTag({ remove: [$("bulkRemove").value] }); };
$("bulkAll").onclick = async () => { // every match, not only the rows shown
  const { q } = libQuery(); q.set("limit", 1); q.set("ids", "1");
  try { for (const r of (await api("api/results/page?" + q)).ids) { selected.add(r.id); selTags.set(r.id, r.tags); } } catch (e) { toastError(e.message); }
  loadHistory();
};
$("bulkNone").onclick = () => { selected.clear(); selTags.clear(); loadHistory(); };
$("bulkDelete").onclick = async () => {
  const ids = [...selected];
  if (!ids.length || !(await ask(`Delete ${plural(ids.length, "document")} and their original files? This can't be undone.`, { ok: `Delete ${num(ids.length)}` }))) return;
  let done = 0;
  for (const id of ids) {
    try { await api("api/results/" + id, { method: "DELETE" }); done++; selected.delete(id); selTags.delete(id); if (shown?.id === id) closeViewer(); }
    catch (e) { toastError(e.message); break; }
  }
  toast(`Deleted ${plural(done, "document")}`, "good");
  loadHistory(); refreshTags();
};

function renderReview(pending, total = pending.length) {
  const box = $("reviewList");
  if (!pending.length) { box.replaceChildren(h("div", { class: "card empty" }, "Nothing needs review. ✓")); return; }
  const note = total > pending.length ? h("div", { class: "meta" }, `Showing the newest ${num(pending.length)} of ${num(total)}. Check these, and the next ones appear.`) : null;
  box.replaceChildren(...(note ? [note] : []), ...pending.map((r) => {
    const mime = r.source?.mime || "";
    const thumb = mime === "application/pdf" || mime.startsWith("image/")
      ? h("img", { src: `api/results/${r.id}/pages/1`, alt: `First page of ${r.filename}`, loading: "lazy" }) : h("div", { class: "noimg" }, "no preview");
    const approve = h("button", { class: "btn", type: "button" }, "Looks right");
    approve.onclick = async () => { await post(`api/results/${r.id}`, { reviewed: true }, "PATCH"); loadHistory(); if (!$("tab-dashboard").hidden) loadHome(); };
    const open = h("button", { class: "link", type: "button", onclick: () => openDoc(r.id) }, "Open");
    const full = r; // list entries carry everything the control needs
    return h("div", { class: "card rcard" }, thumb, h("div", {},
      h("div", { class: "row" }, h("strong", { class: "grow" }, r.filename), h("span", { class: "tag" }, r.schema_name)),
      h("ul", { style: "margin:.4rem 0 .6rem 1.1rem;padding:0" }, (r.review_reasons || []).map((x) => h("li", {}, x))),
      h("div", { class: "row" }, r.classification?.method !== "parser" && r.source ? reassignControl(full, { onDone: () => loadHistory() }) : null, approve, open)));
  }));
}

// ======================================================================= USERS (admin)
function showSecret(title, who, password) {
  const dlg = $("dlg");
  const copy = h("button", { class: "btn", type: "button" }, "Copy");
  copy.onclick = async () => { try { await navigator.clipboard.writeText(password); copy.textContent = "Copied"; } catch { copy.textContent = "Select and copy it"; } };
  dlg.replaceChildren(h("h2", {}, title),
    h("p", {}, "Give this one-time password to ", h("strong", {}, who), ". They must choose their own at first sign-in. It is not shown again."),
    h("div", { class: "row" }, h("div", { class: "secret grow" }, password), copy),
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:1rem" }, h("button", { class: "btn primary", type: "button", onclick: () => dlg.close() }, "Done")));
  dlg.showModal();
}
const userMsg = (text, cls = "meta") => { $("userMsg").replaceChildren(text ? h("div", { class: cls, style: "margin-top:.4rem" }, text) : ""); };

$("newUserForm").onsubmit = async (e) => {
  e.preventDefault();
  userMsg("");
  try {
    const out = await post("api/users", { username: $("nuName").value, role: $("nuRole").value, ...($("nuPass").value ? { password: $("nuPass").value } : {}) });
    $("nuName").value = $("nuPass").value = "";
    if (out.password) showSecret("User created", out.user.username, out.password);
    else userMsg(`Created ${out.user.username}. They will be asked to choose a new password at first sign-in.`, "ok");
    loadUsers();
  } catch (err) { userMsg(err.message, "error"); }
};

/** Users tab: the AI connection an admin shares with every account (each account chooses it in its own settings). */
async function loadOrgConnection() {
  try { $("orgConn").replaceChildren(connectionBox(await api("api/org-connection"), { shared: true })); }
  catch (e) { $("orgConn").replaceChildren(h("div", { class: "error" }, e.message)); }
}
/** The badge on Users: accounts waiting for an admin's approval. */
function setUsersCount(users) {
  const n = users.filter((u) => u.pending).length;
  $("usersCount").hidden = !n;
  $("usersCount").textContent = n;
}
const REGISTRATION_SAID = { closed: "Only admins can create accounts now.", approval: "Anyone can ask for an account now; you approve each one below.", open: "Anyone who can open this page can create an account now." };
// Picking an option only marks it; "Save changes" applies it (opening sign-up is too much for one stray click).
let savedRegistration = null;
const regRadios = () => [...document.querySelectorAll('input[name="registration"]')];
const regChosen = () => regRadios().find((r) => r.checked)?.value ?? null;
const regMsg = (text, cls) => $("regMsg").replaceChildren(text ? h("span", { class: cls }, text) : "");
function showRegistration(mode) {
  savedRegistration = mode;
  for (const r of regRadios()) r.checked = r.value === mode;
  $("regSave").disabled = true;
}
async function loadRegistration() {
  if (savedRegistration && regChosen() !== savedRegistration) return; // keep a choice not saved yet
  try { showRegistration((await api("api/registration")).registration); regMsg(""); }
  catch (e) { regMsg(e.message, "error"); }
}
for (const r of regRadios()) r.onchange = () => {
  const changed = regChosen() !== savedRegistration;
  $("regSave").disabled = !changed;
  regMsg(changed ? "Not saved yet." : "", "meta");
};
$("regSave").onclick = async () => {
  const mode = regChosen();
  if (!mode || mode === savedRegistration) return;
  $("regSave").disabled = true;
  try {
    showRegistration((await post("api/registration", { registration: mode }, "PUT")).registration);
    regMsg(REGISTRATION_SAID[savedRegistration], "ok");
  } catch (e) { $("regSave").disabled = false; regMsg(e.message, "error"); }
};

async function loadUsers() {
  let users;
  loadRegistration();
  try { users = await api("api/users"); } catch (e) { $("userList").replaceChildren(h("div", { class: "error" }, e.message)); return; }
  setUsersCount(users);
  users.sort((a, b) => b.pending - a.pending); // waiting for approval first
  const act = async (u, body, confirmText) => {
    if (confirmText && !await ask(confirmText)) return;
    try {
      const out = await post(`api/users/${u.id}`, body, "PATCH");
      if (out.password) showSecret("Password reset", u.username, out.password);
      loadUsers();
    } catch (e) { userMsg(e.message, "error"); }
  };
  const remove = async (u) => {
    const typed = await askText(`Delete ${u.username} and all ${plural(u.documents, "document")} in their library? This can't be undone.\n\nType the username to confirm:`);
    if (typed == null) return;
    if (typed.trim().toLowerCase() !== u.username) { userMsg("The username didn't match; nothing was deleted.", "error"); return; }
    try { const out = await api(`api/users/${u.id}`, { method: "DELETE" }); userMsg(`Deleted ${u.username} (${plural(out.documents_deleted, "document")}).`, "ok"); loadUsers(); }
    catch (e) { userMsg(e.message, "error"); }
  };
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : "never");
  $("userList").replaceChildren(h("table", { class: "t" },
    h("thead", {}, h("tr", {}, h("th", {}, "User"), h("th", {}, "Role"), h("th", {}, "Status"), h("th", { class: "num" }, "Documents"), h("th", {}, "Last sign-in"), h("th", {}, ""))),
    h("tbody", {}, users.map((u) => {
      const self = u.id === me.id;
      const status = u.pending ? statusChip("warn", "◷", "waiting for approval") : u.disabled ? statusChip("crit", "⊘", "disabled") : u.must_change_password ? statusChip("warn", "◷", "must set password") : statusChip("good", "✓", "active");
      const actions = self ? h("span", { class: "meta" }, "you") : u.pending ? h("div", { class: "row" },
        h("button", { class: "btn sm primary", type: "button", onclick: () => act(u, { disabled: false }) }, "Approve"),
        h("button", { class: "btn sm", type: "button", onclick: () => remove(u) }, "Delete")) : h("div", { class: "row" },
        h("button", { class: "btn sm", type: "button", onclick: () => act(u, { role: u.role === "admin" ? "user" : "admin" }) }, u.role === "admin" ? "Make user" : "Make admin"),
        h("button", { class: "btn sm", type: "button", onclick: () => act(u, { reset_password: true }, `Reset ${u.username}'s password? They are signed out and get a one-time password.`) }, "Reset password"),
        h("button", { class: "btn sm", type: "button", onclick: () => act(u, { disabled: !u.disabled }, u.disabled ? null : `Disable ${u.username}? They are signed out and can't sign in until enabled.`) }, u.disabled ? "Enable" : "Disable"),
        h("button", { class: "btn sm", type: "button", onclick: () => remove(u) }, "Delete"));
      return h("tr", {}, h("td", {}, h("strong", {}, u.username), u.signed_up ? h("div", { class: "meta" }, "signed up") : null), h("td", {}, u.role), h("td", {}, status), h("td", { class: "num" }, String(u.documents)), h("td", {}, when(u.last_login)), h("td", {}, actions));
    }))));
}

// ======================================================================= boot
// ======================================================================= EXPLORE (overview, reports) + ASK
// The data: a document type, and what a row is (a document, or a row of a table inside it: a transaction, a lifter's
// result). Filters narrow the rows. Two views of the same rows:
// - Overview: every field profiled (spread of numbers, most common values, date range, how often filled). Clicking a
//   value or a bar filters to it; "Group by this" / "Rank by this" jump to a report.
// - Report: chosen columns, or grouped with totals, or a cross-table (group by one column, split by another), as a table
//   or a chart (bars for groups, a scatter plot for two number columns).
// The server checks and runs the definition (POST /api/explore, /api/explore/profile) and sends back the cleaned-up one.
// Typing never redraws the box being typed in: text inputs change the definition in place and run it once typing pauses.
// "Ask" has the model write the definition from a question; the numbers come from the server.
let xcat = null, xspec = pref.get("exploreSpec", null), xres = null, xprof = null, xReportId = pref.get("exploreReport", null), xAsk = null;
let xView = pref.get("exploreView", "overview") === "report" ? "report" : "overview", xChartOn = false, xChartOpt = {}, xAggFn = "sum", xTimer = null, xSeq = 0;
const OP_LABEL = { eq: "is", ne: "is not", contains: "contains", gt: ">", gte: "≥", lt: "<", lte: "≤", empty: "is empty", notempty: "is not empty" };
const FN_LABEL = { sum: "Total", avg: "Average", median: "Median", min: "Lowest", max: "Highest", distinct: "Distinct" };
const FN_HINT = { sum: "Total of…", avg: "Average of…", median: "Median of…", min: "Lowest…", max: "Highest…", distinct: "How many different…" };
const TYPE_WORD = { number: "number", text: "text", date: "date", boolean: "yes / no", list: "list" };
const TYPED_DELAY = 450; // ms after the last keystroke

const xType = (spec = xspec) => xcat?.types.find((t) => t.id === spec?.type) ?? null;
const xTable = (spec = xspec) => (spec?.source && spec.source !== "documents" ? xType(spec)?.tables.find((t) => t.path === spec.source) ?? null : null);
function xColumns(spec = xspec) {
  const t = xType(spec), tb = xTable(spec);
  return [...(tb ? tb.columns : t?.columns ?? []), ...xcat.specials];
}
const xCol = (p, spec = xspec) => xColumns(spec).find((c) => c.path === p) ?? { path: p, label: fieldLabel(p.replace(/^@|^doc:/, "")), type: "text" };
const aggText = (a, spec = xspec) => (a.fn === "distinct" ? `Distinct ${xCol(a.path, spec).label.toLowerCase()}` : a.fn === "sum" && /^total\b/i.test(xCol(a.path, spec).label) ? xCol(a.path, spec).label : `${FN_LABEL[a.fn]} ${xCol(a.path, spec).label.toLowerCase()}`);
const stableJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const blankSpec = (type) => ({ type, source: "documents", columns: [], filters: {} });
const nPlural = (n, w) => `${num(n)} ${w}${n === 1 ? "" : "s"}`;

async function loadExplore() {
  try { xcat = await api("api/explore/catalog"); } catch (e) { fill($("xControls"), h("div", { class: "error" }, e.message)); return; }
  if (!xcat.types.length) {
    fill($("xControls"), h("div", { class: "meta" }, "Nothing to explore yet."));
    fill($("xResult"), h("div", { class: "card empty" }, "Add documents in the ", h("button", { class: "link", onclick: () => showTab("documents") }, "Library"), " to explore them."));
    return;
  }
  if (xReportId && !xcat.reports.some((r) => r.id === xReportId)) xReportId = null;
  // "Open in Explore" on a Dashboard widget: open that saved report
  if (!xspec && xReportId) { xspec = structuredClone(xcat.reports.find((r) => r.id === xReportId).spec); xView = "report"; pref.set("exploreView", "report"); }
  if (!xspec || (xspec.type !== "*" && !xType())) xspec = blankSpec(xcat.types[0].id);
  if (xspec.source !== "documents" && !xTable()) xspec.source = "documents";
  // drop anything the library no longer has (a field from a deleted custom type)
  const ok = new Set(xColumns().map((c) => c.path));
  xspec.columns = (xspec.columns ?? []).filter((p) => ok.has(p));
  if (xspec.filters?.where) xspec.filters.where = xspec.filters.where.filter((w) => ok.has(w.path));
  if (xspec.group && !ok.has(xspec.group.by)) delete xspec.group;
  if (xspec.group?.split && !ok.has(xspec.group.split.by)) delete xspec.group.split;
  if (xspec.group) xspec.group.aggs = (xspec.group.aggs ?? []).filter((a) => ok.has(a.path));
  renderXControls();
  xSchedule(0);
}

/** Run the current definition after `delay` ms; anything newer cancels it (and any answer still on its way). */
function xSchedule(delay = 0) {
  const seq = ++xSeq;
  clearTimeout(xTimer);
  $("xResult").classList.add("loading");
  xTimer = setTimeout(() => runExplore(seq), delay);
}
function setSpec(mutator, { keepAsk = false, render = true, delay = 0 } = {}) {
  xspec = structuredClone(xspec);
  mutator(xspec);
  if (!keepAsk) xAsk = null;
  if (render) renderXControls();
  xSchedule(delay);
}
/** For text boxes: change the definition, don't redraw the panel, run once typing pauses. */
const typed = (mutator) => setSpec(mutator, { keepAsk: true, render: false, delay: TYPED_DELAY });
function xSetView(v) {
  if (xView === v) return;
  xView = v; pref.set("exploreView", v);
  renderXControls(); xSchedule(0);
}

async function runExplore(seq) {
  const spec = xspec, view = xView;
  try {
    const res = await post(view === "overview" ? "api/explore/profile" : "api/explore", { spec });
    if (seq !== xSeq) return;
    const changed = stableJson(res.spec) !== stableJson(spec);
    xspec = res.spec;
    pref.set("exploreSpec", xspec);
    if (view === "overview") xprof = res; else xres = res;
    if (changed) renderXControls(); // only when the server filled something in (default columns); never mid-typing otherwise
    else updateXCount();
    renderXResult();
  } catch (e) {
    if (seq !== xSeq) return;
    fill($("xResult"), h("div", { class: "card" }, h("div", { class: "error" }, e.message),
      h("button", { class: "link", type: "button", onclick: () => { xspec = null; xReportId = null; loadExplore(); } }, "Start over")));
  }
  $("xResult").classList.remove("loading");
}

// ---- the panel on the left
/** A column picker, grouped: the row's own fields, the document's fields, and what every document has. */
function colSelect(label, value, list, onchange, { first, key, extra = {}, table } = {}) {
  const tb = table === undefined ? xTable() : table;
  const groups = [
    ["row", tb ? `Each row (${tb.label.toLowerCase()})` : "Fields"],
    ["document", tb ? "The document it is on" : "Fields"],
    ["general", "Every document"],
  ];
  const e = h("select", { "aria-label": label, "data-k": key, ...extra });
  if (first) e.append(new Option(first, ""));
  for (const [scope, name] of groups) {
    const items = list.filter((c) => (c.scope ?? "document") === scope);
    if (!items.length) continue;
    const og = h("optgroup", { label: name });
    for (const c of items) og.append(new Option(c.label, c.path));
    e.append(og);
  }
  e.value = value ?? "";
  e.onchange = () => onchange(e.value);
  return e;
}
const plainSelect = (label, value, options, onchange, extra = {}) => {
  const e = h("select", { "aria-label": label, ...extra }, options.map(([v, txt]) => new Option(txt, v)));
  e.value = value ?? "";
  e.onchange = () => onchange(e.value);
  return e;
};

/** Redraw the panel, keeping the focus (and the caret) where it was. */
function renderXControls() {
  const box = $("xControls"), a = document.activeElement;
  const key = box.contains(a) ? a.dataset?.k : null;
  let caret = null;
  try { caret = key && a.selectionStart != null ? [a.selectionStart, a.selectionEnd] : null; } catch { /* date inputs */ }
  buildXControls(box);
  if (!key) return;
  const e = box.querySelector(`[data-k="${CSS.escape(key)}"]`);
  if (!e) return;
  e.focus();
  if (caret) try { e.setSelectionRange(...caret); } catch { /* not a text box */ }
}
function updateXCount() {
  const el = $("xCount");
  if (!el) return;
  const r = xView === "overview" ? xprof : xres, tb = xTable();
  if (!r || r.spec?.type !== xspec.type || r.spec?.source !== xspec.source) { el.textContent = ""; return; }
  const rows = xView === "overview" ? r.rows : r.matched;
  el.textContent = tb ? `${nPlural(rows, "row")} from ${nPlural(r.documents, "document")} match` : `${nPlural(r.documents, "document")} match`;
}

/** Switch between one row per document and one row per table row, keeping the conditions that still make sense. */
function setSource(s, v) {
  const toTable = v !== "documents", fromTable = s.source !== "documents";
  const move = (p) => {
    if (p.startsWith("@")) return p;
    if (fromTable && !toTable) return p.startsWith("doc:") ? p.slice(4) : null;
    if (!fromTable && toTable) return `doc:${p}`;
    return p.startsWith("doc:") ? p : null;
  };
  s.filters = { ...s.filters, where: (s.filters.where ?? []).map((w) => ({ ...w, path: move(w.path) })).filter((w) => w.path) };
  s.source = v; s.columns = []; delete s.group; delete s.sort;
}

/** The Filter section, shared by Explore and Trends: dates, text, tags and conditions. Text boxes go through `typed`
 * (no redraw while typing); `set` changes the definition and redraws; `run` runs it now. */
function filterParts(spec, { cols, table, set, typed, run, dates = true }) {
  const f = spec.filters ?? {};
  const dateIn = (key, label) => {
    const e = h("input", { type: "date", value: f[key] ?? "", "aria-label": label, "data-k": key });
    e.oninput = e.onchange = () => { if (e.value && !/^\d{4}-\d{2}-\d{2}$/.test(e.value)) return; typed((s) => { s.filters = { ...s.filters }; if (e.value) s.filters[key] = e.value; else delete s.filters[key]; }); };
    return h("label", { class: "meta" }, label, e);
  };
  const textIn = h("input", { type: "search", value: f.text ?? "", placeholder: table ? "Text anywhere in the row" : "Text anywhere in the document", "aria-label": "Text filter", "data-k": "text" });
  textIn.oninput = () => typed((s) => { s.filters = { ...s.filters }; if (textIn.value.trim()) s.filters.text = textIn.value; else delete s.filters.text; });
  textIn.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } };
  const tagIn = h("input", { value: (f.tags ?? []).join(", "), placeholder: "Tags (comma-separated)", list: "tagList", "aria-label": "Only documents with these tags", autocomplete: "off", "data-k": "tags" });
  tagIn.onchange = () => set((s) => { s.filters = { ...s.filters }; const tg = tagIn.value.split(",").map((x) => x.trim()).filter(Boolean); if (tg.length) s.filters.tags = tg; else { delete s.filters.tags; delete s.filters.match; } }, { keepAsk: true });
  const conds = (f.where ?? []).map((w, i) => {
    const upd = (fn, opts) => set((s) => { s.filters = { ...s.filters, where: s.filters.where.map((x, j) => (j === i ? fn({ ...x }) : x)) }; }, { keepAsk: true, ...opts });
    const c = xCol(w.path, spec);
    const val = h("input", { value: w.value ?? "", "aria-label": `Value for ${c.label}`, hidden: ["empty", "notempty"].includes(w.op) || null, type: c.type === "date" ? "date" : "text", inputmode: c.type === "number" ? "decimal" : null, placeholder: "value", "data-k": `w${i}v`, list: c.choices ? `xch${i}` : null });
    val.oninput = () => typed((s) => { s.filters = { ...s.filters, where: s.filters.where.map((x, j) => (j === i ? { ...x, value: val.value } : x)) }; });
    val.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } };
    const ops = c.type === "number" || c.type === "date" ? ["eq", "ne", "gt", "gte", "lt", "lte", "empty", "notempty"] : c.type === "boolean" ? ["eq", "ne", "empty", "notempty"] : ["contains", "eq", "ne", "empty", "notempty"];
    return h("div", { class: "xcond" },
      colSelect("Column", w.path, cols, (v) => upd((x) => ({ ...x, path: v }), { delay: 0 }), { key: `w${i}p`, table }),
      plainSelect("Comparison", w.op, [...new Set([w.op, ...ops])].map((o) => [o, OP_LABEL[o]]), (v) => upd((x) => ({ ...x, op: v, value: ["empty", "notempty"].includes(v) ? undefined : x.value ?? "" })), { "data-k": `w${i}o` }),
      val, c.choices ? h("datalist", { id: `xch${i}` }, c.choices.map((ch) => new Option(ch))) : null,
      h("button", { class: "x", type: "button", "aria-label": "Remove condition", onclick: () => set((s) => { s.filters = { ...s.filters, where: s.filters.where.filter((_, j) => j !== i) }; }, { keepAsk: true }) }, "✕"));
  });
  const addCond = colSelect("Add a condition", "", cols, (v) => v && set((s) => {
    const c = xCol(v, spec);
    s.filters = { ...s.filters, where: [...(s.filters.where ?? []), { path: v, op: c.type === "number" || c.type === "date" ? "gte" : c.type === "boolean" ? "eq" : "contains", value: "" }] };
  }, { keepAsk: true }), { first: "+ Add a condition…", key: "addcond", table });

  return [h("h3", {}, "Filter"), dates ? h("div", { class: "two" }, dateIn("from", "From"), dateIn("to", "To")) : null,
    dates ? h("div", { style: "height:.35rem" }) : null, textIn, h("div", { style: "height:.35rem" }), tagIn,
    (f.tags ?? []).length > 1 ? h("label", { class: "meta check", style: "display:flex;gap:.3rem;margin-top:.2rem" }, (() => { const c = h("input", { type: "checkbox" }); c.checked = f.match === "all"; c.onchange = () => set((s) => { s.filters = { ...s.filters, match: c.checked ? "all" : "any" }; }, { keepAsk: true }); return c; })(), "must have every tag") : null,
    h("div", { style: "height:.35rem" }), ...conds, addCond];
}

function buildXControls(box) {
  const spec = xspec, t = xType();
  const cols = xColumns();
  const report = xView === "report";

  // saved reports
  const reports = xcat.reports;
  const rsel = plainSelect("Saved report", xReportId ?? "", [["", reports.length ? "— Unsaved —" : "No saved reports yet"], ...reports.map((r) => [r.id, r.name])], (v) => {
    xReportId = v || null; pref.set("exploreReport", xReportId);
    const r = reports.find((x) => x.id === v);
    if (r) { xspec = structuredClone(r.spec); xAsk = null; xView = "report"; pref.set("exploreView", "report"); renderXControls(); xSchedule(0); } else renderXControls();
  });
  const saveBtn = h("button", { class: "btn sm", type: "button", onclick: () => saveReport(false) }, xReportId ? "Save" : "Save…");
  const saveAs = xReportId ? h("button", { class: "btn sm", type: "button", onclick: () => saveReport(true) }, "Save as…") : null;
  const del = xReportId ? h("button", { class: "btn sm", type: "button", onclick: deleteReport }, "Delete") : null;
  const newBtn = h("button", { class: "btn sm", type: "button", title: "Clear filters, columns and grouping", onclick: () => { xReportId = null; pref.set("exploreReport", null); xAsk = null; xspec = { ...blankSpec(spec.type), source: spec.source }; renderXControls(); xSchedule(0); } }, "Reset");

  // the data
  const typeSel = plainSelect("Documents", spec.type, [["*", "All document types"], ...xcat.types.map((x) => [x.id, `${x.name} (${x.count})`])],
    (v) => setSpec((s) => { Object.assign(s, blankSpec(v)); s.filters = { ...spec.filters, where: [] }; delete s.group; delete s.sort; }), { "data-k": "type" });
  const rowsSel = plainSelect("One row per", spec.source, [["documents", "Document"], ...(t?.tables ?? []).map((x) => [x.path, `Row of ${x.label.toLowerCase()}`])],
    (v) => setSpec((s) => setSource(s, v)), { disabled: !t?.tables.length || null, "data-k": "source" });

  const parts = [
    h("h3", {}, "Data"), typeSel, h("div", { style: "height:.35rem" }), h("label", { class: "meta" }, "One row per", rowsSel),
    h("div", { class: "meta", id: "xCount", role: "status", style: "margin-top:.3rem" }),
    ...filterParts(spec, { cols, table: xTable(), set: setSpec, typed, run: () => xSchedule(0) }),
  ];

  if (!report) {
    parts.push(h("p", { class: "meta xhint" }, "Click a value or a bar in the overview to filter to it. ",
      h("button", { class: "link", type: "button", onclick: () => xSetView("report") }, "Report"), " lists the rows, totals them by group, or compares two columns in a cross-table. ",
      h("button", { class: "link", type: "button", "data-faq": "faq-explore-how" }, "Tips for Explore")));
  } else {
    // columns (not used when grouped: the groups decide the columns)
    const g = spec.group;
    if (!g) {
      const colList = h("div", { class: "xlist" }, spec.columns.map((p, i) => h("div", { class: "xitem" }, h("span", { class: "grow", title: xCol(p).label }, xCol(p).label),
        h("button", { type: "button", "aria-label": `Move ${xCol(p).label} up`, disabled: i === 0 || null, onclick: () => setSpec((s) => { s.columns.splice(i - 1, 0, s.columns.splice(i, 1)[0]); }, { keepAsk: true }) }, "↑"),
        h("button", { type: "button", "aria-label": `Remove ${xCol(p).label}`, disabled: spec.columns.length < 2 || null, onclick: () => setSpec((s) => { s.columns.splice(i, 1); if (s.sort?.by === p) delete s.sort; }, { keepAsk: true }) }, "✕"))));
      const addCol = colSelect("Add a column", "", cols.filter((c) => !spec.columns.includes(c.path)), (v) => v && setSpec((s) => { s.columns.push(v); }, { keepAsk: true }), { first: "+ Add a column…", key: "addcol" });
      parts.push(h("h3", {}, "Columns"), colList, addCol);
    }

    // grouping
    const groupSel = colSelect("Group by", g?.by ?? "", cols, (v) => setSpec((s) => {
      delete s.sort;
      if (!v) { delete s.group; return; }
      s.group = { by: v, ...(xCol(v).type === "date" ? { bucket: "month" } : {}), aggs: s.group?.aggs?.length ? s.group.aggs : defaultAggs(s) };
    }, { keepAsk: true }), { first: "Don't group (one row each)", key: "group" });
    const bucketSel = g && xCol(g.by).type === "date" ? plainSelect("Period", g.bucket ?? "", [["", "Each date"], ["month", "By month"], ["quarter", "By quarter"], ["year", "By year"]],
      (v) => setSpec((s) => { s.group = { ...s.group }; if (v) s.group.bucket = v; else delete s.group.bucket; }, { keepAsk: true })) : null;
    const splitSel = g ? colSelect("Split by", g.split?.by ?? "", cols.filter((c) => c.path !== g.by), (v) => setSpec((s) => {
      s.group = { ...s.group }; delete s.sort;
      if (v) s.group.split = { by: v, count: true, ...(xCol(v).type === "date" ? { bucket: "year" } : {}) }; else delete s.group.split;
    }, { keepAsk: true }), { first: "Don't split", key: "split" }) : null;
    const splitBucket = g?.split && xCol(g.split.by).type === "date" ? plainSelect("Split period", g.split.bucket ?? "year", [["month", "By month"], ["quarter", "By quarter"], ["year", "By year"]],
      (v) => setSpec((s) => { s.group = { ...s.group, split: { ...s.group.split, bucket: v } }; }, { keepAsk: true })) : null;
    const aggList = g ? h("div", { class: "xlist" }, (g.aggs ?? []).map((a, i) => h("div", { class: "xitem" }, h("span", { class: "grow" }, aggText(a)),
      h("button", { type: "button", "aria-label": `Remove ${aggText(a)}`, onclick: () => setSpec((s) => { s.group = { ...s.group, aggs: s.group.aggs.filter((_, j) => j !== i) }; delete s.sort; }, { keepAsk: true }) }, "✕")))) : null;
    // a cross-table shows one number per cell: a count, or one of the totals
    const cellSel = g?.split ? plainSelect("Cells show", g.split.count || !g.aggs?.length ? "count" : "0", [["count", spec.source === "documents" ? "How many documents" : "How many rows"], ...(g.aggs ?? []).map((a, i) => [String(i), aggText(a)])],
      (v) => setSpec((s) => {
        s.group = { ...s.group, split: { ...s.group.split } };
        if (v === "count") s.group.split.count = true;
        else { delete s.group.split.count; const x = s.group.aggs.splice(Number(v), 1)[0]; s.group.aggs.unshift(x); }
      }, { keepAsk: true }), { "data-k": "cells" }) : null;
    const aggCols = xAggFn === "distinct" ? cols : cols.filter((c) => c.type === "number");
    const addAgg = g ? h("div", { class: "two" },
      plainSelect("Kind of total", xAggFn, Object.entries(FN_HINT), (v) => { xAggFn = v; renderXControls(); }, { "data-k": "aggfn" }),
      aggCols.length ? colSelect("Add a total", "", aggCols, (v) => v && setSpec((s) => { s.group = { ...s.group, aggs: [...(s.group.aggs ?? []), { path: v, fn: xAggFn }] }; }, { keepAsk: true }), { first: "+ of…", key: "addagg" })
        : h("span", { class: "meta" }, "no number columns")) : null;
    parts.push(h("h3", {}, "Group and total"), groupSel,
      bucketSel ? h("div", { style: "height:.35rem" }) : null, bucketSel,
      g ? h("label", { class: "meta", style: "display:block;margin-top:.35rem" }, "Split by (a cross-table)", splitSel) : null,
      splitBucket ? h("div", { style: "height:.35rem" }) : null, splitBucket,
      cellSel ? h("label", { class: "meta", style: "display:block;margin-top:.35rem" }, "Each cell shows", cellSel) : null,
      g ? h("div", { class: "meta", style: "margin:.5rem 0 .25rem" }, g.split ? "Totals (pick one for the cells above):" : "Every group is counted. Also show:") : null,
      aggList, addAgg);
  }
  fill(box, h("h3", {}, "Saved reports"), rsel, h("div", { class: "row", style: "margin-top:.35rem;gap:.35rem" }, saveBtn, saveAs, del, newBtn), ...parts);
  updateXCount();
}

/** A number that names something rather than measures it: an id, a reference, a zip code. Never averaged by default. */
const idLike = (path) => /(^|[_.])(id|ids|number|no|num|nr|code|zip|zipcode|postcode|phone|year|ref|reference)$/i.test(path.replace(/^doc:/, ""));
/** Sensible totals for a new grouping: the sum of a money column, else the average of the first number columns. */
function defaultAggs(s) {
  const nums = xColumns(s).filter((c) => c.type === "number" && !idLike(c.path) && c.scope !== "general" && !(xTable(s) && c.scope === "document"));
  const moneyCol = nums.find((c) => c.money);
  if (moneyCol) return [{ path: moneyCol.path, fn: "sum" }];
  return nums.slice(0, 2).map((c) => ({ path: c.path, fn: "avg" }));
}

// ---- results
const fmtCell = (v, c, cur) => {
  if (v == null || v === "") return "—";
  if (c.type === "number") return c.money ? money(v, cur) : num(v);
  if (c.type === "boolean") return v ? "Yes" : "No";
  if (c.type === "period") return /^\d{4}-\d{2}$/.test(v) ? monthLong(v) : String(v);
  return String(v);
};
const condText = (w, spec = xspec) => `${xCol(w.path, spec).label} ${OP_LABEL[w.op]}${w.value != null && !["empty", "notempty"].includes(w.op) ? ` ${w.value}` : ""}`;
function describeSpec(spec) {
  const t = spec.type === "*" ? "All documents" : xType(spec)?.name ?? spec.type, tb = xTable(spec);
  const parts = [tb ? `${t} › ${tb.label.toLowerCase()}` : t];
  const f = spec.filters ?? {};
  if (f.from || f.to) parts.push(f.from && f.to ? `${f.from} to ${f.to}` : f.from ? `from ${f.from}` : `until ${f.to}`);
  for (const w of f.where ?? []) parts.push(condText(w, spec).toLowerCase());
  if (f.text) parts.push(`containing “${f.text.trim()}”`);
  if (f.tags?.length) parts.push(`tagged ${f.tags.join(f.match === "all" ? " and " : " or ")}`);
  if (spec.group) {
    parts.push(`grouped by ${xCol(spec.group.by, spec).label.toLowerCase()}${spec.group.bucket ? ` (${spec.group.bucket})` : ""}`);
    if (spec.group.split) parts.push(`split by ${xCol(spec.group.split.by, spec).label.toLowerCase()}${spec.group.split.bucket ? ` (${spec.group.split.bucket})` : ""}`);
    parts.push(...spec.group.aggs.map((a) => aggText(a, spec).toLowerCase()));
  }
  return parts.join(" · ");
}

/** The filters in force, as chips with ✕: what a click in the overview added is visible and easy to undo. */
function filterChips(spec = xspec, set = setSpec) {
  const f = spec.filters ?? {}, chips = [];
  const chip = (text, drop) => h("span", { class: "tchip" }, text, h("button", { class: "x", type: "button", "aria-label": `Remove filter: ${text}`, onclick: () => set(drop, { keepAsk: true }) }, "✕"));
  if (f.from || f.to) chips.push(chip(f.from && f.to ? `${f.from} to ${f.to}` : f.from ? `From ${f.from}` : `Until ${f.to}`, (s) => { s.filters = { ...s.filters }; delete s.filters.from; delete s.filters.to; }));
  if (f.text?.trim()) chips.push(chip(`Contains “${f.text.trim()}”`, (s) => { s.filters = { ...s.filters }; delete s.filters.text; }));
  if (f.tags?.length) chips.push(chip(`Tagged ${f.tags.join(f.match === "all" ? " and " : " or ")}`, (s) => { s.filters = { ...s.filters }; delete s.filters.tags; delete s.filters.match; }));
  const where = f.where ?? [], used = new Set();
  where.forEach((w, i) => {
    if (used.has(i) || (!["empty", "notempty"].includes(w.op) && !String(w.value ?? "").trim())) return;
    // a range (a bar clicked in the overview) is one chip: "Total kg 500 to 550"
    const j = ["gte", "gt"].includes(w.op) ? where.findIndex((x, k) => k > i && !used.has(k) && x.path === w.path && ["lt", "lte"].includes(x.op) && String(x.value ?? "").trim()) : -1;
    if (j >= 0) {
      used.add(j);
      chips.push(chip(`${xCol(w.path, spec).label} ${w.value} to ${where[j].op === "lt" ? "under " : ""}${where[j].value}`, (s) => { s.filters = { ...s.filters, where: s.filters.where.filter((_, k) => k !== i && k !== j) }; }));
    } else chips.push(chip(condText(w, spec), (s) => { s.filters = { ...s.filters, where: s.filters.where.filter((_, k) => k !== i) }; }));
  });
  if (!chips.length) return null;
  return h("div", { class: "xchips" }, chips, chips.length > 1 ? h("button", { class: "link", type: "button", onclick: () => set((s) => { s.filters = {}; }, { keepAsk: true }) }, "Clear all") : null);
}

function renderXResult() {
  const root = $("xResult");
  const seg = h("div", { class: "seg", role: "group", "aria-label": "View" },
    ["overview", "report"].map((v) => h("button", { type: "button", "aria-pressed": String(xView === v), onclick: () => xSetView(v) }, v === "overview" ? "Overview" : "Report")));
  if (xView === "overview") {
    if (!xprof) return;
    const name = describeSpec({ ...xspec, group: undefined, filters: {} });
    fill(root, h("div", { class: "xres-head" }, h("h2", {}, name), seg), filterChips(), xOverviewBody(xprof));
    return;
  }
  const r = xres;
  if (!r) return;
  const name = xAsk?.title ?? xcat.reports.find((x) => x.id === xReportId)?.name ?? "Report";
  const scatterCols = !r.grouped ? r.columns.filter((c) => c.type === "number") : [];
  const canChart = r.grouped ? !r.pivot && r.rows.length > 1 : scatterCols.length >= 2 && r.rows.length > 1;
  const chartOn = canChart && xChartOn;
  const viewBtn = canChart ? h("button", { class: "btn sm", type: "button", "aria-pressed": String(chartOn), onclick: () => { xChartOn = !chartOn; renderXResult(); } }, chartOn ? "Table" : r.grouped ? "Chart" : "Scatter plot") : null;
  const count = r.grouped
    ? `${nPlural(r.total_rows, "group")} from ${nPlural(r.matched, r.spec.source === "documents" ? "document" : "row")}`
    : `${nPlural(r.total_rows, r.spec.source === "documents" ? "document" : "row")}${r.spec.source !== "documents" ? ` from ${nPlural(r.documents, "document")}` : ""}`;
  const head = [h("div", { class: "xres-head" }, h("h2", {}, name), seg),
    h("div", { class: "xres-bar" }, h("span", { class: "meta grow" }, count, r.truncated ? ` (first ${num(r.rows.length)} shown)` : ""),
      viewBtn, h("button", { class: "btn sm", type: "button", disabled: !r.rows.length || null, onclick: () => exportCsv(r, name) }, "CSV"),
      h("button", { class: "btn sm", type: "button", disabled: !r.rows.length || null, onclick: () => exportXlsx(r, name) }, "Excel"),
      h("button", { class: "btn sm", type: "button", onclick: pinReport }, "Pin to Dashboard"))];
  const interp = xAsk ? h("div", { class: "interp" }, h("div", {}, h("strong", {}, "Your question: "), xAsk.question), h("div", {}, h("strong", {}, "Read as: "), describeSpec(r.spec)),
    xAsk.warnings?.length ? h("div", { class: "warn" }, `Adjusted: ${xAsk.warnings.join("; ")}`) : null,
    h("div", { class: "meta" }, "The numbers are computed from your documents, not by the model. Change anything on the left to refine it.")) : null;
  if (!r.rows.length) { fill(root, head, filterChips(), interp, h("div", { class: "card empty" }, "Nothing matches. Remove a filter.")); return; }
  const body = chartOn ? (r.grouped ? xChart(r) : xScatter(r)) : r.pivot ? xPivotEl(r) : xTableEl(r);
  const note = r.pivot ? h("div", { class: "meta", style: "margin-top:.4rem" }, `Each cell: ${r.pivot.measure.toLowerCase()}. Click a cell to see its rows.`) : null;
  fill(root, head, filterChips(), interp, body, note);
}

// ---- overview
const statNum = (v, f, cur) => (f.money ? money(v, cur) : num(v));
const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : "");
const filledPct = (n, of) => `${Math.min(99, Math.floor((n / of) * 100))}%`; // 99.6% filled is not "100% filled"
function xOverviewBody(p) {
  if (!p.rows) return h("div", { class: "card empty" }, "Nothing matches. Remove a filter.");
  const tb = xTable();
  const range = p.from ? (p.from === p.to ? p.from : `${p.from} – ${p.to}`) : "no dates";
  const tiles = h("div", { class: "tiles xtiles" },
    tb ? h("div", { class: "tile" }, h("div", { class: "label" }, `Rows (${tb.label.toLowerCase()})`), h("div", { class: "value" }, num(p.rows)), h("div", { class: "sub" }, `about ${num(Math.round(p.rows / Math.max(1, p.documents)))} per document`)) : null,
    h("div", { class: "tile" }, h("div", { class: "label" }, "Documents"), h("div", { class: "value" }, num(p.documents)), h("div", { class: "sub" }, xspec.type === "*" ? "of every type" : xType()?.name ?? "")),
    h("div", { class: "tile" }, h("div", { class: "label" }, "Dates"), h("div", { class: "value xrange" }, range)),
    h("div", { class: "tile" }, h("div", { class: "label" }, "Fields with data"), h("div", { class: "value" }, String(p.fields.length)), h("div", { class: "sub" }, p.empty.length ? `${p.empty.length} never filled` : "every field is used")));
  const tables = p.tables.filter((t) => t.rows).length ? h("div", { class: "card xinside" }, h("div", { class: "meta", style: "margin-bottom:.35rem" }, "Inside these documents"),
    p.tables.filter((t) => t.rows).map((t) => h("div", { class: "xinrow" },
      h("div", {}, h("strong", {}, t.label), h("span", { class: "meta" }, ` · ${nPlural(t.rows, "row")} in ${nPlural(t.documents, "document")} · ${nPlural(t.columns, "column")}`)),
      h("button", { class: "btn sm primary", type: "button", onclick: () => setSpec((s) => setSource(s, t.path), { keepAsk: true }) }, `Explore the ${t.label.toLowerCase()} →`)))) : null;
  const order = (f) => (f.date ? 0 : f.boolean ? 2 : f.text && !f.text.unique && !f.text.long ? 1 : f.number ? 3 : 4);
  const rowFields = p.fields.filter((f) => !(tb && f.scope === "document")).sort((a, b) => order(a) - order(b));
  const docFields = tb ? p.fields.filter((f) => f.scope === "document").sort((a, b) => order(a) - order(b)) : [];
  const nums = p.fields.filter((f) => f.number);
  return h("div", {}, tiles, tables,
    h("div", { class: "fgrid" }, rowFields.map((f) => xFieldCard(f, p, nums))),
    docFields.length ? [h("h3", { class: "xsub" }, "About the documents", h("span", { class: "meta" }, " · counted once per document")), h("div", { class: "fgrid" }, docFields.map((f) => xFieldCard(f, p, nums)))] : null,
    p.empty.length ? h("p", { class: "meta" }, `Never filled here: ${p.empty.join(", ")}.`) : null);
}

/** Add a condition (from a click in the overview). */
function xAddWhere(...conds) {
  setSpec((s) => { s.filters = { ...s.filters, where: [...(s.filters.where ?? []), ...conds] }; }, { keepAsk: true });
}
const periodRange = (key, bucket) => {
  if (bucket === "day") return [key, key];
  if (bucket === "year") return [`${key}-01-01`, `${key}-12-31`];
  const y = Number(key.slice(0, 4));
  const m0 = bucket === "month" ? Number(key.slice(5, 7)) : (Number(key.slice(-1)) - 1) * 3 + 1, m1 = bucket === "month" ? m0 : m0 + 2;
  return [`${y}-${String(m0).padStart(2, "0")}-01`, new Date(Date.UTC(y, m1, 0)).toISOString().slice(0, 10)];
};

function xFieldCard(f, p, nums) {
  const cur = p.currency;
  const filled = f.filled < f.of ? h("span", { class: "ffill", title: `${num(f.filled)} of ${num(f.of)} filled` }, `${filledPct(f.filled, f.of)} filled`) : null;
  const head = h("div", { class: "fhead" }, h("span", { class: "fname", title: f.label }, f.label), h("span", { class: "ftype" }, TYPE_WORD[f.type] ?? f.type), filled);
  const acts = [];
  const toReport = (mut) => { xView = "report"; pref.set("exploreView", "report"); xChartOn = false; setSpec(mut, { keepAsk: true }); };
  let body;
  if (f.number) {
    const n = f.number;
    const out = n.outside ? n.outside.below + n.outside.above : 0;
    body = [h("div", { class: "fbig", title: "The median: half the values are below it, half above" }, h("span", { class: "meta" }, "typical "), statNum(n.median, f, cur)),
      h("div", { class: "meta" }, `average ${statNum(n.mean, f, cur)}`, f.money ? ` · total ${money(n.sum, cur)}` : ""),
      h("div", { class: "meta" }, n.min === n.max ? "all the same" : [`from ${statNum(n.min, f, cur)} to ${statNum(n.max, f, cur)}`, h("br"), `middle half ${statNum(n.p25, f, cur)} to ${statNum(n.p75, f, cur)}`]),
      xHistogram(n.bins, (b) => (b.hi - b.lo === 1 && n.integer ? num(b.lo) : `${statNum(b.lo, f, cur)} – ${statNum(b.hi, f, cur)}`), (b) => (n.integer && b.hi - b.lo === 1 ? xAddWhere({ path: f.path, op: "eq", value: String(b.lo) })
        : xAddWhere({ path: f.path, op: "gte", value: String(b.lo) }, { path: f.path, op: "lt", value: String(b.hi) })), f.of),
      h("div", { class: "faxis meta" }, h("span", {}, statNum(n.bins[0].lo, f, cur)), h("span", {}, statNum(n.integer && n.bins[n.bins.length - 1].hi - n.bins[n.bins.length - 1].lo === 1 ? n.bins[n.bins.length - 1].lo : n.bins[n.bins.length - 1].hi, f, cur))),
      out ? h("div", { class: "meta fout" }, `${nPlural(out, "far-out value")} not drawn (${[n.outside.below ? `${num(n.outside.below)} below ${statNum(n.bins[0].lo, f, cur)}` : null, n.outside.above ? `${num(n.outside.above)} above ${statNum(n.bins[n.bins.length - 1].hi, f, cur)}` : null].filter(Boolean).join(", ")}).`) : null];
    if (!(xTable() && f.scope === "document") && !idLike(f.path)) {
      acts.push(h("button", { class: "link", type: "button", onclick: () => toReport((s) => { delete s.group; if (!s.columns.includes(f.path)) s.columns = [...s.columns.slice(0, 5), f.path]; s.sort = { by: f.path, dir: "desc" }; }) }, "Rank by this"));
      const rowNums = nums.filter((x) => !(xTable() && x.scope === "document") && !idLike(x.path));
      if (rowNums.length > 1) acts.push(h("button", { class: "link", type: "button", onclick: () => toReport((s) => {
        delete s.group; delete s.sort;
        // the columns a scatter plot needs: a name for the tooltip, a category to colour by, and the numbers
        const rowText = p.fields.filter((x) => x.text && !(xTable() && x.scope === "document"));
        const name = rowText.find((x) => x.text.unique || x.text.distinct > 50), cat = rowText.find((x) => !x.text.unique && x.text.distinct <= 6);
        const others = rowNums.filter((x) => x.path !== f.path).sort((a, b) => b.filled - a.filled);
        s.columns = [name?.path, cat?.path, f.path, ...others.map((x) => x.path)].filter(Boolean).slice(0, 12);
        xChartOpt = { x: f.path, y: others[0].path, color: cat?.path ?? null }; xChartOn = true;
      }) }, "Plot against…"));
    }
  } else if (f.date) {
    const d = f.date;
    body = [h("div", { class: "fbig" }, d.min === d.max ? d.min : `${d.min} – ${d.max}`),
      xHistogram(d.bins.map((b) => ({ ...b, lo: b.key })), (b) => periodText(b.key, d.bucket), (b) => { const [a, z] = periodRange(b.key, d.bucket); xAddWhere({ path: f.path, op: "gte", value: a }, { path: f.path, op: "lte", value: z }); }, f.of),
      h("div", { class: "faxis meta" }, h("span", {}, periodText(d.bins[0].key, d.bucket)), h("span", {}, d.bins.length > 1 ? periodText(d.bins[d.bins.length - 1].key, d.bucket) : "")),
      d.invalid ? h("div", { class: "meta" }, `${num(d.invalid)} not a date`) : null];
    acts.push(xGroupAct(f, toReport, d.bucket === "year" ? "year" : "month"));
  } else if (f.boolean) {
    const b = f.boolean;
    body = xValueBars([{ value: "Yes", count: b.yes, cond: "true" }, { value: "No", count: b.no, cond: "false" }], f, (x) => xAddWhere({ path: f.path, op: "eq", value: x.cond }));
    acts.push(xGroupAct(f, toReport));
  } else if (f.text) {
    const t = f.text;
    if (t.unique || t.long) {
      const repeats = t.top.filter((x) => x.count > 1).slice(0, 3);
      body = [h("div", { class: "fbig" }, `${num(t.distinct)} different values`),
        h("div", { class: "meta" }, t.long ? "Free text. " : "Almost every one is different: names, numbers or descriptions. ", "For example:"),
        h("ul", { class: "fsamples" }, (t.samples ?? t.top.map((x) => x.value)).slice(0, 3).map((v) => h("li", { title: v }, v))),
        repeats.length ? [h("div", { class: "meta" }, "Seen most often:"), xValueBars(repeats, f, (x) => xAddWhere({ path: f.path, op: "eq", value: x.value }))] : null];
    } else {
      body = [xValueBars(t.top, f, (x) => xAddWhere({ path: f.path, op: "eq", value: x.value })),
        t.others ? h("div", { class: "meta", style: "margin-top:.2rem" }, `+ ${nPlural(t.distinct - t.top.length, "other value")} (${num(t.others)} ${f.type === "list" ? "uses" : f.scope === "document" || !xTable() ? "documents" : "rows"})`) : null];
    }
    if (!t.long) acts.push(xGroupAct(f, toReport));
  }
  return h("div", { class: "fcard" }, head, body, acts.length ? h("div", { class: "facts" }, acts) : null);
}
function xGroupAct(f, toReport, bucket) {
  return h("button", { class: "link", type: "button", onclick: () => toReport((s) => {
    s.group = { by: f.path, ...(f.type === "date" ? { bucket: bucket ?? "month" } : {}), aggs: f.type === "date" ? [] : defaultAggs(s) }; // "Count by month" counts
    delete s.sort;
  }) }, f.type === "date" ? `Count by ${bucket ?? "month"}` : "Group by this");
}

/** Most common values as bars (one hue: the values are the categories). Click one to filter to it. */
function xValueBars(items, f, onPick) {
  const max = Math.max(1, ...items.map((x) => x.count));
  return h("div", { class: "fvals" }, items.map((x) => {
    const row = h("button", { class: "fval", type: "button", title: `${x.value}: ${num(x.count)} (${pct(x.count, f.filled)}). Click to filter to it.` },
      h("span", { class: "fvname" }, x.value), h("span", { class: "fvtrack" }, h("span", { class: "fvbar", style: `width:${Math.max(2, (x.count / max) * 100).toFixed(1)}%` })),
      h("span", { class: "fvn" }, num(x.count)));
    row.onclick = () => onPick(x);
    return row;
  }));
}

/** A small histogram / timeline: thin bars with a surface gap, rounded at the data end; hover for the value, click to filter. */
function xHistogram(bins, labelOf, onPick, of) {
  const W = 280, H = 56, n = bins.length, gap = n > 40 ? 1 : 2, bw = Math.max(1, (W - gap * (n - 1)) / n);
  const max = Math.max(1, ...bins.map((b) => b.count));
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "fhist", preserveAspectRatio: "none", role: "img", "aria-label": `${n} bars; hover for counts, click one to filter` });
  bins.forEach((b, i) => {
    const x = i * (bw + gap), hgt = b.count ? Math.max(2, (b.count / max) * (H - 2)) : 0;
    const hit = s("rect", { x, y: 0, width: bw + gap, height: H, fill: "transparent", class: "hit" });
    const bar = s("rect", { x, y: H - hgt, width: bw, height: hgt, rx: Math.min(2, bw / 2), class: "bar" });
    const g = s("g", { tabindex: b.count ? "0" : null, role: b.count ? "button" : null, "aria-label": `${labelOf(b)}: ${b.count}` }, hit, bar);
    if (b.count) {
      const show = () => { g.classList.add("on"); showTip(bar.getBoundingClientRect().height ? bar : hit, num(b.count), labelOf(b), `${pct(b.count, of)} · click to filter`); };
      const hide = () => { g.classList.remove("on"); hideTip(); };
      g.addEventListener("pointerenter", show); g.addEventListener("pointerleave", hide);
      g.addEventListener("focus", show); g.addEventListener("blur", hide);
      g.onclick = () => { hideTip(); onPick(b); };
      g.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); hideTip(); onPick(b); } };
    }
    svg.append(g);
  });
  return svg;
}

// ---- report tables
function xTableEl(r) {
  const sortBy = r.spec.sort?.by, dir = r.spec.sort?.dir;
  const th = r.columns.map((c) => {
    const on = sortBy === c.key;
    const e = h("th", { class: c.type === "number" ? "num" : "", "aria-sort": on ? (dir === "asc" ? "ascending" : "descending") : null, title: "Sort" }, c.label, on ? (dir === "asc" ? " ▲" : " ▼") : "");
    e.onclick = () => setSpec((s) => { s.sort = { by: c.key, dir: on && dir === "desc" ? "asc" : "desc" }; }, { keepAsk: true });
    return e;
  });
  const countAll = r.grouped ? r.totals[1] : null;
  const body = r.rows.map((row) => {
    const tr = h("tr", { class: "click", title: r.grouped ? "Show the rows in this group" : "Open the document" }, row.values.map((v, i) => h("td", { class: r.columns[i].type === "number" ? "num" : "" },
      fmtCell(v, r.columns[i], r.currency), r.grouped && i === 1 && countAll ? h("span", { class: "share" }, pct(v, countAll)) : null)));
    tr.onclick = () => (r.grouped ? drill(r, row) : openDoc(row.doc));
    return tr;
  });
  const hasTotals = r.totals.some((x) => x != null);
  return h("div", { class: "xtable" }, h("table", { class: "t" }, h("thead", {}, h("tr", {}, th)), h("tbody", {}, body),
    hasTotals ? h("tfoot", {}, h("tr", {}, r.totals.map((v, i) => h("td", { class: r.columns[i].type === "number" ? "num" : "" }, i === 0 && v == null ? (r.grouped ? "All" : r.truncated ? "Total (all rows)" : "Total") : v == null ? "" : fmtCell(v, r.columns[i], r.currency))))) : null));
}

/** A cross-table: shaded cells (darker = bigger), the "All" column and row unshaded. Click a cell to see its rows. */
function xPivotEl(r) {
  const last = r.columns.length - 1;
  const cells = r.rows.flatMap((row) => row.values.slice(1, last)).filter((v) => typeof v === "number");
  const max = Math.max(1e-9, ...cells.map(Math.abs));
  const sortBy = r.spec.sort?.by, dir = r.spec.sort?.dir;
  const th = r.columns.map((c, i) => {
    const sortKey = i === 0 ? c.key : i === last ? "total" : null, on = sortKey && sortBy === sortKey;
    const e = h("th", { class: i ? "num" : "", title: sortKey ? "Sort" : null, "aria-sort": on ? (dir === "asc" ? "ascending" : "descending") : null }, c.label, on ? (dir === "asc" ? " ▲" : " ▼") : "");
    if (sortKey) e.onclick = () => setSpec((s) => { s.sort = { by: sortKey, dir: on && dir === "desc" ? "asc" : "desc" }; }, { keepAsk: true });
    else e.style.cursor = "default";
    return e;
  });
  const body = r.rows.map((row) => h("tr", {}, row.values.map((v, i) => {
    const c = r.columns[i];
    if (i === 0) { const td = h("td", { class: "click", title: "Show the rows in this group" }, fmtCell(v, r.columns[0], r.currency)); td.onclick = () => drill(r, row); return td; }
    const shade = i < last && typeof v === "number" ? Math.round(8 + (Math.abs(v) / max) * 52) : 0;
    const td = h("td", { class: `num${i === last ? " pall" : ""}${c.other ? "" : " click"}`, style: shade ? `background:color-mix(in srgb, var(--series-1) ${shade}%, transparent)` : null,
      title: c.other ? null : `${fmtCell(row.values[0], r.columns[0], r.currency)} · ${c.label}: ${fmtCell(v, c, r.currency)}` }, fmtCell(v, c, r.currency));
    if (!c.other && v != null) td.onclick = () => (i === last ? drill(r, row) : drill(r, row, c));
    return td;
  })));
  return h("div", { class: "xtable" }, h("table", { class: "t pivot" }, h("thead", {}, h("tr", {}, th)), h("tbody", {}, body),
    h("tfoot", {}, h("tr", {}, r.totals.map((v, i) => h("td", { class: i ? "num" : "" }, i === 0 ? "All" : fmtCell(v, r.columns[i], r.currency)))))));
}

/** The condition that picks one group's rows. */
function groupCond(path, bucket, key) {
  if (key == null) return [{ path, op: "empty" }];
  if (bucket) { const [a, z] = periodRange(String(key), bucket); return [{ path, op: "gte", value: a }, { path, op: "lte", value: z }]; }
  return [{ path, op: "eq", value: String(key) }];
}
/** Click a group (or a cross-table cell): the same rows, ungrouped, limited to that group. */
function drill(r, row, splitCol) {
  const g = r.spec.group;
  setSpec((s) => {
    const add = [...groupCond(g.by, g.bucket, row.values[0]), ...(splitCol ? groupCond(g.split.by, g.split.bucket, splitCol.split) : [])];
    s.filters = { ...s.filters, where: [...(s.filters.where ?? []), ...add].slice(0, 10) };
    const cols = s.columns.length ? s.columns : [];
    for (const p of [g.split?.by, g.by]) if (p && !cols.includes(p)) cols.unshift(p);
    s.columns = cols.slice(0, 16);
    delete s.group; delete s.sort;
  }, { keepAsk: true });
}

// ---- report charts
function xChart(r) {
  const measures = r.columns.map((c, i) => ({ c, i })).filter((x) => x.i > 0);
  const vi = measures.some((x) => x.i === xChartOpt.measure) ? xChartOpt.measure : r.columns.length > 2 ? 2 : 1, col = r.columns[vi];
  const pick = measures.length > 1 ? plainSelect("Chart this", String(vi), measures.map((x) => [String(x.i), x.c.label]), (v) => { xChartOpt.measure = Number(v); renderXResult(); }) : null;
  const vals = r.rows.map((x) => x.values[vi] ?? 0);
  const flip = vals.every((v) => v <= 0) && vals.some((v) => v < 0); // money out: show as positive bars
  const note = flip ? "Negative amounts (money out) are drawn as positive bars." : vals.some((v) => v < 0) ? "Negative values are drawn as empty bars; see the table." : null;
  const W = Math.max(320, ($("xResult").clientWidth || 800) - 40);
  const title = h("div", { class: "row", style: "justify-content:space-between;margin-bottom:.3rem" }, h("span", { class: "meta" }, col.label), pick);
  if (r.spec.group.bucket) {
    const rows = r.rows.filter((x) => x.values[0] != null).sort((a, b) => String(a.values[0]).localeCompare(String(b.values[0])))
      .map((x) => ({ month: /^\d{4}-\d{2}$/.test(x.values[0]) ? x.values[0] : `${String(x.values[0]).slice(0, 4)}-01`, label: x.values[0], v: Math.max(0, flip ? -(x.values[vi] ?? 0) : x.values[vi] ?? 0), raw: x.values[vi], row: x }));
    const monthly = r.spec.group.bucket === "month";
    const axis = (v) => (col.money ? moneyCompact(v, r.currency) : numCompact(v));
    const chart = monthly
      ? columnChart(rows, [{ key: "v", label: col.label, color: SERIES[0] }], { cur: r.currency, axis, W, integer: col.key === "count", aria: `${col.label} by month. A table view is available.`, tipRows: (x) => [{ color: SERIES[0], label: col.label.toLowerCase(), value: fmtCell(x.raw, col, r.currency) }] })
      : rankedBars(rows, { name: (x) => String(x.label), value: (x) => x.v, text: (x) => fmtCell(x.raw, col, r.currency), tipLabel: () => "click to see these rows", onClick: (x) => drill(r, x.row) });
    return h("div", { class: "card" }, title, chart, note ? h("div", { class: "meta" }, note) : null);
  }
  const top = r.rows.slice(0, 25).map((x) => ({ name: x.values[0] == null ? "(none)" : fmtCell(x.values[0], r.columns[0], r.currency), v: Math.max(0, flip ? -(x.values[vi] ?? 0) : x.values[vi] ?? 0), raw: x.values[vi], row: x }));
  if (r.rows.length > 25) title.firstChild.textContent = `${col.label} · top 25 of ${r.rows.length}`;
  return h("div", { class: "card" }, title,
    rankedBars(top, { name: (x) => x.name, value: (x) => x.v, text: (x) => fmtCell(x.raw, col, r.currency), tipLabel: () => "click to see these rows", onClick: (x) => drill(r, x.row) }), note ? h("div", { class: "meta" }, note) : null);
}

const niceTicks = (lo, hi, n = 5) => {
  if (lo === hi) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  const a = Math.floor(lo / step) * step, out = [];
  for (let v = a; v <= hi + step * 0.5; v += step) out.push(Number(v.toFixed(10)));
  return out;
};
/** Two number columns against each other, one dot per row; optionally coloured by a column with a few values. */
function xScatter(r) {
  const numCols = r.columns.map((c, i) => ({ c, i })).filter((x) => x.c.type === "number");
  const idx = (p) => numCols.find((x) => x.c.key === p)?.i;
  let xi = idx(xChartOpt.x) ?? numCols[0].i;
  let yi = idx(xChartOpt.y) ?? numCols.find((x) => x.i !== xi).i;
  if (yi === xi) yi = numCols.find((x) => x.i !== xi).i;
  const catCols = r.columns.map((c, i) => ({ c, i })).filter((x) => ["text", "boolean"].includes(x.c.type));
  const ci = catCols.find((x) => x.c.key === xChartOpt.color)?.i ?? null;
  const pts = r.rows.filter((row) => typeof row.values[xi] === "number" && typeof row.values[yi] === "number");
  // colour: the 3 commonest values in fixed order, everything else "Other" (a 4th hue would be generated, not chosen)
  let cats = null;
  if (ci != null) {
    const counts = new Map();
    for (const row of pts) { const k = row.values[ci] == null ? "(none)" : fmtCell(row.values[ci], r.columns[ci]); counts.set(k, (counts.get(k) ?? 0) + 1); }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const keep = top.length <= 4 ? top : top.slice(0, 3);
    cats = new Map(keep.map(([k], j) => [k, SERIES[j]]));
    if (top.length > keep.length) cats.set("Other", "var(--other)");
  }
  const colorOf = (row) => { if (!cats) return SERIES[0]; const k = row.values[ci] == null ? "(none)" : fmtCell(row.values[ci], r.columns[ci]); return cats.get(k) ?? cats.get("Other"); };
  const W = Math.max(320, ($("xResult").clientWidth || 800) - 40), H = 340, L = 64, B = 34, T = 10, R = 12;
  const xs = pts.map((p) => p.values[xi]), ys = pts.map((p) => p.values[yi]);
  const xt = niceTicks(Math.min(...xs), Math.max(...xs)), yt = niceTicks(Math.min(...ys), Math.max(...ys));
  const X = (v) => L + ((v - xt[0]) / (xt[xt.length - 1] - xt[0])) * (W - L - R), Y = (v) => H - B - ((v - yt[0]) / (yt[yt.length - 1] - yt[0])) * (H - B - T);
  const fmtAxis = (c) => (v) => (c.money ? moneyCompact(v, r.currency) : numCompact(v));
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "scatter", role: "img", "aria-label": `${r.columns[yi].label} against ${r.columns[xi].label}, ${pts.length} rows. A table view is available.` },
    yt.map((v) => s("g", {}, s("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "grid" }), s("text", { x: L - 6, y: Y(v) + 4, "text-anchor": "end", class: "tick" }, fmtAxis(r.columns[yi])(v)))),
    xt.map((v) => s("text", { x: X(v), y: H - B + 16, "text-anchor": "middle", class: "tick" }, fmtAxis(r.columns[xi])(v))),
    s("line", { x1: L, x2: W - R, y1: H - B, y2: H - B, class: "axis" }),
    s("text", { x: (L + W - R) / 2, y: H - 4, "text-anchor": "middle", class: "alabel" }, r.columns[xi].label),
    s("text", { x: 12, y: (H - B) / 2, "text-anchor": "middle", class: "alabel", transform: `rotate(-90 12 ${(H - B) / 2})` }, r.columns[yi].label));
  const nameCol = r.columns.findIndex((c) => c.type === "text");
  const dots = s("g", { class: "dots" });
  pts.forEach((row, j) => dots.append(s("circle", { cx: X(row.values[xi]).toFixed(1), cy: Y(row.values[yi]).toFixed(1), r: 4, fill: colorOf(row), "data-j": j })));
  svg.append(dots);
  dots.addEventListener("pointerover", (e) => {
    const j = e.target.dataset?.j; if (j == null) return;
    const row = pts[j];
    showTipRows(e.target, nameCol >= 0 && row.values[nameCol] != null ? String(row.values[nameCol]) : "Row", [
      { label: r.columns[xi].label.toLowerCase(), value: fmtCell(row.values[xi], r.columns[xi], r.currency) },
      { label: r.columns[yi].label.toLowerCase(), value: fmtCell(row.values[yi], r.columns[yi], r.currency) },
      ...(ci != null ? [{ color: colorOf(row), label: r.columns[ci].label.toLowerCase(), value: fmtCell(row.values[ci], r.columns[ci]) }] : [])]);
  });
  dots.addEventListener("pointerout", hideTip);
  dots.addEventListener("click", (e) => { const j = e.target.dataset?.j; if (j != null) { hideTip(); openDoc(pts[j].doc); } });
  const pickers = h("div", { class: "row xpick" },
    h("label", { class: "meta" }, "Across ", plainSelect("Across", String(r.columns[xi].key), numCols.map((x) => [x.c.key, x.c.label]), (v) => { xChartOpt.x = v; renderXResult(); })),
    h("label", { class: "meta" }, "Up ", plainSelect("Up", String(r.columns[yi].key), numCols.filter((x) => x.i !== xi).map((x) => [x.c.key, x.c.label]), (v) => { xChartOpt.y = v; renderXResult(); })),
    catCols.length ? h("label", { class: "meta" }, "Colour by ", plainSelect("Colour by", xChartOpt.color ?? "", [["", "Nothing"], ...catCols.map((x) => [x.c.key, x.c.label])], (v) => { xChartOpt.color = v || null; renderXResult(); })) : null);
  const leg = cats ? legend([...cats.entries()].map(([label, color]) => ({ label, color }))) : null;
  const note = h("div", { class: "meta" }, `${num(pts.length)} rows with both numbers${r.truncated ? ` (of the first ${num(r.rows.length)})` : ""}. Hover a dot for details; click to open its document.${numCols.length < 3 ? "" : ""}`);
  return h("div", { class: "card" }, pickers, leg, h("div", { class: "scatter-wrap" }, svg), note);
}

function exportCsv(r, name) {
  const cell = (v) => {
    if (v == null) return "";
    let s = String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a spreadsheet would run it as a formula
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [r.columns.map((c) => cell(c.label)).join(","), ...r.rows.map((row) => row.values.map(cell).join(","))];
  const a = h("a", { href: URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" })), download: `${slugKey(name) || "report"}-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function saveReports(list) {
  xcat.reports = await api("api/reports", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(list) });
}
async function saveReport(asNew) {
  const cur = xcat.reports.find((x) => x.id === xReportId);
  let name = cur?.name;
  if (asNew || !cur) {
    name = await askText("Name this report", xAsk?.title ?? cur?.name ?? describeSpec(xspec).slice(0, 60));
    if (!name?.trim()) return null;
  }
  const id = asNew || !cur ? `r${Math.random().toString(36).slice(2, 10)}` : cur.id;
  const list = asNew || !cur ? [...xcat.reports, { id, name: name.trim(), spec: xspec }] : xcat.reports.map((x) => (x.id === id ? { ...x, spec: xspec } : x));
  try { await saveReports(list); } catch (e) { toastError(e.message); return null; }
  xReportId = id; pref.set("exploreReport", id); xAsk = null;
  renderXControls(); renderXResult();
  $("askStatus").textContent = `Saved “${name.trim()}”.`;
  return id;
}
async function deleteReport() {
  const cur = xcat.reports.find((x) => x.id === xReportId);
  if (!cur || !await ask(`Delete the saved report “${cur.name}”? Widgets showing it on the Dashboard will say it's gone.`)) return;
  try { await saveReports(xcat.reports.filter((x) => x.id !== cur.id)); } catch (e) { toastError(e.message); return; }
  xReportId = null; pref.set("exploreReport", null);
  renderXControls(); renderXResult();
}
async function pinReport() {
  let id = xReportId;
  const cur = xcat.reports.find((x) => x.id === id);
  if (cur && JSON.stringify(cur.spec) !== JSON.stringify(xspec)) {
    if (await ask(`Save your changes to “${cur.name}” before pinning it?`)) id = await saveReport(false);
  }
  if (!id) { id = await saveReport(true); if (!id) return; }
  try {
    const hd = await api("api/home");
    const chart = xres?.grouped && !xres.pivot && xres.rows.length > 1;
    const layout = [...hd.layout, { id: newId("report"), type: "report", size: xres?.grouped ? "half" : "full", options: { report_id: id, view: chart ? "chart" : "table" } }];
    await api("api/prefs/home", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(layout) });
    $("askStatus").replaceChildren("Pinned to your Dashboard. ", h("button", { class: "link", type: "button", onclick: () => showTab("dashboard") }, "Open the Dashboard"));
  } catch (e) { toastError(e.message); }
}

// ---- Ask
$("askForm").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("askQ").value.trim();
  if (q.length < 3) return;
  const st = $("askStatus"), btn = $("askBtn");
  btn.disabled = true; st.className = "meta"; st.textContent = "Asking the model to turn your question into a report…";
  try {
    let job = await post("api/explore/ask", { question: q });
    job = await runJob(job, (j) => { st.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : "The model is reading your question (can take a minute)…"; });
    const out = job.result;
    xAsk = { question: out.question, title: out.title, warnings: out.warnings };
    xReportId = null; pref.set("exploreReport", null);
    xSeq++; clearTimeout(xTimer); $("xResult").classList.remove("loading");
    xspec = out.spec; xres = out.result; xView = "report"; pref.set("exploreView", "report");
    xChartOn = out.result.grouped && !out.result.pivot && out.result.rows.length > 1;
    pref.set("exploreSpec", xspec);
    renderXControls(); renderXResult();
    st.textContent = "";
  } catch (err) { st.className = "error"; st.textContent = err.message; }
  btn.disabled = false;
};

// ======================================================================= TRENDS: any data over time (+ Ask)
// The same data as Explore (a type, documents or table rows, the same filters), counted or totalled per period: up to
// four measures, each its own chart (one axis each), optionally one line per value of a category. The server does the
// arithmetic (POST /api/trends); "Ask" has the model write the definition from a question. Saved trends pin to the
// Dashboard. Like Explore, typing never redraws the box being typed in.
let tspec = pref.get("trendSpec", null), tres = null, tAsk = null, tSavedId = pref.get("trendSaved", null), tTimer = null, tSeq = 0, tAggFn = "sum", tCustomRange = false;
let tBox = null; // the builder (panel + results), kept across redraws of the Trends tab
const PERIOD_WORD = { day: "day", week: "week", month: "month", quarter: "quarter", year: "year" };
const SHOW_LABEL = { value: "The value per period", running: "A running total", change: "Change from the period before" };
const T_FN = { count: "How many…", distinct: "How many different…", sum: "Total of…", avg: "Average of…", median: "Median of…", min: "Lowest…", max: "Highest…" };
const tBlank = (type) => ({ type, source: "documents", columns: [], filters: {}, trend: { bucket: "auto", measures: [{ fn: "count" }] } });
const measureText = (m, spec = tspec) => (m.fn === "count" ? (spec.source === "documents" ? "Number of documents" : "Number of rows") : aggText(m, spec));
const additive = (fn) => ["count", "sum", "distinct"].includes(fn);

function trendsBuilder() {
  if (!tBox) tBox = h("div", { class: "xgrid" }, h("div", { class: "card xside", id: "tControls" }), h("div", { id: "tResult", class: "charts-frame" }));
  tLoad();
  return tBox;
}

async function tLoad() {
  try { xcat = await api("api/explore/catalog"); } catch (e) { fill($("tControls"), h("div", { class: "error" }, e.message)); return; }
  if (!xcat.types.length) {
    fill($("tControls"), h("div", { class: "meta" }, "Nothing to chart yet."));
    fill($("tResult"), h("div", { class: "card empty" }, "Add documents in the ", h("button", { class: "link", onclick: () => showTab("documents") }, "Library"), " to see how they change over time."));
    return;
  }
  if (tSavedId && !xcat.trends.some((r) => r.id === tSavedId)) tSavedId = null;
  if (!tspec && tSavedId) tspec = structuredClone(xcat.trends.find((r) => r.id === tSavedId).spec); // "Open in Trends" from the Dashboard
  if (!tspec || (tspec.type !== "*" && !xType(tspec))) tspec = tBlank(xcat.types[0].id);
  if (tspec.source !== "documents" && !xTable(tspec)) tspec.source = "documents";
  tspec.trend ??= { bucket: "auto", measures: [{ fn: "count" }] };
  const ok = new Set(xColumns(tspec).map((c) => c.path)), tr = tspec.trend;
  if (tspec.filters?.where) tspec.filters.where = tspec.filters.where.filter((w) => ok.has(w.path));
  if (tr.date && !ok.has(tr.date)) delete tr.date;
  if (tr.split && !ok.has(tr.split)) delete tr.split;
  tr.measures = (tr.measures ?? []).filter((m) => m.fn === "count" || ok.has(m.path));
  if (!tr.measures.length) tr.measures = [{ fn: "count" }];
  renderTControls();
  tSchedule(0);
}

function tSchedule(delay = 0) {
  const seq = ++tSeq;
  clearTimeout(tTimer);
  $("tResult")?.classList.add("loading");
  tTimer = setTimeout(() => tRun(seq), delay);
}
function tSet(mutator, { keepAsk = false, render = true, delay = 0 } = {}) {
  tspec = structuredClone(tspec);
  mutator(tspec);
  if (!keepAsk) tAsk = null;
  if (render) renderTControls();
  tSchedule(delay);
}
const tTyped = (mutator) => tSet(mutator, { keepAsk: true, render: false, delay: TYPED_DELAY });

async function tRun(seq) {
  const spec = tspec;
  try {
    const res = await post("api/trends", { spec });
    if (seq !== tSeq) return;
    const changed = stableJson(res.spec) !== stableJson(spec);
    tspec = res.spec; tres = res;
    pref.set("trendSpec", tspec);
    if (changed) renderTControls(); else tUpdateCount();
    renderTResult();
  } catch (e) {
    if (seq !== tSeq) return;
    fill($("tResult"), h("div", { class: "card" }, h("div", { class: "error" }, e.message),
      h("button", { class: "link", type: "button", onclick: () => { tspec = null; tSavedId = null; tLoad(); } }, "Start over")));
  }
  $("tResult")?.classList.remove("loading");
}

function renderTControls() {
  const box = $("tControls");
  if (!box) return;
  const a = document.activeElement, key = box.contains(a) ? a.dataset?.k : null;
  let caret = null;
  try { caret = key && a.selectionStart != null ? [a.selectionStart, a.selectionEnd] : null; } catch { /* date inputs */ }
  buildTControls(box);
  if (!key) return;
  const e = box.querySelector(`[data-k="${CSS.escape(key)}"]`);
  if (!e) return;
  e.focus();
  if (caret) try { e.setSelectionRange(...caret); } catch { /* not a text box */ }
}
function tUpdateCount() {
  const el = $("tCount"), r = tres;
  if (!el) return;
  if (!r || r.spec?.type !== tspec.type || r.spec?.source !== tspec.source) { el.textContent = ""; return; }
  el.textContent = `${nPlural(r.dated, tspec.source === "documents" ? "document" : "row")} placed in time${r.periods.length ? ` · ${nPlural(r.periods.length, PERIOD_WORD[r.bucket])}` : ""}`;
}

function buildTControls(box) {
  const spec = tspec, t = xType(spec), tb = xTable(spec), cols = xColumns(spec), tr = spec.trend;
  const col = (p) => xCol(p, spec);
  // saved trends
  const saved = xcat.trends ?? [];
  const ssel = plainSelect("Saved trend", tSavedId ?? "", [["", saved.length ? "— Unsaved —" : "No saved trends yet"], ...saved.map((r) => [r.id, r.name])], (v) => {
    tSavedId = v || null; pref.set("trendSaved", tSavedId);
    const r = saved.find((x) => x.id === v);
    if (r) { tspec = structuredClone(r.spec); tAsk = null; tCustomRange = false; renderTControls(); tSchedule(0); } else renderTControls();
  });
  const saveBtn = h("button", { class: "btn sm", type: "button", onclick: () => tSave(false) }, tSavedId ? "Save" : "Save…");
  const saveAs = tSavedId ? h("button", { class: "btn sm", type: "button", onclick: () => tSave(true) }, "Save as…") : null;
  const del = tSavedId ? h("button", { class: "btn sm", type: "button", onclick: tDelete }, "Delete") : null;
  const reset = h("button", { class: "btn sm", type: "button", title: "Back to a count per period, no filters", onclick: () => { tSavedId = null; pref.set("trendSaved", null); tAsk = null; tCustomRange = false; tspec = { ...tBlank(spec.type), source: spec.source }; renderTControls(); tSchedule(0); } }, "Reset");

  // the data
  const typeSel = plainSelect("Documents", spec.type, [["*", "All document types"], ...xcat.types.map((x) => [x.id, `${x.name} (${x.count})`])],
    (v) => tSet((s) => { const keep = s.filters; Object.assign(s, tBlank(v)); s.filters = { ...keep, where: [] }; }), { "data-k": "type" });
  const rowsSel = plainSelect("One row per", spec.source, [["documents", "Document"], ...(t?.tables ?? []).map((x) => [x.path, `Row of ${x.label.toLowerCase()}`])],
    (v) => tSet((s) => { setSource(s, v); s.trend = { bucket: s.trend.bucket, measures: [{ fn: "count" }], ...(s.trend.last ? { last: s.trend.last } : {}) }; }), { disabled: !t?.tables.length || null, "data-k": "source" });

  // time
  const dateCols = cols.filter((c) => c.type === "date");
  const dateSel = colSelect("Place each row by", tr.date ?? "", dateCols, (v) => tSet((s) => { s.trend = { ...s.trend, date: v }; }, { keepAsk: true }), { key: "tdate", table: tb });
  const eff = tres?.spec?.type === spec.type ? tres.bucket : null;
  const bucketSel = plainSelect("Per", tr.bucket ?? "auto", [["auto", `Automatic${tr.bucket === "auto" && eff ? ` (${eff})` : ""}`], ["day", "Day"], ["week", "Week"], ["month", "Month"], ["quarter", "Quarter"], ["year", "Year"]],
    (v) => tSet((s) => { s.trend = { ...s.trend, bucket: v }; }, { keepAsk: true }), { "data-k": "tbucket" });
  const word = PERIOD_WORD[tr.bucket !== "auto" ? tr.bucket : eff ?? "month"] ?? "period";
  const custom = tCustomRange || !!(tr.from || tr.to);
  const rangeSel = plainSelect("Range", tr.last ? String(tr.last) : custom ? "custom" : "", [["", "All of it"], ...[6, 12, 24, 60].map((n) => [String(n), `Latest ${n} ${word}s`]), ...(tr.last && ![6, 12, 24, 60].includes(tr.last) ? [[String(tr.last), `Latest ${tr.last} ${word}s`]] : []), ["custom", "Between dates…"]],
    (v) => { tCustomRange = v === "custom"; tSet((s) => { s.trend = { ...s.trend }; delete s.trend.last; delete s.trend.from; delete s.trend.to; if (v && v !== "custom") s.trend.last = Number(v); }, { keepAsk: true }); }, { "data-k": "trange" });
  const rangeIn = (k, label) => {
    const e = h("input", { type: "date", value: tr[k] ?? "", "aria-label": label, "data-k": `t${k}` });
    e.oninput = e.onchange = () => { if (e.value && !/^\d{4}-\d{2}-\d{2}$/.test(e.value)) return; tTyped((s) => { s.trend = { ...s.trend }; if (e.value) s.trend[k] = e.value; else delete s.trend[k]; }); };
    return h("label", { class: "meta" }, label, e);
  };

  // measures
  const mlist = h("div", { class: "xlist" }, tr.measures.map((m, i) => h("div", { class: "xitem" }, h("span", { class: "grow", title: measureText(m) }, measureText(m)),
    h("button", { type: "button", "aria-label": `Remove ${measureText(m)}`, disabled: tr.measures.length < 2 || null, onclick: () => tSet((s) => { s.trend = { ...s.trend, measures: s.trend.measures.filter((_, j) => j !== i) }; }, { keepAsk: true }) }, "✕"))));
  const mcols = tAggFn === "distinct" ? cols : cols.filter((c) => c.type === "number");
  const addM = tr.measures.length < 4 ? h("div", { class: "two" },
    plainSelect("Kind of measure", tAggFn, Object.entries(T_FN), (v) => { tAggFn = v; renderTControls(); }, { "data-k": "tfn" }),
    tAggFn === "count"
      ? h("button", { class: "btn sm", type: "button", disabled: tr.measures.some((m) => m.fn === "count") || null, onclick: () => tSet((s) => { s.trend = { ...s.trend, measures: [...s.trend.measures, { fn: "count" }] }; }, { keepAsk: true }) }, spec.source === "documents" ? "+ documents" : "+ rows")
      : mcols.length ? colSelect("Add a measure", "", mcols, (v) => v && tSet((s) => { s.trend = { ...s.trend, measures: [...s.trend.measures, { fn: tAggFn, path: v }] }; }, { keepAsk: true }), { first: "+ of…", key: "tmcol", table: tb })
        : h("span", { class: "meta" }, "no number columns")) : h("div", { class: "meta" }, "Up to four measures, each with its own chart.");

  // split, display
  const splitSel = colSelect("Split by", tr.split ?? "", cols.filter((c) => c.type !== "date"), (v) => tSet((s) => { s.trend = { ...s.trend }; if (v) s.trend.split = v; else delete s.trend.split; }, { keepAsk: true }), { first: "No split (one line)", key: "tsplit", table: tb });
  const showSel = plainSelect("Show", tr.show ?? "value", Object.entries(SHOW_LABEL), (v) => tSet((s) => { s.trend = { ...s.trend }; if (v === "value") delete s.trend.show; else s.trend.show = v; }, { keepAsk: true }), { "data-k": "tshow" });

  fill(box, h("h3", {}, "Saved trends"), ssel, h("div", { class: "row", style: "margin-top:.35rem;gap:.35rem" }, saveBtn, saveAs, del, reset),
    h("h3", {}, "Data"), typeSel, h("div", { style: "height:.35rem" }), h("label", { class: "meta" }, "One row per", rowsSel),
    h("div", { class: "meta", id: "tCount", role: "status", style: "margin-top:.3rem" }),
    h("h3", {}, "Over time"), h("label", { class: "meta" }, "Place each row by", dateSel),
    h("div", { class: "two", style: "margin-top:.35rem" }, h("label", { class: "meta" }, "Per", bucketSel), h("label", { class: "meta" }, "Range", rangeSel)),
    custom ? h("div", { class: "two", style: "margin-top:.35rem" }, rangeIn("from", "From"), rangeIn("to", "To")) : null,
    h("h3", {}, "Measure"), mlist, addM,
    h("label", { class: "meta", style: "display:block;margin-top:.5rem" }, "Split into lines by", splitSel),
    h("label", { class: "meta", style: "display:block;margin-top:.35rem" }, "Show", showSel),
    ...filterParts(spec, { cols, table: tb, set: tSet, typed: tTyped, run: () => tSchedule(0), dates: false }),
    h("p", { class: "meta xhint" }, "Click a period on a chart to see its rows in Explore. ", h("button", { class: "link", type: "button", "data-faq": "faq-trends" }, "Tips for Trends")));
  tUpdateCount();
}

// ---- results
/** A period, written out: "March 2024", "2024 Q1", "Week of Mar 4, 2024". Short: for chart axes. */
function periodText(key, bucket, short = false) {
  const d = (iso, o) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: "UTC", ...o });
  if (bucket === "day") return d(key, short ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  if (bucket === "week") return short ? d(key, { month: "short", day: "numeric" }) : `Week of ${d(key, { month: "short", day: "numeric", year: "numeric" })}`;
  if (bucket === "month") return short ? monthLabel(key) : monthLong(key);
  if (bucket === "quarter") return short ? key.slice(5) : `${key.slice(0, 4)} ${key.slice(5)}`;
  return key;
}
const running = (vals) => { let acc = 0, any = false; return vals.map((v) => { if (v != null) { acc += v; any = true; } return any ? Math.round(acc * 100) / 100 : null; }); };
const diffs = (vals) => vals.map((v, i) => (i && v != null && vals[i - 1] != null ? Math.round((v - vals[i - 1]) * 100) / 100 : null));

/** Everything to show one measure: title, a sentence of what it says, the chart (with legend) and a table. */
function trendParts(r, m, { W, onPick } = {}) {
  const want = r.spec.trend.show ?? "value", bucket = r.bucket, word = PERIOD_WORD[bucket];
  // Adding up averages, or "how many different" that repeat from period to period, gives a number that means nothing.
  const show = want === "running" && !["count", "sum"].includes(m.fn) ? "value" : want;
  const typical = m.fn === "avg" || m.fn === "median", noun = r.spec.source === "documents" ? "document" : "row";
  const fmt = (v) => (m.money ? money(v, r.currency) : num(v));
  const axis = (v) => (m.money ? moneyCompact(v, r.currency) : numCompact(v));
  const tf = (vals) => (show === "running" ? running(vals) : show === "change" ? diffs(vals) : vals);
  const series = r.split
    ? m.series.map((sr, i) => ({ label: sr.name, color: r.split.series[i].other ? "var(--other)" : SERIES[i % SERIES.length], values: tf(sr.values) }))
    : [{ label: m.label, color: SERIES[0], values: tf(m.all) }];
  const kind = show === "change" || (!r.split && additive(m.fn) && r.periods.length <= 60) ? "column" : "line";
  const title = `${m.label}${show === "running" ? ", running total" : show === "change" ? ", change" : ""}${typical ? ` per ${noun}, by ${word}` : additive(m.fn) ? ` per ${word}` : `, by ${word}`}`;
  // what it says (from the plain values, whatever the display)
  const sm = m.summary, said = [];
  if (sm) {
    const pc = (x) => (x?.change_pct == null ? null : x.change_pct === 0 ? "no change" : `${x.change_pct >= 0 ? "▲" : "▼"} ${Math.abs(x.change_pct)}%`);
    const at = (x) => `${fmt(x.value)} (${periodText(x.period, bucket)})`;
    const allNeg = sm.high.value <= 0 && sm.low.value < 0; // money out: "most" is the lowest number
    const lastP = r.periods.find((p) => p.key === sm.latest.period);
    said.push(h("span", {}, r.split ? "All together: latest " : "Latest ", h("strong", {}, fmt(sm.latest.value)), ` in ${periodText(sm.latest.period, bucket)}${sm.partial ? " (so far)" : additive(m.fn) && lastP?.incomplete ? " (part of it)" : ""}`,
      typical && !r.split && lastP ? `, from ${nPlural(lastP.rows, noun)}` : "",
      sm.previous && pc(sm.previous) ? ` · ${pc(sm.previous)} on the ${word} before` : "", sm.year_ago && pc(sm.year_ago) ? ` · ${pc(sm.year_ago)} on a year earlier` : ""));
    // Per period only for what adds up; an average or median is taken over every row, not over the periods' own averages
    const usual = additive(m.fn) ? ` · average ${fmt(sm.mean)} a ${sm.left_out ? "full " : ""}${word}`
      : typical && sm.overall ? ` · ${m.fn === "avg" ? "average" : "median"} ${fmt(sm.overall.value)} across all ${nPlural(sm.overall.n, noun)}` : "";
    if (sm.periods_compared > 1) said.push(h("span", {}, sm.high.value === sm.low.value ? `The same every ${word} (${fmt(sm.high.value)})`
      : allNeg ? `Most ${at(sm.low)} · least ${at(sm.high)}${usual}` : `Highest ${at(sm.high)} · lowest ${at(sm.low)}${usual}`));
    else if (sm.left_out) said.push(h("span", {}, `${periodText(sm.high.period, bucket)} is the only full ${word}: ${fmt(sm.high.value)}`));
    if (sm.left_out) {
      const part = r.periods.filter((p) => p.incomplete).map((p) => periodText(p.key, bucket));
      said.push(h("span", {}, `${part.join(" and ")} ${part.length > 1 ? "have" : "has"} only part of ${part.length > 1 ? "their" : "its"} data, so ${part.length > 1 ? "they are" : "it is"} left out of these comparisons.`));
    }
    if (sm.trend && sm.high.value !== sm.low.value) said.push(h("span", { class: sm.trend.direction === "none" ? "" : "tdir" }, sm.trend.direction === "none" ? "No steady direction over this range"
      : `${sm.trend.direction === "up" ? "Rising" : "Falling"} by about ${fmt(Math.abs(sm.trend.per_year))} a year${bucket === "year" ? "" : ` (${fmt(Math.abs(sm.trend.per_period))} a ${word})`}`));
  }
  if (want === "running" && show !== "running") said.push(h("span", {}, "A running total only adds up counts and totals, so this shows the value per period."));
  if (typical && onPick && r.periods.some((p) => p.rows > 1) && !r.spec.trend.measures.some((x) => x.fn === "sum" && x.path === m.path)) {
    said.push(h("button", { class: "link", type: "button", onclick: () => tSet((s) => { s.trend = { ...s.trend, measures: s.trend.measures.map((x) => (x.fn === m.fn && x.path === m.path ? { ...x, fn: "sum" } : x)) }; }, { keepAsk: true }) }, `Show each ${word}'s total instead`));
  }
  const says = h("div", { class: "tsays" }, said);
  const leg = r.split ? legend(series.map((x) => ({ label: x.label, color: x.color, line: true }))) : null;
  const partial = sm?.left_out ? r.periods.map((p) => !!p.incomplete) : null;
  const chart = periodChart(r.periods, series, { kind, fmt, axis, bucket, W, onPick, zero: additive(m.fn) || show !== "value", dim: partial,
    aria: `${title}, ${r.periods.length} ${word}s${r.split ? `, one line per ${r.split.label.toLowerCase()}` : ""}. A table view is available.` });
  const extra = typical && !r.split; // beside an average: what it was taken over, and those rows added up
  const tableEl = table([word.replace(/^./, (c) => c.toUpperCase()), ...series.map((x) => x.label), ...(extra ? [m.totals.label, `${noun[0].toUpperCase()}${noun.slice(1)}s`] : [])],
    r.periods.map((p, i) => [`${periodText(p.key, bucket)}${partial?.[i] ? " (partial)" : ""}`, ...series.map((x) => (x.values[i] == null ? "—" : fmt(x.values[i]))),
      ...(extra ? [m.totals.values[i] == null ? "—" : fmt(m.totals.values[i]), String(p.rows)] : [])]));
  return { title, says, legend: leg, chart, table: tableEl, series, fmt };
}

/** Values per period: columns (one series, flows) or lines (levels, or one line per value). Hover a period for every
 * value; click it to see its rows. One axis only: two measures are two charts. */
function periodChart(periods, series, { kind, fmt, axis, bucket, aria, W = 640, onPick, zero = true, dim = null }) {
  const H = 250, m = { l: 58, r: 14, t: 18, b: 40 }, pw = W - m.l - m.r, ph = H - m.t - m.b, n = periods.length;
  const vals = series.flatMap((x) => x.values.filter((v) => v != null));
  if (!vals.length) return h("div", { class: "meta", style: "padding:1rem 0" }, "No values in this range.");
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (zero || kind === "column") { lo = Math.min(0, lo); hi = Math.max(0, hi); }
  const rng = niceRange(lo, hi);
  const slot = pw / n, xOf = (i) => m.l + slot * i + slot / 2, yOf = (v) => m.t + ph - ((v - rng.lo) / (rng.hi - rng.lo)) * ph;
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": aria });
  for (const t of rng.ticks) {
    const l = s("line", { x1: m.l, x2: W - m.r, y1: yOf(t), y2: yOf(t) });
    l.style.stroke = t === 0 ? "var(--axis)" : "var(--grid)"; l.style.strokeWidth = "1";
    svg.append(l, svgText(m.l - 8, yOf(t) + 4, axis(t), "end", "var(--muted)"));
  }
  // axis labels: as many as fit; the year underneath when it changes
  const step = Math.max(1, Math.ceil(46 / slot));
  const yearOf = (k) => k.slice(0, 4);
  periods.forEach((p, i) => {
    if (i % step) return;
    if (bucket === "year") { svg.append(svgText(xOf(i), H - 22, p.key, "middle", "var(--muted)")); return; }
    svg.append(svgText(xOf(i), H - 22, periodText(p.key, bucket, true), "middle", "var(--muted)"));
    const prev = i - step >= 0 ? periods[i - step].key : null;
    if (!prev || yearOf(prev) !== yearOf(p.key)) svg.append(svgText(xOf(i), H - 8, yearOf(p.key), "middle", "var(--muted)"));
  });
  const marks = periods.map(() => []);
  if (kind === "column") {
    const sr = series[0], bw = Math.max(1, Math.min(28, slot * 0.72)), base = yOf(0);
    sr.values.forEach((v, i) => {
      if (!v) return;
      const x0 = xOf(i) - bw / 2, x1 = x0 + bw, y = yOf(v), rad = Math.min(4, Math.abs(base - y) / 2, bw / 2);
      const d = v > 0 ? `M${x0},${base} V${y + rad} Q${x0},${y} ${x0 + rad},${y} H${x1 - rad} Q${x1},${y} ${x1},${y + rad} V${base} Z`
        : `M${x0},${base} V${y - rad} Q${x0},${y} ${x0 + rad},${y} H${x1 - rad} Q${x1},${y} ${x1},${y - rad} V${base} Z`;
      const bar = s("path", { d }); bar.style.fill = sr.color; if (dim?.[i]) bar.style.fillOpacity = ".45"; svg.append(bar); marks[i].push(bar);
    });
  } else {
    for (const sr of series) {
      let d = "", pen = false;
      sr.values.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? "L" : "M"}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)} `; pen = true; });
      const path = s("path", { d, fill: "none", "stroke-width": "2", "stroke-linejoin": "round", "stroke-linecap": "round" });
      path.style.stroke = sr.color; svg.append(path);
      sr.values.forEach((v, i) => { // dots where they don't crowd; a lone value (no neighbours) always gets one
        const lone = v != null && sr.values[i - 1] == null && sr.values[i + 1] == null;
        if (v == null || (n > 60 && !lone)) return;
        const dot = s("circle", { cx: xOf(i), cy: yOf(v), r: n > 30 ? 3 : 4, "stroke-width": "2" });
        dot.style.fill = sr.color; dot.style.stroke = "var(--surface)"; svg.append(dot); marks[i].push(dot);
      });
    }
  }
  const cross = s("line", { y1: m.t, y2: m.t + ph }); cross.style.stroke = "var(--axis)"; cross.style.strokeWidth = "1"; cross.setAttribute("visibility", "hidden");
  svg.append(cross);
  periods.forEach((p, i) => {
    const hit = s("rect", { class: "hit", x: m.l + slot * i, y: m.t, width: slot, height: ph + 2, tabindex: n <= 120 ? "0" : null, role: "img" });
    const rows = series.map((sr) => ({ color: sr.color, label: sr.label, value: sr.values[i] == null ? "—" : fmt(sr.values[i]) }));
    if (onPick) rows.push({ label: "click to see these rows", value: "" });
    hit.setAttribute("aria-label", `${periodText(p.key, bucket)}: ${rows.map((x) => `${x.label} ${x.value}`).join(", ")}`);
    const on = () => { if (kind === "line") { cross.setAttribute("x1", xOf(i)); cross.setAttribute("x2", xOf(i)); cross.setAttribute("visibility", "visible"); } marks[i].forEach((x) => (x.style.opacity = ".78")); showTipRows(hit, periodText(p.key, bucket), rows); };
    const off = () => { cross.setAttribute("visibility", "hidden"); marks[i].forEach((x) => (x.style.opacity = "")); hideTip(); };
    hit.addEventListener("pointerenter", on); hit.addEventListener("pointerleave", off); hit.addEventListener("focus", on); hit.addEventListener("blur", off);
    if (onPick) { hit.style.cursor = "pointer"; hit.addEventListener("click", () => { hideTip(); onPick(i); }); hit.addEventListener("keydown", (e) => { if (e.key === "Enter") onPick(i); }); }
    svg.append(hit);
  });
  return svg;
}

function trendTitle(spec) {
  const t = spec.type === "*" ? "All documents" : xType(spec)?.name ?? spec.type, tb = xTable(spec);
  const ms = spec.trend.measures.map((m) => measureText(m, spec)).join(", ");
  return `${ms} · ${tb ? `${t} › ${tb.label.toLowerCase()}` : t}${spec.trend.split ? ` by ${xCol(spec.trend.split, spec).label.toLowerCase()}` : ""}`;
}

function renderTResult() {
  const root = $("tResult"), r = tres;
  if (!root || !r) return;
  const name = tAsk?.title ?? xcat.trends?.find((x) => x.id === tSavedId)?.name ?? trendTitle(r.spec);
  const word = PERIOD_WORD[r.bucket];
  const head = [h("div", { class: "xres-head" }, h("h2", {}, name)),
    h("div", { class: "xres-bar" }, h("span", { class: "meta grow" }, `${nPlural(r.dated, r.spec.source === "documents" ? "document" : "row")} from ${nPlural(r.documents, "document")}`, r.periods.length ? ` · ${nPlural(r.periods.length, word)}${r.periods.length ? `, ${periodText(r.periods[0].key, r.bucket)} to ${periodText(r.periods[r.periods.length - 1].key, r.bucket)}` : ""}` : ""),
      h("button", { class: "btn sm", type: "button", disabled: !r.periods.length || null, onclick: () => tExportCsv(r, name) }, "CSV"),
      h("button", { class: "btn sm", type: "button", disabled: !r.periods.length || null, onclick: tPin }, "Pin to Dashboard"))];
  const interp = tAsk ? h("div", { class: "interp" }, h("div", {}, h("strong", {}, "Your question: "), tAsk.question), h("div", {}, h("strong", {}, "Read as: "), trendTitle(r.spec), r.spec.trend.last ? ` · latest ${r.spec.trend.last} ${word}s` : ""),
    tAsk.warnings?.length ? h("div", { class: "warn" }, `Adjusted: ${tAsk.warnings.join("; ")}`) : null,
    h("div", { class: "meta" }, "The numbers are computed from your documents, not by the model. Change anything on the left to refine it.")) : null;
  const notes = [];
  if (r.undated) notes.push(`${nPlural(r.undated, r.spec.source === "documents" ? "document has" : "row has").replace(/s has$/, "s have")} no ${r.date_label.toLowerCase()}, so ${r.undated === 1 ? "it is" : "they are"} not on the chart.`);
  if (r.coarser) notes.push(`Too many ${PERIOD_WORD[r.spec.trend.bucket]}s to draw one by one: shown per ${word}.`);
  if (r.split?.series.some((x) => x.other)) notes.push(`${r.split.label}: the four most common values get their own line; “${r.split.series.find((x) => x.other).name}” is the rest together.`);
  if (!r.periods.length) { fill(root, head, filterChips(tspec, tSet), interp, h("div", { class: "card empty" }, r.matched ? `None of these ${r.spec.source === "documents" ? "documents" : "rows"} has a ${r.date_label.toLowerCase()}. Pick another date on the left.` : "Nothing matches. Remove a filter.")); return; }
  const W = Math.max(320, (root.clientWidth || 800) - 40);
  const cards = r.measures.map((m) => {
    const p = trendParts(r, m, { W, onPick: (i) => tDrill(i) });
    return chartCard(p.title, r.split ? `by ${r.split.label.toLowerCase()}` : "", h("div", {}, p.says, p.legend, p.chart), p.table);
  });
  fill(root, head, filterChips(tspec, tSet), interp, notes.length ? h("ul", { class: "notes" }, notes.map((x) => h("li", {}, x))) : null, h("div", { class: "tcards" }, cards));
}

/** A period's rows, in Explore: the same data and filters, limited to that period. */
function tDrill(i) {
  const p = tres.periods[i], tr = tres.spec.trend;
  xspec = { type: tres.spec.type, source: tres.spec.source, columns: [], filters: { ...tres.spec.filters, where: [...(tres.spec.filters?.where ?? []), { path: tr.date, op: "gte", value: p.from }, { path: tr.date, op: "lte", value: p.to }].slice(0, 10) } };
  xReportId = null; xAsk = null; xView = "report"; xChartOn = false;
  pref.set("exploreView", "report"); pref.set("exploreReport", null);
  showTab("explore");
}

function tExportCsv(r, name) {
  const cell = (v) => { if (v == null) return ""; let x = String(v); if (typeof v === "string" && /^[=+\-@\t\r]/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
  const head = [PERIOD_WORD[r.bucket], "from", "to"], cols = [];
  for (const m of r.measures) {
    if (r.split) m.series.forEach((sr) => { head.push(`${m.label} · ${sr.name}`); cols.push(sr.values); });
    else { head.push(m.label); cols.push(m.all); if (m.totals) { head.push(m.totals.label); cols.push(m.totals.values); } }
  }
  head.push("rows", "partial"); cols.push(r.periods.map((p) => p.rows), r.periods.map((p) => (p.incomplete ? "yes" : "")));
  const lines = [head.map(cell).join(","), ...r.periods.map((p, i) => [p.key, p.from, p.to, ...cols.map((c) => c[i])].map(cell).join(","))];
  const a = h("a", { href: URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" })), download: `${slugKey(name) || "trend"}-${todayIso()}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function tSaveList(list) {
  xcat.trends = await api("api/trends/saved", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(list) });
}
async function tSave(asNew) {
  const list = xcat.trends ?? [], cur = list.find((x) => x.id === tSavedId);
  let name = cur?.name;
  if (asNew || !cur) {
    name = await askText("Name this trend", tAsk?.title ?? cur?.name ?? trendTitle(tspec).slice(0, 60));
    if (!name?.trim()) return null;
  }
  const id = asNew || !cur ? `t${Math.random().toString(36).slice(2, 10)}` : cur.id;
  const next = asNew || !cur ? [...list, { id, name: name.trim(), spec: tspec }] : list.map((x) => (x.id === id ? { ...x, spec: tspec } : x));
  try { await tSaveList(next); } catch (e) { toastError(e.message); return null; }
  tSavedId = id; pref.set("trendSaved", id); tAsk = null;
  renderTControls(); renderTResult();
  $("tAskStatus").textContent = `Saved “${name.trim()}”.`;
  return id;
}
async function tDelete() {
  const cur = (xcat.trends ?? []).find((x) => x.id === tSavedId);
  if (!cur || !await ask(`Delete the saved trend “${cur.name}”? Widgets showing it on the Dashboard will say it's gone.`)) return;
  try { await tSaveList(xcat.trends.filter((x) => x.id !== cur.id)); } catch (e) { toastError(e.message); return; }
  tSavedId = null; pref.set("trendSaved", null);
  renderTControls(); renderTResult();
}
async function tPin() {
  let id = tSavedId;
  const cur = (xcat.trends ?? []).find((x) => x.id === id);
  if (cur && JSON.stringify(cur.spec) !== JSON.stringify(tspec) && await ask(`Save your changes to “${cur.name}” before pinning it?`)) id = await tSave(false);
  if (!id) { id = await tSave(true); if (!id) return; }
  try {
    const hd = await api("api/home");
    const layout = [...hd.layout, { id: newId("trend"), type: "trend", size: "half", options: { trend_id: id } }];
    await api("api/prefs/home", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(layout) });
    $("tAskStatus").replaceChildren("Pinned to your Dashboard. ", h("button", { class: "link", type: "button", onclick: () => showTab("dashboard") }, "Open the Dashboard"));
  } catch (e) { toastError(e.message); }
}

// ---- Ask (about change over time)
$("tAskForm").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("tAskQ").value.trim();
  if (q.length < 3) return;
  const st = $("tAskStatus"), btn = $("tAskBtn");
  btn.disabled = true; st.className = "meta"; st.textContent = "Asking the model to turn your question into a trend…";
  try {
    let job = await post("api/trends/ask", { question: q });
    job = await runJob(job, (j) => { st.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : "The model is reading your question (can take a minute)…"; });
    const out = job.result;
    tAsk = { question: out.question, title: out.title, warnings: out.warnings };
    tSavedId = null; pref.set("trendSaved", null); tCustomRange = false;
    tspec = out.spec; tres = out.result; pref.set("trendSpec", tspec);
    trendTab = "build"; pref.set("trendTab", "build");
    if (dash) renderTrends(dash); else loadDashboard();
    st.textContent = "";
  } catch (err) { st.className = "error"; st.textContent = err.message; }
  btn.disabled = false;
};

// ======================================================================= ASK YOUR DOCUMENTS (answers from their text)
// A question is matched against the text of every document (keyword ranking on the server, optionally by meaning too);
// the best passages go to the account's model, which answers from them only and quotes them. Every quote is checked on
// the server, so a citation shown here is one that can be seen in the document: clicking it opens the document at that
// page with the quote boxed. Questions about totals or change over time are pointed at Explore / Trends instead.
let ragInfo = null, ragFilters = pref.get("ragFilters", {}), ragBusy = false;
const RAG_HISTORY = 8;
const ragHistory = () => { const v = pref.get("ragHistory", []); return Array.isArray(v) ? v : []; };
const remember = (q) => pref.set("ragHistory", [q, ...ragHistory().filter((x) => x !== q)].slice(0, RAG_HISTORY));

async function loadAsk() {
  renderRagFilters();
  try { ragInfo = await api("api/library/status"); } catch (e) { fill($("ragSide"), h("div", { class: "error" }, e.message)); return; }
  renderRagSide();
  if (!$("ragOut").childElementCount) renderRagWelcome();
}

function renderRagFilters() {
  const f = ragFilters;
  const type = h("select", { "aria-label": "Only this type" }, new Option("All types", ""), ...schemas.map((x) => new Option(x.name, x.id)));
  type.value = f.type ?? "";
  const tags = h("input", { class: "tagsin", value: (f.tags ?? []).join(", "), placeholder: "Tags", list: "tagList", "aria-label": "Only documents with these tags", autocomplete: "off" });
  const from = h("input", { type: "date", value: f.from ?? "", "aria-label": "Documents dated from" });
  const to = h("input", { type: "date", value: f.to ?? "", "aria-label": "Documents dated until" });
  const set = () => {
    ragFilters = { type: type.value || undefined, tags: tags.value.split(",").map((x) => x.trim()).filter(Boolean), from: from.value || undefined, to: to.value || undefined };
    pref.set("ragFilters", ragFilters);
    clear.hidden = !anyFilter();
  };
  const anyFilter = () => !!(ragFilters.type || ragFilters.tags?.length || ragFilters.from || ragFilters.to);
  type.onchange = tags.onchange = from.onchange = to.onchange = set;
  const clear = h("button", { class: "link", type: "button", hidden: !anyFilter() || null, onclick: () => { ragFilters = {}; pref.set("ragFilters", {}); renderRagFilters(); } }, "Clear");
  fill($("ragFilters"), h("span", { class: "meta" }, "Look in"), type, tags, h("span", { class: "meta" }, "dated"), from, h("span", { class: "meta" }, "to"), to, clear);
}

function renderRagWelcome() {
  const examples = ["What does my lease say about pets?", "Which documents mention a warranty?", "When does my insurance renew?", "What did the doctor say about my knee?"];
  fill($("ragOut"), h("div", { class: "card" },
    h("div", { class: "meta", style: "margin-bottom:.4rem" }, "Try a question about what's written in your documents:"),
    h("div", { class: "row", style: "gap:.4rem;flex-wrap:wrap" }, examples.map((q) => h("button", { class: "tchip", type: "button", onclick: () => { $("ragQ").value = q; ragAsk(); } }, q)))));
}

// ---- the side panel: what's searchable, who reads passages, search by meaning, recent questions
function renderRagSide() {
  const st = ragInfo, ix = st.index, t = st.target;
  const indexCard = h("div", { class: "card" }, h("h3", {}, "Your documents"),
    h("div", { class: "big" }, `${num(ix.indexed)} of ${num(ix.documents)}`),
    h("div", { class: "meta" }, `searchable · ${nPlural(ix.passages, "passage")}`),
    ix.without_text ? h("div", { class: "meta", style: "margin-top:.3rem" }, `${nPlural(ix.without_text, "document")} ${ix.without_text === 1 ? "has" : "have"} no readable text${st.ocr ? "" : " (scans need OCR, which is off on this server)"}.`) : null,
    ix.missing > 0 ? h("div", { class: "row" }, h("button", { class: "btn sm primary", type: "button", onclick: (e) => ragIndex(e.target) }, `Index ${nPlural(ix.missing, "older document")}`)) : null,
    ix.missing > 0 ? h("div", { class: "meta", style: "margin-top:.3rem" }, "Documents added before this feature need their text read once from the original. No AI is used.") : null);
  const who = !t ? h("div", { class: "card" }, h("h3", {}, "Who reads the passages"), h("div", { class: "meta" }, "No AI provider is set up. Choose one in Settings."),
    h("div", { class: "row" }, h("button", { class: "btn sm", type: "button", onclick: openUserSettings }, "Settings")))
    : h("div", { class: "card" }, h("h3", {}, "Who reads the passages"),
      h("div", {}, h("span", { class: "who" }, t.label), h("span", { class: `pill${t.local ? "" : " cloud"}` }, t.local ? "on your network" : "cloud service")),
      h("div", { class: "meta" }, t.model, t.server_default ? " · this server's default" : ""),
      h("div", { class: "meta", style: "margin-top:.35rem" }, st.allowed
        ? "Up to 8 matching passages are sent with each question. Nothing else from your documents."
        : t.local ? "You chose to keep passages here: only Just search works." : "Not allowed yet: you'll be asked before the first question."),
      h("div", { class: "row" }, st.allowed
        ? h("button", { class: "link", type: "button", onclick: () => ragSettings({ consent: "deny" }) }, "Stop sending passages")
        : h("button", { class: "btn sm", type: "button", onclick: () => ragSettings({ consent: "allow" }) }, `Allow ${t.local ? "again" : `sending to ${t.label}`}`)));
  const emb = st.embeddings, es = st.settings.embeddings;
  const meaning = h("div", { class: "card" }, h("h3", {}, "Search by meaning"),
    !emb.available ? h("div", { class: "meta" }, t?.provider === "anthropic" ? "Claude has no embedding model, so questions are matched by their words. That works well when you use the documents' own terms." : "Not available with this provider.")
      : [h("label", { class: "check", style: "display:flex;gap:.4rem;align-items:flex-start" }, (() => { const c = h("input", { type: "checkbox" }); c.checked = es.enabled; c.onchange = () => ragSettings({ embeddings: { enabled: c.checked } }); return c; })(),
        h("span", {}, "Also match by meaning", h("div", { class: "meta" }, "Finds “pets” in “no animals may be kept”. Uses an embedding model: one small call per question, and one pass over your documents first."))),
        es.enabled ? ragEmbedModel(es) : null,
        es.enabled && es.model ? h("div", { class: "meta", style: "margin-top:.35rem" }, `${num(emb.embedded ?? 0)} of ${num(emb.of ?? 0)} documents prepared`) : null,
        es.enabled && es.model && (emb.embedded ?? 0) < (emb.of ?? 0) ? h("div", { class: "row" }, h("button", { class: "btn sm", type: "button", onclick: (e) => ragEmbed(e.target) }, "Prepare the rest")) : null]);
  const hist = ragHistory();
  const recent = hist.length ? h("div", { class: "card" }, h("h3", {}, "Recent questions"),
    h("ul", { class: "recent" }, hist.map((q) => h("li", {}, h("button", { class: "link", type: "button", onclick: () => { $("ragQ").value = q; ragAsk(); } }, q))))) : null;
  fill($("ragSide"), indexCard, who, meaning, recent);
}
function ragEmbedModel(es) {
  const sel = h("select", { "aria-label": "Embedding model" }, new Option(es.model ?? "Pick a model…", es.model ?? ""));
  sel.value = es.model ?? "";
  api("api/library/embedding-models").then(({ models }) => {
    const opts = [...new Set([...(es.model ? [es.model] : []), ...models])];
    sel.replaceChildren(...(es.model ? [] : [new Option(models.length ? "Pick a model…" : "No embedding model found", "")]), ...opts.map((m) => new Option(m, m)));
    sel.value = es.model ?? "";
  }).catch(() => {});
  sel.onchange = () => sel.value && ragSettings({ embeddings: { enabled: true, model: sel.value } });
  return h("label", { class: "meta", style: "display:block;margin-top:.4rem" }, "Model", sel);
}
async function ragSettings(patch) {
  try { ragInfo = await post("api/library/settings", patch, "PUT"); renderRagSide(); } catch (e) { toastError(e.message); }
}
async function ragIndex(btn) {
  btn.disabled = true;
  try {
    let job = await post("api/library/index");
    if (job.id) job = await runJob(job, (j) => { btn.textContent = j.progress ? `Reading ${j.progress.done} of ${j.progress.total}…` : "Starting…"; });
    const r = job.result;
    $("ragStatus").textContent = `Indexed ${nPlural(r.indexed, "document")}${r.empty ? `; ${r.empty} had no readable text` : ""}${r.failed ? `; ${r.failed} could not be read (${r.errors.join("; ")})` : ""}.`;
  } catch (e) { $("ragStatus").textContent = e.message; }
  loadAsk();
}
async function ragEmbed(btn) {
  btn.disabled = true;
  try {
    const job = await runJob(await post("api/library/embed"), (j) => { btn.textContent = j.progress ? `Preparing ${j.progress.done} of ${j.progress.total}…` : "Waiting for the model…"; });
    $("ragStatus").textContent = `Prepared ${nPlural(job.result.documents, "document")} for search by meaning.`;
  } catch (e) { $("ragStatus").textContent = e.message; }
  loadAsk();
}

// ---- asking
$("ragForm").onsubmit = (e) => { e.preventDefault(); pref.set("didAsk", true); ragAsk(); };
$("ragSearchBtn").onclick = () => ragSearch();

async function ragSearch() {
  const q = $("ragQ").value.trim();
  if (q.length < 2) return;
  const st = $("ragStatus");
  st.className = "meta"; st.textContent = "Searching…";
  try {
    const r = await post("api/library/search", { question: q, filters: ragFilters });
    st.textContent = "";
    fill($("ragOut"), r.results.length
      ? [h("div", { class: "meta" }, `${nPlural(r.results.length, "passage")} from your documents match, best first. No AI was used. `, h("button", { class: "link", type: "button", onclick: () => ragAsk({ route: "text" }) }, "Ask the AI about these")),
        ...r.results.map((p, k) => sourceCard({ ...p, n: k + 1 }, {}))]
      : h("div", { class: "card empty" }, nothingText(r.stats)));
  } catch (e) { st.className = "error"; st.textContent = e.message; }
}
const nothingText = (stats) => stats?.documents
  ? `No passage in your ${nPlural(stats.documents, "searchable document")} shares a word with the question. Try the words the documents themselves would use, or fewer filters.`
  : "None of these documents can be searched yet. Index them (on the right), or loosen the filters.";

async function ragAsk({ route = "auto" } = {}) {
  const q = $("ragQ").value.trim();
  if (q.length < 2 || ragBusy) return;
  ragBusy = true;
  const st = $("ragStatus"), btn = $("ragBtn");
  btn.disabled = true; st.className = "meta"; st.textContent = "Finding the passages that match…";
  remember(q);
  try {
    const out = await askLibraryText(q, { filters: ragFilters, route }, (j) => { st.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : `${ragInfo?.target?.label ?? "The model"} is reading the passages…`; });
    st.textContent = "";
    if (out.consent) fill($("ragOut"), consentCard(out.message, () => { ragBusy = false; ragAsk({ route }); }));
    else if (out.routed) fill($("ragOut"), routedCard(out));
    else fill($("ragOut"), answerView(out, { onOpen: (p, c) => openDoc(p.doc_id, { page: p.page, quote: c?.quote, passage: p.text }) }));
  } catch (e) { st.className = "error"; st.textContent = e.message; }
  btn.disabled = false; ragBusy = false;
  if (ragInfo) renderRagSide();
}

/** Ask the server; a 202 is followed to its answer. {consent, message} when passages may not go to the model yet. */
async function askLibraryText(question, { filters = {}, route = "auto" } = {}, onStatus) {
  const res = await fetch("api/library/answer", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question, filters, route }) });
  const body = await res.json().catch(() => null);
  if (res.status === 409 && body?.code === "consent_required") return { consent: true, message: body.error };
  if (!res.ok) throw new Error(body?.error || res.statusText);
  if (res.status === 202) return (await runJob(body, onStatus)).result;
  return body.result ?? body;
}

function consentCard(message, onAllowed) {
  const t = ragInfo?.target;
  return h("div", { class: "card consent" }, h("h3", { style: "margin:0 0 .4rem" }, "Send passages to answer this?"),
    h("p", { style: "margin:0" }, "To answer, the passages that best match your question (up to 8, a few thousand characters) are sent with it to ",
      h("strong", {}, t ? `${t.label} (${t.model})` : "your AI provider"), t && !t.local ? ", a cloud service" : "", ". The rest of your documents stay on this server."),
    h("p", { class: "meta", style: "margin:.4rem 0 0" }, message),
    h("div", { class: "row" },
      h("button", { class: "btn primary", type: "button", onclick: async () => { await ragSettings({ consent: "allow" }); onAllowed(); } }, "Allow and ask"),
      h("button", { class: "btn", type: "button", onclick: () => ragSearch() }, "Just search instead")));
}

function routedCard(out) {
  const r = out.routed, q = out.question;
  const toExplore = () => { $("askQ").value = q; showTab("explore"); setTimeout(() => $("askForm").requestSubmit(), 50); };
  const toTrends = () => { $("tAskQ").value = q; trendTab = "build"; pref.set("trendTab", "build"); showTab("trends"); setTimeout(() => $("tAskForm").requestSubmit(), 50); };
  const first = r.route === "trend"
    ? h("button", { class: "btn primary", type: "button", onclick: toTrends }, "See it over time in Trends")
    : h("button", { class: "btn primary", type: "button", onclick: toExplore }, "Get exact numbers in Explore");
  const second = r.route === "trend" ? h("button", { class: "btn", type: "button", onclick: toExplore }, "Totals in Explore") : h("button", { class: "btn", type: "button", onclick: toTrends }, "Over time in Trends");
  return [h("div", { class: "card rroute" }, h("h3", { style: "margin:0 0 .3rem" }, r.route === "trend" ? "This sounds like a question about change over time" : "This sounds like a question about totals"),
    h("p", { style: "margin:0" }, `It ${r.reason}. Reading passages can't add up every document reliably; ${r.route === "trend" ? "Trends" : "Explore"} computes the exact numbers from what was read off all of them.`),
    h("div", { class: "row" }, first, second, h("button", { class: "btn", type: "button", onclick: () => ragAsk({ route: "text" }) }, "Answer from the text anyway"))),
    keptNote(out),
    out.results?.length ? h("details", { class: "rmore" }, h("summary", {}, `${nPlural(out.results.length, "matching passage")} (free keyword search)`), h("div", {}, out.results.map((p, k) => sourceCard({ ...p, n: k + 1 }, {})))) : null];
}

// ---- the answer
/** Answer text with [n] as buttons that jump to source n. Lines starting with "-" or "*" become a list. */
function answerText(text, onCite, weak = new Set()) {
  const inline = (line) => {
    const out = [];
    let last = 0;
    for (const m of line.matchAll(/\[(\d+)\]/g)) {
      if (m.index > last) out.push(line.slice(last, m.index));
      const n = Number(m[1]);
      out.push(h("button", { class: `cite${weak.has(n) ? " weak" : ""}`, type: "button", title: weak.has(n) ? `Source ${n} (its quote couldn't be checked)` : `Source ${n}`, "aria-label": `Source ${n}`, onclick: () => onCite(n) }, String(n)));
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push(line.slice(last));
    return out;
  };
  const blocks = [];
  let list = null;
  for (const raw of String(text).split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const item = line.match(/^[-*•]\s+(.*)$/) ?? line.match(/^\d+[.)]\s+(.*)$/);
    if (item) { if (!list) blocks.push((list = h("ul"))); list.append(h("li", {}, inline(item[1]))); }
    else { list = null; blocks.push(h("p", {}, inline(line))); }
  }
  return h("div", { class: "atext" }, blocks);
}

/** Highlighted passage text: words of the question (light) and the cited quote (strong). */
function markedText(text, marks = [], quote = null) {
  const pts = [];
  for (const [a, b] of marks) pts.push({ a, b, cls: "hit" });
  if (quote) pts.push({ a: quote[0], b: quote[1], cls: "q" });
  pts.sort((x, y) => x.a - y.a || (x.cls === "q" ? -1 : 1));
  const out = [];
  let at = 0;
  for (const p of pts) {
    if (p.b <= at) continue;
    const a = Math.max(p.a, at);
    if (a > at) out.push(text.slice(at, a));
    if (p.cls === "q") { out.push(h("mark", { class: "q" }, text.slice(a, p.b))); at = p.b; }
    else { const end = quote && p.b > quote[0] && a < quote[0] ? quote[0] : p.b; out.push(h("mark", { class: "hit" }, text.slice(a, end))); at = end; }
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** Under an answer: documents kept away from AI that mention the question's words too, so nobody is misled by their absence. */
function keptNote(out) {
  const n = out.kept_private;
  if (!n) return null;
  return h("div", { class: "notice" }, icon("lock", "sm"), h("span", { class: "grow" }, `${plural(n, "document")} you keep away from AI ${n === 1 ? "mentions" : "mention"} this too. ${n === 1 ? "It wasn't" : "They weren't"} used for this answer.`),
    h("button", { class: "link", type: "button", onclick: () => { $("ragQ").value = out.question; ragSearch(); } }, "Just search"));
}
function sourceCard(p, { citation = null, onOpen } = {}) {
  const where = [p.schema_name, p.page ? `page ${p.page}` : null, p.date].filter(Boolean).join(" · ");
  const open = () => (onOpen ? onOpen(p, citation) : openDoc(p.doc_id, { page: p.page, quote: citation?.quote, passage: p.text }));
  return h("div", { class: "card rsrc", id: `rsrc-${p.n}` },
    h("div", { class: "rhead" }, h("span", { class: "rn" }, `[${p.n}]`), h("span", { class: "rfile" }, p.filename), noAiBadge(p), h("span", { class: "meta" }, where),
      p.by_meaning ? h("span", { class: "meta", title: "Found by meaning, not by shared words" }, "· by meaning") : null),
    h("div", { class: `rtext${citation ? "" : " short"}` }, markedText(p.text, p.marks, citation ? [citation.start, citation.end] : null)),
    h("div", { class: "racts" }, h("button", { class: "link", type: "button", onclick: open }, p.page ? `Open page ${p.page}` : "Open the document"),
      citation ? h("span", { class: "meta" }, citation.status === "exact" ? "✓ quote found word for word" : "✓ quote found (punctuation differs)") : null));
}

function answerView(out, { onOpen, compact = false } = {}) {
  if (out.nothing_matched) return [h("div", { class: "card ranswer nf" }, h("h3", {}, "Nothing to answer from"), h("div", {}, out.kept_private ? "Nothing that AI may read mentions this." : nothingText(out.stats)), h("div", { class: "rsent" }, "No AI was used.")), compact ? null : keptNote(out)];
  const byN = new Map((out.passages ?? []).map((p) => [p.n, p]));
  const citeOf = new Map();
  for (const c of out.citations ?? []) if (!citeOf.has(c.passage)) citeOf.set(c.passage, c);
  const weak = new Set((out.unverified ?? []).map((u) => u.passage).filter((n) => !citeOf.has(n)));
  const jump = (n) => {
    const el = document.getElementById(`rsrc-${n}`);
    if (el && !compact) { el.closest("details")?.setAttribute("open", ""); el.scrollIntoView({ behavior: "smooth", block: "center" }); el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
    else if (byN.get(n)) (onOpen ?? ((p, c) => openDoc(p.doc_id, { page: p.page, quote: c?.quote, passage: p.text })))(byN.get(n), citeOf.get(n));
  };
  const checks = [];
  if (out.citations?.length) checks.push(h("div", { class: "ok" }, `✓ ${out.citations.length === 1 ? "Its quote was" : `All ${out.citations.length} quotes were`} found in your documents`));
  for (const u of out.unverified ?? []) checks.push(h("div", { class: "bad" }, `⚠ A quote ${u.why === "no such passage" ? "pointed at a passage that wasn't sent" : `for [${u.passage}] isn't in that passage`}, so it was left out: “${u.quote.slice(0, 120)}${u.quote.length > 120 ? "…" : ""}”`));
  if (out.found && !out.citations?.length) checks.push(h("div", { class: "bad" }, "⚠ The answer came without a checkable quote. Read the passages below before relying on it."));
  const t = out.target;
  const sent = out.sent ? h("div", { class: "rsent" }, `Sent ${nPlural(out.sent.passages, "passage")} (${num(out.sent.chars)} characters) with your question to ${t?.label ?? "the model"}${t?.model ? ` (${t.model})` : ""}${t && !t.local ? ", a cloud service" : ""}. Nothing else from your documents.`) : null;
  const card = h("div", { class: `card ranswer${out.found ? "" : " nf"}` },
    h("h3", {}, out.found ? "Answer" : "Not in your documents", out.found ? null : h("span", { class: "meta" }, "(as searched)")),
    answerText(out.answer || "", jump, weak),
    h("div", { class: "rcheck" }, checks), sent);
  if (compact) return card;
  const cited = (out.passages ?? []).filter((p) => p.cited), rest = (out.passages ?? []).filter((p) => !p.cited);
  return [card, keptNote(out), eachOffer(out),
    cited.length ? h("div", { class: "meta", style: "margin-bottom:-.3rem" }, "Sources") : null,
    ...cited.map((p) => sourceCard(p, { citation: citeOf.get(p.n), onOpen })),
    rest.length ? h("details", { class: "rmore", open: !cited.length || null }, h("summary", {}, `${cited.length ? "Other passages that were sent" : "Passages that were sent"} (${rest.length})`),
      h("div", {}, rest.map((p) => sourceCard(p, { onOpen })))) : null];
}

// ---- asking each matching document (a question about many documents)
/** Under an answer drawn from a few documents when more match: the offer to ask each of them. */
function eachOffer(out) {
  const w = out.wide;
  if (!w || w.matching <= w.used || w.matching < 2) return null;
  const n = Math.min(w.matching, 20);
  const go = h("button", { class: w.sounds_wide ? "btn primary" : "btn", type: "button" }, `Ask each of ${n === w.matching ? "the" : "the best"} ${num(n)} documents`);
  go.onclick = () => ragAskEach(out.question, n);
  return h("div", { class: "card reach-offer" },
    h("strong", {}, `${num(w.matching)} documents mention this; the answer above read passages from ${num(w.used)} of them.`),
    h("p", { class: "meta", style: "margin:.3rem 0" }, `For a question about all of them, each document can be asked on its own and the answers put together: ${num(n + 1)} model calls${me?.uploads_per_hour ? `, counted toward your ${me.uploads_per_hour} an hour` : ""}${w.matching > n ? `. The ${num(n)} that match best are asked` : ""}.`),
    h("div", { class: "row" }, go, h("button", { class: "link", type: "button", "data-faq": "faq-ask-each" }, "How this works")));
}
async function ragAskEach(question, max) {
  if (ragBusy) return;
  ragBusy = true;
  const st = $("ragStatus"), btn = $("ragBtn");
  btn.disabled = true; st.className = "meta"; st.textContent = "Finding the documents that match…";
  try {
    const res = await fetch("api/library/answer-each", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question, filters: ragFilters, max_documents: max }) });
    const body = await res.json().catch(() => null);
    if (res.status === 409 && body?.code === "consent_required") { fill($("ragOut"), consentCard(body.error, () => { ragBusy = false; ragAskEach(question, max); })); return; }
    if (!res.ok) throw new Error(body?.error || res.statusText);
    const out = res.status === 202 ? (await runJob(body, (j) => {
      st.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…`
        : j.progress ? (j.progress.done < j.progress.total - 1 ? `Asking document ${num(j.progress.done + 1)} of ${num(j.progress.total - 1)}…` : "Putting the answers together…") : "Starting…";
    })).result : body.result;
    st.textContent = "";
    fill($("ragOut"), eachView(out));
  } catch (e) { st.className = "error"; st.textContent = e.message; }
  finally { btn.disabled = false; ragBusy = false; }
}
function eachView(out) {
  if (out.nothing_matched) return [h("div", { class: "card ranswer nf" }, h("h3", {}, "Nothing to answer from"), h("div", {}, out.kept_private ? "Nothing that AI may read mentions this." : "No document shares a word with the question."), h("div", { class: "rsent" }, "No AI was used.")), keptNote(out)];
  const docs = out.documents.map((d, k) => ({ ...d, n: k + 1 }));
  const said = docs.filter((d) => d.found), silent = docs.filter((d) => !d.found);
  const jump = (n) => {
    const el = document.getElementById(`reach-${n}`);
    if (el) { el.scrollIntoView({ behavior: "smooth", block: "center" }); el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
  };
  const t = out.target;
  const head = h("div", { class: `card ranswer${said.length ? "" : " nf"}` },
    h("h3", {}, said.length ? `Across ${plural(out.asked, "document")}` : `None of the ${plural(out.asked, "document")} say`),
    said.length ? answerText(out.answer || "", jump) : h("p", {}, "Each one was asked, and none of their passages answer the question."),
    h("div", { class: "meta" }, `${num(said.length)} of ${num(out.asked)} asked say something about it${out.matching > out.asked ? ` (${num(out.matching)} documents match in all; the best ${num(out.asked)} were asked)` : ""}.`
      + (said.length > 1 && !out.combined ? " The overall answer couldn't be written: read each document's answer below." : "")),
    h("div", { class: "rsent" }, `Sent ${nPlural(out.sent.passages, "passage")} (${num(out.sent.chars)} characters) from ${plural(out.asked, "document")}, one document at a time, to ${t?.label ?? "the model"}${t?.model ? ` (${t.model})` : ""}${t && !t.local ? ", a cloud service" : ""}.`));
  const docCard = (d) => {
    const byN = new Map(d.passages.map((p) => [p.n, p]));
    const citeOf = new Map(); for (const c of d.citations ?? []) if (!citeOf.has(c.passage)) citeOf.set(c.passage, c);
    const open = (k) => { const p = byN.get(k) ?? d.passages[0]; openDoc(d.doc_id, { page: p.page, quote: citeOf.get(k)?.quote, passage: p.text }); };
    const checked = d.citations?.length ? h("div", { class: "ok" }, `✓ ${d.citations.length === 1 ? "Its quote was" : `All ${d.citations.length} quotes were`} found in the document`)
      : d.found ? h("div", { class: "bad" }, "⚠ No checkable quote: open the document before relying on it.") : null;
    return h("div", { class: "card reach", id: `reach-${d.n}` },
      h("div", { class: "row" }, h("span", { class: "cite" }, String(d.n)), h("button", { class: "link grow", type: "button", style: "text-align:left", onclick: () => open(d.citations?.[0]?.passage ?? 1) }, d.filename),
        h("span", { class: "tag" }, d.schema_name ?? "document"), d.date ? h("span", { class: "meta" }, d.date) : null),
      answerText(d.answer || "", open, new Set((d.unverified ?? []).map((u) => u.passage))), h("div", { class: "rcheck" }, checked));
  };
  return [head, keptNote(out), ...said.map(docCard),
    silent.length ? h("details", { class: "rmore" }, h("summary", {}, `${plural(silent.length, "document")} asked that don't say`), h("div", {}, silent.map(docCard))) : null];
}

// ---- in the document viewer: the cited passage, boxed on its page; and asking about this one document
let quoteMarks = null; // {page, rects} drawn over the page preview
function showCitation(r, cite) {
  const { page, quote, passage } = cite ?? {};
  const box = $("citeBox");
  quoteMarks = null; drawQuoteBoxes();
  if (!quote && !passage) { box.replaceChildren(); return; }
  let range = null;
  if (passage && quote) { const i = passage.toLowerCase().indexOf(quote.toLowerCase()); if (i >= 0) range = [i, i + quote.length]; }
  const note = h("div", { class: "meta", style: "margin-top:.3rem" });
  box.replaceChildren(h("div", { class: "card citecard" },
    h("div", { class: "row", style: "justify-content:space-between;margin-bottom:.3rem" }, h("strong", {}, cite.found ? `Found${page ? ` on page ${page}` : " in the text"}` : `Cited${page ? ` from page ${page}` : ""}`),
      h("button", { class: "link", type: "button", onclick: () => { box.replaceChildren(); quoteMarks = null; drawQuoteBoxes(); } }, "Hide")),
    passage ? h("div", { class: "rtext" }, markedText(passage, [], range)) : h("div", {}, `“${quote}”`), note));
  if (page && quote && $("src").pages) {
    showPage(page);
    api(`api/results/${r.id}/locate?` + new URLSearchParams({ page: String(page), q: quote })).then((x) => {
      if (shown?.id !== r.id) return;
      quoteMarks = { page, rects: x.rects };
      drawQuoteBoxes();
      note.textContent = x.rects.length ? "Boxed on the page." : "The words are on this page, but their exact place couldn't be marked.";
      $("pageWrap")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }).catch(() => {});
  }
}
function drawQuoteBoxes() {
  const wrap = $("pageWrap");
  if (!wrap) return;
  wrap.querySelectorAll(".qbox").forEach((b) => b.remove());
  if (!quoteMarks || quoteMarks.page !== pageNo) return;
  for (const [x, y, w, hh] of quoteMarks.rects) {
    const pad = 0.004;
    wrap.append(h("div", { class: "qbox", style: `left:${(x - pad) * 100}%;top:${(y - pad) * 100}%;width:${(w + 2 * pad) * 100}%;height:${(hh + 2 * pad) * 100}%` }));
  }
}

function renderAskDoc(r) {
  const box = $("askDocBox");
  if (r.no_ai) { box.replaceChildren(); return; }
  const input = h("input", { type: "search", maxlength: "500", placeholder: "Ask about this document…", "aria-label": "Ask a question about this document" });
  const btn = h("button", { class: "btn", type: "submit" }, "Ask");
  const out = h("div", { role: "status" });
  const form = h("form", {}, input, btn);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (q.length < 2) return;
    btn.disabled = true; fill(out, h("div", { class: "meta", style: "margin-top:.4rem" }, "Reading this document's matching passages…"));
    try {
      if (!ragInfo) ragInfo = await api("api/library/status").catch(() => null);
      const a = await askLibraryText(q, { filters: { ids: [r.id] }, route: "text" }, (j) => { out.firstChild.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : "The model is reading the passages…"; });
      if (shown?.id !== r.id) return;
      if (a.consent) fill(out, consentCard(a.message, () => form.requestSubmit()));
      else fill(out, answerView(a, { compact: true, onOpen: (p, c) => showCitation(r, { page: p.page, quote: c?.quote, passage: p.text }) }));
    } catch (err) { fill(out, h("div", { class: "error", style: "margin-top:.4rem" }, err.message)); }
    btn.disabled = false;
  };
  box.replaceChildren(h("div", { class: "askdoc" }, form, out));
}

// ======================================================================= INSIGHTS (home widget + full list) and RELATED documents
const INS_ICON = { critical: "⚠", warning: "◆", info: "ℹ" };
function insightRow(x, onChange) {
  const open = x.doc_ids?.length ? h("button", { class: "btn sm", type: "button", onclick: () => { $("dlg").open && $("dlg").close(); openDoc(x.doc_ids[0]); } }, x.doc_ids.length > 1 ? `Open (${x.doc_ids.length})` : "Open") : null;
  const dismiss = h("button", { class: "btn sm", type: "button", title: "Dismiss: hide this insight", "aria-label": `Dismiss: ${x.title}` }, "✕");
  dismiss.onclick = async () => { dismiss.disabled = true; try { await post("api/insights/dismiss", { id: x.id }); onChange(); } catch (e) { toastError(e.message); dismiss.disabled = false; } };
  // an insight can come with something to do about it: bills whose payment was found on a statement, marked paid in one go
  let act = null;
  if (x.action?.kind === "mark_paid" && x.action.ids?.length) {
    act = h("button", { class: "btn sm primary", type: "button", title: "Mark as paid: they leave Coming up, Unpaid and the overdue alerts" }, x.action.ids.length > 1 ? `Mark ${x.action.ids.length} paid` : "Mark paid");
    act.onclick = async () => {
      act.disabled = true;
      try { for (const id of x.action.ids) await post(`api/results/${id}`, { paid: true }, "PATCH"); onChange(); }
      catch (e) { toastError(e.message); act.disabled = false; }
    };
  }
  return h("div", { class: `ins ${x.level}` }, h("span", { class: "ico", "aria-label": x.level }, INS_ICON[x.level]), h("div", { class: "t" }, x.title), h("div", { class: "acts" }, act, open, dismiss), h("span"), h("div", { class: "d" }, x.detail));
}
async function showAllInsights() {
  const dlg = $("dlg");
  dlg.className = "wide";
  const q = new URLSearchParams();
  if (tagFilter.tags.length) { q.set("tags", tagFilter.tags.join(",")); q.set("match", tagFilter.match); }
  const refresh = async () => {
    let d;
    try { d = await api("api/insights?" + q); } catch (e) { fill(dlg, h("div", { class: "error" }, e.message)); return; }
    fill(dlg, h("h2", {}, "Insights"), h("div", { class: "meta" }, "Found by rules from your documents. Dismissed ones stay hidden."),
      h("div", { style: "max-height:60vh;overflow:auto;margin:.5rem 0" }, d.items.length ? d.items.map((x) => insightRow(x, refresh)) : h("div", { class: "empty" }, "Nothing to point out.")),
      h("div", { class: "row", style: "justify-content:space-between" },
        d.dismissed ? h("button", { class: "link", type: "button", onclick: async () => { await post("api/insights/dismiss", { restore: true }); refresh(); } }, `Show ${plural(d.dismissed, "dismissed insight")} again`) : h("span"),
        h("button", { class: "btn", type: "button", onclick: () => { dlg.close(); loadHome(); } }, "Close")));
  };
  dlg.replaceChildren(h("div", { class: "meta" }, "Loading…"));
  dlg.showModal();
  refresh();
}

async function renderRelated(r) {
  const box = $("related");
  box.replaceChildren();
  let d;
  try { d = await api(`api/results/${r.id}/related`); } catch { return; }
  if (shown?.id !== r.id || !d || (!d.series && !d.same_sender.length && !d.payment && !d.paid_documents?.length)) return;
  const link = (x, text) => h("button", { class: "link", type: "button", onclick: () => openDoc(x.id) }, text);
  const parts = [];
  // the bank or card transaction that paid this bill or receipt, found on a statement in the library
  if (d.payment) {
    const p = d.payment, cur = d.currency;
    const how = p.direction === "in" ? `${money(p.amount, cur)} came in on ${p.date} to ${p.account}` : `${money(p.amount, cur)} on ${p.date} from ${p.account}`;
    const sure = p.by === "payee" ? `“${p.payee}”` : `“${p.payee}”: the same amount, though the statement doesn't name the sender`;
    const mark = r.core?.kind === "payable" && !d.paid_flag ? h("button", { class: "btn sm", type: "button", style: "margin-left:.5rem" }, "Mark paid") : null;
    if (mark) mark.onclick = async () => { mark.disabled = true; try { await post(`api/results/${r.id}`, { paid: true }, "PATCH"); await openDoc(r.id); loadHistory(); } catch (e) { toastError(e.message); mark.disabled = false; } };
    parts.push(h("div", { style: "margin-bottom:.35rem" }, h("strong", {}, p.direction === "in" ? "Payment received: " : "Payment found: "), `${how} (${sure}). `, p.statement ? link(p.statement, "Open the statement") : null, mark));
  }
  if (d.paid_documents?.length) {
    parts.push(h("div", { style: "margin-bottom:.35rem" }, h("strong", {}, `Documents for ${plural(d.paid_documents.length, "transaction")} on this statement`),
      h("table", { class: "t" }, h("tbody", {}, d.paid_documents.slice(0, 12).map((x) => h("tr", {}, h("td", {}, x.date), h("td", {}, x.payee), h("td", { class: "num" }, money(x.amount, d.currency)),
        h("td", {}, x.document ? link(x.document, `${x.document.schema_name ?? "Document"}: ${x.document.sender ?? x.document.filename}`) : ""), h("td", { class: "meta" }, x.by === "payee" ? "" : "same amount"))))),
      d.paid_documents.length > 12 ? h("div", { class: "meta" }, `and ${d.paid_documents.length - 12} more`) : null));
  }
  if (d.series && d.series.count > 1) {
    parts.push(h("div", {}, h("strong", {}, "Series: "), `${d.series.name}, ${d.series.position} of ${d.series.count} (${d.series.first} to ${d.series.last})`),
      h("div", { class: "nav2" }, d.previous ? link(d.previous, `← Previous (${d.previous.date})`) : h("span", { class: "meta" }, "first in the series"), d.next ? link(d.next, `Next (${d.next.date}) →`) : h("span", { class: "meta" }, "latest in the series")));
    if (d.changes.length) {
      const fmtv = (p, v) => (MONEYISH.test(p) && d.currency ? money(v, d.currency) : num(v));
      parts.push(h("div", { class: "meta" }, "Changed since the previous one"),
        h("table", { class: "t" }, h("tbody", {}, d.changes.slice(0, 6).map((c) => h("tr", {}, h("td", {}, fieldLabel(c.path)), h("td", { class: "num" }, fmtv(c.path, c.before)), h("td", { class: "num" }, "→ " + fmtv(c.path, c.after)),
          h("td", { class: "num" }, `${c.change >= 0 ? "▲" : "▼"} ${fmtv(c.path, Math.abs(c.change))}${c.pct != null ? ` (${Math.abs(c.pct)}%)` : ""}`))))));
    }
  }
  if (d.same_sender.length) parts.push(h("div", { style: "margin-top:.3rem" }, h("strong", {}, "Also from this sender: "), ...d.same_sender.slice(0, 5).flatMap((x, i) => [i ? " · " : "", link(x, `${x.schema_name} ${x.date}`)])));
  if (parts.length) fill(box, h("div", { class: "related" }, parts));
}

// ======================================================================= DOWNLOADS (Excel)
function downloadBlob(blob, filename) {
  const a = h("a", { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const downloadXlsx = (sheets, filename) => downloadBlob(new Blob([buildXlsx(sheets)], { type: XLSX_TYPE }), filename);
const todayIso = () => new Date().toISOString().slice(0, 10);
/** A server-made file (e.g. the library workbook): fetched, so an error shows as a message instead of a broken download. */
async function downloadFrom(path, fallbackName, msgEl) {
  try {
    const res = await fetch(path, { credentials: "same-origin" });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `${res.status} ${res.statusText}`);
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
    downloadBlob(await res.blob(), name);
  } catch (e) { if (msgEl) { msgEl.textContent = e.message; msgEl.className = "error"; } else toastError(e.message); }
}
const xlsxType = (c) => (c.type === "number" ? (c.money ? "money" : c.key === "count" ? "integer" : "number") : c.type === "date" ? "date" : c.type === "boolean" ? "boolean" : "text");
function exportXlsx(r, name) {
  const about = [["Report", name], ["Shows", describeSpec(r.spec)], ["Rows", String(r.total_rows)], ["From documents", String(r.documents)], ["Made", todayIso()], ...(xAsk ? [["Question", xAsk.question]] : [])];
  downloadXlsx([
    { name, columns: r.columns.map((c) => ({ label: c.label, type: xlsxType(c), currency: r.currency })), rows: r.rows.map((x) => x.values),
      totals: r.totals.some((v) => v != null) ? r.totals.map((v, i) => (i === 0 && v == null ? "Total" : v)) : undefined },
    { name: "About", columns: [{ label: "About this report", type: "text" }, { label: "", type: "text" }], rows: about },
  ], `${slugKey(name) || "report"}-${todayIso()}.xlsx`);
}

// Library: everything shown (search / type / tag), or the selected documents
$("libExport").onclick = () => {
  const { q } = libQuery();
  downloadFrom("api/export.xlsx?" + q, "dogear.xlsx");
};
$("bulkExport").onclick = () => downloadFrom("api/export.xlsx?ids=" + [...selected].join(","), "documents.xlsx", $("bulkMsg"));

// ======================================================================= AI SUMMARIES
// A summary being written (the automatic one after an upload, or one asked for) is followed until it is done, then shown,
// whichever way the document was opened. One poll per document, however often the panel is redrawn.
const summaryFollow = new Map(); // result id -> job id
const summaryWaitText = (j) => (j.status === "queued" ? `Writing the AI summary: waiting for the model (position ${j.position})…` : "Writing the AI summary: the model is reading the document (can take a minute)…");
function followSummary(id, job) {
  if (summaryFollow.has(id)) return;
  summaryFollow.set(id, job.id);
  const say = (text, cls = "meta") => {
    const st = shown?.id === id ? $("summaryBox").querySelector("[role=status]") : null;
    if (st) { st.className = cls; st.textContent = text; }
  };
  runJob(job, (j) => say(summaryWaitText(j)))
    .then((done) => {
      summaryFollow.delete(id);
      if (shown?.id === id) { shown.summary = done.result.summary; shown.summary_job = null; renderSummary(shown); }
      loadHistory();
    })
    .catch((e) => {
      summaryFollow.delete(id);
      if (shown?.id === id) { shown.summary_job = null; renderSummary(shown); say(`The AI summary failed: ${e.message}`, "error"); }
    });
}

function renderSummary(r) {
  const box = $("summaryBox"), s = r.summary;
  const status = h("span", { class: "meta", role: "status" });
  const btn = h("button", { class: "btn sm", type: "button" }, s ? "Summarize again" : "Summarize with AI");
  btn.onclick = async () => {
    btn.disabled = true; status.className = "meta"; status.textContent = "Asking the model…";
    try {
      r.summary_job = await post(`api/results/${r.id}/summary`);
      status.textContent = summaryWaitText(r.summary_job);
      followSummary(r.id, r.summary_job);
    } catch (e) { status.textContent = e.message; status.className = "error"; btn.disabled = false; }
  };
  if (r.summary_job) { // on its way: say so, and show it when it's done
    btn.disabled = true;
    status.textContent = summaryWaitText(r.summary_job);
    followSummary(r.id, r.summary_job);
  }
  if (!s && (r.no_ai || r.unread)) { fill(box); return; } // nothing to offer: no model may read it, or none could yet
  if (r.no_ai) btn.hidden = true;
  if (!s) { fill(box, h("div", { class: "sumcard empty" }, r.summary_job ? null : h("span", { class: "meta" }, "No summary yet."), btn, status)); return; }
  const rm = h("button", { class: "link", type: "button" }, "Remove");
  rm.onclick = async () => { try { await api(`api/results/${r.id}/summary`, { method: "DELETE" }); delete shown.summary; renderSummary(shown); loadHistory(); } catch (e) { toastError(e.message); } };
  fill(box, h("div", { class: "sumcard" },
    h("div", { class: "sumhead" }, h("span", { class: "aibadge" }, "AI summary"), h("strong", {}, s.headline)),
    s.summary ? h("p", {}, s.summary) : null,
    s.key_points?.length ? h("ul", {}, s.key_points.map((x) => h("li", {}, x))) : null,
    s.action_items?.length ? [h("div", { class: "meta" }, "To do"), h("ul", {}, s.action_items.map((a) => h("li", {}, a.action, a.due_date ? h("span", { class: "meta" }, ` · by ${a.due_date}`) : null)))] : null,
    s.watch_out?.length ? [h("div", { class: "meta" }, "Worth noticing"), h("ul", {}, s.watch_out.map((x) => h("li", {}, x)))] : null,
    h("div", { class: "row", style: "gap:.6rem;margin-top:.2rem" }, h("span", { class: "meta grow" }, `Written by ${s.model} on ${s.created.slice(0, 10)}. Check important details against the original.`), btn, rm),
    status));
}

$("bulkSummarize").onclick = async () => {
  const ids = [...selected], msg = $("bulkMsg"), btn = $("bulkSummarize");
  if (!ids.length) return;
  if (ids.length > 3 && !await ask(`Summarize ${ids.length} documents? The model reads them one at a time; this can take a while (about a minute each on a small model). You can keep using the app.`)) return;
  btn.disabled = true; msg.className = "meta"; msg.textContent = "Queued…";
  try {
    const job = await runJob(await post("api/results/summaries", { ids }), (j) => {
      msg.textContent = j.status === "queued" ? `Waiting for the model (position ${j.position})…` : j.progress ? `Summarizing ${Math.min(j.progress.done + 1, j.progress.total)} of ${j.progress.total}…` : "Summarizing…";
    });
    const { done, failed } = job.result;
    msg.textContent = `Summarized ${plural(done, "document")}${failed.length ? `; ${failed.length} failed (${failed[0].error})` : ""}.`;
    loadHistory();
    if (shown && ids.includes(shown.id)) view(await api("api/results/" + shown.id));
  } catch (e) { msg.textContent = e.message; msg.className = "error"; }
  btn.disabled = false;
};

// ======================================================================= COMPARE (a Trends sub-tab)
// 2-4 tags side by side: summary table with differences, charts with one colour per side (fixed by side order), a
// number of your choice, top payees, and an Excel copy of all of it.
let compareSides = pref.get("compareSides", []), compareMetric = pref.get("compareMetric", null), cmp = null, cmpSeq = 0;
const UNTAGGED_SIDE = "@untagged";
const sideColor = (i) => SERIES[i % SERIES.length];

function compareView(d) {
  const tags = d.tags ?? [];
  const valid = (x) => x === UNTAGGED_SIDE || tags.some((t) => t.tag.toLowerCase() === x.toLowerCase());
  compareSides = compareSides.filter(valid);
  for (const t of tags) if (compareSides.length < 2 && !compareSides.some((x) => x.toLowerCase() === t.tag.toLowerCase())) compareSides.push(t.tag);
  if (compareSides.length < 2 && tags.length && !compareSides.includes(UNTAGGED_SIDE)) compareSides.push(UNTAGGED_SIDE);
  if (compareSides.length < 2) {
    return [h("div", { class: "card empty" }, h("p", {}, "Compare puts tags side by side, for example one tag per bank account."),
      h("p", {}, "Tag your documents in the ", h("button", { class: "link", type: "button", onclick: () => showTab("documents") }, "Library"), " first (select several and use “Add tag”)."))];
  }
  const out = h("div", { class: "charts-frame" });
  const options = [...tags.map((t) => [t.tag, `${t.tag} (${t.count})`]), [UNTAGGED_SIDE, "Untagged documents"]];
  const pickers = h("div", { class: "sidepick" }, h("span", { class: "meta" }, "Compare"),
    compareSides.map((sd, i) => {
      const sel = h("select", { "aria-label": `Side ${i + 1}` }, options.map(([v, t]) => new Option(t, v)));
      sel.value = options.find(([v]) => v.toLowerCase() === sd.toLowerCase())?.[0] ?? sd;
      sel.onchange = () => { const next = [...compareSides]; next[i] = sel.value; if (new Set(next.map((x) => x.toLowerCase())).size !== next.length) { sel.value = sd; return; } setSides(next); };
      return h("span", { class: "side" }, h("i", { style: `background:${sideColor(i)}` }), sel,
        compareSides.length > 2 ? h("button", { type: "button", "aria-label": `Remove ${sd}`, onclick: () => setSides(compareSides.filter((_, j) => j !== i)) }, "✕") : null);
    }),
    compareSides.length < 4 && options.length > compareSides.length ? h("button", { class: "link", type: "button", onclick: () => { const free = options.find(([v]) => !compareSides.some((x) => x.toLowerCase() === v.toLowerCase())); if (free) setSides([...compareSides, free[0]]); } }, "+ Add a side") : null,
    h("span", { class: "grow" }),
    h("button", { class: "btn sm", type: "button", onclick: () => cmp && exportCompare() }, "Export to Excel"));
  loadCompare(out);
  return [pickers, out];
}
function setSides(next) { compareSides = next; pref.set("compareSides", compareSides); renderTrends(dash); }

async function loadCompare(root) {
  const seq = ++cmpSeq;
  root.classList.add("loading");
  const q = filterQuery();
  q.set("sides", compareSides.join(","));
  if (compareMetric?.type) { q.set("type", compareMetric.type); q.set("agg", compareMetric.agg ?? "latest"); if (compareMetric.field) q.set("field", compareMetric.field); }
  try {
    const res = await api("api/compare?" + q);
    if (seq !== cmpSeq) return;
    cmp = res;
    fill(root, compareBody(res));
  } catch (e) { if (seq === cmpSeq) fill(root, h("div", { class: "error" }, e.message)); }
  root.classList.remove("loading");
}

function compareBody(c) {
  const cur = c.currency, sides = c.sides, two = sides.length === 2;
  const fm = (v) => (v == null ? "—" : money(v, cur));
  const lg = legend(sides.map((sd, i) => ({ label: sd.label, color: sideColor(i) })));
  // summary table
  const rows = [
    ["Documents", (s) => s.documents, (v) => String(v), false],
    ["Latest balance", (s) => s.balance.latest?.value ?? null, fm, true, (s) => (s.balance.latest ? `as of ${s.balance.latest.as_of}${s.balance.latest.accounts > 1 ? `, ${s.balance.latest.accounts} accounts` : ""}` : null)],
    ["Money in (window)", (s) => s.statements?.money_in ?? null, fm, true],
    ["Money out (window)", (s) => s.statements?.money_out ?? null, fm, true],
    ["Net", (s) => s.statements?.net ?? null, fm, true],
    ["Average month: in", (s) => s.statements?.avg_in ?? null, fm, true],
    ["Average month: out", (s) => s.statements?.avg_out ?? null, fm, true],
    ["Spent on receipts and bills", (s) => s.spend?.in_window ?? null, fm, true],
    ["Unpaid bills", (s) => s.bills.unpaid, (v) => String(v), false, (s) => (s.bills.overdue ? `${s.bills.overdue} overdue` : null)],
    ...(compareMetric?.type ? [[metricLabel(), (s) => s.metric?.value ?? null, (v) => (v == null ? "—" : sides.some((s) => s.metric?.money) ? money(v, cur) : num(v)), true]] : []),
  ].filter(([, get]) => sides.some((s) => get(s) != null));
  const diff = (a, b, f) => (a == null || b == null ? "" : Math.abs(a - b) < 0.005 ? "same" : `${a - b > 0 ? "▲" : "▼"} ${f(Math.abs(Math.round((a - b) * 100) / 100))}`);
  const summary = h("div", { class: "card" }, h("div", { class: "chart-head" }, h("h2", {}, "Side by side"), h("span", { class: "meta" }, `last ${c.months} months${cur && cur !== "UNK" ? ` · ${cur}` : ""}`)),
    h("div", { style: "overflow-x:auto" }, h("table", { class: "t cmp" },
      h("thead", {}, h("tr", {}, h("th", {}, ""), sides.map((s, i) => h("th", { class: "num" }, h("i", { style: `display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:.3rem;background:${sideColor(i)}` }), s.label)), two ? h("th", { class: "num" }, `${sides[0].label} vs ${sides[1].label}`) : null)),
      h("tbody", {}, rows.map(([label, get, f, isMoney, sub]) => h("tr", {}, h("td", {}, label),
        sides.map((s) => h("td", { class: "num" }, get(s) == null ? "—" : f(get(s)), sub?.(s) ? h("div", { class: "meta" }, sub(s)) : null)),
        two ? h("td", { class: "num diff" }, diff(get(sides[0]), get(sides[1]), isMoney ? fm : (v) => String(v))) : null))))));
  const cards = [];
  const keys = c.keys;
  const series = sides.map((s, i) => ({ key: `s${i}`, label: s.label, color: sideColor(i) }));
  const perMonth = (get) => keys.map((k, m) => Object.fromEntries([["month", k], ...sides.map((s, i) => [`s${i}`, get(s, m) ?? 0])]));
  const monthTable = (get, f) => table(["Month", ...sides.map((s) => s.label)], keys.map((k, m) => [monthLong(k), ...sides.map((s) => (get(s, m) == null ? "—" : f(get(s, m))))]));
  const tip = (f) => (r) => sides.map((s, i) => ({ color: sideColor(i), label: s.label, value: f(r[`s${i}`]) }));
  if (sides.some((s) => s.balance.points.some((p) => p.value != null))) {
    const partial = sides.some((s) => s.balance.points.some((p) => p.partial));
    cards.push(chartCard("Balance at month end", partial ? "some months miss an account's statement" : cur,
      balanceChart({ series: sides.map((s, i) => ({ label: s.label, color: i, points: s.balance.points.map((p) => p.value) })) }, keys, cur, { empty: "no statement", aria: "Balance at month end for each side. A table view is available." }),
      monthTable((s, m) => s.balance.points[m].value, (v) => money(v, cur))));
  }
  if (sides.some((s) => s.statements)) {
    cards.push(chartCard("Money in per month", "from statements", columnChart(perMonth((s, m) => s.statements?.monthly[m].inflow), series, { cur, aria: "Money in per month for each side. A table view is available.", tipRows: tip((v) => money(v, cur)) }),
      monthTable((s, m) => s.statements?.monthly[m].inflow ?? null, (v) => money(v, cur))));
    cards.push(chartCard("Money out per month", "from statements", columnChart(perMonth((s, m) => s.statements?.monthly[m].outflow), series, { cur, aria: "Money out per month for each side. A table view is available.", tipRows: tip((v) => money(v, cur)) }),
      monthTable((s, m) => s.statements?.monthly[m].outflow ?? null, (v) => money(v, cur))));
  }
  if (sides.some((s) => s.spend)) {
    cards.push(chartCard("Spent on receipts and bills", cur, columnChart(perMonth((s, m) => s.spend?.monthly[m].total), series, { cur, aria: "Spend per month for each side. A table view is available.", tipRows: tip((v) => money(v, cur)) }),
      monthTable((s, m) => s.spend?.monthly[m].total ?? null, (v) => money(v, cur))));
  }
  cards.push(chartCard("Documents per month", "by date on the document", columnChart(perMonth((s, m) => s.monthly_documents[m].count), series, { cur, integer: true, axis: (v) => String(v), aria: "Documents per month for each side. A table view is available.", tipRows: tip((v) => String(v)) }),
    monthTable((s, m) => s.monthly_documents[m].count, (v) => String(v))));
  cards.push(compareMetricCard(c, series, perMonth, monthTable, tip));
  if (sides.some((s) => s.statements?.payees.length)) {
    cards.push(h("div", { class: "card span2" }, h("h2", {}, "Where the money goes"), h("div", { class: "meta", style: "margin-bottom:.5rem" }, "Top payees on each side's statements"),
      h("div", { class: "payeegrid" }, sides.map((s, i) => h("div", {}, h("h3", {}, h("i", { style: `background:${sideColor(i)}` }), s.label),
        s.statements?.payees.length ? rankedBars(s.statements.payees.slice(0, 8), { name: (p) => p.payee, value: (p) => p.total, text: (p) => money(p.total, cur), tipLabel: (p) => `${plural(p.count, "payment")}` }) : h("div", { class: "meta" }, "No statement transactions."))))));
  }
  return [lg, summary, h("div", { class: "grid cols-2", style: "margin-top:1rem" }, cards)];
}

function metricLabel() {
  const m = compareMetric;
  if (!m?.type) return "A number";
  const t = cmp?.catalog.find((x) => x.schema_id === m.type)?.name ?? m.type;
  return m.agg === "count" ? `${t} documents` : `${AGG_LABEL[m.agg ?? "latest"]}: ${fieldLabel(m.field ?? "")} · ${t}`;
}
function compareMetricCard(c, series, perMonth, monthTable, tip) {
  const m = compareMetric ?? {};
  const set = (next) => { compareMetric = next.type ? next : null; pref.set("compareMetric", compareMetric); renderTrends(dash); };
  const typeSel = h("select", { "aria-label": "Document type" }, new Option("Pick a type…", ""), c.catalog.map((t) => new Option(`${t.name} (${t.count})`, t.schema_id)));
  typeSel.value = m.type ?? "";
  const fields = c.catalog.find((t) => t.schema_id === m.type)?.fields ?? [];
  const fieldSel = h("select", { "aria-label": "Number", disabled: !fields.length || m.agg === "count" || null }, fields.map((f) => new Option(fieldLabel(f.path), f.path)));
  fieldSel.value = m.field ?? fields[0]?.path ?? "";
  const aggSel = h("select", { "aria-label": "Show" }, Object.entries(AGG_LABEL).map(([k, v]) => new Option(v, k)));
  aggSel.value = m.agg ?? "latest";
  typeSel.onchange = () => { const f = c.catalog.find((t) => t.schema_id === typeSel.value)?.fields ?? []; set({ type: typeSel.value, field: f[0]?.path, agg: f.length ? aggSel.value : "count" }); };
  fieldSel.onchange = () => set({ ...m, field: fieldSel.value });
  aggSel.onchange = () => set({ ...m, agg: aggSel.value, field: m.field ?? fields[0]?.path });
  const controls = h("div", { class: "row", style: "margin-bottom:.5rem;gap:.4rem" }, typeSel, fieldSel, aggSel);
  if (!m.type) return h("div", { class: "card" }, h("h2", {}, "Any number"), h("div", { class: "meta", style: "margin-bottom:.4rem" }, "Compare a number read off one document type, e.g. a meter reading or a premium."), controls);
  const isMoney = c.sides.some((s) => s.metric?.money), f = (v) => (isMoney ? money(v, c.currency) : num(v));
  const axis = (v) => (isMoney ? moneyCompact(v, c.currency) : numCompact(v));
  const points = (s) => s.metric?.points ?? c.keys.map(() => null);
  const hasData = c.sides.some((s) => points(s).some((v) => v != null && v !== 0));
  const chart = !hasData ? h("div", { class: "meta" }, "No values in this window.")
    : m.agg === "count" || m.agg === "sum"
      ? columnChart(perMonth((s, i) => points(s)[i]), series, { cur: c.currency, axis, integer: m.agg === "count", aria: `${metricLabel()} per month for each side.`, tipRows: tip(f) })
      : balanceChart({ series: c.sides.map((s, i) => ({ label: s.label, color: i, points: points(s) })) }, c.keys, c.currency, { fmt: f, axis, empty: "no document", aria: `${metricLabel()} per month for each side.` });
  const card = chartCard(metricLabel(), "", h("div", {}, controls, chart), monthTable((s, i) => points(s)[i], f));
  return card;
}

function exportCompare() {
  const c = cmp, cur = c.currency, sides = c.sides;
  const moneyCol = (label) => ({ label, type: "money", currency: cur });
  const sum = [
    ["Documents", (s) => s.documents], ["Latest balance", (s) => s.balance.latest?.value], ["Balance as of", (s) => s.balance.latest?.as_of],
    ["Money in", (s) => s.statements?.money_in], ["Money out", (s) => s.statements?.money_out], ["Net", (s) => s.statements?.net],
    ["Average month in", (s) => s.statements?.avg_in], ["Average month out", (s) => s.statements?.avg_out], ["Spent on receipts and bills", (s) => s.spend?.in_window],
    ["Unpaid bills", (s) => s.bills.unpaid], ["Overdue bills", (s) => s.bills.overdue], ...(compareMetric?.type ? [[metricLabel(), (s) => s.metric?.value]] : []),
  ];
  const monthCols = [], getters = [];
  sides.forEach((s, i) => {
    const add = (label, type, get) => { monthCols.push(type === "money" ? moneyCol(`${s.label}: ${label}`) : { label: `${s.label}: ${label}`, type }); getters.push((m) => get(sides[i], m)); };
    add("documents", "integer", (x, m) => x.monthly_documents[m].count);
    add("balance", "money", (x, m) => x.balance.points[m].value);
    add("money in", "money", (x, m) => x.statements?.monthly[m].inflow ?? null);
    add("money out", "money", (x, m) => x.statements?.monthly[m].outflow ?? null);
    add("spent", "money", (x, m) => x.spend?.monthly[m].total ?? null);
    if (compareMetric?.type) add(metricLabel(), sides.some((z) => z.metric?.money) ? "money" : "number", (x, m) => x.metric?.points[m] ?? null);
  });
  downloadXlsx([
    { name: "Side by side", columns: [{ label: "Measure", type: "text" }, ...sides.map((s) => ({ label: s.label, type: "text" }))], rows: sum.map(([label, get]) => [label, ...sides.map((s) => get(s) ?? null)]) },
    { name: "By month", columns: [{ label: "Month", type: "text" }, ...monthCols], rows: c.keys.map((k, m) => [k, ...getters.map((g) => g(m))]) },
  ], `compare-${sides.map((s) => slugKey(s.label)).join("-vs-")}-${todayIso()}.xlsx`);
}

// ======================================================================= ALERTS (bell) + desktop notifications
let alertsState = { items: [], unseen: 0 };
const notifiedKey = "notifiedAlerts";
async function refreshAlerts() {
  try { alertsState = await api("api/alerts"); } catch { return; }
  $("bellCount").hidden = !alertsState.unseen;
  $("bellCount").textContent = alertsState.unseen > 99 ? "99+" : String(alertsState.unseen);
  $("bellBtn").setAttribute("aria-label", alertsState.unseen ? `Alerts: ${alertsState.unseen} new` : "Alerts");
  notifyDesktop(alertsState.items.filter((a) => !a.seen));
}
function notifyDesktop(fresh) {
  if (!pref.get("desktopNotify", false) || !("Notification" in window) || Notification.permission !== "granted") return;
  const done = new Set(pref.get(notifiedKey, []));
  const todo = fresh.filter((a) => !done.has(a.id) && a.level !== "info");
  if (!todo.length) return;
  const show = (title, body, a) => {
    const n = new Notification(title, { body, tag: a?.id ?? "docs-alerts" });
    n.onclick = () => { window.focus(); if (a?.doc_ids?.[0]) openDoc(a.doc_ids[0]); else openAlerts(); n.close(); };
  };
  if (todo.length > 3) show(`Dogear: ${todo.length} new alerts`, todo.slice(0, 3).map((a) => a.title).join("\n"));
  else for (const a of todo) show(a.title, a.detail, a);
  pref.set(notifiedKey, [...done, ...todo.map((a) => a.id)].slice(-300));
}
async function openAlerts() {
  const dlg = $("dlg");
  dlg.className = "wide";
  await refreshAlerts();
  const items = alertsState.items;
  const canNotify = "Notification" in window;
  const notifyBtn = canNotify && !(pref.get("desktopNotify", false) && Notification.permission === "granted")
    ? h("button", { class: "btn sm", type: "button", onclick: async () => {
      const p = await Notification.requestPermission();
      pref.set("desktopNotify", p === "granted");
      if (p !== "granted") toastError("Notifications are blocked for this site in your browser settings."); else { pref.set(notifiedKey, items.map((a) => a.id)); openAlerts(); }
    } }, "Turn on desktop notifications") : canNotify ? h("button", { class: "link", type: "button", onclick: () => { pref.set("desktopNotify", false); openAlerts(); } }, "Turn off desktop notifications") : null;
  fill(dlg, h("h2", {}, "Alerts"),
    h("div", { class: "meta" }, "Overdue bills, things due this week, late documents and documents that need review."),
    h("div", { class: "alist" }, items.length ? items.map((a) => h("div", { class: `ins ${a.level}${a.seen ? "" : " unseen"}` }, h("span", { class: "ico", "aria-label": a.level }, INS_ICON[a.level]), h("div", { class: "t" }, a.title),
      h("div", { class: "acts" }, a.doc_ids?.length ? h("button", { class: "btn sm", type: "button", onclick: () => { dlg.close(); openDoc(a.doc_ids[0]); } }, "Open") : null), h("span"), h("div", { class: "d" }, a.detail))) : h("div", { class: "empty" }, "✓ Nothing needs your attention.")),
    h("div", { class: "row", style: "justify-content:space-between;gap:.5rem" },
      h("div", { class: "row", style: "gap:.5rem" }, notifyBtn, h("button", { class: "link", type: "button", onclick: () => { dlg.close(); openDigest(); } }, "Your digest"), h("button", { class: "link", type: "button", onclick: () => { dlg.close(); openUserSettings(); } }, "Delivery settings")),
      h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close")));
  if (!dlg.open) dlg.showModal();
  const unseen = items.filter((a) => !a.seen).map((a) => a.id);
  if (unseen.length) { await post("api/alerts/seen", { ids: unseen }).catch(() => {}); $("bellCount").hidden = true; for (const a of items) a.seen = true; }
}
$("bellBtn").onclick = openAlerts;
setInterval(() => { if (me && !document.hidden) refreshAlerts(); }, 5 * 60e3);
document.addEventListener("visibilitychange", () => { if (me && !document.hidden) refreshAlerts(); });

// ======================================================================= DIGEST (in the app)
async function openDigest(days = pref.get("digestDays", 7)) {
  const dlg = $("dlg");
  dlg.className = "wide";
  if (!dlg.open) { fill(dlg, h("div", { class: "meta" }, "Loading…")); dlg.showModal(); }
  let d;
  try { d = await api(`api/digest?days=${days}`); } catch (e) { fill(dlg, h("div", { class: "error" }, e.message), h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close")); return; }
  const cur = d.currency;
  const per = h("select", { "aria-label": "Period" }, [[1, "Today"], [7, "Last 7 days"], [14, "Last 14 days"], [30, "Last 30 days"]].map(([v, t]) => new Option(t, v)));
  per.value = String(days);
  per.onchange = () => { pref.set("digestDays", Number(per.value)); openDigest(Number(per.value)); };
  const link = (id, text) => h("button", { class: "link", type: "button", onclick: () => { dlg.close(); openDoc(id); } }, text);
  const sec = (title, kids) => h("div", { class: "dsec" }, h("h3", {}, title), kids);
  const upLabel = (x) => (x.kind === "payment" ? "payment due" : x.kind === "task" ? x.label : fieldLabel(x.field).toLowerCase());
  const parts = [
    sec(`New documents: ${d.added.count}`, d.added.count ? h("ul", {}, d.added.items.map((a) => h("li", {}, link(a.id, a.name), ` — ${a.headline ?? a.type} (${a.date})`))) : h("div", { class: "meta" }, "Nothing new in this period.")),
    d.coming_up.items.length ? sec("Coming up", h("ul", {}, d.coming_up.items.slice(0, 12).map((x) => h("li", {}, x.days < 0 && x.kind === "payment" ? statusChip("crit", "⚠", `Overdue ${plural(-x.days, "day")}`) : h("strong", {}, relDay(x.days)), " ", link(x.id, x.name), ` — ${upLabel(x)}${x.total != null ? ` ${money(x.total, x.currency)}` : ""} (${x.date})`)))) : null,
    d.insights.items.length ? sec("Worth a look", h("ul", {}, d.insights.items.slice(0, 10).map((x) => h("li", {}, x.level === "critical" ? statusChip("crit", "⚠", "") : null, x.doc_ids[0] ? link(x.doc_ids[0], x.title) : x.title, x.new ? h("span", { class: "newbadge" }, "new") : null)))) : null,
    d.spend?.count || d.flows ? sec(`Money${cur && cur !== "UNK" ? ` (${cur})` : ""}`, h("ul", {},
      d.spend?.count ? h("li", {}, `Spent ${money(d.spend.total, cur)} on ${plural(d.spend.count, "receipt or bill", "receipts and bills")}${d.spend.top.length ? `, most at ${d.spend.top.map((t) => t.vendor).join(", ")}` : ""}`) : null,
      d.flows ? h("li", {}, `Statements: ${money(d.flows.money_in, cur)} in, ${money(d.flows.money_out, cur)} out (${plural(d.flows.transactions, "transaction")})`) : null)) : null,
    d.balances.some((b) => b.fresh) ? sec("Balances", h("ul", {}, d.balances.filter((b) => b.fresh).map((b) => h("li", {}, link(b.id, b.account), `: ${money(b.balance, b.currency)} on ${b.as_of}${b.change != null ? ` (${b.change >= 0 ? "▲" : "▼"} ${money(Math.abs(b.change), b.currency)} since ${b.previous_date})` : ""}`)))) : null,
    d.followed.length ? sec("Numbers you follow", h("ul", {}, d.followed.map((f) => h("li", {}, `${f.title}: ${f.money ? money(f.value, f.currency) : num(f.value)}${f.as_of ? ` (${f.as_of})` : ""}`)))) : null,
    d.review.count ? sec("Needs review", h("ul", {}, d.review.items.map((r) => h("li", {}, link(r.id, r.name))))) : null,
  ];
  fill(dlg, h("div", { class: "row digesthead", style: "justify-content:space-between" }, h("h2", { style: "margin:0" }, "Your digest"), per),
    h("div", { class: "meta" }, `${d.period.from} to ${d.period.to}`),
    h("div", { style: "max-height:60vh;overflow:auto" }, parts),
    h("div", { class: "row", style: "justify-content:space-between;margin-top:.8rem;gap:.5rem" },
      h("div", { class: "row", style: "gap:.5rem" },
        h("button", { class: "link", type: "button", onclick: () => downloadFrom(`api/digest.html?days=${days}`, "digest.html") }, "Download as a web page"),
        h("button", { class: "link", type: "button", onclick: () => { dlg.close(); openUserSettings(); } }, "Get it by push or email")),
      h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close")));
}

// ======================================================================= SETTINGS: AI provider (LM Studio, OpenAI, Anthropic)
// Each account chooses what reads its documents: LM Studio on the network (an address and a model, optional token), OpenAI /
// Anthropic with its own API key, or the connection its organization shares (set up by an admin: provider and model shown,
// never the key or the address). Without a choice the server's default is used (LM Studio, when the server has one).
// `shared`: the same form for an admin setting up that shared connection (Users tab), at api/org-connection.
function connectionBox(cx, { shared = false } = {}) {
  const base = shared ? "api/org-connection" : "api/connection";
  const ORG = "org";
  const cur = () => cx.connection; // changes when the setting is saved or removed
  const saved = (id = provider.value) => cx.saved?.[id] ?? null; // what was set up for a provider, in use or not (key hint, never the key)
  const def = shared ? null : cx.server_default; // {label, base_url, model} or null
  const org = shared ? null : cx.org; // what the organization shares: {provider_label, model}, or null
  const info = (id) => cx.providers.find((x) => x.id === id) ?? {};
  const status = h("div", { class: "status", role: "status" });
  const say = (text, cls = "meta") => { status.className = `status ${cls}`; status.textContent = text; };
  const orgText = (o) => `${o.provider_label}, ${o.model}`;
  const provider = h("select", { "aria-label": "Provider" },
    org || cur()?.provider === ORG ? new Option(org ? `Shared by your organization (${org.provider_label})` : "Shared by your organization (removed)", ORG) : null,
    cx.providers.map((p) => new Option(p.label, p.id)));
  provider.value = cur()?.provider ?? (org ? ORG : "lmstudio");
  const isLm = () => provider.value === "lmstudio";
  const isOrg = () => provider.value === ORG;
  const baseUrl = h("input", { type: "text", inputmode: "url", autocomplete: "off", spellcheck: "false", placeholder: "http://localhost:1234", "aria-describedby": "lmUrlNote" });
  const urlRow = h("div", {}, h("label", {}, "LM Studio server address", baseUrl),
    h("div", { class: "meta", id: "lmUrlNote" }, "The address at which this server can reach your LM Studio server."));
  const key = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
  const keyLabel = h("span", {});
  const keyRow = h("label", {}, keyLabel, key);
  const clearKey = h("input", { type: "checkbox" });
  const clearRow = h("label", { class: "check" }, clearKey, h("span", {}, "Remove the saved token"));
  const model = h("select", { "aria-label": "Model" });
  const keyNote = h("div", { class: "meta" });
  const setModels = (list, pick) => {
    model.replaceChildren(...list.map((m) => new Option(m.name === m.id ? m.id : `${m.name} (${m.id})`, m.id)));
    if (pick && list.some((m) => m.id === pick)) model.value = pick;
  };
  const refreshUi = () => {
    const s = saved();
    urlRow.hidden = !isLm();
    keyRow.hidden = keyNote.hidden = loadBtn.hidden = isOrg();
    model.disabled = isOrg(); // the organization's model is the admin's choice
    if (isLm() && (!baseUrl.value || !baseUrl.dataset.touched)) baseUrl.value = s?.base_url ?? info("lmstudio").default_base_url ?? "";
    keyLabel.textContent = isLm() ? "API token (optional)" : "API key";
    key.setAttribute("aria-label", keyLabel.textContent);
    key.placeholder = s?.key_hint ? `saved, ending in …${s.key_hint} (leave empty to keep it)` : isLm() ? "only if you turned on authentication in LM Studio" : provider.value === "openai" ? "sk-…" : "sk-ant-…";
    clearRow.hidden = !(isLm() && s?.key_hint); clearKey.checked = false;
    forget.hidden = isOrg() || !(!isLm() && s?.key_hint);
    forget.textContent = `Forget the saved ${info(provider.value).label ?? ""} key`;
    keyNote.textContent = isLm() ? "" : provider.value === "openai" ? "Create a key at platform.openai.com › API keys." : "Create a key at platform.claude.com › API keys.";
  };
  baseUrl.oninput = () => { baseUrl.dataset.touched = "1"; model.replaceChildren(); };
  const form = () => ({ provider: provider.value, api_key: key.value.trim() || null, ...(isLm() ? { base_url: baseUrl.value.trim(), clear_key: clearKey.checked } : {}) });
  const loadModels = async () => {
    say(isLm() ? "Contacting LM Studio and loading its models…" : "Checking the key and loading models…");
    try {
      const r = await post(`${base}/models`, form());
      if (!r.models.length) { say(isLm() ? "LM Studio answered, but has no models to offer. Download or load one in LM Studio." : "This key has no models it can use.", "error"); return false; }
      const keep = saved()?.model ?? null;
      setModels(r.models, model.value || keep || r.default_model || r.models[0].id);
      if (!model.value) model.value = r.models[0].id;
      say(isLm() ? `LM Studio answered: ${plural(r.models.length, "model")} available.` : `Key works: ${plural(r.models.length, "model")} available.`);
      return true;
    } catch (e) { say(e.message, "error"); return false; }
  };
  const orgNote = () => (org
    ? `Your documents are read by ${orgText(org)}, set up by an admin of this library. It's their key and their cost; you don't see the key${org.provider === "lmstudio" ? " or the server's address" : ""}.`
    : "An admin took the shared connection away. Choose another provider.");
  provider.onchange = () => {
    model.replaceChildren(); delete baseUrl.dataset.touched; baseUrl.value = ""; refreshUi();
    if (isOrg()) { if (org) setModels([{ id: org.model, name: org.model }], org.model); say(orgNote(), org ? "meta" : "error"); }
    else if (saved()?.key_hint || isLm()) loadModels(); else say("Enter your API key, then load the models.");
  };
  const loadBtn = h("button", { class: "btn", type: "button", onclick: loadModels }, "Load models");
  const save = h("button", { class: "btn primary", type: "button" }, shared ? "Save shared connection" : "Save AI provider");
  save.onclick = async () => {
    if (isOrg()) {
      if (!org) { say(orgNote(), "error"); return; }
      say("Saving…");
      try {
        const r = await post(base, { provider: ORG }, "PUT");
        cx.connection = r.connection; cx.saved = r.saved; remove.hidden = false; refreshUi();
        say(`Saved. New documents are read by the shared connection: ${orgText(org)}.`); health();
      } catch (e) { say(e.message, "error"); }
      return;
    }
    if (!model.value && !(await loadModels())) return;
    say("Saving…");
    try {
      const r = await post(base, { ...form(), model: model.value }, "PUT");
      cx.connection = r.connection; cx.saved = r.saved; key.value = ""; delete baseUrl.dataset.touched; remove.hidden = false; refreshUi();
      const what = `${r.connection.provider_label}, ${r.connection.model}${r.connection.base_url ? ` at ${r.connection.base_url}` : ""}`;
      say(shared ? `Saved. Accounts that choose the shared connection now use ${what}.` : `Saved. New documents are read by ${what}.`);
      if (shared && r.used_by != null) cx.used_by = r.used_by;
      health();
    } catch (e) { say(e.message, "error"); }
  };
  const remove = h("button", { class: "link", type: "button", hidden: !cur() }, shared ? "Stop sharing" : def ? "Use the server default instead" : "Remove this setting");
  remove.onclick = async () => {
    const n = cx.used_by ?? 0;
    const question = shared
      ? `Stop sharing this connection? ${n ? `${plural(n, "account")} ${n === 1 ? "uses" : "use"} it; their documents can't be read until they choose another provider${def ? " or the server's default reads them" : ""}.` : "No account uses it now."} The saved key is kept.`
      : def ? `Stop using this setting? Documents will be read by the server's default (${def.label}, ${def.model}). Your saved keys are kept.` : "Remove this setting? Documents can't be read until you choose a provider again. Your saved keys are kept.";
    if (!await ask(question)) return;
    try { const r = await post(base, null, "DELETE"); cx.connection = null; cx.saved = r.saved; remove.hidden = true; refreshUi(); say(notChosen(), shared ? "meta" : def ? "meta" : "error"); health(); } catch (e) { say(e.message, "error"); }
  };
  // a saved key stays (encrypted on the server) when another provider is chosen, until it is forgotten here
  const forget = h("button", { class: "link", type: "button", hidden: true });
  forget.onclick = async () => {
    const label = info(provider.value).label, inUse = cur()?.provider === provider.value;
    const then = shared ? "accounts that use the shared connection can't have documents read until it is set up again" : def ? "the server's default will read them instead" : "documents can't be read until you choose a provider again";
    if (!await ask(`Forget the saved ${label} key? It is deleted from this server.${inUse ? ` ${label} is in use now, so ${then}.` : ""}`)) return;
    try {
      const r = await post(`${base}/saved/${provider.value}`, null, "DELETE");
      cx.connection = r.connection; cx.saved = r.saved; remove.hidden = !cur(); key.value = ""; model.replaceChildren(); refreshUi();
      say(cur() ? `${label} key forgotten.` : `${label} key forgotten. ${notChosen()}`, cur() || def || shared ? "meta" : "error"); health();
    } catch (e) { say(e.message, "error"); }
  };
  const notChosen = () => (shared ? "Not shared: each account uses its own AI provider."
    : def ? `Not chosen: documents are read by the server's default, ${def.label} at ${def.base_url} (${def.model}).`
    : org ? "Not chosen yet: choose the shared connection or your own provider. Until then documents can't be read."
    : "Not chosen yet: documents can't be read until you choose a provider.");
  refreshUi();
  const c = cur();
  if (c?.provider === ORG) { if (org) setModels([{ id: org.model, name: org.model }], org.model); say(org ? `Using the shared connection: ${orgText(org)}.` : orgNote(), org ? "meta" : "error"); }
  else if (c) {
    setModels([{ id: c.model, name: c.model }], c.model);
    const n = cx.used_by ?? 0;
    say(`${shared ? "Sharing" : "Using"} ${c.provider_label}, ${c.model}${c.base_url ? ` at ${c.base_url}` : ""}${c.key_hint ? `. Key ending in …${c.key_hint}` : ""}.${shared ? ` ${n ? `${plural(n, "account")} ${n === 1 ? "uses" : "use"} it.` : "No account uses it yet."}` : ""}`);
  } else if (isOrg()) { setModels([{ id: org.model, name: org.model }], org.model); say(`${notChosen()} ${orgNote()}`, def ? "meta" : "error"); }
  else {
    if (info(provider.value).default_model) setModels([{ id: info(provider.value).default_model, name: info(provider.value).default_model }], info(provider.value).default_model);
    else if (isLm() && def) setModels([{ id: def.model, name: def.model }], def.model);
    say(notChosen(), def || shared ? "meta" : "error");
  }
  const about = shared
    ? `One connection every account can choose under Settings › AI provider. Only accounts that choose it use it. Their documents are read with this key, at your cost; they see the provider and the model, never the key${cx.readings_per_hour ? ` or an LM Studio address. Regular accounts are limited to ${cx.readings_per_hour} readings an hour` : ""}.`
    : "What reads your documents. With LM Studio they stay on your own network. With OpenAI or Anthropic, what you upload is sent to that company to be read, with your own API key and at your own cost.";
  return h("fieldset", {}, h("legend", {}, shared ? "Shared AI connection" : "AI provider"),
    h("div", { class: "meta" }, about),
    h("div", { class: "two", style: "margin-top:.5rem" }, h("label", {}, "Provider", provider), h("label", {}, "Model", model)),
    urlRow,
    keyRow, clearRow, keyNote,
    h("div", { class: "row", style: "gap:.5rem;margin-top:.5rem;flex-wrap:wrap" }, save, loadBtn, remove, forget),
    status);
}

// ======================================================================= SETTINGS (summaries, digest, alerts)
// Settings › Advanced: how much of each document is sent to the model. (Wording differs on the API branch, where it is money.)
const TEXT_LIMIT_HINT = "Longer documents are cut here and get a note saying so. A token is about 4 characters of plain text (markup and data files take more). With LM Studio, keep this within what the model's context window holds; with a paid API you pay for every token sent.";
const NO_LIMIT_TIP = "Costs more: every document is sent whole, however long. With a paid API you pay for every token: a 300-page document is roughly 150,000 tokens, and some models charge more for requests that long (Claude Haiku 5.5: 5× above 100,000 tokens). With LM Studio, long documents take much longer, and one bigger than the model's context window can't be read at all.";
const nf = (n) => Math.round(n).toLocaleString();
/** A small "i" button with a tooltip on hover and keyboard focus (CSS only, so it also works inside the modal dialog). */
function infoTip(text, label = "More information") {
  const id = `tip-${Math.random().toString(36).slice(2, 9)}`;
  return h("span", { class: "infotip" },
    h("button", { type: "button", "aria-label": label, "aria-describedby": id, onclick: (e) => e.currentTarget.focus() }, "i"),
    h("span", { role: "tooltip", id }, text));
}
/** The text-limit controls: [element, value()] where value() is what to save (null = default, 0 = no limit, else a number). */
function textLimitBox(tl) {
  const num = h("input", { type: "number", min: tl.min, max: tl.max, step: 1000, inputmode: "numeric", value: String(tl.chars ?? tl.default), "aria-describedby": "textLimitHint" });
  const off = h("input", { type: "checkbox" });
  off.checked = tl.chars == null;
  const about = h("div", { class: "meta", id: "textLimitHint" });
  const refresh = () => {
    num.disabled = off.checked;
    const n = Number(num.value);
    about.textContent = off.checked ? "No limit: every document is sent whole." :
      Number.isFinite(n) && n > 0 ? `About ${nf(n / 4)} tokens, roughly ${nf(n / 2000)} pages of text. ${TEXT_LIMIT_HINT}` : TEXT_LIMIT_HINT;
  };
  num.oninput = refresh; off.onchange = refresh;
  const reset = h("button", { class: "link", type: "button", onclick: () => { off.checked = false; num.value = String(tl.default); refresh(); } }, `Reset to the default (${nf(tl.default)})`);
  refresh();
  const el = h("div", {},
    h("label", {}, "Characters of each document sent to the model", num),
    h("div", { class: "row tiprow", style: "gap:.4rem;align-items:center;flex-wrap:wrap" },
      h("label", { class: "check", style: "margin-top:.4rem" }, off, h("span", {}, "No limit")), infoTip(NO_LIMIT_TIP, "What does no limit cost?")),
    about, h("div", { style: "margin-top:.3rem" }, reset));
  const value = () => {
    if (off.checked) return 0;
    const n = Number(num.value);
    if (!num.value.trim() || !Number.isInteger(n) || n < tl.min || n > tl.max) {
      num.focus();
      throw new Error(`Advanced: the text limit must be a whole number from ${nf(tl.min)} to ${nf(tl.max)} characters, or tick “No limit”.`);
    }
    return n === tl.default ? null : n; // the default is followed, not copied, so a new server default applies
  };
  return [el, value];
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// ---- getting documents in without the page: the watched folder, and API tokens for scripts and scanners
function intakeBox(st) {
  const list = h("div", {}), msg = h("div", { class: "status", role: "status" });
  const name = h("input", { type: "text", placeholder: "What will use it, e.g. Scanner", maxlength: "60", "aria-label": "Token name", autocomplete: "off" });
  const scope = h("select", { "aria-label": "What the token may do" }, new Option("Add documents only", "upload"), new Option("Everything in my library", "full"));
  const make = h("button", { class: "btn", type: "button" }, "Create token");
  const base = new URL(".", location.href).href;
  const render = async () => {
    let tokens;
    try { tokens = await api("api/tokens"); } catch (e) { fill(list, h("div", { class: "error" }, e.message)); return; }
    fill(list, tokens.length ? h("table", { class: "t" }, h("tbody", {}, tokens.map((t) => {
      const revoke = h("button", { class: "btn sm", type: "button", "aria-label": `Revoke the token ${t.name}` }, "Revoke");
      revoke.onclick = async () => { if (!await ask(`Revoke “${t.name}”? Whatever uses it stops working at once.`)) return; revoke.disabled = true; try { await api(`api/tokens/${t.id}`, { method: "DELETE" }); render(); } catch (e) { toastError(e.message); revoke.disabled = false; } };
      return h("tr", {}, h("td", {}, t.name), h("td", { class: "meta" }, t.scope === "full" ? "everything in the library" : "add documents only"), h("td", { class: "meta" }, `…${t.hint}`),
        h("td", { class: "meta" }, t.last_used ? `last used ${ago(t.last_used)}` : "never used"), h("td", {}, revoke));
    }))) : h("div", { class: "meta" }, "No tokens yet."));
  };
  make.onclick = async () => {
    msg.className = "status meta"; msg.textContent = "";
    make.disabled = true;
    try {
      const t = await post("api/tokens", { name: name.value, scope: scope.value });
      name.value = "";
      const example = `curl -H "Authorization: Bearer ${t.token}" --data-binary @scan.pdf "${base}api/jobs?filename=scan.pdf&duplicates=skip"`;
      fill(msg, h("div", { class: "secretbox" }, h("div", {}, h("strong", {}, "Copy it now: "), "it is shown this once and can't be shown again."),
        h("input", { type: "text", readonly: "", value: t.token, "aria-label": "The new token", onfocus: (e) => e.target.select() }),
        h("div", { class: "meta", style: "margin-top:.35rem" }, "Send a file with it, for example:"), h("pre", { class: "codeline" }, example)));
      render();
    } catch (e) { msg.className = "status error"; msg.textContent = e.message; }
    make.disabled = false;
  };
  render();
  return h("fieldset", {}, h("legend", {}, "Adding documents automatically"),
    st.inbox ? h("div", {}, h("strong", {}, "Watched folder. "), "Any file put into ", h("code", {}, st.inbox.folder), " in the server's data folder is read into your library within a minute, as if you had dropped it on the page. ",
      "A folder inside it becomes a tag (", h("code", {}, `${st.inbox.folder}Taxes 2026/`), "). Point a scanner or a synced folder at it.",
      st.inbox.path ? h("div", { class: "meta" }, "On this server: ", h("code", {}, st.inbox.path)) : null,
      h("div", { class: "meta" }, "Files that were taken move to ", h("code", {}, "_done"), "; ones that can't be opened to ", h("code", {}, "_failed"), ", with the reason beside them. ", h("button", { class: "link", type: "button", "data-faq": "faq-inbox" }, "More about this")))
      : h("div", { class: "meta" }, "The watched folder is turned off on this server (INBOX=off)."),
    h("div", { style: "margin-top:.7rem" }, h("strong", {}, "API tokens. "), "For a script, a scanner or an automation to add documents without your password. A token can never change your password, your AI key or other tokens."),
    list, h("div", { class: "three", style: "margin-top:.4rem;align-items:end" }, name, scope, make), msg);
}

/**
 * Settings › Webhooks: the library POSTs each document it reads (and each one it flags) to the user's own endpoint, signed
 * with that endpoint's secret (lib/webhooks.js). Saved at once, not with the Save button: like API tokens.
 */
function webhooksBox() {
  const list = h("div", {}), msg = h("div", { class: "status", role: "status" });
  const url = h("input", { type: "url", placeholder: "https://hooks.zapier.com/… or your own endpoint", autocomplete: "off", spellcheck: "false", "aria-label": "Webhook address" });
  const evRead = h("input", { type: "checkbox", checked: true }), evFlag = h("input", { type: "checkbox", checked: true });
  const add = h("button", { class: "btn", type: "button" }, icon("plus", "sm"), "Add endpoint");
  const EV = { "document.read": "every document read", "document.flagged": "documents flagged for review" };
  const render = async () => {
    let d;
    try { d = await api("api/webhooks"); } catch (e) { fill(list, h("div", { class: "error" }, e.message)); return; }
    fill(list, d.hooks.length ? h("table", { class: "t", style: "margin:.5rem 0" }, h("tbody", {}, d.hooks.map((x) => {
      const test = h("button", { class: "btn sm", type: "button" }, "Send a test");
      test.onclick = async () => {
        test.disabled = true;
        try { const r = await post(`api/webhooks/${x.id}/test`); r.ok ? toast(`The endpoint answered ${r.status}`, "good", { title: "Test delivered" }) : toastError(`Test failed: the endpoint ${r.error}`); render(); }
        catch (e) { toastError(e.message); test.disabled = false; }
      };
      const del = h("button", { class: "btn sm", type: "button", "aria-label": `Remove the webhook ${x.url}` }, "Remove");
      del.onclick = async () => { if (!(await ask(`Remove the webhook to ${x.url}? It stops getting documents at once.`))) return; try { await api(`api/webhooks/${x.id}`, { method: "DELETE" }); render(); } catch (e) { toastError(e.message); } };
      const last = x.last ? (x.last.ok ? h("span", { class: "badge good" }, h("span", { class: "dot" }), `${x.last.event} ${ago(x.last.at)}`) : h("span", { class: "badge crit", title: x.last.error ?? "" }, h("span", { class: "dot" }), `failed ${ago(x.last.at)}: ${x.last.error ?? x.last.status}`)) : h("span", { class: "meta" }, "nothing sent yet");
      return h("tr", {}, h("td", { style: "max-width:15rem;overflow-wrap:anywhere" }, h("div", {}, x.url), h("div", { class: "meta" }, x.events.map((e) => EV[e] ?? e).join(", "), ` · secret …${x.hint}`)), h("td", {}, last), h("td", { style: "white-space:nowrap" }, test, " ", del));
    }))) : h("div", { class: "meta", style: "margin:.4rem 0" }, "No webhooks yet."));
  };
  add.onclick = async () => {
    msg.className = "status meta"; msg.textContent = "";
    const events = [evRead.checked && "document.read", evFlag.checked && "document.flagged"].filter(Boolean);
    add.disabled = true;
    try {
      const x = await post("api/webhooks", { url: url.value.trim(), events });
      url.value = "";
      fill(msg, h("div", { class: "secretbox" }, h("div", {}, h("strong", {}, "Signing secret: "), "copy it now, it is shown this once."),
        h("input", { type: "text", readonly: "", value: x.secret, "aria-label": "Signing secret", onfocus: (e) => e.target.select() }),
        h("div", { class: "meta", style: "margin-top:.35rem" }, "Each delivery carries X-Library-Signature: sha256=HMAC-SHA256(secret, \"<X-Library-Timestamp>.<body>\"). Check it to be sure a request came from your library.")));
      render();
    } catch (e) { msg.className = "status error"; msg.textContent = e.message; }
    add.disabled = false;
  };
  render();
  return h("fieldset", { id: "set-webhooks" }, h("legend", {}, "Webhooks"),
    h("div", { class: "meta" }, "Send each document to Zapier, Make, n8n or your own system the moment it's read: its type, tags, the key values and everything read from it, as JSON. Whatever you connect then gets your documents."),
    list,
    h("div", { class: "row", style: "gap:.5rem;margin-top:.3rem" }, h("div", { class: "grow" }, url), add),
    h("div", { class: "row", style: "gap:1rem;margin-top:.35rem" }, h("label", { class: "check" }, evRead, "Every document read"), h("label", { class: "check" }, evFlag, "Documents flagged for review")),
    msg);
}

/** Settings › Advanced: whether the OCR text of a scan or photo goes to the model along with the page image. */
function scanTextBox(sc) {
  const auto = `Automatic (${sc.server_default === "auto" ? "on for a local model, off for OpenAI and Anthropic" : sc.server_default === "on" ? "on" : "off"})`;
  const pick = h("select", { "aria-describedby": "scanTextHint" }, [["", auto], ["on", "Always"], ["off", "Never"]].map(([v, t]) => new Option(t, v)));
  pick.value = sc.choice ?? "";
  const about = h("div", { class: "meta", id: "scanTextHint" });
  const refresh = () => {
    const on = pick.value ? pick.value === "on" : sc.choice == null ? sc.now === "on" : null;
    about.replaceChildren(
      !sc.ocr ? "Text recognition (OCR) is turned off on this server, so scans are always read from the image alone. "
        : on == null ? "Follows the AI provider you use. "
        : on ? "Scans are read from the page image together with the words text recognition (OCR) finds on it. A small local model then misreads fewer digits and skips fewer rows; it takes a little longer. "
        : "Scans are read from the page image alone. Right for Claude and GPT models, which read images well by themselves. ",
      h("button", { class: "link", type: "button", "data-faq": "faq-scan-text" }, "When does it help?"));
  };
  pick.onchange = refresh;
  refresh();
  return [h("div", { style: "margin-top:.8rem" }, h("label", {}, "Scans and photos: give the model the page's text as well", pick), about), () => pick.value || null];
}

/** Settings › Advanced: how many pages of a long scan the model reads, and how many it is shown at a time. */
function scanPagesBox(sp, sb) {
  const autoPages = sp.auto == null ? "every page" : `the first ${nf(sp.auto)}`;
  const pick = h("select", { "aria-describedby": "scanPagesHint" }, [["", `Automatic (${autoPages})`], ["all", "Every page"], ["some", "Only the first…"]].map(([v, t]) => new Option(t, v)));
  pick.value = sp.choice == null ? "" : sp.choice === 0 ? "all" : "some";
  const num = h("input", { type: "number", min: 1, max: sp.max, step: 1, inputmode: "numeric", "aria-label": "Pages to read", style: "margin-top:.3rem", value: String(sp.choice || sp.auto || 10) });
  const size = h("input", { type: "number", min: 1, max: sb.max, step: 1, inputmode: "numeric", placeholder: `Automatic (${sb.auto})`, value: sb.choice == null ? "" : String(sb.choice), "aria-describedby": "scanPagesHint" });
  const about = h("div", { class: "meta", id: "scanPagesHint" });
  const refresh = () => {
    num.hidden = pick.value !== "some";
    const pages = pick.value === "some" ? Number(num.value) : pick.value === "all" ? null : sp.auto;
    const at = Number(size.value) || sb.auto;
    const requests = pages ? Math.ceil(pages / at) : null;
    about.replaceChildren(
      pages ? `A longer scan stops after page ${nf(pages)}: at most ${nf(requests)} request${requests === 1 ? "" : "s"} to the model. The document says so, and the text of the other pages can still be searched. `
        : `A long scan is read ${nf(at)} page${at === 1 ? "" : "s"} at a time and put together: a 40-page scan takes ${nf(Math.ceil(40 / at))} requests${sp.local ? ", often a minute or more each on a local model" : ", billed to your key"}. `,
      sp.local ? "If the model runs out of memory or context, show it fewer pages at a time. " : "",
      h("button", { class: "link", type: "button", "data-faq": "faq-scan-long" }, "How are long documents read?"));
  };
  pick.onchange = refresh; num.oninput = refresh; size.oninput = refresh;
  refresh();
  const whole = (el, max, what) => {
    const n = Number(el.value);
    if (!el.value.trim() || !Number.isInteger(n) || n < 1 || n > max) { el.focus(); throw new Error(`Advanced: ${what} must be a whole number from 1 to ${nf(max)}.`); }
    return n;
  };
  return [h("div", { style: "margin-top:.8rem" },
    h("div", { class: "two" }, h("label", {}, "Pages of a scan to read", pick, num), h("label", {}, "Pages shown to the model at a time", size)), about),
  () => ({ scan_pages: pick.value === "" ? null : pick.value === "all" ? 0 : whole(num, sp.max, "the number of scan pages"), scan_batch: size.value.trim() ? whole(size, sb.max, "the pages at a time") : null })];
}

async function openUserSettings() {
  const dlg = $("dlg");
  dlg.className = "wide settings";
  let st, cx;
  try { [st, cx] = await Promise.all([api("api/settings"), api("api/connection")]); } catch (e) { toastError(e.message); return; }
  const providerSet = connectionBox(cx);
  const d = st.digest;
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const chk = (checked, label, hint) => { const c = h("input", { type: "checkbox" }); c.checked = !!checked; return { box: c, el: h("label", { class: "check" }, c, h("span", {}, label, hint ? h("div", { class: "meta" }, hint) : null)) }; };
  const sel = (label, value, opts) => { const e = h("select", { "aria-label": label }, opts.map(([v, t]) => new Option(t, String(v)))); e.value = String(value); return { e, el: h("label", {}, label, e) }; };
  const noAi = typeof st.uploads_no_ai === "boolean" ? chk(st.uploads_no_ai, "Keep new documents away from AI", "For everything added from now on: uploads, the watched folder and the API. The upload box can say otherwise for a batch. Documents already here don't change.") : null;
  // per document type; "types added later" is the general switch, which also covers any type without its own choice
  const typeBoxes = (st.summary_types ?? []).map((t) => ({ id: t.id, ...chk(t.auto, t.name) }));
  const auto = chk(st.auto_summarize, "Document types added later");
  const setAll = (v) => { for (const t of typeBoxes) t.box.checked = v; auto.box.checked = v; };
  const summaryBox = [
    h("div", { class: "meta" }, "After a document is read, the model also writes a short summary of it (one more model call per document: about a minute on a small local model, or billed to your key with a paid API). Choose which types of document get one. You can still summarize any document by hand."),
    h("div", { class: "row", style: "gap:.8rem;margin-top:.4rem" },
      h("button", { class: "link", type: "button", onclick: () => setAll(true) }, "All"),
      h("button", { class: "link", type: "button", onclick: () => setAll(false) }, "None")),
    h("div", { class: "two typechecks" }, typeBoxes.map((t) => t.el), auto.el),
  ];
  const on = chk(d.enabled, "Send me a digest");
  const freq = sel("How often", d.frequency, [["weekly", "Every week"], ["daily", "Every day"]]);
  const day = sel("Day", d.day, DAYS.map((x, i) => [i, x]));
  const hour = sel("Time", d.hour, Array.from({ length: 24 }, (_, i) => [i, new Date(Date.UTC(2026, 0, 1, i)).toLocaleTimeString(undefined, { hour: "numeric", timeZone: "UTC" })]));
  const detail = sel("Detail", d.detail, [["full", "Everything (names, amounts, dates)"], ["counts", "Only counts (no names or amounts)"]]);
  const alerts = chk(d.alerts, "Also send urgent alerts as they happen", "Overdue bills, things due within 2 days, late or incomplete documents. Checked every few minutes; each alert is sent once.");
  const hookUrl = h("input", { type: "url", value: d.webhook?.url ?? "", placeholder: "https://ntfy.sh/your-private-topic", autocomplete: "off", spellcheck: "false" });
  const hookFmt = sel("Format", d.webhook?.format ?? "ntfy", [["ntfy", "ntfy (push to your phone)"], ["slack", "Slack"], ["discord", "Discord"], ["json", "JSON (anything else)"]]);
  const email = h("input", { type: "email", value: d.email ?? "", placeholder: st.email_available ? "you@example.com" : "not set up on this server", disabled: !st.email_available || null, autocomplete: "email" });
  freq.e.onchange = () => { day.el.hidden = freq.e.value === "daily"; };
  day.el.hidden = d.frequency === "daily";
  const [limitEl, limitValue] = st.text_limit ? textLimitBox(st.text_limit) : [null, () => undefined]; // undefined: a server from before this setting
  const [scanEl, scanValue] = st.scan_text ? scanTextBox(st.scan_text) : [null, () => undefined];
  const [pagesEl, pagesValue] = st.scan_pages ? scanPagesBox(st.scan_pages, st.scan_batch) : [null, () => ({})];
  const msg = h("div", { class: "status", role: "status" });
  const lastLine = (when, res, what) => (when ? h("div", { class: "meta" }, `Last ${what}: ${new Date(when).toLocaleString()} — ${(res ?? []).map((r) => `${r.channel} ${r.ok ? "✓" : `failed (${r.error})`}`).join(", ") || "nothing sent"}`) : null);
  const body = () => ({
    auto_summarize: auto.box.checked,
    max_text_chars: limitValue(),
    ...(noAi ? { uploads_no_ai: noAi.box.checked } : {}),
    ...(scanEl ? { scan_text: scanValue() } : {}),
    ...pagesValue(),
    auto_summarize_types: Object.fromEntries(typeBoxes.map((t) => [t.id, t.box.checked])),
    digest: { enabled: on.box.checked, frequency: freq.e.value, day: Number(day.e.value), hour: Number(hour.e.value), tz: browserTz, detail: detail.e.value, alerts: alerts.box.checked,
      webhook: hookUrl.value.trim() ? { url: hookUrl.value.trim(), format: hookFmt.e.value } : null, ...(st.email_available ? { email: email.value.trim() || null } : {}) },
  });
  const save = async () => {
    msg.className = "status meta"; msg.textContent = "Saving…";
    try { st = await post("api/settings", body(), "PUT"); summarySettings = st; setUploadDefault(st); msg.textContent = "Saved."; const sp = document.querySelector("#schemaEditor .sumpref:not(.detectpref)"); if (sp && draft) sp.replaceWith(summaryPref(draft)); return true; }
    catch (e) { msg.className = "status error"; msg.textContent = e.message; return false; }
  };
  const test = h("button", { class: "btn", type: "button" }, "Save and send a test");
  test.onclick = async () => {
    if (!(await save())) return;
    msg.textContent = "Sending…";
    try {
      const r = await post("api/digest/send");
      const bad = r.results.filter((x) => !x.ok);
      msg.className = bad.length ? "status error" : "status meta";
      msg.textContent = bad.length ? bad.map((x) => `${x.channel}: ${x.error}`).join("; ") : `Sent to ${r.results.map((x) => x.channel).join(" and ")}.`;
    } catch (e) { msg.className = "status error"; msg.textContent = e.message; }
  };
  const jump = (id, label) => h("button", { class: "tchip", type: "button", onclick: () => dlg.querySelector(`#${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }) }, label);
  fill(dlg, h("div", { class: "sethead" }, h("h2", {}, "Settings"), h("button", { class: "iconbtn", type: "button", "aria-label": "Close", onclick: () => dlg.close() }, icon("x"))),
    h("div", { class: "setnav" }, jump("set-ai", "AI model"), noAi ? jump("set-private", "Without AI") : null, jump("set-intake", "Import & API"), jump("set-webhooks", "Webhooks"), jump("set-summaries", "AI summaries"), jump("set-digest", "Digest & alerts")),
    Object.assign(providerSet, { id: "set-ai" }),
    noAi ? h("fieldset", { id: "set-private" }, h("legend", {}, "Documents without AI"),
      h("ul", { class: "aiways" },
        h("li", {}, h("strong", {}, "No AI. "), "Text is read on this server and can be searched. You fill in dates and amounts yourself."),
        h("li", {}, h("strong", {}, "Local AI. "), "LM Studio on your own computer or network fills them in. Nothing leaves your network."),
        h("li", {}, h("strong", {}, "Cloud AI. "), "OpenAI or Anthropic fills them in. Documents are sent to that company.")),
      noAi.el, h("button", { class: "link", type: "button", "data-faq": "faq-no-ai" }, "More about documents without AI")) : null,
    Object.assign(intakeBox(st), { id: "set-intake" }),
    webhooksBox(),
    h("fieldset", { id: "set-summaries" }, h("legend", {}, "Automatic AI summaries"), summaryBox),
    h("fieldset", { id: "set-digest" }, h("legend", {}, "Digest and alerts"),
      on.el, h("div", { class: "three" }, freq.el, day.el, hour.el), h("div", { class: "meta" }, `Times are in your time zone (${browserTz}).`),
      detail.el, alerts.el,
      h("label", {}, "Send to a webhook"), h("div", { class: "two" }, hookUrl, hookFmt.e),
      h("div", { class: "meta" }, "For phone notifications: install the ntfy app, subscribe to a long random topic name, and paste https://ntfy.sh/that-topic here."),
      h("label", {}, "Send by email"), email,
      st.email_available ? null : h("div", { class: "meta" }, "An admin can set this up with the SMTP_* settings (see the README)."),
      h("div", { class: "meta", style: "margin-top:.4rem" }, "A digest leaves this computer and goes to the service you choose. Choose “Only counts” if you'd rather not send names or amounts."),
      lastLine(d.last_sent, d.last_status, "digest"), lastLine(d.last_alert_sent, d.last_alert_status, "alert")),
    limitEl ? h("details", { class: "advanced", open: st.text_limit.custom || st.scan_text?.choice != null || st.scan_pages?.choice != null || st.scan_batch?.choice != null || null }, h("summary", {}, "Advanced"),
      h("fieldset", {}, h("legend", {}, "Reading documents"), limitEl, pagesEl, scanEl)) : null,
    msg,
    h("div", { class: "row", style: "justify-content:space-between;margin-top:.8rem;gap:.5rem" },
      h("button", { class: "link", type: "button", onclick: () => { dlg.close(); openDigest(); } }, "Preview the digest"),
      h("div", { class: "row", style: "gap:.5rem" }, test, h("button", { class: "btn primary", type: "button", onclick: async () => { if (await save()) setTimeout(() => dlg.close(), 400); } }, "Save"), h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Close"))));
  if (!dlg.open) dlg.showModal();
}
$("settingsBtn").onclick = openUserSettings;

// ======================================================================= EDITING WHAT WAS READ
// A form built from the document type (every field, table rows that can be added, removed and reordered), or the raw JSON.
// The server re-checks everything on save, keeps the first reading, and can put it back.
let editState = null; // {r, draft, mode: "form"|"json", invalid: Set, dirty}

function renderEditInfo(r) {
  const box = $("editInfo");
  const edits = (r.edits ?? []).filter((e) => !e.reverted);
  const last = r.edits?.at(-1);
  if (!r.original_data && !last) { box.replaceChildren(); return; }
  const revert = r.original_data ? h("button", { class: "link", type: "button" }, "Put back the original reading") : null;
  if (revert) revert.onclick = async () => {
    if (!await ask("Undo every correction and go back to what was first read from the document?")) return;
    try { await post(`api/results/${r.id}/revert`); view(await api("api/results/" + r.id)); loadHistory(); } catch (e) { toastError(e.message); }
  };
  fill(box, h("div", { class: "editinfo" },
    r.original_data ? statusChip("warn", "✎", "Corrected by hand") : null,
    last ? h("span", { title: new Date(last.at).toLocaleString() }, last.reverted ? `Original reading restored on ${new Date(last.at).toLocaleDateString()}` : `${plural(edits.length, "save")}, last on ${new Date(last.at).toLocaleDateString()} by ${last.by} (${plural(last.count, "value")} changed)`) : null,
    revert));
}

function endEdit() {
  editState = null;
  $("editView").hidden = true;
  $("editView").replaceChildren();
  $("viewTabs").hidden = false;
  $("editBtn").hidden = !shown || shown.classification?.method === "parser";
}

function startEdit() {
  const r = shown;
  if (!r) return;
  editState = { r, draft: structuredClone(r.data ?? {}), mode: "form", invalid: new Set(), dirty: false };
  $("viewTabs").hidden = true; $("fieldsView").hidden = true; $("out").hidden = true;
  $("editView").hidden = false;
  renderEditor2();
}
$("editBtn").onclick = startEdit;

function renderEditor2() {
  const st = editState, r = st.r;
  const def = schemas.find((x) => x.id === r.schema_id);
  const model = def ? tryFields(def.schema) : null;
  if (!model) st.mode = "json";
  const msg = h("div", { role: "status", class: "meta" });
  const reviewBox = r.needs_review && !r.reviewed ? h("input", { type: "checkbox" }) : null;
  if (reviewBox) reviewBox.checked = true;
  const tabs = h("div", { class: "tabs2" }, model ? [["form", "Form"], ["json", "JSON"]].map(([k, label]) => {
    const b = h("button", { type: "button", class: st.mode === k ? "active" : "" }, label);
    b.onclick = () => { if (k === st.mode) return; if (st.mode === "json" && !readJsonArea(msg)) return; st.mode = k; renderEditor2(); };
    return b;
  }) : h("span", { class: "meta" }, "This type can only be edited as JSON."));
  const save = h("button", { class: "btn primary", type: "button" }, "Save changes");
  const cancel = h("button", { class: "btn", type: "button" }, "Cancel");
  cancel.onclick = async () => { if (st.dirty && !await ask("Discard your changes?")) return; endEdit(); setViewTab("fields"); };
  save.onclick = async () => {
    if (st.mode === "json" && !readJsonArea(msg)) return;
    if (st.invalid.size) { msg.className = "error"; msg.textContent = `Fix the highlighted ${plural(st.invalid.size, "value")} first (numbers must be numbers, dates YYYY-MM-DD).`; return; }
    save.disabled = true; msg.className = "meta"; msg.textContent = "Saving and re-checking…";
    try {
      await post(`api/results/${r.id}/data`, { data: st.draft, reviewed: reviewBox?.checked === true }, "PUT");
      editState = null;
      view(await api("api/results/" + r.id));
      loadHistory();
    } catch (e) { msg.className = "error"; msg.textContent = e.message; save.disabled = false; }
  };
  const body = st.mode === "json"
    ? h("textarea", { class: "json", id: "editJson", spellcheck: "false", "aria-label": "Document data as JSON", oninput: () => { st.dirty = true; } }, JSON.stringify(st.draft, null, 2))
    : h("div", {}, model.fields.filter((f) => f.key !== "document_type").map((f) => fieldEditor(f, st.draft, f.key, f.key)), extraKeys(model.fields, st.draft));
  fill($("editView"),
    h("div", { class: "editbar" }, tabs, h("span", { class: "grow" }), reviewBox ? h("label", { class: "meta", style: "display:flex;gap:.3rem;align-items:center" }, reviewBox, "Mark as reviewed") : null, cancel, save),
    h("div", { class: "meta", style: "margin-bottom:.35rem" }, "Empty a box to clear a value. Your changes are checked again when you save; the first reading is kept and can be put back."),
    msg, h("div", { class: "ed" }, body));
}

function readJsonArea(msg) {
  const ta = $("editJson");
  if (!ta) return true;
  try {
    const v = JSON.parse(ta.value);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("The data must be a JSON object { … }");
    editState.draft = v; editState.invalid.clear();
    return true;
  } catch (e) { msg.className = "error"; msg.textContent = `That isn't valid JSON: ${e.message}`; ta.classList.add("bad"); return false; }
}

/** Keys in the data that the type doesn't describe (kept as they are; shown read-only so nothing is hidden). */
function extraKeys(fields, obj) {
  const known = new Set(fields.map((f) => f.key));
  const extra = Object.keys(obj ?? {}).filter((k) => !known.has(k) && k !== "document_type");
  return extra.length ? h("div", { class: "meta", style: "margin-top:.4rem" }, `Also in the data (edit in JSON): ${extra.join(", ")}`) : null;
}

const fieldName = (f) => (f.key ? f.key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "");
const markDirty2 = () => { if (editState) editState.dirty = true; };

/** One input for a single value. `onset(value)` receives null for an empty box. */
function primInput(type, choices, value, onset, path) {
  const st = editState;
  const grounded = !!shown?.grounding?.fields?.[path];
  const focus = () => { if (grounded) highlight(path); };
  if (choices?.length || type === "boolean") {
    const opts = type === "boolean" ? [["", "—"], ["true", "Yes"], ["false", "No"]] : [["", "—"], ...choices.map((c) => [c, c]), ...(value != null && !choices.includes(value) ? [[value, value]] : [])];
    const sel = h("select", { "aria-label": path }, opts.map(([v, t]) => new Option(t, v)));
    sel.value = value == null ? "" : String(value);
    sel.onchange = () => { markDirty2(); onset(sel.value === "" ? null : type === "boolean" ? sel.value === "true" : sel.value); };
    sel.onfocus = focus;
    return sel;
  }
  const isDate = type === "date" && (value == null || /^\d{4}-\d{2}-\d{2}$/.test(value));
  const long = type === "text" && typeof value === "string" && value.length > 70;
  const el = long ? h("textarea", { rows: Math.min(6, Math.ceil(value.length / 70)), "aria-label": path }, value)
    : h("input", { type: isDate ? "date" : "text", value: value == null ? "" : String(value), "aria-label": path, inputmode: type === "number" || type === "integer" ? "decimal" : null, class: grounded ? "grounded" : null, title: grounded ? "Found on the page: focus to highlight it" : null });
  el.onfocus = focus;
  el.oninput = () => {
    markDirty2();
    const raw = el.value;
    let ok = true, v = raw.trim() === "" ? null : raw;
    if (v != null && (type === "number" || type === "integer")) {
      const n = Number(raw.replace(/[\s,$€£]/g, ""));
      ok = Number.isFinite(n) && (type === "number" || Number.isInteger(n));
      v = ok ? n : raw;
    } else if (v != null && type === "date" && !isDate) ok = /^\d{4}-\d{1,2}-\d{1,2}$/.test(raw.trim());
    el.classList.toggle("bad", !ok);
    if (ok) st.invalid.delete(path); else st.invalid.add(path);
    if (ok) onset(v);
  };
  return el;
}

/** The editor for one field of `obj` (mutated in place). */
function fieldEditor(f, obj, key, path) {
  const label = h("label", { title: f.description || null }, fieldName(f), f.required ? h("span", { class: "req" }, " *") : null);
  const set = (v) => { obj[key] = v; };
  const val = obj?.[key];
  if (PRIMITIVE_TYPES.includes(f.type)) return h("div", { class: "frow2" }, label, primInput(f.type, f.choices, val, set, path));
  if (f.type === "group") {
    if (val == null || typeof val !== "object" || Array.isArray(val)) obj[key] = {};
    return h("div", { class: "grp" }, h("div", { class: "gl", title: f.description || null }, fieldName(f)), (f.fields ?? []).map((sub) => fieldEditor(sub, obj[key], sub.key, `${path}.${sub.key}`)));
  }
  if (f.type === "table") return h("div", { class: "grp" }, h("div", { class: "gl", title: f.description || null }, fieldName(f)), tableEditor(f, obj, key, path));
  if (f.type === "list") return h("div", { class: "grp" }, h("div", { class: "gl" }, fieldName(f)), listEditor(f, obj, key, path));
  if (f.type === "map") return h("div", { class: "grp" }, h("div", { class: "gl" }, fieldName(f)), mapEditor(f, obj, key, path));
  // raw: this part as JSON
  const ta = h("textarea", { rows: 4, spellcheck: "false", "aria-label": path, style: "font-family:ui-monospace,monospace" }, val == null ? "" : JSON.stringify(val, null, 1));
  ta.oninput = () => {
    markDirty2();
    try { obj[key] = ta.value.trim() ? JSON.parse(ta.value) : null; ta.classList.remove("bad"); editState.invalid.delete(path); }
    catch { ta.classList.add("bad"); editState.invalid.add(path); }
  };
  return h("div", { class: "frow2" }, label, ta);
}

function tableEditor(f, obj, key, path) {
  if (!Array.isArray(obj[key])) obj[key] = obj[key] == null ? [] : obj[key];
  const rows = obj[key], cols = f.fields ?? [];
  const box = h("div");
  const draw = () => {
    const head = h("tr", {}, h("th", {}, ""), cols.map((c) => h("th", { title: c.description || null }, fieldName(c), c.required ? h("span", { class: "req" }, " *") : null)));
    const body = rows.map((row, i) => {
      if (row == null || typeof row !== "object") rows[i] = row = {};
      const ops = h("td", { class: "ops" },
          h("button", { type: "button", title: "Move up", "aria-label": `Move row ${i + 1} up`, disabled: i === 0 || null, onclick: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; markDirty2(); clearInvalid(path); draw(); } }, "↑"),
          h("button", { type: "button", title: "Insert a row below", "aria-label": `Insert a row after row ${i + 1}`, onclick: () => { rows.splice(i + 1, 0, blankRow(cols)); markDirty2(); clearInvalid(path); draw(); } }, "+"),
          h("button", { type: "button", title: "Delete row", "aria-label": `Delete row ${i + 1}`, onclick: () => { rows.splice(i, 1); markDirty2(); clearInvalid(path); draw(); } }, "✕"));
      return h("tr", {}, ops, cols.map((c) => h("td", { class: c.type === "text" ? "wide" : c.type === "date" ? "mid" : "" }, PRIMITIVE_TYPES.includes(c.type)
        ? primInput(c.type, c.choices, row[c.key], (v) => { row[c.key] = v; }, `${path}[${i}].${c.key}`)
        : (() => { const ta = h("input", { value: row[c.key] == null ? "" : JSON.stringify(row[c.key]), "aria-label": `${path}[${i}].${c.key}` }); ta.oninput = () => { markDirty2(); try { row[c.key] = ta.value.trim() ? JSON.parse(ta.value) : null; ta.classList.remove("bad"); editState.invalid.delete(`${path}[${i}].${c.key}`); } catch { ta.classList.add("bad"); editState.invalid.add(`${path}[${i}].${c.key}`); } }; return ta; })())));
    });
    fill(box, h("div", { class: "tbl" }, h("table", {}, h("thead", {}, head), h("tbody", {}, body))),
      h("button", { class: "link add", type: "button", onclick: () => { rows.push(blankRow(cols)); markDirty2(); draw(); box.querySelector("tbody tr:last-child input, tbody tr:last-child select")?.focus(); } }, `+ Add a row${rows.length ? ` (${rows.length} now)` : ""}`));
  };
  draw();
  return box;
}
const blankRow = (cols) => Object.fromEntries(cols.map((c) => [c.key, c.type === "table" || c.type === "list" ? [] : null]));
/** Row positions changed: per-cell invalid marks under this table no longer point at the right cells. */
function clearInvalid(prefix) { for (const p of [...editState.invalid]) if (p.startsWith(prefix + "[")) editState.invalid.delete(p); }

function listEditor(f, obj, key, path) {
  if (!Array.isArray(obj[key])) obj[key] = obj[key] == null ? [] : [obj[key]];
  const items = obj[key], box = h("div");
  const draw = () => fill(box, items.map((v, i) => h("div", { class: "frow2", style: "grid-template-columns:1fr auto" },
    primInput(f.item ?? "text", null, v, (x) => { items[i] = x; }, `${path}[${i}]`),
    h("span", { class: "ops" }, h("button", { type: "button", "aria-label": `Remove item ${i + 1}`, onclick: () => { items.splice(i, 1); markDirty2(); clearInvalid(path); draw(); } }, "✕")))),
  h("button", { class: "link add", type: "button", onclick: () => { items.push(null); markDirty2(); draw(); } }, "+ Add"));
  draw();
  return box;
}

function mapEditor(f, obj, key, path) {
  if (obj[key] == null || typeof obj[key] !== "object" || Array.isArray(obj[key])) obj[key] = {};
  const box = h("div");
  const draw = () => {
    const m = obj[key];
    fill(box, Object.entries(m).map(([k, v]) => {
      const kin = h("input", { value: k, "aria-label": "Label" });
      kin.onchange = () => {
        const nk = kin.value.trim();
        if (!nk || nk === k) { kin.value = k; return; }
        if (nk in m) { toastError(`“${nk}” is already there.`); kin.value = k; return; }
        obj[key] = Object.fromEntries(Object.entries(m).map(([a, b]) => (a === k ? [nk, b] : [a, b]))); markDirty2(); draw();
      };
      return h("div", { class: "frow2", style: "grid-template-columns:minmax(90px,34%) 1fr auto" }, kin,
        primInput(f.item ?? "text", null, v, (x) => { obj[key][k] = x; }, `${path}.${k}`),
        h("span", { class: "ops" }, h("button", { type: "button", "aria-label": `Remove ${k}`, onclick: () => { delete obj[key][k]; markDirty2(); draw(); } }, "✕")));
    }), h("button", { class: "link add", type: "button", onclick: async () => {
      const k = await askText("Label for the new value");
      if (!k?.trim()) return;
      if (k.trim() in obj[key]) { toastError("That label is already there."); return; }
      obj[key][k.trim()] = null; markDirty2(); draw();
    } }, "+ Add a value"));
  };
  draw();
  return box;
}

// ======================================================================= COMMAND PALETTE (Ctrl/⌘ K)
// One box to go anywhere: pages, actions, and documents (searched by name, tags and everything read from them).
const pal = { items: [], sel: 0, seq: 0, timer: null };
function paletteCommands() {
  const go = (tab, label, ico, sub) => ({ group: "Go to", label, ico, sub, run: () => { if (shown && tab !== "documents") closeViewer(); showTab(tab); } });
  return [
    go("dashboard", "Home", "home"), go("documents", "Library", "library"), go("review", "Review", "review", "Documents to check"),
    go("ask", "Ask AI", "sparkles", "Answers from your documents"), go("explore", "Explore", "explore", "Reports on any field"), go("trends", "Trends", "trends"),
    go("schemas", "Document types", "types"), ...(me?.admin ? [go("users", "Users", "users")] : []), go("help", "Help", "help", "Guides, troubleshooting, FAQ"),
    { group: "Actions", label: "Upload documents", ico: "upload", keys: "U", run: () => openUpload() },
    { group: "Actions", label: "Review flagged documents one by one", ico: "check-circle", run: () => { showTab("review"); startReview(); } },
    { group: "Actions", label: "Suggest a document type with AI", ico: "sparkles", run: () => { showTab("schemas"); $("aiSchema").click(); } },
    { group: "Actions", label: "New document type", ico: "plus", run: () => { showTab("schemas"); $("newSchema").click(); } },
    { group: "Actions", label: "Export the library to Excel", ico: "download", run: () => { showTab("documents"); $("libExport").click(); } },
    { group: "Actions", label: "Settings", ico: "settings", run: () => openUserSettings() },
    { group: "Actions", label: "Keyboard shortcuts", ico: "keyboard", keys: "?", run: showShortcuts },
    { group: "Theme", label: "Light theme", ico: "sun", run: () => setTheme("light") },
    { group: "Theme", label: "Dark theme", ico: "moon", run: () => setTheme("dark") },
    { group: "Theme", label: "Follow the system theme", ico: "monitor", run: () => setTheme("system") },
  ];
}
function openPalette(initial = "") {
  const dlg = $("palette");
  if (dlg.open) return;
  const input = h("input", { type: "text", placeholder: "Search documents, or type a command…", "aria-label": "Search", autocomplete: "off", spellcheck: "false", role: "combobox", "aria-controls": "plist", "aria-expanded": "true" });
  const list = h("div", { class: "plist", id: "plist", role: "listbox" });
  dlg.replaceChildren(h("div", { class: "pin" }, icon("search"), input, h("kbd", {}, "Esc")), list,
    h("div", { class: "pfoot" }, h("span", {}, h("kbd", {}, "↑"), " ", h("kbd", {}, "↓"), " to move"), h("span", {}, h("kbd", {}, "Enter"), " to open"), h("span", { class: "grow" }), h("span", {}, "Searches inside every document")));
  const run = (it) => { if (!it) return; dlg.close(); it.run(); };
  const draw = (docs, q) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const cmds = paletteCommands().filter((c) => words.every((w) => `${c.label} ${c.group} ${c.sub ?? ""}`.toLowerCase().includes(w)));
    const items = [];
    if (q) items.push({ group: "Ask", label: `Ask AI: “${q}”`, ico: "sparkles", sub: "Answer from your documents, with sources", run: () => { showTab("ask"); $("ragQ").value = q; pref.set("didAsk", true); ragAsk(); } });
    if (docs?.length) items.push(...docs.map((r) => ({ group: "Documents", doc: r, label: r.filename, sub: r.hit ? hitLine(r) : [r.schema_name, r.core?.vendor, r.core?.total != null ? money(r.core.total, r.core.currency) : null, r.core?.date].filter(Boolean).join(" · "), run: () => (r.hit ? openHit(r) : openDoc(r.id)) })));
    items.push(...(q ? cmds.slice(0, 8) : cmds.filter((c) => c.group !== "Theme")));
    pal.items = items; pal.sel = Math.min(pal.sel, Math.max(0, items.length - 1));
    let grp = null;
    const out = [];
    items.forEach((it, i) => {
      if (it.group !== grp) { grp = it.group; out.push(h("div", { class: "pgrp" }, grp)); }
      out.push(h("button", { class: "pitem", type: "button", role: "option", id: `pi-${i}`, "aria-selected": String(i === pal.sel), onclick: () => run(it), onpointermove: () => { if (pal.sel !== i) { pal.sel = i; mark(); } } },
        it.doc ? fileIcon(it.doc) : h("span", { class: "pi" }, icon(it.ico, "sm")),
        h("span", { class: "pt" }, h("div", {}, it.label), it.sub ? h("div", { class: "meta" }, it.sub) : null),
        it.keys ? h("kbd", {}, it.keys) : null));
    });
    if (!items.length) out.push(h("div", { class: "pnone" }, docs === null ? "Searching…" : `Nothing matches “${q}”.`));
    list.replaceChildren(...out);
    mark();
  };
  const mark = () => {
    list.querySelectorAll(".pitem").forEach((b, i) => b.setAttribute("aria-selected", String(i === pal.sel)));
    const cur = list.querySelector(`#pi-${pal.sel}`);
    cur?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", cur ? cur.id : "");
  };
  const search = () => {
    const q = input.value.trim(), seq = ++pal.seq;
    pal.sel = 0;
    if (!q) { draw([], ""); return; }
    draw(null, q);
    clearTimeout(pal.timer);
    pal.timer = setTimeout(async () => {
      let docs = [];
      try { docs = (await api(`api/results/page?${new URLSearchParams({ q, limit: 7 })}`)).items; } catch { /* commands still work */ }
      if (seq === pal.seq) draw(docs, q);
    }, 140);
  };
  input.oninput = search;
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); pal.sel = Math.min(pal.items.length - 1, pal.sel + 1); mark(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); pal.sel = Math.max(0, pal.sel - 1); mark(); }
    else if (e.key === "Enter") { e.preventDefault(); run(pal.items[pal.sel]); }
  };
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); }; // a click on the backdrop
  pal.sel = 0;
  input.value = initial;
  dlg.showModal();
  input.focus();
  search();
}
$("searchBtn").onclick = () => openPalette();

// ---- keyboard shortcuts (not while typing in a box)
let gPending = 0;
document.addEventListener("keydown", (e) => {
  if ($("app").hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector("dialog[open]") || document.querySelector(".menu")) return;
  const t = e.target;
  if (t.closest?.("input, textarea, select, [contenteditable=true]")) { if (e.key === "Escape" && t.blur) t.blur(); return; }
  const k = e.key;
  if (Date.now() - gPending < 1200) {
    gPending = 0;
    const to = { h: "dashboard", l: "documents", r: "review", a: "ask", e: "explore", t: "trends", s: "schemas" }[k.toLowerCase()];
    if (to) { e.preventDefault(); if (shown && to !== "documents") closeViewer(); showTab(to); }
    return;
  }
  if (k === "g") { gPending = Date.now(); return; }
  if (k === "?") { e.preventDefault(); showShortcuts(); return; }
  if (k === "/") { e.preventDefault(); if (currentTab === "documents" && !shown) $("libSearch").focus(); else openPalette(); return; }
  if (k === "u") { e.preventDefault(); openUpload(); return; }
  if (currentTab === "review" && rv.on) {
    if (k === "j" || k === "ArrowRight") { e.preventDefault(); reviewStep(1); }
    else if (k === "k" || k === "ArrowLeft") { e.preventDefault(); reviewStep(-1); }
    else if (k === "a") { e.preventDefault(); reviewApprove(); }
    else if (k === "Escape") { e.preventDefault(); stopReview(); }
    return;
  }
  if (currentTab === "documents" && shown) {
    if (k === "j") { e.preventDefault(); stepDoc(1); }
    else if (k === "k") { e.preventDefault(); stepDoc(-1); }
    else if (k === "Escape") { e.preventDefault(); closeViewer(); }
  }
});

// ======================================================================= GETTING STARTED (Home, until done or dismissed)
function renderOnboard() {
  const box = $("onboard");
  if (pref.get("onboardDone", false) || !home) { box.replaceChildren(); return; }
  const steps = [
    { done: !!lastHealth && !lastHealth.needs_connection, title: "Connect an AI model", text: "Your own LM Studio, or an OpenAI or Anthropic key. It reads your documents.", act: "Choose a model", run: () => openUserSettings() },
    { done: (home.documents ?? 0) > 0, title: "Add your first documents", text: "Drop PDFs, scans, photos, spreadsheets or Office files. They're sorted and read for you.", act: "Upload", run: () => openUpload() },
    { done: schemas.some((x) => !x.builtin), title: "Make a type for what you collect", text: "Pay stubs, lab results, utility bills… describe it, or give a sample, and the AI suggests the fields.", act: "Suggest a type", run: () => { showTab("schemas"); $("aiSchema").click(); } },
    { done: !!pref.get("didAsk", false), title: "Ask your documents a question", text: "“When does my lease end?” Answers quote the passage they came from.", act: "Ask AI", run: () => showTab("ask") },
  ];
  const n = steps.filter((x) => x.done).length;
  if (n === steps.length) { box.replaceChildren(); return; }
  fill(box, h("div", { class: "card onboard" },
    h("div", { class: "obhead" },
      h("div", { class: "grow" }, h("h2", {}, "Get started with your library"), h("p", {}, "A few steps to get the most out of it."),
        h("div", { class: "obprog" }, h("span", { class: "bar" }, h("i", { style: `width:${(n / steps.length) * 100}%` })), `${n} of ${steps.length} done`)),
      h("button", { class: "btn ghost sm", type: "button", title: "Hide the checklist", onclick: () => { pref.set("onboardDone", true); renderOnboard(); } }, "Dismiss")),
    h("div", { class: "steps" }, steps.map((x, i) => h("div", { class: `step${x.done ? " done" : ""}` },
      h("div", { class: "sh" }, h("span", { class: "sn" }, x.done ? icon("check", "sm") : String(i + 1)), x.title),
      h("p", {}, x.text),
      x.done ? null : h("button", { class: `btn sm${steps.findIndex((y) => !y.done) === i ? " primary" : ""}`, type: "button", onclick: x.run }, x.act))))));
}

// ======================================================================= REVIEW MODE (one flagged document at a time)
// The flagged documents in a row: the page on the left, why it was flagged and what was read on the right. "Looks right"
// (A) confirms it and moves on; J / K step through without changing anything.
const rv = { on: false, list: [], i: 0, done: 0 };
$("startReview").onclick = () => startReview();
async function startReview() {
  let page;
  try { page = await api("api/results/page?limit=1"); } catch (e) { toastError(e.message); return; }
  rv.list = page.review.items; rv.i = 0; rv.done = 0; rv.on = true;
  $("reviewList").hidden = true; $("startReview").hidden = true; $("reviewMode").hidden = false;
  drawReview();
}
function stopReview() {
  rv.on = false;
  $("reviewMode").hidden = true; $("reviewList").hidden = false; $("startReview").hidden = false;
  loadHistory();
}
function reviewStep(d) { if (!rv.list.length) return; rv.i = Math.max(0, Math.min(rv.list.length - 1, rv.i + d)); drawReview(); }
async function reviewApprove() {
  const r = rv.list[rv.i];
  if (!r) return;
  try { await post(`api/results/${r.id}`, { reviewed: true }, "PATCH"); } catch (e) { toastError(e.message); return; }
  rv.list.splice(rv.i, 1); rv.done++;
  if (rv.i >= rv.list.length) rv.i = Math.max(0, rv.list.length - 1);
  setReviewCount(Math.max(0, Number($("reviewCount").textContent || 0) - 1));
  drawReview();
}
function drawReview() {
  const box = $("reviewMode");
  const exit = h("button", { class: "btn", type: "button", onclick: stopReview }, "Exit review");
  if (!rv.list.length) {
    fill(box, h("div", { class: "card empty" }, h("div", { class: "ficon big", style: "margin:0 auto .7rem;color:var(--good)" }, icon("check-circle")),
      h("h2", {}, "All caught up"), h("p", { class: "meta" }, rv.done ? `You checked ${plural(rv.done, "document")}. Nothing else needs review.` : "Nothing needs review."),
      h("div", { style: "margin-top:1rem" }, exit)));
    return;
  }
  const r = rv.list[rv.i], total = rv.list.length + rv.done;
  const mime = r.source?.mime || "";
  const preview = mime === "application/pdf" || mime.startsWith("image/")
    ? h("img", { src: `api/results/${r.id}/pages/1`, alt: `First page of ${r.filename}` })
    : h("div", { class: "empty" }, "No page preview for this file type. ", h("button", { class: "link", type: "button", onclick: () => openDoc(r.id) }, "Open the document"));
  const c = r.core ?? {};
  const facts = LOCATE_KEYS.filter(([k]) => c[k] != null).map(([k, label]) => h("div", { class: "ctile" }, h("div", { class: "k" }, label), h("div", { class: "v" }, k === "total" || k === "ending_balance" ? money(c[k], c.currency) : String(c[k]))));
  fill(box, h("div", { class: "rmode" },
    h("div", { class: "rpage" }, preview),
    h("div", { class: "rside" },
      h("div", { class: "rprog" }, h("span", {}, `${num(rv.i + 1)} of ${num(rv.list.length)} left`), h("span", { class: "bar" }, h("i", { style: `width:${total ? (rv.done / total) * 100 : 0}%` })), `${num(rv.done)} checked`),
      h("div", { class: "card" },
        h("div", { class: "row", style: "gap:.6rem;align-items:flex-start;flex-wrap:nowrap" }, fileIcon(r), h("div", { class: "grow" }, h("strong", { style: "overflow-wrap:anywhere" }, r.filename), h("div", { style: "margin-top:.25rem" }, typeBadge(r.schema_id, r.schema_name)))),
        h("ul", { class: "reasons", style: "margin-top:.8rem" }, (r.review_reasons ?? []).map((x) => h("li", {}, x))),
        facts.length ? h("div", { class: "ctiles", style: "margin:.8rem 0 0" }, facts) : null),
      h("div", { class: "ractions" },
        h("button", { class: "btn primary", type: "button", onclick: reviewApprove }, icon("check", "sm"), "Looks right"),
        h("button", { class: "btn", type: "button", onclick: () => openDoc(r.id) }, "Open & fix"),
        h("button", { class: "btn", type: "button", disabled: rv.i === 0, onclick: () => reviewStep(-1) }, icon("left", "sm"), "Previous"),
        h("button", { class: "btn", type: "button", disabled: rv.i >= rv.list.length - 1, onclick: () => reviewStep(1) }, "Next", icon("right", "sm"))),
      r.classification?.method !== "parser" && r.source ? h("div", { class: "card", style: "padding:.75rem .9rem" }, h("div", { class: "meta", style: "margin-bottom:.4rem" }, "Wrong type? Pick the right one and it's read again."),
        reassignControl(r, { onDone: async () => { rv.list.splice(rv.i, 1); rv.done++; if (rv.i >= rv.list.length) rv.i = Math.max(0, rv.list.length - 1); drawReview(); } })) : null,
      h("div", { class: "rkeys" }, h("span", {}, h("kbd", {}, "A"), " looks right"), h("span", {}, h("kbd", {}, "J"), " / ", h("kbd", {}, "K"), " next / previous"), h("span", {}, h("kbd", {}, "Esc"), " exit")),
      exit)));
}

function boot() {
  api("api/filetypes").then((x) => { allowed = x; $("exts").textContent = x.join(" "); file.accept = x.join(","); $("drop").title = `Accepted: ${x.join(" ")}`; }).catch(() => {});
  resumeUploadLines();
  api("api/settings").then(setUploadDefault).catch(() => {});
  health();
  setInterval(health, 15000);
  loadSchemas().then(() => { if (currentTab === "dashboard") renderOnboard(); }).catch(() => {});
  refreshTags();
  refreshAlerts();
  startFromAddress();
}
// Signed in already? (401 = no; the page then shows the sign-in form.)
fetch("api/me", { credentials: "same-origin" }).then(async (res) => {
  if (!res.ok) { showLogin(""); return; }
  me = await res.json();
  if (me.must_change_password) showPassword(true); else enterApp();
}).catch(() => showLogin("Cannot reach the server."));
