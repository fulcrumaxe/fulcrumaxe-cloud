// apps/workspace/test/pipeline-envelope.test.mjs
//
// D#483 S5-e2: the Pipeline card's spend-limit line and the "Raise the limit" field an owner or admin presses open beside it (PUT
// /api/v1/envelopes/{id}). The pure half runs on checkEnvelopeAmount/waitingItemsLine/envelopeRefusalSentence; the click half uses the
// same small DOM stand-in as pipeline-child-start.test.mjs. The last block mounts pipeline-app.js itself, with the parts of the card
// other than this panel replaced by empty ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENVELOPE_REFUSALS,
  SPEND_SCOPE_WORDS,
  WEEKLY_SPEND_NOTE,
  checkEnvelopeAmount,
  createEnvelopePanel,
  envelopeRefusalSentence,
  waitingItemsLine,
} from "../apps/pipeline/pipeline-actions.js";

const app = vi.hoisted(() => ({ api: null, board: null, insight: null, def: null }));
const none = vi.hoisted(() => () => () => {});
/** An empty card section: an element, and every method the app calls on it. */
const section = vi.hoisted(() => () => new Proxy({ el: document.createElement("div"), state: {} }, { get: (t, k) => (k in t ? t[k] : () => false) }));
vi.mock("../apps/_lib/api.js", async (orig) => ({ ...(await orig()), api: (...a) => app.api(...a) }));
vi.mock("../core/cloud-live.js", async (orig) => ({ ...(await orig()), on: none(), onRefresh: none() }));
vi.mock("../apps/needs-you/needs-you-model.js", async (orig) => ({ ...(await orig()), readNeedsYouCount: async () => 0 }));
vi.mock("../apps/pipeline/pipeline-storage.js", async (orig) => ({
  ...(await orig()),
  createBoard: ({ onChange }) => (app.board.onChange = onChange, app.board),
  loadTimeline: async () => ({ transitions: [] }),
}));
vi.mock("../apps/pipeline/pipeline-insight.js", async (orig) => ({
  ...(await orig()),
  createInsightPanel: (deps) => ((app.insight = deps), section()),
  createPlan: () => section(),
}));
vi.mock("../apps/pipeline/pipeline-actions.js", async (orig) => ({
  ...(await orig()),
  createOperatorPanel: () => section(),
  createRunsPanel: () => section(),
  createFollowUpsPanel: () => section(),
  createAssistantPanel: () => ({ ...section(), el: document.createElement("div"), hold: () => () => {}, destroy() {} }),
  createApprove: () => section(),
  createInbox: () => section(),
  canApprove: () => false,
  whyNoBuildButton: () => null,
}));

describe("checkEnvelopeAmount", () => {
  it("accepts a positive dollar amount with up to two decimals", () => {
    expect(checkEnvelopeAmount("25")).toEqual({ ok: true, amount: 25 });
    expect(checkEnvelopeAmount(" 12.5 ")).toEqual({ ok: true, amount: 12.5 });
    expect(checkEnvelopeAmount("0.07")).toEqual({ ok: true, amount: 0.07 });
  });
  it("refuses text that is not a plain dollar amount", () => {
    expect(checkEnvelopeAmount("")).toMatchObject({ ok: false });
    expect(checkEnvelopeAmount("abc")).toMatchObject({ ok: false });
    expect(checkEnvelopeAmount("-5")).toMatchObject({ ok: false });
    expect(checkEnvelopeAmount("0")).toMatchObject({ ok: false, sentence: "Enter a limit above $0." });
  });
  it("refuses more than two decimals, which the card would show rounded", () => {
    expect(checkEnvelopeAmount("23.417")).toEqual({ ok: false, sentence: "Enter at most two decimals, like 12.50." });
  });
  it("refuses an amount over the route's own cap", () => {
    expect(checkEnvelopeAmount("100000000")).toMatchObject({ ok: false, sentence: "Enter a limit of $99,999,999.00 or less." });
  });
});

