// D#37 WS-F6: the Budget & Billing app. Shows the plan, the three monthly budgets with
// spend against each, the plan list, the billing standing, and the "share public figures"
// switch; an owner or admin can change the model budget, and an owner can subscribe.
//
// Rules this file keeps (D#37 C19e / C21 / C28 / C31 / C39):
//   * Every number shown comes from the API (usage, budgets, account, the plan list). This
//     file adds, subtracts and compares none of them; it only formats them.
//   * Errors are this file's own fixed sentences. error.message is never displayed.
//   * There is no 401 branch: a lost session is the shell's business.
//   * The live client is the only source of updates: `budget.exhausted` re-reads usage,
//     `refresh` re-reads everything. No timer of its own. Both subscriptions end when the
//     shell hides the window and come back (with one re-read) when it is shown again.
//   * Owner-only and admin-only controls are not rendered for anyone else. The server's 403
//     stays the enforcement.
//   * Every node is built with the shared h(); nothing here parses markup.
import { on, onRefresh } from "../../core/cloud-live.js";
import { h, confirmAction, surfaceOn, usd as money } from "../_lib/dom.js"; // money: 600 -> $600.00, 12.3456 -> $12.3456; the one currency formatter every screen shares
import { api, ApiFailure, createRetryGate, isRateLimited, retryWords, waitSeconds, isBillingRedirect, BILLING_REDIRECT_HOSTS } from "../_lib/api.js";
export { isBillingRedirect, BILLING_REDIRECT_HOSTS }; // the shared check lives in _lib/api.js; re-exported for the redirect test

const USAGE = "/api/v1/usage";
const BUDGETS = "/api/v1/budgets";
const ACCOUNT = "/api/v1/account";
const SETTINGS = "/api/v1/account/settings";
const PLANS = "/api/plans";
const CHECKOUT = "/api/v1/billing/checkout-session";
const PORTAL = "/api/v1/billing/portal-session";
const ENGINE = "/api/v1/billing/engine";
const MACHINES = "/api/v1/billing/machines";
const ENGINE_QTY = "/api/v1/billing/engine-quantity";
// Fixed relative paths: the server accepts only plain absolute paths on this app.
const BACK_PATH = "/";

const GENERIC = "That didn't work. Try again.";
const NETWORK = "The server could not be reached.";
const FORBIDDEN = "Only owners and admins can change this.";
const RATE_LIMITED = "Too many tries. ";
const BUDGET_RANGE = "Enter an amount from 1.00 to 100,000.00 with at most 2 decimals.";
const LOAD_FAILED = "Some of this page could not be loaded.";
// The plan data setting is missing on the server: not a load failure to retry, a state to show (D#536).
const PLANS_UNAVAILABLE = "Plans are unavailable right now.";

const STATUS_TEXT = {
  active: "Active",
  past_due: "Payment overdue",
  paused: "Paused",
  model_key_broken: "Model key broken",
  unsubscribed: "No subscription",
  cancelled: "Cancelled",
};
// D#69 B18: the reason text is keyed by the status the account read returns.
const STATUS_BANNER = {
  past_due: "A payment failed. The workspace stays open for a short grace period. Update the payment method to keep it open.",
  paused: "This account is paused. No new work starts until it is resumed.",
  model_key_broken: "The model key is broken. Replace it in the Model Key app to get work running again.",
};
const EXHAUSTED = "A budget is used up. Work that needs it is refused until the budget is raised or the month resets.";

const BUDGET_VIEWS = [
  ["model", "Model"],
  ["foreground_compute", "Foreground compute"],
  ["background_compute", "Background compute"],
];


function failureSentence(e) {
  if (!(e instanceof ApiFailure)) return GENERIC;
  if (e.status === 0) return NETWORK;
  if (e.status === 403) return FORBIDDEN;
  if (e.status === 429) return RATE_LIMITED + retryWords(waitSeconds(e));
  return GENERIC;
}

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

