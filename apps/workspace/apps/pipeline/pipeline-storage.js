// D#37 WS-F1a: the Pipeline board's data side. Read-only: it lists work items
// and repos, groups them into columns by stage, and keeps them current from the
// live client's events. No DOM in here, so it is unit-tested with fakes.
import { api } from "../_lib/api.js";

/** Board columns, left to right. `Done` holds three stages; the card says which. */
export const COLUMNS = [
  { id: "triaged", label: "Triaged", stages: ["triaged"] },
  { id: "discussing", label: "Discussing", stages: ["discussing"] },
  { id: "spec_ready", label: "Spec ready", stages: ["spec_ready"] },
  { id: "in_progress", label: "In progress", stages: ["in_progress"] },
  { id: "pr_opened", label: "PR opened", stages: ["pr_opened"] },
  { id: "changes_requested", label: "Changes requested", stages: ["changes_requested"] },
  { id: "review_passed", label: "Review passed", stages: ["review_passed"] },
  { id: "needs_human", label: "Needs a person", stages: ["needs_human"] },
  { id: "done", label: "Done", stages: ["merged", "closed_unmerged", "closed"] },
];

/** What a stage is called on a card and in its detail history (all 11 stages). */
export const STAGE_LABELS = {
  triaged: "Triaged",
  discussing: "Discussing",
  spec_ready: "Spec ready",
  in_progress: "In progress",
  pr_opened: "PR opened",
  changes_requested: "Changes requested",
  review_passed: "Review passed",
  needs_human: "Needs a person",
  merged: "Merged",
  closed_unmerged: "Closed without merging",
  closed: "Closed",
};

// The verdict line comes from the stage alone; the timeline is never read for it.
const VERDICTS = {
  changes_requested: "Review asked for changes",
  review_passed: "Review passed",
  needs_human: "Needs a person",
};

export const REVIEWER_LABELS = {
  code: "Code review",
  security: "Security review",
  acceptance: "Acceptance review",
};

/** What an item's kind is called, in plain words (the work item kinds, and the two a webhook row carries). */
export const KIND_LABELS = {
  feature: "Feature",
  critical: "Critical change",
  small: "Small change",
  bug: "Bug",
  doc: "Documentation",
  process: "Process",
  review: "Review",
  other: "Other",
  issue: "Issue",
  discussion: "Discussion",
};
/** Never empty and never null: a kind this build does not know is just "Work item". */
export const kindLabel = (kind) => (typeof kind === "string" && Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : "Work item");

const TITLE_SHOWN = 160; // the server cuts to 120; this is only a bound on what a wrong reply can put on a card

/**
 * Control characters, the line/paragraph separators, zero-width and bidi marks, and the byte-order mark. The same rule as
 * the server's (packages/core/src/work-items/title.ts); the app cannot import that file, so test/pipeline-storage.test.mjs
 * checks the two agree on every code point.
 */
const isInvisible = (c) =>
  c <= 0x1f ||
  (c >= 0x7f && c <= 0x9f) ||
  c === 0x2028 ||
  c === 0x2029 ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069) ||
  c === 0xfeff;

/** The title as one clean line, or null: control characters become spaces, whitespace collapses, and a very long one is cut. */
export function cleanTitle(raw) {
  if (typeof raw !== "string") return null;
  let flat = "";
  for (const ch of raw) {
    const c = ch.codePointAt(0);
    flat += isInvisible(c) ? " " : ch;
  }
  flat = flat.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  const pts = Array.from(flat);
  return pts.length > TITLE_SHOWN ? pts.slice(0, TITLE_SHOWN).join("").trimEnd() : flat;
}

/**
 * What a card and the detail header say about an item: the repo's full name when the repo is known (`repo`, else
 * null), "#N" (else ""), and a one-line `title`. With no title yet the title is the kind in plain words plus the
 * number ("Bug #595"), so a card is never blank. All three are plain strings for the DOM builder to set as text.
 */
export function itemHeading(item, repos) {
  const repo = repos && typeof item.repo_id === "string" ? repos.get(item.repo_id) || null : null;
  // "#12" is always a GitHub issue. An item that goes by its discussion's number says so in words, so the two are never mistaken.
  const number = Number.isInteger(item.issue_number) ? "#" + item.issue_number : Number.isInteger(item.discussion_number) ? "discussion " + item.discussion_number : "";
  const kind = kindLabel(item.kind);
  const title = cleanTitle(item.title) || (number ? kind + " " + number : kind);
  return { repo, number, title, kind };
}

