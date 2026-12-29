// The Priority choice in the Pipeline item pane: its select, its save (PATCH /api/v1/work-items/{id}/priority), and its
// refusal sentences. Loaded with import() the first time an open item is in a waiting stage (pipeline-insight.js,
// `loadPriorityPanel`), so it costs nothing at boot -- apps/pipeline is already at the five-file boot ceiling
// (build/budget.mjs). Shown to every member; the server's own refusal (403 `forbidden` or `insufficient_role`) is what
// keeps a non-admin from changing it, not a client-side admin check.
import { h } from "../_lib/dom.js";
import { PRIORITIES } from "./pipeline-storage.js";

export const PRIORITY_LABELS = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
/** A missing or unknown priority string counts as normal -- the same rule the board's comparator (pipeline-storage.js) follows. */
const normalize = (p) => (typeof p === "string" && Object.hasOwn(PRIORITY_LABELS, p) ? p : "normal");

const FORBIDDEN_CODES = new Set(["forbidden", "insufficient_role"]);
export const PRIORITY_FORBIDDEN_SENTENCE = "Only an owner or an admin can change the priority.";
export const PRIORITY_NOT_SAVED_SENTENCE = "The priority wasn't saved. Try again.";

/**
 * Mounts the Priority choice for one work item into `host`. `call` is the API function (api.js's `api`, or a fake in
 * tests). `onSaved(id)` runs after a successful save (the caller re-reads that one item onto the board); `onRefusal()` runs
 * after any other failure (the caller re-reads the list, so the true order is shown -- a 403 draws no board change at all).
 * Both are awaited (a non-promise return settles at once) before the choice and select become usable again, so the save
 * and the list re-read have settled by the time a second press can go through.
 * Returns `{ show, destroy }`. `show(priority)` is what the server now says, after a change made elsewhere; while a save is
 * out it is held back and shown once the save has ended, so a choice being saved is never overwritten. The select and its error line are built once and only ever have their properties mutated, so a
 * redraw of whatever holds `host` never has to recreate them, and an in-flight save is never raced by a second one.
 */
export function mount(host, { call, itemId, priority, onSaved, onRefusal }) {
  let value = normalize(priority);
  let busy = false;
  let destroyed = false;
  let held = null; // what `show` was told while a save was out

  function put(next) {
    value = next;
    select.value = next;
  }

  const select = h(
    "select",
    { class: "pl-repo-picker", "data-testid": "pl-priority-select", "aria-label": "Priority", onChange: (e) => save(e.target.value) },
    ...PRIORITIES.map((p) => h("option", { value: p, selected: p === value }, PRIORITY_LABELS[p]))
  );
  select.value = value;
  const errEl = h("p", { class: "pl-error", role: "alert", "data-testid": "pl-priority-error" });
  const label = h("label", null, "Priority ", select);
  host.replaceChildren(h("div", { "data-testid": "pl-priority-panel" }, label, errEl));

  async function save(next) {
    if (busy || destroyed) return;
    const prev = value;
    busy = true;
    held = null;
    select.disabled = true;
    errEl.replaceChildren();
    try {
      const item = await call("PATCH", "/api/v1/work-items/" + encodeURIComponent(itemId) + "/priority", { priority: next });
      if (destroyed) return;
      put(normalize(item && item.priority !== undefined ? item.priority : next));
      if (onSaved) await onSaved(itemId);
    } catch (e) {
      if (destroyed) return;
      put(prev);
      if (e && FORBIDDEN_CODES.has(e.code)) {
        errEl.replaceChildren(h("span", { "data-testid": "pl-priority-error-text" }, PRIORITY_FORBIDDEN_SENTENCE));
      } else {
        errEl.replaceChildren(h("span", { "data-testid": "pl-priority-error-text" }, PRIORITY_NOT_SAVED_SENTENCE));
        if (onRefusal) await onRefusal();
      }
    }
    if (destroyed) return;
    busy = false;
    select.disabled = false;
    if (held !== null) put(held);
  }

  return {
    show(next) {
      if (busy) held = normalize(next);
      else put(normalize(next));
    },
    destroy() {
      destroyed = true;
      host.replaceChildren();
    },
  };
}
