// The Console's pinned asks: the open asks of the repo the Team app is showing, as cards at the top of the Console tab. This is the Needs you app's own data path, not a copy of it:
// the cards are rows of createNeedsYou (needs-you-model.js) narrowed to one repo, answered through the same controller (the existing commands and decision-answer routes) and drawn by the
// same answerView (needs-you-answer.js), so the two screens read the same routes and cannot disagree. Lazily imported by team-console.js with import(); not a boot file.
//  - Rules, as in team-console.js: every string is a text node (h() children); a repo name sits in a <bdi>; nothing the engine wrote reaches the page but through the model's closed words.
//  - Reads follow notices (the live stream's refresh, the decision events, `engine.changed` for this repo), never a timer: the model's refresh timer is replaced by one that does nothing.
//  - An owner or admin sees Approve, Decline and Defer (a decision ask: Approve and Decline) with the cleaned note; anyone else sees the card and one sentence, with no control.
import { h } from "../_lib/dom.js";
import { ASK_SUMMARY_LABEL, ENGINE_CHANGED, WORDS, createNeedsYou, engineWords } from "../needs-you/needs-you-model.js";
import { answerView } from "../needs-you/needs-you-answer.js";

export const AWORDS = {
  heading: "Needs you", loading: "Reading the open asks", failed: "The open asks could not be read.", none: "Nothing is waiting for you in this repository.",
  count: (n) => (n === 1 ? "1 open ask" : n + " open asks"),
};
const noTimer = () => null;
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Draws the asks into `host`. `deps` are the Team app's own hooks (signal, subscribe, listen, hidden, visibility), the same ones the Console takes. */
export function mountAsks(host, { signal, subscribe, listen, hidden = () => false, visibility, call } = {}) {
  let list = null, repoId = "", offs = [];
  const status = h("p", { class: "tm-muted", role: "status", "data-testid": "tc-asks-status" });
  const said = h("p", { class: "tc-sr", role: "status", "aria-live": "polite", "data-testid": "tc-asks-said" });
  const body = h("div", { class: "tc-asks-body" });
  const heading = h("h3", { class: "tm-sub", id: "tc-asks-h" }, AWORDS.heading);
  const section = h("section", { class: "tm-panel tc-asks", "aria-labelledby": "tc-asks-h", "data-testid": "tc-asks" }, heading, status, said, body);
  section.hidden = true;
  host.replaceChildren(section);

  function card(row, i) {
    const w = engineWords(row, Date.now()), headId = "tc-ask-h-" + i;
    return h("li", { class: "tm-item tc-ask ny-row", "data-testid": "tc-ask", "data-kind": "engine", "data-id": row.id },
      h("p", { class: "ny-sentence", id: headId, "data-testid": "tc-ask-sentence" }, h("bdi", null, row.sentence)),
      row.summary ? h("p", { class: "ny-summary", "data-testid": "tc-ask-summary" }, ASK_SUMMARY_LABEL + " \u201c", h("bdi", null, row.summary), "\u201d") : null,
      h("p", { class: "ny-means", "data-testid": "tc-ask-means" }, row.means),
      row.links.length ? h("p", { class: "ny-refs", "data-testid": "tc-ask-refs" }, row.links.map((l) => h("a", { class: "ny-link", href: l.href, target: "_blank", rel: "noopener noreferrer", "aria-describedby": headId }, l.text, h("span", { class: "tc-sr" }, " (opens in a new tab)")))) : null,
      h("p", { class: "tm-muted", "data-testid": "tc-ask-age" }, w.raised + (w.stale ? ". " + w.stale : "") + (w.machine ? ". " + w.machine : "")),
      answerView(list, row, headId, { readOnlyMember: true }));
  }

  function paint() {
    if (!list) { section.hidden = true; return; }
    const s = list.state;
    section.hidden = false;
    const rows = s.rows.filter((r) => r.kind === "engine" && r.repoId === repoId);
    status.textContent = s.status === "loading" ? AWORDS.loading : s.status === "error" ? AWORDS.failed : typeof s.error === "string" && s.error !== "" ? s.error : s.engineFailed ? WORDS.engineError + "." : "";
    status.hidden = status.textContent === "";
    heading.textContent = s.status === "ready" ? AWORDS.heading + " (" + AWORDS.count(rows.length) + ")" : AWORDS.heading;
    if (s.announce !== "") { said.textContent = s.announce; }
    const focus = s.focusAct;
    // A refresh while a note is being typed redraws the card: the held control (ask id + data-act) and the caret are read first and put back after, as the Needs you app does.
    const held = body.ownerDocument.activeElement;
    const heldRow = held && body.contains(held) && held.closest ? held.closest("[data-id]") : null;
    const heldKey = heldRow ? [heldRow.getAttribute("data-id"), held.getAttribute("data-act") || ""] : null;
    const caret = held && held.tagName === "INPUT" && typeof held.selectionStart === "number" ? [held.selectionStart, held.selectionEnd] : null;
    body.replaceChildren(s.status !== "ready" ? "" : rows.length ? h("ul", { class: "tm-list", role: "list", "data-testid": "tc-ask-list" }, rows.map(card)) : h("p", { class: "tm-muted", "data-testid": "tc-asks-empty" }, AWORDS.none));
    if (focus) {
      const el = [...body.querySelectorAll("[data-act]")].find((e) => e.getAttribute("data-act") === focus.act && e.closest("[data-id]")?.getAttribute("data-id") === focus.id);
      if (el) el.focus();
    } else if (heldKey && heldKey[1]) {
      const again = [...body.querySelectorAll("[data-act]")].find((e) => e.getAttribute("data-act") === heldKey[1] && e.closest("[data-id]")?.getAttribute("data-id") === heldKey[0]);
      if (again) {
        again.focus();
        if (caret && again.tagName === "INPUT") again.setSelectionRange(caret[0], caret[1]);
      }
    }
    list.clearAnnounce();
  }

  function stop() {
    offs.forEach((off) => off()); offs = [];
    if (list) list.stop();
    list = null; repoId = "";
  }
  /** The repo the Console is showing; "" when it is not shown (the controller stops: nothing listens, nothing reads). */
  function show(id) {
    if (id === repoId && list) return;
    stop();
    if (id === "") { paint(); return; }
    repoId = id;
    let mine = null;
    list = mine = createNeedsYou({ call, signal, engineRepo: id, onChange: () => { if (list === mine) paint(); } });
    // Notices only: a notice for another repo is not ours, and a hidden page reads when it is shown again.
    const own = (type, fn) => listen(type, (dto) => { if (hidden()) return; if (type === ENGINE_CHANGED) { const r = dto && isObj(dto.data) ? dto.data.repo_id : undefined; if (r !== undefined && String(r) !== id) return; } fn(dto); });
    mine.start({ subscribe: typeof subscribe === "function" ? (fn) => subscribe(() => { if (!hidden()) fn(); }) : undefined, listen: typeof listen === "function" ? own : undefined, setTimer: noTimer, clearTimer: noTimer, hidden });
    offs = [typeof visibility === "function" ? visibility(() => { if (!hidden() && list === mine) mine.load(); }) : () => {}];
    paint();
    mine.load();
  }
  return { show, destroy: () => { stop(); host.replaceChildren(); } };
}
