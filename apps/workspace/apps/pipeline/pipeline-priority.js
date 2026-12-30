// The Priority choice and its Move up / Move down buttons in the Pipeline item pane: the select, both buttons, their
// save (PATCH /api/v1/work-items/{id}/priority) and their refusal sentences. Loaded with import() the first time an
// open item is in a waiting stage (pipeline-insight.js, `loadPriorityPanel`), so it costs nothing at boot -- apps/pipeline
// is already at the five-file boot ceiling (build/budget.mjs). Shown to every member; the server's own refusal (403
// `forbidden` or `insufficient_role`) is what keeps a non-admin from changing it, not a client-side admin check.
import { h } from "../_lib/dom.js";
import { sayLive } from "./pipeline-actions.js";
import { PRIORITIES } from "./pipeline-storage.js";

export const PRIORITY_LABELS = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
/** A missing or unknown priority string counts as normal -- the same rule the board's comparator (pipeline-storage.js) follows. */
const normalize = (p) => (typeof p === "string" && Object.hasOwn(PRIORITY_LABELS, p) ? p : "normal");

const FORBIDDEN_CODES = new Set(["forbidden", "insufficient_role"]);
export const PRIORITY_FORBIDDEN_SENTENCE = "Only an owner or an admin can change the priority.";
export const PRIORITY_NOT_SAVED_SENTENCE = "The priority wasn't saved. Try again.";
export const MOVE_UP_FIRST_SENTENCE = "This is already the first card of this priority in the column.";
export const MOVE_DOWN_LAST_SENTENCE = "This is already the last card of this priority in the column.";
export const MOVE_STALE_SENTENCE = "The list hasn't been read again since a change, so moving is off until it has.";
// D#1028: distinct from MOVE_STALE_SENTENCE, which would state the wrong reason -- a search filters the board, it
// does not make the order out of date.
export const MOVE_FILTERED_SENTENCE = "Moving is off while a search is on. Clear the search to move a card.";
const MOVE_ANNOUNCE ={ up: "Moved up. It swapped places with the card above.", down: "Moved down. It swapped places with the card below." };

/**
 * Mounts the Priority choice and the Move up / Move down buttons for one work item into `host`. `call` is the API
 * function (api.js's `api`, or a fake in tests). `prevId`/`nextId` are the ids of the cards directly above and below
 * the open item in its column, among the three waiting columns, or null at either end of its priority band
 * (pipeline-app.js reads them from the grouping `paint()` has already built -- never re-derived in here).
 *
 * `onSaved(id)` runs after a successful priority-only save (the caller re-reads that one item onto the board);
 * `onMoved()` runs after a successful move (the caller re-reads the whole list through the board's coalescing
 * trigger, since a move can change the order of a card other than this one); `onRefusal()` runs after any other
 * failure of either kind (the caller re-reads the list, so the true order is shown -- a 403 draws no board change at
 * all). All three are awaited (a non-promise return settles at once) before the choice and both buttons become
 * usable again, so the save and the list re-read have settled by the time a second press can go through. All three
 * also run when the pane was left while the request was out, so the board is never left showing the old order. While
 * the list has not been read again since a change (`stale`), both move buttons stay unavailable and say so.
 *
 * Move up sends the PATCH to this item with `move: { before: prevId }`. Move down sends it to `nextId` -- the card
 * below -- with `move: { before: itemId }`: moving the card below to in front of this one is the same swap, and is
 * the only shape the server's `before` supports. A refusal answering a Move down press still shows in this pane,
 * even though the request named the other card.
 *
 * Returns `{ show, setMoveTargets, destroy }`. `show(priority)` is what the server now says, after a change made
 * elsewhere; while a save is out it is held back and shown once the save has ended, so a choice being saved is never
 * overwritten. `setMoveTargets(prevId, nextId, stale, filtered)` updates which cards the buttons would swap with, as
 * the board reorders around the open item, and whether a board search (D#1028) holds both off with
 * MOVE_FILTERED_SENTENCE; it never rebuilds the buttons, so a held focus and an in-flight save are untouched.
 * Every element here is built once and only ever has its properties mutated, so a redraw of whatever holds `host`
 * never has to recreate them.
 */