describe("waitingItemsLine", () => {
  it("says nothing for none waiting", () => {
    expect(waitingItemsLine(0)).toBeNull();
    expect(waitingItemsLine(undefined)).toBeNull();
  });
  it("is singular for one and plural for more", () => {
    expect(waitingItemsLine(1)).toBe("1 planned PR is waiting on this limit.");
    expect(waitingItemsLine(2)).toBe("2 planned PRs are waiting on this limit.");
  });
});

describe("envelopeRefusalSentence", () => {
  const fail = (status, code, extra) => Object.assign(new Error(code), { status, code, ...extra });
  it("counts down a 429", () => {
    expect(envelopeRefusalSentence(fail(429, "rate_limited", { retryAfter: 8 }))).toBe("You're changing things too fast. Try again in 8 seconds.");
  });
  it("names the floor from the server's minimum_usd, and falls back to the fixed sentence with none", () => {
    expect(envelopeRefusalSentence(fail(409, "envelope_below_first_run", { minimumUsd: 6.1 }))).toBe("That limit is too low to start this item. Enter at least $6.10.");
    expect(envelopeRefusalSentence(fail(409, "envelope_below_first_run"))).toBe("That limit is too low to start this item. Enter a higher one.");
  });
  it("words every other code for a limit, not for a proposal", () => {
    expect(envelopeRefusalSentence(fail(409, "over_account_budget"))).toBe(ENVELOPE_REFUSALS.over_account_budget);
    expect(envelopeRefusalSentence(fail(409, "setting_changed"))).toBe(ENVELOPE_REFUSALS.setting_changed);
    expect(envelopeRefusalSentence(fail(409, "envelope_scope"))).toBe(WEEKLY_SPEND_NOTE);
    expect(envelopeRefusalSentence(fail(403, "insufficient_role"))).toBe("Only an owner or an admin can raise a spend limit.");
    expect(envelopeRefusalSentence(fail(404, "not_found"))).not.toMatch(/proposal/);
    expect(envelopeRefusalSentence(fail(500, "server_error"))).toBe(ENVELOPE_REFUSALS.server_error);
    expect(envelopeRefusalSentence(fail(0, "offline"))).toBe(ENVELOPE_REFUSALS.offline);
  });
  it("falls back to a generic sentence for an unknown code, and never shows the code itself", () => {
    const s = envelopeRefusalSentence(fail(400, "brand_new_code"));
    expect(s).not.toMatch(/brand_new_code/);
    expect(s).toBe("That didn't work. The limit wasn't changed.");
  });
});

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.attrs = {};
    this.kids = [];
    this.on = {};
    this.className = "";
    this.hidden = false;
    this.childNodes = this.kids;
    this.style = {};
  }
  get dataset() {
    return { testid: this.attrs["data-testid"], id: this.attrs["data-id"] };
  }
  get firstChild() {
    return this.kids[0] || null;
  }
  setSelectionRange(a, b) {
    this.selectionStart = a;
    this.selectionEnd = b;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  addEventListener(t, f) {
    this.on[t] = f;
  }
  appendChild(c) {
    this.kids.push(c);
    return c;
  }
  replaceChildren(...c) {
    const held = document.activeElement;
    if (held && held !== this && this.contains(held)) document.activeElement = null;
    this.kids = this.childNodes = c;
  }
  contains(n) {
    return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n));
  }
  querySelector(sel) {
    const m = /\[data-(testid|id)="([^"]+)"\]/.exec(sel);
    if (m) return findAll(this, (e) => e.getAttribute("data-" + m[1]) === m[2])[0] || null;
    return findAll(this, (e) => "." + e.className === sel)[0] || null;
  }
  getBoundingClientRect() {
    return { top: 0 };
  }
  focus() {
    document.activeElement = this;
  }
  set textContent(v) {
    this.kids = this.childNodes = v ? [{ text: String(v) }] : [];
  }
  get textContent() {
    return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join("");
  }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id);
const flush = () => vi.advanceTimersByTimeAsync(0);

const ENVELOPE = { id: "env-1", scope: "item", version: 1, amount_usd: 17.82, spent_usd: 6.39, next_run_need_usd: 3, may_raise: true, waiting_items: 2, needed_usd: 17.82 };

