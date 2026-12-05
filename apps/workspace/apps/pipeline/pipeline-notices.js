// FU-562 (D#845): the account notices in the Pipeline Inbox. The server keeps a notice as a kind and at most one id (never text), so every sentence a person reads
// is worded here, by kind. A kind this app does not know reads as a plain "something changed" notice and still dismisses.
//
// Rules this file keeps:
//  - The list is the caller's own and never shows null or undefined: a failed read shows nothing (the proposals below it are the Inbox's own business), never a half-drawn row.
//  - A link is never taken from the server's notice. The one action a notice can have is "Update billing address", which asks the billing portal route for a URL; that URL is
//    followed only when it is on Stripe's billing portal host or this app's own origin (isBillingRedirect, the same check the Billing app uses). Anything else is not followed.
//  - Dismiss sends one POST, takes the row off at once on success (or when the server says it is already gone) and keeps it, with a sentence, when the call fails.
import { h } from "../_lib/dom.js";
import { api, isBillingRedirect, isRateLimited } from "../_lib/api.js";
import { sayLive } from "./pipeline-actions.js";

const LIST = "/api/v1/account/notices";
const PORTAL = "/api/v1/billing/portal-session";
const BACK_PATH = "/";

/** What each known kind says, and the one action it may carry. */
export const NOTICE_WORDS = {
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

export const SENTENCES = {
  dismissFailed: "That notice couldn't be dismissed. Try again.",
  portalOwner: "Only the account owner can open billing.",
  portalNone: "This account has no billing account yet.",
  portalFailed: "The billing page couldn't be opened. Try again.",
  rate: "Too many requests. Try again in a moment.",
  dismissed: "Notice dismissed.",
};

/** How a notice reads: its words and action by kind; an unknown kind reads as the plain notice. */
export function noticeView(n) {
  const w = Object.prototype.hasOwnProperty.call(NOTICE_WORDS, n && n.kind) ? NOTICE_WORDS[n.kind] : UNKNOWN;
  return { id: n.id, title: w.title, text: w.text, action: w.action, created_at: n.created_at };
}

/** True for a notice row the server could have written: an id and a kind, nothing else is trusted. */
function usable(n) {
  return n && typeof n === "object" && typeof n.id === "string" && n.id !== "" && typeof n.kind === "string";
}

export function createNotices({ call = api, origin = () => window.location.origin, go = (url) => window.location.assign(url) } = {}) {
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
      const res = await call("GET", LIST, undefined, ac.signal);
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
      await call("POST", LIST + "/" + encodeURIComponent(n.id) + "/dismiss", undefined);
      ok = true;
    } catch (e) {
      if (e && e.status === 404) gone = true;
      else rowNote.set(n.id, isRateLimited(e) ? SENTENCES.rate : SENTENCES.dismissFailed);
    }
    busy.delete(n.id);
    if (destroyed) return;
    if (ok || gone) {
      const at = rows.findIndex((r) => r.id === n.id);
      rows = rows.filter((r) => r.id !== n.id);
      rowNote.delete(n.id);
      const next = rows[Math.min(at, rows.length - 1)];
      paint(next ? next.id : "heading");
      if (ok) sayLive(live, SENTENCES.dismissed);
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
      const res = await call("POST", PORTAL, { return_path: BACK_PATH });
      const url = res && res.url;
      if (isBillingRedirect(url, origin())) {
        go(new URL(url).href);
      } else {
        rowNote.set(n.id, SENTENCES.portalFailed);
      }
    } catch (e) {
      rowNote.set(n.id, isRateLimited(e) ? SENTENCES.rate : e && e.status === 403 ? SENTENCES.portalOwner : e && e.status === 409 ? SENTENCES.portalNone : SENTENCES.portalFailed);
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
