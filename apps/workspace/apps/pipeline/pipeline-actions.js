// D#37 WS-F1c: Cancel and Retry for the runs of one work item, shown in the
// Pipeline detail's Runs section. Two halves: createActions() is the logic
// (no DOM, unit-tested with a fake call() and a fake clock) and
// createRunsPanel() is the view built with h(). Text only.
//
// Rules this file keeps:
//  - Nothing is sent until the person confirms in a dialog.
//  - A retry carries an Idempotency-Key made when Confirm is first pressed;
//    "Try again" after a network failure resends that same key, and a new
//    dialog makes a new one.
//  - What the person reads for a refusal comes from SENTENCES below, never
//    from a server code or message.
//  - No new live subscription: the app hands run.status_changed and refresh
//    to live() from the subscriptions the board already holds.
import { h, timeNode, usd as apiUsd } from "../_lib/dom.js";
import { OFFLINE_MESSAGE, refusalLabel, SERVER_ERROR_MESSAGE, TIMEOUT_MESSAGE, api, createRetryGate, isRateLimited, parseRetryAfter, retryWords, waitSeconds } from "../_lib/api.js";
import { STAGE_LABELS } from "./pipeline-storage.js";
import { apiFetch, createSseParser } from "../../core/cloud-live.js";

export const LIVE_STATUSES = ["pending", "running", "paused"];
export const RETRYABLE_STATUSES = ["failed", "timed_out", "killed_spend", "refused_spend", "cancelled"];
/** Refusal codes no retry can ever change: the role can never run on this runner. The run stays in the list with its words, with no Retry button (bug 135). */
export const NEVER_RETRY_REASONS = ["role_not_runner_eligible"];
const TERMINAL = ["succeeded", ...RETRYABLE_STATUSES];
export const STATUS_WORDS = {
  pending: "Waiting to start", running: "Running", paused: "Paused", succeeded: "Succeeded", failed: "Failed",
  timed_out: "Timed out", killed_spend: "Stopped at the spend limit", refused_spend: "Not started: spend limit", cancelled: "Cancelled",
};
export const POLL_MS = 5000;
export const CEILING_MS = 180000;
const STILL_WORKING = "Still working. Check back shortly.";
/** What the dialog's two buttons say: the confirm answers the question, the dismiss says what staying means. */
const DIALOG_BUTTONS = {
  cancel: { confirm: "Yes, cancel run", dismiss: "Keep the run" },
  retry: { confirm: "Yes, retry run", dismiss: "Don't retry" },
};
let dialogSeq = 0; // each dialog's description id is its own, so two dialogs never share one

/** Every code the cancel and retry routes and the retry performer can answer, as the sentence a person reads. */
export const SENTENCES = {};
const say = (sentence, ...codes) => codes.forEach((c) => (SENTENCES[c] = sentence));
say("Couldn't reach the server.", "network");
say("This run has already stopped.", "not_cancellable");
say("Run actions aren't available right now. Try again later.", "run_actions_unavailable");
say("Sign in again to do this.", "session_required");
say("Your role can't do this.", "insufficient_role", "principal_not_authorised");
say("Your account isn't active, so runs can't be started or stopped.", "account_not_active");
say("The person who opened this work item no longer has access to the repository, so it can't be run again.", "untrusted_author");
say("This run can't be retried right now.", "run_not_retryable", "kind_mismatch", "target_not_found", "kind_not_supported");
say("This work item has used up its fix attempts. A person needs to look at it.", "escalate");
say("Access to the repository couldn't be checked right now. Nothing was started.", "author_check_unavailable");
say("That request was already used. Close this and try again.", "idempotency_key_reused");
say("Retrying isn't available yet.", "retry_unavailable");
say("The decision settings for this work couldn't be read right now, so the retry was not started. Try again in a moment.", "decision_snapshot_unavailable");
say("The original request isn't kept any more, so this run can't be repeated.", "prompt_not_retained");
say("This account isn't set up to start a run for this work item.", "unknown_role", "no_card", "no_repo", "no_installation", "installation_not_writable", "no_model", "model_budget_unset", "limits_exceed_sandbox", "account_not_found", "seat_refused");
say("A spending limit stopped this retry. Nothing was started.", "refused_spend", "model_budget_exceeded", "per_spawn_cap_exceeded", "limit_exceeded", "quota_exceeded", "work_item_cap_exceeded", "compute_cap_exceeded");
say("A runner doesn't run on a public repository, so the retry did not start.", "public_repo");
say("We couldn't tell whether this repository is private, so the retry did not start. Try again in a moment.", "repo_visibility_unknown");
say("This repository's verified-copy consent is out of date, so the retry did not start. Confirm it in the repository settings, then retry.", "verified_consent_stale");
say("This kind of step can't run on your own runner, so the retry did not start.", "role_not_runner_eligible");
say("The chosen backend can't run this step, so the retry did not start.", "backend_not_selectable");
say("None of your runners that cover this repository can take this step yet. Update the runner on your machine to the latest version, then retry.", "no_capable_runner");
say("The review has moved on since this run (the pull request or the round changed), so retrying it would not count. Nothing was started.", "retry_moved_on");
say("A newer run of this step already exists, so this one was not retried.", "retry_newer_run");
say("A fix round can't be retried on its own. Start the work again from the item's actions.", "retry_fix_round");
say("This kind of step can't be retried on its own, because its result would not be used. Start it again from the item's actions.", "retry_stage", "retry_delta");
say("This build pushes a branch named after its own run, so it can't be retried. Use Build again.", "retry_build_again");
say("A change to the public repository was refused and this item is halted, so no new review was started.", "publish_halted");
say("The repository moved between the sandbox and your runner since this run, so it can't be repeated. Start the review again from the item's actions.", "execution_mode_changed");
say("All build slots are in use right now. Try again when one frees up.", "waiting_for_capacity");
say("This review already gave an answer, so it can't be run again. Read what it found on the run. To act on it, press Request changes on the card or push a commit to the pull request: a new commit gets a new review.", "retry_has_verdict");
say("This reviewer could not run the tests, so Retry does not apply. Once the tests can run, press this item's review button (Approve and review, Continue the review or Check the merge; on its card, or on the Needs you page): it starts this reviewer again on the same commit, up to 3 runs in all. If it reported findings, or has used its 3 runs, press Request changes or push a commit instead.", "retry_environment");
say("This review is already running. Nothing more was started.", "already_running");
say("This build's branch is already on GitHub, so the run can't be retried on it. If its pull request is open, press Request changes on the card. If there is no pull request, press Build again: it uses a new branch and leaves this one as it is.", "retry_branch_exists");
say("GitHub couldn't be asked about this build's branch, so nothing was started. Try again in a moment.", "retry_branch_unread");
const GENERIC = "That didn't work. Nothing was changed.";
export const sentenceFor = (code) => (Object.prototype.hasOwnProperty.call(SENTENCES, code) ? SENTENCES[code] : GENERIC);

const money = (n) => "$" + Number(n).toFixed(2);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const tok = (n) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "0");

/**
 * D#6 R2b-5b: a run on the person's own machine, what it would have cost at API prices (information, never spend). The same words
 * as the Runs app's detail (runs-detail.js runnerUsageLine; test/runs-detail.test.mjs pins the two together). A sandbox run has none.
 */
export function runnerUsageText(run) {
  if (!run || run.runtime !== "runner") return null;
  const u = isObj(run.runner_usage) ? run.runner_usage : null;
  if (!u) return null;
  const price = Number.isFinite(u.api_equivalent_usd) ? apiUsd(u.api_equivalent_usd) : null;
  // Input counts what the model read in all: the fresh tokens plus those read from or written to the prompt cache (a session re-reads its context every turn).
  const cached = (Number.isFinite(u.cache_read_tokens) ? u.cache_read_tokens : 0) + (Number.isFinite(u.cache_write_tokens) ? u.cache_write_tokens : 0);
  const inAll = (Number.isFinite(u.tokens_in) ? u.tokens_in : 0) + cached;
  const toks = tok(inAll) + " in" + (cached > 0 ? " (" + tok(cached) + " cached)" : "") + " / " + tok(u.tokens_out) + " out tokens";
  if (u.credential_mode === "api_key") return "On your own API key \u00b7 " + (price ? price + " at API prices" : "no API price for this model") + " \u00b7 " + toks;
  return "On your Claude plan \u00b7 " + (price ? "API-equivalent " + price : "no API price for this model") + " \u00b7 " + toks;
}

/** The work item's separate total, shown only when its runs on the person's machine have one. */
export const ownPlanText = (usd) => (Number.isFinite(usd) && usd > 0 ? "On your own plan (API-equivalent): " + apiUsd(usd) : null);

/**
 * C42-5/C42-4: the item's own-plan line from its usage state. A finished run with no usage, or tokens with no price, is said in words and is never
 * drawn as $0; a recorded figure reads as before. An older server (no state) is read as before too.
 */
export function ownPlanLine(item) {
  if (!isObj(item)) return null;
  if (item.own_plan_usage_state === "not_recorded") return "On your own plan: usage was not recorded for a finished run. That is not the same as $0.";
  if (item.own_plan_usage_state === "not_priced") {
    const t = isObj(item.own_plan_tokens) ? item.own_plan_tokens : {};
    const cached = (Number.isFinite(t.cache_read) ? t.cache_read : 0) + (Number.isFinite(t.cache_write) ? t.cache_write : 0);
    return "On your own plan: " + tok((Number.isFinite(t.input) ? t.input : 0) + cached) + " in" + (cached > 0 ? " (" + tok(cached) + " cached)" : "") + " / " + tok(t.output) + " out tokens, with no API price for the model. That is not the same as $0.";
  }
  return ownPlanText(item.own_plan_api_equivalent_usd);
}

const validRun = (r) => r && typeof r === "object" && typeof r.id === "string" && typeof r.role === "string" && typeof r.status === "string";

/** A run's status as the card's Runs section words it; a refused start names its `failure_reason`. */
export const runStatusText = (run) => (run.status === "refused_spend" ? "Not started: " + refusalLabel(run.failure_reason) : STATUS_WORDS[run.status] || "Another status");

/** Cancel for a live run; Retry for a failed-kind run that is the newest of its role. `runs` is newest first. */
export function controlsFor(run, runs, pending = false) {
  if (pending) return { cancel: false, retry: false };
  const newest = runs.find((r) => r.role === run.role);
  return {
    cancel: LIVE_STATUSES.includes(run.status),
    retry: RETRYABLE_STATUSES.includes(run.status) && run.retry_offered !== false && run.role !== "check-runner" && !NEVER_RETRY_REASONS.includes(run.failure_reason) && !!newest && newest.id === run.id,
  };
}

/** The lines a dialog shows, from what it has read so far (info is null until the read answers). */
export function dialogLines(d) {
  if (d.kind === "cancel") {
    if (!d.info) return ["Checking what this run has cost…"];
    return [
      Number.isFinite(d.info.usd) ? "Spent so far: " + money(d.info.usd) : "Spent so far: not known yet",
      "Anything reserved for this run and not spent is released.",
    ];
  }
  const out = [];
  if (!d.info) return ["Checking what a retry usually costs…"];
  if (Number.isFinite(d.info.median)) {
    out.push("Usually about " + money(d.info.median) + " per run");
    if (d.info.caveat) out.push(d.info.caveat);
  } else out.push("The expected spend isn't available right now.");
  out.push("A retry may use a stronger model, which can cost more.");
  if (d.run && d.run.role === "executor") out.push("Work the earlier run had not pushed is not carried over.");
  return out;
}

export function createActions({ itemId, repoId, call = api, uuid = () => crypto.randomUUID(), onChange = () => {} } = {}) {
  const ac = new AbortController();
  const pend = new Map(); // run id -> { kind, role, actionId, since, timer }
  let destroyed = false;
  let shown = true;
  let seq = 0;
  let st = { list: "loading", runs: [], more: false, dialog: null, notice: null };
  const set = (patch) => {
    if (destroyed) return;
    st = { ...st, ...patch };
    onChange(st);
  };

  function clear(runId) {
    const p = pend.get(runId);
    if (!p) return;
    clearInterval(p.timer);
    pend.delete(runId);
    set({});
  }

  // A retry is over once the list shows a run of the same role newer than the retried one.
  function settleRetries() {
    for (const [runId, p] of [...pend]) {
      if (p.kind !== "retry") continue;
      const at = st.runs.findIndex((r) => r.id === runId);
      if (st.runs.slice(0, at < 0 ? st.runs.length : at).some((r) => r.role === p.role)) clear(runId);
    }
  }

  async function load() {
    if (destroyed) return;
    const mine = ++seq;
    try {
      const body = await call("GET", "/api/v1/runs?work_item_id=" + encodeURIComponent(itemId) + "&limit=10", undefined, ac.signal);
      if (destroyed || mine !== seq) return;
      set({ list: "ready", runs: body && Array.isArray(body.data) ? body.data.filter(validRun) : [], more: !!(body && body.next_cursor) });
      settleRetries();
    } catch {
      if (!destroyed && mine === seq && st.list !== "ready") set({ list: "error" });
    }
  }

  function startPoll(runId) {
    const p = pend.get(runId);
    if (!p || p.timer || !shown) return;
    p.timer = setInterval(() => tick(runId), POLL_MS);
  }

  async function tick(runId) {
    const p = pend.get(runId);
    if (!p) return;
    if (Date.now() - p.since >= CEILING_MS) {
      clear(runId);
      set({ notice: STILL_WORKING });
      return;
    }
    try {
      const a = await call("GET", "/api/v1/run-actions/" + encodeURIComponent(p.actionId), undefined, ac.signal);
      if (destroyed || pend.get(runId) !== p || !a) return;
      if (a.state === "done") {
        clear(runId);
        load();
      } else if (a.state === "refused" || a.state === "failed") {
        clear(runId);
        set({ notice: sentenceFor(a.error_code) });
        load();
      }
    } catch {
      /* the next tick asks again */
    }
  }

  function accept(d, actionId) {
    if (typeof actionId === "string" && ![...pend.values()].some((p) => p.actionId === actionId)) {
      pend.set(d.run.id, { kind: d.kind, role: d.run.role, actionId, since: Date.now(), timer: null });
      startPoll(d.run.id);
    }
    set({ dialog: null });
  }

  function openDialog(kind, run) {
    if (destroyed || st.dialog) return;
    const d = { kind, run, key: null, phase: "ready", info: null, error: null };
    set({ dialog: d, notice: null });
    const read =
      kind === "cancel"
        ? call("GET", "/api/v1/runs/" + run.id, undefined, ac.signal).then((r) => ({ usd: r && r.usd }))
        : call("GET", "/api/v1/repos/" + repoId + "/roles", undefined, ac.signal).then((b) => {
            const role = b && Array.isArray(b.data) ? b.data.find((x) => x && x.role === run.role) : null;
            const s = role && role.expected_spend;
            return s && Number.isFinite(s.median_cost_per_run_usd) ? { median: s.median_cost_per_run_usd, caveat: typeof s.caveat === "string" ? s.caveat : "" } : {};
          });
    read.catch(() => ({})).then((info) => {
      if (st.dialog !== d || destroyed) return;
      d.info = info;
      set({});
    });
  }

  function dismiss() {
    if (st.dialog && st.dialog.phase !== "sending") set({ dialog: null });
  }

  async function confirm() {
    const d = st.dialog;
    if (destroyed || !d || d.phase === "sending") return;
    d.phase = "sending";
    d.error = null;
    set({});
    const retry = d.kind === "retry";
    if (retry && !d.key) d.key = uuid();
    try {
      const res = await call("POST", "/api/v1/runs/" + d.run.id + "/" + d.kind, undefined, ac.signal, retry ? { idempotencyKey: d.key } : undefined);
      if (!destroyed) accept(d, res && res.action_id);
    } catch (e) {
      if (destroyed || (e && e.name === "AbortError")) return;
      if (e && e.status === 401) return set({ dialog: null }); // the shell's live client has taken it from here
      if (e && e.code === "not_cancellable") {
        set({ dialog: null, notice: SENTENCES.not_cancellable });
        return load();
      }
      d.phase = "error";
      d.error = e && e.status === 0 ? "network" : e && e.code;
      set({});
    }
  }

  const first = () => [...pend.values()][0];
  return {
    itemId,
    getState: () => st,
    controls: (run) => controlsFor(run, st.runs, pend.has(run.id)),
    pendingOf: (runId) => pend.get(runId) || null,
    label: () => (first() ? (first().kind === "cancel" ? "Cancelling…" : "Retrying…") : null),
    load,
    openDialog,
    dismiss,
    confirm,
    onRunChanged(data) {
      const p = data && pend.get(data.runId);
      if (p && p.kind === "cancel" && TERMINAL.includes(data.to)) clear(data.runId);
      load();
    },
    hide() {
      shown = false;
      for (const p of pend.values()) {
        clearInterval(p.timer);
        p.timer = null;
      }
    },
    show() {
      shown = true;
      for (const [runId, p] of [...pend]) {
        if (Date.now() - p.since >= CEILING_MS) {
          clear(runId);
          set({ notice: STILL_WORKING });
        } else startPoll(runId);
      }
    },
    liveTimers: () => [...pend.values()].filter((p) => p.timer).length,
    destroy() {
      destroyed = true;
      ac.abort();
      for (const p of pend.values()) clearInterval(p.timer);
      pend.clear();
    },
  };
}

/** The Runs section: `el` goes into the detail; label() is the pending text for the card. */
export function createRunsPanel({ itemId, repoId, call, uuid, onChange = () => {}, ownPlan = () => null }) {
  let lastLabel = null;
  let lastLive = false;
  let lastApprovable = 0;
  let dlg = null;
  let parts = null;
  let shownFor = null;
  let lastKey = "";
  // Runs waiting for a person's approval (D#6 R2b-4b): read for the pending runs of this item, drawn in their rows and on the card.
  const approvals = createApprovals({ call, onChange: () => changed(ctl.getState()) });
  const labelOf = () => ctl.label() || approvals.label(ctl.getState().runs);
  function changed(st) {
    paint(st);
    const l = labelOf();
    // The parent redraws when the card's label changes, and when the item gains or loses a live run (the approve button depends on it).
    const live = st.runs.some((r) => LIVE_STATUSES.includes(r.status));
    const approvable = approvals.approvableIds(st.runs).length;
    if (l !== lastLabel || live !== lastLive || approvable !== lastApprovable) {
      lastLabel = l;
      lastLive = live;
      lastApprovable = approvable;
      announce.textContent = l || "";
      onChange();
    }
    // The approvals are read again only when the runs list changed in a way that matters to them.
    const key = st.runs.map((r) => r.id + r.status + (r.approval || "")).join();
    if (key !== lastKey) {
      lastKey = key;
      approvals.sync(st.runs);
    }
  }
  const ctl = createActions({ itemId, repoId, call, uuid, onChange: changed });
  const notice = h("p", { class: "pl-muted", role: "status", "data-testid": "pl-runs-notice" });
  // The card's label is rebuilt on every board paint, so the announcement comes from this one persistent polite region.
  const announce = h("p", { class: "pl-sr", "aria-live": "polite", "data-testid": "pl-announce" });
  const list = h("div", { "data-testid": "pl-runs-list" });
  const el = h("section", { class: "pl-runs", "data-testid": "pl-runs", "aria-labelledby": "pl-runs-h" }, h("h3", { class: "pl-detail-sub", id: "pl-runs-h" }, "Runs"), notice, announce, list);

  function row(run) {
    const c = ctl.controls(run);
    const p = ctl.pendingOf(run.id);
    const btn = (kind, text, testid) =>
      h("button", { type: "button", class: "pl-act", "data-testid": testid, "aria-label": text + ": " + run.role, onClick: () => ctl.openDialog(kind, run) }, text);
    return h(
      "li",
      { class: "pl-run", tabindex: "-1", "data-testid": "pl-run", "data-run-id": run.id, "data-status": run.status, "data-action-id": p ? p.actionId : null },
      h("span", { class: "pl-run-main" }, h("bdi", null, run.role), " · ", runStatusText(run), run.runtime !== "runner" && Number.isFinite(run.usd) ? " · " + money(run.usd) : ""),
      runnerUsageText(run) ? h("span", { class: "pl-run-usage pl-muted", "data-testid": "pl-run-usage" }, runnerUsageText(run)) : null,
      p ? h("span", { class: "pl-run-pending", "data-testid": "pl-run-pending" }, p.kind === "cancel" ? "Cancelling…" : "Retrying…") : null,
      ...approvalParts(run, approvals),
      c.cancel ? btn("cancel", "Cancel run", "pl-cancel") : null,
      c.retry ? btn("retry", "Retry run", "pl-retry") : null
    );
  }

  function paintDialog(d) {
    if (!d) {
      if (!dlg) return;
      const run = shownFor.run;
      dlg.close();
      dlg.remove();
      dlg = parts = shownFor = null;
      const back = list.querySelector('[data-run-id="' + run.id + '"]');
      if (back) (back.querySelector("button") || back).focus();
      return;
    }
    if (!dlg) {
      const title = d.kind === "cancel" ? "Cancel this run?" : "Retry this run?";
      const descId = "pl-dlg-d-" + ++dialogSeq;
      parts = {
        info: h("div", { id: descId, "data-testid": "pl-dialog-info" }),
        err: h("p", { class: "pl-dialog-error", role: "alert", tabindex: "-1", "data-testid": "pl-dialog-error" }),
        confirm: h("button", { type: "button", class: "pl-act", "data-testid": "pl-confirm", onClick: () => parts.confirm.getAttribute("aria-disabled") !== "true" && ctl.confirm() }, DIALOG_BUTTONS[d.kind].confirm),
        again: h("button", { type: "button", class: "pl-act", "data-testid": "pl-try-again", onClick: () => ctl.confirm() }, "Try again"),
        close: h("button", { type: "button", class: "pl-act", "data-testid": "pl-dialog-close", onClick: () => ctl.dismiss() }, DIALOG_BUTTONS[d.kind].dismiss),
      };
      dlg = h(
        "dialog",
        { class: "pl-dialog", "data-testid": "pl-dialog", "aria-labelledby": "pl-dlg-h", "aria-describedby": descId, onCancel: (e) => (e.preventDefault(), ctl.dismiss()), onClick: (e) => e.target === dlg && ctl.dismiss() },
        h("div", { class: "pl-dialog-body" }, h("h2", { class: "pl-dialog-title", id: "pl-dlg-h" }, title), parts.info, parts.err, h("div", { class: "pl-dialog-actions" }, parts.close, parts.confirm, parts.again))
      );
      document.body.appendChild(dlg);
      dlg.showModal();
      parts.close.focus();
    }
    shownFor = d;
    parts.info.replaceChildren(...dialogLines(d).map((t) => h("p", null, t)));
    parts.err.textContent = d.error ? sentenceFor(d.error) : "";
    parts.confirm.hidden = d.phase === "error";
    parts.close.textContent = d.phase === "error" ? "Close" : DIALOG_BUTTONS[d.kind].dismiss;
    // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out.
    parts.confirm.setAttribute("aria-disabled", d.phase === "sending" ? "true" : "false");
    parts.again.hidden = !(d.phase === "error" && d.error === "network");
    // A button that was just hidden took the focus with it: send it to the button still there, or to the error.
    const at = document.activeElement;
    if (!dlg.contains(at) || at.hidden) (d.phase === "error" ? parts.err : parts.confirm).focus();
  }

  function paint(st) {
    notice.textContent = st.notice || "";
    const body =
      st.list === "loading" ? h("p", { class: "pl-muted" }, "Loading runs…")
      : st.list === "error" ? h("p", { class: "pl-muted", "data-testid": "pl-runs-error" }, "Runs aren't available right now.")
      : st.runs.length === 0 ? h("p", { class: "pl-muted" }, "No runs yet.")
      : h("ul", { class: "pl-runlist" }, st.runs.map(row), st.more ? h("li", { class: "pl-muted" }, "Older runs are in the Runs app.") : null);
    const own = st.list === "ready" ? ownPlanLine(ownPlan()) : null;
    // Rebuilding the rows must not drop keyboard focus: put it back on the same control of the same run.
    const held = list.contains(document.activeElement) && document.activeElement.closest("[data-run-id]");
    const heldId = held && held.dataset.runId;
    const heldTest = held && document.activeElement.dataset.testid;
    list.replaceChildren(body, ...(own ? [h("p", { class: "pl-muted", "data-testid": "pl-own-plan" }, own)] : []));
    if (held) {
      const again = list.querySelector('[data-run-id="' + heldId + '"]');
      const target = again && ((heldTest && again.querySelector('[data-testid="' + heldTest + '"]')) || again);
      if (target) target.focus();
    }
    paintDialog(st.dialog);
  }

  const onVis = () => (document.visibilityState === "hidden" ? ctl.hide() : ctl.show());
  document.addEventListener("visibilitychange", onVis);
  paint(ctl.getState());
  ctl.load();

  return {
    el,
    itemId,
    label: labelOf,
    liveTimers: ctl.liveTimers,
    /** True when any run read for this item is pending, running or paused: the approve button is not offered then. */
    hasLive: () => ctl.getState().runs.some((r) => LIVE_STATUSES.includes(r.status)),
    /** How many pending runs of this item this person may approve (the card's button is offered while there is one). */
    approvableCount: () => approvals.approvableIds(ctl.getState().runs).length,
    /** The existing waiting sentence of the waiting run ("This run needs your approval. ..."), or null. */
    waitingLine: () => labelOf(),
    /**
     * The card's button: approve every pending run of this item the person may approve, one POST each, by the same route as the row's
     * button. Resolves { ok, text }: the words come from the copy of GET /api/runners, an error is never swallowed.
     */
    async approveAll() {
      const c = approvals.copy;
      const ids = approvals.approvableIds(ctl.getState().runs);
      for (const id of ids) await approvals.approve(id);
      const outs = ids.map((id) => approvals.outcomeOf(id));
      if (ids.length === 0 || outs.includes("refused")) return { ok: false, text: c ? c.approvalRefused : GENERIC };
      if (outs.includes("failed") || outs.includes(null)) return { ok: false, text: GENERIC };
      return { ok: true, text: c ? c.approvalDone : APPROVED_RUNS };
    },
    live(type, dto) {
      if (type === "run.status_changed") ctl.onRunChanged(dto && dto.data);
      else if (type === "refresh") ctl.load();
      approvals.reload(); // a claim, a cancel or a changed setting can start or end a wait
    },
    destroy() {
      document.removeEventListener("visibilitychange", onVis);
      approvals.destroy();
      ctl.destroy();
      if (lastLabel) onChange(); // the card's label goes with the panel
      if (dlg) {
        dlg.close();
        dlg.remove();
        dlg = null;
      }
    },
  };
}

