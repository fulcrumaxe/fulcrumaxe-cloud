// A GitHub issue for a work item that has none, when a person asks for it (GET and POST /api/v1/work-items/{id}/github-issue). Nothing is posted until the
// person confirms the title and text in the dialog, and exactly those are sent. The dialog says who will be able to read the issue before the button works.
// Every sentence is chosen here, never taken from a server message. Whether the person may do this is the server's answer: a refused read shows nothing.

import { h } from "../_lib/dom.js";
import { api } from "../_lib/api.js";

const DONE = ["merged", "closed", "closed_unmerged"];
/** An item with no issue of its own: a planned part carries `parent_issue_number` (null or not) and gets none. */
export const mayLackIssue = (item) => !!item && item.issue_number === null && !("parent_issue_number" in item) && !DONE.includes(item.stage);

export const ISSUE_WORDS = {
  public: "This repository is public: anyone on the internet can read this issue once it is created.",
  private: "This repository is private: only people with access to it can read the issue.",
  unknown: "GitHub did not say whether this repository is public, so nothing can be posted now. Close this and try again.",
  exactly: "Exactly this title and text are posted.",
  mentions: "An @name or #number in them acts on GitHub under the app's name: people are notified and issues are linked.",
  waiting: "An issue was asked for and GitHub has not answered. Create it again: the first one is looked for. If none is found ten minutes after the first try, a new one is posted.",
};
export const ISSUE_REFUSALS = {
  issue_visibility_changed: "Who can see the repository is not what this box said. Read the line above again, then press Create issue.",
  issue_text_refused: "The text looks like it holds a password, key or token, and the repository is public. Take it out and press Create issue again.",
  github_refused: "GitHub refused to create the issue. Check that issues are turned on for the repository. The work item is unchanged.",
  github_unavailable: "GitHub did not answer. Nothing is posted twice: try again in a few minutes and the issue is looked for first.",
  issue_not_listed_yet: "GitHub may not show the first issue yet, so nothing was posted. Try again ten minutes after your first try.",
  issue_busy:"This issue is being created now. Wait a moment, then open this card again.",
  issue_not_offered: "This item can't get an issue of its own any more.",
};
const FAILED = "The issue could not be created. Try again.";

const path = (id) => "/api/v1/work-items/" + encodeURIComponent(id) + "/github-issue";

