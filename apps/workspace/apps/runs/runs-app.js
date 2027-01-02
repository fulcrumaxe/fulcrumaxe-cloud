// D#37 WS-F2a: the Runs app. The account's runs as a list, and one run's events
// replayed in a detail pane; WS-F2b keeps both live (the open run's stream, and
// the account stream's status changes for the list). Read-only:
// there is no Cancel or Retry (those are WS-F1c's). Text only, built with h().
//
// Registration goes through the FULC global (see the Developer app's header
// comment: an ES import of the SDK would blow the boot request budget).
import { h, surfaceOn, timeNode } from "../_lib/dom.js";
import { renderMarkdown } from "../_lib/markdown.js";
import { crossesBoundary, displayText, hasToolName, nextCarry } from "./runs-display-filter.js";
import { openRunStream } from "../_lib/stream.js";
// D#597 CC-6a-2: the assistant panel. The boot budget is full (130 of 130 files), so it lives with the Pipeline detail panels it sits beside.
import { refusalLabel } from "../_lib/api.js";
import { createAssistantPanel } from "../pipeline/pipeline-actions.js";
import { contextBanner, exportLink, foldBox, guardToolName, headLinks, headMeta, readContext, readInsight, renderInsight, ROLE_OPTIONS, runnerEventLine, runnerHeadTotal, runnerNotes, titleOf, workItemLineText } from "./runs-detail.js";
import {
  EVENT_CAP, matchesFilters, STATUS_LABELS, STATUS_OPTIONS, approvalLine, approveRunnerRun, coalesce, exportRunsUrl, loadRunApproval, formatUsd, isLiveStatus, isTruncated, isUuid, launchRunId, loadRun, loadWorkItemRepoId, loadRunContext, loadRunDetail, loadRunEvent, loadRunInsight, loadRunsPage, mergeFirstPage, upsertRow, watchAccount,
} from "./runs-storage.js";

const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") {
  throw new Error("Runs app: the FULC SDK global is missing");
}

// How run data is drawn. Everything is a text node or a createElement node built
// with h(); every string taken from run data goes through the display filter
// first. An event is drawn by its `kind` alone, and a kind this build does not
// know is one bare line, never an error. (These live in this file, not their
// own: every literal import counts as a boot file, and the app is at its 5, the per-app ceiling.)
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const short = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);

/** A status as words: our label, or the (filtered, shortened) status itself. */
export function statusLabel(status, reason) {
  if (typeof status !== "string" || status === "") return "Unknown";
  if (status === "refused_spend") return "Not started: " + refusalLabel(reason);
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : short(displayText(status), 40);
}

/** The event log's line for `run.status_changed`; a refused start names the event's own reason. */
export function statusChangeText(p) {
  return isObj(p) ? statusLabel(p.from) + " → " + statusLabel(p.to, p.failureReason) : "Status changed";
}

function statusChip(status, reason) {
  const s = typeof status === "string" ? status.replace(/[^a-z_]/g, "") : "";
  return h("span", { class: "runs-chip runs-chip-" + (s || "unknown"), "data-testid": "runs-chip", "data-status": s }, statusLabel(status, reason));
}

/** "fulcrumaxe <role>": the name a person sees for a run's role. */
function roleName(role) {
  if (role === "check-runner") return "fulcrumaxe check run";
  return "fulcrumaxe " + (typeof role === "string" && role ? short(displayText(role), 60) : "run");
}

/** Strict ISO-8601 with a zone (the value goes into title and datetime). */
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
const validTime = (iso) => typeof iso === "string" && ISO.test(iso) && !Number.isNaN(Date.parse(iso));

function plainLine(text, testid) {
  return h("p", { class: "runs-ev-line", "data-testid": testid || "run-event-text" }, text);
}

// The text of a rendered markdown tree, checked as one string: a name split by
// emphasis marks ("Claude *Code*") is two text nodes the per-string filter never
// sees together. If it would still read as the tool name, show the flat text instead.
function markdownBody(text) {
  const tree = renderMarkdown(text, displayText);
  if (!hasToolName(tree.textContent)) return tree;
  return h("div", { class: "md" }, h("p", null, displayText(tree.textContent)));
}