describe("the Pipeline card's spend-limit line and raise field", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function make(envelope) {
    const calls = [];
    const puts = [];
    let server = envelope && { ...envelope };
    let putError = null;
    let meanwhile = () => {};
    let readsFail = false;
    let gate = null;
    const raise = (amount) => (server = { ...server, amount_usd: amount, version: server.version + 1, waiting_items: 0, needed_usd: null });
    const call = vi.fn(async (method, url, body) => {
      calls.push({ method, url });
      if (method === "PUT") {
        puts.push({ path: url, body });
        if (putError) {
          meanwhile(body.amount_usd);
          throw putError;
        }
        raise(body.amount_usd);
        return { envelope_id: "env-1", scope: server.scope, version: server.version, amount_usd: server.amount_usd };
      }
      if (readsFail) throw Object.assign(new Error("offline"), { status: 0, code: "offline" });
      const answer = { id: "item-1", envelope: server }; // what the server held when the read was asked
      if (gate) await gate;
      return answer;
    });
    return {
      panel: createEnvelopePanel({ itemId: "item-1", call }),
      calls,
      puts,
      setServer: (patch) => (server = { ...server, ...patch }),
      // `during`: what happens to the server while that failing PUT is out. `true`: the write lands and only its answer is lost.
      setPutError: (e, during) => ((putError = e), (meanwhile = during === true ? raise : during || (() => {}))),
      failReads: (on = true) => (readsFail = on),
      passReads: () => (gate = null),
      /** Reads asked from now on wait until the returned function is called. */
      holdReads: () => {
        let open;
        gate = new Promise((r) => (open = r));
        return () => ((gate = null), open());
      },
    };
  }

  /** Opens the field, types the amount and presses Save. */
  const enter = async (panel, amount) => {
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    byId(panel.el, "pl-envelope-input")[0].on.input({ target: { value: amount } });
    byId(panel.el, "pl-envelope-save")[0].on.click();
    await flush();
  };
  const text = (panel, id) => byId(panel.el, id).map((e) => e.textContent).join("");

  it("shows no line at all for an item that draws on no envelope", async () => {
    const { panel } = make(null);
    await flush();
    expect(panel.el.hidden).toBe(true);
    expect(byId(panel.el, "pl-envelope-line")).toHaveLength(0);
  });

  it("draws the limit, the used figure and the scope wording from the read, for an item-scope envelope", async () => {
    const { panel, calls } = make(ENVELOPE);
    await flush();
    expect(panel.el.hidden).toBe(false);
    expect(byId(panel.el, "pl-envelope-line")[0].textContent).toBe("Limit $17.82, used $6.39.");
    expect(byId(panel.el, "pl-envelope-scope")[0].textContent).toBe(SPEND_SCOPE_WORDS.item);
    expect(byId(panel.el, "pl-envelope-waiting")[0].textContent).toBe("2 planned PRs are waiting on this limit.");
    // Criterion 19: the figures come from the one item read already made, never an account read.
    expect(calls.some((c) => c.url.includes("/account"))).toBe(false);
  });

  it("words a batch envelope as shared with the other items approved with it", async () => {
    const { panel } = make({ ...ENVELOPE, scope: "batch" });
    await flush();
    expect(byId(panel.el, "pl-envelope-scope")[0].textContent).toBe(SPEND_SCOPE_WORDS.batch);
  });

  it("says nothing about waiting items when none are waiting", async () => {
    const { panel } = make({ ...ENVELOPE, waiting_items: 0, needed_usd: null });
    await flush();
    expect(byId(panel.el, "pl-envelope-waiting")).toHaveLength(0);
  });

  const toCome = () => byId(panelUnder.el, "pl-envelope-to-come").map((e) => e.textContent);
  let panelUnder;
  async function shown(envelope) {
    panelUnder = make(envelope).panel;
    await flush();
    return toCome();
  }

  it("says everything still to come while it is above the limit, and leaves the raise field at what the waiting items need", async () => {
    expect(await shown({ ...ENVELOPE, needed_usd: 19, to_come_usd: 41.5, account_left_usd: null })).toEqual([
      "Everything still to come, every unfinished part and follow-up included, is estimated at $41.50 in all, with what is already used. That is more than this limit: raising it to $41.50 means raising it once. It is an estimate, not money set aside.",
    ]);
    byId(panelUnder.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panelUnder.el, "pl-envelope-input")[0].attrs.value).toBe("19.00");
  });

  it("says a raise alone will not get there when the account cannot spend that much, and what will", async () => {
    const lines = await shown({ ...ENVELOPE, to_come_usd: 41.5, account_left_usd: 3 });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("A raise alone will not get there: this account can spend $3.00 more this month. Raise the monthly budget first, or wait for the next month, then raise this limit.");
  });

  it("says nothing of it once the limit covers the figure, or when there is none", async () => {
    for (const to_come_usd of [17.82, 10, null, undefined]) expect(await shown({ ...ENVELOPE, to_come_usd, account_left_usd: null }), String(to_come_usd)).toEqual([]);
  });

  it("shows the weekly limit's own words and no raise button for a weekly_autostart envelope", async () => {
    const { panel } = make({ ...ENVELOPE, scope: "weekly_autostart", may_raise: false });
    await flush();
    expect(byId(panel.el, "pl-envelope-weekly")[0].textContent).toBe(WEEKLY_SPEND_NOTE);
    expect(byId(panel.el, "pl-envelope-scope")).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-raise")).toHaveLength(0);
  });

  it("offers an owner or admin a Raise the limit button, pre-filled with the figure that releases the waiting items", async () => {
    const { panel } = make(ENVELOPE);
    await flush();
    expect(byId(panel.el, "pl-envelope-raise")).toHaveLength(1);
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")[0].attrs.value).toBe("17.82");
    // Pressing the button again closes the field without sending anything.
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(0);
  });

  it("pre-fills with the current limit when nothing is waiting (no figure would release anything)", async () => {
    const { panel } = make({ ...ENVELOPE, waiting_items: 0, needed_usd: null, amount_usd: 15 });
    await flush();
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")[0].attrs.value).toBe("15.00");
  });

  it("never offers a needed_usd at or below the current limit, even if the read sent one", async () => {
    const { panel } = make({ ...ENVELOPE, waiting_items: 1, needed_usd: 17.82, amount_usd: 17.82 });
    await flush();
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")[0].attrs.value).toBe("17.82");
  });

  it("shows a member the same figures and waiting sentence, with no button and no field", async () => {
    const { panel } = make({ ...ENVELOPE, may_raise: false });
    await flush();
    expect(byId(panel.el, "pl-envelope-line")[0].textContent).toBe("Limit $17.82, used $6.39.");
    expect(byId(panel.el, "pl-envelope-waiting")[0].textContent).toBe("2 planned PRs are waiting on this limit.");
    expect(byId(panel.el, "pl-envelope-raise")).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(0);
  });

  it("Cancel also closes the field without sending anything", async () => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    byId(panel.el, "pl-envelope-input")[0].on.input({ target: { value: "28.57" } });
    byId(panel.el, "pl-envelope-cancel")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(0);
    expect(puts).toHaveLength(0);
  });

  it("one press of Save sends exactly one PUT with { amount_usd } and nothing else, disabling Save and Raise while it is in flight", async () => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    byId(panel.el, "pl-envelope-input")[0].on.input({ target: { value: "28.57" } });
    byId(panel.el, "pl-envelope-save")[0].on.click();
    expect(byId(panel.el, "pl-envelope-save")[0].getAttribute("aria-disabled")).toBe("true");
    expect(byId(panel.el, "pl-envelope-raise")[0].getAttribute("aria-disabled")).toBe("true");
    // A second click while the request is still out (the freshly drawn, disabled button) sends no second request.
    byId(panel.el, "pl-envelope-save")[0].on.click();
    await flush();
    expect(puts).toEqual([{ path: "/api/v1/envelopes/env-1", body: { amount_usd: 28.57 } }]);
  });

  it("after a success reads the item again: the new limit, the same used figure, no waiting line and a fresh pre-fill", async () => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    await enter(panel, "28.57");
    expect(puts).toHaveLength(1);
    expect(text(panel, "pl-envelope-line")).toBe("Limit $28.57, used $6.39.");
    expect(byId(panel.el, "pl-envelope-waiting")).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-raise")[0].getAttribute("aria-disabled")).toBe("false");
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    expect(byId(panel.el, "pl-envelope-input")[0].attrs.value).toBe("28.57");
  });

  it.each([
    ["a lower amount", "7.13"],
    ["an equal amount", "17.82"],
  ])("sends nothing for %s, and names the current limit", async (_name, amount) => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    await enter(panel, amount);
    expect(puts).toHaveLength(0);
    expect(text(panel, "pl-envelope-note")).toBe("The limit is $17.82 now. Enter more than that. Nothing was changed.");
    expect(byId(panel.el, "pl-envelope-save")[0].getAttribute("aria-disabled")).toBe("false");
  });

  it("judges the amount against the limit as it is now, not as the card last drew it", async () => {
    const { panel, puts, setServer } = make(ENVELOPE);
    await flush();
    setServer({ amount_usd: 103.61, waiting_items: 0, needed_usd: null });
    await enter(panel, "28.57");
    expect(puts).toHaveLength(0);
    expect(text(panel, "pl-envelope-line")).toBe("Limit $103.61, used $6.39.");
    expect(text(panel, "pl-envelope-note")).toBe("The limit is $103.61 now. Enter more than that. Nothing was changed.");
  });

  it("sends nothing when the current limit cannot be read", async () => {
    const { panel, puts, failReads } = make(ENVELOPE);
    await flush();
    failReads();
    await enter(panel, "28.57");
    expect(puts).toHaveLength(0);
    expect(text(panel, "pl-envelope-note")).toBe("The current limit couldn't be read, so nothing was sent. Try again.");
  });

  it("shows what the server holds after a refusal", async () => {
    const { panel, setPutError, setServer } = make(ENVELOPE);
    await flush();
    // Another person's change lands between this card's check and its write.
    setPutError(Object.assign(new Error("x"), { status: 409, code: "setting_changed" }), () => setServer({ amount_usd: 21.43 }));
    await enter(panel, "28.57");
    expect(text(panel, "pl-envelope-line")).toBe("Limit $21.43, used $6.39.");
    expect(text(panel, "pl-envelope-note")).toBe(ENVELOPE_REFUSALS.setting_changed);
  });

  const lost = () => Object.assign(new Error("x"), { status: 0, code: "timeout" });

  it("after a lost reply says the raise went through when the server holds it", async () => {
    const { panel, setPutError } = make(ENVELOPE);
    await flush();
    setPutError(lost(), true);
    await enter(panel, "28.57");
    expect(text(panel, "pl-envelope-line")).toBe("Limit $28.57, used $6.39.");
    expect(text(panel, "pl-envelope-note")).toBe("The answer was lost, but the limit is now $28.57: the change went through.");
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-waiting")).toHaveLength(0);
  });

  it("after a lost reply says the raise has not gone through when the server holds the old limit", async () => {
    const { panel, setPutError } = make(ENVELOPE);
    await flush();
    setPutError(lost());
    await enter(panel, "28.57");
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $6.39.");
    expect(text(panel, "pl-envelope-note")).toBe("The answer was lost. The limit is still $17.82, so the change has not gone through.");
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(1);
  });

  const input = (panel) => byId(panel.el, "pl-envelope-input")[0];
  const press = (panel, id) => byId(panel.el, id)[0].on.click();
  const type = (panel, value) => input(panel).on.input({ target: { value } });
  const key = (panel, name, repeat = false) => input(panel).on.keydown({ key: name, repeat, preventDefault() {} });

  it("says the limit could not be read, and reads again on Try again", async () => {
    const calls = vi.fn().mockRejectedValueOnce(Object.assign(new Error("x"), { status: 503 })).mockResolvedValue({ envelope: ENVELOPE });
    const panel = createEnvelopePanel({ itemId: "item-1", call: calls });
    await flush();
    expect(panel.el.hidden).toBe(false);
    expect(text(panel, "pl-envelope-unread")).toBe("The spend limit couldn't be read.");
    press(panel, "pl-envelope-again");
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $6.39.");
    expect(byId(panel.el, "pl-envelope-unread")).toHaveLength(0);
  });

  it("keeps the figures when a later read fails", async () => {
    const { panel, failReads } = make(ENVELOPE);
    await flush();
    failReads();
    panel.refresh();
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $6.39.");
  });

  it("shows new figures on a refresh and keeps the typed amount, the focus and the caret", async () => {
    const { panel, setServer } = make(ENVELOPE);
    await flush();
    press(panel, "pl-envelope-raise");
    type(panel, "28.57");
    input(panel).focus();
    input(panel).setSelectionRange(2, 2);
    setServer({ spent_usd: 9.13 });
    panel.refresh();
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $9.13.");
    expect(input(panel).attrs.value).toBe("28.57");
    expect(document.activeElement).toBe(input(panel));
    expect(input(panel).selectionStart).toBe(2);
  });

  it("shows a limit created after the card opened", async () => {
    const calls = vi.fn().mockResolvedValueOnce({ envelope: null }).mockResolvedValue({ envelope: ENVELOPE });
    const panel = createEnvelopePanel({ itemId: "item-1", call: calls });
    await flush();
    expect(panel.el.hidden).toBe(true);
    panel.refresh();
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $6.39.");
  });

  it("does not redraw for an unchanged answer, nor start a second read while one is out", async () => {
    const { panel, calls, holdReads } = make(ENVELOPE);
    await flush();
    const line = byId(panel.el, "pl-envelope-line")[0];
    panel.refresh();
    await flush();
    expect(byId(panel.el, "pl-envelope-line")[0]).toBe(line);
    const release = holdReads();
    panel.refresh();
    panel.refresh();
    release();
    await flush();
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(3);
  });

  it("ignores a read asked before a raise that answers after it", async () => {
    const { panel, holdReads, passReads } = make(ENVELOPE);
    await flush();
    const release = holdReads();
    panel.refresh(); // holds the old limit
    passReads(); // the raise's own reads are not held
    await enter(panel, "28.57");
    release();
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $28.57, used $6.39.");
  });

  it("saves on Enter, once for a held key or a second press while sending", async () => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    press(panel, "pl-envelope-raise");
    type(panel, "28.57");
    key(panel, "a");
    key(panel, "Enter", true);
    await flush();
    expect(puts).toHaveLength(0);
    key(panel, "Enter");
    expect(byId(panel.el, "pl-envelope-save")[0].getAttribute("aria-disabled")).toBe("true");
    key(panel, "Enter");
    press(panel, "pl-envelope-save");
    await flush();
    expect(puts).toHaveLength(1);
  });

  it("leaves the field alone when Raise or Cancel is pressed while sending", async () => {
    const { panel } = make(ENVELOPE);
    await flush();
    press(panel, "pl-envelope-raise");
    type(panel, "28.57");
    press(panel, "pl-envelope-save");
    press(panel, "pl-envelope-raise");
    expect(input(panel).attrs.value).toBe("28.57");
    press(panel, "pl-envelope-cancel");
    expect(input(panel).attrs.value).toBe("28.57");
    await flush();
  });

  it("draws nothing when a read answers after the card was left", async () => {
    const { panel, holdReads, setServer } = make(ENVELOPE);
    await flush();
    setServer({ spent_usd: 9.13 });
    const release = holdReads();
    panel.refresh();
    panel.destroy();
    release();
    await flush();
    expect(text(panel, "pl-envelope-line")).toBe("Limit $17.82, used $6.39.");
  });

  it("says whether the field is open, and announces a success", async () => {
    const { panel } = make(ENVELOPE);
    await flush();
    const open = () => byId(panel.el, "pl-envelope-raise")[0].getAttribute("aria-expanded");
    expect(open()).toBe("false");
    press(panel, "pl-envelope-raise");
    expect(open()).toBe("true");
    press(panel, "pl-envelope-raise");
    await enter(panel, "28.57");
    const live = byId(panel.el, "pl-envelope-live")[0];
    expect(live.getAttribute("role")).toBe("status");
    expect(live.textContent).toBe("The limit is now $28.57.");
  });

  it("pre-fills up to the cent, never below what releases the waiting PRs", async () => {
    const { panel } = make({ ...ENVELOPE, needed_usd: 23.4112 });
    await flush();
    press(panel, "pl-envelope-raise");
    expect(input(panel).attrs.value).toBe("23.42");
  });

  it("shows one sentence per refusal code and leaves the figures as they were", async () => {
    const { panel, setPutError } = make(ENVELOPE);
    await flush();
    setPutError(Object.assign(new Error("x"), { status: 409, code: "over_account_budget" }));
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    byId(panel.el, "pl-envelope-input")[0].on.input({ target: { value: "9999999" } });
    byId(panel.el, "pl-envelope-save")[0].on.click();
    await flush();
    expect(byId(panel.el, "pl-envelope-note")[0].textContent).toBe(ENVELOPE_REFUSALS.over_account_budget);
    expect(byId(panel.el, "pl-envelope-line")[0].textContent).toBe("Limit $17.82, used $6.39.");
    // The field stays open, so the amount can be fixed and retried; Save is usable again.
    expect(byId(panel.el, "pl-envelope-input")).toHaveLength(1);
    expect(byId(panel.el, "pl-envelope-save")[0].getAttribute("aria-disabled")).toBe("false");
  });

  it("checks the amount before sending anything: a bad amount shows its sentence and costs no request", async () => {
    const { panel, puts } = make(ENVELOPE);
    await flush();
    byId(panel.el, "pl-envelope-raise")[0].on.click();
    byId(panel.el, "pl-envelope-input")[0].on.input({ target: { value: "not a number" } });
    byId(panel.el, "pl-envelope-save")[0].on.click();
    await flush();
    expect(puts).toHaveLength(0);
    expect(byId(panel.el, "pl-envelope-note")[0].textContent).toBe("Enter a limit in dollars, like 12.50.");
  });
});