// --- Run approval (D#6 R2b-4b) ---
// A run on a teammate's subscription runner can wait for that person's go-ahead. Which runs wait comes from the account's
// approvals read (the server decides, from the repo's runner-run setting and the plan holder's consent); this file only shows it.
//  - The words come from the `copy` of GET /api/runners, never from here, and a name is filled in without being parsed.
//  - The "Approve run" button is offered only where the server says `can_approve`; one click is one POST, however fast.
//  - 403 and 409 mean this person can no longer approve the run: that sentence is shown and the read is repeated.
//  - A run the claim approved by itself says whose Claude plan it uses (`approvalAuto`).
export const RUN_APPROVALS_PATH = "/api/runners/approvals";
export const RUNNERS_PATH = "/api/runners";
export const runApprovePath = (id) => "/api/runners/runs/" + encodeURIComponent(id) + "/approve";
export const APPROVALS_POLL_MS = 30000;
export const APPROVING = "Approving…";
/** The server's own approvalDone sentence, for the moment its copy has not been read: the answer is never wrong. */
const APPROVED_RUNS = "Approved. Waiting for your runner.";
/** The Runs app's label for the control that approves a waiting run. */
const APPROVE_RUN_LABEL = "Approve run";
const APPROVAL_COPY = ["approval", "approvalMine", "approvalButton", "approvalDone", "approvalRefused", "approvalAuto"];
const named = (p) => (p && typeof p.name === "string" && p.name.trim() !== "" ? p.name.trim() : "");
const isUuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** The copy strings from GET /api/runners, or null unless every one is present (a half-set would show holes). */
export function readApprovalCopy(body) {
  const c = body && body.copy;
  return c && typeof c === "object" && APPROVAL_COPY.every((k) => typeof c[k] === "string" && c[k] !== "") ? Object.fromEntries(APPROVAL_COPY.map((k) => [k, c[k]])) : null;
}

/** Run id -> { canApprove, names } from GET /api/runners/approvals. An approver with no name is left out, never shown as a blank. */
export function readApprovals(body) {
  const out = new Map();
  for (const e of body && Array.isArray(body.approvals) ? body.approvals : []) {
    if (!e || !isUuid(e.run_id)) continue;
    out.set(e.run_id, { canApprove: e.can_approve === true, names: (Array.isArray(e.approvers) ? e.approvers : []).map(named).filter(Boolean) });
  }
  return out;
}

/** The waiting sentence for one entry: yours, or the people who can approve. Null when there is nobody to name. */
export function waitingText(entry, copy) {
  if (!entry || !copy) return null;
  if (entry.canApprove) return copy.approvalMine;
  return entry.names.length > 0 ? copy.approval.replace("{person}", () => entry.names.join(" or ")) : null;
}

const autoName = (run) => (run && run.approval === "auto" ? named(run.approved_by) : "");

/** "Approved automatically. It runs on {person}'s Claude plan." for a run the claim approved itself; null otherwise. */
export function autoText(run, copy) {
  const who = autoName(run);
  return who && copy ? copy.approvalAuto.replace("{person}", () => who) : null;
}