function body(ev) {
  const p = ev.payload;
  if (isTruncated(p)) {
    return plainLine("This event is too large to show live (" + p.original_bytes + " bytes).", "run-event-truncated");
  }
  switch (ev.kind) {
    case "run.created":
      return plainLine(isObj(p) && typeof p.role === "string" ? "Started: " + roleName(p.role) : "Started");
    case "run.status_changed":
      return plainLine(statusChangeText(p));
    case "checkpoint":
      return plainLine("Checkpoint saved");
    case "limit_extended":
      return plainLine(isObj(p) && typeof p.kind === "string" && /^[a-z_]{1,32}$/.test(p.kind) ? "Limit extended (" + displayText(p.kind) + ")" : "Limit extended");
    case "agent.output":
      if (isObj(p) && typeof p.text === "string") return markdownBody(p.text);
      return plainLine(short(displayText(ev.kind), 80));
    case "runner.event":
      return plainLine(runnerEventLine(p));
    case "review.tree_changed":
      // A sentence the platform wrote; its file names are plain ones or only counted.
      return plainLine(isObj(p) && typeof p.text === "string" ? short(displayText(p.text), 700) : "The reviewer did not leave its checkout clean");
    case "review.follow_ups_left_out":
      return plainLine(isObj(p) && Number.isSafeInteger(p.left_out) && p.left_out > 0 ? "Follow-ups not kept: " + p.left_out + " (at most 3 are kept from one run)" : "Some follow-ups were not kept");
    default:
      return plainLine(short(displayText(ev.kind), 80));
  }
}

/** One <li> for one event. A malformed event still draws (as a bare line). */
function eventItem(ev) {
  const e = isObj(ev) ? ev : {};
  const kind = typeof e.kind === "string" ? e.kind : "";
  return h(
    "li",
    { class: "runs-ev", "data-testid": "run-event", "data-seq": Number.isFinite(e.seq) ? String(e.seq) : "" },
    validTime(e.at) ? h("span", { class: "runs-ev-time" }, timeNode(e.at, true)) : null,
    body({ kind, payload: e.payload })
  );
}

/** The <li>s; a bare "…" item goes where two would read as the tool name. */
function eventItems(events) {
  let carry = "";
  return events.flatMap((ev) => {
    const li = eventItem(ev);
    const gap = crossesBoundary(carry, li.textContent);
    carry = nextCarry(gap ? "" : carry, li.textContent);
    return gap ? [h("li", { "aria-hidden": "true" }, "…"), li] : [li];
  });
}
const APPROVE_FAILED = "That didn't work. Nothing was changed.";
const WINDOW_INVALID = "From must be on or before To.";
const DOWNLOAD_LABEL = "Download this list (up to 10,000 rows)";

/**
 * D#6 R2b-4b: the open run's approval. The waiting or automatic line (words from the server's copy), what the last click did, and,
 * for any runner run that this person may approve (whatever its role, with or without a work item), the Approve run button. The same
 * run has its button in Pipeline too (D#483: a project-manager run of a triaged card had none here).
 */
function approvalBlock(run, a, approve) {
  const line = displayText(approvalLine(run, a));
  const note = a.phase === "busy" ? "Approving…" : a.phase === "done" && !a.entry && a.copy ? a.copy.approvalDone : a.phase === "refused" && a.copy ? a.copy.approvalRefused : a.phase === "failed" ? APPROVE_FAILED : "";
  const button = a.entry && a.entry.canApprove && a.copy
    ? h("button", { type: "button", class: "runs-more runs-approve", "data-testid": "runs-approve", "aria-label": a.copy.approvalButton + ": " + roleName(run.role), "aria-disabled": a.phase === "busy" ? "true" : "false", onClick: approve }, a.phase === "busy" ? "Approving…" : a.copy.approvalButton)
    : null;
  if (!line && !note && !button) return null;
  return h("div", { class: "runs-approval", "data-testid": "runs-approval" }, line ? h("p", { class: "runs-head-meta", "data-testid": "runs-approval-line" }, line) : null, note ? h("p", { class: "runs-muted", role: "status", "data-testid": "runs-approval-note" }, displayText(note)) : null, button);
}
// C42-4: a run on the person's machine spends nothing here, and its cost is the estimate in the detail; a bare "$0.00" would read as "free", so the row says whose plan it is on.
const runUsd = (run) => (run && run.runtime === "runner" ? "Your plan" : formatUsd(run.usd));
const UNAVAILABLE = "This run isn't available right now.";
const CAPPED = "This run has more events than the window shows.";
const INSIGHT_UNAVAILABLE = "What this run did isn't available right now. Its events are below.";

