// apps/workspace/test/pipeline-reversal.test.mjs
//
// D#7 DP7-2f: the Reverse control's model (pipeline-insight.js, pure). Every state a receipt can be in has a row here, and no
// string on any of them may be empty, "null", "undefined" or a code. The clicks, the confirm step and the layout are in
// e2e/pipeline-reversal.spec.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../apps/_lib/api.js";
import { createInsightPanel, REVERSE_WORDS, REVIEW_WORDS, RX_REFUSALS, RX_RETRY_REFUSALS, confirmPrompt, outcomeNote, reversalRows, rxRefusal, rxRetryRefusal } from "../apps/pipeline/pipeline-insight.js";

const base = { id: "r1", label: "Starting a small piece of work", class: 2, at: "2026-10-20T09:30:00.000Z", by: "person", chosen: "start", rejected: "hold", reverses_receipt_id: null, reverses_text: "", free_until: null, deadline_text: "No free window.", price_kind: "not_yet_priced", price_usd: null, price_text: "No price yet.", can_reverse: true, reversal: null, reviewed_at: null, reviewed_by_name: null, can_review: false };
const rev = (state, over) => ({ id: "c1", state, kind: "rerun", reason_code: null, estimate_usd: null, pr_number: null, text: "Waiting to start.", ...over });
const ROWS = {
  // D#7 part 1 of 2: an open, unreversed class 2 row is exactly the shape the server marks `can_review`, whatever its price.
  free: { ...base, price_kind: "free_until", deadline_text: "Free to reverse until 2026-10-31 14:05:09 UTC.", can_review: true },
  priced: { ...base, price_kind: "estimate", price_usd: 1.5, price_text: "About $1.50 of your model spend so far on this item.", can_review: true },
  unpriced: { ...base, can_review: true },
  refused: { ...base, can_reverse: false, price_kind: "unavailable", price_text: "This decision cannot be reversed." },
  pending: { ...base, can_reverse: false, reversal: rev("pending") },
  awaiting: { ...base, can_reverse: false, reversal: rev("awaiting_confirm", { estimate_usd: 2.25, text: "Waiting for you to confirm the estimate. Nothing has been spent." }) },
  running: { ...base, can_reverse: false, reversal: rev("running", { text: "In progress." }) },
  done: { ...base, can_reverse: false, reversal: rev("done", { text: "We opened a revert for you to review. Nothing changes until you merge it.", kind: "revert_pr", pr_number: 4 }) },
  failed: { ...base, can_reverse: false, reversal: rev("failed", { text: "GitHub could not open a revert for this pull request, most likely because later changes conflict with it." }) },
  reversal: { ...base, id: "r2", label: "Reversing a decision", can_reverse: false, price_kind: "unavailable", reverses_receipt_id: "r1", reverses_text: "Starting a small piece of work, 2026-10-20 09:30:00 UTC" },
  reversalOfRemoved: { ...base, id: "r3", can_reverse: false, price_kind: "unavailable", reverses_receipt_id: "r9", reverses_text: "removed item" },
  // Hostile or incomplete records the build must still draw in words.
  blankEverything: { id: "r4", label: "", at: "not a time", by: "robot", chosen: " ", rejected: "(not shown)", can_reverse: true, price_kind: "free_until", deadline_text: "", price_text: "", reversal: null },
  failedRetry: { ...base, can_reverse: false, reversal: rev("failed", { kind: "revert_pr", reason_code: "no_installation", can_retry: true, text: "The GitHub App is no longer installed on this repository, so nothing was changed. Install it again, then try again." }) },
  failedTick: { ...base, can_reverse: false, reversal: rev("failed", { reason_code: "tooling_error", can_retry: false, text: "We could not finish this step. It can be tried again." }) },
  failedRetryNoId: { ...base, can_reverse: false, reversal: { state: "failed", can_retry: true, text: "x is gone." } },
  doneCanRetry: { ...base, can_reverse: false, reversal: rev("done", { can_retry: true, text: "We opened a revert for you to review. Nothing changes until you merge it." }) },
  unknownState: { ...base, can_reverse: false, reversal: { id: "c9", state: "exploded", text: "" } },
  failedNoText: { ...base, can_reverse: false, reversal: { id: "c9", state: "failed", text: null } },
  refusedNoText: { ...base, can_reverse: false, price_kind: "unavailable", price_text: "" },
  reversalNoText: { ...base, id: "r5", can_reverse: false, reverses_receipt_id: "r1", reverses_text: "" },
  // D#7 part 1 of 2: a receipt someone already reviewed; the line replaces the control even though canReview also reads false.
  reviewed: { ...base, id: "r6", reviewed_at: "2026-11-01T12:00:00.000Z", reviewed_by_name: "Ada Lovelace" },
  // A blank or missing reviewer name falls back to fixed words; a missing or unparseable time drops the time clause, not the sentence.
  reviewedBlankName: { ...base, id: "r7", reviewed_at: "2026-11-01T12:00:00.000Z", reviewed_by_name: "" },
  reviewedNullName: { ...base, id: "r12", reviewed_at: "2026-11-01T12:00:00.000Z", reviewed_by_name: null },
  reviewedBadTime: { ...base, id: "r8", reviewed_at: "not a time", reviewed_by_name: "Grace Hopper" },
  // A row something has already reversed (any state) is never offered for review, even though it was never itself marked reviewed.
  reversed: { ...base, id: "r11", can_reverse: false, reversal: rev("done", { text: "We opened a revert for you to review. Nothing changes until you merge it." }) },
  // canReview ignores the free-reversal deadline: the record is still worth having after the window closes.
  expiredWindow: { ...base, id: "r10", price_kind: "estimate", price_usd: 4, price_text: "About $4.00 of your model spend so far on this item.", can_review: true },
};
const rowFor = (k) => reversalRows({ receipts: [ROWS[k]], total: 1 }).items[0];

