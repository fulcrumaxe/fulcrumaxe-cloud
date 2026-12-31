// D#37 WS-F1a: the Pipeline app. A board of the account's work items, one column
// per stage, kept current by the shell's live client. There is no drag and no
// control that moves a work item between stages by drag. The only controls are Cancel and
// Retry on a run (pipeline-actions.js, WS-F1c), the approve button for an internal item
// (pipeline-actions.js, D#483 P1) and, for a stuck item, the buttons the server lists:
// Build again, Back to discussion, Treat as a feature and Close (D#483). Text only, built with h().
//
// Registration goes through the FULC global (see the Developer app's header
// comment: an ES import of the SDK would blow the boot request budget).
import { h, mountItemRules, timeNode } from "../_lib/dom.js";
import { on, onRefresh } from "../../core/cloud-live.js";
import {
  COLUMNS,
  REVIEWER_LABELS,
  STAGE_LABELS,
  WAITING_COLUMNS,
  closedStamp,
  createBoard,
  createSearchIndex,
  groupByColumn,
  isUuid,
  itemMatchesSearch,
  loadTimeline,
  itemHeading,
  kindLabel,
  parseSearchTerms,
  priorityIndex,
  searchItemDescriptions,
  verdictFor,
} from "./pipeline-storage.js";
import { closedByText, closingAt, closingReasonAt, createAssistantPanel, createEnvelopePanel, createFollowUpsPanel, createOperatorPanel, createRunsPanel, sayLive } from "./pipeline-actions.js";
import { api, isBillingRedirect, isRateLimited } from "../_lib/api.js";
import { NEEDS_YOU_APP, createInsightPanel, createPlan, personMergeStop } from "./pipeline-insight.js";
// One source for the count: the Needs you app's own reads and row rules (D#37 C47). Nothing of them is copied here.
import { LIVE_EVENTS, entryLabel, readNeedsYouCount } from "../needs-you/needs-you-model.js";
import { approvalCheckView, approveFacts, approveView,canApprove, createApprove, createInbox, whyNoBuildButton } from "./pipeline-actions.js";
import { createRepoLoader, getAllPages } from "./pipeline-storage.js";

// the board card's priority mark -- a word for Urgent, High and Low; Normal and an unknown or missing priority show nothing.
const PRIORITY_WORDS = { urgent: "Urgent", high: "High", low: "Low" };
const priorityWord = (p) => (typeof p === "string" && Object.hasOwn(PRIORITY_WORDS, p) ? PRIORITY_WORDS[p] : null);

// ---- Board search (D#1028) ---- the "Find a work item" field above the columns, matching on title and number
// (pipeline-storage.js's own term parsing and per-item haystack); no request leaves the browser for it. The match
// count is its own line below the field, never the board's own role="status" line (pipeline-app.js:293), which
// keeps saying "Loading…", the error, "No work items yet." or boardNote exactly as it always has.
export const SEARCH_FIELD_LABEL = "Find a work item";
export const SEARCH_CLEAR_LABEL = "Clear";
/** "1 work item matches.", "<n> work items match." or "No work items match.". */
export const searchCountSentence = (n) => (n === 0 ? "No work items match." : n === 1 ? "1 work item matches." : n + " work items match.");
// D#1028 description-match: appended to the count line (never replacing it) while the description read for the
// current text is out, or once it has failed. A later keystroke that succeeds clears whichever is showing.
export const SEARCH_DESCRIPTIONS_LOADING_SENTENCE = "Searching descriptions...";
export const SEARCH_DESCRIPTIONS_FAILED_SENTENCE = "Descriptions couldn't be searched.";
const SEARCH_DESCRIPTIONS_DEBOUNCE_MS = 250;

// ---- Account notices (FU-562, D#845) ---- kept in this file, not a file of its own, because the boot budget allows an app five files.
// The account notices in the Pipeline Inbox. The server keeps a notice as a kind and at most one id (never text), so every sentence a person reads
// is worded here, by kind. A kind this app does not know reads as a plain "something changed" notice and still dismisses.
//
// Rules this file keeps:
//  - The list is the caller's own and never shows null or undefined: a failed read shows nothing (the proposals below it are the Inbox's own business), never a half-drawn row.
//  - A link is never taken from the server's notice. The one action a notice can have is "Update billing address", which asks the billing portal route for a URL; that URL is
//    followed only when it is on Stripe's billing portal host or this app's own origin (isBillingRedirect, the same check the Billing app uses). Anything else is not followed.
//  - Dismiss sends one POST, takes the row off at once on success (or when the server says it is already gone) and keeps it, with a sentence, when the call fails.
const NOTICES_LIST = "/api/v1/account/notices";
const NOTICES_PORTAL = "/api/v1/billing/portal-session";
const NOTICES_BACK_PATH = "/";

/** What each known kind says, and the one action it may carry. */
const NOTICE_WORDS = {
  "billing.engines_over_paid": {
    title: "You are paying for more engines than are running",
    text: "Your subscription includes more engines than you have live. Open Billing to check the engine count and lower it if you do not need them.",
    action: null,
  },
  "billing.tax_location_needed": {
    title: "Your billing address needs an update",
    text: "Stripe turned off automatic tax on your subscription because it cannot use your billing address. Your next invoice goes out without tax until you update the address.",
    action: "portal",
  },
  "machine.linked": {
    title: "A machine was linked to your account",
    text: "A new machine joined your account. If you did not link it, open Machines and remove it.",
    action: null,
  },
};
const UNKNOWN = { title: "There is a notice on your account", text: "Something on your account changed.", action: null };
const ACTION_LABEL = { portal: "Update billing address" };

const NOTICE_SENTENCES = {
  dismissFailed: "That notice couldn't be dismissed. Try again.",
  portalOwner: "Only the account owner can open billing.",
  portalNone: "This account has no billing account yet.",
  portalFailed: "The billing page couldn't be opened. Try again.",
  rate: "Too many requests. Try again in a moment.",
  dismissed: "Notice dismissed.",
};

/** How a notice reads: its words and action by kind; an unknown kind reads as the plain notice. */
function noticeView(n) {
  const w = Object.prototype.hasOwnProperty.call(NOTICE_WORDS, n && n.kind) ? NOTICE_WORDS[n.kind] : UNKNOWN;
  return { id: n.id, title: w.title, text: w.text, action: w.action, created_at: n.created_at };
}

/** True for a notice row the server could have written: an id and a kind, nothing else is trusted. */
function usable(n) {
  return n && typeof n === "object" && typeof n.id === "string" && n.id !== "" && typeof n.kind === "string";
}