export function createApprovals({ call = api, onChange = () => {}, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const ac = new AbortController();
  const busy = new Set();
  const outcome = new Map(); // run id -> "done" | "refused" | "failed"
  let destroyed = false;
  let entries = new Map();
  let copy = null;
  let copyAsked = false;
  let seq = 0;
  let timer = null;
  let wanted = false; // the item has a pending run, so a live event is worth a read
  const set = () => {
    if (!destroyed) onChange();
  };
  function poll() {
    if (entries.size > 0 && !timer) timer = setTimer(load, APPROVALS_POLL_MS);
    else if (entries.size === 0 && timer) {
      clearTimer(timer);
      timer = null;
    }
  }
  async function loadCopy() {
    if (copy || copyAsked || destroyed) return;
    copyAsked = true;
    try {
      copy = readApprovalCopy(await call("GET", RUNNERS_PATH, undefined, ac.signal));
    } catch {
      /* asked again with the next read */
    }
    if (copy === null) copyAsked = false;
  }
  async function load() {
    if (destroyed) return;
    const mine = ++seq;
    try {
      const next = readApprovals(await call("GET", RUN_APPROVALS_PATH, undefined, ac.signal));
      if (destroyed || mine !== seq) return;
      entries = next;
    } catch {
      if (destroyed || mine !== seq) return; // what is shown stays until the next read
    }
    poll();
    if (entries.size > 0) await loadCopy();
    set();
  }
  async function approve(runId) {
    if (destroyed || busy.has(runId)) return;
    busy.add(runId);
    outcome.delete(runId);
    set();
    try {
      await call("POST", runApprovePath(runId), undefined, ac.signal);
      outcome.set(runId, "done");
    } catch (e) {
      if (destroyed || (e && e.name === "AbortError")) return;
      outcome.set(runId, e && (e.status === 403 || e.status === 409) ? "refused" : "failed");
    }
    busy.delete(runId);
    await load();
  }
  const self = {
    get copy() {
      return copy;
    },
    entryFor: (runId) => entries.get(runId) || null,
    isBusy: (runId) => busy.has(runId),
    /** The pending runs of the list this person may approve right now (the server said so in the approvals read). */
    approvableIds: (runs) => runs.filter((r) => r.status === "pending" && !busy.has(r.id) && entries.has(r.id) && entries.get(r.id).canApprove).map((r) => r.id),
    outcomeOf: (runId) => outcome.get(runId) || null,
    approve,
    /** The card's pending text: the newest run of the list that is waiting for a person. */
    label(runs) {
      const run = copy && runs.find((r) => entries.has(r.id));
      return run ? waitingText(entries.get(run.id), copy) : null;
    },
    /** The runs list changed: read the approvals if a run is pending, forget them if none is, and fetch the copy for an automatic approval. */
    sync(runs) {
      wanted = runs.some((r) => r.status === "pending");
      if (wanted) load();
      else {
        seq++;
        entries = new Map();
        poll();
      }
      if (runs.some((r) => autoName(r))) loadCopy().then(set);
    },
    reload() {
      if (wanted) load();
    },
    destroy() {
      destroyed = true;
      ac.abort();
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
  return self;
}

/** The approval parts of one run's row: the waiting or automatic line, what a click did, and the button when this person may approve. */
export function approvalParts(run, approvals) {
  const copy = approvals.copy;
  if (!copy) return [];
  const entry = approvals.entryFor(run.id);
  const out = [];
  const text = entry ? waitingText(entry, copy) : autoText(run, copy);
  if (text) out.push(h("span", { class: "pl-run-approval", "data-testid": "pl-run-approval" }, text));
  const state = approvals.outcomeOf(run.id);
  const busy = approvals.isBusy(run.id);
  const note = busy ? APPROVING : state === "done" && run.status === "pending" && !entry ? copy.approvalDone : state === "refused" ? copy.approvalRefused : state === "failed" ? GENERIC : null;
  if (note) out.push(h("span", { class: "pl-run-approval-note", role: "status", "data-testid": "pl-run-approval-note" }, note));
  if (entry && entry.canApprove) {
    out.push(
      h(
        "button",
        // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out.
        { type: "button", class: "pl-act", "data-testid": "pl-approve-run", "aria-label": copy.approvalButton + ": " + run.role, "aria-disabled": busy ? "true" : "false", onClick: () => approvals.approve(run.id) },
        busy ? APPROVING : copy.approvalButton
      )
    );
  }
  return out;
}

// --- Proposal inbox (D#483 S3-L2b; folded in here for the boot-file budget) ---
// D#483 S3-L2b: the Pipeline app's Inbox tab. The proposals of one repository, filtered by state, with the buttons of S3 Spec
// section 1 (Approve, Reject, Move back to inbox, Withdraw approval, Open in Pipeline).
//
// Rules this file keeps, each with a test in test/pipeline-inbox.test.mjs or e2e/pipeline-inbox.spec.ts:
//  - What a person reads for each outcome comes from the sentence tables below, never from a server message or code.
//  - Every button shows a sentence while it is sending and after a refusal. A refusal that means the list is out of date
//    (a 409, a 404) re-reads the list, and the sentence stays where the row was.
//  - Approve carries an Idempotency-Key. The key is kept across a try whose outcome is unknown (offline, timeout, 5xx) so
//    that the next click replays the same decision, and dropped as soon as the server has answered.
//  - A 429 disables every decision button and counts down from Retry-After (createRetryGate); nothing the server wrote is shown.
//  - No text node is ever "null" or "undefined": every value goes through str() or a presence check before it is drawn.
//  - Text only, built with h().

/**
 * The filters (D#483 S4-h): the four sections of new proposals, then the decided ones. A section is asked of the server by `section`
 * (it implies product-owned and state=new); the Inbox never works out a section itself. "Your own loop" shows loop-owned proposals of every state.
 */
export const FILTERS = [
  { key: "new", label: "New", query: "state=new&owner=product&section=new", empty: "Nothing is waiting for a decision. New proposals appear here once they've been checked." },
  { key: "being_checked", label: "Being checked", query: "state=new&owner=product&section=being_checked", intro: "We're checking these against your repository. They move to New when the check is done. Usually done in about a minute.", empty: "Nothing is being checked right now." },
  { key: "couldnt_confirm", label: "Couldn't confirm", query: "state=new&owner=product&section=couldnt_confirm", intro: "We couldn't confirm these against your repository. Read what didn't match before you approve one.", empty: "Nothing here. Every proposal we checked was confirmed." },
  { key: "not_checked", label: "Not checked", query: "state=new&owner=product&section=not_checked", empty: "Every proposal has been checked or is being checked." },
  { key: "approved", label: "Approved", query: "state=approved", empty: "Nothing has been approved yet." },
  { key: "rejected", label: "Rejected", query: "state=rejected", empty: "Nothing has been rejected." },
  { key: "withdrawn", label: "Closed at source", query: "state=withdrawn", empty: "Nothing has been closed or finished at its source since the last import." },
  { key: "own_loop", label: "Your own loop", query: "owner=internal_loop", empty: "None of this repository's items belong to your own development loop." },
];

// D#483 S4-h: what a person reads about a proposal's check. Fixed, owner-approved text; the number in the spent-tries line comes from the row's own cap.
export const EXTERNAL_SENTENCE = "From someone without admin or maintain access. Read it before approving.";
// An issue opened by one of our own agent runs (the server sets `origin` from the platform's bot logins). Fixed text; it changes nothing about who decides.
export const AGENT_RUN_SENTENCE = "Opened by a fulcrumaxe agent run. A person decides.";
export const PARTLY_SENTENCE = "Part of this was confirmed. Read the parts that weren't before you approve it.";
export const NOT_CHECKED_SENTENCE = "Not checked yet: add a model key or connect a runner";
export const BEING_CHECKED_SENTENCE = "You can approve this once it's been checked.";
export const RETRY_SENTENCE = "The check didn't finish. We'll try again at the next check.";
export const NO_EVIDENCE_SENTENCE = "No evidence was found for this proposal.";
export const NO_CLAIMS_SENTENCE = "There was nothing to check in this proposal.";
// The two sentences above are for a check that finished. While there is no finished check, the detail says so instead.
export const DETAIL_PENDING_SENTENCE = "Not checked yet. Claims and evidence show here once the check is done.";
export const DETAIL_FAILED_SENTENCE = "The check didn't finish, so there are no claims or evidence to show.";

// D#483 S4-b2b: why a pending check is waiting, from the detail's `verify_wait`. `queued` (and anything this build does not know) keeps the
// plain pending sentence above.
export const VERIFY_WAIT_SENTENCES = {
  daily_limit: "Waiting: today's limit for checking outside proposals is reached — it is checked tomorrow.",
  daily_spend: "Waiting: this repository's daily checking budget is used — it is checked tomorrow.",
  runner_check_not_built: "This repository runs work on your own runner. The check for this proposal runs there, so it waits here until that finishes.",
};

/**
 * The line for a proposal whose check has not produced a result (pending, check failed, not checked); "" once a check has finished.
 * `wait` is the detail's `verify_wait`; it only changes the line of a pending check.
 */
export function unfinishedCheckLine(p, wait) {
  if (p.verification === "pending") return typeof wait === "string" && Object.hasOwn(VERIFY_WAIT_SENTENCES, wait) ? VERIFY_WAIT_SENTENCES[wait] : DETAIL_PENDING_SENTENCE;
  if (p.verification === "check_failed") return DETAIL_FAILED_SENTENCE;
  if (p.verification === "not_checked") return NOT_CHECKED_SENTENCE;
  return "";
}
export const CLAIM_VERDICTS = {
  supported: "Confirmed in the repository.",
  unverifiable: "Couldn't be checked against the repository.",
  pending: "Not checked yet.",
};
export const REFUTE_REASONS = {
  cite_not_found: "Not confirmed: the file or lines it points to aren't in the repository at this commit.",
  cite_mismatch: "Not confirmed: the lines it points to don't say this.",
  contradicted: "Not confirmed: the repository says otherwise.",
};

/** The line for a check that gave up; null when the row has no cap to name. */
export const spentSentence = (max) => (typeof max === "number" && Number.isFinite(max) ? "The check didn't finish after " + max + " tries, so this proposal stays unconfirmed." : null);

/** A check that ran into its cost limit: no other try is announced. */
export const COST_LIMIT_SENTENCE = "The check reached the most one check may cost before it finished, so it isn't tried again. You can still approve this proposal.";

/** The sentence beside a claim: its verdict, and for a refusal its reason. "" for a verdict this build does not know. */
export function claimVerdict(c) {
  if (c.verdict === "refuted") return typeof c.refute_code === "string" && has(REFUTE_REASONS, c.refute_code) ? REFUTE_REASONS[c.refute_code] : "";
  return typeof c.verdict === "string" && has(CLAIM_VERDICTS, c.verdict) ? CLAIM_VERDICTS[c.verdict] : "";
}

/**
 * The words naming one piece of evidence, from its kind and `ref` (grammar: `<path>:<a>-<b>`, `<path>:<n>`, `#<n>`). A ref that does not parse
 * is shown as stored, as text. `commit` ("at commit ...") is kept apart so it can follow the link.
 */
export function evidenceLabel(e) {
  const ref = typeof e.ref === "string" ? e.ref : "";
  if (e.kind === "interview_answer") return { label: "From your interview answers", commit: "" };
  if (e.kind === "preview") return { label: "Found in the preview", commit: "" };
  if (e.kind === "issue" || e.kind === "discussion") {
    const n = /^#([1-9][0-9]*)$/.exec(ref);
    return { label: n ? (e.kind === "issue" ? "Issue #" : "Discussion #") + n[1] : ref, commit: "" };
  }
  const m = /^(.+):([1-9][0-9]*)(?:-([1-9][0-9]*))?$/.exec(ref);
  if (!m || (e.kind !== "file_lines" && e.kind !== "doc_passage")) return { label: ref, commit: "" };
  const where = m[3] && m[3] !== m[2] ? "lines " + m[2] + " to " + m[3] : "line " + m[2];
  const sha = typeof e.commit_sha === "string" && /^[0-9a-f]{7,}$/.test(e.commit_sha) ? e.commit_sha.slice(0, 7) : "";
  return e.kind === "doc_passage" ? { label: "From " + m[1] + ", " + where, commit: "" } : { label: m[1] + ", " + where, commit: sha ? "at commit " + sha : "" };
}

/** The check lines a row shows: all of them while it is new; once decided only the two about where it came from, and none for the loop's own items. */
export function rowCheckSentences(p) {
  if (p.owner_process === "internal_loop") return [];
  return checkSentences(p).filter((s) => p.state === "new" || s === EXTERNAL_SENTENCE || s === AGENT_RUN_SENTENCE);
}

/** The sentences under a new proposal about where it came from and how its check went, from its own fields. */
export function checkSentences(p) {
  const out = [];
  if (p.provenance === "external") out.push(EXTERNAL_SENTENCE);
  if (p.origin === "agent_run") out.push(AGENT_RUN_SENTENCE);
  if (p.verification === "partly_verified") out.push(PARTLY_SENTENCE);
  if (p.verification === "check_failed") {
    const s = p.verify_at_cost_limit === true ? COST_LIMIT_SENTENCE : p.verify_retry === true ? RETRY_SENTENCE : spentSentence(p.verify_attempts_max);
    if (s) out.push(s);
  }
  return out;
}

/** The sentence that explains a disabled Approve, from the section the server put the proposal in. "" when Approve is open. */
export const approveBlock = (p) => (p.inbox_section === "being_checked" ? BEING_CHECKED_SENTENCE : p.inbox_section === "not_checked" ? NOT_CHECKED_SENTENCE : "");

/** Shown instead of "Enter a higher one" when the remaining monthly budget is below the first run's cost. Fixed text. */
export const LOW_BUDGET_SENTENCE = "Your remaining budget this month is lower than the cost of the first run. Raise the monthly budget to approve this.";

/** The start of the refusal for a limit under the first run's cost; the minimum, when known, ends it. */
const TOO_LOW_PREFIX = "That limit is too low to start this item.";

/** The sentence a person reads after a refusal or a failed call, by the code the server (or the network) answered with. */
export const REFUSALS = {
  not_new: "This proposal isn't waiting for a decision any more, so nothing was changed. The list has been refreshed.",
  not_rejected: "This proposal isn't rejected any more, so nothing was changed. The list has been refreshed.",
  not_approved: "This proposal isn't approved any more, so nothing was changed. The list has been refreshed.",
  work_started: "Work has already started on this item, so the approval can't be withdrawn. Cancel the run from its card on the board instead.",
  owned_by_internal_loop: "Your own development loop handles this. fulcrumaxe only shows it, so nothing was changed.",
  repo_not_connected: "This repository isn't connected any more, so nothing was changed. Install the GitHub App on it again to approve its proposals.",
  work_item_wrong_repo: "The work item for this proposal belongs to another repository, so nothing was changed.",
  work_item_wrong_stage: "The work item for this proposal has already moved past Triaged, so nothing was changed.",
  amount_required: "Set a limit for this item: we can't estimate it yet",
  envelope_below_first_run: TOO_LOW_PREFIX + " Enter a higher one.",
  over_account_budget: "That limit is more than this account can still spend this month.",
  insufficient_role: "Only an owner or an admin can decide proposals.",
  session_required: "Sign in again to do this.",
  run_actions_unavailable: "Starting work isn't available right now, so nothing was changed. Try again later.",
  not_found: "This proposal isn't there any more, so nothing was changed. The list has been refreshed.",
  idempotency_key_reused: "That request was already used. Reload the list and try again.",
  idempotency_in_progress: "The last try is still being handled. Wait a moment, then try again.",
  offline: "Couldn't reach the server, so nothing was changed. Check your connection and try again.",
  timeout: "The server took too long to answer. Check the list before you try again.",
  server_error: "Something went wrong on our side. Check the list before you try again.",
};
const INBOX_GENERIC = "That didn't work. Nothing was changed.";
/** Marks a row's sentence as "rate limited": it is drawn from the live countdown, not from a stored string. */
const RATE = Symbol("rate");
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The sentence for a failed call: a 429 counts down, a known code has its own sentence, anything else is generic. */
export function refusalSentence(e, est) {
  if (isRateLimited(e)) return "You're changing things too fast. " + retryWords(waitSeconds(e));
  const code = e && typeof e.code === "string" ? e.code : "";
  // A higher limit cannot help when what the account has left is itself below the first run's cost.
  if (code === "envelope_below_first_run" && est && isNum(est.remaining) && isNum(est.firstRun) && est.remaining < est.firstRun) return LOW_BUDGET_SENTENCE;
  // The floor the server named in its answer, else the one the estimate read gave; with neither the sentence stays as it was.
  if (code === "envelope_below_first_run") {
    const floor = isNum(e.minimumUsd) ? e.minimumUsd : est && isNum(est.firstRun) ? est.firstRun : null;
    if (floor !== null) return TOO_LOW_PREFIX + " Enter at least " + dollarsUp(floor) + ".";
  }
  if (has(REFUSALS, code)) return REFUSALS[code];
  if (e && e.kind === "server_error") return REFUSALS.server_error;
  return INBOX_GENERIC;
}

// D#483 S5-e1: the limit a person gives an item as they approve it.
export const AMOUNT_LABEL = "Limit for this item (USD)";
/** The Spec's sentence for a proposal with no estimate; shown beside the field and again if the server answers `amount_required`. */
export const AMOUNT_SENTENCE = REFUSALS.amount_required;
const AMOUNT_RE = /^\d+(\.\d{1,4})?$/;
const round4 = (n) => Math.round(n * 1e4) / 1e4;
const dollars = (n) => "$" + n.toFixed(2);
/** A minimum in dollars, rounded UP to the cent so that typing exactly what it says is enough. */
const dollarsUp = (n) => dollars(Math.ceil(n * 100 - 1e-6) / 100);

/** The pre-fill the server computes (total x (1 + margin), capped at the remaining budget), from the figures the estimate route returns. */
export function prefillAmount(total, marginPct, remaining) {
  const want = round4(total * (1 + (isNum(marginPct) ? marginPct : 0) / 100));
  const cap = Math.floor(Math.max(0, remaining) * 1e4 + 1e-9) / 1e4;
  return want > cap ? cap : want;
}

/** The hint inside an empty limit field: the smallest limit the server said would start the item. "" while it is not known, or when what the account has left is below it (no limit would do). */
export function amountPlaceholder(est) {
  if (!est || !isNum(est.firstRun)) return "";
  if (isNum(est.remaining) && est.remaining < est.firstRun) return "";
  return "at least " + dollarsUp(est.firstRun);
}

/**
 * What the field holds, checked before anything is sent. `est` is that proposal's estimate (or undefined when it could not be read).
 * { ok: true, amount } where amount is a number, or null to send no amount (the server pre-fills); else { ok: false, sentence }.
 */
export function checkAmount(text, est) {
  const t = typeof text === "string" ? text.trim() : "";
  if (t === "") return est && est.basis === "none" ? { ok: false, sentence: AMOUNT_SENTENCE } : { ok: true, amount: null };
  if (!AMOUNT_RE.test(t)) return { ok: false, sentence: "Enter a limit in dollars, like 12.50." };
  const n = Number(t);
  if (!(n > 0)) return { ok: false, sentence: "Enter a limit above $0." };
  if (est && isNum(est.remaining) && n > est.remaining) return { ok: false, sentence: "Enter a limit of " + dollars(Math.floor(est.remaining * 100) / 100) + " or less: that is what this account can still spend this month." };
  return { ok: true, amount: n };
}

// D#483 S5-e2: the spend-limit line in the open card, and the owner/admin "Raise the limit" field (PUT /api/v1/envelopes/{id}).
/** The same cap the route's own `amountField` holds `amount_usd` to (packages/api/src/routes/proposal-envelopes.ts). */
const MAX_ENVELOPE_AMOUNT_USD = 99_999_999;

/** What the raise field holds, checked before anything is sent: a bad amount never costs a request. */
export function checkEnvelopeAmount(text) {
  const t = typeof text === "string" ? text.trim() : "";
  if (!AMOUNT_RE.test(t)) return { ok: false, sentence: "Enter a limit in dollars, like 12.50." };
  const n = Number(t);
  if (/\.\d{3}/.test(t)) return { ok: false, sentence: "Enter at most two decimals, like 12.50." };
  if (!(n > 0)) return { ok: false, sentence: "Enter a limit above $0." };
  if (n > MAX_ENVELOPE_AMOUNT_USD) return { ok: false, sentence: "Enter a limit of $" + MAX_ENVELOPE_AMOUNT_USD.toLocaleString("en-US", { minimumFractionDigits: 2 }) + " or less." };
  return { ok: true, amount: n };
}

/** Criterion 9: the card's existing "N agent runs finished" line is this item's own run total; this says whose spending the envelope's `used` figure counts, so the two are not read as a contradiction. */
export const SPEND_SCOPE_WORDS = { item: "Used by this item and its planned PRs.", batch: "Shared with the other items approved with it." };
/** Criterion 17: the weekly auto-start envelope is changed from the Autonomy app, not this field (PUT /api/v1/envelopes/{id} refuses it, 409 envelope_scope). */
export const WEEKLY_SPEND_NOTE = "This is the weekly auto-start limit. Change it from Autonomy, not here.";

/** Criterion 10: how many planned PRs this limit holds back; null (no line) when none do. */
export function waitingItemsLine(n) {
  if (!Number.isInteger(n) || n < 1) return null;
  return n + (n === 1 ? " planned PR is" : " planned PRs are") + " waiting on this limit.";
}

/**
 * A split's estimate of everything still to come, shown only while it is above the limit. It is not `needed_usd` (what the next starts could take, which the raise field
 * starts at). When the account cannot spend that much more this month, it says that a raise alone will not do it, and what will.
 */
export function toComeLines(env) {
  if (!env || !isNum(env.to_come_usd) || !(env.to_come_usd > env.amount_usd)) return [];
  const total = money(env.to_come_usd);
  const lines = ["Everything still to come, every unfinished part and follow-up included, is estimated at " + total + " in all, with what is already used. That is more than this limit: raising it to " + total + " means raising it once. It is an estimate, not money set aside."];
  if (isNum(env.account_left_usd)) lines.push("A raise alone will not get there: this account can spend " + money(env.account_left_usd) + " more this month. Raise the monthly budget first, or wait for the next month, then raise this limit.");
  return lines;
}

const ENVELOPE_GENERIC ="That didn't work. The limit wasn't changed.";
/** Criterion 16: every refusal `PUT /api/v1/envelopes/{id}` can answer, worded for a limit (not REFUSALS' proposal wording). */
export const ENVELOPE_REFUSALS = {
  over_account_budget: "That limit is more than this account can still spend this month.",
  setting_changed: "The limit changed while you saved. Check the figure above, then try again.",
  envelope_scope: WEEKLY_SPEND_NOTE,
  insufficient_role: "Only an owner or an admin can raise a spend limit.",
  not_found: "This item's spend limit isn't there any more. Close and reopen the card.",
  offline: OFFLINE_MESSAGE,
  timeout: TIMEOUT_MESSAGE,
  server_error: SERVER_ERROR_MESSAGE,
};
/** The sentence for a refused or failed raise, by the code the server (or the network) answered with; the figures are never touched here. */
export function envelopeRefusalSentence(e) {
  if (isRateLimited(e)) return "You're changing things too fast. " + retryWords(waitSeconds(e));
  const code = e && typeof e.code === "string" ? e.code : "";
  if (code === "envelope_below_first_run") {
    const floor = isNum(e.minimumUsd) ? e.minimumUsd : null;
    return floor !== null ? TOO_LOW_PREFIX + " Enter at least " + dollarsUp(floor) + "." : REFUSALS.envelope_below_first_run;
  }
  if (has(ENVELOPE_REFUSALS, code)) return ENVELOPE_REFUSALS[code];
  if (e && e.kind === "server_error") return ENVELOPE_REFUSALS.server_error;
  return ENVELOPE_GENERIC;
}

const ENVELOPE_UNCHECKED = "The current limit couldn't be read, so nothing was sent. Try again.";
const ENVELOPE_UNKNOWN = "The answer was lost, and it isn't known whether the limit changed. Close and reopen the card to check.";
const ENVELOPE_NOT_REREAD = "The limit was raised. The rest couldn't be read again; close and reopen the card to see it.";
const notAboveSentence = (limit) => "The limit is " + money(limit) + " now. Enter more than that. Nothing was changed.";
/** What a lost answer turned out to mean, from the limit read afterwards. */
function lostReplySentence(limit, asked, before) {
  if (limit === asked) return "The answer was lost, but the limit is now " + money(limit) + ": the change went through.";
  if (limit === before) return "The answer was lost. The limit is still " + money(limit) + ", so the change has not gone through.";
  return "The answer was lost. The limit is now " + money(limit) + ", which is not the amount you entered.";
}

/** True when the failure leaves the outcome unknown (the call may have been processed), so a retry must replay its key. */
export const outcomeUnknown = (e) => !!e && (e.status === 0 || e.status >= 500);

/** What approve answered, as one sentence: `started`, and why not when it did not. */
export const NOT_STARTED = {
  no_write_install: "Approved. It waits at Triaged because the repository has no write-access GitHub App installed, so nothing was started.",
  not_issue_backed: "Approved onto the roadmap. Work on it starts once the pipeline can take a Discussion or a task as its input, so nothing was started yet.",
  owned_by_internal_loop: "Approved, but your own development loop owns this item, so fulcrumaxe doesn't start it.",
};
export function approvedSentence(res) {
  if (res && res.started === true) return "Approved and started. The agents are reading it now, and its card moves on the board when they are done.";
  const reason = res && typeof res.not_started_reason === "string" ? res.not_started_reason : "";
  return has(NOT_STARTED, reason) ? NOT_STARTED[reason] : "Approved. It waits at Triaged, so nothing was started.";
}

export const INBOX_SENDING = {
  approve: "Approving…",
  reject: "Rejecting…",
  restore: "Moving it back to the inbox…",
  "withdraw-approval": "Withdrawing the approval…",
};
export const INBOX_DONE = {
  reject: "Rejected. It is under Rejected, where you can move it back to the inbox.",
  restore: "Moved back to the inbox.",
  "withdraw-approval": "Approval withdrawn. Its work item was closed and the proposal is back in New.",
};
export const PUBLIC_TITLE_SENTENCE = "This repository is paired with a public one. The title above can become the title of a public pull request, so read it before you approve.";
export const DETACHED_SENTENCE ="This repository isn't connected any more, so it can't be approved. Its proposals stay readable.";
export const LOOP_SENTENCE = "Your own development loop handles this. fulcrumaxe only shows it.";
export const SOURCE_GONE_SENTENCE = "Closed or finished at its source, so it left the inbox. If it reopens, the next import brings it back.";

/** Replaces the children of `el`, leaving out the absent ones: replaceChildren(null) would draw the word "null". */
// dom-insert-ok: the filter drops every absent child before the insert
const fill = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k != null && k !== false));
const str = (v) => (typeof v === "string" ? v : "");
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** A row is drawn only when it has what the row needs; a malformed one is left out rather than drawn with holes. */
export function validProposal(p) {
  return !!p && typeof p === "object" && typeof p.id === "string" && p.id !== "" && typeof p.title === "string" && p.title !== "" &&
    ["new", "approved", "rejected", "withdrawn"].includes(p.state) && Array.isArray(p.sources);
}

/** "Issue #12", "Discussion #483", "Task D#2 · H14a", "Preview", "Docs", "Code", in that order, for the sources a proposal has. */
export function badgesFor(p) {
  const out = [];
  if (isNum(p.gh_number) && p.sources.includes("github_issue")) out.push("Issue #" + p.gh_number);
  if (isNum(p.discussion_number)) out.push("Discussion #" + p.discussion_number);
  if (str(p.task_key)) out.push("Task " + p.task_key.replace(":", " · "));
  if (p.sources.includes("preview")) out.push("Preview");
  if (p.sources.includes("docs")) out.push("Docs");
  if (p.sources.includes("code")) out.push("Code");
  return out;
}

/** Category hint, estimate and milestone title, only the ones present. */
export function detailsFor(p) {
  const out = [];
  if (str(p.category_hint)) out.push(p.category_hint);
  if (isNum(p.estimate_usd)) out.push("Estimate $" + p.estimate_usd.toFixed(2));
  const milestone = str(p.milestone_title) || str(p.milestone_key);
  if (milestone) out.push(milestone);
  return out;
}

/** The live stage of an approved row's work item, by its label (never the raw stage key). */
export const stageWords = (stage) => (typeof stage === "string" && has(STAGE_LABELS, stage) ? STAGE_LABELS[stage] : "");

/**
 * Says `text` in a polite live region. A screen reader announces a change, so the region is emptied first and the text set
 * on the next frame: the same sentence twice (a second identical refusal) is then announced twice.
 */
export function sayLive(el, text) {
  el.textContent = "";
  if (el._sayFrame != null) (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(el._sayFrame);
  el._sayFrame = null;
  if (!text) return;
  const set = () => {
    el._sayFrame = null;
    el.textContent = text;
  };
  el._sayFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(set) : setTimeout(set, 0);
}

const newKey = () => (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : null);

/**
 * `getRepo()` answers { id, name, connected } for the picked repository (name is owner/name), or null when none is picked.
 * `onOpenWorkItem(id)` is the app's way to show a work item on the board.
 */
/** The Inbox names an auto-started item for a week. Older ones are on the board, and their card says how they started. */
const AUTO_NOTICE_MS = 7 * 24 * 60 * 60 * 1000;
/** Within the last week by the page's own clock; a time in the future, or one that does not parse, is not recent. */
const isRecent = (iso) => {
  const age = Date.now() - Date.parse(iso);
  return age >= 0 && age <= AUTO_NOTICE_MS;
};

/** How often the Being checked list is read again while it shows a proposal (milliseconds). The server records an answer within seconds of the run ending; this only has to notice. */
export const CHECK_WATCH_MS = 8000;
export const CHECK_DONE_SENTENCE = "A check finished. Those proposals moved to New.";

/**
 * Re-reads one list while it is worth watching: `active()` says so (the Being checked filter, ready, with rows). Each tick reads, hands the answer to `apply`, and
 * schedules the next only while `active()` still holds, so it stops on its own once the list is empty or the person leaves. Skipped while the page is hidden. A failed
 * read keeps what is showing and is tried again. No DOM: timers and visibility are injected.
 */
export function createCheckWatch({ read, apply, active, every = CHECK_WATCH_MS, setT = setTimeout, clearT = clearTimeout, hidden = () => typeof document !== "undefined" && document.hidden }) {
  let timer = null;
  let stopped = false;
  const schedule = () => {
    if (timer === null && !stopped && active()) timer = setT(tick, every);
  };
  async function tick() {
    timer = null;
    if (stopped || !active()) return;
    if (!hidden()) {
      try {
        apply(await read());
      } catch {
        // fx-swallow-ok: a failed read leaves the list showing as it is; the next tick asks again
      }
    }
    schedule();
  }
  return {
    start: schedule,
    stop() {
      stopped = true;
      if (timer !== null) clearT(timer);
      timer = null;
    },
  };
}

export function createInbox({ call = api, getRepo, onOpenWorkItem = () => {} }) {
  const view = h("div", { class: "pl-inbox-view" });
  const live = h("p", { class: "pl-sr", role: "status", "aria-live": "polite", "data-testid": "pl-inbox-live" });
  const root = h("section", { class: "pl-inbox", "aria-labelledby": "pl-inbox-h", "data-testid": "pl-inbox" }, view, live);
  let filter = "new";
  let rows = [];
  let cursor = null;
  let status = "idle"; // idle | loading | ready | error
  let moreBusy = false;
  let moreFailed = false;
  let note = ""; // a sentence for the whole list: the outcome of the last decision
  let limited = 0; // seconds left of a 429
  const rowNote = new Map(); // proposal id -> the sentence under its buttons
  const notes = new Map(); // proposal id -> the reject note being typed
  const keys = new Map(); // proposal id -> the Idempotency-Key of an approve whose outcome is unknown
  const amounts = new Map(); // proposal id -> the limit being typed (a string)
  const estimates = new Map(); // proposal id -> { basis, remaining, ... } from the estimate route; absent when it could not be read
  const opened = new Set(); // proposal ids whose evidence and claims are showing
  const detailsById = new Map(); // proposal id -> { status: loading | ready | error, claims, evidence, stamp }; read once per opening, never by the list
  const sending = new Set();
  let ac = null;
  let seq = 0;
  let destroyed = false;
  let loadedFor = null; // the repo id the rows belong to
  let autoStarted = []; // D#483 S5-b1a-2: items the repo's dial started on its own and announced, newest first: [{ id, title, workItemId }]
  let autostartOff = null; // D#483 S5-b1a-2: the server's own sentence while the weekly auto-start limit is off; null when it is on or could not be read
  let paired = false; // the repository is paired with a public one; false too when that could not be read

  // While Being checked shows a proposal, its answer arrives on the server without any event this page hears: read the list again, quietly, until it empties.
  const sig = (list) => list.map((r) => r.id + "|" + stampOf(r)).join(",");
  const watch = createCheckWatch({
    active: () => !destroyed && filter === "being_checked" && status === "ready" && rows.length > 0,
    read: async () => {
      const repo = getRepo();
      const mine = seq;
      if (!repo) return null;
      const body = await call("GET", "/api/v1/proposals?repo_id=" + encodeURIComponent(repo.id) + "&" + query());
      return mine === seq && repo.id === loadedFor ? body : null;
    },
    apply: (body) => {
      if (!body || destroyed || filter !== "being_checked") return;
      const next = Array.isArray(body.proposals) ? body.proposals.filter(validProposal) : [];
      if (sig(next) === sig(rows)) return;
      const left = rows.some((r) => !next.some((n) => n.id === r.id));
      rows = next;
      cursor = typeof body.next_cursor === "string" && body.next_cursor !== "" ? body.next_cursor : null;
      paint();
      if (left) announce(CHECK_DONE_SENTENCE);
    },
  });

  const gate = createRetryGate({
    onChange: (remaining) => {
      limited = remaining;
      if (remaining === 0) {
        for (const [id, s] of rowNote) if (s === RATE) rowNote.delete(id);
      }
      if (!destroyed) paint();
    },
  });

  const query = () => FILTERS.find((f) => f.key === filter).query;

  function announce(text) {
    sayLive(live, text);
  }

  async function load({ keepNotes = false } = {}) {
    const repo = getRepo();
    const mine = ++seq;
    if (ac) ac.abort();
    ac = null;
    // A "Show more" that was in flight belongs to the list being replaced: its answer is dropped, so it cannot clear these.
    moreBusy = false;
    moreFailed = false;
    if (!repo) {
      rows = [];
      cursor = null;
      status = "ready";
      loadedFor = null;
      paint();
      return;
    }
    if (loadedFor !== repo.id) {
      rows = [];
      cursor = null;
      loadedFor = repo.id;
      note = "";
      rowNote.clear();
      notes.clear();
      keys.clear();
      amounts.clear();
      estimates.clear();
      opened.clear();
      detailsById.clear();
    }
    if (!keepNotes) note = "";
    ac = new AbortController();
    status = "loading";
    moreFailed = false;
    paint();
    try {
      const body = await call("GET", "/api/v1/proposals?repo_id=" + encodeURIComponent(repo.id) + "&" + query(), undefined, ac.signal);
      if (mine !== seq || destroyed) return;
      rows = body && Array.isArray(body.proposals) ? body.proposals.filter(validProposal) : [];
      cursor = body && typeof body.next_cursor === "string" && body.next_cursor !== "" ? body.next_cursor : null;
      status = "ready";
    } catch (e) {
      if ((e && e.name === "AbortError") || mine !== seq || destroyed) return;
      status = "error";
    }
    paint();
    if (status === "ready") {
      watch.start();
      void loadEstimates(repo, mine);
      void loadAutostart(mine);
      void loadAutoStarted(repo, mine);
      void loadPairing(repo, mine);
      // An opened proposal whose check changed since its detail was read is read again; one that left the list is closed.
      for (const id of [...opened]) {
        const p = rows.find((r) => r.id === id);
        if (!p) {
          opened.delete(id);
          detailsById.delete(id);
        } else if (!detailsById.has(id) || (detailsById.get(id).status === "ready" && detailsById.get(id).stamp !== stampOf(p))) void fetchDetail(p);
      }
    }
  }

  const stampOf = (p) => str(p.verified_at) + "|" + str(p.verification);

  /** The claims and evidence of one proposal: the detail route, once per opening. A bad row in the answer is left out, not drawn with holes. */
  async function fetchDetail(p) {
    const stamp = stampOf(p);
    detailsById.set(p.id, { status: "loading", claims: [], evidence: [], stamp });
    paint();
    try {
      const res = await call("GET", "/api/v1/proposals/" + encodeURIComponent(p.id));
      if (destroyed || !opened.has(p.id)) return;
      const got = res && res.proposal && typeof res.proposal === "object" ? res.proposal : null;
      if (!got || !Array.isArray(got.claims) || !Array.isArray(got.evidence)) throw new Error("shape");
      detailsById.set(p.id, {
        status: "ready",
        claims: got.claims.filter((c) => c && typeof c.id === "string" && typeof c.text === "string"),
        evidence: got.evidence.filter((e) => e && typeof e.id === "string" && typeof e.kind === "string"),
        wait: typeof got.verify_wait === "string" ? got.verify_wait : null,
        stamp,
      });
    } catch {
      if (destroyed || !opened.has(p.id)) return;
      detailsById.set(p.id, { status: "error", claims: [], evidence: [], stamp });
    }
    paint();
  }

  function toggle(p) {
    if (opened.has(p.id)) {
      opened.delete(p.id);
      detailsById.delete(p.id);
      paint();
    } else {
      opened.add(p.id);
      void fetchDetail(p);
    }
  }

  /** Whether this repository is paired with a public one, read once per load: an approval then needs to say that the title can be seen there. A failed read says nothing. */
  async function loadPairing(repo, mine) {
    try {
      const res = await call("GET", "/api/v1/repos/" + encodeURIComponent(repo.id) + "/pairing");
      if (mine !== seq || destroyed) return;
      paired = !!res && res.enabled === true;
      paint();
    } catch {
      if (mine !== seq || destroyed) return;
      paired = false;
    }
  }

  /** The weekly auto-start limit, read once per load. While it is off nothing starts on its own, and the Inbox says how to turn it on in the server's own sentence. A failed read shows nothing. */
  async function loadAutostart(mine) {
    try {
      const res = await call("GET", "/api/v1/account/autostart-envelope");
      if (mine !== seq || destroyed) return;
      autostartOff = res && res.enabled === false && typeof res.off_sentence === "string" && res.off_sentence.trim() !== "" ? res.off_sentence.trim() : null;
      paint();
    } catch {
      if (mine !== seq || destroyed) return;
      autostartOff = null;
    }
  }

  /** The approved proposals the dial started on its own and announced (the server marks them `auto_started`), from the first page of the approved list. A failed read shows no notice. */
  async function loadAutoStarted(repo, mine) {
    try {
      const body = await call("GET", "/api/v1/proposals?repo_id=" + encodeURIComponent(repo.id) + "&state=approved&owner=product");
      if (mine !== seq || destroyed) return;
      const list = body && Array.isArray(body.proposals) ? body.proposals : [];
      autoStarted = list
        .filter((p) => validProposal(p) && p.auto_started === true && typeof p.work_item_id === "string" && p.work_item_id !== "" && isRecent(str(p.decided_at)))
        .map((p) => ({ id: p.id, title: p.title, workItemId: p.work_item_id, at: str(p.decided_at) }))
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .slice(0, 3);
      paint();
    } catch {
      if (mine !== seq || destroyed) return;
      autoStarted = [];
    }
  }

  /** One plain line per auto-started item, with the way to its card. Items that were started by a person, or by the dial on its "act" setting, have none. */
  function autoStartedNotices() {
    if (!autoStarted.length) return null;
    return h(
      "div",
      { class: "pl-inbox-autostarted", role: "status", "data-testid": "pl-inbox-autostarted" },
      autoStarted.map((n) =>
        h("p", { class: "pl-inbox-sentence", "data-testid": "pl-inbox-autostarted-line" }, "Started on its own under your setting: " + n.title + ". ",
          h("button", { type: "button", class: "pl-btn", "data-testid": "pl-inbox-autostarted-open", "data-focus": n.id + ":autostarted", onClick: () => onOpenWorkItem(n.workItemId) }, "Open its card"))
      )
    );
  }

  /** The estimate of every new, product-owned row not yet read, in sets of 50 (the route's limit). A failure leaves the field blank and optional. */
  async function loadEstimates(repo, mine) {
    const wanted = rows.filter((r) => r.state === "new" && r.owner_process !== "internal_loop" && !estimates.has(r.id)).map((r) => r.id);
    for (let i = 0; i < wanted.length; i += 50) {
      const ids = wanted.slice(i, i + 50);
      try {
        const res = await call("GET", "/api/v1/repos/" + encodeURIComponent(repo.id) + "/proposals/estimate?ids=" + ids.map(encodeURIComponent).join(","));
        if (mine !== seq || destroyed) return;
        const list = res && Array.isArray(res.proposals) ? res.proposals : [];
        for (const e of list) {
          if (!e || typeof e.proposal_id !== "string" || !ids.includes(e.proposal_id)) continue;
          const est = { basis: e.basis, remaining: isNum(res.remaining_budget_usd) ? res.remaining_budget_usd : undefined, firstRun: isNum(res.first_run_usd) ? res.first_run_usd : undefined };
          estimates.set(e.proposal_id, est);
          if (e.basis !== "none" && isNum(e.total_usd) && isNum(res.remaining_budget_usd) && !amounts.has(e.proposal_id)) {
            amounts.set(e.proposal_id, String(prefillAmount(e.total_usd, isNum(res.margin_pct) ? res.margin_pct : null, res.remaining_budget_usd)));
          }
        }
        paint();
      } catch {
        if (mine !== seq || destroyed) return;
      }
    }
  }

  async function loadMore() {
    const repo = getRepo();
    if (!repo || !cursor || moreBusy) return;
    moreBusy = true;
    moreFailed = false;
    paint();
    const mine = seq;
    try {
      const body = await call("GET", "/api/v1/proposals?repo_id=" + encodeURIComponent(repo.id) + "&" + query() + "&cursor=" + encodeURIComponent(cursor), undefined, ac ? ac.signal : undefined);
      if (mine !== seq || destroyed) return;
      const seen = new Set(rows.map((r) => r.id));
      for (const p of body && Array.isArray(body.proposals) ? body.proposals : []) if (validProposal(p) && !seen.has(p.id)) rows.push(p);
      cursor = body && typeof body.next_cursor === "string" && body.next_cursor !== "" ? body.next_cursor : null;
    } catch (e) {
      if ((e && e.name === "AbortError") || mine !== seq || destroyed) return;
      moreFailed = true;
    }
    moreBusy = false;
    paint();
    // The rows added by this page get their estimate (and pre-fill) like the first page's.
    if (!moreFailed) void loadEstimates(repo, mine);
  }

  async function act(p, path) {
    if (sending.has(p.id) || limited > 0) return;
    let amount = null;
    if (path === "approve") {
      // Checked before anything is sent: a bad limit never costs a request, and says what to fix.
      const checked = checkAmount(amounts.get(p.id) || "", estimates.get(p.id));
      if (!checked.ok) {
        rowNote.set(p.id, checked.sentence);
        announce(checked.sentence);
        paint();
        return;
      }
      amount = checked.amount;
    }
    sending.add(p.id);
    rowNote.set(p.id, INBOX_SENDING[path]);
    announce(INBOX_SENDING[path]);
    paint();
    const opts = {};
    if (path === "approve") {
      const k = keys.get(p.id) || newKey();
      if (k) {
        keys.set(p.id, k);
        opts.idempotencyKey = k;
      }
    }
    let body;
    if (path === "approve" && amount !== null) body = { amount_usd: amount };
    if (path === "reject") {
      const text = (notes.get(p.id) || "").trim();
      body = { note: text === "" ? null : text };
    }
    try {
      const res = await call("POST", "/api/v1/proposals/" + encodeURIComponent(p.id) + "/" + path, body, undefined, path === "approve" ? opts : undefined);
      keys.delete(p.id);
      notes.delete(p.id);
      amounts.delete(p.id);
      estimates.delete(p.id);
      rowNote.delete(p.id);
      note = path === "approve" ? approvedSentence(res) : INBOX_DONE[path];
      announce(note);
      sending.delete(p.id);
      await load({ keepNotes: true });
    } catch (e) {
      if (e && e.name === "AbortError") {
        sending.delete(p.id);
        rowNote.delete(p.id);
        paint();
        return;
      }
      if (!outcomeUnknown(e)) keys.delete(p.id);
      const sentence = refusalSentence(e, estimates.get(p.id));
      sending.delete(p.id);
      rowNote.set(p.id, isRateLimited(e) ? RATE : sentence);
      if (isRateLimited(e)) gate.start(waitSeconds(e));
      announce(sentence);
      if (e && (e.status === 409 || e.status === 404)) {
        await load({ keepNotes: true });
        // The row may be gone after the re-read (it moved to another filter): the sentence then speaks for the list.
        if (!rows.some((r) => r.id === p.id) && rowNote.get(p.id) === sentence) {
          rowNote.delete(p.id);
          note = sentence;
        }
      }
    }
    sending.delete(p.id);
    paint();
  }

  function button(label, p, path, extra) {
    const repo = getRepo();
    const unchecked = path === "approve" && approveBlock(p) !== "";
    const blocked = sending.has(p.id) || limited > 0 || unchecked || (path === "approve" && !!repo && !repo.connected);
    // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out. Clicks are ignored instead.
    const describe = path === "approve" || path === "reject" ? { "aria-describedby": "pl-inbox-title-" + p.id + (unchecked ? " pl-inbox-why-" + p.id : "") } : {};
    return h("button", { type: "button", class: "pl-btn", "data-testid": "pl-inbox-" + path, "data-focus": p.id + ":" + path, "aria-disabled": blocked ? "true" : "false", ...describe, onClick: () => !blocked && act(p, path), ...extra }, label);
  }

  function actions(p) {
    const repo = getRepo();
    if (p.owner_process === "internal_loop") return [h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-loop" }, LOOP_SENTENCE)];
    if (p.state === "new") {
      const id = "pl-note-" + p.id;
      const input = h("input", {
        type: "text",
        id,
        class: "pl-inbox-note",
        maxLength: 500,
        autocomplete: "off",
        placeholder: "Reason (optional)",
        value: notes.get(p.id) || "",
        "data-focus": p.id + ":note",
        "data-testid": "pl-inbox-note",
        onInput: (e) => notes.set(p.id, e.target.value),
      });
      const aid = "pl-amount-" + p.id;
      const est = estimates.get(p.id);
      const amountInput = h("input", {
        type: "text",
        id: aid,
        class: "pl-inbox-amount",
        inputMode: "decimal",
        autocomplete: "off",
        placeholder: amountPlaceholder(est) || null,
        value: amounts.get(p.id) || "",
        "aria-describedby": est && est.basis === "none" ? aid + "-line" : null,
        "data-focus": p.id + ":amount",
        "data-testid": "pl-inbox-amount",
        onInput: (e) => {
          // A different limit is a different request: an Idempotency-Key kept for an unknown outcome would be refused as reused.
          if (e.target.value !== (amounts.get(p.id) || "")) keys.delete(p.id);
          amounts.set(p.id, e.target.value);
        },
      });
      return [
        est && est.basis === "none" ? h("p", { class: "pl-inbox-line", id: aid + "-line", "data-testid": "pl-inbox-amount-line" }, AMOUNT_SENTENCE) : null,
        h("label", { class: "pl-inbox-amountlabel", for: aid }, AMOUNT_LABEL, amountInput),
        paired ? h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-public-title" }, PUBLIC_TITLE_SENTENCE) : null,
        button("Approve", p, "approve"),
        approveBlock(p) ? h("p", { class: "pl-inbox-line", id: "pl-inbox-why-" + p.id, "data-testid": "pl-inbox-approve-why" }, approveBlock(p)) : null,
        repo && !repo.connected ? h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-detached" }, DETACHED_SENTENCE) : null,
        h("label", { class: "pl-inbox-notelabel", for: id }, h("span", { class: "pl-sr" }, "Reason for rejecting " + p.title + " (optional)"), input),
        button("Reject", p, "reject"),
      ];
    }
    if (p.state === "rejected") return [button("Move back to inbox", p, "restore")];
    if (p.state === "approved") {
      return [
        p.work_item_stage === "triaged" ? button("Withdraw approval", p, "withdraw-approval") : null,
        typeof p.work_item_id === "string" && p.work_item_id !== ""
          ? h("button", { type: "button", class: "pl-btn", "data-testid": "pl-inbox-open", "data-focus": p.id + ":open", onClick: () => onOpenWorkItem(p.work_item_id) }, "Open in Pipeline")
          : null,
      ];
    }
    return [h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-gone" }, SOURCE_GONE_SENTENCE)];
  }

  function stamps(p) {
    const out = [];
    if (p.state === "approved") {
      const stage = stageWords(p.work_item_stage);
      out.push(h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-approved" }, (isNum(p.roadmap_position) ? "On the roadmap at position " + p.roadmap_position : "On the roadmap") + (stage ? ". Stage: " + stage : "") + "."));
    }
    if (p.state === "rejected") {
      out.push(h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-rejected" }, "Rejected", str(p.decided_at) ? [" ", timeNode(p.decided_at, true)] : null, str(p.reject_note) ? ". Note: " + p.reject_note : "."));
    } else if (p.state === "approved" && str(p.decided_at)) {
      out.push(h("p", { class: "pl-inbox-line" }, "Approved ", timeNode(p.decided_at, true), "."));
    }
    return out;
  }

  /** The claims (each with its verdict in words) and the evidence of an opened proposal. Text only: an excerpt or a claim is never read as markup. */
  function detailEl(p) {
    const d = detailsById.get(p.id);
    const id = "pl-inbox-detail-" + p.id;
    const wrap = (...kids) => h("div", { class: "pl-inbox-detail", id, "data-testid": "pl-inbox-detail" }, ...kids);
    if (!d || d.status === "loading") return wrap(h("p", { class: "pl-inbox-line", role: "status", "data-testid": "pl-inbox-detail-loading" }, "Loading…"));
    if (d.status === "error")
      return wrap(h("p", { role: "alert", "data-testid": "pl-inbox-detail-error" }, "The proposals couldn't be loaded."), h("button", { type: "button", class: "pl-btn", "data-focus": p.id + ":retry", onClick: () => void fetchDetail(p) }, "Try again"));
    const unfinished = unfinishedCheckLine(p, d.wait);
    // Nothing to list and no finished check: one line about the check, not "nothing to check" / "no evidence". Rows that do exist are still shown.
    if (unfinished && !d.claims.length && !d.evidence.length) return wrap(h("p", { class: "pl-inbox-line", "data-testid": "pl-check-status", "data-verification": str(p.verification) }, unfinished));
    const claims = d.claims.length
      ? h("ul", { class: "pl-claims", "data-testid": "pl-claims" }, d.claims.map((c) => h("li", { class: "pl-claim", "data-testid": "pl-claim", "data-verdict": str(c.verdict) }, h("span", { class: "pl-claim-text" }, c.text), claimVerdict(c) ? h("span", { class: "pl-claim-verdict", "data-testid": "pl-claim-verdict" }, claimVerdict(c)) : null)))
      : unfinished ? null : h("p", { class: "pl-inbox-line", "data-testid": "pl-no-claims" }, NO_CLAIMS_SENTENCE);
    const evidence = d.evidence.length
      ? h("ul", { class: "pl-evidence", "data-testid": "pl-evidence" }, d.evidence.map((e) => {
          const w = evidenceLabel(e);
          // The link is the server's own (built from the repository and the commit); anything but a GitHub https address is shown as plain text.
          const link = typeof e.url === "string" && e.url.startsWith("https://github.com/");
          return h("li", { class: "pl-evi", "data-testid": "pl-evi", "data-kind": e.kind },
            link ? h("a", { href: e.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-evi-link" }, w.label) : h("span", { "data-testid": "pl-evi-label" }, w.label),
            w.commit ? [" ", h("span", { "data-testid": "pl-evi-commit" }, w.commit)] : null,
            str(e.excerpt) ? h("p", { class: "pl-ins-text pl-evi-excerpt", "data-testid": "pl-evi-excerpt" }, e.excerpt) : null);
        }))
      : unfinished ? null : h("p", { class: "pl-inbox-line", "data-testid": "pl-no-evidence" }, NO_EVIDENCE_SENTENCE);
    return wrap(claims, evidence);
  }

  function rowEl(p) {
    const details = detailsFor(p);
    const badges = badgesFor(p);
    const open = opened.has(p.id);
    const checks = rowCheckSentences(p);
    return h(
      "li",
      { class: "pl-inbox-row", "data-testid": "pl-inbox-row", "data-id": p.id, "data-state": p.state },
      h(
        "h3",
        { class: "pl-inbox-title", id: "pl-inbox-title-" + p.id },
        // The title opens the evidence and claims, so the control needs no wording of its own.
        h("button", { type: "button", class: "pl-inbox-open", "aria-expanded": String(open), "aria-controls": open ? "pl-inbox-detail-" + p.id : null, "data-focus": p.id + ":toggle", "data-testid": "pl-inbox-toggle", onClick: () => toggle(p) }, p.title)
      ),
      badges.length ? h("p", { class: "pl-inbox-badges", "data-testid": "pl-inbox-badges" }, badges.join(" · ")) : null,
      details.length ? h("p", { class: "pl-inbox-details", "data-testid": "pl-inbox-details" }, details.join(" · ")) : null,
      checks.map((s) => h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-check" }, s)),
      open ? detailEl(p) : null,
      stamps(p),
      h("div", { class: "pl-inbox-actions" }, actions(p)),
      rowNote.has(p.id) ? h("p", { class: "pl-inbox-sentence", "data-testid": "pl-inbox-sentence" }, rowNote.get(p.id) === RATE ? "You're changing things too fast. " + retryWords(limited) : rowNote.get(p.id)) : null
    );
  }

  function body() {
    const repo = getRepo();
    if (!repo) return h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-empty" }, "Pick a repository to see its proposals.");
    if (status === "error")
      return h("div", { "data-testid": "pl-inbox-error" }, h("p", { role: "alert" }, "The proposals couldn't be loaded."), h("button", { type: "button", class: "pl-btn", "data-focus": "retry", onClick: () => load() }, "Try again"));
    if (status === "loading" && rows.length === 0) return h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-loading" }, "Loading proposals…");
    const intro = FILTERS.find((f) => f.key === filter).intro;
    const introEl = intro ? h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-intro" }, intro) : null;
    if (rows.length === 0) return h("div", {}, introEl, h("p", { class: "pl-inbox-line", "data-testid": "pl-inbox-empty" }, FILTERS.find((f) => f.key === filter).empty));
    return h(
      "div",
      {},
      introEl,
      h("ul", { class: "pl-inbox-list", "aria-label": FILTERS.find((f) => f.key === filter).label }, rows.map(rowEl)),
      cursor
        ? h(
            "div",
            { class: "pl-inbox-more" },
            h("button", { type: "button", class: "pl-btn", "data-focus": "more", "data-testid": "pl-inbox-more", "aria-disabled": moreBusy ? "true" : "false", onClick: () => !moreBusy && loadMore() }, moreBusy ? "Loading…" : "Show more"),
            moreFailed ? h("p", { class: "pl-inbox-sentence", "data-testid": "pl-inbox-more-failed" }, "The next proposals couldn't be loaded. Try again.") : null
          )
        : null
    );
  }

  function paint() {
    if (destroyed) return;
    // Repainting replaces every node, so the focused control is found again by its key afterwards.
    const active = view.contains(document.activeElement) ? document.activeElement : null;
    const key = active && active.getAttribute ? active.getAttribute("data-focus") : null;
    const range = key && active && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    // The rows before this paint, in order, and the row the focus was in: if that row is gone afterwards, the focus moves on.
    const before = [...view.querySelectorAll("[data-testid='pl-inbox-row']")].map((n) => n.getAttribute("data-id"));
    const rowOfFocus = active && active.closest ? active.closest("[data-testid='pl-inbox-row']") : null;
    const focusRow = rowOfFocus ? rowOfFocus.getAttribute("data-id") : null;
    const repo = getRepo();
    const filters = h(
      "div",
      { class: "pl-inbox-filters", role: "group", "aria-label": "Show proposals that are" },
      FILTERS.map((f) =>
        h("button", { type: "button", class: "pl-filter" + (f.key === filter ? " pl-filter-on" : ""), "aria-pressed": String(f.key === filter), "data-testid": "pl-filter-" + f.key, "data-focus": "filter:" + f.key, onClick: () => select(f.key) }, f.label)
      )
    );
    fill(view,
      h("h2", { id: "pl-inbox-h", class: "pl-panel-title", tabindex: "-1", "data-focus": "heading" }, repo ? "Inbox for " + repo.name : "Inbox"),
      filters,
      note ? h("p", { class: "pl-inbox-sentence", "data-testid": "pl-inbox-note-line" }, note) : null,
      autoStartedNotices(),
      filter === "new" && autostartOff !== null && rows.some((r) => r.state === "new" && r.owner_process !== "internal_loop") ? h("p", { class: "pl-inbox-sentence", "data-testid": "pl-inbox-autostart-off" }, autostartOff + ".") : null,
      body()
    );
    if (key) {
      const again = [...view.querySelectorAll("[data-focus]")].find((n) => n.getAttribute("data-focus") === key);
      if (again && !again.disabled) {
        again.focus();
        if (range && typeof again.setSelectionRange === "function") again.setSelectionRange(range[0], range[1]);
      } else if (!again && focusRow !== null) {
        // The row left the list (decided, or moved to another filter): the next row's first action, else the list heading.
        const present = new Map([...view.querySelectorAll("[data-testid='pl-inbox-row']")].map((n) => [n.getAttribute("data-id"), n]));
        let target = null;
        for (const id of before.slice(before.indexOf(focusRow) + 1)) {
          const row = present.get(id);
          target = row ? row.querySelector(".pl-inbox-actions button[data-focus]") || row.querySelector("button[data-focus]") : null;
          if (target) break;
        }
        if (!target) target = view.querySelector("#pl-inbox-h");
        if (target) target.focus();
      }
    }
  }

  function select(key) {
    if (key === filter) return;
    filter = key;
    opened.clear();
    detailsById.clear();
    rows = [];
    cursor = null;
    note = "";
    rowNote.clear();
    load();
  }

  paint();
  return {
    el: root,
    load: () => load(),
    destroy() {
      destroyed = true;
      watch.stop();
      if (ac) ac.abort();
      gate.cancel();
      view.replaceChildren();
    },
  };
}

// --- Assistant (D#597 CC-6a-2): the data side. The boot-file budget is full, so it is folded in here, between the inbox and the approve code (neither source guard reads it).
// ── the assistant panel's data side ───────────────────────────────────────────────
// No DOM. R-597-1: the assistant answers and proposes; only a person's click acts. Nothing the model or a tool returns is
// ever a label or a control here: the conversation is text, the cards come from the corrections route, and every sentence a
// person reads is in ASSISTANT_COPY or CORRECTION_COPY below. The stream is read the way the route sends it
// (POST /api/v1/assistant/messages, events conversation, text, tool, done, and error after a started stream).
export const ASSISTANT_URL = "/api/v1/assistant/messages";
export const ASSISTANT_MAX_MESSAGES = 40; // the route's own limits (packages/api/src/assistant/turn.ts)
export const ASSISTANT_MAX_CHARS = 8000;
export const ASSISTANT_COPY = Object.freeze({
  heading: "Assistant",
  empty: "Ask about this item: its Spec, verdicts, runs or the plan. I can read and propose a correction; a person decides.",
  label: "Ask the assistant", send: "Send", stop: "Stop", retry: "Try again", fresh: "New conversation", openKeys: "Open model keys", you: "You", assistant: "Assistant",
  working: "The assistant is answering.",
  ready: "The answer is ready.",
  unconfigured: "The assistant is not available right now.",
  no_key: "Add a model key to use the assistant",
  budget_reached: "This conversation has reached its spending limit. Start a new conversation to continue.",
  unpriced: "The assistant cannot price the model on your key, so it did not run.",
  unavailable: "The assistant could not reach your model provider. Check your model key and try again.",
  stopped: "Stopped.",
  incomplete: "The answer was cut short. Send the message again to continue.",
  tool_limit: "I stopped looking things up for this message. Ask again to go further.",
  failed: "That message did not go through. Try again.",
  gone: "That conversation is no longer available. Start a new conversation.",
  too_long: "This conversation is too long to continue. Start a new conversation.",
  noRunData: "Run details aren't available here yet. I can see the Spec and verdicts.",
  noRunActivity: "No step-by-step activity has been recorded for this run. I can see the Spec and verdicts.",
});
/** What a tool call is called in the note under an answer; a name outside this list reads as TOOL_OTHER. */
export const TOOL_WORDS = Object.freeze({ get_item: "the item", get_spec: "the Spec", get_run_activity: "run activity", get_verdicts: "the verdicts", get_plan: "the plan", list_corrections: "the corrections", draft_correction: "a draft correction" });
const TOOL_OTHER = "something else";
/** What one `agent.activity` row says, by its fixed `tool` kind (packages/runner/src/runProgress.ts). */
export const ACTIVITY_WORDS = Object.freeze({ read: "Reading files", list: "Listing files", search: "Searching the code", test: "Running tests", command: "Running a command" });
const STOP_NOTICES = new Set(["stopped", "incomplete", "tool_limit", "unconfigured", "no_key", "budget_reached", "unpriced", "unavailable"]);

/** One formatter for money on this panel: dollars from micro-dollars, or "" when the number is not usable. Never null, undefined or NaN as text. */
export const microUsd = (n) => (Number.isFinite(n) && n >= 0 ? "$" + (n / 1e6).toFixed(2) : "");
/** The text of a value that may be anything: a string stays, everything else is empty. */
export const textOf = (v) => (typeof v === "string" ? v : "");
/** Display only (the stored text and its hash are untouched): invisible, format and control characters become [U+XXXX] markers, newline and tab kept. Ordinary text is not marked: a joiner or a variation selector that an emoji sequence or a script that uses joiners needs stays quiet. */
const HIDDEN = /[\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180D\u2028\u2029\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu;
/** The scripts whose ordinary spelling uses U+200C or U+200D between two of their letters (Persian and Arabic, and the Indic scripts). Latin, Cyrillic and every other script are not listed: there a joiner is a hidden character. */
const JOINER_SCRIPTS = ["Arabic", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala"].map((name) => new RegExp("^(?=[\\p{L}\\p{M}])\\p{scx=" + name + "}$", "u"));
const PICTO = /^\p{Extended_Pictographic}$/u;
const SKIN = /^\p{Emoji_Modifier}$/u;
const codePointsBefore = (s, from, n = 8) => [...s.slice(Math.max(0, from - n), from)];
/** True when the emoji that ends right before index i is a pictograph or a skin tone, with at most one U+FE0F after it (a run of them is not one emoji). */
function emojiBefore(all, i) {
  const cps = codePointsBefore(all, i);
  let k = cps.length - 1;
  if (k >= 0 && cps[k] === "\uFE0F") k--;
  return k >= 0 && (PICTO.test(cps[k]) || SKIN.test(cps[k]));
}
/** True when a joiner already sits in the run of marks and joiners that ends right before index i: one joiner per run is spelling, a second one in the run is a channel. */
function joinerInRun(all, i) {
  const cps = codePointsBefore(all, i, 24);
  for (let k = cps.length - 1; k >= 0; k--) {
    if (cps[k] === "\u200C" || cps[k] === "\u200D") return true;
    if (!/^\p{M}$/u.test(cps[k])) return false;
  }
  return false;
}
const sameJoinerScript = (a, b) => JOINER_SCRIPTS.some((re) => re.test(a) && re.test(b));
/** True when this character is part of ordinary text there: U+FE0F after an emoji (or a digit key cap), U+200D between two emoji, U+200C or U+200D between two letters of one joiner script. */
function ordinary(c, i, all) {
  const before = codePointsBefore(all, i);
  const prev = before[before.length - 1] || "";
  const nextCp = all.codePointAt(i + c.length);
  const next = nextCp === undefined ? "" : String.fromCodePoint(nextCp);
  if (c === "\uFE0F") return PICTO.test(prev) || SKIN.test(prev) || (/^[0-9#*]$/.test(prev) && next === "\u20E3");
  if (c === "\u200D" && emojiBefore(all, i) && PICTO.test(next)) return true;
  if (c === "\u200C" || c === "\u200D") return prev !== "" && next !== "" && sameJoinerScript(prev, next) && !joinerInRun(all, i);
  return false;
}
export function visibleText(v) {
  let hidden = false;
  const text = textOf(v).replace(HIDDEN, (c, i, all) => {
    if (c === "\n" || c === "\t" || (c === "\r" && all[i + 1] === "\n")) return c;
    if (ordinary(c, i, all)) return c;
    hidden = true;
    return "[U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + "]";
  });
  return { text, hidden };
}
/** True when a top-level key of this valid JSON object text appears twice (compared decoded): JSON.parse keeps the last, so the text read would not be the text applied. The server refuses it too. */
function repeatsKey(text) {
  const seen = new Set();
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      let k = j + 1;
      while (" \t\r\n".includes(text[k])) k++;
      if (depth === 1 && text[k] === ":") {
        const key = JSON.parse(text.slice(i, j + 1));
        if (seen.has(key)) return true;
        seen.add(key);
      }
      i = j;
    }
  }
  return false;
}
/** The fields accepting a new_item or priority draft would use, parsed as the server parses them: [[label, value]...]; null when the server would refuse the body; undefined for any other kind. */
export const AMEND_FILES_MAX = 10;
/** One plain repo-relative file path, exactly as the server reads it (`isPlainScopeFile` in `@fulcrumaxe/runner-protocol`): at most 255 characters, letters, digits and `_ . @ + = -` in each segment (the first character a letter, digit or `_ @ +`), segments joined by single `/`, no `.` or `..` segment; no directory, glob, brace, bracket, parenthesis, colon, backslash or space. A parity test holds this and the server's function to the same answers. */
export function isPlainFilePath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 255) return false;
  if (!/^[A-Za-z0-9_@+][A-Za-z0-9_.@+=-]*(?:\/[A-Za-z0-9_.@+=-]+)*$/.test(p)) return false;
  return p.split("/").every((seg) => seg !== "." && seg !== "..");
}
export function parseCorrectionFields(kind, body) {
  if (kind === "spec_amend") {
    // A plain amendment is its text and has no fields (undefined). One with files is one JSON object { text, add_files }: the files are listed apart so the person sees exactly what the Spec's file list gains.
    if (typeof body !== "string" || !body.trimStart().startsWith("{")) return undefined;
    let o;
    try { o = JSON.parse(body); } catch { return undefined; }
    if (!o || typeof o !== "object" || Array.isArray(o) || !Object.hasOwn(o, "add_files")) return undefined;
    if (Object.keys(o).length !== 2 || !Object.hasOwn(o, "text") || repeatsKey(body) || typeof o.text !== "string" || o.text.trim() === "") return null;
    if (!Array.isArray(o.add_files) || o.add_files.length < 1 || o.add_files.length > AMEND_FILES_MAX || !o.add_files.every(isPlainFilePath)) return null;
    return [["Text", o.text], ["Files added to the Spec's file list", [...new Set(o.add_files)].join("\n")]];
  }
  if (kind !== "new_item" && kind !== "priority") return undefined;
  let v;
  try { v = JSON.parse(body); } catch { return null; }
  const keys = kind === "priority" ? ["priority"] : ["title", "kind", "body"];
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== keys.length || !keys.every((k) => Object.hasOwn(v, k)) || repeatsKey(body)) return null;
  if (kind === "priority") return ["urgent", "high", "normal", "low"].includes(v.priority) ? [["Priority", v.priority]] : null;
  return typeof v.title === "string" && v.title.length >= 1 && v.title.length <= 256 && typeof v.kind === "string" && typeof v.body === "string" ? [["Title", v.title], ["Kind", v.kind], ["Body", v.body]] : null;
}
export const toolWord = (name) => (typeof name === "string" && Object.hasOwn(TOOL_WORDS, name) ? TOOL_WORDS[name] : TOOL_OTHER);

/** The history the route is sent: each answered exchange, then the new message. An unanswered message (a failed turn) is left out, so roles alternate. Null when it is over the route's limit. */
export function assistantHistory(messages, text) {
  const out = [];
  for (let i = 0; i + 1 < messages.length; i++) {
    const m = messages[i], r = messages[i + 1];
    if (m.role === "user" && r.role === "assistant" && r.text) out.push({ role: "user", content: m.text.slice(0, ASSISTANT_MAX_CHARS) }, { role: "assistant", content: r.text.slice(0, ASSISTANT_MAX_CHARS) });
  }
  out.push({ role: "user", content: text });
  return out.length > ASSISTANT_MAX_MESSAGES ? null : out;
}

/** The fixed question "Ask why" sends. Only the two ids are filled in, and only when both are UUIDs: nothing from the card's own text goes in. */
export function askWhyText(correction) {
  if (!correction || !isUuid(correction.id) || !isUuid(correction.work_item_id)) return "";
  return "Why did you draft correction " + correction.id + " for work item " + correction.work_item_id + "? Please explain what in the item or its runs led to it.";
}

/**
 * The conversation. State is replaced on every change and handed to onChange. `doFetch` is the live client's apiFetch (a refused session asks the
 * server whether the session ended); `repoId` is a UUID or a function that resolves one, and is read only when a conversation starts.
 * mode: "ready" | "off" (the route said unconfigured) | "capped" (budget_reached). notice: a key of ASSISTANT_COPY, or "".
 */
export function createAssistantChat({ doFetch = apiFetch, repoId, itemId = "", onChange = () => {} } = {}) {
  let ac = null;
  let gen = 0; // New conversation ends the turn that was running: whatever it still delivers is dropped
  let st = { messages: [], conversationId: "", phase: "idle", mode: "ready", notice: "", retryAfter: 0, spent: null, cap: null, drafted: false };
  const set = (patch) => { st = { ...st, ...patch }; onChange(st); };
  const patchLast = (fn) => { const m = st.messages.slice(); m[m.length - 1] = fn(m[m.length - 1]); set({ messages: m }); };

  async function run(history) {
    ac = new AbortController();
    const mine = ac, g = gen;
    set({ phase: "streaming", notice: "", retryAfter: 0, drafted: false });
    let done = null, errored = false, outcome = "failed", seconds = 0;
    const onFrame = (f) => {
      if (g !== gen) return;
      let d = null;
      try { d = JSON.parse(f.data); } catch { /* not a frame we know */ }
      if (!d || typeof d !== "object") return;
      if (f.event === "conversation" && isUuid(d.conversation_id)) st = { ...st, conversationId: d.conversation_id };
      else if (f.event === "text" && typeof d.delta === "string") patchLast((m) => ({ ...m, parts: [...m.parts, d.delta], text: m.text + d.delta }));
      else if (f.event === "tool" && typeof d.name === "string") {
        if (d.name === "draft_correction") st = { ...st, drafted: true };
        patchLast((m) => ({ ...m, tools: m.tools.includes(toolWord(d.name)) ? m.tools : [...m.tools, toolWord(d.name)] }));
      } else if (f.event === "done") done = d;
      else if (f.event === "error") errored = true;
    };
    try {
      const rid = typeof repoId === "function" ? await repoId(mine.signal) : repoId;
      const body = st.conversationId ? { conversation_id: st.conversationId, messages: history } : { repo_id: rid, ...(isUuid(itemId) ? { work_item_id: itemId } : {}), messages: history };
      const res = await doFetch(ASSISTANT_URL, { method: "POST", credentials: "same-origin", cache: "no-store", headers: { Accept: "text/event-stream", "Content-Type": "application/json" }, body: JSON.stringify(body), signal: mine.signal });
      const type = String((res.headers && res.headers.get && res.headers.get("content-type")) || "").toLowerCase();
      if (res.status === 404) outcome = "gone";
      else if (res.status === 429) { outcome = "rate"; seconds = parseRetryAfter(res.headers && res.headers.get && res.headers.get("Retry-After")); }
      else if (res.ok && res.body && type.startsWith("text/event-stream")) {
        const reader = res.body.getReader();
        const parser = createSseParser(onFrame);
        try { for (;;) { const r = await reader.read(); if (r.done) break; parser.push(r.value); } } finally { reader.cancel().catch(() => {}); }
        outcome = done && !errored ? "done" : "failed"; // a stream that ends with no done event was cut: a failed turn
      }
    } catch (e) {
      outcome = (e && e.name === "AbortError") || mine.signal.aborted ? "stopped" : "failed";
    }
    if (mine.signal.aborted && outcome !== "done") outcome = "stopped";
    if (g === gen) settle(outcome, done, seconds);
  }

  function settle(outcome, done, seconds) {
    const state = outcome === "done" && typeof done.state === "string" ? done.state : outcome;
    // The route sends the fixed sentence of a state as the last text event just before `done`; the panel shows its own table, so that one is dropped.
    // Dropped only when it is the panel's own sentence for the state: if the route's words ever change, a duplicate shows rather than answer text being lost.
    if (outcome === "done" && state !== "ok") patchLast((m) => { if (m.parts.at(-1) !== ASSISTANT_COPY[state]) return m; const parts = m.parts.slice(0, -1); return { ...m, parts, text: parts.join("") }; });
    const money = outcome === "done" ? { spent: Number.isFinite(done.spent_micro_usd) ? done.spent_micro_usd : st.spent, cap: Number.isFinite(done.cap_micro_usd) ? done.cap_micro_usd : st.cap } : {};
    set({
      phase: "idle", ...money,
      mode: state === "unconfigured" ? "off" : state === "budget_reached" ? "capped" : "ready",
      notice: state === "ok" ? "" : STOP_NOTICES.has(state) || state === "gone" || state === "rate" ? state : "failed",
      retryAfter: seconds,
      conversationId: state === "gone" ? "" : st.conversationId,
      messages: st.messages.map((m, i) => (i === st.messages.length - 1 ? { ...m, open: false } : m)),
    });
    ac = null;
  }

  return {
    getState: () => st,
    /** Sends a message. False when it cannot be sent now (busy, off, capped, empty, over the route's limits). */
    send(text) {
      const t = textOf(text).trim();
      if (st.phase !== "idle" || st.mode !== "ready" || t === "" || t.length > ASSISTANT_MAX_CHARS) return false;
      const history = assistantHistory(st.messages, t);
      if (history === null) { set({ notice: "too_long" }); return false; }
      st = { ...st, messages: [...st.messages, { role: "user", text: t, parts: [], tools: [], open: false }, { role: "assistant", text: "", parts: [], tools: [], open: true }] };
      run(history);
      return true;
    },
    /** Sends the last message again (after a failed, stopped or cut-short turn). */
    retry() {
      const i = st.messages.map((m) => m.role).lastIndexOf("user");
      if (st.phase !== "idle" || i < 0) return false;
      const text = st.messages[i].text;
      st = { ...st, messages: st.messages.slice(0, i) };
      return this.send(text);
    },
    stop() { if (ac) ac.abort(); },
    fresh() { gen++; if (ac) ac.abort(); ac = null; st ={ ...st, messages: [], conversationId: "", phase: "idle", mode: "ready", notice: "", retryAfter: 0, spent: null, cap: null, drafted: false }; onChange(st); },
    destroy() { onChange = () => {}; if (ac) ac.abort(); },
  };
}

// ── the correction cards ─────────────────────────────────────────────────────────────────────────
export const CORRECTION_KINDS = Object.freeze({ question: "Question", run_note: "Note for the next run", spec_amend: "Spec amendment", new_item: "New item", pause: "Pause request", priority: "Priority change" });
/** What accepting does, by kind: the confirm text drawn above the buttons. run_note says "applies to the next run" (D#597 CC-6a). */
export const CORRECTION_EFFECTS = Object.freeze({
  question: "Accepting records this question on the item.",
  run_note: "Accepting makes this note apply to the next run.",
  spec_amend: "Accepting adds this to the next Spec version. It is refused while an agent is working on the item.",
  new_item: "Accepting creates a new item from the text below.",
  pause: "Accepting asks the pipeline to pause this item. Only a person can resume it.",
  priority: "Accepting changes the item's priority.",
});
export const CORRECTION_COPY = Object.freeze({
  heading: "Drafts to decide", loading: "Loading drafts…", error: "Drafts aren't available right now.", none: "No drafts waiting for a decision.",
  assistant: "Drafted by the assistant", person: "Proposed by ", new_item: "Accepting creates this", priority: "Accepting changes the priority to this", spec_amend: "Accepting adds this text to the next Spec version and adds these files to the Spec's file list",
  hidden: "This text has hidden characters. They are shown as [U+XXXX] markers. Read it with care before you decide.", full: "Full text of the draft, shown as plain text:",
  member: "An owner or admin can accept or reject this.",
  accept: "Accept", reject: "Reject", withdraw: "Withdraw", why: "Ask why",
  proposed: "Waiting for a decision.", accepted: "Accepted. Not applied yet. You can withdraw it until then.", applied: "Accepted and applied.", rejected: "Rejected.", superseded: "Replaced by a newer draft.",
  sending: "Sending…",
});
/** Every code the accept and reject routes can answer, as the sentence a person reads (test/assistant-codes.test.mjs reads the codes from the route source). */
export const CORRECTION_SENTENCES = Object.freeze({
  already_decided: "Someone already decided this. Nothing was changed.",
  content_changed: "This draft changed after you opened it. Read it again before deciding.",
  forbidden: "Only an owner or admin can accept or reject this.", insufficient_role: "Only an owner or admin can accept or reject this.", session_required: "Only an owner or admin can accept or reject this.",
  not_found: "This draft is no longer there.",
  already_running: "An agent is working on this item right now. Try again when it finishes.",
  action_not_available: "This can't be applied at this stage of the item.",
  external_requires_human: "This item came from outside, so a person has to move it themselves.",
  no_repo: "This item has no repository connected.",
  run_actions_unavailable: "Pausing and Spec changes aren't available right now. Nothing was decided.",
  apply_failed: "It could not be applied. Check the item before deciding again.",
  validation_failed: "This draft can't be applied as written. Reject it instead.",
});
const CORRECTION_GENERIC = "That didn't work. Nothing was changed.";
export function correctionSentence(e) {
  if (isRateLimited(e)) return retryWords(waitSeconds(e));
  const code = e && typeof e.code === "string" ? e.code : "";
  if (Object.hasOwn(CORRECTION_SENTENCES, code)) return CORRECTION_SENTENCES[code];
  if (code === "offline") return OFFLINE_MESSAGE; // api.js's own fixed sentences
  if (code === "timeout") return TIMEOUT_MESSAGE;
  return e && e.kind === "server_error" ? SERVER_ERROR_MESSAGE : CORRECTION_GENERIC;
}
const HASH = /^[0-9a-f]{64}$/;
const validCorrection = (c) => c && typeof c === "object" && isUuid(c.id) && isUuid(c.work_item_id) && Object.hasOwn(CORRECTION_KINDS, c.kind) && ["proposed", "accepted", "applied", "rejected", "superseded"].includes(c.status) && typeof c.body === "string" && HASH.test(c.content_hash || "");

/**
 * The cards. Derived, not stamped: every status shown is what the list route last said, re-read after each click. A card that was
 * waiting for a decision stays listed (with its new status) until the panel closes, so "already decided" has a card to sit on. The
 * model's text never becomes a card: only rows of the route do. Who wrote a draft is the row's own `origin` (the assistant's drafts are
 * stored origin=agent), read the same way in every session; nothing is guessed from what happened in a turn.
 */
export function createCorrectionCards({ call = api, itemId, onChange = () => {} }) {
  const ac = new AbortController();
  let st = { status: "loading", rows: [], admin: null, busy: new Set(), notes: new Map(), seen: new Set() };
  const set = (patch) => { st = { ...st, ...patch }; onChange(st); };
  async function refresh() {
    try {
      const body = await call("GET", "/api/v1/work-items/" + itemId + "/corrections", undefined, ac.signal);
      if (ac.signal.aborted) return;
      const rows = (Array.isArray(body && body.data) ? body.data : []).filter(validCorrection);
      const seen = new Set(st.seen);
      for (const r of rows) if (r.status === "proposed" || r.status === "accepted") seen.add(r.id);
      set({ status: "ready", rows, seen });
    } catch {
      if (!ac.signal.aborted && st.status !== "ready") set({ status: "error" }); // a failed re-read keeps what is shown
    }
  }
  async function loadRole() {
    try {
      const me = await call("GET", "/api/cloud/auth/me", undefined, ac.signal);
      set({ admin: !!(me && me.is_admin) });
    } catch {
      if (!ac.signal.aborted) set({ admin: false }); // cosmetic: the route enforces the role
    }
  }
  return {
    getState: () => st,
    start() { loadRole(); return refresh(); },
    refresh,
    visible: () => st.rows.filter((r) => st.seen.has(r.id)),
    /** Accept or reject one card, by the row's own id and its own content hash (so only the text shown can be approved). */
    async decide(id, verb) {
      const row = st.rows.find((r) => r.id === id);
      if (!row || st.busy.has(id) || (verb !== "accept" && verb !== "reject")) return;
      const notes = new Map(st.notes);
      notes.delete(id);
      set({ busy: new Set(st.busy).add(id), notes });
      try {
        await call("POST", "/api/v1/corrections/" + id + "/" + verb, { content_hash: row.content_hash }, ac.signal);
      } catch (e) {
        if (ac.signal.aborted) return;
        set({ notes: new Map(st.notes).set(id, correctionSentence(e)) });
      }
      const busy = new Set(st.busy);
      busy.delete(id);
      set({ busy });
      await refresh();
    },
    destroy() { ac.abort(); onChange = () => {}; },
  };
}

/** The Runs panel's activity line: a count and the latest kind of `agent.activity` row, or null while no row has been seen. */
export function activitySummary(events) {
  const rows = (Array.isArray(events) ? events : []).filter((e) => e && e.kind === "agent.activity");
  if (rows.length === 0) return null;
  const tool = rows[rows.length - 1].payload && rows[rows.length - 1].payload.tool;
  return { count: rows.length, latest: Object.hasOwn(ACTIVITY_WORDS, tool) ? ACTIVITY_WORDS[tool] : "" };
}

// ── D#597 CC-6a-2: the assistant panel (the view) ────────
// Drawn in the Pipeline detail and in the Runs detail (runs-app.js imports it from here). Every string from the model, a tool, a
// run or a person is a text node; every sentence is from a table. R-597-1: nothing here acts unless a person clicks, and the only
// buttons that decide are on cards built from rows of the corrections route (never from text in the conversation).
let assistantSeq = 0;
export function createAssistantPanel({ itemId, repoId, call = api, doFetch, openKeys = () => window.FULCWM && window.FULCWM.open("model-key") }) {
  const n = ++assistantSeq;
  const COPY = ASSISTANT_COPY;
  const CARD = CORRECTION_COPY;
  let drawn = null; // the messages array last drawn: the log is rebuilt only when it changed
  let queued = { chat: false, cards: false };
  let runEvents = null; // null: not a run's panel; otherwise the run's events seen so far
  let wasStreaming = false;
  let askKey = ""; // the Ask why buttons are drawn again only when the conversation's state changes
  const later = (which, fn) => { if (queued[which]) return; queued[which] = true; queueMicrotask(() => { queued[which] = false; fn(); }); };

  const cards = createCorrectionCards({ call, itemId, onChange: () => later("cards", paintCards) });
  const chat = createAssistantChat({
    doFetch, repoId, itemId,
    onChange: (st) => {
      const streaming = st.phase === "streaming";
      if (!streaming && wasStreaming && st.drafted) cards.refresh(); // a turn that called draft_correction: read the list again
      wasStreaming = streaming;
      later("chat", paintChat);
    },
  });

  const runLine = h("p", { class: "pl-muted", role: "status", hidden: true, "data-testid": "asst-run" });
  const log = h("div", { class: "asst-log", role: "log", "aria-live": "off", "aria-label": "Conversation", tabindex: "0", "data-testid": "asst-log" });
  const notice = h("p", { class: "asst-notice", role: "status", "data-testid": "asst-notice" });
  const noticeActions = h("div", { class: "asst-row", "data-testid": "asst-notice-actions" });
  const box = h("textarea", { id: "asst-box-" + n, class: "pl-note-box asst-box", rows: 3, maxlength: ASSISTANT_MAX_CHARS, "data-testid": "asst-input" });
  const sendBtn = h("button", { type: "submit", class: "pl-act", "data-testid": "asst-send" }, COPY.send);
  /** New conversation: the composer is turned on before it gets focus (the repaint that enables it runs later), so focus does not fall to the page when the button leaves. */
  const startFresh = () => { chat.fresh(); box.disabled = false; box.focus(); };
  const stopBtn = h("button", { type: "button", class: "pl-act", "data-testid": "asst-stop", onClick: () => { chat.stop(); box.focus(); } }, COPY.stop); // the Stop button leaves the row: focus goes to the composer, not the page
  const freshBtn = h("button", { type: "button", class: "pl-act", "data-testid": "asst-new", onClick: () => startFresh() }, COPY.fresh);
  const buttons = h("div", { class: "asst-row" }, sendBtn); // Stop and New conversation are in it only when they can be used: no hidden controls
  let buttonsKey = "";
  const usage = h("p", { class: "pl-muted", "data-testid": "asst-usage" });
  const submit = () => { if (chat.send(box.value)) { box.value = ""; box.focus(); } };
  const form = h(
    "form",
    { class: "asst-form", onSubmit: (e) => { e.preventDefault(); submit(); } },
    h("label", { for: "asst-box-" + n }, COPY.label),
    box,
    buttons
  );
  box.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });
  const cardNote = h("p", { class: "pl-muted", role: "status", "data-testid": "asst-cards-status" });
  const cardList = h("ul", { class: "asst-cards", "aria-label": CARD.heading, "data-testid": "asst-cards" });
  const el = h(
    "section", { class: "asst", "aria-labelledby": "asst-h-" + n, "data-testid": "asst" },
    h("h3", { class: "pl-detail-sub", id: "asst-h-" + n }, COPY.heading), runLine, log, notice, noticeActions, form, usage,
    h("h4", { class: "pl-detail-sub" }, CARD.heading), cardNote, cardList
  );

  const act = (testid, text, fn) => h("button", { type: "button", class: "pl-act", "data-testid": testid, onClick: fn }, text);
  const message = (m) => {
    if (m.role === "assistant" && !m.text && !m.open && m.tools.length === 0) return null; // a turn that said nothing: no empty bubble
    return h(
      "p", { class: "asst-msg", "data-role": m.role, "data-testid": "asst-msg" },
      h("strong", null, m.role === "user" ? COPY.you : COPY.assistant, ": "),
      h("span", { class: "asst-text", "data-testid": "asst-text" }, m.text || (m.open ? "…" : "")),
      m.tools.length ? h("span", { class: "pl-muted asst-tools", "data-testid": "asst-tools" }, " Looked at " + m.tools.join(", ") + ".") : null
    );
  };

  function paintChat() {
    const st = chat.getState();
    const streaming = st.phase === "streaming";
    if (st.messages !== drawn) {
      const near = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      // dom-insert-ok: filter(Boolean) drops the null that message() returns for a turn that said nothing, before the insert
      log.replaceChildren(...(st.messages.length ? st.messages.map(message).filter(Boolean) : [h("p", { class: "pl-muted", "data-testid": "asst-empty" }, COPY.empty)]));
      if (near) log.scrollTop = log.scrollHeight;
      drawn = st.messages;
    }
    log.setAttribute("aria-busy", String(streaming));
    const last = st.messages[st.messages.length - 1];
    const sentence = streaming ? COPY.working : st.notice === "rate" ? retryWords(st.retryAfter) : st.notice ? COPY[st.notice] : last && last.role === "assistant" ? COPY.ready : "";
    notice.textContent = textOf(sentence);
    notice.className = "asst-notice" + (!streaming && !st.notice && sentence ? " pl-sr" : "");
    notice.dataset.state = streaming ? "working" : st.notice || (sentence ? "ready" : "");
    const retryable = !streaming && ["stopped", "incomplete", "failed", "unavailable", "rate"].includes(st.notice);
    const fresh = !streaming && ["budget_reached", "gone", "too_long"].includes(st.notice);
    noticeActions.replaceChildren(
      ...(retryable ? [act("asst-retry", COPY.retry, () => { chat.retry(); box.focus(); })] : []),
      ...(st.notice === "no_key" ? [act("asst-keys", COPY.openKeys, () => openKeys())] : []),
      ...(fresh ? [act("asst-fresh", COPY.fresh, () => startFresh())] : [])
    );
    const open = st.mode === "ready";
    box.disabled = !open;
    sendBtn.disabled = !open || streaming;
    const withNew = !streaming && st.messages.length > 0;
    const rowKey = (streaming ? "s" : "") + (withNew ? "n" : "");
    if (rowKey !== buttonsKey) { // the row is rebuilt only when its set changes, so a focused Send keeps focus
      buttonsKey = rowKey;
      buttons.replaceChildren(sendBtn, ...(streaming ? [stopBtn] : []), ...(withNew ? [freshBtn] : []));
    }
    const line = Number.isFinite(st.spent) && Number.isFinite(st.cap) ? "Used " + microUsd(st.spent) + " of " + microUsd(st.cap) + " in this conversation." : "";
    usage.textContent = line;
    usage.hidden = line === "";
    const key = st.phase + st.mode;
    if (key !== askKey) { askKey = key; paintCards(); }
  }

  function paintRun() {
    runLine.hidden = runEvents === null;
    if (runEvents === null) return;
    const s = activitySummary(runEvents);
    const none = runEvents.length > 0 ? "no_activity" : "no_data"; // other events but no activity rows: not "no details", the run just recorded no steps
    runLine.dataset.state = s ? "activity" : none;
    runLine.textContent = s ? "Run activity: " + s.count + (s.count === 1 ? " step" : " steps") + " so far." + (s.latest ? " Latest: " + s.latest + "." : "") : none === "no_data" ? COPY.noRunData : COPY.noRunActivity;
  }

  function card(row, cs, chatState) {
    const open = row.status === "proposed" || row.status === "accepted";
    const label = CORRECTION_KINDS[row.kind];
    const by = row.origin === "agent" ? CARD.assistant : [CARD.person, h("bdi", null, textOf(row.created_by_name) || "someone")];
    const fields = parseCorrectionFields(row.kind, row.body); // null: the server would refuse this body, so there is no Accept
    const raw = visibleText(row.body);
    const shown = fields ? fields.map(([k, v]) => [k, visibleText(v)]) : null;
    const hidden = raw.hidden || (shown !== null && shown.some(([, v]) => v.hidden));
    const busy = cs.busy.has(row.id);
    const note = cs.notes.get(row.id);
    const asks = open && askWhyText(row) !== "";
    return h(
      "li", { class: "asst-card", tabindex: "-1", "data-testid": "asst-card", "data-id": row.id, "data-status": row.status, "data-by": row.origin === "agent" ? "assistant" : "other" },
      h("p", { class: "asst-card-head" }, h("strong", null, label), " · ", by),
      row.status === "proposed" ? h("p", { "data-testid": "asst-effect" }, shown ? CARD[row.kind] : CORRECTION_EFFECTS[row.kind]) : null,
      row.status === "proposed" && shown ? h("dl", { class: "asst-fields", "data-testid": "asst-fields" }, ...shown.flatMap(([k, v]) => [h("dt", null, k), h("dd", { class: "asst-body", "data-testid": "asst-field" }, v.text)])) : null,
      row.status === "proposed" && fields === null ? h("p", { class: "pl-error", "data-testid": "asst-unparsed" }, CORRECTION_SENTENCES.validation_failed) : null,
      hidden ? h("p", { class: "pl-error", "data-testid": "asst-hidden" }, CARD.hidden) : null,
      h("p", { class: "pl-muted" }, CARD.full),
      h("pre", { class: "asst-body", "data-testid": "asst-body" }, raw.text),
      h("p", { "data-testid": "asst-status" }, busy ? CARD.sending : CARD[row.status]),
      note ? h("p", { class: "pl-error", role: "alert", "data-testid": "asst-card-note" }, note) : null,
      cs.admin === false && open ? h("p", { class: "pl-muted", "data-testid": "asst-member-line" }, CARD.member) : null,
      h(
        "div", { class: "asst-row" },
        ...(cs.admin === true && row.status === "proposed" && fields !== null ? [h("button", { type: "button", class: "pl-act", disabled: busy, "aria-label": CARD.accept + ": " + label, "data-testid": "asst-accept", onClick: () => cards.decide(row.id, "accept") }, CARD.accept)] : []),
        ...(cs.admin === true && open ? [h("button", { type: "button", class: "pl-act", disabled: busy, "aria-label": (row.status === "proposed" ? CARD.reject : CARD.withdraw) + ": " + label, "data-testid": "asst-reject", onClick: () => cards.decide(row.id, "reject") }, row.status === "proposed" ? CARD.reject : CARD.withdraw)] : []),
        ...(asks ? [h("button", { type: "button", class: "pl-act", disabled: chatState.phase !== "idle" || chatState.mode !== "ready", "aria-label": CARD.why + ": " + label, "data-testid": "asst-why", onClick: () => { if (chat.send(askWhyText(row))) box.focus(); } }, CARD.why)] : [])
      )
    );
  }

  function paintCards() {
    const cs = cards.getState();
    const shown = cards.visible();
    cardNote.textContent = cs.status === "loading" ? CARD.loading : cs.status === "error" ? CARD.error : shown.length === 0 ? CARD.none : "";
    const a = document.activeElement;
    const had = cardList.contains(a) && a.closest("[data-id]") ? { id: a.closest("[data-id]").dataset.id, tid: a.dataset.testid } : null;
    cardList.replaceChildren(...shown.map((r) => card(r, cs, chat.getState())));
    if (had) {
      const li = cardList.querySelector('[data-id="' + had.id + '"]');
      const again = li && (li.querySelector('[data-testid="' + had.tid + '"]:not(:disabled)') || li);
      if (again) again.focus({ preventScroll: true });
    }
  }

  paintChat();
  paintRun();
  cards.start();
  return {
    el,
    /** Runs only: the run's events as loaded, then each live one. The panel opens no stream of its own (one run stream per tab). */
    setRunEvents(events) { runEvents = Array.isArray(events) ? events.slice() : []; paintRun(); },
    pushRunEvent(ev) { if (runEvents !== null) { runEvents.push(ev); paintRun(); } },
    /** Called before the host redraws around the panel (which moves it): returns the function that puts back focus, caret and scroll. */
    hold() {
      const a = document.activeElement, inside = el.contains(a) ? a : null, top = log.scrollTop, from = box.selectionStart, to = box.selectionEnd;
      return () => {
        log.scrollTop = top;
        if (!inside || !inside.isConnected) return;
        inside.focus({ preventScroll: true });
        if (inside === box) box.setSelectionRange(from, to);
      };
    },
    destroy() { chat.destroy(); cards.destroy(); el.remove(); },
  };
}

// --- Approve and start (folded in from pipeline-approve.js to keep the app within the boot-file budget) ---
// D#483 P1 + P2 + P3: the approve button on the Pipeline detail for an internal work item. One click asks the server to
// start the next part of the pipeline for the item, and WHICH part depends on the stage:
//   Triaged           -> "Approve and start": the agents triage it, the panel discusses it and a Spec is written.
//   Discussing        -> "Try the Spec again": a panel or Spec step that failed leaves the item here with no Spec.
//   Spec ready        -> "Approve the Spec and build": an agent implements the Spec and opens a pull request.
//   In progress       -> "Check the build": nothing is running, so the pipeline looks for the build's pull request. Found, the
//                        reviewers run on it; none, the card moves to Needs human with the agent's own account.
//   Pull request open -> "Approve and review" / "Continue the review" / "Check the merge": the reviewers, the fix rounds
//                        and the merge gate.
// A note under the button says what that stage starts, before the click; one sentence after it says what happened. The
// button is not offered while any run of the item is live (the server refuses that too, with `already_running`).
//
// Rules this file keeps:
//  - The request carries NO body (the route takes none; a body is refused).
//  - What the person reads for each outcome comes from APPROVE_SENTENCES below, never from a server code or message.
//  - One request at a time per card: the button is disabled while it is sending and after it started; opening the card
//    again starts fresh (a classify that failed leaves the item at Triaged, and the person can approve it again).
//  - The request is followed for a few moments after the server accepts it: the worker answers what costs nothing to
//    check (the agent's seat, the model key, the budget, the repository connection) before it starts anything, and a
//    refusal there reaches the sentence. A request still going after that has started.
//  - Text only, built with h().

export const APPROVE_LABEL = "Approve and start";
export const APPROVE_BUILD_LABEL = "Approve the Spec and build";
export const SENDING = "Sending…";

/** Every outcome the route and its network can answer, as the sentence a person reads. */
export const APPROVE_SENTENCES = {};
const approveSay = (sentence, ...codes) => codes.forEach((c) => (APPROVE_SENTENCES[c] = sentence));
approveSay("Started. The agents are reading this issue now, and the card moves when they are done.", "started");
approveSay("Started. An agent is building this now, and the card moves when it opens a pull request.", "started_build");
approveSay("Approved. This card is not built itself: its planned pull requests start as separate items, and this card lists any that have not started, with the reason.", "started_split");
approveSay("Started. The agents are discussing this again, and a Spec follows when they are done.", "started_spec");
approveSay("Started. The pipeline is checking whether the build opened a pull request, and the card moves when it knows.", "started_check");
approveSay("Started. Reviewers are checking the pull request now, and the card moves when they are done.", "started_review");
// D#483: the build was accepted but has no build slot yet. The card's own banner says why and what holds the slot.
approveSay("Approved, but the build has not started: it is waiting for a build slot. The reason is on this card, and the build starts by itself when a slot is free.", "waiting_for_slot");
approveSay("The agents are already working on this one.", "already_running");
// Bug 136: a start that no run or round ever followed. Never "Started": nothing is running, and the button is back.
approveSay("Nothing is running for this. The start did not begin a run. Press the button to try again; if it can't start, the card says why.", "start_stopped", "start_stale");
approveSay("This item can't be started from here any more. It has already moved on, or it has no GitHub issue behind it.", "not_approvable", "not_found");
approveSay("This item isn't linked to a repository, so nothing can be started.", "no_repo");
approveSay("This pull request conflicts with its base branch and the cloud can't update it itself: its update rounds are used up, or the public copy is not one the cloud can update. Nothing was started. Update the branch on GitHub, or merge or close the pull request there.", "conflict_round_unavailable");
approveSay("This item came from someone outside your team, so a person has to move it.", "external_requires_human");
// The refusals that cost nothing, answered before anything is started: the first agent's seat.
approveSay("This account isn't set up to start this work. Check the repository's roles and its GitHub connection, then try again.", "unknown_role", "no_card", "no_installation", "installation_not_writable", "limits_exceed_sandbox", "account_not_found", "seat_refused");
approveSay("There is no model key for this work yet. Add one in the model settings, then try again.", "no_model");
approveSay("There is no model budget set for this work yet. Set one in the model settings, then try again.", "model_budget_unset");
approveSay("A spending limit stopped this. Nothing was started.", "refused_spend", "spend_refused", "model_budget_exceeded", "per_spawn_cap_exceeded", "limit_exceeded", "quota_exceeded", "work_item_cap_exceeded", "compute_cap_exceeded");
approveSay("This can't be done from here any more. The item has moved on, or it isn't the kind of item this applies to. Open the card again to see where it is.", "action_not_available");
// D#694 B6-5: Remove from queue on a pull request that is not in the merge queue.
approveSay("That pull request is not in the merge queue. Nothing was changed.", "not_in_queue");
approveSay("The Spec changed since this page loaded. Check the current one on this card, then press again.", "spec_changed");
approveSay("Only an owner or an admin can start this.", "insufficient_role", "principal_not_authorised");
approveSay("Sign in again to do this.", "session_required");
approveSay("Your account isn't active, so nothing can be started.", "account_not_active");
approveSay("Starting work isn't available right now. Try again later.", "run_actions_unavailable", "advance_unavailable");
approveSay("Couldn't reach the server. Nothing was started.", "network", "offline", "timeout");
approveSay("You're doing that too fast. Try again in a moment.", "rate_limited");
approveSay("That request was already used. Close this and try again.", "idempotency_key_reused");
// Request changes: the two refusals of its own.
approveSay("This pull request has used all its fix rounds. Review it yourself, then merge or close it on GitHub.", "escalate");
approveSay("Write what to change, in 2,000 characters or fewer. Nothing was sent.", "invalid_note", "validation_failed");
const APPROVE_GENERIC = "That didn't work. Nothing was started.";
export const approveSentenceFor = (code) => (Object.prototype.hasOwnProperty.call(APPROVE_SENTENCES, code) ? APPROVE_SENTENCES[code] : APPROVE_GENERIC);

/** What each approvable stage starts, in words: shown under the button before the click. */
export const NOTES = {
  triaged:
    "Starts the pipeline for this issue. The agents read it and decide what kind of work it is. Critical, feature and project work then goes to the panel, which writes a Spec. Nothing is built until you approve that Spec. Small, bug and doc work gets a short Spec from the project manager and is built straight away; if the project manager judges the request cannot be built as written, it stops there, and its reason is in the run.",
  discussing: "This runs the panel and the Spec again. If the item already has a Spec, the new one supersedes it.",
  spec_ready: "Starts the build and opens a pull request. To skip this click, set Building a feature once its Spec is written to act in Autonomy.",
  in_progress:
    "Checks whether the build opened a pull request. If it did, the reviewers run on it. If it did not, the card moves to Needs a person, with the agent's own account of why.",
  pr_opened:
    "Starts the review. Reviewers check the pull request's latest commit. If they ask for changes, the agent that built it fixes them and they check again. When they all pass, the merge is checked.",
  changes_requested: "Continues the review of the pull request's latest commit. Reviewers that already checked it are not run again.",
  review_passed: "Every reviewer has passed. This checks the merge: the pull request is merged only if the repository allows it and its checks are green.",
};

/** Kinds whose Spec is never built (a question is answered, a project is planned). The server refuses them too. */
const NOT_BUILT = ["question", "project"];

/** The stages that have a pull request to review. */
const PR_STAGES = ["pr_opened", "changes_requested", "review_passed"];

export const LABELS = {
  triaged: APPROVE_LABEL,
  discussing: "Try the Spec again",
  spec_ready: APPROVE_BUILD_LABEL,
  in_progress: "Check the build",
  pr_opened: "Approve and review",
  changes_requested: "Continue the review",
  review_passed: "Check the merge",
};

/** The label of the button for this item's stage. */
export const labelFor = (item) => (item && Object.prototype.hasOwnProperty.call(LABELS, item.stage) ? LABELS[item.stage] : APPROVE_LABEL);

/** Run statuses that mean an agent is working on the item. The server refuses an approval while any run is in one of them. */
export const LIVE_RUN_STATUSES = ["pending", "running", "paused"];

/** True when any of the item's runs is one an agent is working on. `runs` are run DTOs ({ status }). */
export const anyLiveRun = (runs) => Array.isArray(runs) && runs.some((r) => r && LIVE_RUN_STATUSES.includes(r.status));

/** Which "started" sentence a stage gets. */
const startedFor = (item) =>
  item.stage === "spec_ready" ? APPROVE_SENTENCES.started_build : item.stage === "discussing" ? APPROVE_SENTENCES.started_spec : item.stage === "in_progress" ? APPROVE_SENTENCES.started_check : PR_STAGES.includes(item.stage) ? APPROVE_SENTENCES.started_review : APPROVE_SENTENCES.started;

/**
 * A planned PR child has no issue number of its own (it is null by design) and builds on its parent's: the server sends `parent_issue_number` for a child only. The button is
 * offered for it when that number is a real one; a child whose parent has none (null) is not offered, as the server would refuse it.
 */
const hasIssue = (item) => Number.isInteger(item.issue_number) || (Number.isInteger(item.parent_issue_number) && item.parent_issue_number >= 1);
// An item with no issue that an approved proposal made is built all the same; the server says which those are.
const canBeBuiltFrom = (item) => hasIssue(item) || item.builds_without_issue === true;

/**
 * The button is offered for an internal item that has a repository and an issue number (a planned PR child: its parent's), at a stage the server can
 * advance from, and with no run of its own live (`liveRun`). At Spec ready the item is the pipeline's root: its kind is
 * the discussion's, and a question or a project has nothing to build. At Discussing only a kind with a panel qualifies.
 * At In progress ("Check the build") and the pull-request stages the server also needs a published Spec; it answers `not_approvable` when there is none.
 */
export function canApprove(item, liveRun = false) {
  if (liveRun === true) return false;
  if (!item || item.provenance !== "internal" || typeof item.repo_id !== "string" || item.repo_id === "" || !canBeBuiltFrom(item)) return false;
  if (item.stage === "triaged" || item.stage === "in_progress" || PR_STAGES.includes(item.stage)) return true;
  if (item.stage === "discussing") return item.kind === "critical" || item.kind === "feature";
  return item.stage === "spec_ready" && typeof item.kind === "string" && item.kind !== "" && !NOT_BUILT.includes(item.kind);
}

/**
 * Live bug 140: a card at Spec ready never leaves a person with nothing. When the button is not offered, one plain sentence says which of the rules above holds, so the card is
 * never a dead end. Null when the button is offered (or the item is not at Spec ready, or a run is live: the Runs section says that).
 */
export function whyNoBuildButton(item, liveRun = false) {
  if (!item || item.stage !== "spec_ready" || liveRun === true || canApprove(item, liveRun)) return null;
  if (item.provenance !== "internal") return "This item came from someone outside your team, so a person has to move it from GitHub.";
  if (typeof item.repo_id !== "string" || item.repo_id === "") return "This item isn't linked to a repository, so nothing can be built from it.";
  // Re-spec and Back to discussion are still refused for an item without an issue, so neither is offered here.
  if (item.parts_need_issue === true) return "This plan has several parts, and this item has neither a GitHub issue nor a discussion number, so they can't be built. Close it and open a GitHub issue with the same content.";
  if (!canBeBuiltFrom(item)) return "This item has no GitHub issue and no approved proposal behind it, so the build can't start. Close it and open a GitHub issue with the same content.";
  return "Nothing is built from this kind of Spec. Close the item, or send it back to the panel.";
}

/** The note under the button on a split parent: the click approves the Spec and the planned PRs are what gets built. */
export const SPLIT_NOTE = "This Spec is built as several planned pull requests, each on its own card. This approves the Spec; this card itself is not built.";
/** Why the server would refuse a start for the item's state (the activity read's `approve_blocked`). */
export const APPROVE_BLOCKED = {
  question: "This item can't be started: the agents read it as a question, so there is nothing to build. Close it once it is answered.",
  already_triaged: "This item can't be started from Triaged again: the agents have already read and sorted its issue. Close it, and open a new issue if the work is still wanted.",
};

export const NOTHING_BY_BROWSER = "Nothing here is checked by the browser.";
const isCount = (n) => Number.isInteger(n) && n >= 0;

/**
 * The activity read's `approval_check`, as the lines shown beside the button: how many points a person will check after the merge and why, and what each point
 * the browser checks was marked as, so that a wrong mark is seen before anything is spent.
 */
export function approvalCheckLines(check) {
  if (!check || !isCount(check.total) || !Array.isArray(check.person)) return null;
  const readable = (list) => (Array.isArray(list) ? list.slice(0, 90).filter((p) => p && isCount(p.n) && typeof p.text === "string") : []);
  const points = readable(check.person);
  const marked = readable(check.marked).filter((p) => typeof p.mark === "string");
  const unlisted = isCount(check.person_unlisted) ? check.person_unlisted : 0;
  if (points.length === 0 && marked.length === 0 && unlisted === 0) return null;
  const people = points.length + unlisted;
  return {
    lead: people === 0 ? null : (check.nothing_by_browser === true ? NOTHING_BY_BROWSER + " " : "") + people + " of " + check.total + (people === 1 ? " points goes" : " points go") + " to a person to check after the merge:",
    points: [...points.map((p) => "Point " + p.n + ": " + p.text + (typeof p.why === "string" && p.why !== "" ? " (" + p.why + ")" : "")), ...(unlisted === 0 ? [] : [unlisted + " more points are too many to list here. Read them in the Spec."])],
    marked: marked.map((p) => "Point " + p.n + ": " + p.text + " (" + p.mark + ")" + (typeof p.note === "string" && p.note !== "" ? " " + p.note : "")),
  };
}

/** The same lines, drawn. The point texts are untrusted: text only. */
export const approvalCheckView = (lines) => {
  const list = (lead, points) => (points.length === 0 ? [] : [h("p", { class: "pl-muted" }, lead), h("ul", { class: "pl-muted" }, points.map((t) => h("li", null, t)))]);
  return h("div", { "data-testid": "pl-approve-check" }, list(lines.lead, lines.points), list("The browser checks these after the merge:", lines.marked));
};

/**
 * What the newest activity read says about the open card's approve button. `blocked`: the server would refuse the click, so no button; `why` is the sentence
 * (null when the card already says it: a held planned PR shows its own reason). `split`: the item is a split parent. A read made at another stage says nothing.
 */
export function approveFacts(item, data) {
  if (!item || !data || data.stage !== item.stage) return { blocked: false, why: null, split: false };
  const split = !!data.split_children;
  if (Object.prototype.hasOwnProperty.call(APPROVE_BLOCKED, data.approve_blocked)) return { blocked: true, why: APPROVE_BLOCKED[data.approve_blocked], split };
  // A planned PR that is held is refused by the same checks its card's reason comes from.
  const check = item.stage === "spec_ready" ? approvalCheckLines(data.approval_check) : null;
  return { blocked: item.stage === "triaged" && !!data.child_launch && typeof data.child_launch.code === "string", why: null, split, ...(check === null ? {} : { check }) };
}

/** The route's path. The id is encoded; no body goes with it. */
export const approvePath = (id) => "/api/v1/work-items/" + encodeURIComponent(id) + "/approve";
/** The body of an approval: the Spec version the card is showing, so the cloud refuses a press for one that has been replaced unseen. Nothing where none is shown. */
export const shownSpec = (data) => (Number.isSafeInteger(data?.spec?.version) && data.spec.version > 0 ? { spec_version: data.spec.version } : undefined);
/** Where the request's outcome is read. */
export const actionPath = (id) => "/api/v1/run-actions/" + encodeURIComponent(id);

/** How an accepted request is followed: how many reads, and how long between them. */
export const FOLLOW_POLLS = 8;
export const FOLLOW_GAP_MS = 700;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Bug 136: how long a "Started" may stand with no run of the item live. A run appears within seconds of an accepted start; past this, the start began nothing. */
export const STARTED_GRACE_MS = 120000;

/**
 * What the worker answered for an accepted request: `refusal` is the error code it refused with (or null: done, or still going after the reads; a failed read is
 * not a refusal), and `waiting` is true when it finished the request with the build waiting for a build slot (outcome `advance: "waiting"`), which is not "started".
 */
export async function followAcceptedOutcome(call, sleep, accepted) {
  const id = accepted && typeof accepted.action_id === "string" ? accepted.action_id : null;
  if (id === null) return { refusal: null, waiting: false };
  for (let i = 0; i < FOLLOW_POLLS; i += 1) {
    let a;
    try {
      a = await call("GET", actionPath(id), undefined);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      return { refusal: null, waiting: false };
    }
    if (a && (a.state === "refused" || a.state === "failed")) return { refusal: typeof a.error_code === "string" && a.error_code !== "" ? a.error_code : "refused", waiting: false };
    if (a && a.state === "done") return { refusal: null, waiting: !!a.outcome && a.outcome.advance === "waiting" };
    await sleep(FOLLOW_GAP_MS);
  }
  return { refusal: null, waiting: false };
}

/** The error code the worker refused an accepted request with, or null (done, or still going after the reads). A failed read is not a refusal. */
export async function followAccepted(call, sleep, accepted) {
  return (await followAcceptedOutcome(call, sleep, accepted)).refusal;
}

/** The logic (no DOM): one state per open card, `phase` idle | sending | started | error. */
export function createApprove({ call = api, onChange = () => {}, sleep = pause, now = Date.now, schedule = setTimeout, shownData = () => null, onSpecChanged = () => {} } = {}) {
  let st = { itemId: null, phase: "idle", text: "" };
  // Bug 136: when this card's "Started" was shown, and whether a run of the item has been live since. Kept beside `st`, not in it.
  let startedAt = 0;
  let sawLive = false;
  const set = (next) => {
    st = next;
    if (next.phase === "started" && !next.forRuns) {
      startedAt = now();
      sawLive = false;
      // Repaint once the grace is over, so a start no run followed does not stand until something else redraws the card.
      schedule(() => onChange(), STARTED_GRACE_MS + 50);
    }
    onChange();
  };

  const follow = (accepted) => followAcceptedOutcome(call, sleep, accepted);

  return {
    get state() {
      return st;
    },
    /** A different card was opened (or the card was closed): start fresh. */
    reset(itemId = null) {
      st = { itemId, phase: "idle", text: "" };
    },
    /**
     * Bug 136: what the card shows, with "Started" counted only while a run of the item is live (`liveRun`), or while the start is young enough for its run to
     * appear. A run that was live and has ended clears the sentence (the card says what happened). A start with no run after the grace becomes a plain stopped
     * sentence and the button is back. A build waiting for a slot and a click on waiting runs are not starts and stay as they are.
     */
    effective(item, liveRun = false, gateNote = null, split = false) {
      if (!item || st.itemId !== item.id || st.phase !== "started" || st.forRuns || st.text === APPROVE_SENTENCES.waiting_for_slot) return st;
      // A split parent never runs itself: no "building" and no "the start did not begin a run" for it.
      if (split) return { ...st, text: APPROVE_SENTENCES.started_split };
      if (liveRun === true) {
        sawLive = true;
        return st;
      }
      if (sawLive) {
        st = { itemId: item.id, phase: "idle", text: "" };
        return st;
      }
      // Live bug 138: a start that ended at the merge gate's own stop for a person (the card has the fact) is not "nothing started": say where it ended.
      if (now() - startedAt > STARTED_GRACE_MS) st = { itemId: item.id, phase: "stopped", text: typeof gateNote === "string" && gateNote !== "" ? gateNote : APPROVE_SENTENCES.start_stopped };
      return st;
    },
    /** True while the note below the button belongs to a click on waiting runs rather than to a stage start. */
    get forRuns() {
      return st.forRuns === true;
    },
    /** The card's button when runner runs wait for this person: approve them all (see createRunsPanel.approveAll). Never silent. */
    async approveRuns(item, panel) {
      if (!item || !panel) return;
      if (st.itemId === item.id && st.phase === "sending") return;
      set({ itemId: item.id, phase: "sending", text: SENDING, forRuns: true });
      let res;
      try {
        res = await panel.approveAll();
      } catch (e) {
        if (e && e.name === "AbortError") return;
        res = { ok: false, text: APPROVE_GENERIC };
      }
      if (st.itemId === item.id) set({ itemId: item.id, phase: res.ok ? "started" : "error", text: res.text, forRuns: true });
    },
    async approve(item, liveRun = false) {
      if (!canApprove(item, liveRun)) return;
      if (st.itemId === item.id && (st.phase === "sending" || st.phase === "started")) return;
      set({ itemId: item.id, phase: "sending", text: SENDING });
      try {
        // With no Spec shown the third argument is undefined, so the request carries no JSON at all.
        const accepted = await call("POST", approvePath(item.id), shownSpec(shownData(item)));
        const { refusal, waiting } = await follow(accepted);
        if (st.itemId === item.id) {
          if (refusal !== null) set({ itemId: item.id, phase: "error", text: approveSentenceFor(refusal) });
          // The server says this press can start no reviewer again: its sentence, not "Started".
          else if (typeof accepted?.notice === "string") set({ itemId: item.id, phase: "stopped", text: accepted.notice });
          else set({ itemId: item.id, phase: "started", text: waiting ? APPROVE_SENTENCES.waiting_for_slot : startedFor(item) });
        }
      } catch (e) {
        if (e && e.name === "AbortError") return;
        if (st.itemId === item.id) set({ itemId: item.id, phase: "error", text: approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code) });
        if (e && e.code === "spec_changed") onSpecChanged(item.id); // read the newer Spec now, not at the next tick
      }
    },
  };
}

/** The button and its sentence for the open card. */
export function approveView(item, approver, liveRun = false, waiting = null, gateNote = null, split = false) {
  const st = approver.effective(item, liveRun, gateNote, split);
  const mine = st.itemId === item.id ? st : { phase: "idle", text: "" };
  // Runner runs wait for this person (`waiting` is the runs panel): the same button approves them. With none left, only the answer stays.
  if (waiting && (waiting.approvableCount() > 0 || mine.forRuns)) {
    const left = waiting.approvableCount();
    return h(
      "div",
      { class: "pl-approve", "data-testid": "pl-approve" },
      left > 0
        ? h("button", { type: "button", class: "pl-act pl-approve-btn", "data-testid": "pl-approve-btn", "aria-disabled": mine.phase === "sending" ? "true" : "false", onClick: () => approver.approveRuns(item, waiting) }, item.stage === "triaged" ? APPROVE_RUN_LABEL : labelFor(item))
        : null,
      left > 0 && waiting.waitingLine() ? h("p", { class: "pl-muted", "data-testid": "pl-approve-hint" }, waiting.waitingLine()) : null,
      mine.text ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-approve-note" }, mine.text) : null
    );
  }
  return h(
    "div",
    { class: "pl-approve", "data-testid": "pl-approve" },
    h(
      "button",
      {
        type: "button",
        class: "pl-act pl-approve-btn",
        "data-testid": "pl-approve-btn",
        disabled: mine.phase === "sending" || mine.phase === "started",
        onClick: () => approver.approve(item, liveRun),
      },
      labelFor(item)
    ),
    NOTES[item.stage] ? h("p", { class: "pl-muted", "data-testid": "pl-approve-hint" }, split ? SPLIT_NOTE : NOTES[item.stage]) : null,
    mine.text ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-approve-note" }, mine.text) : null
  );
}

// --- Stuck items: Build again, Back to discussion, Treat as a feature, Close (folded in for the same boot-budget reason) ---
// D#483: an item the pipeline cannot move by itself gets buttons for the person who can. THE RULES ARE NOT HERE. The server's
// activity read (`GET /api/v1/work-items/{id}/activity`) lists the `actions` the caller may do to this item right now, computed
// by the one table the action routes ask too (@fx/core work-items/operatorActions.ts); this file draws a button for each
// one it lists, in a fixed order, and nothing else. It never looks at the stage, the kind or the role.
//
//   Build again          -> POST /work-items/{id}/approve (the stage driver's rebuild: a fresh build from the same Spec)
//   Re-spec              -> POST /work-items/{id}/respec (the project manager adds the file list; the next Spec version has the same text plus the list)
//   Back to discussion   -> POST /work-items/{id}/back-to-discussion (a new panel and a new Spec version)
//   Treat as a feature   -> POST /work-items/{id}/treat-as-feature (a project has no panel; this runs one as a feature)
//   Close                -> POST /work-items/{id}/close, after an in-app confirm dialog (never the browser's confirm())
//   Request changes      -> POST /work-items/{id}/request-changes { note }, after a dialog with a note box (an open pull request only)
//
// Rules this file keeps (those of the approve button above): no request carries a body, except Request changes, whose body
// is the person's note and nothing else, and Try the push again, whose body is the commit the card showed; every sentence a person reads is
// chosen here, never taken from a server code or message; one request at a time per card; an accepted request is followed
// for a few moments so a refusal that costs nothing reaches the sentence. An open pull request has no Close: the server says
// so (`close_on_github`), and the card tells the person to close the pull request on GitHub.

export const OPERATOR_LABELS = { check_again: "Run the check again", request_changes: "Request changes", continue_review: "Continue the review", build_again: "Build again", respec: "Re-spec", back_to_discussion: "Back to discussion", treat_as_feature: "Treat as a feature", close: "Close", reopen: "Reopen", retry_push: "Try the push again", open_pr: "Open the pull request again", remove_from_queue: "Remove from queue", queue_again: "Queue again" };
/** The order buttons are drawn in. An action the server lists that is not here is not drawn. */
export const OPERATOR_ORDER = ["check_again", "request_changes", "continue_review", "build_again","respec", "back_to_discussion", "treat_as_feature", "close", "reopen", "retry_push", "open_pr", "remove_from_queue", "queue_again"];
const OPERATOR_TESTIDS = { check_again: "pl-op-check", request_changes: "pl-op-changes", continue_review: "pl-op-continue", build_again: "pl-op-build", respec: "pl-op-respec", back_to_discussion: "pl-op-back", treat_as_feature: "pl-op-feature", close: "pl-op-close", reopen: "pl-op-reopen", retry_push: "pl-op-retry-push", open_pr: "pl-op-open-pr", remove_from_queue: "pl-op-queue-remove", queue_again: "pl-op-queue-again" };

const itemPath = (id) => "/api/v1/work-items/" + encodeURIComponent(id);
export const OPERATOR_PATHS = {
  check_again: (id) => itemPath(id) + "/check-again",
  request_changes: (id) => itemPath(id) + "/request-changes",
  continue_review: approvePath,
  build_again: approvePath,
  respec: (id) => itemPath(id) + "/respec",
  back_to_discussion: (id) => itemPath(id) + "/back-to-discussion",
  treat_as_feature: (id) => itemPath(id) + "/treat-as-feature",
  close: (id) => itemPath(id) + "/close",
  reopen: (id) => itemPath(id) + "/reopen",
  retry_push: (id) => itemPath(id) + "/retry-push",
  open_pr: (id) => itemPath(id) + "/open-pr",
  remove_from_queue: (id) => itemPath(id) + "/remove-from-queue",
  queue_again: (id) => itemPath(id) + "/queue-again",
};

/** Under the buttons, before the click: what each one does. */
export const OPERATOR_NOTES = {
  check_again: "Run the check again runs only your repository's check, on the same commit, on your runner. No agent runs and nothing is changed or pushed.",
  request_changes: "Request changes sends your note to the agent that built this. It fixes the same pull request, then the reviewers check it again. It uses one of the item's fix rounds.",
  continue_review: "Continue the review has the reviewers go on with the pull request that is already open. Anything they had asked to be fixed is fixed first. Nothing is built again.",
  build_again: "Build again starts a new build from the same Spec. An agent opens a fresh pull request, and the reviewers run on it.",
  respec: "Re-spec has the project manager read the repository and add the list of files this Spec allows. The Spec's text stays the same. Then Build again.",
  back_to_discussion: "Back to discussion asks the panel again and writes a new Spec. The new Spec replaces the old one.",
  treat_as_feature: "A project has no panel, so it stops here. Treat as a feature changes it to a feature and runs the panel and the Spec as for any feature.",
  close: "Close ends the work item. No agent will work on it any more.",
  reopen: "Reopen puts a closed work item back in Triaged, where it can be approved again.",
  retry_push: "Try the push again sends the change to the public repository once more. It is tried at most three times in all.",
  open_pr: "Open the pull request again opens the pull request for the branch that was already pushed. Nothing is pushed again.",
  remove_from_queue: "Remove from queue takes the pull request out of the merge queue. Nothing queues it again by itself; Queue again does.",
  queue_again: "Queue again checks the pull request's current commit as a first attempt would, and queues it only if everything is clear.",
};
export const CLOSE_ON_GITHUB_NOTE = "To close this, close its pull request on GitHub. The card then moves to Closed without a merge.";

/** What a person reads once the server accepted the request. */
export const OPERATOR_STARTED = {
  check_again: "The check is queued on your runner. No agent runs and nothing is changed.",
  request_changes: "Sent. An agent is making your changes on the same pull request, and the reviewers check it again when it is done.",
  continue_review: "Started. The reviewers are going on with the open pull request.",
  build_again: "Started. An agent is building this again from the same Spec, and the card moves when it opens a pull request.",
  respec: "Started. The project manager is adding the file list. A new Spec version appears when it is done; then press Build again.",
  back_to_discussion: "Sent back to the panel. The agents are discussing it again, and a new Spec follows when they are done.",
  treat_as_feature: "Changed to a feature. The agents are discussing it now, and a Spec follows when they are done.",
  close: "Closed.",
  reopen: "Reopened. The card is back in Triaged.",
  retry_push: "Started. The push is being tried again, and the Public change line shows how it ended. This can take a minute.",
  open_pr: "The pull request is open. The Public change line has its link.",
  remove_from_queue: "Removed. The card shows who removed it once GitHub reports the removal.",
  queue_again: "Started. The merge check is running again, and the card shows whether the pull request was queued.",
};
/** Open the pull request again answers with its outcome at once; a refusal leaves the pushed branch as it was. */
export const OPEN_PR_REFUSED = "The pull request could not be opened. The pushed branch is unchanged; the Public change line says what is known. You can try again.";

export const REMOVE_DIALOG = { title: "Remove from the merge queue?", lines: ["The pull request leaves GitHub's merge queue and is not queued again by itself. Queue again puts it back."], confirm: "Yes, remove it", dismiss: "Keep it queued" };
/** D#1013: the close dialog's note box gives the reason its own row in the detail and History; "Why? (optional)" carries no maxlength (unlike Request changes' box), so the counter and the over-limit refusal are both reachable by typing. */
export const CLOSE_DIALOG = { title: "Close this work item?", lines: ["The card moves to Closed and no agent will work on it any more."], label: "Why? (optional)", confirm: "Yes, close it", dismiss: "Keep it open" };
export const REOPEN_DIALOG = { title: "Reopen this work item?", lines: ["The card moves back to Triaged. Nothing starts until someone approves it."], confirm: "Yes, reopen it", dismiss: "Keep it closed" };
/** The actions that ask first, in the app's own dialog, and answer at once (no agent is involved). */
const CONFIRMED = { close: CLOSE_DIALOG, reopen: REOPEN_DIALOG, remove_from_queue: REMOVE_DIALOG };
/** Request changes asks for a note first, in the same dialog with a note box; the stage driver then runs, so it is followed like the other run actions. */
export const NOTE_MAX = 2000;
/** D#1013: the close reason's own limit (CLOSE_REASON_MAX in @fx/core's operatorActions.ts) -- a sentence, not a brief, so it is well under Request changes' NOTE_MAX. */
export const CLOSE_REASON_MAX = 500;
export const CHANGES_DIALOG = {
  title: "Request changes",
  lines: ["Say what to change. The agent that built this reads your note, fixes the same pull request, and the reviewers check it again."],
  label: "What to change",
  confirm: "Send",
  dismiss: "Cancel",
};
const DIALOGS = { ...CONFIRMED, request_changes: CHANGES_DIALOG };
/** The close dialog's counter line, from the code points of the trimmed text (Array.from, so it agrees with confirmClose and the server, which both trim before counting). */
export const closeCounterText = (n) => {
  if (n <= CLOSE_REASON_MAX) {
    const left = CLOSE_REASON_MAX - n;
    return left + (left === 1 ? " character left" : " characters left");
  }
  const over = n - CLOSE_REASON_MAX;
  return over + (over === 1 ? " character too many" : " characters too many");
};
/** The item's newest closing, from the activity read's `closings` (newest last), or null for an item with none. */
export const latestClosing = (data) => {
  const list = data && Array.isArray(data.closings) ? data.closings : [];
  return list.length ? list[list.length - 1] : null;
};
/** The closing whose transition `at` matches (they are read from the same `work_item_transitions` row), or null: not every move to closed writes one (a superseded request, a withdrawn approval), so the newest closing is not always the one for the item's current closed time. */
export function closingAt(data, at) {
  const list = data && Array.isArray(data.closings) ? data.closings : [];
  return list.find((x) => x && x.at === at) || null;
}
/** "Closed by you" / "Closed by <name>" / "Closed by a former member", for the detail's newest closing. Null when there is no closing to show. */
export function closedByText(closing) {
  if (!closing) return null;
  if (closing.mine) return "Closed by you";
  return "Closed by " + (typeof closing.name === "string" && closing.name !== "" ? closing.name : "a former member");
}
/** The reason of the closing whose transition `at` matches a History row's `at`, or null: no reason, or no closing at that instant. */
export function closingReasonAt(data, at) {
  const c = closingAt(data, at);
  return c && typeof c.reason === "string" && c.reason !== "" ? c.reason : null;
}
/** Why Request changes is not offered on an open pull request, as the server says it (`request_changes_blocked`). */
export const CHANGES_BLOCKED = {
  live: "Request changes is not available while agents are working on this item. Try again when they are done.",
  rounds: "Request changes is not available: this pull request has used all its fix rounds. Review it yourself, then merge or close it on GitHub.",
};
/** One line per note sent with Request changes, for the activity. The note is the person's own text, shown as text. */
export const CHANGE_STATE_WORDS = { waiting: "Waiting for the fix round to start.", sent: "Sent to the fix round.", dropped: "Withdrawn." };
export function changeRequestLines(data) {
  const list = data && Array.isArray(data.change_requests) ? data.change_requests : [];
  return list
    .filter((c) => c && typeof c.note === "string")
    .map((c) => ({ text: (c.mine ? "You asked for changes: " : (typeof c.name === "string" && c.name ? c.name : "A former member") + " asked for changes: ") + c.note, state: CHANGE_STATE_WORDS[c.state] || "", at: typeof c.at === "string" ? c.at : null }));
}
/** The server's reason Request changes is held back, or null. */
export const changesBlocked = (data) => (data && Object.prototype.hasOwnProperty.call(CHANGES_BLOCKED, data.request_changes_blocked) ? data.request_changes_blocked : null);

/** The actions to draw: the server's list, filtered to the ones this file knows, in a fixed order. */
export function operatorActions(data) {
  const listed = data && Array.isArray(data.actions) ? data.actions : [];
  return OPERATOR_ORDER.filter((a) => listed.includes(a));
}
/** The private commit the card names for Try the push again, or null. Only a full commit id is taken, shown short and sent back whole. */
export function retryCommit(data) {
  const commit = data && data.public_change ? data.public_change.retry_commit : null;
  return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}
/** Which commit a press would send, said beside the button. */
export const retryCommitLine = (commit) =>
  commit === null
    ? "The commit on the branch is not shown yet: press once to check it, and nothing is sent until you press again for the commit then shown."
    : "It sends commit " + commit.slice(0, 12) + ", with the default branch merged in by the cloud if that is needed. If the branch holds anything else, nothing is sent.";

/** True when the server says to point the person at the pull request on the code host instead of offering Close. */
export const closeOnHost = (data) => !!data && data.close_on_github === true;

/** The logic (no DOM): one state per open card. `phase`: idle | sending | started | done | error (`done`: the card has moved on since a press, so its buttons may be pressed again). `confirm` is the Close dialog being open. */
export function createOperator({ call = api, onChange = () => {}, onDone = () => {}, sleep = pause, onSpecChanged = () => {} } = {}) {
  let st = { itemId: null, phase: "idle", action: null, text: "", confirm: false };
  const set = (next) => {
    st = next;
    onChange();
  };
  const busy = (id) => st.itemId === id && (st.phase === "sending" || st.phase === "started");

  async function send(item, action, extra) {
    const keepDialog = action in DIALOGS;
    set({ itemId: item.id, phase: "sending", action, text: SENDING, confirm: keepDialog });
    try {
      // No body (the third argument is undefined, so the request carries no JSON at all), except the note of Request changes, the reason of Close (when the box held one), the commit of Try the push again and the Spec version Build again was shown with.
      const body = action === "request_changes" ? { note: extra } : action === "close" ? (extra ? { reason: extra } : undefined) : action === "retry_push" ? { commit: typeof extra === "string" ? extra : null } : action === "build_again" ? shownSpec(extra) : undefined;
      const accepted = await call("POST", OPERATOR_PATHS[action](item.id), body);
      // Close answers at once (no agent is involved); every other action is a run action that is followed.
      const { refusal, waiting } = action in CONFIRMED || action === "check_again" ? { refusal: null, waiting: false } : await followAcceptedOutcome(call, sleep, accepted);
      if (st.itemId !== item.id) return;
      // Run the check again answers at once, in its own words; no run action is followed.
      if (action === "check_again") {
        const ordered = !!accepted && accepted.result === "ordered";
        set({ itemId: item.id, phase: ordered ? "started" : "error", action, text: accepted && typeof accepted.sentence === "string" ? accepted.sentence : approveSentenceFor(undefined), confirm: false });
        if (ordered) onDone(item.id, action);
        return;
      }
      if (action === "open_pr" && accepted && accepted.result === "refused") return set({ itemId: item.id, phase: "error", action, text: OPEN_PR_REFUSED, confirm: false });
      if (refusal !== null) return set({ itemId: item.id, phase: "error", action, text: approveSentenceFor(refusal), confirm: keepDialog && action in CONFIRMED });
      set({ itemId: item.id, phase: "started", action, text: waiting ? APPROVE_SENTENCES.waiting_for_slot : OPERATOR_STARTED[action], confirm: false });
      onDone(item.id, action);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (st.itemId === item.id) set({ itemId: item.id, phase: "error", action, text: approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code), confirm: keepDialog });
      if (e && e.code === "spec_changed") onSpecChanged(item.id);
    }
  }

  return {
    get state() {
      return st;
    },
    /** A different card was opened (or the card was closed): start fresh. */
    reset(itemId = null) {
      st = { itemId, phase: "idle", action: null, text: "", confirm: false };
      onChange();
    },
    /** The server's view of the card has moved on since the action was taken: the buttons it lists now may be pressed. */
    settle(itemId) {
      if (st.itemId === itemId && st.phase === "started") set({ ...st, phase: "done" });
    },
    /** A button was pressed. Close only opens the dialog; the rest send at once. `shown` is what the card showed: the commit (Try the push again) or the card's data (Build again). */
    press(item, action, shown) {
      if (!item || !OPERATOR_ORDER.includes(action) || busy(item.id)) return;
      if (action in DIALOGS) return set({ itemId: item.id, phase: "idle", action, text: "", confirm: true });
      return send(item, action, shown);
    },
    /** "Yes, close it" / "Yes, reopen it" / "Send" (with the note box's text, checked here first: nothing is sent for an empty or long note). */
    confirmClose(item, note) {
      if (!item || st.itemId !== item.id || !st.confirm || st.phase === "sending" || !(st.action in DIALOGS)) return;
      if (st.action === "request_changes") {
        const text = typeof note === "string" ? note.trim() : "";
        if (text === "" || Array.from(text).length > NOTE_MAX) return set({ ...st, phase: "error", text: approveSentenceFor("invalid_note") });
        return send(item, st.action, text);
      }
      if (st.action === "close") {
        const text = typeof note === "string" ? note.trim() : "";
        // The dialog's own counter keeps the confirm button aria-disabled past the limit; called anyway, it does nothing, same as the button.
        if (text !== "" && Array.from(text).length > CLOSE_REASON_MAX) return;
        return send(item, st.action, text === "" ? undefined : text);
      }
      return send(item, st.action);
    },
    /** "Keep it open", Escape, or a click outside. Refused while the request is out. */
    dismiss() {
      if (st.confirm && st.phase !== "sending") set({ ...st, phase: st.phase === "error" ? "idle" : st.phase, text: st.phase === "error" ? "" : st.text, confirm: false });
    },
  };
}

/**
 * The buttons, their notes, the sentence after a press, and the Close dialog, for the open card. `show(item, data)` redraws
 * from the latest activity read (it keeps focus on the same button, and does nothing when nothing changed).
 */
export function createOperatorPanel({ call, onDone, sleep, onSpecChanged } = {}) {
  let item = null;
  let data = null;
  let signature = "";
  let dlg = null;
  let parts = null;
  // What the server listed when an action was taken. The buttons stay locked after a press (no second Build again while
  // the first is starting) only until a later activity read lists something else: then the card has moved on (Reopen and
  // Close move it at once; a build's run started or ended) and the new buttons may be pressed without reopening the card.
  let lockedOn = null;
  const viewOf = (d) => JSON.stringify([d && d.stage, operatorActions(d), closeOnHost(d), retryCommit(d)]);
  const op = createOperator({ call, sleep, onDone, onSpecChanged, onChange: () => draw() });
  const el = h("div", { class: "pl-operator", "data-testid": "pl-operator", hidden: true });

  function paintDialog() {
    const st = op.state;
    const open = !!item && st.itemId === item.id && st.confirm;
    if (!open) {
      if (!dlg) return;
      const back = el.querySelector('[data-testid="' + OPERATOR_TESTIDS[st.action || "close"] + '"]') || el.querySelector('[data-testid="pl-op-close"], [data-testid="pl-op-reopen"], [data-testid="pl-op-changes"]');
      dlg.close();
      dlg.remove();
      dlg = parts = null;
      if (back) back.focus();
      return;
    }
    const isClose = st.action === "close";
    if (!dlg) {
      const words = DIALOGS[st.action] || CLOSE_DIALOG;
      const withNote = st.action === "request_changes" || isClose;
      // The close box carries no maxlength (unlike Request changes' box): typing past the limit must stay possible, so the counter and the refusal are both reachable.
      const gate = () => {
        if (!isClose) return;
        const n = Array.from(parts.note.value.trim()).length;
        parts.counter.textContent = closeCounterText(n);
        parts.confirm.setAttribute("aria-disabled", st.phase === "sending" || n > CLOSE_REASON_MAX ? "true" : "false");
      };
      parts = {
        err: h("p", { class: "pl-dialog-error", role: "alert", tabindex: "-1", "data-testid": "pl-op-dialog-error" }),
        note: withNote
          ? h("textarea", {
              id: "pl-op-note-box",
              class: "pl-note-box",
              rows: "5",
              ...(isClose ? { "aria-describedby": "pl-op-note-count", onInput: gate } : { maxlength: String(NOTE_MAX) }),
              "data-testid": "pl-op-note-box",
            })
          : null,
        counter: isClose ? h("p", { class: "pl-muted", id: "pl-op-note-count", "data-testid": "pl-op-note-count" }, closeCounterText(0)) : null,
        confirm: h("button", { type: "button", class: "pl-act", "data-testid": "pl-op-confirm", onClick: () => parts.confirm.getAttribute("aria-disabled") !== "true" && op.confirmClose(item, parts.note ? parts.note.value : undefined) }, words.confirm),
        dismiss: h("button", { type: "button", class: "pl-act", "data-testid": "pl-op-keep", onClick: () => op.dismiss() }, words.dismiss),
      };
      dlg = h(
        "dialog",
        { class: "pl-dialog", "data-testid": "pl-op-dialog", "aria-labelledby": "pl-op-dlg-h", "aria-describedby": "pl-op-dlg-d", onCancel: (e) => (e.preventDefault(), op.dismiss()), onClick: (e) => e.target === dlg && op.dismiss() },
        h(
          "div",
          { class: "pl-dialog-body" },
          h("h2", { class: "pl-dialog-title", id: "pl-op-dlg-h" }, words.title),
          h("div", { id: "pl-op-dlg-d" }, words.lines.map((t) => h("p", null, t))),
          ...(parts.note ? [h("label", { for: "pl-op-note-box", class: "pl-muted" }, words.label), parts.note] : []),
          parts.counter,
          parts.err,
          h("div", { class: "pl-dialog-actions" }, parts.dismiss, parts.confirm)
        )
      );
      document.body.appendChild(dlg);
      dlg.showModal();
      // The safe choice has the focus: Enter keeps the item open. With a note box, the box has it.
      (parts.note || parts.dismiss).focus();
    }
    parts.err.textContent = st.phase === "error" ? st.text : "";
    // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out.
    if (isClose) {
      const n = Array.from(parts.note.value.trim()).length;
      parts.counter.textContent = closeCounterText(n);
      parts.confirm.setAttribute("aria-disabled", st.phase === "sending" || n > CLOSE_REASON_MAX ? "true" : "false");
    } else {
      parts.confirm.setAttribute("aria-disabled", st.phase === "sending" ? "true" : "false");
    }
    parts.dismiss.setAttribute("aria-disabled", st.phase === "sending" ? "true" : "false");
    if (parts.note) parts.note.readOnly = st.phase === "sending";
  }

  function draw() {
    const st = op.state;
    const mine = !!item && st.itemId === item.id ? st : { phase: "idle", action: null, text: "", confirm: false };
    const actions = item ? operatorActions(data) : [];
    const onHost = item ? closeOnHost(data) : false;
    const blocked = item ? changesBlocked(data) : null;
    const asked = item ? changeRequestLines(data) : [];
    // The commit this draw shows is the one its button sends: a later read with another commit redraws both together.
    const commit = retryCommit(data);
    const sig = JSON.stringify([item && item.id, actions, onHost, blocked, asked, mine.phase, mine.text, mine.confirm, commit]);
    if (sig !== signature) {
      signature = sig;
      const held = el.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.testid : null;
      const note = mine.text !== "" && !mine.confirm;
      const visible = actions.length > 0 || onHost || note || blocked !== null || asked.length > 0;
      el.hidden = !visible;
      const disabled = mine.phase === "sending" || mine.phase === "started";
      el.replaceChildren(
        ...(visible
          ? [
              h("h3", { class: "pl-detail-sub", id: "pl-op-h" }, "Move this item"),
              ...(actions.length
                ? [
                    h(
                      "div",
                      { class: "pl-op-buttons", role: "group", "aria-labelledby": "pl-op-h" },
                      actions.map((a) => h("button", { type: "button", class: "pl-act", "data-testid": OPERATOR_TESTIDS[a], "data-action": a, "aria-disabled": disabled ? "true" : "false", onClick: () => !disabled && op.press(item, a, a === "build_again" ? data : commit) }, OPERATOR_LABELS[a]))
                    ),
                    h("div", { class: "pl-op-notes", "data-testid": "pl-op-notes" }, actions.map((a) => h("p", { class: "pl-muted" }, a === "retry_push" ? OPERATOR_NOTES[a] + " " + retryCommitLine(commit) : OPERATOR_NOTES[a]))),
                  ]
                : []),
              ...(blocked !== null
                ? [
                    h("button", { type: "button", class: "pl-act", "data-testid": "pl-op-changes-off", "aria-disabled": "true", "aria-describedby": "pl-op-changes-why" }, OPERATOR_LABELS.request_changes),
                    h("p", { class: "pl-muted", id: "pl-op-changes-why", "data-testid": "pl-op-changes-why" }, CHANGES_BLOCKED[blocked]),
                  ]
                : []),
              ...(asked.length
                ? [h("ul", { class: "pl-op-asked", "data-testid": "pl-op-asked" }, asked.map((a) => h("li", null, h("p", null, a.text), a.state ? h("p", { class: "pl-muted" }, a.state) : null)))]
                : []),
              ...(onHost ? [h("p", { class: "pl-muted", "data-testid": "pl-op-host" }, CLOSE_ON_GITHUB_NOTE)] : []),
              ...(note ? [h("p", { class: "pl-muted", role: "status", "data-testid": "pl-op-note", "data-phase": mine.phase }, mine.text)] : []),
            ]
          : [])
      );
      if (held) {
        const again = el.querySelector('[data-testid="' + held + '"]');
        if (again) again.focus();
      }
    }
    paintDialog();
  }

  return {
    el,
    /** Redraws for `openItem` from the latest activity read (`activity` is null until it has answered). */
    show(openItem, activity) {
      const st = op.state;
      const started = !!openItem && st.itemId === openItem.id && st.phase === "started";
      if (!started) lockedOn = null;
      else if (lockedOn === null) lockedOn = viewOf(data); // the view the action was taken on
      item = openItem;
      data = activity;
      if (started && activity && viewOf(activity) !== lockedOn) {
        lockedOn = null;
        op.settle(openItem.id); // redraws
        return;
      }
      draw();
    },
    /** A different card was opened (or the card was closed). */
    reset(id = null) {
      lockedOn = null;
      op.reset(id);
    },
    state: () => op.state,
    destroy() {
      item = null;
      data = null;
      paintDialog();
    },
  };
}

// ---- D#483 S5-b2d-2c: the "Follow-ups" list on an item's detail. It reads the item's follow-ups and shows each as a sentence built from the response's fixed
// fields; the follow-up's own title and why are model text and are only ever drawn as text nodes (h() never parses markup).
//   * `state` decides the sentence: item (its own item, with its stage and a way to open it), pending, note (with "Make it an item" for an owner or
//     admin, the server's `can_make_item`) or parent_closed. Nothing is stored here: a read after any change shows what the server now holds.
//   * "Make it an item" is one POST with an Idempotency-Key kept until it succeeds, so a retry after a lost answer cannot make a second item. The way
//     back is closing the item it made; there is no delete.

export const FU_COPY = {
  heading: "Follow-ups",
  unavailable: "Follow-ups aren't available right now.",
  note: "Kept as a note",
  pending: "Marked to become its own item",
  parentClosed: "The item closed before this follow-up became its own item. Reopen the item to make it one.",
  forbidden: "Only owners and admins can do this.",
  failed: "That couldn't be done. Try again.",
  unavailable409: "Follow-ups become items in a later release.",
};

/** The sentence for one row, from its state and stage only. */
export function followUpStateText(f) {
  if (f.state === "item") return "Its own item · " + (STAGE_LABELS[f.child_stage] || "Another stage");
  if (f.state === "pending") return FU_COPY.pending;
  if (f.state === "parent_closed" && f.disposition !== "note") return FU_COPY.parentClosed;
  return FU_COPY.note;
}

export function followUpFailureText(e) {
  if (e && e.status === 403) return FU_COPY.forbidden;
  if (e && e.status === 409 && e.code === "parent_closed") return FU_COPY.parentClosed;
  if (e && e.status === 409 && e.code === "follow_up_items_unavailable") return FU_COPY.unavailable409;
  return FU_COPY.failed;
}

const fuText = (v) => (typeof v === "string" ? v : "");

export function createFollowUpsPanel({ itemId, onOpenItem }) {
  let list = null; // the last good response, or "error"
  let closed = false;
  let busy = null; // follow-up id of the call in flight
  const keys = new Map(); // follow-up id -> Idempotency-Key, kept until the call succeeds
  const errors = new Map();
  const el = h("section", { class: "pl-followups", "aria-labelledby": "pl-fu-h", "data-testid": "pl-followups", hidden: true });

  function row(f, can, available) {
    const err = errors.get(f.id);
    const title = fuText(f.title);
    return h(
      "li",
      { class: "pl-fu-row", "data-testid": "pl-fu-row" },
      h("span", { class: "pl-fu-title", "data-testid": "pl-fu-title" }, h("bdi", null, title)),
      h("span", { class: "pl-muted pl-fu-source" }, fuText(f.source_label) || "Reviewer"),
      fuText(f.why) ? h("span", { class: "pl-muted pl-fu-why", "data-testid": "pl-fu-why" }, h("bdi", null, fuText(f.why))) : null,
      h("span", { class: "pl-fu-state", "data-testid": "pl-fu-state" }, followUpStateText(f)),
      fuText(f.child_note) ? h("span", { class: "pl-muted pl-fu-why", "data-testid": "pl-fu-note" }, h("bdi", null, fuText(f.child_note))) : null,
      f.state === "item" && typeof f.child_id === "string" && onOpenItem
        ? h("button", { type: "button", class: "pl-btn", "aria-label": "Open the item made from: " + title, "data-testid": "pl-fu-open", onClick: () => onOpenItem(f.child_id) }, "Open the item")
        : null,
      f.state === "note" && can
        ? h("button", { type: "button", class: "pl-btn", disabled: busy !== null || !available, "aria-describedby": available ? null : "pl-fu-later", "aria-label": "Make this follow-up an item: " + title, "data-testid": "pl-fu-make", onClick: () => make(f.id) }, "Make it an item")
        : null,
      f.state === "note" && can && !available ? h("span", { class: "pl-muted", id: "pl-fu-later", "data-testid": "pl-fu-later" }, FU_COPY.unavailable409) : null,
      err ? h("p", { class: "pl-error", role: "alert", "data-testid": "pl-fu-error" }, err) : null
    );
  }

  function paint() {
    if (closed) return;
    if (list === null) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    if (list === "error") {
      el.hidden = false;
      return el.replaceChildren(h("h3", { class: "pl-detail-sub", id: "pl-fu-h" }, FU_COPY.heading), h("p", { class: "pl-muted", role: "status", "data-testid": "pl-fu-unavailable" }, FU_COPY.unavailable));
    }
    el.hidden = list.follow_ups.length === 0;
    el.replaceChildren(
      ...(el.hidden ? [] : [h("h3", { class: "pl-detail-sub", id: "pl-fu-h" }, FU_COPY.heading), h("ul", { class: "pl-fu-list", "data-testid": "pl-fu-list" }, list.follow_ups.map((f) => row(f, list.can_make_item === true, list.make_item_available === true)))])
    );
  }

  async function load() {
    try {
      const v = await api("GET", "/api/v1/work-items/" + encodeURIComponent(itemId) + "/follow-ups");
      if (closed) return;
      list = v && Array.isArray(v.follow_ups) ? v : "error";
    } catch {
      if (closed) return;
      list = "error";
    }
    paint();
  }

  async function make(id) {
    if (busy !== null) return;
    busy = id;
    errors.delete(id);
    if (!keys.has(id)) keys.set(id, crypto.randomUUID());
    paint();
    try {
      await api("POST", "/api/v1/work-items/" + encodeURIComponent(itemId) + "/follow-ups/" + encodeURIComponent(id) + "/make-item", undefined, undefined, { idempotencyKey: keys.get(id) });
      keys.delete(id);
    } catch (e) {
      // A lost answer keeps its key (the retry is the same request); a refusal is final, so the next try is a new one.
      if (e && e.status >= 400 && e.status < 500) keys.delete(id);
      errors.set(id, followUpFailureText(e));
    }
    busy = null;
    await load();
  }

  load();
  return {
    el,
    refresh: load,
    destroy() {
      closed = true;
      el.replaceChildren();
    },
  };
}

/**
 * D#483 S5-e2: the spend-limit line for the open card, and the "Raise the limit" field an owner or admin presses open beside it. Keeps its own copy
 * of `GET /api/v1/work-items/{id}`'s `envelope` (pipeline-app.js's `openItem` is the board's list row, which carries no `envelope`, and a list
 * reload would lose one if it were kept there instead) — read when the card opens, on each of the card's activity reads and around a raise, never once
 * per board row. Hidden while the item draws on no envelope (criterion 13): no empty line, no "Limit $0", no button. A first read that fails says so.
 */
export function createEnvelopePanel({ itemId, call = api } = {}) {
  const ac = new AbortController();
  let destroyed = false;
  let st = { status: "loading", envelope: null, raiseOpen: false, phase: "idle", note: "" };
  let draft = ""; // the raise field's text; read only when Save is pressed, so typing never redraws the field (focus and caret stay put)
  const el = h("div", { class: "pl-envelope", "data-testid": "pl-envelope", hidden: true });

  function set(patch) {
    if (destroyed) return;
    st = { ...st, ...patch };
    draw();
  }

  async function readEnvelope() {
    const body = await call("GET", "/api/v1/work-items/" + encodeURIComponent(itemId), undefined, ac.signal);
    return body && body.envelope ? body.envelope : null;
  }

  let reading = false;
  let asked = 0; // bumped by each card read and by Save, so an answer asked for before a raise never overwrites what followed it
  async function load() {
    if (destroyed || reading || st.phase === "sending") return;
    reading = true;
    const mine = ++asked;
    try {
      const envelope = await readEnvelope();
      if (destroyed || mine !== asked) return;
      // An unchanged answer is not redrawn.
      if (st.status === "ready" && JSON.stringify(envelope) === JSON.stringify(st.envelope)) return;
      set({ status: "ready", envelope });
    } catch (e) {
      // fx-swallow-ok: before a first answer the panel says the limit could not be read; after one the figures stay as they were
      if (destroyed || mine !== asked || (e && e.name === "AbortError")) return;
      if (st.status !== "ready") set({ status: "error" });
    } finally {
      reading = false;
    }
  }

  // Kept across redraws, so a success is announced to a screen reader.
  const live = h("p", { class: "pl-sr", role: "status", "aria-live": "polite", "data-testid": "pl-envelope-live" });
  const announce = (amount) => sayLive(live, "The limit is now " + money(amount) + ".");

  /** Called before the card redraws around the panel (which moves it): returns the function that puts the focus back. */
  function hold() {
    const inside = el.contains(document.activeElement) ? document.activeElement : null;
    return () => {
      if (inside) inside.focus({ preventScroll: true });
    };
  }

  function openRaise() {
    const env = st.envelope;
    if (!env || st.phase === "sending") return;
    if (st.raiseOpen) return set({ raiseOpen: false, note: "" });
    // Criterion 11: pre-filled with the figure that releases the waiting planned PRs; with none waiting there is no such figure, so the field starts at
    // the current limit. A needed_usd at or below the current limit releases nothing either, so it is never offered: the field still starts at the
    // current limit (it can only ever be below it by construction, but the read is never trusted past this screen's own invariant).
    const pre = isNum(env.needed_usd) && env.needed_usd > env.amount_usd ? env.needed_usd : env.amount_usd;
    draft = (Math.ceil(pre * 100 - 1e-6) / 100).toFixed(2); // up to the cent: rounding down would not release what waits
    set({ raiseOpen: true, note: "" });
  }

  function cancelRaise() {
    if (st.phase === "sending") return;
    draft = "";
    set({ raiseOpen: false, note: "" });
  }

  /** The item read again: `{ envelope }`, or null when the read itself failed (the figures on screen then stay as they were). */
  async function reread() {
    try {
      return { envelope: await readEnvelope() };
    } catch {
      // fx-swallow-ok: each caller says in words what a failed read leaves unknown
      return null;
    }
  }

  async function save() {
    const env = st.envelope;
    if (!env || st.phase === "sending") return;
    const checked = checkEnvelopeAmount(draft);
    if (!checked.ok) return set({ note: checked.sentence });
    asked++;
    set({ phase: "sending", note: "" });
    // Read right before the write: the card may be old, and the route takes any amount, a lower one included. A change between this read and the
    // write is still possible.
    const now = await reread();
    if (destroyed) return;
    if (!now) return set({ phase: "error", note: ENVELOPE_UNCHECKED });
    const fresh = now.envelope;
    if (!fresh || fresh.id !== env.id) return set({ envelope: fresh, phase: "error", note: ENVELOPE_REFUSALS.not_found });
    if (!(checked.amount > fresh.amount_usd)) return set({ envelope: fresh, phase: "error", note: notAboveSentence(fresh.amount_usd) });
    let res;
    try {
      // Criterion 15: the body is { amount_usd } and nothing else; no version is sent (putEnvelopeBody stays .strict() with no from_version).
      res = await call("PUT", "/api/v1/envelopes/" + encodeURIComponent(fresh.id), { amount_usd: checked.amount });
    } catch (e) {
      if (destroyed || (e && e.name === "AbortError")) return;
      const after = await reread();
      if (destroyed) return;
      const envelope = after ? after.envelope : fresh;
      if (!outcomeUnknown(e)) return set({ envelope, phase: "error", note: envelopeRefusalSentence(e) });
      if (!after || !envelope) return set({ phase: "error", note: ENVELOPE_UNKNOWN });
      const through = envelope.amount_usd === checked.amount;
      if (through) draft = "";
      if (through) announce(envelope.amount_usd);
      return set({ envelope, raiseOpen: !through, phase: through ? "idle" : "error", note: lostReplySentence(envelope.amount_usd, checked.amount, fresh.amount_usd) });
    }
    if (destroyed) return;
    draft = "";
    const after = await reread();
    if (destroyed) return;
    announce(isNum(res && res.amount_usd) ? res.amount_usd : checked.amount);
    if (after) return set({ envelope: after.envelope, raiseOpen: false, phase: "idle", note: "" });
    // The write was answered and the read was not: show the new limit, and nothing about waiting PRs that may be out of date.
    set({ envelope: { ...fresh, amount_usd: isNum(res && res.amount_usd) ? res.amount_usd : checked.amount, waiting_items: 0, needed_usd: null }, raiseOpen: false, phase: "idle", note: ENVELOPE_NOT_REREAD });
  }

  function draw() {
    const env = st.envelope;
    if (st.status === "error") {
      el.hidden = false;
      el.replaceChildren(
        h("p", { class: "pl-muted", role: "status", "data-testid": "pl-envelope-unread" }, "The spend limit couldn't be read."),
        h("button", { type: "button", class: "pl-act", "data-testid": "pl-envelope-again", onClick: load }, "Try again")
      );
      return;
    }
    if (st.status !== "ready" || !env) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    el.hidden = false;
    const active = el.contains(document.activeElement) ? document.activeElement : null;
    const held = active && active.dataset ? active.dataset.testid : null;
    const caret = held === "pl-envelope-input" ? [active.selectionStart, active.selectionEnd] : null;
    const waiting = waitingItemsLine(env.waiting_items);
    const busy = st.phase === "sending";
    const fieldId = "pl-envelope-amount-" + itemId;
    el.replaceChildren(
      h("p", { "data-testid": "pl-envelope-line" }, "Limit " + money(env.amount_usd) + ", used " + money(env.spent_usd) + "."),
      env.scope === "weekly_autostart"
        ? h("p", { class: "pl-muted", "data-testid": "pl-envelope-weekly" }, WEEKLY_SPEND_NOTE)
        : h("p", { class: "pl-muted", "data-testid": "pl-envelope-scope" }, SPEND_SCOPE_WORDS[env.scope] || ""),
      ...(waiting ? [h("p", { class: "pl-muted", "data-testid": "pl-envelope-waiting" }, waiting)] : []),
      ...toComeLines(env).map((line) => h("p", { class: "pl-muted", "data-testid": "pl-envelope-to-come" }, line)),
      ...(env.may_raise
        ? [
            h(
              "div",
              { class: "pl-envelope-raise" },
              h("button", { type: "button", class: "pl-act", "data-testid": "pl-envelope-raise", "aria-expanded": String(st.raiseOpen), "aria-disabled": busy ? "true" : "false", onClick: openRaise }, "Raise the limit"),
              ...(st.raiseOpen
                ? [
                    h(
                      "label",
                      { class: "pl-inbox-amountlabel", for: fieldId },
                      "New limit (USD)",
                      h("input", {
                        type: "text",
                        id: fieldId,
                        class: "pl-inbox-amount",
                        inputMode: "decimal",
                        autocomplete: "off",
                        value: draft,
                        "data-testid": "pl-envelope-input",
                        onInput: (e) => (draft = e.target.value),
                        onKeydown: (e) => {
                          if (e.key !== "Enter" || e.repeat) return; // a held Enter saves once
                          e.preventDefault();
                          save();
                        },
                      })
                    ),
                    h("button", { type: "button", class: "pl-act", "data-testid": "pl-envelope-save", "aria-disabled": busy ? "true" : "false", onClick: save }, "Save"),
                    h("button", { type: "button", class: "pl-act", "data-testid": "pl-envelope-cancel", "aria-disabled": busy ? "true" : "false", onClick: cancelRaise }, "Cancel"),
                  ]
                : []),
              ...(st.note ? [h("p", { class: "pl-muted", role: "alert", "data-testid": "pl-envelope-note" }, st.note)] : [])
            ),
          ]
        : []),
      live
    );
    if (held) {
      const again = el.querySelector('[data-testid="' + held + '"]') || el.querySelector('[data-testid="pl-envelope-raise"]');
      if (again) again.focus();
      if (again && caret && again.setSelectionRange) again.setSelectionRange(...caret); // a redraw from a new read must not move the caret
    }
  }

  load();
  return {
    el,
    itemId,
    refresh: load,
    hold,
    destroy() {
      destroyed = true;
      ac.abort();
    },
  };
}