describe("D#7 DP7-2f: the Reverse control model", () => {
  it("offers a control only where one can work: an open receipt reverses, an awaiting reversal confirms, nothing else has a button", () => {
    const actions = Object.fromEntries(Object.keys(ROWS).map((k) => [k, rowFor(k).action]));
    expect(actions).toEqual({
      free: "reverse", priced: "reverse", unpriced: "reverse", refused: null, pending: null, awaiting: "confirm", running: null, done: null, failed: null,
      reversal: null, reversalOfRemoved: null, blankEverything: "reverse", failedRetry: "retry", failedTick: null, failedRetryNoId: null, doneCanRetry: null, unknownState: null, failedNoText: null, refusedNoText: null, reversalNoText: null,
      reviewed: "reverse", reviewedBlankName: "reverse", reviewedNullName: "reverse", reviewedBadTime: "reverse", reversed: null, expiredWindow: "reverse",
    });
  });

  it("D#7 part 1 of 2: canReview is true only where the server says so, and reviewed is the line text, empty when unreviewed", () => {
    const got = Object.fromEntries(Object.keys(ROWS).map((k) => [k, rowFor(k).canReview]));
    expect(got).toEqual({
      free: true, priced: true, unpriced: true, refused: false, pending: false, awaiting: false, running: false, done: false, failed: false,
      reversal: false, reversalOfRemoved: false, blankEverything: false, failedRetry: false, failedTick: false, failedRetryNoId: false, doneCanRetry: false,
      unknownState: false, failedNoText: false, refusedNoText: false, reversalNoText: false,
      reviewed: false, reviewedBlankName: false, reviewedNullName: false, reviewedBadTime: false, reversed: false, expiredWindow: true,
    });
    for (const k of Object.keys(ROWS)) {
      if (k === "reviewed" || k === "reviewedBlankName" || k === "reviewedNullName" || k === "reviewedBadTime") expect(rowFor(k).reviewed, k).not.toBe("");
      else expect(rowFor(k).reviewed, k).toBe("");
    }
  });

  it("the reviewed line names the reviewer and the time, with fixed-word fallbacks for a blank, missing or unparseable field", () => {
    expect(rowFor("reviewed").reviewed).toMatch(/^Reviewed by Ada Lovelace, .+\.$/);
    expect(rowFor("reviewedBlankName").reviewed).toMatch(new RegExp(`^Reviewed by ${REVIEW_WORDS.fallbackName}, .+\\.$`));
    expect(rowFor("reviewedNullName").reviewed).toMatch(new RegExp(`^Reviewed by ${REVIEW_WORDS.fallbackName}, .+\\.$`));
    // A time that cannot be parsed drops the clause and keeps the sentence -- no comma, no "Invalid Date".
    expect(rowFor("reviewedBadTime").reviewed).toBe("Reviewed by Grace Hopper.");
    expect(rowFor("reviewedBadTime").reviewed).not.toMatch(/null|undefined|NaN|Invalid/);
  });

  it("Try again is offered only on a failed reversal the server marks can_retry and names, and it targets that same reversal", () => {
    const r = rowFor("failedRetry");
    expect([r.action, r.targetId, r.state]).toEqual(["retry", "c1", "failed"]);
    expect(r.hint).toBe("Reversal failed. The GitHub App is no longer installed on this repository, so nothing was changed. Install it again, then try again.");
    expect(REVERSE_WORDS.retry).toBe("Try again");
    // The tick's own retry, a missing id, a done row and a refusal never get one, whatever else they say.
    for (const k of ["failedTick", "failedRetryNoId", "doneCanRetry", "refused", "pending", "running", "awaiting"]) expect(rowFor(k).action === "retry", k).toBe(false);
    expect(rowFor("failedTick").hint).toContain("It can be tried again.");
  });

  it("a member's Try again is answered with the owner-or-admin sentence, a stale one with a refresh sentence, the rest as for Reverse", () => {
    for (const code of ["forbidden", "insufficient_role"]) expect(rxRetryRefusal({ code })).toBe("Only an owner or an admin can retry a reversal.");
    expect(rxRetryRefusal({ code: "not_retryable", message: "server words" })).toBe(RX_RETRY_REFUSALS.not_retryable);
    for (const code of ["reversal_unavailable", "not_found"]) expect(rxRetryRefusal({ code })).toBe(RX_REFUSALS[code]);
    for (const e of [{ code: "offline" }, { code: "weird", message: "server words" }, null, undefined, "x"]) {
      const text = rxRetryRefusal(e);
      expect(text.trim()).not.toBe("");
      expect(text).not.toMatch(/null|undefined|weird|server words/);
    }
    for (const w of Object.values(RX_RETRY_REFUSALS)) expect(w).not.toMatch(/null|undefined|_/);
  });

  it("a free receipt shows its deadline, a priced one its estimate and asks to confirm it, a refusal gives the reason and what to do instead", () => {
    expect(rowFor("free").hint).toBe("Free to reverse until 2026-10-31 14:05:09 UTC.");
    expect(rowFor("free").figure).toBeNull();
    expect(rowFor("priced").figure).toBe(1.5);
    expect(rowFor("priced").hint).toContain("About $1.50");
    expect(confirmPrompt(1.5)).toBe("A fresh build would use about $1.50 of your model spend. Nothing is spent until you confirm.");
    expect(rowFor("refused").hint).toBe("This decision cannot be reversed. To change course, ask for the work again.");
    expect(rowFor("awaiting").figure).toBe(2.25);
    expect(rowFor("awaiting").targetId).toBe("c1");
  });

  it("states a reversal's progress in the server's fixed words, strikes a reversed original, and shows a failure with its reason and no action", () => {
    expect(rowFor("pending").hint).toBe("Waiting to start.");
    expect(rowFor("running").hint).toBe("In progress.");
    expect(rowFor("done").struck).toBe(true);
    expect(rowFor("done").hint).toBe("Reversed. We opened a revert for you to review. Nothing changes until you merge it.");
    expect(rowFor("failed").struck).toBe(false);
    expect(rowFor("failed").hint).toMatch(/^Reversal failed\. GitHub could not open a revert/);
    expect(rowFor("failed").action).toBeNull(); // no can_retry from the server, so no control
    expect(rowFor("reversal").hint).toBe("Reverses Starting a small piece of work, 2026-10-20 09:30:00 UTC.");
    expect(rowFor("reversalOfRemoved").hint).toBe("Reverses removed item.");
    expect(rowFor("reversalNoText").hint).toBe("Reverses removed item.");
  });

  it("never draws an empty, null, undefined or code-shaped string, for every state", () => {
    const all = reversalRows({ receipts: Object.values(ROWS), total: 40 });
    expect(all.items).toHaveLength(Object.keys(ROWS).length);
    for (const it of all.items) {
      for (const k of ["text", "hint"]) {
        if (k === "hint" && it.state === "none") continue;
        expect(typeof it[k], `${it.state} ${k}`).toBe("string");
        expect(it[k].trim(), `${it.state} ${k}`).not.toBe("");
        expect(it[k], `${it.state} ${k}`).not.toMatch(/null|undefined|NaN|\[object|_/);
      }
    }
    for (const w of [...Object.values(REVERSE_WORDS), ...Object.values(RX_REFUSALS), ...Object.values(REVIEW_WORDS)]) {
      expect(w.trim()).not.toBe("");
      expect(w).not.toMatch(/null|undefined/);
    }
    expect(all.more).toBe(`Showing the newest ${Object.keys(ROWS).length} of 40.`);
  });

  it("answers each refusal with a fixed sentence, an owner-or-admin one for a member", () => {
    for (const code of ["forbidden", "insufficient_role"]) expect(rxRefusal({ code })).toBe("Only an owner or an admin can reverse a decision.");
    for (const code of ["not_reversible", "reversal_unavailable", "estimate_changed", "not_found"]) expect(rxRefusal({ code, message: "server words" })).toBe(RX_REFUSALS[code]);
    for (const e of [{ code: "offline" }, { code: "timeout" }, { code: "weird" }, null, undefined, "x"]) {
      const s = rxRefusal(e);
      expect(s.trim()).not.toBe("");
      expect(s).not.toMatch(/null|undefined|weird|server words/);
    }
  });

  it("takes the outcome's own sentence, and points at Needs you for the over-cap answer", () => {
    expect(outcomeNote({ status: "started", message: "Reversal recorded. It will start shortly." })).toEqual({ text: "Reversal recorded. It will start shortly.", needsYou: false });
    expect(outcomeNote({ status: "needs_ask", message: "" })).toEqual({ text: REVERSE_WORDS.needsYouPointer, needsYou: true });
    expect(outcomeNote(null).text).toBe("Reversal recorded.");
  });

  it("draws nothing for a missing or empty list", () => {
    for (const d of [null, {}, { receipts: "x" }, { receipts: [] }, { receipts: [null, 3] }]) expect(reversalRows(d)).toBeNull();
  });
});

// ── the panel's confirm handlers, against a small stand-in for the DOM calls it makes (no jsdom here) ──────────────────────────
class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) { this.kids = c; }
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  querySelectorAll() { return []; }
  focus() {}
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id);
const flush = () => vi.advanceTimersByTimeAsync(0);
const ACTIVITY = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1", "getWorkItemActivity", "200-receipts.json"), "utf8"));
const conflict = (usd) => Object.assign(new Error("estimate changed"), { status: 409, code: "estimate_changed", currentEstimateUsd: usd });

