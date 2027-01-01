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
    .map((l) => ({ id: l.id, kind: l.kind, people: l.people, servers: l.servers, used: l.servers_used, takenBack: l.taken_back === true, grantedAt: typeof l.granted_at === "string" ? Date.parse(l.granted_at) : NaN, endsAt: typeof l.expires_at === "string" ? Date.parse(l.expires_at) : NaN }));
  return { forSale: { personal: body.for_sale.personal === true, business: body.for_sale.business === true }, items };
}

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
export function createLicences({ call = api, signal, onChange = () => {}, returned = "", origin = "", go = (url) => window.location.assign(url), page = thisPage, store = tabStore(), now = () => Date.now() } = {}) {
  let state = { status: "loading", forSale: { personal: false, business: false }, items: [], busy: false, said: "", returned };
  let gen = 0;
  let sent = false; // the browser was sent to Stripe; a person who comes back to this same page may press again
  // Waiting for a paid licence: one pause at a time, and none while the tab is hidden.
  let before = null;
  if (returned === "done") {
    try {
      const ids = JSON.parse(store.getItem(BEFORE_KEY));
      if (Array.isArray(ids)) before = new Set(ids);
      store.removeItem(BEFORE_KEY);
    } catch { /* not kept: a licence made within the hour counts as the new one */ }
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
        try { store.setItem(BEFORE_KEY, JSON.stringify(state.items.map((l) => l.id))); } catch { /* see above */ }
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
  return { load, buy, get state() { return state; } };
}

export function licenceSection(h, state, nowMs, onRetry, onBuy) {
  const body =
    state.status === "loading" ? [h("p", { class: "runners-muted", "data-testid": "runners-licences-loading" }, "Loading licences…")]
    : state.status === "error" ? [h("p", { class: "runners-error", role: "alert" }, LICENCES_FAILED),
        h("button", { type: "button", class: "runners-btn", id: "runners-licences-retry", "data-testid": "runners-licences-retry", onClick: onRetry }, "Retry")]
    : state.items.length === 0 ? [h("p", { class: "runners-muted", "data-testid": "runners-licences-none" }, NO_LICENCE_YET)]
    : [h("ul", null, state.items.map((l) => {
        const line = licenceLine(l, nowMs);
        return h("li", { class: line.bad ? "runners-error" : "runners-muted", "data-testid": "runners-licence" }, line.text);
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
