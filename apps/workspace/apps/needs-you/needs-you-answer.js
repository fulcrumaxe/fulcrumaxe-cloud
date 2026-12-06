// The answer controls of an engine ask, shared by the Needs you app and the Team Console's ask cards, so the two draw the same choices from the same controller and cannot disagree.
// Every string is a text node (h() children); a server string never reaches the page as markup.
import { h } from "../_lib/dom.js";
import { ANSWER_WORDS, CHOICE_LABELS, answerable, choicesFor, lockReason, sentIsFinal, stateWords } from "./needs-you-model.js";

// EB-13b: the answer controls of an engine ask. An owner or admin sees Approve, Decline and (except for a decision) Defer, and an optional one-line note. They are never
// `disabled`: a locked or busy control is aria-disabled with its reason in view and named by aria-describedby, so it keeps focus and a second press is ignored. The note
// field keeps its text across redraws (the model holds it), and the count beside it is updated by the field's own input event, with no announcement per keystroke.
/**
 * `list` is the createNeedsYou controller the row belongs to. `readOnlyMember`: an owner or admin sees the controls as ever; anyone else sees the one sentence that says whose
 * answer it waits for, and no control at all (the Team Console's cards), where the Needs you list shows a member's decision asks locked.
 */
export function answerView(list, row, headId, { readOnlyMember = false } = {}) {
  if (!answerable(row)) return null;
  if (readOnlyMember && !list.state.isAdmin) return h("p", { class: "ny-sentence", "data-testid": "ny-readonly" }, ANSWER_WORDS.lockMember);
  // A decision ask is never hidden from a member: its controls are shown locked, with the reason beside them (the server still refuses a member with 403).
  const memberLock = !list.state.isAdmin && row.decisionId !== "";
  if (!list.state.isAdmin && !memberLock) return row.operateEnabled ? h("p", { class: "ny-sentence", "data-testid": "ny-waiting" }, ANSWER_WORDS.waitingAdmin) : null;
  const lock = memberLock ? ANSWER_WORDS.lockMember : lockReason(row);
  const sent = list.engineSent(row.id);
  const working = list.busyVerb(row.id) !== "";
  // An ask whose waiting answers could not be checked is locked like a closed one: a second answer might otherwise follow one the engine has not shown yet.
  const unchecked = sent === null && list.engineUnchecked(row.id);
  const still = lock !== "" || unchecked || working || (sent !== null && sentIsFinal(sent));
  const lockId = "ny-lock-" + row.id;
  const uncheckedId = "ny-unchecked-" + row.id;
  const noteId = "ny-note-" + row.id;
  const hintId = "ny-hint-" + row.id;
  const countId = "ny-count-" + row.id;
  const withNote = row.decisionId === "";
  const count = h("span", { id: countId, class: "ny-count", "data-testid": "ny-count" }, ANSWER_WORDS.count(list.noteOf(row.id).length));
  const field = withNote
    ? h(
        "div",
        { class: "ny-note-field" },
        h("label", { class: "ny-note-label", for: noteId }, ANSWER_WORDS.note),
        h("input", {
          id: noteId,
          type: "text",
          class: "ny-note",
          autocomplete: "off",
          value: list.noteOf(row.id),
          readonly: still,
          "aria-disabled": still ? "true" : "false",
          "aria-describedby": hintId + " " + countId,
          "data-act": "note",
          "data-testid": "ny-note-" + row.id,
          onInput: (ev) => {
            list.setNote(row.id, ev.target.value);
            count.textContent = ANSWER_WORDS.count(ev.target.value.length);
          },
        }),
        h("span", { id: hintId, class: "ny-muted" }, ANSWER_WORDS.noteHint),
        count
      )
    : null;
  const choiceBtn = (choice) =>
    h(
      "button",
      {
        type: "button",
        class: "ny-btn",
        "data-testid": "ny-choice-" + row.id + "-" + choice,
        "data-act": "choice-" + choice,
        "aria-disabled": still ? "true" : "false",
        "aria-label": CHOICE_LABELS[choice] + ": " + row.title,
        "aria-describedby": lock !== "" ? lockId : unchecked ? uncheckedId : null,
        onClick: () => {
          if (list.busyVerb(row.id) === "") list.answerEngine(row.id, choice);
        },
      },
      CHOICE_LABELS[choice]
    );
  const again = sent !== null && !sentIsFinal(sent);
  return h(
    "div",
    { class: "ny-answer", role: "group", "aria-labelledby": headId, "data-testid": "ny-answer" },
    lock !== "" ? h("p", { id: lockId, class: "ny-warn", "data-testid": "ny-lock" }, lock) : null,
    row.halted ? h("p", { class: "ny-muted", "data-testid": "ny-halted" }, ANSWER_WORDS.halted) : null,
    unchecked ? h("p", { id: uncheckedId, class: "ny-warn", "data-testid": "ny-unchecked" }, ANSWER_WORDS.cantCheck) : null,
    sent !== null ? h("p", { class: again ? "ny-warn" : "ny-sentence", "data-testid": "ny-sent", "data-state": sent.state }, stateWords(sent)) : null,
    // The note that was sent is shown back as text, in a quotation: a text node, never markup.
    sent !== null && sent.note !== "" ? h("p", { class: "ny-reason", "data-testid": "ny-note-sent" }, ANSWER_WORDS.noteSent + ": ", h("q", null, sent.note)) : null,
    field,
    h(
      "div",
      { class: "ny-actions" },
      choicesFor(row).map(choiceBtn),
      unchecked
        ? h("button", { type: "button", class: "ny-btn", "data-testid": "ny-recheck-" + row.id, "data-act": "recheck", "aria-disabled": working ? "true" : "false", "aria-label": ANSWER_WORDS.tryAgain + ": " + row.title, onClick: () => { if (list.busyVerb(row.id) === "") list.recheck(row.id); } }, ANSWER_WORDS.tryAgain)
        : null,
      again
        ? h("button", { type: "button", class: "ny-btn", "data-testid": "ny-again-" + row.id, "data-act": "again", "aria-disabled": still ? "true" : "false", "aria-label": ANSWER_WORDS.sendAgain + ": " + row.title, onClick: () => list.sendAgain(row.id) }, ANSWER_WORDS.sendAgain)
        : null
    )
  );
}