describe("D#7 DP7-2f: the confirm handlers send the figure the person was shown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A panel on one receipt; POSTs are answered in order from `answers` (an Error is thrown, anything else returned); the receipts read always answers `receipt`. */
  function make(receipt, answers) {
    const posts = [];
    const call = vi.fn(async (method, url, body) => {
      if (method === "POST") {
        posts.push({ path: url, body });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a;
      }
      return structuredClone(url.endsWith("/receipts") ? { total: 1, receipts: [receipt] } : ACTIVITY);
    });
    const panel = createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} });
    return { panel, posts };
  }
  const press = async (panel, id) => {
    byId(panel.el, id)[0].on.click();
    await flush();
  };
  const hint = (panel) => byId(panel.el, "pl-receipt-hint")[0].textContent;

  it("the pending confirm posts to the reversal's confirm route with the stored figure it shows", async () => {
    const { panel, posts } = make(ROWS.awaiting, [{ status: "done", message: "Reversal recorded." }]);
    panel.start("item-1");
    await flush();
    expect(hint(panel)).toContain("$2.25");
    await press(panel, "pl-reverse-confirm-pending");
    expect(posts).toEqual([{ path: "/api/v1/reversals/c1/confirm", body: { confirmEstimateUsd: 2.25 } }]);
  });

  it("a 409 with a higher live estimate shows that figure although the stored one is unchanged, the next confirm sends it, and a 200 completes", async () => {
    const { panel, posts } = make(ROWS.awaiting, [conflict(3.4), { status: "done", message: "Reversal recorded." }]);
    panel.start("item-1");
    await flush();
    await press(panel, "pl-reverse-confirm-pending");
    expect(posts[0].body).toEqual({ confirmEstimateUsd: 2.25 });
    expect(byId(panel.el, "pl-reverse-note")[0].textContent).toContain(RX_REFUSALS.estimate_changed);
    const raised = byId(panel.el, "pl-reverse-raised")[0].textContent;
    expect(raised).toContain("$3.40");
    expect(raised).not.toContain("$2.25");
    expect(byId(panel.el, "pl-reverse-confirm-pending")).toHaveLength(0);
    expect(byId(panel.el, "pl-reverse-confirm")).toHaveLength(0);
    await press(panel, "pl-reverse-review");
    expect(byId(panel.el, "pl-reverse-estimate")[0].textContent).toContain("$3.40");
    await press(panel, "pl-reverse-confirm");
    expect(posts[1]).toEqual({ path: "/api/v1/reversals/c1/confirm", body: { confirmEstimateUsd: 3.4 } });
    expect(byId(panel.el, "pl-reverse-note")[0].textContent).toContain("Reversal recorded.");
  });

  it("a 409 that names a lower figure than the one on screen never lowers what is shown or sent", async () => {
    const { panel, posts } = make(ROWS.awaiting, [conflict(1), { status: "done", message: "ok" }]);
    panel.start("item-1");
    await flush();
    await press(panel, "pl-reverse-confirm-pending");
    await press(panel, "pl-reverse-confirm-pending");
    expect(posts[1].body).toEqual({ confirmEstimateUsd: 2.25 });
  });

  it("the first-click path sends the figure shown, and after a 409 the next prompt and body carry the live one", async () => {
    const { panel, posts } = make(ROWS.priced, [conflict(2.75), { status: "done", message: "Reversal recorded." }]);
    panel.start("item-1");
    await flush();
    await press(panel, "pl-reverse");
    expect(byId(panel.el, "pl-reverse-estimate")[0].textContent).toContain("$1.50");
    await press(panel, "pl-reverse-confirm");
    expect(posts[0]).toEqual({ path: "/api/v1/receipts/r1/reverse", body: { confirmEstimateUsd: 1.5 } });
    expect(byId(panel.el, "pl-reverse")).toHaveLength(0);
    await press(panel, "pl-reverse-review");
    expect(byId(panel.el, "pl-reverse-estimate")[0].textContent).toContain("$2.75");
    await press(panel, "pl-reverse-confirm");
    expect(posts[1]).toEqual({ path: "/api/v1/receipts/r1/reverse", body: { confirmEstimateUsd: 2.75 } });
  });
});