/** "2026-10-01T00:00:00.000Z" -> "Oct 1, 2026" (UTC, so the day is the same for everyone); "" when it is not a date. */
function dateWords(iso) {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

/** "2026-10-01T00:00:00.000Z" -> "Month starting Oct 1, 2026."; "" when it is not a readable date. */
export function periodWords(iso) {
  const d = dateWords(iso);
  return d ? "Month starting " + d + "." : "";
}

const MODEL_NOT_SET = "Not set";
const RESERVED_WORDS = "Reserved is money held for work that is still running. It is released when that work finishes.";

function planLimits(p) {
  const parts = [p.repo_limit === null ? "Unlimited repos" : "Up to " + p.repo_limit + (p.repo_limit === 1 ? " repo" : " repos")];
  if (p.always_on_security_reviewer) parts.push("always-on security reviewer");
  if (p.priority_queue) parts.push("priority queue");
  return parts.join(", ");
}

// ── D#845 ON-22c: the Engines row. Read from the account's synced state (GET /api/v1/billing/engine), changed through the two billing routes, re-read after every answer. ──
// The one place this file does arithmetic: plus and minus send the synced total +1 or -1 (the server decides whether it is allowed); nothing shown is computed from a click.
export const ENGINE_COPY = {
  loading: "Loading engines...",
  failed: "Engines couldn't be loaded.",
  none: "No Engine plan yet.",
  ownerOnly: "Only the account owner can change engines.",
  parkFirst: "Park or stop an engine to go lower.",
  pastDue: "Payment overdue. Engines keep running through the grace period, then stop.",
  notPaying: "The subscription isn't being paid right now. Settle the payment in the billing portal.",
  endedOn: (date) => "The Engine plan ended on " + date + ". Choose plan to start again.",
  ended: "The Engine plan has ended.",
  alreadyHeld: "You already have the Engine plan.",
  added: "Engine added. This updates when the provider confirms the change.",
  removed: "Engine removed. The unused part of this month is credited to your next invoice.",
  paymentPending: "The charge wasn't collected, so nothing changed. Update your payment method and try again.",
  noSubscription: "This account has no paying plan yet.",
  // FU-187: shown to owners and admins only (the server sends over_paid false to everyone else).
  // Only an owner can change the quantity, so an admin is told to ask one.
  overPaid: (paid, live, owner) => "You're paying for " + paid + " engine" + (paid === 1 ? "" : "s") + " but " + live + " " + (live === 1 ? "is" : "are") + " running. " + (owner ? "Add engines or stop a machine." : "Ask an owner to add engines or stop a machine."),
};
// FU-457: an account with no paid hosted plan sees the entry tier's allowances here, but hosted runs are refused until a plan is paid. `budgets.plan` is then that
// entry tier, which a paid Starter account also reports, so the server's `hosted_plan_paid` is the only thing that tells the two apart.
export const UNPAID_NOTE = {
  base: "These starter figures are what this account gets once a plan is paid. Hosted runs are off until then.",
  owner: " Choose a plan from the list below.",
  ownerPortal: " Choose a plan in Manage billing.",
  other: " Ask an owner to choose a plan.",
};
export const NO_PLAN_PAID = "No plan paid yet";
/** The note for a budgets body, or null. Only an explicit `false` shows it: a body without the field (not read yet, or an older server) says nothing. `viewer` is { owner, subscribed, partnerBilled }. */
export function unpaidPlanNote(budgets, viewer = {}) {
  if (!budgets || budgets.hosted_plan_paid !== false) return null;
  if (viewer.owner !== true) return { text: UNPAID_NOTE.base + UNPAID_NOTE.other, portal: false };
  if (viewer.partnerBilled === true) return { text: UNPAID_NOTE.base, portal: false };
  return viewer.subscribed === true ? { text: UNPAID_NOTE.base + UNPAID_NOTE.ownerPortal, portal: true } : { text: UNPAID_NOTE.base + UNPAID_NOTE.owner, portal: false };
}
export const PLAN_PENDING = "Loading...";
export const PLAN_UNAVAILABLE = "Unavailable";
/**
 * The plan id that may be named: the budgets' own, and only once they say a hosted plan is paid. Never the account's stored plan, which is a past or default
 * value for an account that pays for none, so while the budgets are unread, failed or say unpaid there is no plan to name (null).
 */
export function shownPlanId(budgets) {
  if (!budgets || budgets.hosted_plan_paid === false) return null;
  return budgets.plan || null;
}
/** What the Plan row says when there is no plan to name: pending, failed, or no plan paid. */
export function noPlanWords(budgets, failed) {
  if (budgets) return NO_PLAN_PAID;
  return failed === true ? PLAN_UNAVAILABLE : PLAN_PENDING;
}
/** Subscribe answered 402 `payment_pending`: an earlier change still waits for its payment. The second sentence names the control only where it is on screen. */
export const PAYMENT_PENDING = "An earlier change is waiting for payment, so nothing changed. Finish or update the payment, then try again.";
export const PAYMENT_PENDING_BILLING = "An earlier change is waiting for payment, so nothing changed. Finish or update the payment in Manage billing, then try again.";
/** A refused change, by the server's closed `code` first and then by status; `hint` says what the row then offers. Nothing the server wrote is shown. */
export const ENGINE_REFUSED = {
  engine_quantity_in_use: { text: "More engines are running than that number. Park or stop an engine first." },
  no_subscription: { text: ENGINE_COPY.noSubscription, hint: "no_subscription" },
  subscription_not_paying: { text: ENGINE_COPY.notPaying, hint: "not_paying" },
  payment_pending: { text: ENGINE_COPY.paymentPending, hint: "payment" },
  plan_price_updating: { text: "This plan's price is being updated; try again shortly." },
  tax_unavailable: { text: "Tax could not be worked out for this purchase, so nothing was charged. Try again shortly; if it keeps happening, contact support." },
  already_subscribed: { text: "This account already has that plan. Use plus or minus to change the number of engines." },
};
export const ENGINE_BY_STATUS = { 403: "Only the account owner can change the Engine plan.", 422: "That quantity isn't accepted." };
export const ENGINE_FAILED = "The Engine plan couldn't be changed. Try again.";
export function engineRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (Object.hasOwn(ENGINE_REFUSED, code)) return ENGINE_REFUSED[code];
  const status = e && typeof e.status === "number" ? e.status : 0;
  return { text: Object.hasOwn(ENGINE_BY_STATUS, status) ? ENGINE_BY_STATUS[status] : ENGINE_FAILED };
}
/** The question asked before more engines are bought, or null when the price can't be read (then nothing is sent). Every figure comes from the synced read; the total is the one the click asks for. */
export function engineRaiseQuestion(body, total) {
  const price = body && body.price_usd_month;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || !Number.isInteger(total) || total < 1) return null;
  const each = Number.isInteger(price) ? "$" + price : money(price);
  return "Add an engine? You will pay for " + total + " engine" + (total === 1 ? "" : "s") + " at " + each + " a month each, plus any sales tax or VAT. The extra engine is charged now, prorated for the rest of this month, and renews monthly.";
}
export const ENGINE_PRICE_UNREADABLE = "The engine price couldn't be read, so nothing was changed. Try again in a moment.";
/** Raising asks first and posts only on an explicit yes. Lowering is a credit (the server refuses a total below the engines running, so none is stopped) and posts at once. Returns "posted", "declined" or "no_price". */
export async function changeEngineTotal(body, step, { confirm, post, read }) {
  // `step` is +1 or -1: the button's own direction. The route sets an ABSOLUTE total, so the number sent is the freshly read paid count plus the step, never a count drawn earlier; the direction never comes from a stored count, which a background read may have moved.
  let cur = body;
  for (let i = 0; i < 3; i++) {
    const want = cur.paid_quantity + step;
    if (step > 0) {
      const question = engineRaiseQuestion(cur, want);
      if (question === null) return "no_price";
      if ((await confirm(question)) !== true) return "declined";
    }
    const fresh = await read();
    if (!fresh || !Number.isInteger(fresh.paid_quantity)) return "moved";
    // A raise also needs the price the person saw: a changed price asks again instead of charging a price they did not see.
    if (fresh.paid_quantity === cur.paid_quantity && (step < 0 || fresh.price_usd_month === cur.price_usd_month)) {
      await post(want);
      return "posted";
    }
    cur = fresh; // the count moved while the question was open: ask again with the new total
  }
  return "moved";
}
const priceWords = (n) => (typeof n === "number" && Number.isFinite(n) ? (Number.isInteger(n) ? "$" + n : money(n)) + " a month per live engine" : "");

/**
 * What the row says and offers for a read body. `ui` is { failed, hint, closed }: a failed read, the standing a refusal just taught (`no_subscription`, `not_paying`, `payment`),
 * and the sentence for an engine that takes nothing new, with which neither "Choose plan" nor "+" is offered (lowering and the portal stay).
 * Returns null when the row is hidden, else { kind, price, paid, live, lines, choose, portal, plus, minus, hint, retry }; plus/minus are null or { disabled }.
 */
export function engineModel(body, ui = {}) {
  if (ui.failed) return { kind: "failed", lines: [ENGINE_COPY.failed], retry: true };
  if (!body) return { kind: "loading", lines: [ENGINE_COPY.loading] };
  if (body.offered !== true) return null;
  const owner = body.can_change === true;
  const kind = ui.hint === "not_paying" ? "not_paying" : body.state;
  const m = { kind, price: priceWords(body.price_usd_month), paid: kind === "ended" || kind === "none" ? null : body.paid_quantity, live: body.live_count, overPaid: body.over_paid === true && Number.isInteger(body.paid_quantity) && Number.isInteger(body.live_count) ? ENGINE_COPY.overPaid(body.paid_quantity, body.live_count, body.can_change === true) : "", lines: [], choose: false, portal: false, plus: null, minus: null, hint: "", retry: false };
  const atMin = body.paid_quantity <= body.min_quantity;
  if (kind === "none") m.lines.push(ENGINE_COPY.none);
  else if (kind === "ended") m.lines.push(!ui.closed && dateWords(body.ended_at) ? ENGINE_COPY.endedOn(dateWords(body.ended_at)) : ENGINE_COPY.ended);
  else if (kind === "past_due") m.lines.push(ENGINE_COPY.pastDue);
  else if (kind === "not_paying") m.lines.push(ENGINE_COPY.notPaying);
  if (!owner) {
    m.lines.push(ENGINE_COPY.ownerOnly);
    return m;
  }
  if (kind === "none" || kind === "ended" || ui.hint === "no_subscription") m.choose = true;
  if (kind === "past_due" || kind === "not_paying" || ui.hint === "payment") m.portal = true;
  if (kind === "active" || kind === "past_due" || kind === "not_paying") {
    const frozen = kind === "not_paying";
    m.plus = { disabled: frozen || kind === "past_due" || body.paid_quantity >= body.max_quantity };
    m.minus = { disabled: frozen || atMin };
    if (!frozen && atMin && body.live_count > 0) m.hint = ENGINE_COPY.parkFirst;
  }
  if (ui.closed && (m.choose || m.plus)) {
    delete m.choose;
    delete m.plus;
    m.lines.push(ui.closed);
  }
  return m;
}

