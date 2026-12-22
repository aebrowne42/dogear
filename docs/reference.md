# Dogear reference

How each part behaves, the settings and the API. To install it, see the [README](../README.md); for Docker, [docker/README.md](../docker/README.md).
The **Help** tab in the app answers the everyday questions in plainer words.

## AI providers
Each account chooses its own under **Settings › AI provider**: LM Studio (the address of a server you already run), OpenAI or Anthropic (your own
API key). There is no default. Until an account has chosen, its documents are saved and searchable but not read (healthcare files are
parsed without a model and always work). `LLM_URL` and `LLM_MODEL` together set a local default for accounts that haven't chosen.
An admin can also share one connection with everyone (below).

- **Checked before it is stored.** Saving lists the models with the provider (or the LM Studio server), so a wrong key,
  an address nothing answers at, or a model that isn't there is refused on the spot.
- **Stored encrypted, never shown again.** Keys and tokens are encrypted (AES-256-GCM) in `data/connections/<user id>.json`
  (owner-only file; Windows has no such file modes, so there it has the permissions of the folder `data/` is in) with a server
  secret: `CONNECTION_SECRET` if set, otherwise a random key generated once into `data/secret.key`. Back that file up with
  `data/`: without it, stored keys can't be decrypted and every account has to enter its key again. The browser only ever sees
  the last four characters. Each provider's key is kept separately, so switching to another provider and back needs no key
  typed again; *Remove this setting* stops using a provider but keeps the keys, *Forget the saved … key* deletes one. Deleting
  an account deletes its connections and keys.
- **One account can't use another's key.** Every model call (upload, summary, schema suggestion, question) runs with the
  connection of the account it is for. The only shared key is the organization's, which an admin shares on purpose.