describe("D#7 part 1 of 2: the review control is a second, independent control", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A panel on one receipt; POSTs are answered in order from `answers` (an Error is thrown, anything else returned); counts how many times the receipts list itself is read. */
  function make(receipt, answers) {
    const posts = [];
    let reads = 0;
    const call = vi.fn(async (method, url, body) => {
      if (method === "POST") {
        posts.push({ path: url, body });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a;
      }
      if (url.endsWith("/receipts")) reads += 1;
      return structuredClone(url.endsWith("/receipts") ? { total: 1, receipts: [receipt] } : ACTIVITY);
    });
    const panel = createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} });
    return { panel, posts, reads: () => reads };
  }
  const press = async (panel, id) => {
    byId(panel.el, id)[0].on.click();
    await flush();
  };

  it("renders both controls with distinct keys; a successful review press leaves the Reverse control and its note exactly as they were", async () => {
    const { panel, posts } = make({ ...ROWS.free }, [new Error("server words"), { reviewed_at: "2026-11-02T09:00:00.000Z", reviewed_by_name: "Marie Curie" }]);
    panel.start("item-1");
    await flush();
    const reverseRx = byId(panel.el, "pl-reverse")[0].getAttribute("data-rx");
    const reviewRx = byId(panel.el, "pl-review")[0].getAttribute("data-rx");
    expect(reverseRx).not.toBe(reviewRx);
    expect(reverseRx).toBe("r1:pl-reverse");
    expect(reviewRx).toBe("r1:review");

    // A failed Reverse press leaves a reversal note; the review press that follows must not touch it.
    await press(panel, "pl-reverse");
    const reverseNoteBefore = byId(panel.el, "pl-reverse-note")[0].textContent;
    expect(reverseNoteBefore.trim()).not.toBe("");

    await press(panel, "pl-review");
    expect(posts[1]).toEqual({ path: "/api/v1/receipts/r1/reviewed", body: undefined });
    // Reviewing never changes can_reverse: the Reverse control and its note stand exactly as the failed press left them.
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1);
    expect(byId(panel.el, "pl-reverse-note")[0].textContent).toBe(reverseNoteBefore);
    expect(byId(panel.el, "pl-review")).toHaveLength(0);
    expect(byId(panel.el, "pl-receipt-reviewed")[0].textContent).toContain("Marie Curie");
  });

  it("one POST and no refetch on success: the row updates in place from the response", async () => {
    const { panel, posts, reads } = make({ ...ROWS.free }, [{ reviewed_at: "2026-11-02T09:00:00.000Z", reviewed_by_name: "Marie Curie" }]);
    panel.start("item-1");
    await flush();
    expect(reads()).toBe(1);
    await press(panel, "pl-review");
    expect(posts).toEqual([{ path: "/api/v1/receipts/r1/reviewed", body: undefined }]);
    expect(reads()).toBe(1); // no load() refetch
    expect(byId(panel.el, "pl-review")).toHaveLength(0);
    const line = byId(panel.el, "pl-receipt-reviewed")[0].textContent;
    expect(line).toContain("Marie Curie");
    expect(line).toMatch(/^ ?Reviewed by Marie Curie, .+\.$/);
  });

  it("a failed press shows one fixed sentence and leaves the row as it was: the control stays, no reviewed line appears", async () => {
    const { panel, posts } = make({ ...ROWS.free }, [Object.assign(new Error("server words"), { status: 500, code: "boom" })]);
    panel.start("item-1");
    await flush();
    await press(panel, "pl-review");
    expect(posts).toEqual([{ path: "/api/v1/receipts/r1/reviewed", body: undefined }]);
    expect(byId(panel.el, "pl-review-note")[0].textContent.trim()).toBe(REVIEW_WORDS.failed);
    expect(byId(panel.el, "pl-review")).toHaveLength(1); // still offered
    expect(byId(panel.el, "pl-receipt-reviewed")).toHaveLength(0);
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1); // untouched
  });
});

