// D#37 WS-F2a: the Runs app's data side. Read-only: it lists runs, loads one
// run and pages its events (JSON mode). WS-F2b adds the live helpers at the end. No DOM in here, so it is unit-tested
// with a fake get().
import { getItem as storageGetItem, setItem as storageSetItem } from "../../core/storage-ns.js";
import { on, onRefresh } from "../../core/cloud-live.js";
import { api } from "../_lib/api.js";

export const LIST_LIMIT = 50;
export const EVENT_PAGE = 200; // the API's maximum page
export const EVENT_CAP = 2000;
const MAX_PAGES = 30; // a hard stop on top of the cap: 2,000 events is 10 full pages

/** What a run status is called on a chip. An unknown status shows as its own (filtered) text. */
export const STATUS_LABELS = {
  pending: "Waiting",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  timed_out: "Timed out",
  killed_spend: "Stopped at the spend limit",
  refused_spend: "Not started",
  cancelled: "Cancelled",
};

export const isUuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** D#37 (issue #828): the Status picker's options, in `STATUS_LABELS`' own order. */
export const STATUS_OPTIONS = Object.keys(STATUS_LABELS);

/**
 * Reads the JSON blob under the account-namespaced key `runs:filters` and returns `{role, status, from, to}`,
 * defaulting any field to "" when the stored value is missing, malformed, not valid JSON, not a string,
 * or (for role/status) no longer in `roleOptions`/`STATUS_OPTIONS`, or (for from/to) not a plain YYYY-MM-DD string.
 */
export function loadFilters(roleOptions, get = storageGetItem) {
  const defaults = { role: "", status: "", from: "", to: "" };
  const stored = get("runs:filters");
  if (!stored || typeof stored !== "string") return defaults;
  try {
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const role = typeof parsed.role === "string" && roleOptions.includes(parsed.role) ? parsed.role : "";
    const status = typeof parsed.status === "string" && STATUS_OPTIONS.includes(parsed.status) ? parsed.status : "";
    const from = typeof parsed.from === "string" && /^\d{4}-\d\d-\d\d$/.test(parsed.from) ? parsed.from : "";
    const to = typeof parsed.to === "string" && /^\d{4}-\d\d-\d\d$/.test(parsed.to) ? parsed.to : "";
    return { role, status, from, to };
  } catch (e) {
    return defaults;
  }
}

/**
 * Writes the four fields as one JSON object under the account-namespaced key `runs:filters`,
 * swallowing any storage failure (storage-ns.js's setItem already never throws).
 */
export function saveFilters(filters, set = storageSetItem) {
  try {
    set("runs:filters", JSON.stringify({ role: filters.role || "", status: filters.status || "", from: filters.from || "", to: filters.to || "" }));
  } catch (e) {
    // storage failure swallowed
  }
}

/**
 * A `from` or `to` bound (a bare `YYYY-MM-DD` from the date picker, or any Date-parseable text) as epoch ms, matching the server's own
 * `resolveRunsWindow`: `from` is the start of that UTC day, a bare `to` is the start of the day AFTER it (the window stays half-open).
 * undefined for an empty or unparseable value.
 */
function windowBoundMs(raw, isTo) {
  if (!raw) return undefined;
  const bare = /^\d{4}-\d\d-\d\d$/.test(raw);
  const ms = Date.parse(bare ? raw + "T00:00:00.000Z" : raw);
  if (Number.isNaN(ms)) return undefined;
  return bare && isTo ? ms + 86400000 : ms;
}

/** True when a run's created_at falls in the half-open [from, to) window; an unparseable created_at never matches a set bound. */
function inWindow(run, from, to) {
  const created = typeof run?.created_at === "string" ? Date.parse(run.created_at) : NaN;
  if (Number.isNaN(created)) return false;
  const fromMs = windowBoundMs(from, false);
  const toMs = windowBoundMs(to, true);
  if (fromMs !== undefined && created < fromMs) return false;
  if (toMs !== undefined && created >= toMs) return false;
  return true;
}

