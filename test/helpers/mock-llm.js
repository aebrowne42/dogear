// A stand-in for LM Studio's OpenAI-compatible API, so the pipeline can be tested without a model.
// Classification is decided from keywords in the document text; extraction returns canned data for the sample documents.
import http from "node:http";

const SCORES = (top, extra = {}) => ({ contract: 0, invoice: 0, receipt: 0, resume: 0, statement: 0, generic: 0, ...top, ...extra });

export function classifyText(t) {
  if (/Order #5521/.test(t)) return SCORES({ invoice: 6, receipt: 5, generic: 4 }); // deliberately ambiguous
  if (/\bINVOICE\b/.test(t)) return SCORES({ invoice: 10 });
  if (/Blue Door Bistro/.test(t)) return SCORES({ receipt: 10 });
  if (/Statement Period/.test(t)) return SCORES({ statement: 10, receipt: 2 }); // a clear statement with a stray low score: 83%, which used to be thrown away
  if (/Possibly a bill/.test(t)) return SCORES({ invoice: 4, generic: 10 }); // weak partial match; the model also says "generic" (ignored: generic is not scored)
  return SCORES({ generic: 10 });
}

const NULLS = (o) => o;
export const CANNED = {
  invoice: {
    document_type: "invoice", invoice_number: "INV-1042", po_number: "PO-8841",
    issuer: { name: "Acme Industrial Supply LLC", tax_id: "12-3456789", address: "1200 Foundry Road, Pittsburgh, PA 15201", email: "billing@acme-industrial.example", phone: null },
    recipient: { name: "Northwind Traders", tax_id: null, address: "55 Harbor Way, Seattle, WA 98101" },
    dates: { issue_date: "2026-01-05", due_date: "2026-02-04" },
    totals: { currency: "USD", subtotal: 1200, tax_amount: 96, shipping_amount: null, discount_amount: null, total_amount: 1296 },
    line_items: [
      { item_code: "HP-200", description: "Hydraulic pump HP-200", quantity: 2, unit_price: 450, amount: 900 },
      { item_code: "SK-9", description: "Seal kit SK-9", quantity: 5, unit_price: 60, amount: 300 },
    ],
    remittance_info: { payment_terms: "Net 30", bank_name: "First Meridian Bank", account_number: "000123456", routing_number: null, iban: null, swift_bic: null },
    extensions: [{ key: "tax_rate", value: "8%" }],
  },
  receipt: {
    document_type: "receipt", merchant_name: "Blue Door Bistro", store_number: "7", merchant_address: "412 Elm Street, Portland, OR 97205",
    transaction_date: "2026-10-28", transaction_time: "19:42",
    totals: { currency: "USD", subtotal: 29, tax_amount: 2.32, tip_amount: 5.8, total_amount: 37.12 },
    payment_method: { type: "credit_card", card_brand: "VISA", last_four: "4242", auth_code: "884201" },
    line_items: [
      { description: "Burger", quantity: null, unit_price: 14.5, amount: 14.5, category: null },
      { description: "Garden salad", quantity: null, unit_price: 11, amount: 11, category: null },
      { description: "Iced tea", quantity: null, unit_price: 3.5, amount: 3.5, category: null },
    ],
    extensions: [{ key: "server", value: "Dana" }],
  },
  statement: {
    document_type: "statement", institution_name: "First Meridian Bank", account_name: null, account_last_four: "7788",
    period_start: "2026-10-01", period_end: "2026-10-31", currency: "USD", starting_balance: 2450, ending_balance: 3105.5,
    line_items: [
      // the first date is deliberately unpadded, as the real model writes it ("May 4" -> "2026-05-4"); the pipeline must repair it
      { date: "2026-10-3", description: "Payroll deposit", category: "credit", amount: 1500, balance: null },
      { date: "2026-10-09", description: "Grocery Mart", category: "debit", amount: -300, balance: null },
      { date: "2026-10-15", description: "Pacific Power utility", category: "debit", amount: -544.5, balance: null },
    ],
    extensions: [{ key: "account_type", value: "Checking Account" }],
  },
  generic: {
    document_type: "generic", title: "Public Hearing Notice", document_kind: "notice", subject: "Zoning change on Maple Avenue", document_date: "2026-04-03",
    summary: "A notice of a public hearing on a zoning change.", language: "en", reference_number: null,
    issuer: { name: "City Clerk", address: null, email: null, phone: null, website: null }, recipient: { name: null, address: null, email: null, phone: null, website: null },
    parties: [], dates: [{ label: "Hearing", date: "2026-05-12" }], amounts: [], identifiers: [], sections: [{ heading: "Notice", summary: "Announces the hearing." }], tables: [],
    action_items: [], signatories: [{ name: "Maria Alvarez", role: "Clerk", date: null }],
    key_value_pairs: [{ key: "Hearing Date", value: "2026-05-12" }, { key: "Clerk", value: "Maria Alvarez" }],
    extracted_entities: [{ text: "Maple Avenue", category: "location" }], topics_or_tags: ["zoning"], extensions: [],
  },
  // A document summary, as a small model writes it: one due date unpadded, one not a date at all, an empty point.
  document_summary: {
    headline: "  Acme Industrial Supply invoice INV-1042 for $1,296  ",
    summary: "An invoice from Acme Industrial Supply LLC for a hydraulic pump and seal kits, $1,296 including $96 tax.",
    key_points: ["Total $1,296.00", "", "Net 30 payment terms"],
    action_items: [{ action: "Pay invoice INV-1042", due_date: "2026-2-4" }, { action: "Confirm the delivery address", due_date: "soon" }],
    watch_out: ["Payment due within 30 days"],
  },
  // "Ask" on the Explore tab: a question turned into a report. Like a small model: the type by its display name, one column
  // that doesn't exist, nulls where the schema allows them.
  explore_query: {
    title: "Spending by payee", type: "Statement", source: "line_items", columns: ["date", "description", "amount", "merchant_category"],
    filters: { tags: [], from: null, to: null, text: null, where: [{ path: "amount", op: "lt", value: "0" }] },
    group: { by: "@payee", bucket: null, aggs: [{ path: "amount", fn: "sum" }] }, sort: { by: "sum:amount", dir: "asc" },
  },
  // a trend question: per month, money out, one line per payee, plus a column that doesn't exist (dropped, said so)
  trend_query: {
    title: "Money out by payee, per month", type: "Statement", source: "line_items",
    filters: { tags: [], text: null, where: [{ path: "amount", op: "lt", value: "0" }] },
    date: null, bucket: "month", last: null, from: null, to: null,
    measures: [{ fn: "sum", path: "amount" }, { fn: "count", path: null }, { fn: "avg", path: "tip_amount" }], split: "@payee", show: "value",
  },
  // "Suggest with AI" on the Schemas page. Deliberately imperfect, like a small model: a name with spaces and capitals,
  // a duplicate field, a dashboard mapping to a field of the wrong type, and one to a field that doesn't exist.
  schema_suggestion: {
    name: "Electric Bill", description: "Monthly electricity bill with usage", keywords: ["kWh", "Meter number", "Amount due", "kwh"], kind: "payable",
    fields: [
      { name: "Utility Name", type: "text", description: "Company that sent the bill", required: true, columns: [] },
      { name: "account last four", type: "text", description: "Last 4 digits of the account", required: false, columns: [] },
      { name: "Billing period end", type: "date", description: "", required: true, columns: [] },
      { name: "kWh used", type: "number", description: "Electricity used", required: false, columns: [] },
      { name: "Amount due", type: "number", description: "Total to pay", required: true, columns: [] },
      { name: "Amount due", type: "number", description: "duplicate on purpose", required: false, columns: [] },
      { name: "due date", type: "text", description: "", required: false, columns: [] },
      { name: "Meter readings", type: "table", description: "Readings", required: false, columns: [{ name: "Date", type: "date", description: "" }, { name: "Reading", type: "number", description: "" }] },
      { name: "Notes", type: "table", description: "a table with no columns becomes a list", required: false, columns: [] },
    ],
    dashboard: { vendor: "utility_name", date: "billing_period_end", total: "amount_due", currency: null, number: "invoice_no", due_date: "due_date", ending_balance: null },
  },
};

// What a document reads as under the type schema_suggestion designs (its id gets a number when the name is taken).
const READ_ELECTRIC_BILL = { utility_name: "Acme Power", account_last_four: null, billing_period_end: "2026-10-15", kwh_used: 412, amount_due: 61.2, amount_due_2: null, due_date: null, meter_readings: [], notes: [], extensions: [] };

/** @returns {Promise<{url:string, close:()=>Promise<void>, calls:Array}>} */
// Row windows of a long table (name "<type>_rows"): return the rows printed in THIS excerpt, as "YYYY-MM-DD description amount balance".
const rowsOf = (t) => [...t.matchAll(/^(\d{4}-\d{2}-\d{2}) (.+?) (-?\d+\.\d{2}) (-?\d+\.\d{2})$/gm)].map((m) => ({ date: m[1], description: m[2], category: null, amount: Number(m[3]), balance: Number(m[4]) }));

// Matching a table's columns to a type's fields: like a model, by name ("BestSquatKg" -> "best_squat_kg", "Amount" ->
// "line_items[].amount"). A column called "Debit" goes to the amount too, negated (two columns, one field).
const squash = (s) => s.toLowerCase().replace(/\[\]/g, "").replace(/[^a-z0-9]/g, "");
function matchColumns(schema) {
  const item = schema.properties.columns.items.properties;
  const columns = item.column.enum, targets = item.target.enum;
  const out = [];
  for (const column of columns) {
    const c = squash(column);
    if (c === "debit") { const t = targets.find((x) => x.endsWith("[].amount")); if (t) out.push({ column, target: t, negate: true }); continue; }
    if (c === "credit") { const t = targets.find((x) => x.endsWith("[].amount")); if (t) out.push({ column, target: t, negate: false }); continue; }
    const free = targets.filter((x) => !out.some((o) => o.target === x));
    const t = free.find((x) => squash(x.split(".").at(-1)) === c) ?? free.find((x) => c.length > 3 && squash(x.split(".").at(-1)).includes(c));
    if (t) out.push({ column, target: t, negate: false });
  }
  return { fits: out.some((o) => o.target.includes("[].")), columns: out };
}

/**
 * The canned answer to one model call. `name` is the OpenAI-style schema name when the request carries one; a cloud
 * provider request may not (Anthropic has no name, and a schema can travel inside the instructions), so the answer can
 * also be recognised from the schema's shape.
 */
export function mockAnswer({ name, text, schema }) {
  if (!name && schema?.properties) {
    const keys = Object.keys(schema.properties).sort().join(",");
    if (keys === "scores") name = "classification";
    else if (keys === "columns,fits") name = "table_mapping";
    else if (keys === "line_items") name = "statement_rows";
    else name = Object.keys(CANNED).find((k) => Object.keys(CANNED[k]).sort().join(",") === keys);
  }
  if (name === "table_mapping") return matchColumns(schema);
  // A statement type someone made ("ledger-statement"). Read in one go it drops rows, as a small model does on a long
  // table: only the first 12 come back. Its balances are the ones printed at the top.
  if (name === "ledger-statement") {
    const num = (re) => { const m = text.match(re); return m ? Number(m[1]) : null; };
    return { bank: "Ledger Bank", period_end: "2026-10-31", opening_balance: num(/Opening balance (-?\d+\.\d{2})/), closing_balance: num(/Closing balance (-?\d+\.\d{2})/), entries: rowsOf(text).slice(0, 12) };
  }
  if (name === "document_answer") return answerFromText(text);
  if (name === "combined_answer") { // every document answer, one line each, citing its number
    const nums = [...text.matchAll(/^\[(\d+)\] (.+?) ·/gm)];
    return { answer: nums.map((m) => `${m[2]} says something about it [${m[1]}].`).join("\n") };
  }
  return name === "classification" ? { scores: classifyText(text) }
    : name?.endsWith("_rows") ? { [Object.keys(schema?.properties ?? {})[0] ?? "line_items"]: rowsOf(text) } // whatever the type calls its rows
    : /^electric-bill(-\d+)?$/.test(name ?? "") ? READ_ELECTRIC_BILL
    : CANNED[name];
}
/**
 * "Ask your documents": answer from the numbered passages like a careful small model would. The passage sharing the most
 * words with the question is cited, with its first sentence (up to 14 words) as the quote. A question with "invent" in it
 * also gets a quote that is in no passage (to check it is dropped); one with "nothing" in it, or no shared words, gets
 * an honest "not found".
 */
function answerFromText(text) {
  const q = (text.match(/^Question: (.*)$/m)?.[1] ?? "").toLowerCase();
  const passages = (text.split(/\nPassages:\n\n/)[1] ?? "").split(/\n\n(?=\[\d+\] )/).map((block) => {
    const m = block.match(/^\[(\d+)\] [^\n]*\n([\s\S]*)$/);
    return m && { n: Number(m[1]), body: m[2] };
  }).filter(Boolean);
  const words = new Set(q.match(/[a-z0-9]{4,}/g) ?? []);
  const score = (p) => [...words].filter((w) => p.body.toLowerCase().includes(w.slice(0, 4))).length; // "keeping" meets "keep"
  const best = passages.find((p) => score(p) > 0) ?? passages[0]; // the best-ranked passage that shares a word
  if (!best || q.includes("nothing") || !score(best)) return { found: false, answer: "Your documents, as searched, don't say. The passages are about other things.", citations: [] };
  const sentences = best.body.split(/(?<=[.!?])\s+|\n/).filter((x) => x.split(/\s+/).length >= 3);
  const hits = (x) => [...words].filter((w) => x.toLowerCase().includes(w.slice(0, 4))).length;
  const pick = [...sentences].sort((a, b) => hits(b) - hits(a))[0] ?? best.body; // the sentence sharing most words
  const quote = pick.split(/\s+/).slice(0, 14).join(" ");
  const citations = [{ passage: best.n, quote }];
  if (q.includes("invent")) citations.push({ passage: best.n, quote: "a sentence that appears in none of the passages at all" });
  return { found: true, answer: `According to the document: ${quote} [${best.n}]. Also see [99].`, citations };
}

/** Embeddings for the mock: hashed bag of words, so texts sharing words point the same way. */
export function mockEmbedding(text, dims = 64) {
  const v = new Array(dims).fill(0);
  for (const w of String(text).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    let h = 0;
    for (const c of w.slice(0, 5)) h = (h * 31 + c.charCodeAt(0)) >>> 0; // first 5 letters: "pets" and "pet" meet
    v[h % dims] += 1;
  }
  return v;
}

/** A schema sent inside the instructions (prompt mode): the JSON at the end of the system prompt. */
export const schemaInPrompt = (system) => { try { return JSON.parse(system.slice(system.lastIndexOf("\n") + 1)); } catch { return null; } };
const textOf = (content) => (typeof content === "string" ? content : content.map((p) => p.text ?? "").join(""));

/**
 * A stand-in for an OpenAI-compatible API: LM Studio by default; with `apiKey`, OpenAI itself (the key is required as a
 * Bearer token, and /models lists GPT models).
 */
export function startMockLlm({ apiKey = null, models = ["mock-model"], embedModels = ["mock-embed-small"], port = 0 } = {}) {
  const calls = [];
  const delays = {}; // response name -> ms to wait before answering (to catch work in progress)
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) return send(401, { error: { message: "Incorrect API key provided" } });
    if (req.url.endsWith("/models")) return send(200, { data: [...models, ...embedModels].map((id) => ({ id })) });
    if (req.url.endsWith("/embeddings")) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const input = Array.isArray(body.input) ? body.input : [body.input];
      calls.push({ name: "embeddings", text: input.join("\n"), model: body.model, body });
      return send(200, { data: input.map((t, index) => ({ index, embedding: mockEmbedding(t) })), model: body.model });
    }
    if (!req.url.endsWith("/chat/completions")) return send(404, { error: "nope" });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const name = body.response_format?.json_schema?.name;
    const text = textOf(body.messages[1].content);
    calls.push({ name, text, model: body.model, body });
    if (delays[name]) await new Promise((r) => setTimeout(r, delays[name]));
    const out = mockAnswer({ name, text, schema: body.response_format?.json_schema?.schema ?? schemaInPrompt(body.messages[0].content) });
    if (!out) return send(500, { error: `mock has no canned data for ${name}` });
    send(200, { choices: [{ message: { content: JSON.stringify(out) }, finish_reason: "stop" }] });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1`, calls,
    delay: (name, ms) => { if (ms) delays[name] = ms; else delete delays[name]; },
    close: () => new Promise((r) => server.close(r)),
  })));
}

/**
 * A stand-in for Anthropic's Messages API as the official SDK uses it: API key auth, GET /v1/models, and POST
 * /v1/messages answered as a server-sent event stream. It refuses what the real API refuses: sampling parameters, and a
 * structured-output schema past the compiler's limits (more than 16 union-typed properties).
 */
export function startMockAnthropic({ apiKey, models = ["claude-opus-5-5", "claude-haiku-5-5"] }) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const fail = (code, type, message) => send(code, { type: "error", error: { type, message } });
    // the SDK sends the key as a Bearer token (1.x); x-api-key is the older header, still accepted
    if (req.headers["x-api-key"] !== apiKey && req.headers.authorization !== `Bearer ${apiKey}`) return fail(401, "authentication_error", "invalid x-api-key");
    if (req.method === "GET" && req.url.startsWith("/v1/models")) {
      return send(200, { data: models.map((id) => ({ type: "model", id, display_name: id.replace(/-/g, " "), created_at: "2026-10-01T00:00:00Z" })), has_more: false, first_id: models[0], last_id: models.at(-1) });
    }
    if (!(req.method === "POST" && req.url.startsWith("/v1/messages"))) return fail(404, "not_found_error", "nope");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!models.includes(body.model)) return fail(404, "not_found_error", `model: ${body.model}`);
    if ("temperature" in body || "top_p" in body) return fail(400, "invalid_request_error", "temperature is not supported");
    if (!body.max_tokens) return fail(400, "invalid_request_error", "max_tokens: Field required");
    const schema = body.output_config?.format?.schema;
    if (schema) {
      let unions = 0;
      const walk = (n) => { if (!n || typeof n !== "object") return; if (Array.isArray(n.type) && n.type.length > 1) unions++; Object.values(n.properties ?? {}).forEach(walk); walk(n.items); };
      walk(schema);
      if (unions > 16) return fail(400, "invalid_request_error", "Schema is too complex for compilation");
    }
    for (const b of body.messages[0].content) {
      if (b.type === "image" && !(b.source?.type === "base64" && /^image\//.test(b.source.media_type) && b.source.data)) return fail(400, "invalid_request_error", "bad image block");
    }
    const text = body.messages[0].content.filter((b) => b.type === "text").map((b) => b.text).join("");
    calls.push({ text, model: body.model, structured: !!schema, beta: req.headers["anthropic-beta"] ?? null, fallbacks: body.fallbacks ?? null, body });
    const out = mockAnswer({ text, schema: schema ?? schemaInPrompt(body.system) });
    if (!out) return fail(500, "api_error", "mock has no canned data");
    const answer = schema ? JSON.stringify(out) : "Here is the JSON:\n```json\n" + JSON.stringify(out) + "\n```"; // prompt mode: prose around it, as models do
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (let i = 0; i < answer.length; i += 200) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer.slice(i, i + 200) } });
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } });
    ev("message_stop", {});
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, calls,
    close: () => new Promise((r) => server.close(r)),
  })));
}