describe("D#7 DP7-2g: Try again posts to the same reversal's retry route", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  function make(receipt, answers) {
    const posts = [];
    const call = vi.fn(async (method, url, body) => {
      if (method === "POST") {
        posts.push({ path: url, body });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a;
      }
      return structuredClone(url.endsWith("/receipts") ? { total: 1, receipts: [receipt] } : ACTIVITY);
    });
    return { panel: createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} }), posts };
  }
  const press = async (panel, id) => {
    byId(panel.el, id)[0].on.click();
    await flush();
  };
  const note = (panel) => byId(panel.el, "pl-reverse-note")[0].textContent;

  it("one press is one POST with no body and no confirmation step; the answer's own sentence is shown", async () => {
    const { panel, posts } = make(ROWS.failedRetry, [{ status: "started", message: "Trying again. It will start shortly." }]);
    panel.start("item-1");
    await flush();
    expect(byId(panel.el, "pl-reverse")).toHaveLength(0);
    await press(panel, "pl-reverse-retry");
    expect(posts).toEqual([{ path: "/api/v1/reversals/c1/retry", body: undefined }]);
    expect(note(panel)).toContain("Trying again. It will start shortly.");
  });

  it("a member's 403 shows the fixed sentence and a stale row's 409 the refresh sentence, never the server's words", async () => {
    const forbidden = Object.assign(new Error("server words"), { status: 403, code: "forbidden" });
    const stale = Object.assign(new Error("server words"), { status: 409, code: "not_retryable" });
    const { panel } = make(ROWS.failedRetry, [forbidden, stale]);
    panel.start("item-1");
    await flush();
    await press(panel, "pl-reverse-retry");
    expect(note(panel)).toContain("Only an owner or an admin can retry a reversal.");
    await press(panel, "pl-reverse-retry");
    expect(note(panel)).toContain(RX_RETRY_REFUSALS.not_retryable);
    expect(note(panel)).not.toContain("server words");
  });
});