/** The row as DOM. `act` is { total(n), choose(), portal(), retry() }; `notice` is the one live-region node, kept by the caller so a redraw never re-announces. */
export function engineNode(m, body, act, notice, busy) {
  if (!m) return null;
  const btn = (id, label, props, onClick) => h("button", { type: "button", class: "bb-btn", "data-testid": "bb-engine-" + id, "data-hold": props.hold ? "1" : "0", disabled: busy || props.hold, onClick, ...(props.aria ? { "aria-label": props.aria } : {}) }, label);
  return h("section", { class: "bb-card", "data-testid": "bb-engines", "data-state": m.kind },
    h("h3", { class: "bb-title" }, "Engines"),
    m.kind === "loading" ? h("p", { class: "bb-muted", "data-testid": "bb-engine-loading" }, ...m.lines) : null,
    m.kind === "failed" ? h("p", { class: "bb-muted", role: "alert", "data-testid": "bb-engine-failed" }, m.lines[0] + " ", btn("retry", "Try again", {}, act.retry)) : null,
    m.kind === "loading" || m.kind === "failed" ? null : [
      m.overPaid ? h("p", { class: "bb-muted", role: "alert", "data-testid": "bb-engine-overpaid" }, m.overPaid) : null,
      m.price ? h("p", { class: "bb-muted", "data-testid": "bb-engine-price" }, m.price) : null,
      h("dl", { class: "bb-facts" },
        m.paid === null ? null : h("div", { class: "bb-row" }, h("dt", { class: "bb-label" }, "Engines paid for:"), h("dd", { class: "bb-value", "data-testid": "bb-engine-paid" }, String(body.paid_quantity))),
        h("div", { class: "bb-row" }, h("dt", { class: "bb-label" }, "Engines live:"), h("dd", { class: "bb-value", "data-testid": "bb-engine-live" }, String(body.live_count)))),
      m.paid === null ? null : h("p", { class: "bb-muted", "data-testid": "bb-engine-summary" }, body.paid_quantity + " paid, " + body.live_count + " live"),
      m.lines.map((t) => h("p", { class: "bb-muted", "data-testid": "bb-engine-line" }, t)),
      h("div", { class: "bb-inline" },
        m.minus ? btn("minus", "-", { hold: m.minus.disabled, aria: "Remove an engine" }, () => act.total(-1)) : null,
        m.plus ? btn("plus", "+", { hold: m.plus.disabled, aria: "Add an engine" }, () => act.total(1)) : null,
        m.choose ? btn("choose", "Choose plan", {}, act.choose) : null,
        m.portal ? btn("portal", "Open billing portal", {}, act.portal) : null),
      m.hint ? h("p", { class: "bb-muted", "data-testid": "bb-engine-hint" }, m.hint) : null,
    ],
    notice);
}