export function mount(host, { call, itemId, priority, prevId = null, nextId = null, stale = false, filtered = false, onSaved, onMoved, onRefusal }) {
  let value = normalize(priority);
  let busy = false;
  let destroyed = false;
  let held = null; // what `show` was told while a save was out
  let curPrev = prevId;
  let curNext = nextId;
  let curStale = stale === true; // the list has not been read again since a change: the two ids above may be wrong
  let curFiltered = filtered === true; // the board is showing a search's matches: moving is off until it is cleared
  let refocusSelect = false;

  function put(next) {
    value = next;
    select.value = next;
  }

  // dom-insert-ok: `text` is always one of this file's own fixed sentences, or "".
  const setReason = (el, text) => el.replaceChildren(...(text ? [document.createTextNode(text)] : []));

  function syncMoveButtons() {
    const known = !busy && !curStale && !curFiltered;
    upBtn.setAttribute("aria-disabled", known && curPrev !== null ? "false" : "true");
    downBtn.setAttribute("aria-disabled", known && curNext !== null ? "false" : "true");
    setReason(upWhy, known && curPrev === null ? MOVE_UP_FIRST_SENTENCE : "");
    setReason(downWhy, known && curNext === null ? MOVE_DOWN_LAST_SENTENCE : "");
    setReason(staleWhy, !busy && curStale ? MOVE_STALE_SENTENCE : "");
    setReason(filteredWhy, !busy && !curStale && curFiltered ? MOVE_FILTERED_SENTENCE : "");
  }

  const select = h(
    "select",
    { class: "pl-repo-picker", "data-testid": "pl-priority-select", "aria-label": "Priority", onChange: (e) => save(e.target.value) },
    ...PRIORITIES.map((p) => h("option", { value: p, selected: p === value }, PRIORITY_LABELS[p]))
  );
  select.value = value;
  const errEl = h("p", { class: "pl-error", role: "alert", "data-testid": "pl-priority-error" });
  const liveEl = h("p", { class: "pl-sr", role: "status", "aria-live": "polite", "data-testid": "pl-priority-move-live" });
  const upWhyId = "pl-priority-move-up-why-" + itemId;
  const downWhyId = "pl-priority-move-down-why-" + itemId;
  const upWhy = h("p", { class: "pl-muted", id: upWhyId, "data-testid": "pl-priority-move-up-why" });
  const downWhy = h("p", { class: "pl-muted", id: downWhyId, "data-testid": "pl-priority-move-down-why" });
  const staleWhyId = "pl-priority-move-stale-" + itemId;
  const staleWhy = h("p", { class: "pl-muted", id: staleWhyId, role: "status", "data-testid": "pl-priority-move-stale" });
  const filteredWhyId = "pl-priority-move-filtered-" + itemId;
  const filteredWhy = h("p", { class: "pl-muted", id: filteredWhyId, role: "status", "data-testid": "pl-priority-move-filtered" });
  // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out (criterion 9: an
  // unavailable button still takes focus and states why, and pressing it changes nothing).
  const upBtn = h("button", { type: "button", class: "pl-act", "data-testid": "pl-priority-move-up", "aria-describedby": upWhyId + " " + staleWhyId + " " + filteredWhyId, onClick: () => move("up") }, "Move up");
  const downBtn = h("button", { type: "button", class: "pl-act", "data-testid": "pl-priority-move-down", "aria-describedby": downWhyId + " " + staleWhyId + " " + filteredWhyId, onClick: () => move("down") }, "Move down");
  syncMoveButtons();
  const label = h("label", null, "Priority ", select);
  // The reasons stand under both buttons, so the two buttons stay side by side.
  const moveGroup = h("div", { role: "group", "aria-label": "Move in the queue" }, h("div", { class: "pl-op-buttons" }, upBtn, downBtn), upWhy, downWhy, staleWhy, filteredWhy);
  host.replaceChildren(h("div", { "data-testid": "pl-priority-panel" }, label, moveGroup, errEl, liveEl));

  // The board is read again after a save or a refusal even when this pane has been left in the meantime (`destroyed`);
  // only the pane itself is then not drawn.
  async function settle(fail) {
    if (fail) {
      const forbidden = FORBIDDEN_CODES.has(fail.code);
      if (!destroyed) errEl.replaceChildren(h("span", { "data-testid": "pl-priority-error-text" }, forbidden ? PRIORITY_FORBIDDEN_SENTENCE : PRIORITY_NOT_SAVED_SENTENCE));
      if (!forbidden && onRefusal) await onRefusal();
    }
    if (destroyed) return;
    busy = false;
    select.disabled = false;
    syncMoveButtons();
    if (held !== null) put(held);
    // A disabled select loses the keyboard focus: give it back, unless the person has put it somewhere else meanwhile.
    if (refocusSelect && (!document.activeElement || document.activeElement === document.body)) select.focus({ preventScroll: true });
    refocusSelect = false;
  }

  async function save(next) {
    if (busy || destroyed) return;
    const prev = value;
    busy = true;
    held = null;
    refocusSelect = document.activeElement === select;
    select.disabled = true;
    syncMoveButtons();
    errEl.replaceChildren();
    try {
      const item = await call("PATCH", "/api/v1/work-items/" + encodeURIComponent(itemId) + "/priority", { priority: next });
      if (!destroyed) put(normalize(item && item.priority !== undefined ? item.priority : next));
      if (onSaved) await onSaved(itemId);
      await settle(null);
    } catch (e) {
      if (!destroyed) put(prev);
      await settle(e);
    }
  }

  async function move(direction) {
    if (busy || destroyed || curStale || curFiltered) return;
    const target = direction === "up" ? itemId : curNext;
    const before = direction === "up" ? curPrev : itemId;
    if (target === null || before === null) return;
    busy = true;
    held = null;
    select.disabled = true;
    syncMoveButtons();
    errEl.replaceChildren();
    try {
      await call("PATCH", "/api/v1/work-items/" + encodeURIComponent(target) + "/priority", { move: { before } });
      if (!destroyed) sayLive(liveEl, MOVE_ANNOUNCE[direction]);
      if (onMoved) await onMoved();
      await settle(null);
    } catch (e) {
      await settle(e);
    }
  }

  return {
    show(next) {
      if (busy) held = normalize(next);
      else put(normalize(next));
    },
    setMoveTargets(nextPrevId, nextNextId, nextStale = false, nextFiltered = false) {
      curPrev = nextPrevId ?? null;
      curNext = nextNextId ?? null;
      curStale = nextStale === true;
      curFiltered = nextFiltered === true;
      syncMoveButtons();
    },
    destroy() {
      destroyed = true;
      host.replaceChildren();
    },
  };
}