- **The organization's connection.** An admin sets up one connection on the Users tab (*Shared AI connection*), checked
  and stored like an account's, in `data/connections/org.json`. Every account is offered it under Settings › AI provider as
  *Shared by your organization*; only those that choose it use it (saved as `active: "org"` in their own file, their own keys
  kept). They learn the provider and the model, never the key, its last characters or an LM Studio address (not in
  Settings, `/api/health`, the Ask tab's status or `/api/me`). The model is the admin's choice. Its readings bill the admin's
  key; the hourly number of readings for regular accounts still applies. Consent to send passages for *Ask* is kept apart from
  the same provider used with one's own key (`consent_provider: "org:anthropic"`). *Stop sharing* keeps the admin's saved key;
  accounts that had chosen it then have no provider until they choose one (or the server default reads for them), and get it
  back if it is shared again. An older version sees those accounts as having chosen nothing.
- **LM Studio addresses are per account.** Any signed-in account can point the server at an address of its choosing on your
  network (only `http`/`https`; what a server at that address answers is not shown back, beyond LM Studio's own error
  messages). Only give accounts to people you trust with that.
- **LM Studio** gets a strict JSON schema at temperature 0; the model list leaves out embedding models.
- **Anthropic** goes through the official SDK (`@anthropic-ai/sdk`), streamed. Small answers (type detection, summaries,
  questions) use structured outputs; a document type's full schema is usually past Anthropic's structured-output limits (at
  most 16 nullable fields), so it goes into the instructions instead and the answer is checked against the schema afterwards,
  as every reading is. The default model is Claude Haiku 5.5 (`claude-haiku-5-5`), the low-cost one; any model the key can
  use can be picked, e.g. Claude Opus 5.5 for difficult documents at a much higher cost per document. For the models that can
  decline a request on safety grounds, the request opts into Anthropic's server-side `fallbacks: "default"`, so a declined
  document is re-read by Anthropic's recommended model instead of failing.
- **OpenAI** uses Chat Completions with a strict JSON schema (falling back to JSON mode with the schema in the instructions if
  a schema is refused). The model list shows the key's chat models; the newest GPT "mini" model is preselected.

## Reading documents
Drop anything in; the system sorts, reads, checks and summarises it.

    drop files → classify → extract (strict JSON schema) → verify → store → dashboard

- **Classification.** The model scores every *specific* document type 0-10 and confidence is the top score's share of
  (top + runner-up): a clear 10-vs-2 win is 83%, 10-vs-1 is 91%. A single self-reported confidence was useless in testing
  (the local model said 1.0 for everything, and token log-probabilities are no better because it has already decided while
  reasoning). Keyword hits from the document itself can cap the result. **Generic is not a scored type**: it is what a document
  becomes when nothing fits (best score below 5). The detected type is **always the one used**; below `CLASSIFY_THRESHOLD`
  (default 0.8) the document is flagged in the **Review** tab with the likely alternative pre-selected instead of being
  silently downgraded to Generic (which cost a second full extraction). `node scripts/classify-samples.mjs <files>` prints
  the scores so you can tune the threshold on your own documents.
- **Changing the type later.** Every document the model read has a **Document type** control under its title in the viewer
  (not only flagged ones). Pick the right type and *Change type*: the original file is read again under that type, in place
  (same id, history and links); the old type is kept as `reclassified_from`. Documents parsed directly from a standard format
  (HL7, FHIR, C-CDA, X12) have no type to change. The viewer says in plain words what was detected and what was used.
- **Core + extensions.** Each type keeps its own schema; a `core` map in the schema definition says where vendor / date /
  due date / total / currency / number live, and a normalised `core` block is stored with every result. Type-specific
  details with no dedicated field go in `extensions` (free-form key/value). Custom schemas can add `core` and `keywords` too.
- **Verification.** Every result is checked against the schema as authored (required fields, enums, formats, ranges;
  the Generic type requires nothing, so a generic document is never flagged for a value it doesn't have),
  with arithmetic checks for invoices/receipts (line items vs subtotal, subtotal + tax - discount vs total) and the balance
  checks on statements described below, and each
  value is *located on the page*: click a field, total or warning in the viewer and its box is highlighted on the
  rendered source. Digital PDFs use their own text layer; scans and photos use **OCR** (see below). A value that can't
  be found is flagged: it may have been misread. "Found on the page" means present, not proven correct.
  Cosmetic slips are repaired before checking, not reported: e.g. the model writes a statement's `May 4` as `2026-05-4`,
  and `lib/normalize.js` pads it to `2026-05-04` (only unambiguous year-first dates; `05/04/2026` is left for the validator).
- **Dashboard (home).** A board of widgets that works for every document type, custom ones included, and that each user
  arranges for themselves (**Customize**: add, remove, reorder by drag or arrows, half/full width, per-widget settings,
  *Reset to default*; saved per account in `data/prefs/<user id>.json`). The default board is about what to do, not counts:
  **Things to try** (`lib/ideas.js`: rankings, comparisons, charts by month and questions made from the fields the library
  actually holds, each run first and shown with a peek at its answer, its button opening Explore, Trends or Ask already set
  up; no AI; money kept to one currency), *Insights*, *Coming up*, *Needs review* and *Recently added*. Other widgets: *At a glance*, *Documents over time*
  (per month, split by type), *Coming up* (due / expiry / renewal / appointment dates found on any document, by field name,
  plus unpaid bills with *Mark paid*), *By document type*, *Who sends you documents*, *By tag*, *Recently added*,
  *Needs review*, and **A number to follow**: any number read off a type (latest, total, average, lowest, highest, or a
  document count) over time, optionally limited to its own tags (e.g. one widget per bank account). Optional money
  widgets: spend by month, top vendors, latest statement balances. Spend = receipts + invoices; one currency at a time;
  the same document uploaded twice counts once. Every chart has a table view.
- **Explore.** Works on any document type, at either level: one row per document, or one row per row of a table inside
  the documents (every transaction on every statement, with a cleaned-up *Payee* column; every lifter on every meet sheet).
  On table rows, the document's own fields are columns too (`doc:<path>`: the meet's federation, the statement's account).
  Filters: dates, text, tags, conditions on any column. Two views of the filtered rows:
  - *Overview* (`POST /api/explore/profile`): a card per field: typical value, average, range, middle half and a histogram
    for numbers (a few far-out values, at most 2%, are left out of the picture and said so); most common values for text;
    the date range over time; yes / no split; how often each field is filled. Document fields seen from table rows are
    counted once per document. Clicking a value or a bar adds that filter (shown as a removable chip); cards jump to a
    grouped or ranked report or a scatter plot.
  - *Report*: chosen columns, sortable; or grouped (dates by month / quarter / year) with totals: sum, average, median,
    lowest, highest, distinct count, each group's share; or a cross-table (`group.split`: rows by one column, columns by
    another, top 12 + "Other", cells shaded by size, counts or one of the totals). Charts: bars for groups, a scatter plot
    for two number columns (coloured by a category). Click-through: a document, or a group's or a cell's rows. CSV / Excel.
  Reports can be saved (per account) and pinned to the Dashboard. Text boxes run the report once typing pauses, without
  redrawing the box being typed in. Parsed records are cached (by file mtime, up to 192 MB of JSON), so an overview of
  ~40,000 table rows takes about a quarter of a second.
- **Ask.** A question in plain words ("How much did I spend per payee this year?") is turned into an Explore report by the
  account's model (local or a cloud provider, whichever the account uses), which sees only the catalogue of types, fields and
  tag names, never the documents. The server checks the report (anything
  unknown is dropped and said so), runs it, and shows how the question was read; every number is computed from the data.
- **Ask your documents** (the Ask tab, and *Ask about this document…* in the viewer). Answers questions about what the
  documents *say* (clauses, conditions, notes: everything not read into a field), retrieval-augmented:
  - *Text index* (`lib/doctext.js`): when a document is saved, its readable text is kept in `data/text/<id>.json`, per page
    (PDF text layer, OCR words for scans and photos, Office / web / text files, a CSV's rows as "Header: value" lines),
    split into ~800-character passages of whole lines or sentences within one page, each overlapping the one before by
    ~160 characters, plus PDF word boxes. Built from what reading already had (no extra model call); older documents are
    indexed from their stored originals (`lib/indexer.js`, *Index … older documents*, no model, no hourly limit).
    Deleted with the document.
  - *Ranking* (`lib/retrieve.js`): BM25 over passages in plain JavaScript (accents and case folded, stop words dropped, a
    light plural / verb-ending stemmer, numbers normalised, a small boost for words in the file name / type / sender /
    tags, "quoted phrases" must match as written), at most 3 passages per document, 8 in all. The passages are indexed in
    SQLite FTS5 (`lib/textindex.js`, `data/library.db`): a question takes the few hundred passages sharing the most with it
    from the full-text index, then ranks those exactly, with BM25 statistics counted over the account's documents in scope
    only. Optional *search by meaning* (`lib/embed.js`): passage vectors from an embedding model (LM Studio, or OpenAI
    `text-embedding-3-small`; Anthropic has none), one row per document and model in `data/library.db`, merged with BM25
    by reciprocal rank fusion; new documents are embedded automatically once read, in the background lane.
  - *Asking each document* (`lib/answer.js` `answerEachDocument`): when more documents match than an answer drew on, the
    page offers to ask each of the best-matching ones (20 by default, at most 50) on its own from its best passages, with
    quotes checked as usual, then one more call combines the answers citing documents by number. One model reading per
    document plus one, counted toward the hourly limit.
  - *Routing* (`lib/answer.js`): word patterns (no model) send "how much / how many / top / per month / over time"
    questions to Explore or Trends, unless the question is about what a document says; the page offers both ways.
  - *Answering*: the model gets the question and the numbered passages only, must answer from them, mark statements
    with [n], quote 5–30 words per passage relied on, or say it isn't there. Every quote is looked up in its passage
    (case, curly quotes, dashes and spacing ignored; "…" may skip words; a near match with tidied punctuation counts as
    "close"); unverifiable quotes are dropped and listed, markers to passages that weren't sent are removed. Citations
    open the document at the page with the quote boxed (`GET /api/results/:id/locate`), or show the passage for files
    without pages.
  - *Privacy*: unlike Explore / Trends Ask, passages leave the server. A local LM Studio model gets them unless the
    account refuses; a cloud provider (OpenAI, Anthropic) only after the account allows it (asked before the first
    question). *Just search* (keyword search with marked words) never uses a model. A question matching no passage is
    answered at once without a model call.
- **Insights.** Found by rules, no model: the next document of a recurring series (same type, sender, account) looking late,
  months missing in a monthly series, numbers far from that series' usual (median ± robust spread), overdue bills, documents
  missing what their kind needs (a bill without a total), duplicates, the first document from a new sender, and last month's
  spending against the usual month. Shown on the Dashboard; dismissed ones stay hidden (per account) until restored. Also:
  - **A price that changed** (`steadyThenChanged` in `lib/insights.js`): a series of bills, or a regular charge on the
    statements that no bill covers, that was the same amount three times running (within 2%) and then moved by 3% or more:
    "Fernway Fiber went up: $65.00 → $69.99 (+7.7%)". A rise is a warning (so it reaches the bell and pushed alerts), a drop
    is information; changes older than 120 days are old news. The charges around the change must come at one pace (weekly,
    monthly, quarterly or yearly) and the new amount must never have been charged before, so bills by usage and two
    different charges from one company never qualify.
  - **Bills against statements** (`lib/reconcile.js`): a transaction pays a bill or receipt when it is for exactly its
    total, in its currency, inside the time a payment would fall (bill: 5 days before issue to 45 days after due; receipt:
    2 days before to 7 after), and either the statement's payee names the sender (one telling word in common) or nothing
    else in that window has that amount. Each transaction pays one document; the pairs that name the sender win, then the
    closest to the due date. Money coming *in* for exactly a bill's total counts as an invoice the user sent being paid.
    From it: **"N bills look paid"** with *Mark paid* (nothing is marked without the user); a bill whose payment names it
    is not called **overdue** (and *Coming up* says "Payment found"), one matched by amount alone still is; **paid twice**
    (a second payment for the amount to the same payee within 10 days that no other bill accounts for); and the document
    viewer shows a bill's payment with a link to the statement, and on a statement the documents its rows paid
    (`GET /api/results/:id/related`: `payment`, `paid_documents`). Other currencies, part payments and one payment for
    several bills are not matched.
- **Related documents.** The viewer shows where a document sits in its series (previous / next) and which numbers changed
  since the previous one, plus other documents from the same sender.
- **Correcting by hand.** *Edit* in the document viewer opens a form built from the document type (every field; table rows
  can be added, inserted, reordered and deleted) or the raw JSON. On save the server checks the values (a number must be a
  number), repairs dates as after a model run, re-runs the arithmetic checks, updates the dashboard values and the review
  flag, and locates values on the page again (PDFs with text; otherwise unchanged values keep their highlights). The first
  reading is kept, every save is logged (who, when, and which fields changed; not the old and new values), and *Put back the original reading* restores it.
  *Read again* replaces hand corrections with a new reading (it asks first). Healthcare files are parsed exactly and can't be
  edited.
- **AI summaries.** "Summarize with AI" on a document (or select several in the Library) writes a headline, a short summary,
  key points, things to do (with due dates, which then appear under *Coming up*) and things worth noticing. The model reads
  the original plus the values already checked against the page; summaries are labelled as AI-written and are searchable.
  Settings → *Summarize new documents automatically* does it after every upload (about a minute more per document).
  A summary is kept to **300 tokens** (every field together; `SUMMARY_TOKEN_LIMIT`): the model is told the budget, and
  whatever it writes is trimmed to fit before it is stored, keeping the headline, the first two sentences, things to do, the
  rest of the summary, things to watch out for, then key points. The count is a cautious estimate (one token per 2.8
  characters at least), since each model counts its own way. On Claude, summary calls think little or not at all (Haiku 5.5:
  thinking off; Opus, Sonnet and Fable: low effort), since thinking is billed as output; every summary call has a 4,000-token
  ceiling on what the model generates.
- **Excel export.** Library → *Export to Excel* (what is shown, or the selected documents): an overview sheet, one sheet per
  document type with every field, one per table (e.g. every statement transaction with a cleaned-up payee). Explore results
  and Compare also export to .xlsx. Real dates and numbers, currency formats, frozen header, filters; never formulas.
- **Compare tags** (Trends tab): 2 to 4 tags (or the untagged documents) side by side in one currency and window: a summary
  table with differences, balance at month end (summed over a tag's accounts), money in / out, spend, documents per month,
  any number of your choice, and top payees per side.
- **Alerts and digest.** The bell counts new alerts (overdue bills, things due this week, late or incomplete documents,
  documents to review); desktop notifications can be turned on from it while the app is open. The digest (bell → *Your
  digest*, or the *This week* widget) covers new documents, what's coming up, insights, money in the period, balances and
  the numbers you follow. Settings → *Digest and alerts* sends it weekly or daily at your local time, and optionally pushes
  urgent alerts as they happen, to a webhook (ntfy for phone push, Slack, Discord, or JSON) and/or by email. "Only counts"
  sends no names or amounts. Webhooks to private network addresses are allowed for admins only (NOTIFY_ALLOW_PRIVATE=1 for
  everyone).
- **Originals are kept** in `data/files/<id>/` (the source plus cached page images) so figures can be audited, and are removed
  with the result. Nothing is purged automatically: documents stay until they, or their account, are deleted.

Limits to know about: spreadsheets, Word files and databases are read as text, so they have no page to highlight. Only the
first 300,000 characters of a document reach the model (a note on the document says when it was cut). Each account can change
that, or turn the limit off, under Settings › Advanced. A token is about 4 characters of plain text (markup and data take
more). With LM Studio, keep the limit within what the model's context window holds; with OpenAI or Anthropic every token sent
is billed to the account's key, and some models charge a higher rate for very long requests (Claude Haiku 5.5: 5× above
100,000 tokens). `MAX_TEXT_CHARS` changes the default for accounts that haven't chosen. Each document is a plain
JSON file (`data/results/`), which stays the source of truth; SQLite (`data/library.db`) holds indexes made from those files,
the embedding vectors and the upload queue (see Layout).

### Saved first, read later
An upload is kept whether or not a model can read it (`lib/jobs.js`, `lib/retry.js`). When the model can't be reached or the
reading fails, the document is stored with its original and its searchable text, type `text-only` (or the type it was added
as) with empty fields, and `unread: {since, last, why, retry, offline, attempts, wanted}`. Every `AI_RETRY_MS` (default 60 s)
the server asks each such account's model whether it's there, reads one waiting document and, once that worked, five at a time:
- nothing answered: for as long as it takes (a cloud provider at most every 5 minutes);
- it answered and the reading failed: after 1, 5, 30, 120 and 360 minutes, then left for a person;
- no provider, a wrong key, a declined document: when the account saves an AI provider, or asks (`Read now`, `Try now`).

Values typed in by hand are never overwritten by these retries. Webhooks, summaries and embeddings wait for the real reading.
A file that can't be *opened* (damaged, password-protected) is still an error; from the watched folder it goes to `_failed/`.

### Documents kept away from AI
`no_ai: true` on a document means no model gets it, ever: not to read it, summarize it, answer from it, embed it, match its
table's columns or suggest a type from it. It is set per upload (*Text only, no AI*, `ai=off`), by the account's default
(Settings › Documents without AI, `uploads_no_ai`, which covers the watched folder and the API) or later on a document.
- **What is kept:** the original and its text (the PDF's own, or OCR on this server), so full-text search and *Just search* find it.
  Files that need no model are still read into fields: healthcare formats, and CSVs with a saved column matching.
- **Where it is enforced:** on the server (`lib/noai.js`). Each road to a model refuses it (409, code `no_ai`) or leaves it out,
  and while such a document is being added, `lib/llm.js` refuses every model call. `test/noai.test.js` puts a marker word in a
  private document and checks every request the mock model got. Another copy of a private file stays private unless `ai=on`.
- **Ask** leaves these out and says how many of them mention the question's words (`kept_private`).
- **Lifting it** asks first and names the provider. What a model read before the mark can't be taken back.
- Webhooks and digests are not AI and still include it; a webhook's `document` then has `"no_ai": true`.

### Library search
`q` on `/api/results`, `/api/results/page` and the Excel export looks in names, tags, values and the full text (`lib/retrieve.js`
`findDocuments`, SQLite FTS5, no model): every word must occur, the beginning of a word is enough, "quoted words" must be next to
each other, amounts match with or without separators. A match in the text comes back as `hit: {page, text, marks}`.

## Help tab
The **Help** tab is a small set of pages, one shown at a time, with a list of every page on the left (on a phone, below the
overview). The **Overview** has five first steps, a card per topic and three habits that save time and money. The pages, grouped:
- **Start here:** how Dogear works (the four steps, files that need no AI, how long a document takes, words used); AI: none,
  local or cloud (a comparison table, the shared connection, documents kept away from AI).
- **Add documents:** uploading files (file types, folders, the queue and duplicates, when the AI is off); scans and photos;
  CSV and spreadsheets; adding automatically (watched folder, API tokens).
- **Document types:** choosing a type; making your own; changing a type (what follows at once, what needs a new reading).
- **Check and correct:** Review flags, statement checks, highlights, hand corrections.
- **Find answers:** search; Ask AI (how an answer is made, what is sent, cost, asking each document, search by meaning).
- **Reports and charts:** Home (ideas, the board, insights, paid bills); Explore (with the Ask bar, saving and pinning); Trends.
- **Organize and share:** tags, summaries and export; webhooks, the digest and alerts.
- **Accounts and privacy:** where documents go (a table of everything that leaves the server); accounts, sign-up and limits.
- **Speed and cost:** tokens, what is slow, five ways to bring it down, the CSV example, the text limit.
- **Reference:** Troubleshooting (questions phrased as what the user sees, each pointing to the full answer), keyboard
  shortcuts, settings at a glance.

The content is static markup in `public/index.html` (`#tab-help`): one `<article class="help-page" id="help-…">` per page,
listed in `#helpToc` in reading order, its sections as `<h3 id="faq-…">`, and Troubleshooting's questions as
`<details class="faq" id="faq-…">`. Editing an answer is just HTML. `app.js` ("HELP") adds each page's breadcrumb (from its
group in the list), "On this page" when it has three sections or more, and previous / next links; a new page only needs its
`<article>` and a link in `#helpToc`. Callouts are `<div class="callout tip">` or `callout warn`; numbered steps are
`<ol class="help-steps">`.

The address follows the page (`#help/ask`). Search looks at every section and question and lists them with the words marked.
Any element with `data-faq="<id>"` anywhere in the app opens the help at that section or page (used next to the upload type
picker, on the Document types and Review tabs, in a CSV's Table view, in Settings, and in the Explore and Trends panels); links
inside the help use `href="#faq-…"` / `#help-…`. Keep the ids those `data-faq` links use. When the app's behaviour changes,
update the matching section.

## Money documents of any type (kinds, not ids)
The checks and the statement trends go by what a type says it *is* (its kind under *Dashboard & trends*: account statement,
bill, receipt), not by the built-in types' ids, so a type someone clones or builds from scratch gets them too.
`lib/roles.js` works out which field is which from the names: the table of money rows (a top-level list with `amount`, or
separate deposit / withdrawal columns, plus a date or a description), its running balance (`balance`, `running_balance`), a
direction column whose values are all credit / debit (`category`, `type`: any case, also `CR`/`DR`), and the opening and
closing balance (`opening_balance`, `starting_balance`, …; the closing one from the type's dashboard mapping first). A
document whose fields aren't recognised gets no checks, never a false alarm. Built-in invoices and receipts keep their own
checks; other bill and receipt types get rows-vs-subtotal and quantity × price.

## Statements: credit / debit
Each statement line item has `category`: `credit` (money in) or `debit` (money out), taken from the statement's own
Credit/Debit column when it has one, otherwise from the sign or wording when that is clear (else `null`). Analytics use the
category first and the sign of the amount second, so statements that print unsigned amounts work too.

### Long statements: windowed reading and the missing-rows check
Asked for 150 or more rows in a single answer, a small local model sometimes stops partway and gives no warning, even when
the page is far inside its context window. Two defences:

- **Windowed reading.** A schema can set `"chunk": {"array": "line_items", "max_chars": 4500}` (the built-in Statement does;
  custom schemas can too). The header fields are read once from the first pages, then the rows are read a window of whole pages
  at a time and joined. Only text PDFs are windowed; scans, photos, Office files and short documents are read in one pass.
  The note on the document says e.g. "long table read in 3 parts".
- **Missing-rows checks** (`lib/checks.js`), to the cent (a relative tolerance used to let a small missing transaction on a
  large balance through):
  1. *Running balance.* Each row's balance must follow from the row before it and its own amount; a gap is flagged
     ("Transactions may be missing", naming the row). Only neighbouring rows that both carry a balance are compared. Rows
     may run oldest- or newest-first, and the balance may be money held or money owed (a card, where a purchase raises it):
     the reading that fits best is used.
  2. *Opening to closing.* The opening balance plus every row must give the closing balance. This catches rows dropped at
     the very start or end (said so: "…missing at the end of the statement"), and any dropped row on statements with no
     running balance. A statement that ties out with either the stated directions or the printed signs is not reported.
  3. *The statement's own totals* ("total deposits"), when there is no opening balance.
  When the rows follow on from each other but run between other balances than the statement's opening and closing ones (and
  no stretch of the period is without rows), that is a statement for several accounts: noted on the document, not flagged.
  Nothing is said when a statement doesn't print what a check needs.
- **A second reading when rows were lost.** A statement-kind type without its own `chunk` setting is read in one go; if
  the checks then say rows are missing and the PDF has several pages, it is read once more in windows and the reading
  missing less is kept ("the first reading lost rows, so it was read again in 3 parts"). Only the documents that need it
  pay for the extra calls. `"chunk": false` on the type turns it off.

In the viewer, the **Document type** control reads **Read again** when the current type is selected: use it to re-run a
document, for example one flagged as missing transactions.

### Long documents: read in parts
`lib/parts.js` splits and merges, `readInParts` in `lib/extract.js` makes the calls. (A digital statement's rows have their own
windowed reading, above.)

- **When.** A scanned PDF longer than one batch of pages, or a text longer than one part. Anything that fits one request is read
  exactly as before. Every part is read into the whole type; later parts are told what the first one said the document is.
- **How much at a time.** Scans: 8 pages for OpenAI and Anthropic, 4 for a local model (per account: *Settings › Advanced*,
  `scan_batch`, at most 20, since Anthropic is stricter about image sizes above 20 images a request; `SCAN_BATCH_PAGES` for
  accounts that haven't chosen). Text: 200,000 characters, 60,000 for a local model (`TEXT_PART_CHARS`), cut at a page break or blank
  line where possible. The account's text limit still says how much is read in all.
- **How many pages of a scan.** Every page for OpenAI and Anthropic, the first 4 for a local model, unless the account chooses
  (`scan_pages`: a number, or 0 for every page) or `MAX_VISION_PAGES` sets a default for everyone. OCR covers every page either
  way, so pages the model didn't read can be searched; the document names them.
- **Too much after all.** A request the provider refuses as too large, or an answer cut off at the output limit, halves that part and
  the ones after it and tries again (`tooBig` errors in `lib/llm.js`), down to one page or 2,000 characters.
- **Putting parts together** (`mergeParts`). Lists are joined in order, never dropping rows that look alike (only blank ones, which a small model
  gives for a page without rows; lists of plain words, or of
  entries without a number, lose exact repeats). Groups merge field by field. Single values: the first part that has one, or the last
  for totals and closing balances. Parts that disagree on a dashboard value (date, number, total…) leave a warning.
- **A part that fails** for another reason keeps the parts that were read; the document is flagged with the missing pages, and after two
  failures in a row the rest isn't tried. *Read again* on a stored document fails instead: half a reading never replaces a whole one.
- **Images are kept within what providers accept**: a page's long edge is at most 2,500 pixels (some scanners declare pages several feet
  wide), an image over 5 MB (a phone photo) is scaled down and sent as a JPEG, and pages are drawn a batch at a time. The original is
  stored untouched.
- A long document counts as one reading toward the hourly number, as long statements do. The record keeps `reading: {of, read, parts, failed}`.

## Trends tab
**Any data** (the first view) charts anything over time with its own range and filters; an *Ask* bar on top turns a
question about change over time into such a trend. The money views (statements, receipts, invoices) are scoped by the
same currency and window filters as the Dashboard.

| | Shows |
|---|---|
| **Statements** | money in vs out per month, average in / out / net per month and savings rate, balance at month end (one line per account), top payees, income sources, **recurring charges** (3+ months, about monthly, steady amount), and months with no statement |
| **Receipts** | spend, receipt count and average receipt per month, spend by category (from line-item categories), merchants with change over the last full months vs the ones before |
| **Invoices** | paid vs unpaid per month (by issue date), billed in the window, average invoice, unpaid and overdue totals (all time), who bills you |
| **Any data** | any document type, custom ones included, at either level (documents or table rows, with the document's fields): one date column placed by day / week / month / quarter / year (automatic from the span, moving up to at most months while under half the periods have data, so monthly bills chart per month; over 500 periods moves up a level), a range (the latest N periods *of the data*, or dates), up to 4 measures (count, distinct, sum, average, median, lowest, highest), each its own chart, where an average or median is of the rows in the period, its overall figure is of every row (never an average of averages), a document's own value seen from its table rows counts once, and a first or last period the data only partly reaches is flagged and left out of comparisons between totals; an optional split into one line per value (top 4 + Other); value / running total / change. Each chart says the latest value vs the period before and a year earlier, highs and lows, and the direction (least-squares slope, called out when R² ≥ 0.3). Click a period for its rows in Explore. Ask a question in plain words; save trends and pin them to the Dashboard. `POST /api/trends` `{spec}` (an Explore spec with a `trend`), `POST /api/trends/ask` `{question}`, `GET/PUT /api/trends/saved`. |

Notes: a statement uploaded twice counts once, and a transaction in two overlapping statements of one account counts once.
Averages and comparisons ignore the current, partial month. Transfers between your own accounts are not recognised (they
count as out of one account and into the other). Payees are grouped by the name printed on the statement, cut at the first
store number; it is a heuristic, not a merchant database. Every chart has a table view.

## Tags
Tags are free-form labels on documents ("Meridian Bank Checking", "Joint", "Taxes 2026"). The **Tags** chips above Dashboard and
Trends narrow every number and chart to the documents carrying them (any of the selected tags, or all of them). Typical use:
one tag per bank account, so trends can be looked at for one account at a time even when the statements don't print the account
number consistently.

- Tag at upload (*Tag new uploads* in the Library), on one document (the tag bar under its title, with one-click suggestions such as
  `Meridian Bank …1234` for a statement's account, the vendor, and the year), or many at once (tick documents in the Library list, then
  *Add tag* / *Remove tag*).
- Tags are compared ignoring case, trimmed, at most 40 characters and 20 per document.
- The Library search box looks through file names, tags and every value read from the documents; it filters by type and tag too.

## Document types (Schemas tab)
- **Builder.** Name, description (auto-detect reads it), keywords, instructions for the AI, and fields: text (optionally limited to
  allowed values), number, whole number, date, yes/no, list, table (repeating rows), group, and "other details" (free label/value
  pairs). *Dashboard & trends* says what kind of document it is (receipt, bill to pay, account statement, other) and which fields are
  its vendor, date, total, currency, due date and so on, so the type joins the dashboard. The JSON view shows exactly what is saved;
  rules the builder has no control for (pattern, minimum, ...) are kept, and shapes it can't show are edited as JSON in place.
  Renaming a field repoints the dashboard mapping (and `chunk.array`); removing one clears what pointed at it.
- **What may be saved** (`lib/typecheck.js` `cleanDefinition`; the builder, hand-written JSON and AI suggestions all go
  through it). Refused, with where: a field name that isn't letters / digits / `_` (a dot would break every path) or that is
  a word like `constructor`; an empty list of allowed values; a pattern that isn't one; more than 300 fields; over-long name,
  description or instructions; a `core` key the dashboard doesn't read. Repaired, and reported as `notes` in the answer: a
  `required` entry for a field that doesn't exist, and a dashboard mapping to a field that is gone or of the wrong sort
  (cleared). Types are written to a temp file and renamed, like records.
- **Advice** (`lintDefinition`; `POST /api/schemas/review` `{definition}`; shown live at the top of the builder). Never a
  refusal: what won't work as it stands (a bill without a total, a statement without a recognisable transaction table or
  ending balance, a look-alike of another type auto-detect may pick, a table without columns) and what could be better (no
  description / keywords / vendor / date / due date / currency / opening balance, too many fields or required fields, a
  field that may hold a full account number). With documents, `usage` adds: how many were read with an older version, how
  often each field is filled, required fields missing on over 30% of documents, fields never filled, and labels found
  under free-form maps on at least 3 documents and a third of them (`extras`: candidates for a field, with a guessed kind).
- **Suggest with AI** (`lib/suggest.js`). Give a sample document and/or a description; the account's model (so the sample goes to a
  cloud provider when the account uses one) proposes fields, keywords and the dashboard mapping. Its answer is a draft and is
  repaired before anyone sees it, each repair reported (`notes`), because a small model's slips do harm later. Seen in
  answers from small models and handled: fields named only by their kind (`date` three times, `table`) get names made
  from their descriptions; `utility_bill_schema` becomes "Utility bill"; a lease called a bill, or a pay stub called an account
  statement, is set to *Other document*; a dashboard slot filled with something that isn't it (`number: property_address`) is
  cleared, and empty ones are found by field name; a bill, receipt or statement gets a currency field, and a statement the
  amount and credit / debit columns, period and opening / closing balance its checks need; "required" on most fields is cut
  back to vendor, date and total. `quality` is `ok`, `repaired`, or `poor` (an answer about documents in general: flagged,
  and never saved without review). The suggestion opens unsaved in the builder. It waits in the same queue as uploads. With a
  sample, the box *Automatically upload this doc to the library with the new schema* skips the review: the server saves the
  type as suggested and queues the sample under it, so it finishes even if the page closes. The same file already in the
  library is read again under the new type rather than added twice, unless it has hand corrections, which are never
  overwritten without asking.
- **Try it on a document** (`POST /api/schemas/try` `{definition, result_id}` or `{definition, filename, file: base64}`; a job).
  One document is read with the type as it stands in the builder, saved or not; the answer lists every field with whether it
  was filled, the checks and whether it would be flagged. Nothing is stored (no result, no type, no saved column matching).
- **A type changes, its documents follow** (`lib/retype.js`; every save runs it, no model call). Renamed fields, columns and
  groups take their values along on every document of the type (`renames` in the save: `{from: [...], to: [...]}` or
  `{table: [...], from, to}`; the builder sends them), including highlights and the kept first reading; a label under a
  free-form map can be moved into a new field the same way. Values whose field changed kind are converted when that can
  only mean one thing. Then everything derived is made again as after a reading: schema and arithmetic checks, the
  dashboard's `core` values (so a corrected mapping takes effect on documents already read), the review flag, the type's
  name. The save answers with `documents: {documents, changed, moved, converted, stale, review}`.
- **Versions** (`schema_rev` on each reading: a fingerprint of the fields, instructions and windowing; names, mappings and
  keywords don't count). `GET /api/schemas?with=usage` gives each type's `documents`, `stale` (read with an older version)
  and `detect`; `POST /api/schemas/:id/reread` `{only: "stale"|"all", corrected?: true}` queues those documents to be read
  again in place (hand-corrected ones only when asked).
- **Auto-detect** scores each type from its id, name, description and first keywords. Each account can switch any type off
  for auto-detect, built-in ones too (`PUT /api/settings` `{detect_type: {id, on}}`; the box at the top of the type): it can
  still be chosen by hand. With every specific type off, documents are read as Generic without a detection call.
- **Deleting** a type that documents use answers 409 `type_in_use` with how many; `?force=1` deletes it anyway (the documents
  keep their data but have no type to edit or explore them by until given another).
- A statement, bill or receipt whose type reads no currency is taken to be in the currency most of the account's money
  documents are in (`core.currency_assumed` in lists and totals), so the dashboard doesn't split into "USD" and "no currency".
- Built-in types are read-only: *Clone to customize*. Custom types are private to the user who made them.

## CSV and TSV files: read as tables
A `.csv` / `.tsv` that is a real table (a header row, then rows with the same columns) is not "read" by the model. Asking a
model to write a 200-row table back out as JSON is slow, billed per output token and can drop rows; `lib/table.js` copies
the rows instead:

1. **The model matches columns to fields once** for each column layout and type: which column is `meet_date`, which is
   `results[].total_kg`. That is one small answer (it sees the header, a few sample values per column and the type's fields).
   Columns holding the same value on every row (a meet name repeated on each line) can fill file-level fields.
2. **The rows are copied cell by cell**, converted to each field's type: numbers (`$1,234.50`, `(12.00)`, `1.234,5`), dates
   (ISO, `Oct 29, 2016`, `29/10/2016`: day- or month-first is worked out per column, ambiguous ones are left as printed and
   flagged), yes/no values, enum values in any case. A value that doesn't fit (a `DQ` in a whole-number `place`) is left empty
   and reported once ("5 values could not be read as whole numbers…"), never guessed. Unmatched columns that hold one value
   for the whole file go to `extensions` when the type has it.
3. **The matching is saved** for the account (per type and layout, in `data/prefs/`). Every later file with the same
   columns is read with **no model call at all**, and an auto-detected upload with a known layout skips classification
   too. Such uploads don't count against the hourly upload limit (`RATE_LIMIT_PER_HOUR` is there to share the model).

In the document viewer a table shows its rows as they are in the file, with the field each column went to under its name.
**Change matching** lets you pick the field per column (two columns may feed one field, e.g. Debit and Credit for one amount,
with "sign flipped" for the debit side); it re-reads the file and is used for every later file with those columns.
**Match again with AI** forgets the saved matching and asks once more (do this after adding fields to the type; a matching the
model made is also redone automatically when the type changes, yours is kept while its fields still exist).

Only types with a top-level list of objects take rows (not `generic`). A CSV that isn't a table (prose, one column, no
header, ragged rows), or whose rows the model says don't fit the type, is read by the model as text as before.

## Office and Access files
`.xlsx .xlsm` (spreadsheets), `.docx .docm` (Word), `.pptx` (slides) and `.mdb .accdb` (Access) are converted to text by
`lib/office/` and then classified and extracted like any text document. Nothing is executed (macros are never run) and no
Office install is needed.

- **Spreadsheets:** one block per visible sheet, one line per row, cells joined with ` | `; dates are real ISO dates, not Excel day
  numbers; hidden sheets are skipped. **Word:** paragraphs, tables, headers, footers, footnotes; tracked deletions are not text.
  **PowerPoint:** text per slide in presentation order (speaker notes are not read). **Access:** every user table with up to 200
  rows (empty tables skipped); queries, forms and reports are not read.
- Old binary formats (`.xls .doc .ppt`) and password-protected files are refused with a message (save as `.xlsx`/`.docx`/`.pptx`, or
  remove the password). Zip bombs and malformed archives are bounded and rejected cleanly; XML entities are never expanded.
- `samples/make-office.mjs` regenerates the sample `.xlsx/.docx/.pptx`. `samples/database.accdb` is a real Access file taken from
  [mdb-reader](https://github.com/andipaetzold/mdb-reader)'s test data (MIT).

## Web pages and XML files
`.htm .html .xhtml` (web pages, e.g. transcripts, saved articles, SEC filings) and `.xml` are made into plain text by
`lib/markup.js` before the model reads them, so it gets what a person would see at a fraction of the tokens raw markup costs.
Nothing is fetched or executed: scripts, links, images and frames are never followed.

- **Web pages:** scripts, styles, comments, forms and hidden parts (`display:none`, `hidden`, e.g. the hidden XBRL header of an
  SEC filing) are dropped. Headings become `#` lines, list items `-` / `1.` lines, and data table rows `cell | cell`; in
  financial tables a `$` cell is joined to its number and `)` / `%` to the one before, and spacer cells are dropped. A table used
  only for page layout gives its text line by line. Image alt text is kept as `[image: …]`; the page title comes first.
- **XML:** a C-CDA / CCD is still parsed directly (see Healthcare). Any other XML is read as an outline, one line per element:
  `name (attr=value): text`, children indented under their parent; namespace declarations are left out, and an element mixing
  text with inline markup (`<em>`, `<b>`) is one line. DTD entities are never expanded. XHTML is read as a web page; XML that
  can't be parsed is read as it is, with a note.
- **Encodings:** UTF-8, UTF-16 (with its byte-order mark, as Notepad and many Windows exports write it), the encoding a page or XML
  file declares (`<meta charset>`, `<?xml encoding?>`), else Windows-1252 (Word's "Save as Web Page"). The original file is kept
  and downloadable as it was; it is served as a download that can't run scripts.

## OCR (scans and photos: highlights, and help for a local model)
Scanned PDFs and photos have no text layer, so the model reads them by vision, which gives no positions. OCR
([tesseract.js](https://github.com/naptha/tesseract.js), WebAssembly, no system install) finds where each word sits, so values
highlight on the page exactly like those of a digital PDF.

With a local model, the words OCR read also go to the model, together with the page image (`addScanText` in
`lib/extract.js`). A small vision model misreads digits and skips rows that OCR gets right, and OCR alone loses the layout;
together each covers the other. Measured on the eight scans in `testdump/18-scanned-copies` with Gemma 4 E2B: 46 of 50 key
values right from the image alone, 48 of 50 with the text, and all 15 statement rows instead of 14, for 15 to 35% more time
(the text alone, without the image: 41 of 49, so that is not offered). OpenAI and Anthropic models get the image alone unless the account asks
otherwise (Settings › Advanced), since they read it well by themselves. The text is left out when OCR found fewer than 8
words or was less than 70% sure of them (`SCAN_TEXT_MIN_CONFIDENCE`). OCR runs once per document for both uses.

- The English language data (~5 MB) is downloaded **once**, on the first scan, into `data/ocr/`; after that it works offline. If it
  cannot be had, the document is still extracted and the viewer says why highlights are unavailable.
- Photos are rotated upright using their EXIF orientation first, so boxes match what the browser shows.
- OCR can misread print, so a core value (vendor, date, total, number) that OCR does not find gets a warning that names OCR.
- Settings: `OCR=off`, `OCR_LANG` (default `eng`, e.g. `eng+spa`), `OCR_SCALE` (scan render scale, default 3), `OCR_TIMEOUT_MS`
  (120000, per page), `OCR_MIN_CONFIDENCE` (30), `OCR_DATA_DIR`. `SCAN_TEXT` is what accounts that haven't chosen get: `auto` (the
  default: the OCR text goes to a local model, not to OpenAI or Anthropic), `on` (every model) or `off` (never).

## Re-checking stored documents
`node scripts/reverify.mjs` re-runs the checks (no model call) on stored results so older documents pick up fixes: unpadded dates
repaired, validation recomputed, values re-located (OCR for stored scans). It is a dry run; `--write` applies it after copying
`data/results` to `data/results.bak-<timestamp>`. Options: `--no-ocr`, or result ids to limit it.

## Healthcare / EHR files
With **Auto-detect** selected, these standard formats are recognised by content and converted to JSON by
deterministic parsers in `lib/ehr/` (exact, fast, no LLM, nothing guessed). Formats are standards, not vendors:

| Format | Extensions | Typical sources | Output |
|---|---|---|---|
| HL7 v2.x (ADT, ORU, ORM/OML, MDM, VXU, SIU, ACK…; MLLP and batch files OK) | `.hl7 .hl7v2 .er7` | Epic Bridges, Cerner/Oracle Health, Meditech, lab & ADT interfaces | every segment with named fields + `summary` (patient, visit, orders→results, diagnoses, allergies, insurance, …) |
| C-CDA / CCD / CDA XML | `.xml .cda .ccd .ccda` | Epic & Cerner patient-record exports, Care Everywhere, Direct messages | header (patient, authors, encounter) + all sections with narrative and coded entries |
| FHIR R4/R5 JSON (resource, Bundle, bulk NDJSON) | `.json .ndjson` | Epic/Cerner FHIR APIs, payer Patient Access APIs (e.g. Aetna Coverage / ExplanationOfBenefit) | raw `resources` + `summary` grouped by type |
| X12 5010 EDI: 837 P/I/D, 835, 270/271, 834 (others kept as raw segments) | `.edi .x12 .837 .835 .834 .270 .271 .276 .277 .278` | Payer/clearinghouse files (Aetna, etc.) | claims with service lines, remittances with adjustments, eligibility benefits, enrollment members + raw segments |

Notes
- Detection is by content, so a FHIR `.json` or an `.xml` that is *not* healthcare data still goes to the LLM as before.
  Picking a specific schema (instead of Auto-detect) also bypasses these parsers.
- A file that is clearly one of these formats but malformed fails with a 422 and a line/segment-level message.
- HL7/X12 uploads may be Windows-1252/Latin-1 (other text uploads must be UTF-8). Embedded base64 documents (HL7 `ED` OBX values) are replaced by their length.
- XML is parsed by a small built-in parser that ignores DTDs and never expands entities (no XXE / entity bombs).
- **PHI:** results (and each document's full text, in `data/text/`) are stored as plain JSON, kept until deleted, and nothing here is encrypted at rest. *Ask your documents* sends matching passages to the account's AI provider (a cloud one only after the account allows it). Review that against your HIPAA/BAA obligations
  before pointing real patient data at this, especially with remote access enabled.
- The parsers are covered by `npm test` against synthetic samples in `samples/` (regenerate the X12 ones with
  `node samples/make-x12.mjs`). They have **not** been validated against real Epic/Cerner/Aetna production files:
  vendors add local Z-segments, extensions and quirks, which are preserved in the raw output but not summarized.

### More test data
`node scripts/try-samples.mjs <dir>…` runs every file under the given directories through the parsers and lists failures.
Good public sources: [Synthea](https://github.com/synthetichealth/synthea) (synthetic FHIR / bulk NDJSON / C-CDA; needs Java —
`java -jar synthea-with-dependencies.jar -p 25 --exporter.ccda.export=true --exporter.fhir.bulk_data=false`),
HL7's [CDA-Examples](https://github.com/HL7/CDA-Examples), and EdiFabric's [X12-Examples](https://github.com/EdiFabric/X12-Examples).
Keep downloaded data outside this repo. Uploads are capped at 50 MB (`MAX_UPLOAD_MB`), so very large bulk-FHIR files (e.g. a full
ExplanationOfBenefit export) must be split first; the parsers themselves handle ~50 MB in about half a second.

### Measuring accuracy
`node scripts/accuracy.mjs` scores what is stored against the answer keys in `testdump/` (no model call, nothing written):
every document whose file name is in `expected-values.csv` is compared value by value (numbers to the cent, dates exactly,
names ignoring case and punctuation), every statement's rows against `expected-transactions.csv` (how many of the printed
transactions were read, and how many read rows aren't printed), and the payments found by `lib/reconcile.js` against the
key's `paid_on` dates. Upload `testdump/11-…` to `18-…` with the model to be measured, then run it: `--user <name>` and
`--tag <tag>` narrow it to one account or tag, `--misses` lists every wrong or missing value. This is how to put a number on
a model or a prompt change instead of an impression.

`node scripts/make-testdump.mjs` builds `testdump/` (git-ignored, about 23 MB) for trying the app by hand. It has two halves:
- **Real-world PDF quirks:** 47 files from [py-pdf/sample-files](https://github.com/py-pdf/sample-files), sorted by the trouble
  each causes. The script downloads them with git; pass `--no-samples` to skip them.
- **58 made-up financial documents:** invoices, bank and card statements, receipts, pay stubs, bills, contracts, résumés and
  scanned copies, for one fictional person over January–June 2026. The figures agree across documents. The folder includes
  `expected-values.csv` and `expected-transactions.csv` to check readings against. The same code always produces the same files.

## Accounts and security
- **Everyone signs in**, from localhost or anywhere else. Each user has a private library: documents, original files, tags, custom
  types and jobs are visible only to their owner. Admins manage accounts but do not see other users' documents.
- **Admins** (Users tab) create users (a one-time password is generated unless one is typed), make them admin or user, disable
  them, reset their password, or delete them (with their documents). Admins can't change, disable or delete their own account
  there, and the last active admin can't be removed. Every password set by someone else must be changed at the next sign-in.
- **Creating an account oneself** (`lib/serversettings.js`; Users tab › *Who can create an account*). `closed`: only admins
  add people; the default, and what a library from before this setting gets. `approval`: the sign-in page offers *Create
  one*; the account is saved with `pending: true` and `disabled: true` and can't sign in until an admin approves it (*Approve*,
  which enables it; *Delete* turns it down). The right password then gets "waiting for approval", a wrong one the usual
  generic error. The number waiting shows beside Users. `open`: the account is signed in at once. Either way it is a plain
  user (never admin) with the password it chose, an empty library and no AI provider until it picks one, and it is marked
  `signed_up`. Stored in `data/server-settings.json`; until an admin chooses, `REGISTRATION` decides. Limits: 10 tries per
  address an hour (made or refused; `TRUST_PROXY` decides what the address is), at most 100 accounts waiting at once. There is
  no limit on how much an account stores yet, and no email check, so anyone who can reach the page can use the server's disk.
- **Passwords:** at least 12 characters, not containing the username; stored as scrypt hashes (N=2^15, r=8, p=3) in
  `data/users.json`. Changing a password signs that account out everywhere else; disabling or resetting one signs it out at once.
- **Sessions:** a random token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` when served over HTTPS); only its SHA-256 is
  stored (`data/sessions.json`). Sessions end after 7 days unused or 30 days in any case (`SESSION_IDLE_DAYS`, `SESSION_MAX_DAYS`).
- **Sign-in throttling:** 5 wrong passwords lock that username for 15 minutes; 30 failures from one address in 15 minutes block it.
  The error never says whether the username exists.
- The page runs under a Content-Security-Policy with no inline script; cross-site writes are refused. The page and its
  scripts are sent compressed with an ETag and `Cache-Control: no-cache` (the browser keeps them and asks each time whether
  they are still current); every answer from the API is `no-store`.
- **First start** with no accounts: an admin is created from `ADMIN_USERNAME` / `ADMIN_PASSWORD`, or as **`admin` with the
  password `admin`**, which must be changed at the first sign-in (nothing else works until it is). Sign in and change it
  straight away, before the server is reachable by anyone else. Documents and custom types stored before accounts existed are given to the first admin.
- **Command line** (works while the server runs): `npm run users -- list | add <name> [--admin] [--password pw] [--keep] |
  reset <name> [--password pw] [--keep] | disable <name> | enable <name> | approve <name> | role <name> admin|user |
  registration [closed|open|approval]`. In Docker:
  `docker compose exec app node scripts/users.mjs ...` (from `docker/`). This is also how to get back in if every admin password is lost.
- **Remote access:** the server listens on localhost only. To reach it from elsewhere put HTTPS in front (a reverse proxy or a tunnel) and set `COOKIE_SECURE=1` and `TRUST_PROXY=1`. There is no MFA yet.

### Adding documents without the page
- **Watched folder** (`lib/inbox.js`). A file put into `data/inbox/<username>/` is read into that account's library as if
  it had been dropped on the page (type auto-detected, same queue, same hourly number of readings); a folder inside it
  becomes a tag (`inbox/alex/Taxes 2026/`, one level). Point a scanner that saves to a folder, or a synced folder, at it.
  A file is taken once it has stopped changing (same size and time on two looks, `INBOX_SCAN_MS` apart, default 15 s);
  the same bytes are never read twice; taken files move to `_done/` (`INBOX_KEEP=0` deletes them instead: the library keeps
  its own copy), files that can't be taken (type, over the upload limit, empty) or opened (damaged, password-protected) move to `_failed/` with a `.why.txt` beside them.
  With the model off, files are still taken and saved, and read later. Hidden files are left alone and links are never followed. `INBOX_DIR` moves the folder, `INBOX=off` turns it off. In
  Docker it is inside the `./data` volume; the files must be readable by the server's user.
- **API tokens** (`lib/tokens.js`; Settings › Adding documents automatically). `Authorization: Bearer dl_…` instead of the
  session cookie: `curl -H "Authorization: Bearer $TOKEN" --data-binary @scan.pdf "http://localhost:3000/api/jobs?filename=scan.pdf&duplicates=skip"`.
  Shown once; only its SHA-256 is stored (`data/tokens.json`). Scope `upload` may only `POST /api/jobs` and read its jobs,
  `/api/me`, `/api/schemas`, `/api/filetypes`, `/api/health`; scope `full` may use the library like its owner. No token may
  call `/api/auth/*`, `/api/users`, `/api/registration`, `/api/connection`, `/api/org-connection`, `/api/tokens` or `/api/webhooks`. A token stops working when revoked, when its account
  is disabled or deleted or has its password reset by an admin; `LOCAL_ONLY_USERS` applies to tokens too, and a wrong token
  counts toward the address's sign-in throttle. `GET/POST /api/tokens` (`{name, scope}`), `DELETE /api/tokens/:id`.

### Sending documents out: webhooks
`lib/webhooks.js`; Settings › Webhooks. Up to five endpoints per account, each subscribed to `document.read` (every
document saved, uploads, the watched folder and API alike, re-reads too with `"replaced": true`) and/or `document.flagged`
(saved and needing review). The body is JSON: `{event, delivered_at, document: {id, filename, created, replaced, type:
{id, name}, tags, needs_review, review_reasons, core, summary, data}}` (plus `no_ai: true` for one kept away from AI); `data` (everything read) is left out above 256 KB, with
a note to fetch it by id. Each endpoint gets a secret (`whsec_…`, shown once); every request carries `X-Library-Event`,
`X-Library-Delivery`, `X-Library-Timestamp` and `X-Library-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`.
A receiver checks it like this:

```js
const ok = req.headers["x-library-signature"] === "sha256=" + crypto.createHmac("sha256", SECRET).update(`${req.headers["x-library-timestamp"]}.${rawBody}`).digest("hex");
```

Delivery runs after the document is saved and never holds up reading; a failure (no answer, a 5xx, 408 or 429) is tried
again after 10 s and 60 s (`WEBHOOK_RETRY_MS`), a 4xx is not. The last outcome is shown in Settings. The address rules are
the digest webhook's (`lib/notify.js`): http(s) only, no redirects, 10 s, and private-network addresses only for admins (or
`NOTIFY_ALLOW_PRIVATE=1`), checked when saved and on every delivery. No API token may call `/api/webhooks`: a leaked token
can't redirect future documents. `GET /api/webhooks` (`{events, max, hooks}`), `POST /api/webhooks` `{url, events}` (201,
with `secret`), `PATCH /api/webhooks/:id` `{events}`, `DELETE /api/webhooks/:id`, `POST /api/webhooks/:id/test` (a signed `ping`).

| Var | Meaning |
|---|---|
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | the first admin, created only when no accounts exist |
| `REGISTRATION` | who may create an account until an admin chooses on the Users tab: `closed` (default), `approval` or `open` |
| `INBOX_DIR`, `INBOX` (`off`), `INBOX_KEEP` (`0` = delete taken files), `INBOX_SCAN_MS` (15000) | the watched folder |
| `COOKIE_SECURE` | `1` = always mark the session cookie Secure (set when served over HTTPS) |
| `TRUST_PROXY` | `1` = take the client address from `CF-Connecting-IP` / `X-Forwarded-For` for throttling (only behind a proxy you control) |
| `LOCAL_ONLY_USERS` | comma-separated usernames that can only sign in from this machine (directly on loopback, not through a proxy or tunnel); from anywhere else they get the ordinary "wrong username or password" |
| `BASE_PATH` | e.g. `/library` = also serve the app under that path, for a proxy that forwards the path unchanged (the session cookie is then limited to it); the root keeps working for local use |
| `SESSION_IDLE_DAYS` (7), `SESSION_MAX_DAYS` (30) | session lifetime |
| `RATE_LIMIT_PER_HOUR` (30), `HOURLY_RESERVE` (a fifth of it) | model readings per hour for non-admin accounts; uploads past the number minus the reserve wait in the queue (not refused), so the reserve stays free for questions |
| `MAX_ACTIVE_PER_USER` (3), `MAX_QUEUED_JOBS` (20) | questions, summaries and other requests in progress: per non-admin account, and in all |
| `MAX_QUEUED_UPLOADS` (5000), `SPOOL_MAX_MB` (4096) | uploads waiting to be read per account: how many, and how much space in `data/spool/` |
| `EXPLORE_CACHE_MB` (192), `EMBED_CACHE_MB` (256) | memory for parsed records (Explore) and embedding vectors (search by meaning) |

## Other settings
`AI_RETRY_MS` (how often to look whether the model is back for documents still waiting, 60000), `CONNECTION_SECRET` (encrypts stored API keys; default: a key generated into `data/secret.key`), `LLM_TIMEOUT_MS` (per
model call, default 15 min), `LLM_URL` + `LLM_MODEL` (an optional local default for accounts that haven't chosen a provider), `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` (point the providers elsewhere, e.g. a proxy), `PORT`, `HOST`,
`MAX_TEXT_CHARS` (default text limit, 300,000), `MAX_VISION_PAGES` and `SCAN_BATCH_PAGES` (pages of a scan to read, and at a time, for accounts that haven't chosen), `TEXT_PART_CHARS`, `MAX_UPLOAD_MB` (50), `CLASSIFY_THRESHOLD` (0.8), `DATA_DIR` (default `./data`), and the `OCR_*` settings above.

Email (optional): `SMTP_HOST`, `SMTP_PORT` (587, STARTTLS; 465 = TLS), `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`,
`SMTP_FROM` ("Dogear <docs@example.com>"), `SMTP_ALLOW_INSECURE_AUTH` (a local relay without TLS),
`SMTP_TLS_REJECT_UNAUTHORIZED=0` (self-signed server). `APP_URL` puts a link to the app in digests. `DIGEST_CHECK_MS`
(how often schedules are checked, default 5 minutes).

## Layout
- `lib/extract.js` classify → extract → verify; `lib/ground.js` locates values on the page; `lib/ocr.js` word positions for scans;
  `lib/normalize.js` repairs cosmetic model slips; `lib/home.js` the home board's widgets; `lib/dashboard.js` and `lib/trends.js` aggregation;
  `lib/prefs.js` per-account settings; `lib/connections.js` each account's AI provider and encrypted key, `lib/llm.js` the
  LM Studio, OpenAI and Anthropic calls;
  `lib/edit.js` hand corrections, `lib/summarize.js` AI summaries, `lib/export.js` + `public/xlsx.js` Excel, `lib/compare.js` Compare,
  `lib/digest.js` digest and alerts, `lib/schedule.js` + `lib/notify.js` + `lib/smtp.js` delivery; `lib/explore.js` the report engine, `lib/ask.js` question → report, `lib/insights.js` insights and related documents;
  `lib/doctext.js` + `lib/indexer.js` the text index, `lib/retrieve.js` passage ranking, `lib/embed.js` optional embeddings, `lib/answer.js` routing, answering and quote checks.
- `lib/office/` xlsx / docx / pptx / Access readers.
- `lib/ehr/` HL7 v2, FHIR, C-CDA and X12 parsers (`index.js` detects the format).
- `schemas/*.json` built-in document types; custom ones live in `data/schemas/` (editable in the UI).
- `lib/noai.js` documents kept away from AI, `lib/retry.js` reading the ones still waiting for a model.
- `lib/typecheck.js` what a type must be to be saved, and advice on it; `lib/retype.js` documents following a changed type, versions, usage.
- `lib/roles.js` which field is which on money documents of any type, `lib/checks.js` the arithmetic and balance checks,
  `lib/reconcile.js` bills and receipts against statement transactions; `lib/inbox.js` the watched folder, `lib/tokens.js` API tokens.
- `lib/users.js` accounts, `lib/sessions.js` sessions, `lib/auth.js` sign-in, throttling and the request's user; `lib/tags.js` tags;
  `lib/suggest.js` AI schema suggestions; `public/fields.js` the builder's field model (shared by the page and the server).
- `public/index.html` (markup, the icon sprite, the Help FAQ) + `public/styles.css` (design tokens for light and dark, the
  app shell, components) + `public/app.js` the page; `public/theme.js` applies a saved theme before the page is drawn;
  `public/fonts/` Inter (SIL Open Font License, `LICENSE-Inter.txt`), served from the app itself (the page's CSP allows no
  outside fonts). `lib/webhooks.js` document webhooks.
- `data/results/` saved extractions; `data/text/` each document's text index (passages, word boxes). Allowed upload types: `lib/filetypes.js`.
- `data/library.db` (SQLite, `lib/db.js`): indexes made from those files (list metadata, the full-text passage index,
  file fingerprints for skipping duplicates), embedding vectors, and the queue of uploads waiting to be read (their bytes
  in `data/spool/`). Everything but the vectors and the queue is rebuilt from the files if the database is deleted;
  back it up with `data/` to keep those.
- `lib/jobs.js` the work queue: a main lane for model work (questions first, then accounts take turns) and a background
  lane (indexing, embeddings); uploads are spooled to disk and resumed after a restart.

## API
Every `/api` call except sign-in needs the session cookie. `POST /api/auth/login` `{username, password}` (sets the cookie),
`POST /api/auth/logout`, `POST /api/auth/password` `{current_password, new_password}`, `GET /api/me`; `GET /healthz` (no sign-in).
Without sign-in too: `GET /api/auth/registration` → `{registration: "closed"|"open"|"approval"}`, `POST /api/auth/register`
`{username, password}` → 201 signed in (sets the cookie), 202 `{pending: true, username}` when it waits for approval, 403
`registration_closed`, 409 taken, 429 too many tries.

`POST /api/jobs?schema=<id|auto>&filename=…&tags=a,b[&duplicates=skip][&ai=on|off]` (raw file body) → 202 `{id,status}` (with
`duplicates=skip`, a file already stored or waiting answers 200 `{status:"duplicate", result_id|job_id}`); `GET /api/jobs`
lists the account's jobs; poll `GET /api/jobs/:id`
until `done` (`result_id`; `unread` says why, when it was saved but not read yet) or `error`. Also `GET/POST/PUT/DELETE /api/schemas` (see Document types for `review`, `try`, `reread` and `?with=usage`), `POST /api/schemas/suggest` (JSON `{description}`, or a
raw sample file with `?filename=&description=`, and `&add_to_library=1` to save the type and read the sample with it; returns a job whose
`result.definition` is the suggested type and, with that option, `result.added` says what was done),
`GET /api/results?q=&type=&tags=&match=any|all&ai=off|waiting`, `GET /api/results/page?…&untagged=1&limit=&offset=&ids=1` (one page of the
Library list, with match and review counts, `waiting`, `kept_private` and, with `q`, `unindexed`; `ids=1` adds every match's id and tags), `GET/DELETE /api/results/:id` (GET adds `suggested_tags`),
`PATCH /api/results/:id` (`{paid}` / `{reviewed}` / `{no_ai}` / `{tags: [...]}`), `POST /api/results/no-ai` (`{ids, no_ai}`),
`POST /api/results/:id/read` (`{schema?, allow_ai?}`: read one no model has read; `allow_ai: true` lifts `no_ai`), `POST /api/results/retry` (all waiting ones), `POST /api/results/tags` (`{ids, add, remove}`), `GET /api/tags`,
`GET /api/home?currency=&months=&tags=&match=` (the user's widget layout + each widget's data), `PUT /api/prefs/home` (a widget
list, validated) and `DELETE /api/prefs/home` (back to the default layout),
`POST /api/results/:id/summary` (a job), `DELETE /api/results/:id/summary`, `POST /api/results/summaries` `{ids}` (one job,
with `progress`), `GET /api/export.xlsx?q=&type=&tags=&untagged=1&ids=`, `PUT /api/results/:id/data` `{data, reviewed?}` (a hand correction), `POST /api/results/:id/revert`,
`GET /api/compare?sides=a,b&months=&currency=&type=&field=&agg=`,
`GET/PUT/DELETE /api/connection` (this account's AI provider: `{provider, model, api_key?, base_url?}`, `base_url` for LM Studio,
or `{provider: "org"}` for the organization's connection, 409 `no_org_connection` when there is none; the key is never
returned; GET also says what the server default is and what the organization shares, `org: {provider, provider_label, model}`),
`POST /api/connection/models` `{provider, api_key?}` (the models a key can use), `DELETE /api/connection/saved/:provider` (forget a key),
`GET/PUT /api/settings` (`auto_summarize`, `uploads_no_ai`, `digest`, `max_text_chars`, `scan_text`, `scan_pages`, `scan_batch`), `POST /api/digest/send`, `GET /api/digest?days=`, `GET /api/digest.html`,
`GET /api/alerts`, `POST /api/alerts/seen` `{ids}`,
`GET /api/explore/catalog` (types, their columns and tables, saved reports), `POST /api/explore` `{spec}` (run a report), `POST /api/explore/profile` `{spec}` (the overview of the rows it selects),
`POST /api/explore/ask` `{question}` (a job whose `result` holds the report and its result), `GET/PUT /api/reports`,
`GET /api/library/status` (text index counts, who receives passages, settings, embedding status), `PUT /api/library/settings`
`{consent: "allow"|"deny"|null, embeddings: {enabled, model}}`, `POST /api/library/search` `{question, filters}` (keyword
search, no model), `POST /api/library/answer` `{question, filters: {type, tags, ids, from, to}, route: "auto"|"text"}` (200
with `routed` for Explore / Trends questions or with an immediate "nothing matched"; 409 `consent_required`; else a job
whose `result` holds `answer`, checked `citations`, `unverified`, the `passages` sent and `target`), `POST /api/library/index`
(index older documents), `POST /api/library/embed`, `POST /api/library/answer-each` `{question, filters, max_documents}` (a job:
each best-matching document answered on its own, then combined; answers from `/api/library/answer` carry `wide: {matching, used}`), `GET /api/library/embedding-models`, `GET /api/results/:id/locate?page&q`,
`GET /api/insights?tags=&match=`, `POST /api/insights/dismiss` (`{id}` or `{restore: true}`), `GET /api/results/:id/related`,
`GET /api/dashboard?currency=&months=&tags=&match=` (includes `trends.statements|receipts|invoices|types`, the tag list and the filter),
`POST /api/results/:id/reclassify?schema=<id>&remap=1` (re-extract a stored document; `remap=1` matches a table's columns again; returns a job),
`GET /api/results/:id/table?rows=` (a CSV read as a table: rows as in the file, the column matching, the fields it can use),
`PUT /api/results/:id/table` `{columns: [{column, target, negate?}]}` (save your own matching for this layout and re-read; returns a job),
`GET /api/results/:id/pages/:n` (page image), `GET /api/results/:id/source` (original file), `GET /api/health`, `GET /api/filetypes`.
Admins: `GET/POST /api/users` (each user has `pending` and `signed_up`), `PATCH /api/users/:id` (`{role}`, `{disabled}`;
`{disabled: false}` approves a waiting account, `{reset_password: true}`), `DELETE /api/users/:id`, `GET/PUT /api/registration` `{registration}`. The organization's AI connection: `GET/PUT/DELETE
/api/org-connection`, `POST /api/org-connection/models`, `DELETE /api/org-connection/saved/:provider`, the same bodies as
`/api/connection`; GET, PUT and DELETE also return `used_by` (how many accounts chose it) and `readings_per_hour`.