// ── D#845 MC-11b: the machine figures (GET /api/v1/billing/machines). The server computes every number: hours, costs, totals, tokens and the API-price dollars.
// This code only prints them: no sum, no product, no percentage. Money arrives as a decimal string and is shown by string edits alone (a symbol, and the
// four-decimal tail trimmed to two when it is zero), never converted to a float.
export const MACHINE_COPY = {
  heading: "Machines",
  loading: "Loading machine costs...",
  failed: "Machine costs couldn't be loaded.",
  serversTitle: "Servers this month",
  noServers: "No servers rented this month.",
  usageTitle: "Claude usage this month",
  noUsage: "No Claude usage from your machines this month.",
  noPrice: "No API price for these models.",
  noServerPrice: "No price on record for these servers.",
  partPrice: "Some models have no API price, so the figure covers the priced part only.",
  removedProject: "Removed project",
  unnamedMachine: "Unnamed machine",
  noProject: "No project",
  unpriced: (n) => (n === 1 ? "1 server has no price on record and isn't counted." : n + " servers have no price on record and aren't counted."),
};
const SYMBOLS = { EUR: "\u20ac", USD: "$", GBP: "\u00a3" };
/** "12.3400" EUR -> "\u20ac12.34"; "12.3456" stays four places. String edits only. */
export function moneyText(amount, currency) {
  const trimmed = String(amount).replace(/(\.\d\d)00$/, "$1");
  return Object.hasOwn(SYMBOLS, currency) ? SYMBOLS[currency] + trimmed : trimmed + " " + currency;
}
/** Whole tokens with thousands separators, by string edits (the count is a decimal string, possibly past 2^53). */
export function tokenText(count) {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
const tokenLine = (u) =>
  tokenText(u.input_tokens) + " in, " + tokenText(u.output_tokens) + " out, " + tokenText(u.cache_read_tokens) + " cache read, " + tokenText(u.cache_write_tokens) + " cache write";
const dollarsText = (u) => (u.api_equivalent_usd === null ? MACHINE_COPY.noPrice : "\u2248 " + money(u.api_equivalent_usd) + " " + "at API prices" + (u.priced ? "" : " (partial)"));
const asOfText = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : "As of " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/** The Machines card as DOM. `ui` is { failed }; `act` is { retry }. */
export function machineSpendNode(body, ui, act) {
  const t = (id, text, cls) => h("p", { class: cls || "bb-muted", "data-testid": id }, text);
  const head = h("h3", { class: "bb-title" }, MACHINE_COPY.heading);
  const sound = (b) => b && b.servers && (b.servers.servers === null || Array.isArray(b.servers.servers)) && Array.isArray(b.servers.totals) && b.usage && Array.isArray(b.usage.machines);
  if ((ui && ui.failed) || (body && !sound(body))) {
    return h("section", { class: "bb-card", "data-testid": "bb-machines", "data-state": "failed" }, head,
      h("p", { class: "bb-muted", role: "alert", "data-testid": "bb-machines-failed" }, MACHINE_COPY.failed + " ",
        h("button", { type: "button", class: "bb-btn", "data-testid": "bb-machines-retry", onClick: act.retry }, "Try again")));
  }
  if (!body) return h("section", { class: "bb-card", "data-testid": "bb-machines", "data-state": "loading" }, head, t("bb-machines-loading", MACHINE_COPY.loading));
  const sv = body.servers;
  const us = body.usage;
  // A member gets the totals without the per-server rows (`servers.servers` is null); an owner or admin gets both.
  const anyServers = sv.servers === null ? sv.totals.length > 0 || sv.unpriced_count > 0 : sv.servers.length > 0;
  return h("section", { class: "bb-card", "data-testid": "bb-machines", "data-state": "ready" }, head,
    asOfText(body.as_of) ? t("bb-machines-asof", asOfText(body.as_of)) : null,
    h("h4", { class: "bb-title" }, MACHINE_COPY.serversTitle),
    !anyServers ? t("bb-servers-empty", MACHINE_COPY.noServers) : [
      sv.totals.length === 0
        ? t("bb-servers-total", MACHINE_COPY.noServerPrice)
        : h("p", { "data-testid": "bb-servers-total" }, sv.totals.map((x) => moneyText(x.amount, x.currency)).join(" + ")),
      t("bb-servers-note", sv.note + "."),
      sv.estimate_note ? t("bb-servers-estimate", sv.estimate_note + ".") : null,
      sv.unpriced_count > 0 ? t("bb-servers-unpriced", MACHINE_COPY.unpriced(sv.unpriced_count)) : null,
      sv.servers === null ? null : h("ul", { class: "bb-list", "data-testid": "bb-servers-list" }, sv.servers.map((s) =>
        h("li", { "data-testid": "bb-server" }, s.name + ": " + s.hours + " h" + (s.running ? "" : " (deleted)") + ", " + (s.cost === null ? "no price on record" : moneyText(s.cost, s.currency) + (s.estimate ? " (estimate)" : ""))))),
    ],
    h("h4", { class: "bb-title" }, MACHINE_COPY.usageTitle),
    us.machines.length === 0 ? t("bb-usage-empty", MACHINE_COPY.noUsage) : [
      h("p", { "data-testid": "bb-usage-total" }, dollarsText(us)),
      t("bb-usage-tokens", tokenLine(us)),
      us.priced || us.api_equivalent_usd === null ? null : t("bb-usage-partial", MACHINE_COPY.partPrice),
      h("ul", { class: "bb-list", "data-testid": "bb-usage-machines" }, us.machines.map((m) =>
        h("li", { "data-testid": "bb-usage-machine" },
          h("strong", {}, m.name || MACHINE_COPY.unnamedMachine), ": " + dollarsText(m), h("br"), tokenLine(m),
          typeof m.paid_note === "string" && m.paid_note !== "" ? h("div", { class: "bb-muted", "data-testid": "bb-usage-paid" }, m.paid_note + ".") : null,
          h("ul", { class: "bb-list" }, m.projects.map((p) =>
            h("li", { "data-testid": "bb-usage-project" }, (p.repo_id === null ? MACHINE_COPY.noProject : p.name || MACHINE_COPY.removedProject) + ": " + dollarsText(p), h("br"), tokenLine(p))))))),
    ]);
}

export function mountBudgetBilling(host) {
  // D#893 PR-8b: the hosted parts (plan row, plan list, model and compute budgets, public-figures switch) are there only for an account with hosted plans. The Engine row, the
  // machines' own spend and the billing status are not hosted parts. The server hides the same fields from usage and refuses budgets and plans for such an account.
  const hosted = () => surfaceOn("hosted_plans");
  const abort = new AbortController();
  const state = {
    usage: undefined,
    budgets: undefined,
    account: undefined,
    engine: undefined,
    machines: undefined,
    engineHint: "",
    plans: undefined,
    plansUnavailable: false,
    failed: {},
    isAdmin: false,
    busy: false,
    exhausted: false,
    dirty: false,
    modelError: "",
  };
  const gen = {};
  let destroyed = false;
  const uid = "bb" + Math.random().toString(36).slice(2, 8);

  // Focusable so a keyboard user can scroll it even when nothing inside is interactive (a member's view).
  const root = h("div", { class: "bb-app", role: "region", "aria-label": "Budget and billing", tabindex: "0", "data-testid": "bb-app" });
  const noticeEl = h("p", { class: "bb-notice", role: "status", "aria-live": "polite", "data-testid": "bb-notice" });
  const bannerHost = h("div", { "data-testid": "bb-banners" });
  // Live regions stay in the page and only their text changes, so a redraw never announces the same thing twice.
  const statusLive = h("div", { role: "status", "aria-live": "polite", "data-testid": "bb-status-live" });
  const exhaustedEl = h("p", { class: "bb-banner bb-banner-error", role: "alert", "data-testid": "bb-exhausted" });
  const loadErrText = document.createTextNode("");
  const loadErrEl = h(
    "p",
    { class: "bb-banner", role: "alert", "data-testid": "bb-load-error" },
    loadErrText,
    h("button", { type: "button", class: "bb-btn", "data-testid": "bb-retry", onClick: () => loadAll() }, "Try again")
  );
  const partnerEl = h("div", { class: "bb-muted", role: "status", "aria-live": "polite", "data-testid": "bb-partner" });
  const planHost = h("div");
  const usageHost = h("div");
  const modelHost = h("div");
  const plansHost = h("div");
  const engineHost = h("div");
  const machinesHost = h("div");
  // Kept for good: a redraw replaces the row but never this node, so an answer is announced once.
  const engineNotice = h("p", { class: "bb-muted", role: "status", "aria-live": "polite", "data-testid": "bb-engine-notice" });
  const shareHost = h("div");
  root.append(noticeEl, bannerHost, planHost, usageHost, modelHost, partnerEl, plansHost, engineHost, machinesHost, shareHost);
  host.replaceChildren(root);

  function paintNotice(text, isError) {
    noticeEl.textContent = text || "";
    noticeEl.className = "bb-notice" + (text ? " bb-notice-on" : "") + (isError ? " bb-notice-error" : "");
  }
  // Any message other than the countdown takes the notice over; the countdown then stops repainting it.
  let waitOwnsNotice = false;
  function setNotice(text, isError) {
    waitOwnsNotice = false;
    paintNotice(text, isError);
  }

  // ── the wait after a 429 on Subscribe or Manage billing: "Try again in N seconds", those buttons off until it ends ──
  // The server's cap is per account and shared by both, so neither can succeed during the wait.
  const waiting = () => gate.remaining > 0;
  let announced = false;
  const gate = createRetryGate({
    onChange(remaining) {
      if (destroyed) return;
      if (waitOwnsNotice) {
        // Announce the wait once; the per-second repaints stay out of the screen reader's live region.
        noticeEl.setAttribute("aria-live", announced ? "off" : "polite");
        announced = true;
        paintNotice(remaining > 0 ? RATE_LIMITED + retryWords(remaining) : "", remaining > 0);
        if (remaining === 0) {
          noticeEl.setAttribute("aria-live", "polite");
          waitOwnsNotice = false;
        }
      }
      syncWaitControls();
    },
  });
  function startWait(e) {
    announced = false;
    waitOwnsNotice = true;
    gate.start(waitSeconds(e));
  }
  /** Only the two controls change on a tick, so the view is not rebuilt and focus stays where it is. */
  function syncWaitControls() {
    for (const el of root.querySelectorAll('[data-testid="bb-portal"], [data-testid="bb-resume"], [data-testid^="bb-subscribe-"], [data-testid^="bb-change-"]')) el.disabled = state.busy || waiting();
    for (const el of root.querySelectorAll('[data-testid^="bb-engine-"][data-hold]')) el.disabled = state.busy || waiting() || el.getAttribute("data-hold") === "1";
  }

  // ── data ──────────────────────────────────────────────────────────────

  async function read(key, path) {
    const mine = (gen[key] = (gen[key] || 0) + 1);
    try {
      const v = await api("GET", path, undefined, abort.signal);
      if (destroyed || mine !== gen[key]) return;
      state[key] = v;
      state.failed[key] = false;
      if (key === "plans") state.plansUnavailable = false;
    } catch (e) {
      if (destroyed || mine !== gen[key] || (e && e.name === "AbortError")) return;
      if (key === "plans" && e && e.code === "plan_data_unavailable") {
        state.plans = undefined;
        state.plansUnavailable = true;
        state.failed[key] = false;
        return;
      }
      state.failed[key] = true;
    }
  }

  async function loadRole() {
    try {
      const me = await api("GET", "/api/cloud/auth/me", undefined, abort.signal);
      if (!destroyed) state.isAdmin = !!(me && me.is_admin === true);
    } catch {
      state.isAdmin = false; // cosmetic only: the server's 403 stays authoritative
    }
    render();
  }

  const loadAll = () => {
    state.engineHint = ""; // what a refusal taught lasts until the next full read
    // The budgets are asked for only with hosted plans: the server refuses them otherwise, and that refusal must not read as a failed load. The plan read always goes: without hosted
    // plans it answers an empty list, but its `viewer` (owner, partner-billed) still decides what the billing status offers, and plansView() draws no list from it.
    return Promise.all([read("usage", USAGE), hosted() ? read("budgets", BUDGETS) : undefined, read("account", ACCOUNT), read("plans", PLANS), read("engine", ENGINE), read("machines", MACHINES)]).then(render);
  };
  const loadUsage = () => read("usage", USAGE).then(render);
  const loadEngine = () => read("engine", ENGINE).then(render);

  // ── actions ───────────────────────────────────────────────────────────

  async function run(fn, focusId) {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      await fn();
    } catch (e) {
      if (!destroyed && !(e && e.name === "AbortError")) setNotice(failureSentence(e), true);
    } finally {
      state.busy = false;
      render();
      // Only a save that failed returns to the field; a stale error must not pull focus off the switch or the portal button.
      const id = state.modelError && focusId === "bb-model-save" ? "bb-model-input" : focusId;
      const target = id && root.querySelector(`[data-testid="${id}"]`);
      if (target && !destroyed) target.focus();
    }
  }

  function goTo(url) {
    // Only Stripe's Checkout and portal hosts, or this app's own success path, are followed.
    if (isBillingRedirect(url, window.location.origin)) window.location.assign(new URL(url).href);
    else throw new ApiFailure(0, "bad_link", GENERIC);
  }

  function subscribePlan(id) {
    run(async () => {
      setNotice("");
      try {
        const res = await api("POST", CHECKOUT, { plan: id, success_path: BACK_PATH, cancel_path: BACK_PATH }, abort.signal);
        if (res && res.already_held === true) {
          setNotice("You already have this plan.");
          loadAll();
          return;
        }
        if (res && res.added === true) {
          // The plan joined the subscription already paid for: no page to go to; say so and read again.
          setNotice("Plan added. This updates when the provider confirms the change.");
          loadAll();
          return;
        }
        goTo(res && res.url);
      } catch (e) {
        if (isRateLimited(e)) {
          startWait(e);
        } else if (e instanceof ApiFailure && e.status === 409) {
          setNotice("This account already has a subscription. Use Manage billing to change it.", true);
        } else if (e instanceof ApiFailure && e.status === 403) {
          setNotice("Only the account owner can subscribe.", true);
        } else if (e instanceof ApiFailure && e.status === 402 && e.code === "payment_pending") {
          setNotice(isOwner() && !partnerBilled() ? PAYMENT_PENDING_BILLING : PAYMENT_PENDING, true);
        } else if (e && e.name !== "AbortError") {
          setNotice("Checkout couldn't be opened. Try again.", true);
        }
      }
    }, "bb-subscribe-" + id);
  }

  // `flow` is "change_plan" for a plan switch: the same portal, opened on its plan-change screen. Anything else is the portal home.
  function openPortal(flow, focusId) {
    run(async () => {
      setNotice("");
      try {
        const res = await api("POST", PORTAL, flow === "change_plan" ? { return_path: BACK_PATH, flow } : { return_path: BACK_PATH }, abort.signal);
        goTo(res && res.url);
      } catch (e) {
        if (isRateLimited(e)) startWait(e);
        else if (e instanceof ApiFailure && e.status === 403) setNotice("Only the account owner can open billing.", true);
        else if (e instanceof ApiFailure && e.status === 409) setNotice("This account has no billing account yet.", true);
        else if (e && e.name !== "AbortError") setNotice("The billing page couldn't be opened. Try again.", true);
      }
    }, focusId || "bb-portal");
  }

  // The engine change routes answer for the owner only. After every answer, good or refused, the row reads the synced state again: what it shows is never a number worked out from the click.
  function changeEngines(step) {
    const raising = step > 0;
    run(async () => {
      state.engineHint = "";
      engineNotice.textContent = "";
      try {
        const out = await changeEngineTotal(state.engine, step, { confirm: (question) => confirmAction(question, { cancelFirst: true }), read: () => api("GET", ENGINE, undefined, abort.signal), post: (q) => api("POST", ENGINE_QTY, { quantity: q }, abort.signal) });
        if (out === "no_price") engineNotice.textContent = ENGINE_PRICE_UNREADABLE;
        else if (out === "moved") engineNotice.textContent = "The number of engines changed while you were deciding, so nothing was changed. Check the count and try again.";
        else if (out === "posted") engineNotice.textContent = raising ? ENGINE_COPY.added : ENGINE_COPY.removed;
        else return; // declined: nothing was sent, nothing to re-read
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        if (isRateLimited(e)) startWait(e);
        else {
          const r = engineRefusal(e);
          state.engineHint = r.hint || "";
          engineNotice.textContent = r.text;
        }
      }
      await read("engine", ENGINE);
    }, "bb-engine-" + (raising ? "plus" : "minus"));
  }

  // "Choose plan": the checkout Onboarding uses. A subscription that is paid takes the engine as an item and the answer is this app's own address.
  function chooseEngines() {
    run(async () => {
      state.engineHint = "";
      engineNotice.textContent = "";
      try {
        const res = await api("POST", CHECKOUT, { plan: "engine", quantity: 1, success_path: BACK_PATH, cancel_path: BACK_PATH }, abort.signal);
        if (res && res.already_held === true) {
          // Nothing was written: the subscription already holds the engines, and the server mirrored that read. Say so and read the row again.
          engineNotice.textContent = ENGINE_COPY.alreadyHeld;
          await read("engine", ENGINE);
          return;
        }
        if (res && res.added === true) {
          // The engine joined the subscription already paid for: no page to go to. Say so and read the row again (a reload would offer "Choose plan" again until the provider's confirmation lands).
          engineNotice.textContent = ENGINE_COPY.added;
          await read("engine", ENGINE);
          return;
        }
        goTo(res && res.url);
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        if (isRateLimited(e)) startWait(e);
        else {
          const r = engineRefusal(e instanceof ApiFailure ? e : null);
          state.engineHint = r.hint || "";
          engineNotice.textContent = r.text;
          await read("engine", ENGINE);
        }
      }
    }, "bb-engine-choose");
  }

  function setShare(value) {
    run(async () => {
      setNotice("");
      const res = await api("PATCH", SETTINGS, { share_public_figures: value }, abort.signal);
      state.account = { ...state.account, share_public_figures: !!(res && res.share_public_figures) };
      setNotice(state.account.share_public_figures ? "Public figures are shared." : "Public figures are not shared.");
    }, "bb-share");
  }

  function saveModel(ev) {
    ev.preventDefault();
    if (state.busy) return;
    const raw = modelInput.value.trim();
    // The route's rules: 1.00 to 100000.00, at most two decimals.
    const n = /^\d{1,6}(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= 1 && n <= 100000)) {
      state.modelError = BUDGET_RANGE;
      render();
      modelInput.focus();
      return;
    }
    state.modelError = "";
    run(async () => {
      try {
        state.budgets = await api("PATCH", BUDGETS, { model_usd_month: n }, abort.signal);
        state.dirty = false;
        state.exhausted = false;
        setNotice("Model budget saved.");
        loadUsage();
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        if (e instanceof ApiFailure && e.status === 422) state.modelError = BUDGET_RANGE;
        else throw e;
      }
    }, "bb-model-save");
  }

  function removeModel() {
    if (state.busy) return;
    state.modelError = "";
    run(async () => {
      state.budgets = await api("PATCH", BUDGETS, { model_usd_month: null }, abort.signal);
      state.dirty = false;
      setNotice("Model budget removed.");
      loadUsage();
    }, "bb-model-remove");
  }

  // ── the model budget form: built once, so a live refresh never disturbs what is typed ──

  const modelInput = h("input", {
    class: "bb-input",
    id: uid + "-model",
    type: "text",
    inputmode: "decimal",
    autocomplete: "off",
    "aria-describedby": uid + "-model-help " + uid + "-model-err",
    "data-testid": "bb-model-input",
    onInput: () => {
      state.dirty = true;
    },
  });
  const modelErr = h("p", { class: "bb-field-error", id: uid + "-model-err", role: "alert", "data-testid": "bb-model-error" });
  const modelSave = h("button", { type: "submit", class: "bb-btn bb-btn-primary", "data-testid": "bb-model-save" }, "Save budget");
  const modelRemove = h("button", { type: "button", class: "bb-btn", "data-testid": "bb-model-remove", onClick: removeModel }, "Remove budget");
  const modelForm = h(
    "form",
    { class: "bb-form", "data-testid": "bb-model-form", noValidate: true, onSubmit: saveModel },
    h("label", { class: "bb-label", for: uid + "-model" }, "Monthly model budget (USD)"),
    h("div", { class: "bb-inline" }, modelInput, modelSave, modelRemove),
    h("p", { class: "bb-muted", id: uid + "-model-help" }, "From 1.00 to 100,000.00, at most 2 decimals."),
    modelErr
  );

  // ── views ─────────────────────────────────────────────────────────────

  const row = (label, value, testid, title) =>
    h("div", { class: "bb-row" }, h("dt", { class: "bb-label", title: title || null }, label), h("dd", { class: "bb-value", "data-testid": testid }, value));

  const planOf = (id) => (state.plans && Array.isArray(state.plans.plans) ? state.plans.plans.find((p) => p.id === id) : undefined);
  const viewer = () => (state.plans && state.plans.viewer) || {};
  const partnerBilled = () => !!(state.account && state.account.partner_billed) || viewer().partner_billed === true;

  // Only the owner opens the billing portal (the server allows no one else); everyone else is pointed at the owner.
  const isOwner = () => viewer().is_owner === true;
  // The plan named on this page comes from the budgets alone (see shownPlanId).
  const planId = () => shownPlanId(state.budgets);

  // An account holds a subscription to change when it is active or past due. A paused or key-broken account is
  // one only when a paid period was synced (those statuses are also set for accounts that never subscribed),
  // and an unsubscribed or cancelled one has nothing to change: it subscribes through Checkout.
  const subscribed = () => {
    const a = state.account;
    if (!a) return false;
    if (a.status === "active" || a.status === "past_due") return true;
    return (a.status === "paused" || a.status === "model_key_broken") && typeof a.current_period_end === "string";
  };
  const ending = () => subscribed() && !!state.account && state.account.cancel_at_period_end === true;
  const endsWords = () => {
    const d = dateWords(state.account && state.account.current_period_end);
    return d ? "Ends on " + d : "Ends at the end of the current period";
  };

  function portalButton() {
    if (!isOwner() || partnerBilled()) return null;
    return h(
      "button",
      { type: "button", class: "bb-btn", "data-testid": "bb-portal", disabled: state.busy || waiting(), onClick: () => openPortal() },
      "Manage billing"
    );
  }

  const statusText = h("p");
  const statusSlot = h("div");
  const statusBanner = h("div", { class: "bb-banner bb-banner-error", "data-testid": "bb-status-banner" }, statusText, statusSlot);
  const portalAsk = h("p", { "data-testid": "bb-portal-ask" }, "Ask an owner to manage billing.");

  const setText = (node, text) => {
    if (node.textContent !== text) node.textContent = text;
  };
  // Put exactly these nodes in this host, in order, touching only what differs, so a node that stays is never re-inserted.
  function reconcile(hostEl, nodes) {
    nodes.forEach((n, i) => {
      if (hostEl.children[i] !== n) hostEl.insertBefore(n, hostEl.children[i] || null);
    });
    while (hostEl.children.length > nodes.length) hostEl.lastElementChild.remove();
  }

  function syncBanners() {
    const a = state.account;
    const text = a && STATUS_BANNER[a.status];
    if (text) {
      setText(statusText, text);
      statusBanner.setAttribute("data-status", a.status);
      const control = partnerBilled() ? null : portalButton() || portalAsk;
      statusSlot.replaceChildren(...(control ? [control] : []));
    }
    reconcile(statusLive, text ? [statusBanner] : []);
    const nodes = [statusLive];
    if (state.exhausted) {
      setText(exhaustedEl, EXHAUSTED);
      nodes.push(exhaustedEl);
    }
    // The Engines row says its own read failed, beside a page that still works.
    if (Object.entries(state.failed).some(([k, v]) => v && k !== "engine" && k !== "machines")) {
      if (loadErrText.data !== LOAD_FAILED + " ") loadErrText.data = LOAD_FAILED + " ";
      nodes.push(loadErrEl);
    }
    reconcile(bannerHost, nodes);
    setText(partnerEl, state.account && state.plans && Array.isArray(state.plans.plans) && partnerBilled() ? "A partner bills this account, so there is nothing to buy here." : "");
  }

  function planView() {
    const a = state.account;
    if (!a) return h("p", { class: "bb-muted", "data-testid": "bb-loading" }, "Loading...");
    const shown = planId();
    const p = planOf(shown);
    const banner = STATUS_BANNER[a.status];
    return h(
      "section",
      { class: "bb-card", "aria-labelledby": uid + "-plan" },
      h("h3", { class: "bb-title", id: uid + "-plan" }, "Plan"),
      h(
        "dl",
        { class: "bb-facts" },
        hosted() ? row("Plan", shown === null ? noPlanWords(state.budgets, state.failed.budgets) : p ? cap(p.id) + " (" + money(p.price_usd_month) + " / month)" : cap(shown), "bb-plan") : null,
        row("Status", h("span", { class: "bb-pill bb-pill-" + a.status }, STATUS_TEXT[a.status] || "Unknown"), "bb-status"),
        ending() ? row("Subscription", endsWords(), "bb-ends") : null
      ),
      ending() && isOwner() && !partnerBilled()
        ? h(
            "button",
            { type: "button", class: "bb-btn", "data-testid": "bb-resume", "aria-label": "Resume the subscription", disabled: state.busy || waiting(), onClick: () => openPortal(undefined, "bb-resume") },
            "Resume"
          )
        : null,
      banner ? null : portalButton()
    );
  }

  // A model budget of 0 means none is set (the column default), which is not "you may spend nothing".
  // H3b hook: when a default model budget is applied at account creation, limit_usd arrives non-zero and this
  // stays false; nothing else here needs to change.
  const modelBudgetUnset = () => !!state.usage && !!state.usage.model && state.usage.model.limit_usd === 0;
  const operatorModel = () => !!state.account && state.account.model_source === "operator_subscription";

  /** The line under an unset model budget, and (for an owner or admin on their own key) the way to set one. */
  function modelNotSet() {
    if (operatorModel()) {
      return h("p", { class: "bb-muted", "data-testid": "bb-model-unset" }, "No model budget is needed: runs on this account use the operator subscription.");
    }
    const words = "Runs that use your own model key need a budget before they can start.";
    return h(
      "div",
      { "data-testid": "bb-model-unset" },
      h("p", { class: "bb-muted" }, state.isAdmin ? words : words + " Ask an owner or admin to set one."),
      state.isAdmin
        ? h(
            "button",
            { type: "button", class: "bb-btn", "data-testid": "bb-model-set", disabled: state.busy, onClick: () => modelInput.focus() },
            "Set budget"
          )
        : null
    );
  }

  function budgetCard([key, title]) {
    const b = state.usage[key];
    const unset = key === "model" && modelBudgetUnset();
    const scaling = key === "background_compute" ? planOf(planId()) : undefined;
    const bg = scaling && scaling.background_compute;
    return h(
      "section",
      { class: "bb-card", "data-testid": "bb-budget-" + key, "aria-labelledby": uid + "-" + key },
      h("h3", { class: "bb-title", id: uid + "-" + key }, title),
      h(
        "dl",
        { class: "bb-facts" },
        row("Spent", money(b.spent_usd), "bb-spent"),
        row("Reserved", money(b.reserved_usd), "bb-reserved", RESERVED_WORDS),
        row("Limit", unset ? MODEL_NOT_SET : money(b.limit_usd), "bb-limit")
      ),
      unset ? modelNotSet() : null,
      bg && bg.kind === "scaling"
        ? h(
            "p",
            { class: "bb-muted", "data-testid": "bb-scaling" },
            "The plan sets " + money(bg.base_usd_month) + " plus " + money(bg.per_repo_usd_month) + " per repo, up to " + money(bg.ceiling_usd_month) + ". The limit above is for your current repo count."
          )
        : null
    );
  }

  function unpaidView() {
    const note = unpaidPlanNote(state.budgets, { owner: isOwner(), subscribed: subscribed(), partnerBilled: partnerBilled() });
    if (!note) return null;
    return h("div", { class: "bb-banner", role: "status", "data-testid": "bb-unpaid-note" }, h("p", { "data-testid": "bb-unpaid-text" }, note.text), note.portal ? portalButton() : null);
  }

  function usageView() {
    if (!state.usage) return state.failed.usage ? null : h("p", { class: "bb-muted" }, "Loading...");
    return h(
      "section",
      { "aria-labelledby": uid + "-usage" },
      h("h2", { class: "bb-heading", id: uid + "-usage" }, "This month"),
      periodWords(state.usage.period_start) ? h("p", { class: "bb-muted", "data-testid": "bb-period" }, periodWords(state.usage.period_start)) : null,
      hosted() ? h("p", { class: "bb-muted", "data-testid": "bb-reserved-note" }, RESERVED_WORDS) : null,
      hosted() ? unpaidView() : null,
      // D#483 S5-k3: the 80% compute notice. Information only: the API derives it on each read and sends the sentence, so the text is not
      // retyped here and the notice goes away on the next load once the cap is raised or the month turns.
      hosted() && state.usage.compute_notice && typeof state.usage.compute_notice.message === "string"
        ? h("p", { class: "bb-muted", role: "status", "data-testid": "bb-compute-notice" }, state.usage.compute_notice.message)
        : null,
      hosted() ? h("div", { class: "bb-grid" }, BUDGET_VIEWS.filter(([key]) => !!state.usage[key]).map(budgetCard)) : null,
      // D#6 R2b-5b: what this month's runs on the person's own machine would have cost at API prices. Information, apart from the budgets.
      Number.isFinite(state.usage.own_plan_api_equivalent_usd) && state.usage.own_plan_api_equivalent_usd > 0
        ? h("p", { class: "bb-muted", "data-testid": "bb-own-plan" }, "On your own plan (API-equivalent): " + money(state.usage.own_plan_api_equivalent_usd))
        : null,
      // EB-6b: what this month's usage reported by the person's own engine would have cost at API prices; the Team app's Cost panel draws the same figure through the same formatter.
      Number.isFinite(state.usage.engine_api_equivalent_usd) && state.usage.engine_api_equivalent_usd > 0
        ? h("p", { class: "bb-muted", "data-testid": "bb-engine" }, "On your own engine (API-equivalent): ", h("span", { "data-testid": "bb-engine-value" }, money(state.usage.engine_api_equivalent_usd)))
        : null
    );
  }

  function modelView() {
    if (!hosted() || !state.budgets) return null;
    const set = state.budgets.model_usd_month;
    if (!state.isAdmin) {
      return h("p", { class: "bb-muted", "data-testid": "bb-model-readonly" }, "Monthly model budget: " + (set === 0 ? "Not set" : money(set)) + ". Only owners and admins can change it.");
    }
    if (!state.dirty) modelInput.value = set === 0 ? "" : String(set);
    modelErr.textContent = state.modelError;
    modelErr.hidden = !state.modelError;
    modelInput.setAttribute("aria-invalid", state.modelError ? "true" : "false");
    modelInput.disabled = modelSave.disabled = modelRemove.disabled = state.busy;
    modelRemove.hidden = set === 0;
    return modelForm;
  }

  /** What a plan row offers its viewer. The one place that decides, so no state can show two answers. */
  function planAction(p, owner) {
    const a = state.account;
    if (!subscribed()) {
      return owner
        ? h(
            "button",
            { type: "button", class: "bb-btn", "data-testid": "bb-subscribe-" + p.id, "aria-label": "Subscribe to " + cap(p.id), disabled: state.busy || waiting(), onClick: () => subscribePlan(p.id) },
            "Subscribe"
          )
        : h("span", { class: "bb-muted", "data-testid": "bb-ask-" + p.id }, "Ask an owner");
    }
    // Subscribed: a second checkout is never offered (the server refuses it). Plan changes go through the billing portal.
    if (p.id === planId()) {
      return h("span", { class: "bb-pill bb-pill-active", "data-testid": "bb-current-" + p.id }, "Current plan");
    }
    if (!owner) return null;
    if (ending()) return h("span", { class: "bb-muted", "data-testid": "bb-change-blocked-" + p.id }, "Resume to change plan");
    if (a.status === "past_due") return h("span", { class: "bb-muted", "data-testid": "bb-change-blocked-" + p.id }, "Update payment first");
    const cur = planOf(planId());
    const verb = cur && p.price_usd_month < cur.price_usd_month ? "Downgrade" : cur && p.price_usd_month > cur.price_usd_month ? "Upgrade" : "Change plan";
    return h(
      "button",
      { type: "button", class: "bb-btn", "data-testid": "bb-change-" + p.id, "aria-label": verb + " to " + cap(p.id), disabled: state.busy || waiting(), onClick: () => openPortal("change_plan", "bb-change-" + p.id) },
      verb
    );
  }

  function plansView() {
    if (!hosted()) return null;
    if (state.plansUnavailable) {
      return h(
        "section",
        { "aria-labelledby": uid + "-plans" },
        h("h2", { class: "bb-heading", id: uid + "-plans" }, "Plans"),
        h("p", { class: "bb-muted", role: "status", "data-testid": "bb-plans-unavailable" }, PLANS_UNAVAILABLE)
      );
    }
    if (!state.plans || !Array.isArray(state.plans.plans) || !state.account) return null;
    if (partnerBilled()) return null; // the partner message lives in its own live region (partnerEl)
    const head = h("h2", { class: "bb-heading", id: uid + "-plans" }, "Plans");
    const owner = isOwner();
    return h(
      "section",
      { "aria-labelledby": uid + "-plans" },
      head,
      subscribed() && !owner ? h("p", { class: "bb-muted", "data-testid": "bb-plans-note" }, "Only an owner can change the plan.") : null,
      h(
        "ul",
        { class: "bb-plans", "data-testid": "bb-plans" },
        state.plans.plans.map((p) =>
          h(
            "li",
            { class: "bb-plan", "data-testid": "bb-plan-" + p.id },
            h("strong", null, cap(p.id)),
            h("span", null, money(p.price_usd_month) + " / month"),
            h("span", { class: "bb-muted" }, planLimits(p)),
            subscribed() && ending() && p.id === planId() ? h("span", { class: "bb-muted", "data-testid": "bb-plan-ends" }, endsWords()) : null,
            planAction(p, owner)
          )
        )
      ),
      h(
        "p",
        { class: "bb-muted", "data-testid": "bb-legal" },
        "Subscribing is subject to the ",
        h("a", { href: "/terms", target: "_blank", rel: "noopener", "data-testid": "bb-terms-link" }, "Terms"),
        " and the ",
        h("a", { href: "/privacy", target: "_blank", rel: "noopener", "data-testid": "bb-privacy-link" }, "Privacy Policy"),
        "."
      )
    );
  }

  const engineView = () => engineNode(engineModel(state.engine, { failed: state.failed.engine === true, hint: state.engineHint, closed: window.FULCSurfaces?.engineClosed?.() || "" }), state.engine, { total: changeEngines, choose: chooseEngines, portal: () => openPortal(undefined, "bb-engine-portal"), retry: loadEngine }, engineNotice, state.busy || waiting());

  function shareView() {
    if (!hosted() || !state.account) return null;
    const on_ = state.account.share_public_figures === true;
    return h(
      "section",
      { class: "bb-card", "aria-labelledby": uid + "-share" },
      h("h3", { class: "bb-title", id: uid + "-share" }, "Public figures"),
      state.isAdmin
        ? h(
            "label",
            { class: "bb-switch", for: uid + "-share-input" },
            h("input", {
              type: "checkbox",
              id: uid + "-share-input",
              "data-testid": "bb-share",
              checked: on_,
              disabled: state.busy,
              onChange: (ev) => setShare(ev.target.checked),
            }),
            " Share public figures"
          )
        : h("p", { "data-testid": "bb-share-state" }, "Share public figures: " + (on_ ? "On" : "Off") + ". Only owners and admins can change this."),
      h("p", { class: "bb-muted" }, "Off by default. When on, this account's public figures may be shown publicly.")
    );
  }

  // Replacing a node with itself would drop focus and whatever is being typed, so a host keeps its node.
  const put = (hostEl, node) => {
    if (node && hostEl.firstChild === node && hostEl.childNodes.length === 1) return;
    hostEl.replaceChildren(...(node ? [node] : []));
  };

  function render() {
    if (destroyed) return;
    // A redraw must not take the keyboard away from the control that has it.
    const active = document.activeElement;
    const focusId = active && root.contains(active) ? active.getAttribute("data-testid") : null;
    syncBanners();
    put(planHost, planView());
    put(usageHost, usageView());
    put(modelHost, modelView());
    put(plansHost, plansView());
    put(engineHost, engineView());
    put(machinesHost, machineSpendNode(state.machines, { failed: state.failed.machines === true }, { retry: () => read("machines", MACHINES).then(render) }));
    put(shareHost, shareView());
    if (focusId && document.activeElement !== active) {
      const target = root.querySelector(`[data-testid="${focusId}"]`);
      if (target && !target.disabled) target.focus();
    }
  }

  // ── live: the shell's client is the only source of updates ──────────────
  let subs = [];
  function subscribe() {
    if (subs.length || destroyed) return;
    subs = [
      on("budget.exhausted", () => {
        state.exhausted = true;
        render();
        loadUsage();
      }),
      onRefresh(loadAll),
    ];
  }
  function unsubscribe() {
    for (const off of subs) off();
    subs = [];
  }

  render();
  loadAll();
  loadRole();
  subscribe();

  return {
    // The shell hid the window: stop listening. Shown again: listen, and read once for what was missed.
    pause: unsubscribe,
    resume() {
      if (destroyed) return;
      subscribe();
      loadAll();
    },
    destroy() {
      destroyed = true;
      gate.cancel();
      abort.abort();
      unsubscribe();
      host.replaceChildren();
    },
  };
}

let current = null;
const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") {
  throw new Error("Budget & Billing app: the FULC SDK global is missing");
}
FULC.register({
  id: "budget-billing",
  title: "Budget & Billing",
  icon: "$",
  defaultSize: { w: 760, h: 620 },
  onOpen({ contentEl }) {
    if (current) current.destroy();
    current = mountBudgetBilling(contentEl);
  },
  onHide() {
    if (current) current.pause();
  },
  onShow() {
    if (current) current.resume();
  },
  onClose() {
    if (current) current.destroy();
    current = null;
  },
});