describe("D#7 DP7-2f: the shared client keeps the live estimate a 409 names", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status, body) => vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status, headers: { get: () => null }, text: async () => JSON.stringify(body) })));
  const post = () => api("POST", "/api/v1/reversals/c1/confirm", { confirmEstimateUsd: 2.25 }).catch((e) => e);

  it("carries data.current_estimate_usd as a number on the failure, and nothing else the server wrote", async () => {
    answer(409, { error: { code: "estimate_changed", message: "the estimate is now $3.40" }, data: { current_estimate_usd: 3.4, note: "x" } });
    const e = await post();
    expect([e.status, e.code, e.currentEstimateUsd]).toEqual([409, "estimate_changed", 3.4]);
    expect(Object.keys(e)).not.toContain("note");
  });

  it("ignores a figure that is not a plain non-negative number", async () => {
    for (const v of ["3.4", null, -1, Infinity, {}]) {
      answer(409, { error: { code: "estimate_changed", message: "m" }, data: { current_estimate_usd: v } });
      expect((await post()).currentEstimateUsd).toBeUndefined();
    }
  });
});

describe("the receipts read is spared on every ten-second tick (a per-account limit)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A panel whose ticks the test fires by hand, on a clock the test moves; `rxAnswer` says what each receipts read does (an Error is thrown). */
  function make(rxAnswer) {
    const state = { tick: null, now: 1_000_000, reads: 0 };
    const call = vi.fn(async (method, url) => {
      if (url.endsWith("/receipts")) {
        state.reads += 1;
        const a = typeof rxAnswer === "function" ? rxAnswer(state.reads) : rxAnswer;
        if (a instanceof Error) throw a;
        return structuredClone(a);
      }
      return structuredClone(ACTIVITY);
    });
    const panel = createInsightPanel({ call, now: () => state.now, setInterval: (fn) => ((state.tick = fn), 1), clearInterval: () => {} });
    const fire = async (ms = 10000) => {
      state.now += ms;
      state.tick();
      await flush();
    };
    return { panel, state, fire };
  }
  const plain = { total: 1, receipts: [ROWS.free] };

  it("unchanged ticks make one receipts call, not one per tick, until a minute has passed", async () => {
    const { panel, state, fire } = make(plain);
    panel.start("item-1");
    await flush();
    expect(state.reads).toBe(1);
    for (let i = 0; i < 5; i++) await fire(); // 50 s
    expect(state.reads).toBe(1);
    await fire(); // 60 s since the read
    expect(state.reads).toBe(2);
  });

  it("a reversal in progress is read on every tick", async () => {
    const { panel, state, fire } = make({ total: 1, receipts: [ROWS.running] });
    panel.start("item-1");
    await flush();
    await fire();
    await fire();
    expect(state.reads).toBe(3);
  });

  it("a failed read (a 429 too) keeps the controls, and the next tries wait for the minute", async () => {
    const limited = Object.assign(new Error("rate limited"), { status: 429, code: "rate_limited" });
    const { panel, state, fire } = make((n) => (n === 1 ? plain : limited));
    panel.start("item-1");
    await flush();
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1);
    await fire(60000); // the minute is up: read, and it is refused
    expect(state.reads).toBe(2);
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1);
    await fire();
    await fire();
    expect(state.reads).toBe(2); // not hammered while refused
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1);
  });
});