function createNotices({ call = api, origin = () => window.location.origin, go = (url) => window.location.assign(url) } = {}) {
  const live = h("p", { class: "pl-sr", role: "status", "aria-live": "polite", "data-testid": "pl-notices-live" });
  const list = h("ul", { class: "pl-notices-list", "data-testid": "pl-notices-list" });
  const root = h("section", { class: "pl-notices", "aria-labelledby": "pl-notices-h", "data-testid": "pl-notices", hidden: true }, h("h3", { class: "pl-panel-title", id: "pl-notices-h" }, "Account notices"), list, live);
  let rows = [];
  const rowNote = new Map(); // notice id -> the sentence under its buttons
  const busy = new Set(); // notice ids with a request out
  let seq = 0;
  let destroyed = false;
  let ac = null;

  function paint(focusId) {
    root.hidden = rows.length === 0;
    list.replaceChildren(
      ...rows.map((n) => {
        const v = noticeView(n);
        const sending = busy.has(n.id);
        const note = rowNote.get(n.id);
        return h(
          "li",
          { class: "pl-notice", "data-testid": "pl-notice", "data-kind": n.kind },
          h("p", { class: "pl-notice-title", "data-testid": "pl-notice-title" }, v.title),
          h("p", { class: "pl-notice-text", "data-testid": "pl-notice-text" }, v.text),
          h(
            "div",
            { class: "pl-inbox-actions" },
            v.action ? h("button", { type: "button", class: "pl-btn", "data-testid": "pl-notice-action", "aria-disabled": sending ? "true" : "false", onClick: () => !sending && act(n, v.action) }, ACTION_LABEL[v.action]) : null,
            h("button", { type: "button", class: "pl-btn", "data-testid": "pl-notice-dismiss", "data-focus": n.id, "aria-disabled": sending ? "true" : "false", onClick: () => !sending && dismiss(n) }, "Dismiss")
          ),
          note ? h("p", { class: "pl-inbox-sentence", role: "alert", "data-testid": "pl-notice-note" }, note) : null
        );
      })
    );
    if (focusId) {
      const el = list.querySelector('[data-focus="' + focusId + '"]') || root.querySelector("h3");
      if (el) {
        if (!el.hasAttribute("tabindex") && el.tagName === "H3") el.setAttribute("tabindex", "-1");
        el.focus();
      }
    }
  }

  async function load() {
    const mine = ++seq;
    if (ac) ac.abort();
    ac = new AbortController();
    try {
      const res = await call("GET", NOTICES_LIST, undefined, ac.signal);
      if (destroyed || mine !== seq) return;
      const next = res && Array.isArray(res.notices) ? res.notices.filter(usable) : [];
      // A person mid-dismiss keeps their row: the read that raced it must not bring a dismissed notice back.
      rows = next.filter((n) => !busy.has(n.id) || rows.some((r) => r.id === n.id));
      for (const id of [...rowNote.keys()]) if (!rows.some((r) => r.id === id)) rowNote.delete(id);
      paint();
    } catch (e) {
      if (destroyed || mine !== seq || (e && e.name === "AbortError")) return;
      // A failed read leaves what was showing as it was; before the first read that is nothing.
    }
  }

  async function dismiss(n) {
    busy.add(n.id);
    rowNote.delete(n.id);
    paint(n.id);
    let ok = false;
    let gone = false;
    try {
      await call("POST", NOTICES_LIST + "/" + encodeURIComponent(n.id) + "/dismiss", undefined);
      ok = true;
    } catch (e) {
      if (e && e.status === 404) gone = true;
      else rowNote.set(n.id, isRateLimited(e) ? NOTICE_SENTENCES.rate : NOTICE_SENTENCES.dismissFailed);
    }
    busy.delete(n.id);
    if (destroyed) return;
    if (ok || gone) {
      const at = rows.findIndex((r) => r.id === n.id);
      rows = rows.filter((r) => r.id !== n.id);
      rowNote.delete(n.id);
      const next = rows[Math.min(at, rows.length - 1)];
      paint(next ? next.id : "heading");
      if (ok) sayLive(live, NOTICE_SENTENCES.dismissed);
    } else {
      paint(n.id);
    }
  }

  async function act(n, action) {
    if (action !== "portal") return;
    busy.add(n.id);
    rowNote.delete(n.id);
    paint(n.id);
    try {
      const res = await call("POST", NOTICES_PORTAL, { return_path: NOTICES_BACK_PATH });
      const url = res && res.url;
      if (isBillingRedirect(url, origin())) {
        go(new URL(url).href);
      } else {
        rowNote.set(n.id, NOTICE_SENTENCES.portalFailed);
      }
    } catch (e) {
      rowNote.set(n.id, isRateLimited(e) ? NOTICE_SENTENCES.rate : e && e.status === 403 ? NOTICE_SENTENCES.portalOwner : e && e.status === 409 ? NOTICE_SENTENCES.portalNone : NOTICE_SENTENCES.portalFailed);
    }
    busy.delete(n.id);
    if (!destroyed) paint(n.id);
  }

  return {
    el: root,
    load,
    destroy() {
      destroyed = true;
      if (ac) ac.abort();
    },
  };
}

const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") {
  throw new Error("Pipeline app: the FULC SDK global is missing");
}

let current = null;

function teardown() {
  if (current) {
    current.destroy();
    current = null;
  }
}