describe("the open card in the app (pipeline-app.js)", () => {
  const ITEM = { id: "item-1", repo_id: "r", stage: "discussing", kind: "feature", updated_at: "1" };
  let server, signals, mounted, host;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { hidden: false, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }), addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal("window", { FULC: { register: (d) => (app.def = d) }, innerHeight: 800, addEventListener() {}, removeEventListener() {} });
    server = { ...ENVELOPE };
    signals = [];
    app.api = async (method, url, body, signal) => {
      signals.push(signal);
      return { envelope: server };
    };
    const items = new Map([[ITEM.id, ITEM]]);
    app.board = { items, getState: () => ({ status: "ready", items, repos: new Map() }), connectLive() {}, load() {}, destroy() {}, applyItem() {} };
    await import("../apps/pipeline/pipeline-app.js");
    host = new FakeEl("div");
    app.def.onOpen({ contentEl: host });
    mounted = () => byId(host, "pl-envelope-line").map((e) => e.textContent).join("");
    byId(host, "pl-card")[0].on.click();
    await flush();
  });
  afterEach(() => {
    app.def.onClose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shows the limit in the open card", () => {
    expect(mounted()).toBe("Limit $17.82, used $6.39.");
  });

  it("reads the figures again with each activity read of the open item", async () => {
    server = { ...server, spent_usd: 9.13 };
    app.insight.onData({}, ITEM.id);
    await flush();
    expect(mounted()).toBe("Limit $17.82, used $9.13.");
  });

  it("keeps a focused amount field and its text across a repaint of the card", () => {
    byId(host, "pl-envelope-raise")[0].on.click();
    const field = byId(host, "pl-envelope-input")[0];
    field.on.input({ target: { value: "28.57" } });
    field.focus();
    app.board.items.set(ITEM.id, { ...ITEM, updated_at: "2" });
    app.board.onChange();
    expect(byId(host, "pl-envelope-input")[0]).toBe(field);
    expect(document.activeElement).toBe(field);
  });

  it.each([
    ["the card is closed", () => byId(host, "pl-back")[0].on.click()],
    ["another card is opened", () => byId(host, "pl-card")[0].on.click()],
    ["the app is closed", () => app.def.onClose()],
  ])("ends the panel's read when %s", (_name, leave) => {
    const first = signals.find(Boolean);
    expect(first.aborted).toBe(false);
    leave();
    expect(first.aborted).toBe(true);
  });
});
