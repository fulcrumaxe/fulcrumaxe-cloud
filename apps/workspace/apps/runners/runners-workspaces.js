// D#6: what a machines-only deployment adds to Machines, where a new server gets Workspaces: the extra questions of the create dialog and the lines of a server's card. Loaded with import(), only
// there. The first sign-in code is made here, in the browser, and only its SHA-256 is ever sent.
import { api, isBillingRedirect } from "../_lib/api.js";

// The account's licences: a new server needs one with a free place. Only what the cloud answers is shown, and never a price.
export const LICENCES_URL = "/api/v1/machine-licences";
export const NO_LICENCE_YET = "This account has no licence yet. A new server needs one.";
export const LICENCES_FAILED = "Licences couldn't be loaded";
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/** The list answer, or null when it is not one. A licence with a fact missing is left out rather than shown with a hole. */
export function readLicences(body) {
  if (!body || !Array.isArray(body.data) || !body.for_sale) return null;
  const items = body.data
    .filter((l) => l && typeof l.id === "string" && (l.kind === "personal" || l.kind === "business") && count(l.people) !== null && count(l.servers) !== null && count(l.servers_used) !== null)
    .map((l) => ({ id: l.id, kind: l.kind, people: l.people, servers: l.servers, used: l.servers_used, takenBack: l.taken_back === true, grantedAt: typeof l.granted_at === "string" ? Date.parse(l.granted_at) : NaN, endsAt: typeof l.expires_at === "string" ? Date.parse(l.expires_at) : NaN,
      installations: (Array.isArray(l.installations) ? l.installations : []).filter((i) => i && typeof i.installation === "string").map((i) => ({ installation: i.installation, text: typeof i.text === "string" && i.text ? i.text : "", licensed: i.licensed === true })) }));
  return { forSale: { personal: body.for_sale.personal === true, business: body.for_sale.business === true }, ownServer: body.own_server === true, ownAsk: body.own_server_ask === true, items };
}

// A server the person set up themselves: its installation number goes in, a licence text comes out, to paste into that server's Licence window. The cloud signs nothing itself and the words are all ours.
export const OWN_OPEN = "I already have a server";
export const OWN_ASK = "Get licence text";
export const OWN_HELP = "In your server, open the Licence window and copy its installation number. Paste it here, then paste the licence text you get back into that window. The number takes one of this licence's server places.";
export const OWN_PERSONAL = "A personal licence is for one person: on a server shared by several people it counts as none.";
export const OWN_NO_TEXT = "No licence text yet for this server.";
export const OWN_LICENSED = "Licensed. Only an owner of the account can see the licence text.";
export const ownEndsWords = (endsAt) => "This licence ends on " + new Date(endsAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) + "; it can't be used on a server you set up yourself.";
export const OWN_BAD = "That isn't an installation number. Copy it exactly as the server's Licence window shows it.";
export const OWN_FAILED = "The licence text couldn't be fetched. Try again; the same number takes no second place.";
export const OWN_REFUSED = {
  licence_servers: "Every server this licence includes is taken, so there is no place for this one. Delete a server made here, or ask support if a server of yours is gone.",
  licence_taken_back: "This licence was taken back, so no new licence text is made under it.",
  licence_ended: "This licence has ended, so no new licence text is made under it.",
  licence_text_changed: "Something else was already signed for this server under this licence, so no new text is made. The place stays yours. Ask support.",
  licence_service_busy: "The licence service signs no more for now. The place stays yours: try again later, and ask support if it still doesn't work.",
  installations_full: "This licence has been set up on too many servers. Asking again won't help: ask support (Help in the menu), who can free one.",
  licence_too_large: "This licence is for more people than a licence text can carry. Ask support.",
  licence_service_refused: "The licence service refused. Asking again won't help: ask support. The place stays yours.",
  licence_service_unavailable: "The licence service didn't answer. The place is kept for this server: try again in a moment with the same number.",
  licence_service_setup: "Something is set up wrongly on our side. Try again later. The place stays yours.",
  licence_ends: "This licence has an end date; it can't be used on a server you set up yourself.",
  server_creating: "A server is being made for this account. Wait for it to finish, then try again.",
  deletion_pending: "This account is waiting to be deleted. Cancel the deletion first.",
  rate_limited: "Too many requests. Try again later.",
};
const INSTALLATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const NOT_FOR_NEW = " No new server can be made under it; servers you already have keep working.";
export function licenceLine(l, nowMs) {
  const name = l.kind === "business" ? "Business licence for up to " + l.people + (l.people === 1 ? " person" : " people") : "Personal licence";
  if (l.takenBack) return { text: name + ": taken back." + NOT_FOR_NEW, bad: true };
  if (l.endsAt <= nowMs) return { text: name + ": ended." + NOT_FOR_NEW, bad: false };
  return { text: name + ": " + l.used + " of " + l.servers + (l.servers === 1 ? " server" : " servers") + " in use.", bad: false };
}