/** True when a filter is empty, or matches the run's own (string) value exactly; false when the filter is set but the run's field is missing or not a string. The `from` and `to` window (criterion 16) keeps a run only when its created_at falls inside it. */
export function matchesFilters(run, filters) {
  const role = (filters && filters.role) || "";
  const status = (filters && filters.status) || "";
  const from = (filters && filters.from) || "";
  const to = (filters && filters.to) || "";
  if (role && (typeof run?.role !== "string" || run.role !== role)) return false;
  if (status && (typeof run?.status !== "string" || run.status !== status)) return false;
  if ((from || to) && !inWindow(run, from, to)) return false;
  return true;
}

/** `GET /api/v1/runs/export`'s URL for the role/status/from/to on screen (criterion 15); no `download=` -- the server names the file. */
export function exportRunsUrl(filters) {
  const role = (filters && filters.role) || "";
  const status = (filters && filters.status) || "";
  const from = (filters && filters.from) || "";
  const to = (filters && filters.to) || "";
  const params = [
    role && "role=" + encodeURIComponent(role),
    status && "status=" + encodeURIComponent(status),
    from && "from=" + encodeURIComponent(from),
    to && "to=" + encodeURIComponent(to),
  ].filter(Boolean);
  return "/api/v1/runs/export" + (params.length ? "?" + params.join("&") : "");
}

/** "$1.25", or an em dash when the run has no cost yet. Small amounts keep 4 places so they don't read as free. */
export function formatUsd(usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return "—";
  return "$" + (usd !== 0 && Math.abs(usd) < 0.01 ? usd.toFixed(4) : usd.toFixed(2));
}

/** One page of runs. `cursor` is the previous page's next_cursor, or empty for the first page. `filters.role`, `filters.status`, `filters.from` and `filters.to` are sent only when chosen (empty means All/unbounded). */
export async function loadRunsPage(cursor, get = api, signal, filters = {}) {
  const role = (filters && filters.role) || "";
  const status = (filters && filters.status) || "";
  const from = (filters && filters.from) || "";
  const to = (filters && filters.to) || "";
  const url = "/api/v1/runs?limit=" + LIST_LIMIT
    + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")
    + (role ? "&role=" + encodeURIComponent(role) : "")
    + (status ? "&status=" + encodeURIComponent(status) : "")
    + (from ? "&from=" + encodeURIComponent(from) : "")
    + (to ? "&to=" + encodeURIComponent(to) : "");
  const body = await get("GET", url, undefined, signal);
  const rows = body && Array.isArray(body.data) ? body.data.filter((r) => r && isUuid(r.id)).slice(0, LIST_LIMIT) : [];
  const next = body && typeof body.next_cursor === "string" && body.next_cursor !== "" && body.next_cursor !== cursor ? body.next_cursor : "";
  return { rows, next };
}

/**
 * Page a run's events from the start (Accept: application/json), following
 * next_cursor, up to EVENT_CAP. The JSON cursor is always resumable (an empty
 * page echoes its position), so the loop ends on an empty or short page, an
 * empty or repeated cursor, or the cap. `capped` is true only when at least
 * one more event exists past the cap.
 */
export async function loadRunEvents(id, get = api, signal) {
  const base = "/api/v1/runs/" + encodeURIComponent(id) + "/events?limit=";
  const events = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    if (signal?.aborted) throw new Error("aborted");
    const want = Math.min(EVENT_PAGE, EVENT_CAP - events.length);
    const body = await get("GET", base + want + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), undefined, signal);
    const rows = body && Array.isArray(body.data) ? body.data : [];
    events.push(...rows);
    const next = body && typeof body.next_cursor === "string" ? body.next_cursor : "";
    const more = rows.length === want && next !== "" && next !== cursor;
    if (!more) return { events, capped: false };
    cursor = next;
    if (events.length >= EVENT_CAP) break;
  }
  // The cap is reached: one probe row says whether the window really cuts something off.
  const probe = await get("GET", base + "1&cursor=" + encodeURIComponent(cursor), undefined, signal);
  return { events, capped: !!(probe && Array.isArray(probe.data) && probe.data.length > 0) };
}