/**
 * D#1028: the board's "Find a work item" field (pipeline-app.js) splits typed text into whitespace-separated terms;
 * empty or whitespace-only text is no search at all. The same split the server's own `q` reading will use.
 */
export function parseSearchTerms(text) {
  if (typeof text !== "string") return [];
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** A term matches a number only when, after an optional leading "#", it is all digits and equals the item's whole issue_number: "102" does not match #1023. */
export function termMatchesNumber(term, issueNumber) {
  if (!Number.isInteger(issueNumber)) return false;
  const digits = term.startsWith("#") ? term.slice(1) : term;
  return digits !== "" && /^[0-9]+$/.test(digits) && Number(digits) === issueNumber;
}

/** The lowercased title (the one a card shows) and the whole issue number a term is tested against. */
export function buildSearchHaystack(item) {
  return { title: (cleanTitle(item.title) || "").toLowerCase(), number: Number.isInteger(item.issue_number) ? item.issue_number : null };
}

/** True when every term matches the item's title (a case-insensitive substring, a part of a word enough) or its number. */
export function itemMatchesSearch(haystack, terms) {
  return terms.every((term) => haystack.title.includes(term.toLowerCase()) || termMatchesNumber(term, haystack.number));
}

/**
 * A per-item haystack cache, keyed by id: `haystackFor` rebuilds only when the item at that id is a different object
 * than the one it last built from, which board.getState().items already guarantees stays the same reference across
 * a list read that left that item unchanged (D#1028, see loadList's own `have && stamp(have) > stamp(row)` above).
 * A keystroke that re-filters the board therefore never rebuilds a haystack it already has.
 */
export function createSearchIndex() {
  const cache = new Map(); // id -> { item, haystack }
  return {
    haystackFor(item) {
      const prev = cache.get(item.id);
      if (prev && prev.item === item) return prev.haystack;
      const haystack = buildSearchHaystack(item);
      cache.set(item.id, { item, haystack });
      return haystack;
    },
    /** Drops cached entries for ids the board no longer holds, so a long session does not grow the cache forever. */
    prune(liveIds) {
      for (const id of [...cache.keys()]) if (!liveIds.has(id)) cache.delete(id);
    },
  };
}

const COLUMN_OF = new Map(COLUMNS.flatMap((c) => c.stages.map((s) => [s, c.id])));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAGES = 40;

export const isUuid = (v) => typeof v === "string" && UUID.test(v);
/** A stage this build does not know maps to no column. */
export const columnOf = (stage) => COLUMN_OF.get(stage) || null;
export const verdictFor = (stage) => VERDICTS[stage] || null;

/** The priorities in pick order, urgent first; the server's WORK_ITEM_PRIORITIES (packages/core/src/work-items/read.ts). */
export const PRIORITIES = ["urgent", "high", "normal", "low"];
const NORMAL_INDEX = PRIORITIES.indexOf("normal");
/** A missing or unknown priority string counts as normal. Exported so the item pane's move buttons (pipeline-app.js) can
 * tell whether the card above or below it is in the same priority band, without re-deriving the sorted list. */
export const priorityIndex = (p) => {
  const i = PRIORITIES.indexOf(p);
  return i === -1 ? NORMAL_INDEX : i;
};
/** The three columns a priority and a queue position mean anything in; the other six are read-only history. Column id and stage are the same string for these three, so the item pane's Priority control (pipeline-priority.js) also keys off this set. */
export const WAITING_COLUMNS = new Set(["triaged", "discussing", "spec_ready"]);

/**
 * The order a waiting column shows its cards in: priority ascending, then `queue_rank` ascending
 * with null last, then `created_at` ascending, then `id` ascending -- mirrors the server's
 * compareQueueOrder (packages/core/src/work-items/queueOrder.ts), which the app cannot import
 * (D#37 WS-F1a: no @fx/core dependency). `priority` arrives as a string; a missing or unknown one
 * counts as "normal". An unparseable `created_at` counts as 0.
 */
export function compareBoardOrder(a, b) {
  const byPriority = priorityIndex(a.priority) - priorityIndex(b.priority);
  if (byPriority !== 0) return byPriority;
  const ar = a.queue_rank;
  const br = b.queue_rank;
  if (ar === null || br === null) {
    if (ar !== br) return ar === null ? 1 : -1;
  } else if (ar !== br) {
    return ar < br ? -1 : 1;
  }
  const at = Date.parse(a.created_at) || 0;
  const bt = Date.parse(b.created_at) || 0;
  if (at !== bt) return at - bt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The ISO instant to show as "Closed <when>", or null when there is none to show: the guard that matters is
 * catching a missing or unparseable instant here, before `timeNode(null, true)` would render it as "Jan 1, 1970".
 */
export function closedStamp(item) {
  if (item.stage !== "closed") return null;
  const raw = item.closed_at;
  if (typeof raw !== "string" || raw === "" || Number.isNaN(Date.parse(raw))) return null;
  return raw;
}

/**
 * Items grouped by column id. The three waiting columns (Triaged, Discussing, Spec ready) are
 * ordered by `compareBoardOrder` -- the queue order a priority change or a move affects; the other
 * six, Done included, stay newest update first. Unknown stages are left out.
 */
export function groupByColumn(items) {
  const out = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));
  for (const item of items) {
    const col = columnOf(item.stage);
    if (col) out[col].push(item);
  }
  const at = (i) => Date.parse(i.updated_at) || 0;
  for (const col of COLUMNS) {
    const list = out[col.id];
    if (WAITING_COLUMNS.has(col.id)) list.sort(compareBoardOrder);
    else list.sort((a, b) => at(b) - at(a) || (a.id < b.id ? -1 : 1));
  }
  return out;
}