// -- what is drawn, and where the keyboard goes. The stand-in above has no focus, so this one adds it: focus() is remembered, and
// Enter presses whatever button holds focus and is still on the card, as a browser would.
class FocusEl extends FakeEl {
  querySelectorAll(selector) { return selector === "[data-rx]" ? findAll(this, (e) => e !== this && e.getAttribute("data-rx") !== null) : []; }
  focus() { document.activeElement = this; }
  closest() { return null; }
}

describe("D#7 part 1 of 2: the review control as drawn, and focus after it goes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FocusEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A started panel on one receipt. POSTs wait until `answer` releases them. */
  async function draw(receipt) {
    const posts = [];
    const waiting = [];
    const call = vi.fn(async (method, url) => {
      if (method === "POST") {
        posts.push(url);
        return new Promise((resolve) => waiting.push(resolve));
      }
      return structuredClone(url.endsWith("/receipts") ? { total: 1, receipts: [receipt] } : ACTIVITY);
    });
    const panel = createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} });
    panel.start("item-1");
    await flush();
    const answer = async (body) => {
      waiting.splice(0).forEach((resolve) => resolve(body));
      await flush();
    };
    const enter = () => {
      const a = document.activeElement;
      if (a && a.tag === "button" && panel.el.contains(a)) a.on.click();
    };
    return { panel, posts, answer, enter };
  }
  const one = (panel, id) => byId(panel.el, id)[0];
  const reviewed = { reviewed_at: "2026-11-01T12:00:00.000Z", reviewed_by_name: "Ada Lovelace" };

  it("draws no Mark reviewed button on a class 3 row, a reversed row or a reviewed row, even one the server also marks reviewable", async () => {
    const rows = { classThree: { ...base, class: 3 }, reversed: ROWS.reversed, reviewed: ROWS.reviewed, reviewedAndFlagged: { ...ROWS.reviewed, can_review: true } };
    for (const [name, receipt] of Object.entries(rows)) {
      const { panel } = await draw(receipt);
      expect(byId(panel.el, "pl-receipt"), name).toHaveLength(1);
      expect(byId(panel.el, "pl-review"), name).toHaveLength(0);
    }
    expect(byId((await draw(ROWS.free)).panel.el, "pl-review")).toHaveLength(1);
  });

  it("two presses while the first is still out send one request", async () => {
    const { panel, posts, answer } = await draw(ROWS.free);
    one(panel, "pl-review").on.click();
    one(panel, "pl-review").on.click();
    await flush();
    expect(posts).toEqual(["/api/v1/receipts/r1/reviewed"]);
    await answer(reviewed);
  });

  it("Enter pressed twice, or held, sends one request and never reverses; focus ends on the reviewed line", async () => {
    const { panel, posts, answer, enter } = await draw(ROWS.free);
    expect(byId(panel.el, "pl-reverse")).toHaveLength(1);
    one(panel, "pl-review").focus();
    enter();
    enter(); // the key repeats while the request is out
    enter();
    await answer(reviewed);
    enter(); // and after the button has gone
    enter();
    await flush();
    expect(posts).toEqual(["/api/v1/receipts/r1/reviewed"]);
    expect(document.activeElement).toBe(one(panel, "pl-receipt-reviewed"));
    expect(document.activeElement.getAttribute("tabindex")).toBe("-1");
  });

  it("any other control that goes away hands focus to the receipt's row, never to a button", async () => {
    // Reverse on a priced receipt opens the confirm step: a second Enter must not confirm it.
    const { panel, posts, enter } = await draw(ROWS.priced);
    one(panel, "pl-reverse").focus();
    enter();
    enter();
    await flush();
    expect(byId(panel.el, "pl-reverse-confirm")).toHaveLength(1);
    expect(posts).toEqual([]);
    expect(document.activeElement).toBe(one(panel, "pl-receipt"));
  });
});