export function createIssuePanel({ call = api } = {}) {
  const el = h("div", { class: "pl-issue", "data-testid": "pl-issue", hidden: true });
  let id = null;
  let data = null;
  let dlg = null;
  let asked = null;

  // Closing an item leaves an issue we opened open: said in the Close box (pipeline-actions.js), which the button's own handler has opened by the time this
  // runs. Added from here so that the sentence costs nothing at boot; heard on the card's detail, which goes with the window.
  let heard = null;
  function sayItStays(e) {
    if (e.target.closest?.('[data-testid="pl-op-close"]') && data?.state === "open") document.getElementById("pl-op-dlg-d")?.append(h("p", null, "The GitHub issue stays open."));
  }

  function closeDialog(focus) {
    if (!dlg) return;
    dlg.close();
    dlg.remove();
    dlg = null;
    if (focus) el.querySelector("button")?.focus();
  }

  function draw() {
    const made = data && (data.state === "open" || data.state === "closed") && Number.isInteger(data.number) && typeof data.url === "string" && data.url.startsWith("https://github.com/");
    const can = data && (data.state === "offered" || data.state === "posting");
    el.hidden = !(made || can);
    el.replaceChildren(
      ...(made ? [h("p", null, h("a", { href: data.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-issue-link" }, "GitHub issue #" + data.number + (data.state === "closed" ? " (closed)" : "")))] : []),
      ...(can
        ? [
            ...(data.state === "posting" ? [h("p", { class: "pl-muted", "data-testid": "pl-issue-waiting" }, ISSUE_WORDS.waiting)] : []),
            h("button", { type: "button", class: "pl-act", "data-testid": "pl-issue-create", onClick: openDialog }, "Create GitHub issue"),
          ]
        : [])
    );
  }

  async function read(forId) {
    let next = null;
    try {
      next = await call("GET", path(forId));
    } catch {
      next = null; // not allowed, or not there: no button
    }
    if (forId !== id) return false;
    data = next;
    draw();
    return true;
  }

  function openDialog() {
    if (dlg || !data) return;
    const forId = id;
    let sending = false;
    const title = h("input", { type: "text", id: "pl-issue-title", class: "pl-note-box",maxlength: "256", "data-testid": "pl-issue-title-box", onInput: () => gate() });
    title.value = typeof data.title === "string" ? data.title : "";
    title.style.minHeight = "0"; // the note box's height is for the text below; set here, not in the stylesheet every boot loads
    const body = h("textarea", { id: "pl-issue-body", class: "pl-note-box", rows: "6", maxlength: "60000", "data-testid": "pl-issue-body-box" });
    const seen = h("p", { "data-testid": "pl-issue-visibility" });
    const err = h("p", { class: "pl-dialog-error", role: "alert", "data-testid": "pl-issue-error" });
    const confirm = h("button", { type: "button", class: "pl-act", "data-testid": "pl-issue-confirm", onClick: send }, "Create issue");
    const dismiss = h("button", { type: "button", class: "pl-act", "data-testid": "pl-issue-cancel", onClick: () => !sending && closeDialog(true) }, "Cancel");

    const known = () => typeof data?.public === "boolean";
    function gate() {
      seen.textContent = !known() ? ISSUE_WORDS.unknown : data.public ? ISSUE_WORDS.public : ISSUE_WORDS.private;
      // aria-disabled, not disabled: a disabled button drops keyboard focus while the request is out.
      confirm.setAttribute("aria-disabled", sending || !known() || title.value.trim() === "" ? "true" : "false");
      title.readOnly = body.readOnly = sending;
    }

    async function send() {
      if (confirm.getAttribute("aria-disabled") === "true") return;
      sending = true;
      err.textContent = "";
      gate();
      try {
        const out = await call("POST", path(forId), { title: title.value.trim(), body: body.value, public: data.public });
        if (forId !== id) return;
        data = out;
        closeDialog(false);
        draw();
        el.querySelector("a")?.focus();
      } catch (e) {
        if (forId !== id) return;
        const code = e && typeof e.code === "string" ? e.code : "";
        // What the server knows now decides the line above the button and whether there is still a button at all.
        if (code !== "issue_text_refused") await read(forId);
        if (forId !== id || !dlg) return;
        sending = false;
        err.textContent = Object.prototype.hasOwnProperty.call(ISSUE_REFUSALS, code) ? ISSUE_REFUSALS[code] : FAILED;
        gate();
      }
    }

    dlg = h(
      "dialog",
      { class: "pl-dialog", "data-testid": "pl-issue-dialog", "aria-labelledby": "pl-issue-dlg-h", onCancel: (e) => (e.preventDefault(), !sending && closeDialog(true)) },
      h(
        "div",
        { class: "pl-dialog-body" },
        h("h2", { class: "pl-dialog-title", id: "pl-issue-dlg-h" }, "Create a GitHub issue"),
        seen,
        h("label", { for: "pl-issue-title", class: "pl-muted" }, "Title"),
        title,
        h("label", { for: "pl-issue-body", class: "pl-muted" }, "Text (optional)"),
        body,
        h("p", { class: "pl-muted" }, ISSUE_WORDS.exactly),
        h("p", { class: "pl-muted", "data-testid": "pl-issue-mentions" }, ISSUE_WORDS.mentions),
        err,
        h("div", { class: "pl-dialog-actions" }, dismiss, confirm)
      )
    );
    gate();
    document.body.appendChild(dlg);
    dlg.showModal();
    title.focus();
  }

  return {
    el,
    reset(next = null) {
      closeDialog(false);
      id = next;
      data = null;
      asked = null;
      draw();
    },
    /** The card was closed: a read that brought nothing is made again when it is opened again. */
    closed() {
      if (!data) asked = null;
    },
    /** Called on every paint of the detail: the read is made once per card, and again when the item's stage moves. */
    show(item) {
      if (!item) return;
      if (item.id !== id) this.reset(item.id);
      const detail = el.closest?.(".pl-detail");
      if (detail && detail !== heard) (heard = detail).addEventListener("click", sayItStays);
      const key = mayLackIssue(item) ? "ask:" + item.stage : "no";
      // Stage moves do not change an issue already made.
      if (key === asked || (data && (data.state === "open" || data.state === "closed"))) return;
      asked = key;
      if (key === "no") {
        data = null;
        draw();
        return;
      }
      void read(id);
    },
  };
}

/** Fills the detail's slot for `item`. Every repaint of the detail keeps the slot, so an open box and its text stay; the panel starts again only for another item. */
export function show(slot, item) {
  // Not where the window has closed while this module was still loading.
  if (!item) return slot.issuePanel?.closed();
  if (!slot.isConnected) return;
  const panel = (slot.issuePanel ??= createIssuePanel());
  // dom-insert-ok: createIssuePanel always returns a panel with its el set
  if (!slot.firstChild) slot.replaceChildren(panel.el);
  panel.show(item);
}