function mountApp(contentEl, launchArg) {
  let boardNote = ""; // a sentence for the status line that the board's own state does not give (the work item asked for is not there)
  let openId = null; // the card whose detail is showing
  let openItem = null; // its last known data, kept if a re-load leaves it out
  // D#1023: a successful move sets this; the next paint() consumes it to repaint the open item's detail even though a
  // move changes neither its updated_at, its stage nor its priority (only its queue position among other cards).
  let forceDetailRepaint = false;
  let history = null; // { status: "loading" | "ready" | "error", data }
  let historyAc = null;
  let runs = null; // the open detail's Runs panel (pipeline-actions.js)
  let followUps = null; // the open detail's Follow-ups list (pipeline-actions.js)
  let assistant = null; // the open detail's assistant panel (pipeline-actions.js, D#597 CC-6a-2)
  let envelopePanel = null; // the open detail's spend-limit line and raise field (pipeline-actions.js, D#483 S5-e2)
  let activity = null; // the open item's last activity read: the action buttons are drawn from its `actions`
  // What the pipeline is doing for the open item (pipeline-insight.js). Every answer also feeds the action buttons.
  const insight = createInsightPanel({
    call: api,
    onOpenItem: (id) => select(id),
    onData: (data, id) => {
      if (id === openId) {
        const facts = () => JSON.stringify(approveFacts(openItem, activity));
        const before = facts();
        activity = data;
        syncOperator();
        if (facts() !== before) syncApprove(); // only on a change: redrawing on every read would lose the focus held on the button
        if (envelopePanel) envelopePanel.refresh(); // new spend, or a limit that approving created, shows without reopening the card
      }
    },
    // A successful priority save: the item itself is re-read onto the board, so its chip and queue position follow with
    // no reload. Any other failure re-reads the whole list, so the true order is shown; a refusal (403) re-reads nothing.
    onPrioritySaved: (id) => board.applyItem(id),
    // A successful move can change another card's position too (Move down patches the card below), so the whole list
    // is re-read, through the board's own coalescing trigger rather than a direct load per press. The repaint this
    // forces on the open item's pane does not wait for a stage or priority change: a move touches neither.
    onPriorityMoved: () => {
      board.markOrderStale(); // the buttons stay unavailable until this re-read, or a later one, has been applied
      forceDetailRepaint = true;
      return board.trigger();
    },
    // A refused or lost request may still have changed the order.
    onPriorityRefusal: () => {
      board.markOrderStale();
      return board.load();
    },
  });
  // Build again, Back to discussion, Treat as a feature and Close (pipeline-actions.js). Which ones show comes from the server.
  const operator = createOperatorPanel({
    call: api,
    onDone: (id, action) => {
      // Close ends the work: there is nothing left to watch in the detail, so once the board has the card in its new column
      // the detail closes (as Back does) and the card is shown there, briefly highlighted. The other actions start a run the
      // person follows in the detail, so they stay open.
      if (action === "close" && id === openId) {
        Promise.resolve(board.applyItem(id)).then(() => {
          if (openId !== id) return;
          close();
          showMoved(id);
        });
        return;
      }
      board.applyItem(id);
      if (id === openId) insight.refresh();
    },
    onSpecChanged: (id) => readAgain(id),
  });

  const readAgain = (id) => id === openId && insight.refresh(); // a press refused because the Spec moved
  const approver = createApprove({ onChange: () => paintDetail(), shownData: (item) => (item.id === openId ? activity : null), onSpecChanged: readAgain }); // "Approve and start" for the open card
  const board = createBoard({ onChange: () => keepScroll(paint) });
  const status = h("p", { class: "pl-status", role: "status", "data-testid": "pl-status" });
  const columns = h("div", { class: "pl-columns", "data-testid": "pl-columns" });

  // D#1028: the board search. `searchIndex` caches each item's haystack by id (pipeline-storage.js), rebuilt only
  // when that item is a new object -- a keystroke that only re-filters never rebuilds one it already has.
  const searchIndex = createSearchIndex();
  let searchText = "";
  // D#1028 description-match: the description half of the board search. `descState.forText` is the text the
  // answer (or the request now out) is for; paint() only reads it once it equals the field's current text, so a
  // keystroke typed during the debounce or the read never shows a stale sentence or a stale id. `descSeq` discards
  // an answer a newer request has overtaken, the same shape loadList's own `seq !== listSeq` guard uses (criterion
  // 11) -- not a second mechanism, just the same one for this read.
  let descTimer = null;
  let descAc = null;
  let descSeq = 0;
  let descState = { status: "idle", forText: "" }; // "idle" | "loading" | "ready" | "failed"; ids set only once ready
  async function runDescriptionSearch(text) {
    if (descAc) descAc.abort();
    const ac = (descAc = new AbortController());
    const mine = ++descSeq;
    descState = { status: "loading", forText: text };
    paint();
    try {
      const ids = await searchItemDescriptions(text, { get: api, signal: ac.signal });
      if (mine !== descSeq) return; // overtaken by a newer request: changes nothing (criterion 11)
      descState = { status: "ready", forText: text, ids };
    } catch {
      if (mine !== descSeq || ac.signal.aborted) return;
      descState = { status: "failed", forText: text };
    }
    paint();
  }
  function scheduleDescriptionSearch() {
    clearTimeout(descTimer);
    descTimer = null;
    const text = searchText;
    if (parseSearchTerms(text).length === 0) {
      if (descAc) descAc.abort();
      descAc = null;
      descSeq++;
      descState = { status: "idle", forText: "" };
      return;
    }
    descTimer = setTimeout(() => runDescriptionSearch(text), SEARCH_DESCRIPTIONS_DEBOUNCE_MS);
  }
  const searchInputId = "pl-search-input";
  const searchInput = h("input", {
    type: "search",
    id: searchInputId,
    class: "pl-search-input",
    "data-testid": "pl-search-input",
    placeholder: SEARCH_FIELD_LABEL,
    onInput: (e) => {
      searchText = e.target.value;
      paint();
      scheduleDescriptionSearch();
    },
  });
  const searchClear = h(
    "button",
    {
      type: "button",
      class: "pl-btn pl-search-clear",
      "data-testid": "pl-search-clear",
      onClick: () => {
        searchText = "";
        searchInput.value = "";
        paint();
        scheduleDescriptionSearch();
        searchInput.focus();
      },
    },
    SEARCH_CLEAR_LABEL
  );
  const searchRow = h("div", { class: "pl-search-row", "data-testid": "pl-search-row" }, h("label", { for: searchInputId, class: "pl-search-label" }, SEARCH_FIELD_LABEL), searchInput, searchClear);
  const searchCount = h("p", { class: "pl-search-count", role: "status", "aria-live": "polite", "data-testid": "pl-search-count" });
  searchCount.hidden = true;
  const detail = h("aside", { class: "pl-detail", "aria-label": "Work item detail", "data-testid": "pl-detail", hidden: true });
  // "Needs you (N)": one button that opens the Needs you window. It is drawn only while that app is registered (as the per-card link is), and its
  // number is read at most once every 10 s, only while this window is open and the page is visible. No Needs you row is ever drawn on the board.
  const nyRegistered = () => !!(window.FULCWM && window.FULCApps && window.FULCApps.get(NEEDS_YOU_APP));
  const nyButton = h("button", { type: "button", class: "pl-btn pl-needs-you", "data-testid": "pl-needs-you", onClick: () => window.FULCWM && window.FULCWM.open(NEEDS_YOU_APP) }, entryLabel(null));
  nyButton.hidden = !nyRegistered();
  const nyAc = new AbortController();
  let nyCount = null;
  let nyAt = 0;
  let nyTimer = null;
  let nyBusy = false;
  async function nyRead() {
    if (nyAc.signal.aborted || nyBusy || document.hidden) return;
    const wait = nyAt + 10000 - Date.now();
    if (wait > 0) {
      if (!nyTimer) nyTimer = setTimeout(() => ((nyTimer = null), nyRead()), wait);
      return;
    }
    nyBusy = true;
    nyAt = Date.now();
    try {
      nyCount = await readNeedsYouCount(api, nyAc.signal);
    } catch {
      // fx-swallow-ok: a failed read leaves the button with no number; the board shows no error for it
      nyCount = null;
    }
    nyBusy = false;
    if (nyAc.signal.aborted) return;
    nyButton.textContent = entryLabel(nyCount);
    nyButton.hidden = !nyRegistered();
  }
  const nyOffs = [onRefresh(nyRead), ...LIVE_EVENTS.map((t) => on(t, nyRead))];
  document.addEventListener("visibilitychange", nyRead);
  const root = h(
    "div",
    { class: "pl-app", "data-testid": "pl-app" },
    h("div", { class: "pl-board" }, h("div", { class: "pl-head" }, h("h2", { class: "pl-title" }, "Pipeline"), nyButton), searchRow, searchCount, status, columns),
    detail
  );
  contentEl.replaceChildren(root);

  // A redraw replaces the children of the board and the detail, which shortens them for a moment and makes the browser
  // clamp their scroll back toward the top. The board re-reads itself on a timer (the fallback for a missed live event),
  // so a person reading further down must not be moved: the two scrolled boxes are saved and put back after the redraw.
  // In the detail a box above the reader can also come out taller or shorter (another hint, a line more or less), so there
  // the part at the top of the view is held in place as well, not only the scroll figure.
  const scrolled = [root.firstChild, detail];
  const partKey = (el) => el.dataset.testid || el.className || el.tagName;
  const offsetIn = (box, el) => el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  function keepScroll(fn) {
    const saved = scrolled.map((n) => [n, n.scrollTop, n.scrollLeft]);
    const id = openId;
    const read = detail.scrollTop > 0 ? [...detail.children].find((c) => c.getBoundingClientRect().bottom > detail.getBoundingClientRect().top + 1) : null;
    const held = read ? { key: partKey(read), offset: offsetIn(detail, read) } : null;
    fn();
    for (const [n, top, left] of saved) {
      if (n.scrollTop !== top) n.scrollTop = top;
      if (n.scrollLeft !== left) n.scrollLeft = left;
    }
    const again = held && openId === id ? [...detail.children].find((c) => partKey(c) === held.key) : null;
    if (again) detail.scrollTop += offsetIn(detail, again) - held.offset;
  }

  function card(item, repos) {
    const { repo, number, title, kind } = itemHeading(item, repos);
    const verdict = verdictFor(item.stage);
    const stamp = closedStamp(item);
    return h(
      "li",
      null,
      h(
        "button",
        { type: "button", class: "pl-card", "data-testid": "pl-card", "data-id": item.id, onClick: () => open(item) },
        h("span", { class: "pl-card-head", "data-testid": "pl-card-head" }, repo ? [h("bdi", null, repo), number ? " " : null] : null, number),
        // The title is a GitHub issue's: untrusted text, set as text by h() and nothing else.
        h("span", { class: "pl-card-title", "data-testid": "pl-card-title" }, h("bdi", null, title)),
        h(
          "span",
          { class: "pl-card-meta" },
          h("span", { class: "pl-tag pl-kind", "data-testid": "pl-kind" }, kind),
          priorityWord(item.priority) ? h("span", { class: "pl-tag pl-tag-priority", "data-testid": "pl-priority-chip", "aria-label": "Priority: " + priorityWord(item.priority) }, priorityWord(item.priority)) : null,
          item.provenance === "external" ? h("span", { class: "pl-tag" }, "External") : null,
          // D#600 CX-9b: the item's running run has its context window filling up (the server sends the percent only from the warning level). Words and a number, not colour.
          Number.isInteger(item.context_pct) && item.context_pct >= 0 && item.context_pct <= 100
            ? h("span", { class: "pl-tag pl-ctx", "data-testid": "pl-ctx-chip", title: "The context window of this item's running run is " + item.context_pct + "% full" }, "Context " + item.context_pct + "%")
            : null,
          item.stage === "closed"
            ? h("span", { class: "pl-tag pl-tag-done", "data-testid": "pl-closed" }, stamp ? ["Closed ", timeNode(stamp, true)] : "Closed")
            : item.stage === "merged" || item.stage === "closed_unmerged"
              ? h("span", { class: "pl-tag pl-tag-done" }, STAGE_LABELS[item.stage])
              : null
        ),
        verdict ? h("span", { class: "pl-verdict", "data-testid": "pl-verdict" }, verdict) : null,
        runs && runs.itemId === item.id && runs.label() ? h("span", { class: "pl-verdict", "data-testid": "pl-pending" }, runs.label()) : null
      )
    );
  }

  /**
   * D#1023: which cards the open item's Move up / Move down buttons would now swap with, read straight from `list`
   * -- the column paint() has already sorted -- rather than re-derived inside the item pane. Either id is null at
   * the end of `item`'s priority band (that end's button is unavailable); both are null when `item` is not in it.
   * D#1028: `filtered` is never read from a filtered grouping -- `list` here is always the board's own unfiltered
   * one -- it only says whether the field holds text, so the buttons carry MOVE_FILTERED_SENTENCE while it does.
   */
  function moveNeighborsFor(list, item, filtered) {
    const idx = list.findIndex((i) => i.id === item.id);
    if (idx === -1) return { prevId: null, nextId: null };
    const band = priorityIndex(item.priority);
    const prev = idx > 0 ? list[idx - 1] : null;
    const next = idx < list.length - 1 ? list[idx + 1] : null;
    return {
      prevId: prev && priorityIndex(prev.priority) === band ? prev.id : null,
      nextId: next && priorityIndex(next.priority) === band ? next.id : null,
      ...(board.getState().orderStale ? { stale: true } : {}),
      ...(filtered ? { filtered: true } : {}),
    };
  }

  function paint() {
    const st = board.getState();
    const focusId = contentEl.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.id : null;
    const terms = parseSearchTerms(searchText);
    const searching = terms.length > 0;
    const allItems = [...st.items.values()];
    searchIndex.prune(st.items);
    // D#1028 description-match: a card also matches once the description read for this exact text has come back
    // and named it (`descState.forText === searchText`) -- never a stale answer still for an earlier text.
    const descIds = searching && descState.forText === searchText && descState.status === "ready" ? descState.ids : null;
    const matched = searching ? allItems.filter((item) => itemMatchesSearch(searchIndex.haystackFor(item), terms) || (descIds && descIds.has(item.id))) : allItems;
    status.textContent =
      st.status === "loading" ? "Loading work items…"
      : st.status === "error" ? "Work items aren't available right now."
      : !searching && st.items.size === 0 ? "No work items yet."
      : boardNote;
    status.dataset.state = st.status;
    searchCount.hidden = !searching;
    const descSuffix =
      !searching || descState.forText !== searchText ? ""
      : descState.status === "loading" ? " " + SEARCH_DESCRIPTIONS_LOADING_SENTENCE
      : descState.status === "failed" ? " " + SEARCH_DESCRIPTIONS_FAILED_SENTENCE
      : "";
    searchCount.textContent = searching ? searchCountSentence(matched.length) + descSuffix : "";
    const groups = groupByColumn(matched);
    // D#1028: the open item's move neighbours are read from the board's own unfiltered grouping, never the
    // filtered one above -- a search must not change which cards a move would swap with.
    const allGroups = searching ? groupByColumn(allItems) : groups;
    columns.replaceChildren(
      ...(st.status === "error" ? [] : COLUMNS.map((col) =>
        h(
          "section",
          { class: "pl-col", "data-testid": "pl-col-" + col.id, "aria-labelledby": "pl-h-" + col.id },
          h("h3", { class: "pl-col-head", id: "pl-h-" + col.id }, col.label, " ", h("span", { class: "pl-count", "data-testid": "pl-count" }, String(groups[col.id].length))),
          h("ul", { class: "pl-list" }, groups[col.id].map((item) => card(item, st.repos)))
        )
      ))
    );
    if (focusId) {
      const el = columns.querySelector('[data-id="' + focusId + '"]');
      if (el) el.focus();
    }
    // D#1023: a successful move sets this (onPriorityMoved above); consumed here, once, however this paint() was
    // reached -- even one the open item's own change did not cause.
    const forceOpenRepaint = forceDetailRepaint;
    forceDetailRepaint = false;
    // An open detail stays open; it is redrawn only when its item changed -- including one a search has taken off
    // the board (D#1028 criterion 9): its pane stays open, showing the same item.
    if (openId) {
      const fresh = st.items.get(openId);
      // Read every paint(), not only on the gated redraw below: another card's move can change these without
      // openItem's own updated_at, stage or priority changing at all.
      insight.setMoveNeighbors(fresh && WAITING_COLUMNS.has(fresh.stage) ? moveNeighborsFor(allGroups[fresh.stage], fresh, searching) : null);
      // A priority can change without a new updated_at, so it is compared too; a move changes neither, which is what forceOpenRepaint is for.
      if (fresh && (forceOpenRepaint || fresh.updated_at !== openItem.updated_at || fresh.stage !== openItem.stage || fresh.priority !== openItem.priority)) {
        const moved = fresh.stage !== openItem.stage;
        openItem = fresh;
        keepScroll(paintDetail);
        // The Priority choice follows the item at once. After this redraw, not inside it: its line comes or goes above the
        // History, and keepScroll() would put the old scroll position back and move what the reader is looking at.
        queueMicrotask(() => openId === fresh.id && insight.setItem(openItem));
        // The buttons follow the stage: read what may be done now rather than wait for the timer.
        if (moved) insight.refresh();
      }
    }
    // D#1028: a keystroke changes the search count's own visibility and so the detail's top (fitDetail() below),
    // without touching the open item's data -- this runs on every paint(), unlike the gated redraw above.
    fitDetail();
    settle();
  }

  // The detail scrolls inside its window. On a phone the window can be taller than what is actually visible (the
  // browser's own bars, the on-screen keyboard), so its bottom would sit off screen and the last rows could not be
  // reached. Cap its height to the visible part of the screen below its own top edge.
  //
  // D#1028: at a phone width (the CSS breakpoint also used for .pl-columns/.pl-detail, pipeline-app.css) the
  // detail is full width and would otherwise cover the search row and count sitting above the columns; its top
  // is pushed down to clear whichever of the two is now lower, so the field and Clear stay reachable while an
  // item's detail is open. At a wider width the detail is a narrow strip the search bar never reaches under
  // (confirmed by the desktop and tablet e2e runs), so its top stays the CSS default of 0.
  function fitDetail() {
    if (detail.hidden) return;
    const narrow = root.clientWidth <= 640;
    const barBottom = Math.max(searchRow.getBoundingClientRect().bottom, searchCount.hidden ? 0 : searchCount.getBoundingClientRect().bottom);
    detail.style.top = narrow ? Math.max(0, barBottom - root.getBoundingClientRect().top) + "px" : "0";
    const vv = window.visualViewport;
    const visible = Math.min(window.innerHeight || Infinity, vv && vv.height ? vv.height : Infinity);
    const room = Number.isFinite(visible) ? Math.floor(visible - detail.getBoundingClientRect().top) : 0;
    detail.style.maxHeight = room >= 160 ? room + "px" : "";
  }
  const onViewportChange = () => fitDetail();
  window.addEventListener("resize", onViewportChange);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", onViewportChange);

  // The approve button lives in a slot of its own, so a change of "a run is live" redraws it WITHOUT rebuilding the Runs
  // section beside it (a rebuild there would lose the keyboard focus a person holds on a run's control).
  // D#600 CX-9b: this item's context rules (apps/_lib/dom.js).
  const ctxSlot = h("div", { "data-testid": "pl-context-slot" });
  let ctxPanel = null;
  function mountCtx(item) {
    if (ctxPanel) ctxPanel.destroy();
    const ok = item && /^[0-9a-f-]{36}$/i.test(item.id) && /^[0-9a-f-]{36}$/i.test(item.repo_id || "");
    ctxPanel = ok ? mountItemRules(ctxSlot, { repoId: item.repo_id, itemId: item.id }) : null;
    if (!ok) ctxSlot.replaceChildren();
  }
  const approveSlot = h("div", { "data-testid": "pl-approve-slot" });
  function syncApprove() {
    const live = !!runs && runs.hasLive();
    const stop = personMergeStop(activity);
    const gateNote = stop === null ? null : stop.note;
    const { blocked, why, split, check } = approveFacts(openItem, activity);
    if (openItem) approver.effective(openItem, live, gateNote, split); // a "Started" counts only while a run is live (bug 136); the live flag is read here even while the button is hidden
    // Runner runs waiting for this person's go-ahead also make the button show: it approves them (a pending run counts as live, so canApprove alone hid it).
    const waiting = !!runs && (runs.approvableCount() > 0 || (approver.forRuns && approver.state.itemId === (openItem && openItem.id)));
    const offered = !!openItem && (waiting || (!blocked && canApprove(openItem, live)));
    const reason = offered ? null : blocked && !live ? why : whyNoBuildButton(openItem, live);
    // Who checks what after the merge stands above the button, so it is read before anything is spent.
    // dom-insert-ok: approvalCheckView and approveView always return an element
    approveSlot.replaceChildren(...(offered ? [...(check ? [approvalCheckView(check)] : []), approveView(openItem, approver, live, waiting ? runs : null, gateNote, split)] : reason ? [h("p", { class: "pl-muted", "data-testid": "pl-approve-why" }, reason)] : []));
  }

  // The action buttons live in a slot of their own, like the approve button, so a redraw of the Runs section beside it
  // does not rebuild them (and a held focus stays).
  function syncOperator() {
    operator.show(openItem, openItem && activity);
  }

  function paintDetail() {
    if (!openItem) {
      detail.hidden = true;
      detail.replaceChildren();
      return;
    }
    const { repo, number, title } = itemHeading(openItem, board.getState().repos);
    const stamp = closedStamp(openItem);
    const hadFocus = detail.contains(document.activeElement) && document.activeElement.dataset.testid === "pl-back";
    let body;
    if (!history || history.status === "loading") body = h("p", { class: "pl-muted" }, "Loading history…");
    else if (history.status === "error") body = h("p", { class: "pl-muted", role: "status", "data-testid": "pl-history-error" }, "History isn't available right now.");
    else {
      const rows = Array.isArray(history.data.transitions) ? history.data.transitions : [];
      body = h(
        "ol",
        { class: "pl-history", "data-testid": "pl-history" },
        rows.map((t) => {
          // D#1013: a closed transition's reason, read from the activity's `closings` by the shared `at` (same work_item_transitions row); a reopen leaves the row and its reason as they are.
          const reason = t.to_stage === "closed" ? closingReasonAt(activity, t.at) : null;
          return h(
            "li",
            { "data-testid": "pl-history-row" },
            h("span", { class: "pl-history-stage" }, STAGE_LABELS[t.to_stage] || "Another stage"),
            " ",
            timeNode(t.at, true),
            REVIEWER_LABELS[t.reviewer] ? h("span", { class: "pl-reviewer" }, REVIEWER_LABELS[t.reviewer]) : null,
            // Text only: the reason is a person's own words, never markup and never a link.
            reason ? h("p", { class: "pl-history-reason", "data-testid": "pl-history-reason" }, reason) : null
          );
        }),
        history.data.truncated ? h("li", { class: "pl-muted" }, "Older history isn't shown.") : null
      );
    }
    // D#1013: the closing whose transition `at` is the item's own closed time, next to "Closed <time>" -- not every move to
    // closed writes one (a superseded request, a withdrawn approval), so the newest closing in the list is not always the
    // right one once the item has been reopened and closed again a different way. Absent for merged and closed_unmerged too.
    const closing = stamp ? closingAt(activity, stamp) : null;
    syncApprove();
    const ctxHeld = ctxSlot.contains(document.activeElement) ? document.activeElement : null; // a repaint must not lose a focus held in the rules
    const insightHeld = insight.el.contains(document.activeElement) ? document.activeElement : null; // e.g. a move button, redrawn under the finger that pressed it
    const restoreAssistant = assistant ? assistant.hold() : null; // the panel is moved by this redraw: keep its focus, caret and scroll
    const restoreEnvelope = envelopePanel ? envelopePanel.hold() : null; // moved by this redraw too: keep a focused amount field
    detail.replaceChildren(
      h("button", { type: "button", class: "pl-back", "data-testid": "pl-back", onClick: close }, "← Back"),
      h("h2", { class: "pl-detail-title", "data-testid": "pl-detail-title" }, repo ? [h("bdi", null, repo), number ? " " : null] : null, number),
      h("p", { class: "pl-detail-name", "data-testid": "pl-detail-name" }, h("bdi", null, title)),
      h(
        "p",
        { class: "pl-detail-meta" },
        stamp
          ? h("span", { "data-testid": "pl-detail-closed" }, "Closed ", timeNode(stamp, true))
          : STAGE_LABELS[openItem.stage] || "Another stage",
        " · ",
        kindLabel(openItem.kind),
        openItem.provenance === "external" ? " · External" : ""
      ),
      // A follow-up's home is the discussion of the item it came from: the button opens that item's card here in the app.
      ...(isUuid(openItem.follow_up_of)
        ? [
            h(
              "p",
              { class: "pl-muted", "data-testid": "pl-follow-up-of" },
              "Follow-up of ",
              h("button", { type: "button", class: "pl-btn", "data-testid": "pl-follow-up-of-open", onClick: () => select(openItem.follow_up_of) }, Number.isInteger(openItem.discussion_number) ? "discussion " + openItem.discussion_number : "another item")
            ),
          ]
        : []),
      // D#1013: no element at all with no reason -- not an empty line, not "none" -- and no line at all for an item with no closing (merged, closed_unmerged).
      ...(closing
        ? [
            h("p", { class: "pl-closed-by", "data-testid": "pl-detail-closed-by" }, closedByText(closing)),
            ...(closing.reason ? [h("p", { class: "pl-close-reason", "data-testid": "pl-detail-close-reason" }, closing.reason)] : []),
          ]
        : []),
      ...(verdictFor(openItem.stage) ? [h("p", { class: "pl-verdict" }, verdictFor(openItem.stage))] : []),
      // dom-insert-ok: createEnvelopePanel (pipeline-actions.js) always returns a panel with its el set
      ...(envelopePanel ? [envelopePanel.el] : []),
      // dom-insert-ok: createInsightPanel (pipeline-insight.js) always returns a panel with its el set
      insight.el,
      approveSlot,
      // dom-insert-ok: createOperatorPanel (pipeline-actions.js) always returns a panel with its el set
      operator.el,
      // dom-insert-ok: createRunsPanel (pipeline-actions.js) always returns a panel with its el set
      ...(runs ? [runs.el] : []),
      // dom-insert-ok: createFollowUpsPanel (pipeline-actions.js) always returns a panel with its el set
      ...(followUps ? [followUps.el] : []),
      // dom-insert-ok: createAssistantPanel (pipeline-actions.js) always returns a panel with its el set
      ...(assistant ? [assistant.el] : []),
      // dom-insert-ok: ctxSlot is an element built above with h(); the rules panel fills it
      ctxSlot,
      h("h3", { class: "pl-detail-sub" }, "History"),
      body
    );
    detail.hidden = false;
    fitDetail();
    if (ctxHeld) ctxHeld.focus();
    if (insightHeld) insightHeld.focus({ preventScroll: true });
    if (restoreAssistant) restoreAssistant();
    if (restoreEnvelope) restoreEnvelope();
    if (hadFocus) detail.querySelector(".pl-back").focus();
  }

  function open(item) {
    if (historyAc) historyAc.abort();
    openId = item.id;
    openItem = item;
    history = { status: "loading" };
    approver.reset(item.id);
    operator.reset(item.id);
    activity = null;
    syncOperator(); // no buttons from the previous card while this one's activity is being read
    if (runs) runs.destroy();
    if (followUps) followUps.destroy();
    followUps = createFollowUpsPanel({ itemId: item.id, onOpenItem: (id) => select(id) });
    if (assistant) assistant.destroy();
    assistant = createAssistantPanel({ itemId: item.id, repoId: item.repo_id });
    if (envelopePanel) envelopePanel.destroy();
    envelopePanel = createEnvelopePanel({ itemId: item.id, call: api });
    // The board repaints on a label change; the detail (the approve button hides while a run is live) on a change of that too.
    // The action buttons come from the activity read, and the server offers them only while no run is live: when a run starts
    // or ends (a cancel, a finish), the activity is read again at once so the buttons follow without reopening the card.
    let wasLive = null;
    let panel = null;
    panel = runs = createRunsPanel({
      itemId: item.id,
      repoId: item.repo_id,
      ownPlan: () => (openItem && openItem.id === item.id ? openItem : null),
      onChange: () => {
        paint();
        syncApprove();
        if (!panel) return;
        const live = panel.hasLive();
        if (wasLive !== null && live !== wasLive && openId === item.id) insight.refresh();
        wasLive = live;
      },
    });
    insight.start(item.id);
    insight.setItem(item);
    // D#1023: so the Move up / Move down buttons are already right on the very first paint of this item, rather than
    // waiting for whatever next redraws the board to pass them on (paint() does so on every redraw after this one).
    insight.setMoveNeighbors(
      WAITING_COLUMNS.has(item.stage)
        ? moveNeighborsFor(groupByColumn(board.getState().items.values())[item.stage], item, parseSearchTerms(searchText).length > 0)
        : null
    );
    mountCtx(item);
    paintDetail();
    detail.querySelector(".pl-back").focus();
    const ac = (historyAc = new AbortController());
    loadTimeline(item.id, undefined, ac.signal).then(
      (data) => {
        if (ac.signal.aborted) return;
        history = data && typeof data === "object" ? { status: "ready", data } : { status: "error" };
        paintDetail();
      },
      () => {
        if (ac.signal.aborted) return;
        history = { status: "error" };
        paintDetail();
      }
    );
  }

  // The card that just moved is scrolled into view and highlighted for a moment. Done after the current redraw, as reveal() is.
  function showMoved(id) {
    queueMicrotask(() => {
      const card = columns.querySelector('[data-id="' + id + '"]');
      if (!card) return;
      if (typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "center", inline: "nearest" });
      card.classList.add("pl-card-moved");
      setTimeout(() => card.classList.remove("pl-card-moved"), 2500);
    });
  }

  function close() {
    const id = openId;
    if (historyAc) historyAc.abort();
    historyAc = null;
    approver.reset();
    operator.reset();
    activity = null;
    if (runs) runs.destroy();
    if (followUps) followUps.destroy();
    if (assistant) assistant.destroy();
    if (envelopePanel) envelopePanel.destroy();
    insight.stop();
    mountCtx(null);
    openId = openItem = history = runs = followUps = assistant = envelopePanel = null;
    syncOperator();
    paintDetail();
    const el = id && columns.querySelector('[data-id="' + id + '"]');
    if (el) el.focus();
  }

  // Another app (the Runs app's "Open the work item in Pipeline") asks for one work item by id: its card is scrolled into
  // view and its detail opened. It works when this app has just been opened (the id arrives as the launch argument) and when
  // it is already open (the shell hands it to onLaunch). The board may not have loaded yet, so the wish is kept and settled
  // as soon as the item is on the board; an item the list does not hold is read once by id, and if it is not there either
  // the status line says so. The argument is untrusted: only a UUID is used.
  let wanted = null;
  // Done after the current redraw: keepScroll() puts the scroll back to where it was when a redraw ends, which would undo it.
  function reveal(id) {
    queueMicrotask(() => {
      const card = columns.querySelector('[data-id="' + id + '"]');
      if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "center", inline: "nearest" });
    });
  }
  function settle() {
    if (wanted === null) return;
    const id = wanted;
    const st = board.getState();
    const item = st.items.get(id);
    if (item) {
      wanted = null;
      if (openId !== id) open(item);
      reveal(id);
      return;
    }
    if (st.status === "error") wanted = null;
    if (st.status !== "ready" || asked.has(id)) return;
    asked.add(id);
    // Not in the list: read it once by id. Its arrival repaints the board, which settles again.
    Promise.resolve(board.applyItem(id)).then(() => {
      if (wanted === id && !board.getState().items.has(id)) {
        wanted = null;
        boardNote = "That work item isn't on the board.";
        paint();
      }
    });
  }
  const asked = new Set();
  function select(id) {
    if (!isUuid(id)) return;
    wanted = id;
    boardNote = "";
    asked.delete(id);
    settle();
  }

  paint();
  const tap = (type, dto) => runs && runs.live(type, dto);
  board.connectLive({ on: (t, f) => on(t, (d) => (tap(t, d), f(d))), onRefresh: (f) => onRefresh((...a) => (tap("refresh"), f(...a))) });
  board.load();
  nyRead();
  if (launchArg && typeof launchArg === "object") select(launchArg.workItemId);

  return {
    select,
    destroy() {
      window.removeEventListener("resize", onViewportChange);
      if (window.visualViewport) window.visualViewport.removeEventListener("resize", onViewportChange);
      nyAc.abort();
      clearTimeout(nyTimer);
      if (descAc) descAc.abort();
      clearTimeout(descTimer);
      nyOffs.forEach((off) => off());
      document.removeEventListener("visibilitychange", nyRead);
      insight.stop();
      operator.destroy();
      if (historyAc) historyAc.abort();
      if (runs) runs.destroy();
      mountCtx(null);
      if (assistant) assistant.destroy();
      if (envelopePanel) envelopePanel.destroy();
      board.destroy();
      contentEl.replaceChildren();
    },
  };
}

