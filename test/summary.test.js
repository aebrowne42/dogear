// AI summaries are kept to 300 tokens: a cautious estimate, trimmed by priority (lib/summarize.js); on Claude, summary calls
// think less or not at all (lib/llm.js lightThinking), since thinking is billed as output.
import test from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "dogear-summary-"));
const { estimateTokens, fitSummary, cleanSummary, SUMMARY_TOKEN_LIMIT } = await import("../lib/summarize.js");
const { lightThinking } = await import("../lib/llm.js");

const LEASE = {
  headline: "Ohio apartment lease for Unit 7C at Harbor Point, June 2026 to June 2027",
  summary: "This is a 12-month residential lease for Unit 7C at the Harbor Point apartments, running from June 12, 2026 to June 11, 2027. Rent is $1,725 per month, due on the 1st, with a $60 late fee after the 5th. A $500 security deposit and a $300 non-refundable pet fee were paid at signing. The tenants are responsible for electricity, internet and renters insurance with at least $100,000 of liability cover. The landlord handles water, trash and pest control. Either party must give 60 days written notice before the end of the term, otherwise the lease renews month to month at a higher rate.",
  key_points: ["Rent $1,725 per month, due on the 1st", "Term June 12, 2026 to June 11, 2027", "Security deposit $500", "Pet fee $300, non-refundable", "Renters insurance required ($100,000 liability)", "Parking space 48 assigned"],
  action_items: [{ action: "Pay first month rent of $1,725", due_date: "2026-06-01" }, { action: "Send proof of renters insurance to the office", due_date: "2026-06-12" }, { action: "Give 60 days written notice if not renewing", due_date: "2027-04-12" }],
  watch_out: ["Late fee $60 after the 5th of the month", "Automatic month-to-month renewal at a higher rate without 60 days notice", "Early termination fee equal to two months rent", "Carpet cleaning fee deducted from the deposit at move-out"],
};
const total = (s) => estimateTokens(s.headline) + estimateTokens(s.summary) + s.action_items.reduce((a, x) => a + estimateTokens(x.action) + (x.due_date ? 8 : 0), 0)
  + [...s.key_points, ...s.watch_out].reduce((a, x) => a + estimateTokens(x), 0);

test("the token estimate errs high: at least one token per 2.8 characters, numbers and symbols counted piece by piece", () => {
  assert.equal(SUMMARY_TOKEN_LIMIT, 300);
  for (const t of ["Meridian Bank Checking statement for March 2026", "Pay $1,234.56 by 2026-03-15.", "a".repeat(280), "The lease runs from June 12, 2026 to June 11, 2027."]) {
    assert.ok(estimateTokens(t) >= Math.ceil(t.length / 2.8), t);
  }
  assert.equal(estimateTokens("Pay $1,234.56 by 2026-03-15."), 15); // Pay $ 1 , 234 . 56 by 202 6 - 03 - 15 .
  assert.equal(estimateTokens("日本語のテキスト"), 8, "one per character in scripts written without spaces");
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens(null), 0);
});

test("a long summary is trimmed to 300 tokens, keeping the headline, the first sentences, to-dos, then the rest", () => {
  const s = cleanSummary(LEASE);
  assert.ok(total(s) > 300, "the example is over the limit to begin with");
  const f = fitSummary(s);
  assert.equal(f.trimmed, true);
  assert.equal(f.tokens, total(f));
  assert.ok(f.tokens <= 300, `${f.tokens}`);
  assert.equal(f.headline, s.headline);
  assert.ok(s.summary.startsWith(f.summary.replace(/…$/, "")), "the summary is cut at a sentence, from the start");
  assert.deepEqual(f.action_items, s.action_items, "things to do come before the rest of a long summary, warnings and key points");
  const first2 = s.summary.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
  assert.ok(f.summary.startsWith(first2), "the first two sentences are kept");
  assert.deepEqual(f.watch_out, s.watch_out.slice(0, f.watch_out.length), "lists keep the model's order");
  assert.ok(f.key_points.length < s.key_points.length);
});

test("tighter limits cut deeper, down to a part of the first sentence; a short summary is left alone", () => {
  const s = cleanSummary(LEASE);
  for (const limit of [150, 60, 25]) {
    const f = fitSummary(s, limit);
    assert.ok(f.tokens <= limit, `${limit}: ${f.tokens}`);
    assert.ok(f.headline && f.summary, `${limit}: headline and some summary kept`);
  }
  const tiny = fitSummary(s, 25);
  assert.match(tiny.summary, /…$/, "a sentence too long for what is left is cut at a word, with an ellipsis");
  assert.deepEqual([tiny.action_items, tiny.watch_out, tiny.key_points], [[], [], []]);

  const short = cleanSummary({ headline: "Receipt from Blue Door Bistro", summary: "Dinner for two, $37.12 paid by Visa.", key_points: ["Paid by Visa"], action_items: [], watch_out: [] });
  const kept = fitSummary(short);
  assert.equal(kept.trimmed, undefined);
  assert.deepEqual({ ...kept, tokens: undefined }, { ...short, tokens: undefined });
});

test("summary calls on Claude: thinking off where the model allows it, low effort where it doesn't, nothing for others", () => {
  assert.deepEqual(lightThinking("claude-haiku-5-5"), { thinking: { type: "disabled" } });
  for (const m of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-opus-4-8"]) assert.deepEqual(lightThinking(m), { effort: "low" }, m);
  for (const m of ["claude-haiku-4-5", "claude-some-future-model"]) assert.deepEqual(lightThinking(m), {}, m);
});