/**
 * GET a list route and follow next_cursor to the end. `params` (D#1028), when given, is sent alongside the
 * cursor on every page -- e.g. `{ q, limit }` for the board search's description read -- so a search carries
 * over paging rather than only on the first page.
 */
export async function getAllPages(path, get = api, signal, params) {
  const rows = [];
  let cursor = null;
  const extra = params
    ? Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join("&")
    : "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const parts = [cursor ? "cursor=" + encodeURIComponent(cursor) : null, extra || null].filter(Boolean);
    const url = parts.length ? path + "?" + parts.join("&") : path;
    const body = await get("GET", url, undefined, signal);
    if (body && Array.isArray(body.data)) rows.push(...body.data);
    const next = body && typeof body.next_cursor === "string" ? body.next_cursor : null;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return rows;
}

/**
 * D#1028 description-match: the board search's description half. One GET /api/v1/work-items?q=<text>&limit=200
 * (through getAllPages, so a match set over 200 items still pages to the end, capped by its own MAX_PAGES); only
 * the ids are kept, since the client already holds every item's own data from the board's own list read.
 * pipeline-app.js debounces the call and sequences its answers; this is just the read.
 */
export async function searchItemDescriptions(text, { get = api, signal } = {}) {
  const rows = await getAllPages("/api/v1/work-items", get, signal, { q: text, limit: 200 });
  return new Set(rows.filter((r) => r && typeof r.id === "string").map((r) => r.id));
}

/**
 * The repositories read, kept apart from the screen so a read that never answers cannot leave a picker on "Loading".
 * status: "idle" | "loading" | "ready" | "failed". `ask()` starts a read when none is running or answered (it also
 * retries after a failure; `ask({ force: true })` reads again even after an answer); a read that gives no answer within `timeoutMs` counts as failed, and a late answer
 * still replaces that failure. Nothing is reported after `destroy()`.
 *
 * INBOX-PICKER-HANG-2: the deadline above is a timer, and a timer can be lost (a throttled or frozen page, a window parked and brought back) while the read behind it
 * never settles. A loader that trusted only its timer would stay "loading" for good, and the "a read is already running" guard would turn every later `ask()`
 * into a no-op, so the picker would say "Loading repositories…" with no request in flight. The guard therefore also reads the clock: a read that has been running
 * for `timeoutMs` or more is over, whether or not its timer fired, and the next `ask()` starts a fresh one.
 */