// D#483 S3-L2b: Board (today's view), Inbox and Plan. The repository picker (owner/name, never ids) serves Inbox and Plan and is
// hidden on the Board, which keeps its own all-repositories view. The tabs follow the ARIA tabs pattern: one tab stop, and the
// arrow keys, Home and End move between them.
const TABS = [
  { key: "board", label: "Board" },
  { key: "inbox", label: "Inbox" },
  { key: "plan", label: "Plan" },
];

function mountTabs(contentEl, launchArg) {
  let tab = "board";
  let repoId = null;
  let repos = [];
  let reposNote = "";
  const boardHost = h("div", { class: "pl-tab-panel", id: "pl-panel-board", role: "tabpanel", "aria-labelledby": "pl-tab-board", "data-tab": "board" });
  const picker = h("select", { class: "pl-repo-picker", id: "pl-repo-picker", "data-testid": "pl-repo-picker" });
  const pickerRow = h("div", { class: "pl-repo-row", "data-testid": "pl-repo-row" }, h("label", { for: "pl-repo-picker" }, "Repository"), picker);
  // The sentence under the picker when the repositories could not be read, or there are none: announced, with a way to ask again.
  const reposBox = h("div", { class: "pl-repo-status", "data-testid": "pl-repo-status" });
  reposBox.hidden = true;
  const repoOf = () => {
    const r = repos.find((x) => x.id === repoId);
    return r ? { id: r.id, name: r.full_name, connected: r.install_state !== "not_installed" } : null;
  };
  const goBoard = (id) => {
    show("board");
    board.select(id);
  };
  const inbox = createInbox({ call: api, getRepo: repoOf, onOpenWorkItem: goBoard });
  // FU-562: the account's own notices sit above the proposals; they do not depend on the repository picker.
  const notices = createNotices({ call: api });
  const plan = createPlan({ call: api, getRepo: repoOf });
  const views = {
    inbox: { host: h("div", { class: "pl-tab-panel", id: "pl-panel-inbox", role: "tabpanel", "aria-labelledby": "pl-tab-inbox", "data-tab": "inbox" }, notices.el, inbox.el), ctl: { load: () => { notices.load(); inbox.load(); } } },
    plan: { host: h("div", { class: "pl-tab-panel", id: "pl-panel-plan", role: "tabpanel", "aria-labelledby": "pl-tab-plan", "data-tab": "plan" }, plan.el), ctl: plan },
  };
  const bar = h("div", { class: "pl-tabs", role: "tablist", "aria-label": "Pipeline views", "data-testid": "pl-tabs" });
  const buttons = new Map();
  for (const t of TABS) {
    buttons.set(t.key, h("button", { type: "button", role: "tab", id: "pl-tab-" + t.key, class: "pl-tab", "aria-controls": "pl-panel-" + t.key, "data-testid": "pl-tab-" + t.key, onClick: () => show(t.key) }, t.label));
  }
  // dom-insert-ok: every key of TABS was set in the loop above
  bar.replaceChildren(...TABS.map((t) => buttons.get(t.key)));
  bar.addEventListener("keydown", (e) => {
    const at = TABS.findIndex((t) => t.key === tab);
    const to = e.key === "ArrowRight" ? (at + 1) % TABS.length : e.key === "ArrowLeft" ? (at + TABS.length - 1) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    show(TABS[to].key);
    buttons.get(TABS[to].key).focus();
  });

  function paintBar() {
    for (const t of TABS) {
      const b = buttons.get(t.key);
      const on = t.key === tab;
      b.className = "pl-tab" + (on ? " pl-tab-on" : "");
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    boardHost.hidden = tab !== "board";
    views.inbox.host.hidden = tab !== "inbox";
    views.plan.host.hidden = tab !== "plan";
    pickerRow.hidden = tab === "board";
    reposBox.hidden = tab === "board" || reposBox.childNodes.length === 0;
  }
  // Reloads the view that is showing; a view that is not showing is read when it is next opened.
  function refresh() {
    if (tab !== "board") views[tab].ctl.load();
  }
  function show(key) {
    tab = key;
    paintBar();
    if (key !== "plan") plan.stop();
    if (key !== "board") loadRepos();
    refresh();
  }
  function paintPicker() {
    picker.replaceChildren(
      h("option", { value: "" }, repos.length ? "Choose a repository" : reposNote || "Loading repositories…"),
      ...repos.map((r) => h("option", { value: r.id, selected: r.id === repoId }, r.full_name))
    );
    picker.disabled = repos.length === 0;
    paintReposBox();
  }
  function paintReposBox() {
    const failed = reposNote === "The repositories couldn't be loaded";
    const empty = repos.length === 0 && reposNote !== "" && !failed;
    if (!failed && !empty) {
      reposBox.replaceChildren();
    } else {
      reposBox.replaceChildren(
        h("p", { class: "pl-inbox-line", role: failed ? "alert" : "status", "data-testid": "pl-repo-status-text" }, reposNote + "."),
        h("button", { type: "button", class: "pl-btn", "data-testid": "pl-repo-again", onClick: askReposAgain }, "Try again")
      );
    }
    reposBox.hidden = tab === "board" || reposBox.childNodes.length === 0;
  }
  function askReposAgain() {
    reposNote = "";
    paintPicker();
    repoLoader.ask({ force: true });
  }
  picker.addEventListener("change", () => {
    repoId = picker.value || null;
    refresh();
  });
  // The repositories are read when a view that needs them is opened (the Board reads its own). The loader ends a read that
  // never answers, so the picker is never left on "Loading repositories…"; opening a view again retries after a failure.
  const repoLoader = createRepoLoader({
    read: () => getAllPages("/api/v1/repos", api),
    onChange(st) {
      if (st.status === "loading") return;
      if (st.status === "failed") {
        repos = [];
        reposNote = "The repositories couldn't be loaded";
        paintPicker();
        return;
      }
      repos = st.rows.filter((r) => r && typeof r.id === "string" && typeof r.full_name === "string" && r.full_name !== "");
      reposNote = repos.length ? "" : "No repositories are connected yet";
      // One repository leaves nothing to choose.
      if (repos.length === 1 && repoId === null) repoId = repos[0].id;
      paintPicker();
      refresh();
    },
  });
  const loadRepos = () => repoLoader.ask();
  // INBOX-PICKER-HANG-2: coming back to a page that sat in the background asks again. A read that is still inside its deadline is left alone; one whose timer was
  // lost while the page was away is replaced, so a picker never waits on a request that is no longer in flight.
  const onVisible = () => {
    if (!document.hidden && tab !== "board") loadRepos();
  };
  document.addEventListener("visibilitychange", onVisible);
  paintPicker();

  contentEl.replaceChildren(h("div", { class: "pl-shell" }, bar, pickerRow, reposBox, boardHost, views.inbox.host, views.plan.host));
  paintBar();
  const board = mountApp(boardHost, launchArg);
  return {
    select: goBoard,
    destroy() {
      document.removeEventListener("visibilitychange", onVisible);
      repoLoader.destroy();
      // A picker that outlives the mount (a window fading out) must not stay on "Loading".
      if (repos.length === 0 && repoLoader.state().status !== "ready") {
        reposNote = "The repositories couldn't be loaded";
        paintPicker();
      }
      board.destroy();
      inbox.destroy();
      notices.destroy();
      plan.destroy();
      contentEl.replaceChildren();
    },
  };
}

FULC.register({
  id: "pipeline",
  title: "Pipeline",
  icon: "▤",
  defaultSize: { w: 980, h: 600 },
  onOpen({ contentEl, launchArg }) {
    teardown();
    current = mountTabs(contentEl, launchArg);
  },
  // Opened again from another app while it is already open: go to that work item.
  onLaunch({ launchArg }) {
    if (current && launchArg && typeof launchArg === "object") current.select(launchArg.workItemId);
  },
  onClose() {
    teardown();
  },
});