/** One GET for the run and the paged events. Rejects if either fails (the detail shows one message). */
export async function loadRunDetail(id, get = api, signal) {
  const stop = new AbortController();
  signal?.addEventListener("abort", () => stop.abort());
  const runRead = get("GET", "/api/v1/runs/" + encodeURIComponent(id), undefined, stop.signal).catch((e) => {
    stop.abort();
    throw e;
  });
  const [run, ev] = await Promise.all([runRead, loadRunEvents(id, get, stop.signal)]);
  if (!run || typeof run !== "object") throw new Error("empty run");
  return { run, events: ev.events, capped: ev.capped };
}

// ── live (D#37 WS-F2b) ──────────────────────────────────────────────────────
/** Only these statuses open a stream (a terminal or unknown one does not). */
export const isLiveStatus = (s) => s === "pending" || s === "running";

/** The marker the server sends in place of an over-cap event. */
export const isTruncated = (p) => p !== null && typeof p === "object" && !Array.isArray(p) && p.truncated === true && Number.isFinite(p.original_bytes) && Object.keys(p).length === 2;

/** One event by seq, whole (JSON mode, one row after seq-1); null when it isn't there. */
export async function loadRunEvent(id, seq, get = api, signal) {
  const body = await get("GET", "/api/v1/runs/" + encodeURIComponent(id) + "/events?after_seq=" + (seq - 1) + "&limit=1", undefined, signal);
  const ev = body && Array.isArray(body.data) ? body.data[0] : null;
  return ev && ev.seq === seq ? ev : null;
}

/** What one run did, cost and shows (D#483 P5), raw: the detail validates it. Rejects on any failure. */
export const loadRunInsight = (id, get = api, signal) => get("GET", "/api/v1/runs/" + encodeURIComponent(id) + "/insight", undefined, signal);

/** What one run loaded into its context (D#600 CX-8), raw: the panel validates it. Rejects on any failure. */
export const loadRunContext = (id, get = api, signal) => get("GET", "/api/v1/runs/" + encodeURIComponent(id) + "/context", undefined, signal);

/** One run for a list row. */
export const loadRun = (id, get = api, signal) => get("GET", "/api/v1/runs/" + encodeURIComponent(id), undefined, signal);