export function createRepoLoader({ read, onChange, timeoutMs = 20000, setT = setTimeout, clearT = clearTimeout, now = Date.now }) {
  let state = { status: "idle", rows: [] };
  let startedAt = 0;
  let seq = 0;
  let timer = null;
  let dead = false;
  function settle(mine, next) {
    if (dead || mine !== seq || state.status === "ready") return;
    if (timer !== null) clearT(timer);
    timer = null;
    state = next;
    onChange(state);
  }
  function ask({ force = false } = {}) {
    if (dead || (state.status === "ready" && !force)) return;
    // A read still inside its deadline is left to finish; one past it is stale (its timer was lost) and is replaced.
    if (state.status === "loading" && now() - startedAt < timeoutMs) return;
    if (timer !== null) clearT(timer);
    const mine = ++seq;
    startedAt = now();
    state = { status: "loading", rows: [] };
    timer = setT(() => settle(mine, { status: "failed", rows: [] }), timeoutMs);
    Promise.resolve()
      .then(read)
      .then(
        (rows) => settle(mine, { status: "ready", rows: Array.isArray(rows) ? rows : [] }),
        () => settle(mine, { status: "failed", rows: [] })
      );
    onChange(state);
  }
  function destroy() {
    dead = true;
    if (timer !== null) clearT(timer);
    timer = null;
  }
  return { ask, destroy, state: () => state };
}

export const loadTimeline = (id, get = api, signal) => get("GET", "/api/v1/work-items/" + id + "/timeline", undefined, signal);

/**
 * The stages at which an item is mid-pipeline: something is about to move it (an agent, a webhook, the merge gate, a
 * person's click), so the board keeps re-reading while one is on it. Done and Needs a person are resting places.
 */
export const ACTIVE_STAGES = new Set(["triaged", "discussing", "spec_ready", "in_progress", "pr_opened", "changes_requested", "review_passed"]);
/** How often the board re-reads itself while any item is in an active stage (the fallback for a stage change no live event announced). */
export const POLL_MS = 20000;

/** True when the two lists hold the same rows (compared by value, in any order). */
export function sameItems(a, b) {
  if (a.size !== b.size) return false;
  for (const [id, row] of b) {
    const have = a.get(id);
    if (!have || JSON.stringify(have) !== JSON.stringify(row)) return false;
  }
  return true;
}

const validItem = (i) => i && typeof i === "object" && isUuid(i.id) && typeof i.stage === "string";
const stamp = (i) => Date.parse(i && i.updated_at) || 0;

/**
 * The board model. `getState()` returns the current state, which is replaced
 * (never mutated) on every change and handed to `onChange`. Timers are the
 * global ones, so a test drives them with a fake clock.
 */