// Buying: the cloud answers with Stripe's page and this browser goes there. Every refusal is worded here from its code; nothing the server wrote is shown. The licence itself is made when Stripe reports the payment.
export const BUY_WORDS = { personal: "Buy a personal licence", business: "Buy a business licence" };
export const PAID_ONCE = "A licence is paid once, on Stripe's checkout page.";
// Plain absolute paths on this app; the query says which way the person came back.
const BACK_PAID = "/?licence=done";
const BACK_NOT = "/?licence=cancelled";
export const RETURNED = {
  done: "We're waiting for the payment to be confirmed. Your licence shows here when it is.",
  arrived: "Your payment is confirmed and the licence is listed below.",
  unconfirmed: "The payment isn't confirmed yet. A bank payment can take a few days. If you have paid, don't pay again: press Refresh later, and ask support if the licence still isn't here after a few days.",
  cancelled: "Back from checkout without finishing. If you did not pay, nothing changes.",
};
/** After a return from a paid checkout the list is read again by itself, each pause longer, two minutes in all. Then the page stops asking. */
export const WAIT_PAUSES = [2000, 4000, 8000, 16000, 30000, 30000, 30000];
const BEFORE_KEY = "fx.licences.before"; // the licences there were when the browser left for Stripe
const RECENT_MS = 65 * 60000; // a checkout stays payable for an hour
const tabStore = () => { try { return window.sessionStorage; } catch { return null; } };
/** The tab's own clock and visibility. */
const thisPage = {
  later: (fn, ms) => setTimeout(fn, ms),
  cancel: (t) => clearTimeout(t),
  hidden: () => document.hidden === true,
  whenShown(fn) {
    const on = () => { if (document.hidden) return; off(); fn(); };
    const off = () => document.removeEventListener("visibilitychange", on);
    document.addEventListener("visibilitychange", on);
    return off;
  },
};
/** "done", "cancelled" or "" from the address the person came back to. */
export const readReturn = (search) => (/[?&]licence=(done|cancelled)(&|$)/.exec(String(search)) || [])[1] || "";
export const BUY_FAILED = "The checkout couldn't be started. Try again in a minute.";
export const BUY_REFUSED = {
  licence_free_place: "This account already has a licence of this kind with a server left to make.",
  licence_bought: "Your earlier payment arrived and the account has its licence. Nothing was charged again.",
  payment_pending: "An earlier payment is still on its way. The licence shows here when it arrives.",
  payment_uncertain: "An earlier payment could not be checked, so no new checkout was started. Try again later or ask support.",
  payment_held: "An earlier checkout can't be read at Stripe, so we can't tell whether it was paid. It needs support to clear it.",
  checkout_in_progress: "A checkout is already being set up. Try again in a moment.",
  deletion_pending: "This account is waiting to be deleted. Cancel the deletion first.",
  billing_not_configured: "Licences can't be bought here right now.",
  tax_unavailable: "Tax couldn't be worked out, so nothing was charged. Try again in a minute.",
  rate_limited: "Too many checkouts were started. Try again later.",
};
export const refusalWords = (e) => (e && Object.hasOwn(BUY_REFUSED, e.code) ? BUY_REFUSED[e.code] : BUY_FAILED);