let current = null;

function teardown() {
  if (current) {
    current.destroy();
    current = null;
  }
}

function mountApp(contentEl, launchArg) {
  let rows = []; // the runs loaded so far, in the order the server gave them
  let next = ""; // next_cursor of the last list page; "" = no more
  let listState = "loading"; // loading | ready | error
  let more = null; // a Show more request in flight
  let openId = null;
  let detail = null; // { status: loading | ready | error, run, events, capped }
  let listAc = null;
  let detailAc = null;
  let stream = null; // the open run's live stream
  let extended = false; // Show more ran: a refresh keeps its cursor
  let queued = false;
  const liveAc = new AbortController(); // every live GET
  // D#37 (issue #828): "" means All; in-memory only, so a reopened window starts clear. issue #976: from/to are raw YYYY-MM-DD picker values, "" means unbounded.
  const filters = { role: "", status: "", from: "", to: "" };

  const status = h("p", { class: "runs-status", role: "status", "data-testid": "runs-status" });
  const list = h("ul", { class: "runs-list", "data-testid": "runs-list" });
  const roleSel = h(
    "select",
    { id: "runs-f-role", class: "runs-input", "data-testid": "runs-filter-role", onChange: onFilterChange },
    h("option", { value: "" }, "All"),
    ROLE_OPTIONS.map((r) => h("option", { value: r }, titleOf(r)))
  );
  const statusSel = h(
    "select",
    { id: "runs-f-status", class: "runs-input", "data-testid": "runs-filter-status", onChange: onFilterChange },
    h("option", { value: "" }, "All"),
    STATUS_OPTIONS.map((s) => h("option", { value: s }, STATUS_LABELS[s]))
  );
  // issue #976: the created_at window, UTC-labelled (a date-only `to` covers the whole UTC day server-side).
  const fromInput = h("input", { type: "date", id: "runs-f-from", class: "runs-input", "data-testid": "runs-filter-from", onChange: onFilterChange });
  const toInput = h("input", { type: "date", id: "runs-f-to", class: "runs-input", "data-testid": "runs-filter-to", onChange: onFilterChange });
  const clearBtn = h("button", { type: "button", class: "runs-more", "data-testid": "runs-filter-clear", onClick: onClear }, "Clear");
  const windowErr = h("p", { class: "runs-muted runs-window-error", role: "status", "data-testid": "runs-window-error", hidden: true }, WINDOW_INVALID);
  const downloadLink = h("a", { class: "runs-link", href: exportRunsUrl(filters), "aria-disabled": "false", "data-testid": "runs-download" }, DOWNLOAD_LABEL);
  const moreBtn = h("button", { type: "button", class: "runs-more", "data-testid": "runs-more", hidden: true, onClick: showMore }, "Show more");
  const moreErr = h("p", { class: "runs-muted", role: "status", "data-testid": "runs-more-error", hidden: true }, "Couldn't load more runs. Try again.");
  const pane = h("aside", { class: "runs-detail", "aria-label": "Run detail", "data-testid": "runs-detail", hidden: true });
  const retryBtn = h("button", { type: "button", class: "runs-more", "data-testid": "runs-retry", hidden: true, onClick: retryList }, "Try again");
  const root = h(
    "div",
    { class: "runs-app", "data-testid": "runs-app" },
    h(
      "div",
      { class: "runs-main" },
      h("h2", { class: "runs-title" }, "Runs"),
      h(
        "div",
        { class: "runs-filters" },
        h("label", { for: "runs-f-role" }, "Role"), roleSel,
        h("label", { for: "runs-f-status" }, "Status"), statusSel,
        h("label", { for: "runs-f-from" }, "From (UTC)"), fromInput,
        h("label", { for: "runs-f-to" }, "To (UTC)"), toInput,
        clearBtn,
        downloadLink
      ),
      windowErr,
      status,
      retryBtn,
      list,
      moreBtn,
      moreErr
    ),
    pane
  );
  contentEl.replaceChildren(root);

  function row(run) {
    const itemText = workItemLineText(run.work_item);
    return h(
      "li",
      null,
      h(
        "button",
        { type: "button", class: "runs-row", "data-testid": "runs-row", "data-id": run.id, onClick: () => open(run.id) },
        h(
          "span",
          { class: "runs-row-main" },
          h("span", { class: "runs-row-name" }, roleName(run.role)),
          statusChip(run.status, run.failure_reason),
          h("span", { class: "runs-row-usd", "data-testid": "runs-usd" }, runUsd(run)),
          validTime(run.created_at) ? h("span", { class: "runs-row-time" }, timeNode(run.created_at, true)) : null
        ),
        itemText ? h("span", { class: "runs-row-item", "data-testid": "runs-row-item" }, displayText(itemText)) : null
      )
    );
  }

  function paintList() {
    const focusId = contentEl.contains(document.activeElement) && document.activeElement.dataset ? document.activeElement.dataset.id : null;
    const filtered = filters.role !== "" || filters.status !== "" || filters.from !== "" || filters.to !== "";
    status.textContent =
      listState === "loading" ? "Loading runs…"
      : listState === "error" ? "Runs aren't available right now."
      : rows.length === 0 ? (filtered ? "No runs match these filters." : "No runs yet.")
      : "";
    status.dataset.state = listState;
    retryBtn.hidden = listState !== "error";
    list.replaceChildren(...rows.map(row));
    moreBtn.hidden = listState !== "ready" || next === "";
    moreBtn.disabled = more !== null;
    if (focusId) {
      const el = list.querySelector('[data-id="' + focusId + '"]');
      if (el) el.focus();
    }
  }

  // issue #976: From after To is never sent -- the error line shows, the download control goes inert, and the list keeps the rows it had.
  function windowInvalid() {
    return fromInput.value !== "" && toInput.value !== "" && fromInput.value > toInput.value;
  }

  function syncDownload(invalid) {
    if (invalid) {
      downloadLink.removeAttribute("href");
      downloadLink.setAttribute("aria-disabled", "true");
    } else {
      downloadLink.setAttribute("href", exportRunsUrl({ role: roleSel.value, status: statusSel.value, from: fromInput.value, to: toInput.value }));
      downloadLink.setAttribute("aria-disabled", "false");
    }
  }

  // Changing a picker: drop any list request in flight, clear the loaded rows and cursor, reset Show more, reload page 1.
  // An invalid From/To window sends no request and leaves the list as it was (criterion 14).
  function onFilterChange() {
    const invalid = windowInvalid();
    windowErr.hidden = !invalid;
    syncDownload(invalid);
    if (invalid) return;
    filters.role = roleSel.value;
    filters.status = statusSel.value;
    filters.from = fromInput.value;
    filters.to = toInput.value;
    if (listAc) listAc.abort();
    if (more) { more.abort(); more = null; }
    rows = [];
    next = "";
    extended = false;
    listState = "loading";
    paintList();
    loadFirst();
  }

  function onClear() {
    roleSel.value = "";
    statusSel.value = "";
    fromInput.value = "";
    toInput.value = "";
    onFilterChange();
  }

  function loadFirst() {
    const ac = (listAc = new AbortController());
    loadRunsPage("", undefined, ac.signal, filters).then(
      (page) => {
        if (ac.signal.aborted) return;
        rows = page.rows;
        next = page.next;
        listState = "ready";
        paintList();
      },
      () => {
        if (ac.signal.aborted) return;
        listState = "error";
        paintList();
      }
    );
  }

  // The list that could not load is asked for again, with the filters as they stand.
  function retryList() {
    if (listAc) listAc.abort();
    listState = "loading";
    paintList();
    loadFirst();
  }

  function showMore() {
    if (more || next === "") return;
    const ac = (more = new AbortController());
    loadRunsPage(next, undefined, ac.signal, filters).then(
      (page) => {
        if (ac.signal.aborted) return;
        more = null;
        extended = true;
        moreErr.hidden = true;
        const seen = new Set(rows.map((r) => r.id));
        rows = rows.concat(page.rows.filter((r) => !seen.has(r.id)));
        next = page.next;
        paintList();
      },
      () => {
        if (ac.signal.aborted) return;
        more = null;
        moreErr.hidden = false;
        paintList();
      }
    );
    paintList();
  }

  function paintDetail() {
    if (!openId) {
      pane.hidden = true;
      pane.replaceChildren();
      return;
    }
    const back = h("button", { type: "button", class: "runs-back", "data-testid": "runs-back", onClick: close }, "← Back");
    let content;
    if (detail.status === "loading") content = h("p", { class: "runs-muted", role: "status" }, "Loading run…");
    else if (detail.status === "error") content = h("p", { class: "runs-muted", role: "status", "data-testid": "runs-detail-error" }, UNAVAILABLE);
    else {
      const run = detail.run;
      const ins = detail.insight;
      const insight = h(
        "div",
        { class: "runs-insight", "data-testid": "runs-insight" },
        ins === undefined
          ? h("p", { class: "runs-muted", role: "status" }, "Loading what this run did…")
          : ins === null
            ? h("p", { class: "runs-muted", role: "status", "data-testid": "runs-insight-error" }, INSIGHT_UNAVAILABLE)
            : renderInsight(ins, { openRun: open, ui: detail.ui, context: detail.context, retryContext: () => retryContext(detail) })
      );
      content = [
        h(
          "div",
          { class: "runs-head", "data-testid": "runs-head" },
          h("h3", { class: "runs-head-name" }, ins ? titleOf(ins.run.role) : roleName(run.role)),
          statusChip(run.status, run.failure_reason),
          h("span", { class: "runs-head-usd", "data-testid": "runs-head-usd" }, (ins && runnerHeadTotal(ins)) || runUsd(run))
        ),
        approvalBlock(run, detail.approval, () => approve(detail)),
        // D#600 CX-9b: the near-limit banner, worked out from the context as last read; Dismiss hides it for this view only (the item's chip is not touched).
        detail.context ? contextBanner(detail.context, detail.ctxDismissed === true, () => { detail.ctxDismissed = true; repaintKeepFocus(); }) : null,
        ins ? headMeta(ins) : null,
        ...(ins ? runnerNotes(ins) : []),
        h("div", { class: "runs-links" }, exportLink(run.id)),
        ins ? headLinks(ins, { openPipeline: () => window.FULCWM && window.FULCWM.open("pipeline", { workItemId: ins.work_item.id }) }) : null,
        insight,
        detail.assistant ? detail.assistant.el : null,
        foldBox(
          detail.ui,
          "runs-eventlog",
          "Event log",
          true,
          detail.events.length === 0 ? h("p", { class: "runs-muted", "data-testid": "runs-no-events" }, "No events yet.") : null,
          h("ol", { class: "runs-events", "data-testid": "runs-events" }, eventItems(detail.events)),
          detail.capped ? h("p", { class: "runs-muted", "data-testid": "runs-capped" }, CAPPED) : null
        ),
      ];
    }
    const restoreAssistant = detail.assistant ? detail.assistant.hold() : null; // the panel is moved by this redraw: keep its focus, caret and scroll
    pane.replaceChildren(h("div", { class: "runs-detail-body" }, back, content));
    if (detail.status === "ready") guardToolName(pane);
    if (restoreAssistant) restoreAssistant();
    pane.hidden = false;
  }

  const stopStream = () => { if (stream) stream.close(); stream = null; };
  function repaintKeepFocus() {
    const a = document.activeElement;
    const had = pane.contains(a);
    const top = pane.scrollTop;
    const inAssistant = had && !!detail && !!detail.assistant && detail.assistant.el.contains(a); // paintDetail puts its focus back
    // A focused fold header (Run facts, Event log ...) stays focused across the redraw; anything else falls back to Back.
    const fold = had && a.tagName === "SUMMARY" && a.parentElement ? a.parentElement.dataset.testid : "";
    // A control inside the context panel (its Retry button, its loading line) hands focus to the panel's heading when the redraw replaces it, not to Back.
    const keep = had && a.dataset && a.dataset.keep ? a.dataset.keep : "";
    paintDetail();
    pane.scrollTop = top;
    if (!had || inAssistant) return;
    const again = fold ? pane.querySelector('[data-testid="' + fold + '"] > summary') : keep ? pane.querySelector('[data-keep-target="' + keep + '"]') : null;
    (again || pane.querySelector(".runs-back")).focus({ preventScroll: true });
  }
  const refresh = coalesce(() =>
    loadRunsPage("", undefined, liveAc.signal, filters).then((page) => {
      rows = mergeFirstPage(rows, page.rows);
      if (!extended) next = page.next;
      listState = "ready";
      paintList();
    }, () => {})
  );
  const unwatch = watchAccount({
    onStatus: (id) => loadRun(id, undefined, liveAc.signal).then((run) => {
      if (listState === "ready" && run && run.id === id) {
        const hadFocus = contentEl.contains(document.activeElement) && document.activeElement.dataset && document.activeElement.dataset.id === id;
        const wasListed = rows.some((r) => r.id === id);
        if (matchesFilters(run, filters)) {
          rows = upsertRow(rows, run, filters.from !== "" || filters.to !== "", next !== "");
          paintList();
        } else if (wasListed) {
          rows = rows.filter((r) => r.id !== id);
          paintList();
          if (hadFocus) roleSel.focus(); // the row that had focus is gone: hand focus to the Role picker, not the document
        }
      }
      // The open run changed (claimed, cancelled ...): its approval is read again from the fresh run.
      if (run && run.id === id && id === openId && detail && detail.status === "ready") {
        const wasLive = isLiveStatus(detail.run.status);
        detail.run = { ...detail.run, ...run };
        loadApproval(detail);
        if (wasLive && !isLiveStatus(detail.run.status)) loadContext(detail, id); // the ledger is written when the run ends
      }
    }, () => {}),
    onRefresh: refresh,
  });
  function paintEvents() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!detail || detail.status !== "ready") return;
      const ol = pane.querySelector('[data-testid="runs-events"]');
      if (ol && detail.events.length > 1) ol.replaceChildren(...eventItems(detail.events));
      else repaintKeepFocus();
    });
  }
  // What the run did so far, re-read while it runs (at most every 5 s) and once more when it ends.
  function loadInsight(mine, id) {
    const ac = detailAc;
    loadRunInsight(id, undefined, ac.signal).then(
      (body) => {
        if (ac.signal.aborted || detail !== mine) return;
        const next = readInsight(body);
        if (next === null && mine.insight) return; // a bad reply never wipes what is shown
        mine.insight = next;
        repaintKeepFocus();
      },
      () => {
        if (ac.signal.aborted || detail !== mine || mine.insight) return;
        mine.insight = null;
        repaintKeepFocus();
      }
    );
  }
  // D#600 CX-8: what the run loaded into its context. Read when the run opens and again when it ends (its ledger is written then);
  // undefined while it loads, null when it could not be read (the panel then offers Retry).
  // `quiet` is the re-read while the run goes on (its context grows): a failed or unreadable answer keeps what is showing, and an answer that changes nothing redraws nothing.
  function loadContext(mine, id, quiet = false) {
    const ac = detailAc;
    loadRunContext(id, undefined, ac.signal).then(
      (body) => {
        if (ac.signal.aborted || detail !== mine) return;
        // A re-read that was asked while the run went on and answers after it ended must not replace the end-of-run read (the answers can arrive in either order).
        if (quiet && !isLiveStatus(mine.run.status)) return;
        const next = readContext(body);
        if (quiet && (next === null || (mine.context && JSON.stringify(mine.context) === JSON.stringify(next)))) return;
        mine.context = next;
        repaintKeepFocus();
      },
      () => {
        if (ac.signal.aborted || detail !== mine || quiet) return;
        mine.context = null;
        repaintKeepFocus();
      }
    );
  }
  function retryContext(mine) {
    if (detail !== mine || !openId || mine.context === undefined) return;
    mine.context = undefined;
    repaintKeepFocus();
    loadContext(mine, openId);
  }
  // D#6 R2b-4b: whether the open run waits for a person, read once it is open and again when its status changes or after a click.
  function loadApproval(mine) {
    const ac = detailAc;
    loadRunApproval(mine.run, undefined, ac.signal).then((a) => {
      if (ac.signal.aborted || detail !== mine) return;
      mine.approval = { ...mine.approval, entry: a.entry, copy: a.copy || mine.approval.copy }; // the words, once read, stay for the click's outcome
      repaintKeepFocus();
    });
  }
  function approve(mine) {
    const ac = detailAc;
    if (detail !== mine || mine.approval.phase === "busy") return; // one click is one request
    mine.approval = { ...mine.approval, phase: "busy" };
    repaintKeepFocus();
    approveRunnerRun(mine.run.id, undefined, ac.signal).then(
      (phase) => {
        if (ac.signal.aborted || detail !== mine) return;
        mine.approval = { ...mine.approval, phase };
        loadApproval(mine);
      },
      () => {}
    );
  }
  function onLive(ev, mine) {
    if (detail !== mine || mine.events.length >= EVENT_CAP) return;
    mine.events.push(ev);
    if (mine.assistant) mine.assistant.pushRunEvent(ev); // the one run stream is shared: the panel opens none of its own
    if (mine.reinsight) mine.reinsight();
    paintEvents();
    if (!isTruncated(ev.payload)) return;
    loadRunEvent(openId, ev.seq, undefined, detailAc.signal).then((full) => {
      const i = full && detail === mine ? mine.events.findIndex((e) => e.seq === ev.seq) : -1;
      if (i >= 0) { mine.events[i] = full; paintEvents(); }
    }, () => {});
  }

  const dropAssistant = () => { if (detail && detail.assistant) detail.assistant.destroy(); };
  function open(id) {
    stopStream();
    dropAssistant();
    if (detail && detail.reinsight) detail.reinsight.cancel();
    if (detailAc) detailAc.abort();
    openId = id;
    detail = { status: "loading" };
    paintDetail();
    pane.querySelector(".runs-back").focus();
    const ac = (detailAc = new AbortController());
    loadRunDetail(id, undefined, ac.signal).then(
      (d) => {
        if (ac.signal.aborted) return;
        const mine = (detail = { status: "ready", run: d.run, events: d.events.slice(0, EVENT_CAP), capped: d.capped, insight: undefined, ui: {} });
        mine.approval = { entry: null, copy: null, phase: null };
        mine.context = undefined;
        if (isUuid(d.run.work_item_id) && surfaceOn("assistant")) { // D#893 PR-8b: no assistant panel for an account without the assistant
          mine.assistant = createAssistantPanel({ itemId: d.run.work_item_id, repoId: (signal) => loadWorkItemRepoId(d.run.work_item_id, undefined, signal) });
          mine.assistant.setRunEvents(mine.events);
        }
        mine.reinsight = coalesce(() => {
          loadInsight(mine, id);
          // D#600 CX-9b: while the run goes on its context figure moves, so it is read again with the insight (once the first read is in).
          if (isLiveStatus(mine.run.status) && mine.context !== undefined) loadContext(mine, id, true);
        }, 5000);
        mine.reinsight();
        loadContext(mine, id);
        loadApproval(mine);
        paintDetail();
        pane.querySelector(".runs-back").focus();
        if (isLiveStatus(d.run.status) && !d.capped) {
          const lastSeq = mine.events.reduce((m, e) => (e && e.seq > m ? e.seq : m), 0);
          stream = openRunStream(id, {
            lastSeq,
            onEvent: (ev) => onLive(ev, mine),
            onEnd: (st) => { stream = null; if (detail === mine && st) { mine.run = { ...mine.run, status: st }; repaintKeepFocus(); loadInsight(mine, id); loadContext(mine, id); } },
          });
        }
      },
      () => {
        if (ac.signal.aborted) return;
        detail = { status: "error" };
        paintDetail();
        pane.querySelector(".runs-back").focus();
      }
    );
  }

  function close() {
    const id = openId;
    stopStream();
    dropAssistant();
    if (detail && detail.reinsight) detail.reinsight.cancel();
    if (detailAc) detailAc.abort();
    detailAc = null;
    openId = detail = null;
    paintDetail();
    const el = id && list.querySelector('[data-id="' + id + '"]');
    if (el) el.focus();
  }

  paintList();
  loadFirst();
  // Another app (Pipeline's "What this run loaded") asks for one run by id. The argument is untrusted: only a UUID is used.
  const show = (arg) => { const id = launchRunId(arg); if (id) open(id); };
  show(launchArg);

  return {
    show,
    destroy() {
      stopStream();
      dropAssistant();
      unwatch();
      refresh.cancel();
      liveAc.abort();
      if (listAc) listAc.abort();
      if (more) more.abort();
      if (detailAc) detailAc.abort();
      contentEl.replaceChildren();
    },
  };
}

FULC.register({
  id: "runs",
  title: "Runs",
  icon: "▶",
  defaultSize: { w: 980, h: 600 },
  onOpen({ contentEl, launchArg }) {
    teardown();
    current = mountApp(contentEl, launchArg);
  },
  // Opened again from another app while it is already open: go to that run.
  onLaunch({ launchArg }) {
    if (current) current.show(launchArg);
  },
  onClose() {
    teardown();
  },
});