export function createBoard({ get = api, onChange = () => {}, coalesceMs = 1000, pollMs = POLL_MS, hidden = () => typeof document !== "undefined" && document.hidden } = {}) {
  const ac = new AbortController();
  const disposers = [];
  const inflight = new Map(); // work item id -> { again }
  let destroyed = false;
  let listSeq = 0;
  let cooling = false;
  let pending = false;
  let pendingRepos = false;
  let cooldown = null;
  let pollTimer = null;
  let polling = false;
  let state = { status: "loading", items: new Map(), repos: new Map() };

  const set = (patch) => {
    if (destroyed) return;
    state = { ...state, ...patch };
    onChange(state);
  };

  // After a move the order on the board is out of date until a list read that started after it has been applied
  // (`state.orderStale`): a read that failed, was overtaken or was already on its way does not count.
  let freshFrom = 0;
  function markOrderStale() {
    freshFrom = listSeq + 1;
    set({ orderStale: true });
  }

  // `quiet` is the poll's read: an answer that is the same as what is showing changes nothing and redraws nothing, so a
  // scrolled column, an open card and the focus stay where they are.
  async function loadList(quiet = false) {
    const seq = ++listSeq;
    try {
      const rows = await getAllPages("/api/v1/work-items", get, ac.signal);
      if (destroyed || seq !== listSeq) return;
      const items = new Map();
      for (const row of rows) {
        if (!validItem(row)) continue;
        const have = state.items.get(row.id);
        items.set(row.id, have && stamp(have) > stamp(row) ? have : row);
      }
      const caughtUp = state.orderStale && seq >= freshFrom;
      if (quiet && !caughtUp && state.status === "ready" && sameItems(state.items, items)) return;
      set({ status: "ready", items, ...(caughtUp ? { orderStale: false } : {}) });
    } catch {
      // A failed re-load keeps the board that is already showing.
      if (!destroyed && seq === listSeq && state.status !== "ready") set({ status: "error" });
    }
  }

  // Repos only label the cards: a failure leaves the labels as they were.
  async function loadRepos() {
    try {
      const rows = await getAllPages("/api/v1/repos", get, ac.signal);
      if (destroyed) return;
      const repos = new Map();
      // The label is the repo's full name (owner/name). `product` is the App's label ("team"), which names no repo; a repo with no full name is left out.
      for (const r of rows) if (r && typeof r.id === "string" && typeof r.full_name === "string" && r.full_name !== "") repos.set(r.id, r.full_name);
      set({ repos });
    } catch {
      /* cards fall back to #<issue_number> */
    }
  }

  const load = () => Promise.all([loadList(), loadRepos()]);

  async function applyItem(id) {
    if (destroyed || !isUuid(id)) return;
    const rec = inflight.get(id);
    if (rec) {
      rec.again = true;
      return;
    }
    const mine = { again: false };
    inflight.set(id, mine);
    try {
      do {
        mine.again = false;
        try {
          const item = await get("GET", "/api/v1/work-items/" + id, undefined, ac.signal);
          if (destroyed) return;
          if (validItem(item)) {
            const have = state.items.get(item.id);
            if (!have || stamp(item) >= stamp(have)) set({ items: new Map(state.items).set(item.id, item) });
          }
        } catch (e) {
          if (destroyed) return;
          if (e && e.status === 404 && state.items.has(id)) {
            const items = new Map(state.items);
            items.delete(id);
            set({ items });
          }
        }
      } while (mine.again && !destroyed);
    } finally {
      inflight.delete(id);
    }
  }

  // One list load now and at most one more when the cooldown ends, however many triggers arrive. `waiters` are the
  // promises `trigger()` handed back to callers whose call landed inside a cooling window: they settle once the one
  // load their call is folded into has itself settled (D#1023: a move's caller waits on this before it unlocks).
  let waiters = [];
  function settle(p) {
    const mine = waiters;
    waiters = [];
    return p.finally(() => mine.forEach((r) => r()));
  }
  function run(withRepos) {
    cooling = true;
    const p = loadList();
    if (withRepos) loadRepos();
    cooldown = setTimeout(() => {
      cooling = false;
      if (pending) {
        const again = pendingRepos;
        pending = pendingRepos = false;
        settle(run(again));
      }
    }, coalesceMs);
    return p;
  }
  function trigger(withRepos) {
    if (destroyed) return Promise.resolve();
    if (cooling) {
      pending = true;
      pendingRepos = pendingRepos || withRepos;
      return new Promise((resolve) => waiters.push(resolve));
    }
    return settle(run(withRepos));
  }

  /**
   * The fallback for a lost live connection (and for a stage change nothing announced): while any item is in an active
   * stage, the list is read again every pollMs, and the board is redrawn only when the answer differs. Skipped while the
   * page is hidden or the last read is still going. The events stay the fast path; this only catches what they miss.
   */
  async function poll() {
    if (destroyed || polling || hidden()) return;
    // An out-of-date order is read again here too, so a failed read after a move is retried on a board with nothing active.
    if (!state.orderStale && ![...state.items.values()].some((i) => ACTIVE_STAGES.has(i.stage))) return;
    polling = true;
    try {
      await loadList(true);
    } finally {
      polling = false;
    }
  }

  function connectLive({ on, onRefresh }) {
    if (pollTimer === null) pollTimer = setInterval(poll, pollMs);
    const onItem = (dto) => {
      const id = dto && dto.data && dto.data.workItemId;
      if (isUuid(id)) applyItem(id);
    };
    // The event's own `stage` is never trusted: the item is read again and placed by what comes back.
    disposers.push(on("pr.opened", onItem), on("work_item.needs_human", onItem), on("work_item.stage_changed", onItem));
    disposers.push(on("run.status_changed", () => trigger(false)));
    disposers.push(onRefresh(() => trigger(true)));
  }

  function destroy() {
    destroyed = true;
    clearTimeout(cooldown);
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    ac.abort();
    while (disposers.length) disposers.pop()();
    // A trigger() call folded into a cooldown this destroy cuts short would otherwise wait forever for a run that
    // will now never start.
    const stuck = waiters;
    waiters = [];
    stuck.forEach((r) => r());
  }

  // D#1023: `trigger` is the board's own coalescing re-read (used internally for a live refresh and a missed event) --
  // exposed so a successful move can ask for the same one-load-per-cooldown re-read instead of a direct loadList() per
  // press. Returns a promise that settles once the load this call folds into has answered.
  return { getState: () => state, load, poll, applyItem, connectLive, destroy, trigger, markOrderStale };
}