/** Descending (created_at, id), the same order the server's own window-aware query keeps. */
function cmpRunDesc(a, b) {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

/**
 * A changed run replaces its row in place. With no window (criterion 17's unchanged case) an absent run goes on top. With a window set
 * (`hasWindow`), an absent run is inserted at its (created_at, id) descending position among the loaded rows, and is dropped rather than
 * inserted when it would sort after the last loaded row while `hasNext` is true: it belongs to a page not yet loaded.
 */
export function upsertRow(rows, run, hasWindow = false, hasNext = false) {
  if (rows.some((r) => r.id === run.id)) return rows.map((r) => (r.id === run.id ? run : r));
  if (!hasWindow) return [run, ...rows];
  const idx = rows.findIndex((r) => cmpRunDesc(run, r) < 0);
  if (idx !== -1) return [...rows.slice(0, idx), run, ...rows.slice(idx)];
  return hasNext && rows.length > 0 ? rows : [...rows, run];
}

/** A fresh first page on top; rows loaded by Show more stay below it. */
export const mergeFirstPage = (rows, fresh) => fresh.concat(rows.filter((r) => !fresh.some((f) => f.id === r.id)));

/** Run fn now, and once more at the window's end if asked again: 5 calls in 1 s make 2 runs. */
export function coalesce(fn, ms = 1000) {
  let timer = null, again = false;
  const run = () => { fn(); timer = setTimeout(() => { timer = null; if (again) { again = false; run(); } }, ms); };
  const trigger = () => (timer ? void (again = true) : run());
  trigger.cancel = () => { clearTimeout(timer); timer = null; again = false; };
  return trigger;
}

/** Account stream: a status change for a valid run id, and a refresh. Returns one unsubscribe. */
export function watchAccount({ onStatus, onRefresh: refresh }, live = { on, onRefresh }) {
  const offs = [live.on("run.status_changed", (dto) => { const id = dto && dto.data && dto.data.runId; if (isUuid(id)) onStatus(id); }), live.onRefresh(refresh)];
  return () => offs.forEach((off) => off());
}

// ── run approval (D#6 R2b-4b) ───────────────────────────────────────────────
// A run on a teammate's subscription runner can wait for that person to approve it. The server decides which runs wait (the repo's
// runner-run setting and the plan holder's consent); this only reads the answer for the open run. The words are the `copy` of
// GET /api/runners, never typed here. A name is put into a sentence without being parsed, and an empty name is never shown.
const APPROVAL_COPY = ["approval", "approvalMine", "approvalButton", "approvalDone", "approvalRefused", "approvalAuto"];
const named = (p) => (p && typeof p.name === "string" && p.name.trim() !== "" ? p.name.trim() : "");
const autoName = (run) => (run && run.approval === "auto" ? named(run.approved_by) : "");

/** What the open run's approval needs: `entry` while it waits for a person (else null), `copy` once it has a use (else null). Never rejects. */
export async function loadRunApproval(run, get = api, signal) {
  let entry = null;
  let copy = null;
  try {
    if (run.status === "pending") {
      const body = await get("GET", "/api/runners/approvals", undefined, signal);
      const e = body && Array.isArray(body.approvals) ? body.approvals.find((a) => a && a.run_id === run.id) : null;
      if (e) entry = { canApprove: e.can_approve === true, names: (Array.isArray(e.approvers) ? e.approvers : []).map(named).filter(Boolean) };
    }
    if (entry || autoName(run)) {
      const c = (await get("GET", "/api/runners", undefined, signal))?.copy;
      if (c && typeof c === "object" && APPROVAL_COPY.every((k) => typeof c[k] === "string" && c[k] !== "")) copy = c;
    }
  } catch {
    /* the run shows without the approval line; the next read tries again */
  }
  return { entry, copy };
}

/** POST the approval. Resolves "done", "refused" (403 or 409: this person can no longer approve it) or "failed". */
export async function approveRunnerRun(runId, get = api, signal) {
  try {
    await get("POST", "/api/runners/runs/" + encodeURIComponent(runId) + "/approve", undefined, signal);
    return "done";
  } catch (e) {
    if (e && e.name === "AbortError") throw e;
    return e && (e.status === 403 || e.status === 409) ? "refused" : "failed";
  }
}

/** The one line about a run's approval, or "": the wait (yours, or the people who can approve), else the automatic approval. */
export function approvalLine(run, state) {
  const { entry, copy } = state;
  if (!copy) return "";
  if (entry) return entry.canApprove ? copy.approvalMine : entry.names.length ? copy.approval.replace("{person}", () => entry.names.join(" or ")) : "";
  const who = autoName(run);
  return who ? copy.approvalAuto.replace("{person}", () => who) : "";
}

/** D#605 FL-9: the run a launch argument ({ runId }) names, lowercased, or "" for no argument or anything that is not a UUID. The argument is untrusted. */
export function launchRunId(arg) {
  const id = arg && typeof arg === "object" && typeof arg.runId === "string" ? arg.runId : "";
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : "";
}

/** D#597 CC-6a-2: the repository of a run's work item, for the assistant panel (a conversation starts on a repository). Throws when the item has none. */
export async function loadWorkItemRepoId(id, get = api, signal) {
  const item = await get("GET", "/api/v1/work-items/" + encodeURIComponent(id), undefined, signal);
  if (!item || !isUuid(item.repo_id)) throw new Error("no repository");
  return item.repo_id;
}