/** The licences: the read, and the way to Stripe. A later failed read keeps the last good answer; the newest read wins. One press at a time. */
export function createLicences({ call = api, signal, onChange = () => {}, returned = "", origin = "", go = (url) => window.location.assign(url), page = thisPage, store = tabStore(), now = () => Date.now(), who = async () => (await call("GET", "/api/cloud/auth/me", undefined, signal))?.storage_ns } = {}) {
  let state = { status: "loading", forSale: { personal: false, business: false }, ownServer: false, items: [], busy: false, said: "", returned, own: { open: "", asking: false, about: "", said: "" } };
  /** An opaque name for the signed-in account, or "" when it can't be told. */
  const account = async () => {
    try {
      const name = await who();
      return typeof name === "string" ? name : "";
    } catch {
      return "";
    }
  };
  const drafts = new Map(); // what is typed, by licence: kept here because the window repaints under the person's hands
  let gen = 0;
  let sent = false; // the browser was sent to Stripe; a person who comes back to this same page may press again
  // Waiting for a paid licence: one pause at a time, and none while the tab is hidden.
  let before = null;
  // The list kept on leaving names its account: somebody else may come back in the same tab. Nothing is said about a payment until the account is known to be the same.
  let kept = null;
  let recognising = null;
  if (returned === "done") {
    try {
      kept = JSON.parse(store.getItem(BEFORE_KEY));
      store.removeItem(BEFORE_KEY);
    } catch { /* not kept: a licence made within the hour counts as the new one */ }
    if (kept) state = { ...state, returned: "" };
  }
  const isNew = (l) => !l.takenBack && (before ? !before.has(l.id) : now() - l.grantedAt < RECENT_MS);
  let step = 0;
  let stopWaiting = null;
  let waiting = returned === "done";
  const endWaiting = () => {
    waiting = false;
    if (stopWaiting) stopWaiting();
    stopWaiting = null;
  };
  signal?.addEventListener("abort", endWaiting, { once: true });
  function lookLater() {
    if (!waiting || stopWaiting) return;
    if (step >= WAIT_PAUSES.length) {
      waiting = false;
      state = { ...state, returned: "unconfirmed" };
      return onChange();
    }
    const timer = page.later(() => {
      const read = () => { stopWaiting = null; step += 1; load(); };
      if (!page.hidden()) return read();
      stopWaiting = page.whenShown(read);
    }, WAIT_PAUSES[step]);
    stopWaiting = () => page.cancel(timer);
  }
  async function recognise() {
    const name = await account();
    if (!waiting) return;
    if (name && kept.account === name && Array.isArray(kept.ids)) {
      before = new Set(kept.ids);
      state = { ...state, returned: "done" };
    } else endWaiting();
    kept = null;
  }
  async function buy(kind) {
    if (state.busy) return;
    endWaiting();
    state = { ...state, busy: true, said: "", returned: "" };
    onChange();
    let said = BUY_FAILED;
    try {
      const answer = await call("POST", LICENCES_URL + "/checkout", { kind, success_path: BACK_PAID, cancel_path: BACK_NOT }, signal);
      if (answer && isBillingRedirect(answer.url, origin)) {
        sent = true;
        const name = await account();
        try { store.setItem(BEFORE_KEY, JSON.stringify({ account: name, ids: state.items.map((l) => l.id) })); } catch { /* see above */ }
        return go(new URL(answer.url).href);
      }
    } catch (e) {
      if (e && e.name === "AbortError") return;
      said = refusalWords(e);
    }
    state = { ...state, busy: false, said };
    onChange();
    if (said === BUY_REFUSED.licence_bought) await load();
  }
  async function load() {
    if (sent) {
      sent = false;
      state = { ...state, busy: false };
    }
    const mine = ++gen;
    let read = null;
    try {
      read = readLicences(await call("GET", LICENCES_URL, undefined, signal));
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
    if (kept) await (recognising = recognising || recognise());
    if (mine !== gen) return;
    if (read) state = { ...state, status: "ready", ...read };
    else if (state.status !== "ready") state = { ...state, status: "error" };
    // Also when Refresh reads after the page has stopped asking.
    if (read && (state.returned === "done" || state.returned === "unconfirmed") && read.items.some(isNew)) {
      endWaiting();
      state = { ...state, returned: "arrived" };
    }
    onChange();
    lookLater();
  }
  const own = {
    open(id) {
      state = { ...state, own: { ...state.own, open: id, about: "", said: "" } };
      onChange();
    },
    draft: (id) => drafts.get(id) || "",
    type: (id, value) => drafts.set(id, value),
    /** With a number given, asks again for a server already listed; else for the one typed. One request at a time. */
    async ask(id, number) {
      if (state.own.asking) return;
      const installation = String(number ?? own.draft(id)).trim().toLowerCase();
      const say = (said, asking = false) => {
        state = { ...state, own: { ...state.own, asking, about: id, said } };
        onChange();
      };
      if (!INSTALLATION.test(installation)) return say(OWN_BAD);
      say("", true);
      let said = "";
      try {
        const answer = await call("POST", LICENCES_URL + "/" + encodeURIComponent(id) + "/installations", { installation }, signal);
        if (!answer || typeof answer.text !== "string") said = OWN_FAILED;
        else {
          drafts.delete(id);
          // Shown at once: if the list can't be read again, the text that just came must still be there.
          const got = { installation, text: answer.text, licensed: true };
          const items = state.items.map((l) => (l.id === id ? { ...l, installations: [...l.installations.filter((i) => i.installation !== installation), got] } : l));
          state = { ...state, items, own: { ...state.own, open: "" } };
        }
      } catch (e) {
        if (e && e.name === "AbortError") return;
        said = e && Object.hasOwn(OWN_REFUSED, e.code) ? OWN_REFUSED[e.code] : OWN_FAILED;
      }
      say(said);
      // The list holds the text, and the place, which is taken also when no text came.
      await load();
    },
  };
  return { load, buy, ...own, get state() { return state; } };
}

/** What a licence offers for servers of the person's own. A taken back or ended one only says which it has. */
function ownNodes(h, l, state, nowMs, own) {
  const live = !l.takenBack && !(l.endsAt <= nowMs);
  // A licence with an end date makes no text: the text could not carry the end.
  const ends = live && Number.isFinite(l.endsAt);
  const { asking, about, said, open } = state.own;
  const press = (id, testid, words, fn) => h("button", { type: "button", class: "runners-btn", id, "data-testid": testid, "aria-disabled": asking ? "true" : "false", onClick: () => !asking && fn() }, words);
  const listed = l.installations.map((i, n) => h("div", { "data-testid": "runners-own-server" },
    h("p", { class: "runners-muted" }, "Your own server, installation " + i.installation),
    !live || ends ? null
    : !i.text && i.licensed ? h("p", { class: "runners-muted", "data-testid": "runners-own-licensed" }, OWN_LICENSED)
    : i.text ? h("textarea", { class: "runners-input", id: "runners-own-text-" + l.id + "-" + n, "data-testid": "runners-own-text", readOnly: true, rows: 4, spellcheck: false, "aria-label": "Licence text for installation " + i.installation, value: i.text, onFocus: (e) => e.target.select() })
    : [h("p", { class: "runners-muted" }, OWN_NO_TEXT), state.ownAsk ? press("runners-own-again-" + l.id + "-" + n, "runners-own-again", OWN_ASK, () => own.ask(l.id, i.installation)) : null]));
  const free = live && !ends && l.used < l.servers;
  const form = ends ? h("p", { class: "runners-muted", "data-testid": "runners-own-ends" }, ownEndsWords(l.endsAt))
    : !free || !state.ownAsk ? null
    : open !== l.id ? h("div", { class: "runners-controls" }, press("runners-own-open-" + l.id, "runners-own-open", OWN_OPEN, () => own.open(l.id)))
    : h("div", null,
        h("p", { class: "runners-muted" }, OWN_HELP),
        l.kind === "personal" ? h("p", { class: "runners-muted" }, OWN_PERSONAL) : null,
        h("label", { for: "runners-own-number-" + l.id }, "Installation number"),
        h("input", { type: "text", class: "runners-input", id: "runners-own-number-" + l.id, "data-testid": "runners-own-number", autocomplete: "off", spellcheck: false, maxLength: 64, value: own.draft(l.id),
          onInput: (e) => own.type(l.id, e.target.value), onKeydown: (e) => e.key === "Enter" && !asking && own.ask(l.id) }),
        h("div", { class: "runners-controls" }, press("runners-own-ask-" + l.id, "runners-own-ask", OWN_ASK, () => own.ask(l.id))));
  const note = about === l.id && said ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-own-said" }, said) : null;
  return [...listed, form, note];
}

export function licenceSection(h, state, nowMs, onRetry, onBuy, own) {
  const body =
    state.status === "loading" ? [h("p", { class: "runners-muted", "data-testid": "runners-licences-loading" }, "Loading licences…")]
    : state.status === "error" ? [h("p", { class: "runners-error", role: "alert" }, LICENCES_FAILED),
        h("button", { type: "button", class: "runners-btn", id: "runners-licences-retry", "data-testid": "runners-licences-retry", onClick: onRetry }, "Retry")]
    : state.items.length === 0 ? [h("p", { class: "runners-muted", "data-testid": "runners-licences-none" }, NO_LICENCE_YET)]
    : [h("ul", null, state.items.map((l) => {
        const line = licenceLine(l, nowMs);
        return h("li", null, h("p", { class: line.bad ? "runners-error" : "runners-muted", "data-testid": "runners-licence" }, line.text), state.ownServer && own ? ownNodes(h, l, state, nowMs, own) : null);
      }))];
  // With nothing for sale there is no button at all.
  const kinds = state.status === "ready" ? ["personal", "business"].filter((k) => state.forSale[k]) : [];
  const buy = kinds.length === 0 ? [] : [h("p", { class: "runners-muted" }, PAID_ONCE),
    h("div", { class: "runners-controls" }, kinds.map((k) => h("button", { type: "button", class: "runners-btn", id: "runners-buy-" + k, "data-testid": "runners-buy-" + k, "aria-disabled": state.busy ? "true" : "false", onClick: () => !state.busy && onBuy(k) }, BUY_WORDS[k])))];
  const notes = [
    state.returned ? h("p", { role: "status", "data-testid": "runners-licences-returned" }, RETURNED[state.returned]) : null,
    state.said ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-licences-said" }, state.said) : null,
  ].filter(Boolean);
  return h("section", { class: "runners-cred", "data-testid": "runners-licences", "aria-label": "Licences" }, h("h3", { class: "runners-subtitle" }, "Licences"), ...notes, ...body, ...buy);
}

export const WS_NOTICE = "Each server runs Workspaces. It is in your own Hetzner account, and Hetzner bills you until you delete it.";
export const WS_PUBLIC_RISK = "Cloudflare and whoever holds our Cloudflare account can read and redirect this traffic; Private only avoids that.";
export const WS_CODE_MINUTES = 30;
/** Past this a server that has not said it is ready is one we have lost track of (the cloud's own limit). */
export const WS_SILENT_MINUTES = 60;
export const WS_BILLED = "The server is still running at Hetzner and is billed until you delete it.";
const MIN_MEMORY_GB = 5;
const AUTH_KEY = /^tskey-auth-[A-Za-z0-9_-]{8,200}$/;
const UNFINISHED = ["creating", "booting", "installing", "registering"];

export const WS_MAY_RUN = "The server may still be running at Hetzner and cost money. Check the Hetzner Console.";

// "Remove it here anyway": offered when a delete could not reach the server. A code a card can carry, and the wider set a delete can be refused with.
// A dead or removed token, or no answer. Any other refusal keeps the card until it has lasted a day (the cloud then says `remove_offered`).
const UNREACHED = ["credential_changed", "credential_invalid", "hetzner_unauthorized", "hetzner_unavailable", "hetzner_server_error", "server_not_in_token_project"];
export const unreachedRow = (failureCode) => UNREACHED.includes(failureCode);
export const unreachedRefusal = (code) => unreachedRow(code) || code === "not_connected";
/** A delete is held for half an hour at most; past that the row is stuck and has no other button. */
export const stuckDeleting = (s, nowMs) => s.state === "deleting" && nowMs - Date.parse(s.statusAt) > 30 * 60000;
export const REMOVE_ANYWAY = "Remove it here anyway";
const called = (s) => s.name + (s.number ? " (number " + s.number + ")" : "");
const WHY = {
  unreached: "We could not reach this server at Hetzner.",
  refused: "Hetzner refused to delete this server more than a day ago.",
  stuck: "Deleting this server has not finished.",
};
export const removeAnywayWords = (s, why = "unreached") => [
  // A protected server can still be deleted properly, so how is said first.
  ...(s.failureCode === "hetzner_protected" ? ["Hetzner shows this server as protected. Turn delete protection off in the Hetzner Console and press Delete: that deletes it properly."] : []),
  WHY[why] + " It may still be running and cost money there.",
  "Find it in the Hetzner Console by its name, " + s.name + (s.number ? ", and its number, " + s.number : "") + ", and delete it there.",
  "This takes its card and any public address off your account. If Hetzner answers after all, the server is deleted as usual.",
];
export const removedWords = (s) => "Removed here. " + called(s) + " may still be running at Hetzner and cost money. Delete it in the Hetzner Console.";

/** What to do when a step failed, by the step. */
/** A delete Hetzner answered and refused, by code. */
const REFUSED_DELETE = ["hetzner_forbidden", "hetzner_refused", "hetzner_protected", "hetzner_locked", "hetzner_invalid_input", "hetzner_rate_limit_exceeded"];
export const WS_WHEN_REMOVABLE = "“" + REMOVE_ANYWAY + "” comes after a day only for a locked or protected server, or at once when Hetzner can't be reached. If your token may only read, enter one that may write, or remove the token.";
export const WS_CERTIFICATE_WAIT ="Its public address gets its own certificate. That can take a few minutes.";
export const WS_NO_CERTIFICATE = "The public address didn't get a certificate within three days. Delete the server and try again.";
/** Past this a server still looking for its certificate is said to be waiting for it, and can ask again. */
export const WS_ADDRESS_LATE_MINUTES = 20;
export const WS_ADDRESS_WAITING = "Waiting for its public address: the certificate isn't there yet. The server goes on waiting for up to three days. “Try again” asks for a new certificate and makes no new server.";
// After a certificate ask that failed: said at once, in place of the line above, with the times the cloud works out.
const dayTime = (ms) => new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const WAIT_WHY = {
  refused: "Cloudflare refused the last request for a certificate",
  no_answer: "Cloudflare didn't answer the last request for a certificate as it should",
  limit: "this account has sent all the certificate orders it may in a day",
};
export function addressWaitLine(w, nowMs) {
  if (w.why === "over") return "Waiting for its public address: no other certificate can be asked for before this server stops waiting (" + dayTime(w.endsAt) + "). Delete it and make another later.";
  const when = w.nextAt > nowMs ? "at " + dayTime(w.nextAt) : "in a few minutes";
  return "Waiting for its public address: " + WAIT_WHY[w.why] + ". We ask again by ourselves " + when + ". The server waits until " + dayTime(w.endsAt) + ".";
}
export const addressWaiting =(s, nowMs) => UNFINISHED.includes(s.state) && !!s.boot && s.boot.group === "address" && !s.boot.failed && nowMs - Date.parse(s.boot.at) >= WS_ADDRESS_LATE_MINUTES * 60000;
export const WS_WHAT_TO_DO = {
  kit: "Delete the server and try again. If it fails again, tell us.",
  tools: "Delete the server and try again. If it fails again, tell us.",
  network: "Delete the server and try again. With Private only, check the Tailscale key first: it must be an auth key that has not been used.",
  address: WS_NO_CERTIFICATE,
  setup: "Delete the server and try again. With Private only, check first that HTTPS Certificates are on in Tailscale, on the DNS page.",
  check: "Delete the server and try again. To look first, sign in with your SSH key and read /var/log/fx-bootstrap.log.",
  done: "",
};

/** Memory to suggest: 2 GB for the server and 2 GB for each person working at the same time, never under what setup needs. */
export const memoryNeeded = (people) => Math.max(MIN_MEMORY_GB, 2 + 2 * people);

/** The smallest x86 type on offer in this place with that much memory, or "" when none has. */
export function suggestedType(types, location, people, offered) {
  const need = memoryNeeded(people);
  const fit = types.filter((t) => t.arch !== "Arm" && t.memory >= need && offered(t, location)).sort((a, b) => a.memory - b.memory || a.cores - b.cores);
  return fit.length > 0 ? fit[0].name : "";
}

/** A code in the form the workspace's own setup makes: six groups of four, from 12 random bytes. */
export function newOwnerCode(cryptoApi = window.crypto) {
  const bytes = cryptoApi.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase().match(/.{4}/g).join("-");
}

export async function codeFingerprint(code, cryptoApi = window.crypto) {
  const digest = await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The answers of one create dialog. The key lives only here and in the request. A public address is chosen only where the cloud offers it. */
export function createForm({ cryptoApi, publicOffered = false } = {}) {
  const form = { network: publicOffered ? "tunnel" : "tailscale", key: "", people: 1, code: newOwnerCode(cryptoApi), saved: false, error: "" };
  form.problem = () =>
    form.network === "tailscale" && !AUTH_KEY.test(form.key.trim()) ? "Paste a Tailscale auth key. It starts with tskey-auth-."
    : !(Number.isInteger(form.people) && form.people >= 1 && form.people <= 100) ? "Say how many people, from 1 to 100."
    : !form.saved ? "Save your sign-in code, then tick the box."
    : "";
  /** What the create sends, or null with `error` set. */
  form.body = async () => {
    form.error = form.problem();
    if (form.error) return null;
    const network = form.network === "tailscale" ? { network: "tailscale", tailscale_auth_key: form.key.trim() } : { network: "tunnel" };
    return { workspaces: { ...network, owner_code_sha256: await codeFingerprint(form.code, cryptoApi), people: form.people } };
  };
  return form;
}

export function formNodes(h, form, { locked, onPeople, onNetwork, publicOffered, keyInput }) {
  const p = (text, cls = "runners-muted") => h("p", { class: cls }, text);
  const way = (value, label, off) => h("label", { class: "runners-choice", for: "runners-ws-net-" + value },
    h("input", { id: "runners-ws-net-" + value, type: "radio", name: "runners-ws-net", value, checked: form.network === value, disabled: locked || off, "data-testid": "runners-ws-net-" + value,
      onChange: () => { form.network = value; form.error = ""; onNetwork(); } }),
    h("span", null, label));
  return h("div", { "data-testid": "runners-ws-form" },
    h("label", { for: "runners-ws-people" }, "How many people will work at the same time?"),
    h("input", { id: "runners-ws-people", class: "runners-input", type: "number", min: "1", max: "100", value: String(form.people), disabled: locked, "data-testid": "runners-ws-people",
      onChange: (e) => { form.people = Number(e.target.value); onPeople(); } }),
    p("Pick a server with at least " + memoryNeeded(Number.isInteger(form.people) && form.people > 0 ? form.people : 1) + " GB of memory."),
    h("fieldset", { class: "runners-fieldset", "data-testid": "runners-ws-net" }, h("legend", null, "How will people reach it?"),
      way("tunnel", "Public address", !publicOffered), way("tailscale", "Private only (Tailscale)", false)),
    publicOffered ? null : p("A public address isn't available here yet."),
    ...(form.network === "tunnel"
      ? [p(WS_PUBLIC_RISK), p("A single request can be 100 MB at most.")]
      : [
          h("label", { for: "runners-ws-key" }, "Tailscale auth key"),
          keyInput,
          p("Every device that uses the server needs Tailscale."),
          p("In Tailscale, make an auth key with Reusable off, so it works only once. We can't check that for you."),
          p("We don't keep the key. It can still be read on the server and in your Hetzner account, so it must work only once."),
          p("Turn on HTTPS Certificates in Tailscale first, on the DNS page."),
        ]),
    h("h4", null, "Your first sign-in code"),
    h("p", null, h("code", { "data-testid": "runners-ws-code" }, form.code)),
    p("Save it now. We don't keep it and can't show it again. It works for " + WS_CODE_MINUTES + " minutes after setup finishes, so be there when it does."),
    h("label", { class: "runners-choice", for: "runners-ws-saved" },
      h("input", { id: "runners-ws-saved", type: "checkbox", checked: form.saved, disabled: locked, "data-testid": "runners-ws-saved", onChange: (e) => (form.saved = e.target.checked) }),
      h("span", null, "I saved the code")),
    form.error ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-ws-error" }, form.error) : null);
}

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * The lines of a server's card: `[{ text, bad }]`. `s` is the row as the card reads it (state, name, created, ipv4, failureCode, boot). A server we have not heard from is said to be billed from
 * its age alone, so it is said even when no report ever arrives.
 */
export function cardLines(s, nowMs) {
  const line = (text, bad = false) => ({ text, bad });
  const age = Date.parse(s.created);
  if (s.state === "failed") {
    // Given up while it still waited for its certificate: setup never ran, so only that is said.
    const step = s.boot && (s.boot.failed || (s.boot.group === "address" && s.failureCode === "workspaces_unreachable")) ? WS_WHAT_TO_DO[s.boot.group] : "";
    // Only what we know is said: a server with a number was made; a delete that could not reach it, or a create that ended without an answer, may or may not have left one.
    const money = unreachedRow(s.failureCode) || s.failureCode === "cleanup_failed" ? WS_MAY_RUN : s.number && s.failureCode !== "server_missing" ? WS_BILLED : "";
    // A server with a number whose delete Hetzner refused: say when "remove it here anyway" comes, so nobody waits for a choice that won't.
    const refused = s.number && REFUSED_DELETE.includes(s.failureCode) ? [line(WS_WHEN_REMOVABLE)] : [];
    return [...(step ? [line(step)] : []), ...refused, ...(money ? [line(money, true)] : [])];
  }
  if (UNFINISHED.includes(s.state)) {
    // A server that waits for its certificate has been heard from. After such a wait the hour counts from its last step.
    const waits = addressWaiting(s, nowMs);
    const stepAt = s.address && s.boot && s.boot.at ? Date.parse(s.boot.at) : NaN;
    const since = Number.isFinite(stepAt) ? Math.max(age, stepAt) : age;
    const late = !(s.boot && s.boot.group === "address") && Number.isFinite(since) && nowMs - since > WS_SILENT_MINUTES * 60000 ? [line("We haven't heard from this server for too long. " + (s.number ? WS_BILLED : WS_MAY_RUN), true)] : [];
    // Setup starts once the three names answer, so from then on the certificate is there.
    const certificate = s.address && !(s.boot && ["setup", "check", "done"].includes(s.boot.group));
    const refused = s.addressWait && s.boot && s.boot.group === "address" ? [line(addressWaitLine(s.addressWait, nowMs), true)] : null;
    return [...(refused || (waits ? [line(WS_ADDRESS_WAITING)] : certificate ? [line(WS_CERTIFICATE_WAIT)] : [])), ...late];
  }
  if (s.state !== "ready") return [];
  const at = s.boot && s.boot.group === "done" ? Date.parse(s.boot.at) : NaN;
  const until = at + WS_CODE_MINUTES * 60000;
  const renew = "ssh root@" + (s.ipv4 || "<your server>") + ", then run: cd /srv/workspaces && node host/server-setup/cli.mjs setup --answers /root/workspaces-answers.json";
  return [
    line(s.address ? "Open " + s.address + "/setup" : "On a device with Tailscale, open https://" + s.name + ".<your-tailnet>.ts.net/setup. Your tailnet name is shown in Tailscale."),
    line(!Number.isFinite(until) ? "Your sign-in code works for " + WS_CODE_MINUTES + " minutes after setup."
      : nowMs < until ? "Your sign-in code works until " + clock(until) + "."
      : "Your sign-in code ran out at " + clock(until) + "."),
    line("Not signed in yet and the code ran out? " + renew),
  ];
}
