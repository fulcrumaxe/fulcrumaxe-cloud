// Shared fetch helper for first-party apps (D#37 WS-F0b). Moved unchanged from
// the Developer app; no app copies it or imports another app's files.
//
// Every mutation carries Content-Type: application/json (the server rejects a
// cookie mutation without it, csrf_rejected) even when it has no body. No
// request sets Origin or Sec-Fetch-*. The one optional header is
// Idempotency-Key, through the fifth argument `{ idempotencyKey }` (a UUID);
// any other option name, or a key that is not a UUID, throws before fetch.
//
// Requests go through the shell live client's apiFetch (D#37 WS-LV2, C28 rule
// (i)): a 401 makes the client ask the server whether the session ended (one
// auth/me), and only the server's answer ends it. The caller still gets the
// ApiFailure, and no app shows its own "reload the page" text.
import { apiFetch } from "../../core/cloud-live.js";

export class ApiFailure extends Error {
  constructor(status, code, message, details, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    // Whole seconds from a Retry-After header (a 429), or 0 when the response carried none to use.
    this.retryAfter = retryAfter || 0;
    // "server_error" for any 5xx (the message is then a fixed sentence, whatever the server wrote); code stays the server's.
    this.kind = status >= 500 ? "server_error" : "";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Network behaviour (hardening H4b) ───────────────────────────────────────
// Every request has a deadline for the whole call (retries and waits included), so no window can spin
// forever: 15 s for a read, 30 s for a write. When it passes the call fails with ApiFailure(0, "timeout").
// Only a GET is retried, at most twice, with jittered backoff, on a network error or a gateway 502, 503, 504
// that carries no application error code; a 429 is never retried (a refused call still counts against the
// session limit; the caller counts down from retryAfter); a wait is never longer than the time left before the
// deadline. A write is never retried here (replaying a keyed write is the sign-in dialog's job, H4a).
// A network error is ApiFailure(0, "offline"); the shell shows the offline bar when it sees one. A 5xx is
// kind "server_error" with a fixed sentence (its code stays the server's own): nothing the server wrote is shown.
export const READ_DEADLINE_MS = 15000;
export const WRITE_DEADLINE_MS = 30000;
export const MAX_RETRIES = 2;
export const MAX_AUTO_WAIT_SECONDS = 10; // a longer Retry-After goes to the screen, it is not waited out here
const BACKOFF_BASE_MS = 400;
const RETRY_STATUS = new Set([502, 503, 504]);
export const OFFLINE_MESSAGE = "You're offline. Check your connection and try again.";
export const TIMEOUT_MESSAGE = "The server took too long to answer. Try again.";
export const SERVER_ERROR_MESSAGE = "Something went wrong on our side. Try again in a moment.";

/** 400 ms doubling per attempt, scaled by a random factor in [0.5, 1) so a crowd of tabs does not retry in step. */
export function backoffMs(attempt, rand = Math.random) {
  return Math.round(BACKOFF_BASE_MS * 2 ** attempt * (0.5 + 0.5 * rand()));
}

function abortError() {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

// A project placed, moved, switched or removed changes which machine every open app means by "the engine's machine". There is one door for those calls, so it says so here, once:
// a window event, which an open app listens for (onPlacement) and re-reads on. Nothing polls; a call made on another device is still caught by the app's own notices and safety read.
export const PLACEMENT_EVENT = "fulc:placement-changed";
const PLACEMENT_PATH = /^\/api\/runners\/repos\/[^/?#]+\/(place|move|switch|remove)$/;
function announcePlacement(path) {
  if (!PLACEMENT_PATH.test(path) || typeof window === "undefined" || typeof window.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(PLACEMENT_EVENT));
}
/** Calls `handler` each time a placement call succeeds in this window; returns the function that stops listening. */
export function onPlacement(handler, win = typeof window === "undefined" ? undefined : window) {
  if (!win || typeof win.addEventListener !== "function") return () => {};
  win.addEventListener(PLACEMENT_EVENT, handler);
  return () => win.removeEventListener(PLACEMENT_EVENT, handler);
}

export async function api(method, path, body, signal, opts) {
  const init = { method, headers: { Accept: "application/json" } };
  if (opts !== undefined) {
    const bad = Object.keys(opts).some((k) => k !== "idempotencyKey") || (opts.idempotencyKey !== undefined && !(typeof opts.idempotencyKey === "string" && UUID.test(opts.idempotencyKey)));
    if (bad) throw new TypeError("api: the only option is idempotencyKey, and it must be a UUID");
    if (opts.idempotencyKey !== undefined) init.headers["Idempotency-Key"] = opts.idempotencyKey;
  }
  if (method !== "GET") {
    init.headers["Content-Type"] = "application/json";
    if (body !== undefined) init.body = JSON.stringify(body);
  }
  const read = method === "GET";
  const deadlineMs = read ? READ_DEADLINE_MS : WRITE_DEADLINE_MS;
  const maxRetries = read ? MAX_RETRIES : 0;
  const started = Date.now();
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, deadlineMs);
  const onCallerAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) ctl.abort();
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  init.signal = ctl.signal;
  // Rejects when the call is aborted (deadline or caller), so a stuck fetch or body read still ends.
  const gone = new Promise((_, reject) => {
    if (ctl.signal.aborted) reject(abortError());
    else ctl.signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
  gone.catch(() => {});
  const race = (p) => Promise.race([p, gone]);
  // Waits ms unless the deadline would pass first; false means "do not retry".
  const pause = async (ms) => {
    if (deadlineMs - (Date.now() - started) <= ms) return false;
    let t;
    try {
      await race(new Promise((r) => { t = setTimeout(r, ms); }));
    } finally {
      clearTimeout(t); // an abort mid-wait leaves no timer behind
    }
    return true;
  };
  try {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await race(apiFetch(path, init));
      } catch (e) {
        if (timedOut || (e && e.name === "AbortError")) throw e;
        const offline = typeof navigator !== "undefined" && navigator.onLine === false;
        if (attempt < maxRetries && !offline && (await pause(backoffMs(attempt)))) continue;
        throw new ApiFailure(0, "offline", OFFLINE_MESSAGE);
      }
      let data = null;
      try {
        const text = await race(res.text());
        if (text) data = JSON.parse(text);
      } catch (e) {
        if (ctl.signal.aborted) throw e;
        data = null;
      }
      if (res.ok) {
        if (!read) announcePlacement(path);
        return data;
      }
      const retryAfter = parseRetryAfter(res.headers && typeof res.headers.get === "function" ? res.headers.get("Retry-After") : null);
      const err = data && data.error ? data.error : {};
      const appCode = typeof err.code === "string" && err.code !== "";
      // Only a gateway-level 502/503/504 with no application code is retried. A structured refusal (a code the
      // server chose) is an answer, not a fault. A 429 is never retried: a refused call still counts against
      // the session limit, so the caller shows the countdown from retryAfter instead.
      if (attempt < maxRetries && RETRY_STATUS.has(res.status) && !appCode) {
        // A busy server may name its own wait; never come back sooner than it asked.
        const wait = Math.max(backoffMs(attempt), Math.min(retryAfter, MAX_AUTO_WAIT_SECONDS) * 1000);
        if (await pause(wait)) continue;
      }
      if (res.status >= 500) {
        // Kind is server_error; the code stays the server's own so callers can pick their sentence. The
        // server's message and details never reach the screen.
        throw new ApiFailure(res.status, appCode ? err.code : "server_error", SERVER_ERROR_MESSAGE, undefined, retryAfter);
      }
      const failure = new ApiFailure(
        res.status,
        typeof err.code === "string" ? err.code : "http_" + res.status,
        typeof err.message === "string" ? err.message : "Request failed (" + res.status + ").",
        data && Array.isArray(data.details) ? data.details : undefined,
        retryAfter
      );
      // A runner route names its closed refusal beside the error (a short code and an entry index); never free text.
      if (data && typeof data.reason === "string" && /^[a-z_]{1,48}$/.test(data.reason)) failure.reason = data.reason;
      if (data && Number.isInteger(data.index) && data.index >= 0) failure.index = data.index;
      // A 409 estimate_changed names the live figure beside the error (data.current_estimate_usd): a number, never text.
      if (data && data.data && Number.isFinite(data.data.current_estimate_usd) && data.data.current_estimate_usd >= 0) failure.currentEstimateUsd = data.data.current_estimate_usd;
      // A 429 watch_limit names the cap that was hit beside the error (data.cap, data.limit, data.in_use): a word from a closed pair and two numbers, never text.
      if (data && data.data && (data.data.cap === "repo" || data.data.cap === "account") && Number.isInteger(data.data.limit) && Number.isInteger(data.data.in_use)) failure.limit = { cap: data.data.cap, limit: data.data.limit, inUse: data.data.in_use };
      // A 409 envelope_below_first_run names the smallest limit that would be accepted (data.minimum_usd): a number, never text.
      if (data && data.data && Number.isFinite(data.data.minimum_usd) && data.data.minimum_usd >= 0) failure.minimumUsd = data.data.minimum_usd;
      // A 409 layout_collision names the repo paths the install would overwrite (data.paths): at most 50 plain repo-relative strings, drawn as text only.
      if (data && Array.isArray(data.paths)) failure.paths = data.paths.filter((x) => typeof x === "string" && x.length >= 1 && x.length <= 200 && !/[\u0000-\u001f\u007f]/.test(x)).slice(0, 50);
      // A 409 layout_collision also says, per kind, which paths clash (data.groups: three lists of plain repo paths), whether the engine's own install is in the repo (data.engine_present) and the total before the list was cut (data.all).
      if (data && data.groups && typeof data.groups === "object") {
        const plain = (list) => (Array.isArray(list) ? list : []).filter((x) => typeof x === "string" && x.length >= 1 && x.length <= 200 && !/[\u0000-\u001f\u007f]/.test(x)).slice(0, 50);
        failure.groups = { ours_edited: plain(data.groups.ours_edited), no_hash: plain(data.groups.no_hash), foreign: plain(data.groups.foreign) };
      }
      if (data && typeof data.engine_present === "boolean") failure.engine_present = data.engine_present;
      if (data && Number.isInteger(data.all) && data.all >= 0 && data.all <= 100000) failure.all = data.all;
      // A 409 plan_not_reviewed names how many items are still unread beside the error (data.missing): a whole number, never text.
      if (data && Number.isInteger(data.missing) && data.missing >= 0) failure.missing = data.missing;
      // A 422 finish_incomplete lists the required sections still empty (data.data.sections): short ids, only counted and never drawn as text.
      if (data && data.data && Array.isArray(data.data.sections)) failure.sections = data.data.sections.filter((x) => typeof x === "string" && x.length <= 64).slice(0, 50);
      // A 409 setup_exists names the setup that already exists beside the error (data.setup_id): a UUID, never text.
      if (data && typeof data.setup_id === "string" && UUID.test(data.setup_id)) failure.setupId = data.setup_id.toLowerCase();
      // A 409 interview_exists names the live interview (data.data.session_id): a UUID, never text.
      if (data && data.data && typeof data.data.session_id === "string" && UUID.test(data.data.session_id)) failure.sessionId = data.data.session_id;
      // A 409 twin_checks_failed or twin_checks_pending names the check (data.data.check): GitHub's text, drawn as text only.
      if (data && data.data && typeof data.data.check === "string" && data.data.check !== "" && data.data.check.length <= 240) failure.check = data.data.check;
      // A 409 public_survey_consent_required names the commit and the machine the consent card speaks of (data.sha7: seven hex characters; data.machine: the machine's name, drawn as text only).
      if (data && typeof data.sha7 === "string" && /^[0-9a-f]{7}$/.test(data.sha7)) failure.sha7 = data.sha7;
      if (data && typeof data.machine === "string" && data.machine !== "" && data.machine.length <= 100) failure.machine = data.machine;
      throw failure;
    }
  } catch (e) {
    if (timedOut) throw new ApiFailure(0, "timeout", TIMEOUT_MESSAGE);
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onCallerAbort);
  }
}

// ── 429 handling (BUILD-RIGHT rule 5) ───────────────────────────────────────
// The server answers a capped call with 429 and an integer Retry-After (seconds); api() puts it on
// ApiFailure.retryAfter. An app turns it into a sentence with retryWords() and keeps the control that made
// the call disabled until the wait is over with createRetryGate(). The sentence is built from the number
// only; nothing the server wrote is shown, and a missing Retry-After never shows "undefined" or "NaN".

export const DEFAULT_WAIT_SECONDS = 10;

/** A positive whole number of seconds from a Retry-After header value, or 0 when there is none to use. */
export function parseRetryAfter(value) {
  if (typeof value !== "string" || !/^\d{1,7}$/.test(value.trim())) return 0;
  return Number(value.trim());
}

/** "Try again in 8 seconds." / "Try again in 1 second." / "Try again in 5 minutes." */
export function retryWords(seconds) {
  const n = Number.isFinite(seconds) && seconds >= 1 ? Math.ceil(seconds) : DEFAULT_WAIT_SECONDS;
  if (n >= 120) {
    const minutes = Math.ceil(n / 60);
    return "Try again in " + minutes + (minutes === 1 ? " minute." : " minutes.");
  }
  return "Try again in " + n + (n === 1 ? " second." : " seconds.");
}

/** True for the failure the server sends when a cap is hit. */
export function isRateLimited(e) {
  return !!e && e.status === 429;
}

/** The seconds to wait for a rate-limited failure, never 0. */
export function waitSeconds(e) {
  return e && e.retryAfter >= 1 ? e.retryAfter : DEFAULT_WAIT_SECONDS;
}

/**
 * A countdown an app holds while a control must stay disabled. start(seconds) begins (or restarts) it and
 * calls onChange(remaining) at once and then every second until it reaches 0, when onChange(0) is the last
 * call. cancel() stops it without a final call. `remaining` is 0 when idle. Timers are injectable for tests.
 */
export function createRetryGate({ onChange, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  let deadline = 0;
  let timer = null;
  let remaining = 0;

  function tick() {
    timer = null;
    remaining = Math.max(0, Math.ceil((deadline - now()) / 1000));
    onChange(remaining);
    if (remaining > 0) timer = setTimer(tick, 1000);
  }

  return {
    get remaining() {
      return remaining;
    },
    start(seconds) {
      if (timer !== null) clearTimer(timer);
      const n = Number.isFinite(seconds) && seconds >= 1 ? Math.ceil(seconds) : DEFAULT_WAIT_SECONDS;
      deadline = now() + n * 1000;
      tick();
    },
    cancel() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      remaining = 0;
    },
  };
}


// Why a run was refused before it started, in words. The run's status stays `refused_spend` (the stored contract); the real reason is the fixed code
// the runner wrote beside it (`failure_reason`, a closed set, never free text). A code this file does not know still reads as a refusal, not as a spend limit.
const SPEND = "spend limit";
export const REFUSAL = {
  per_spawn_cap_exceeded: { label: SPEND, text: "This step would cost more than the limit for a single step, so it did not start." },
  work_item_cap_exceeded: { label: SPEND, text: "This item has reached its spending limit, so this step did not start." },
  envelope_exceeded: { label: SPEND, text: "This step would take the item past its spend limit, so it did not start. Raise the limit or stop the item." },
  model_budget_exceeded: { label: SPEND, text: "The month's model budget has no room for this step, so it did not start." },
  compute_cap_exceeded: { label: SPEND, text: "The month's compute allowance has no room for this step, so it did not start." },
  model_credits_exhausted: { label: "model credits used up", text: "The model credits on this account are used up, so this step did not start." },
  role_not_runner_eligible: { label: "this role can't run on your runner", text: "This kind of step can't run on your own runner, so it did not start. Nothing was spent." },
  runner_daily_limit: { label: "daily runner limit", text: "Your plan's limit on runner runs for today is used up, so this step did not start. It can start tomorrow." },
  public_repo: { label: "public repository", text: "A runner doesn't run on a public repository, so this step did not start." },
  repo_visibility_unknown: { label: "repository not checked", text: "We couldn't tell whether this repository is private, so this step did not start." },
  account_not_active: { label: "account not active", text: "The account isn't active, so this step did not start." },
  model_connection_not_ok: { label: "model connection", text: "The model connection isn't working, so this step did not start." },
  unknown_model: { label: "model not available", text: "The model for this step isn't available, so it did not start." },
  model_needs_newer_sandbox: { label: "model not ready here", text: "The chosen model can't run in our sandbox yet, so this step did not start. Pick another model for this role, or try again later." },
  backend_not_selectable: { label: "backend not available", text: "The chosen backend can't run this step, so it did not start." },
  verified_review_not_wired: { label: "review not available", text: "Verified review isn't set up for this repository, so this step did not start." },
  no_capable_runner: { label: "update your runner", text: "None of your runners that cover this repository can take this step yet. Update the runner on your machine to the latest version, then start it again. Nothing was spent." },
  admit_refused: { label: "refused before it began", text: "This step was refused before it began." },
};
const has = (code) => typeof code === "string" && Object.hasOwn(REFUSAL, code);

/** The label after "Not started: ". A missing reason, or one this file does not know, says only that it was refused: never the spend limit. */
export function refusalLabel(code) {
  return has(code) ? REFUSAL[code].label : REFUSAL.admit_refused.label;
}
/** One sentence for a refused run, or null when no reason was stored. */
export function refusalText(code) {
  if (typeof code !== "string" || code === "") return null;
  return has(code) ? REFUSAL[code].text : REFUSAL.admit_refused.text;
}

/** PH-4.9 F4 (CWE-601): the only hosts a billing redirect may leave for, besides this app's own origin. */
export const BILLING_REDIRECT_HOSTS = ["checkout.stripe.com", "billing.stripe.com"];

/**
 * True for an https link on Stripe's Checkout or billing portal host (no credentials in it, the default port), or on `origin` (the app itself, for a success path). A value that does not parse,
 * a lookalike host (`checkout.stripe.com.evil.test`, `evilcheckout.stripe.com`), another scheme and a link with a username or port are all refused.
 */
export function isBillingRedirect(url, origin) {
  if (typeof url !== "string") return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.port !== "") return false;
  if (BILLING_REDIRECT_HOSTS.includes(u.hostname)) return true;
  return typeof origin === "string" && origin.startsWith("https://") && u.origin === origin;
}