describe("a refusal that raises the estimate: nothing already under way can confirm the new figure", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FocusEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A started panel whose first POST waits, then is refused with `usd`; later ones are accepted. */
  async function refusedAt(receipt, usd) {
    const posts = [];
    let refuse;
    const call = vi.fn(async (method, url, body) => {
      if (method === "POST") {
        posts.push(body);
        if (posts.length === 1) await new Promise((resolve, reject) => (refuse = () => reject(conflict(usd))));
        return { status: "started", message: "Reversal recorded." };
      }
      return structuredClone(url.endsWith("/receipts") ? { total: 1, receipts: [receipt] } : ACTIVITY);
    });
    const panel = createInsightPanel({ call, setInterval: () => 1, clearInterval: () => {} });
    panel.start("item-1");
    await flush();
    const one = (id) => byId(panel.el, id)[0];
    /** Enter or Space, as a browser: it presses the button that has focus and is still drawn. */
    const key = async () => {
      const a = document.activeElement;
      if (a && a.tag === "button" && panel.el.contains(a)) a.on.click({ detail: 0 });
      await flush();
    };
    const press = async (id) => {
      one(id).focus();
      await key();
    };
    return { panel, posts, one, key, press, refuse: async () => (refuse(), await flush()) };
  }

  it.each([
    ["the waiting reversal's Confirm the estimate", ROWS.awaiting, ["pl-reverse-confirm-pending"], 3.4],
    ["the confirm step's Confirm reversal", ROWS.priced, ["pl-reverse", "pl-reverse-confirm"], 2.75],
  ])("%s: a held or repeated key sends nothing more, and focus is on the new figure, not a button", async (_name, receipt, path, usd) => {
    const t = await refusedAt(receipt, usd);
    for (const id of path) await t.press(id);
    await t.key(); // held while the request is out
    await t.refuse();
    for (let n = 0; n < 5; n++) await t.key();
    expect(t.posts).toHaveLength(1);
    const figure = t.one("pl-reverse-raised");
    expect(document.activeElement).toBe(figure);
    expect(figure.tag).toBe("span");
    expect(figure.getAttribute("tabindex")).toBe("-1");
    expect(figure.textContent).toContain("$" + usd.toFixed(2));
    // Acting anew: a look first, which sends nothing and leaves focus off the confirm button, then the confirm.
    await t.press("pl-reverse-review");
    await t.key();
    expect(t.posts).toHaveLength(1);
    expect(document.activeElement).toBe(t.one("pl-receipt"));
    await t.press("pl-reverse-confirm");
    expect(t.posts[1]).toEqual({ confirmEstimateUsd: usd });
  });

  it("the second click of a double click presses nothing, on the look or on the confirm", async () => {
    const t = await refusedAt(ROWS.awaiting, 3.4);
    await t.press("pl-reverse-confirm-pending");
    await t.refuse();
    t.one("pl-reverse-review").on.click({ detail: 2 });
    expect(byId(t.panel.el, "pl-reverse-confirm")).toHaveLength(0);
    t.one("pl-reverse-review").on.click({ detail: 1 });
    t.one("pl-reverse-confirm").on.click({ detail: 2 });
    t.one("pl-reverse-confirm").on.click({ detail: 3 });
    await flush();
    expect(t.posts).toHaveLength(1);
  });

  it("focus a person has taken to Mark reviewed on the same row stays there", async () => {
    const t = await refusedAt({ ...ROWS.awaiting, can_review: true }, 3.4);
    await t.press("pl-reverse-confirm-pending");
    t.one("pl-review").focus();
    await t.refuse();
    expect(document.activeElement).toBe(t.one("pl-review"));
  });

  it.each([["lower", 1], ["equal", 2.25], ["missing", undefined]])("a 409 with a %s figure: a held key does not send the figure again", async (_name, usd) => {
    const t = await refusedAt(ROWS.awaiting, usd);
    await t.press("pl-reverse-confirm-pending");
    await t.refuse();
    for (let n = 0; n < 5; n++) await t.key();
    expect(t.posts).toHaveLength(1);
    expect(document.activeElement).toBe(t.one("pl-receipt"));
    expect(t.one("pl-reverse-confirm-pending")).toBeDefined(); // a new press can still send the figure shown
  });

  it("focus a person has taken to another control while the request was out stays there", async () => {
    const t = await refusedAt({ ...ROWS.awaiting, can_review: true }, 3.4);
    await t.press("pl-reverse-confirm-pending");
    const elsewhere = new FocusEl("button");
    elsewhere.focus();
    await t.refuse();
    expect(document.activeElement).toBe(elsewhere);
  });
});
