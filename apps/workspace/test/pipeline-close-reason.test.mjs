// apps/workspace/test/pipeline-close-reason.test.mjs
//
// D#1013: Close takes an optional reason, kept with the closing (who, when, the text). This file covers the logic
// (no DOM): the dialog's counter, confirmClose's handling of the reason (trim, the 500-code-point limit, no body for
// an empty box), and the pure helpers that turn the activity read's `closings` into the detail's "Closed by ..." line
// and the History row's reason. The dialog itself (the note box, the counter tied by aria-describedby, the detail
// line, the History row) is covered by the Playwright spec (e2e/pipeline-operator.spec.ts, the same file that covers
// the rest of the Close dialog), which needs a real DOM and a real <dialog>.
import { describe, expect, it, vi } from "vitest";
import { CLOSE_DIALOG, CLOSE_REASON_MAX, closeCounterText, closedByText, closingAt, closingReasonAt, createOperator, latestClosing } from "../apps/pipeline/pipeline-actions.js";

const ID = "22222222-2222-4222-8222-222222222222";
const OTHER = "99999999-9999-4999-8999-999999999999";
const ITEM = { id: ID, stage: "needs_human", provenance: "internal", repo_id: OTHER, issue_number: 7, kind: "feature" };

function fakeCall(reply = { work_item_id: ID, stage: "closed" }) {
  const log = [];
  const call = vi.fn(async (...args) => {
    log.push(args);
    if (reply instanceof Error) throw reply;
    return reply;
  });
  call.log = log;
  return call;
}
const posts = (call) => call.log.filter((a) => a[0] === "POST");
const make = (call) => createOperator({ call, sleep: async () => {}, onChange: () => {}, onDone: () => {} });

describe("CLOSE_DIALOG asks for a reason, like Request changes", () => {
  it("labels the box \"Why? (optional)\" and keeps its two buttons' words", () => {
    expect(CLOSE_DIALOG.label).toBe("Why? (optional)");
    expect(CLOSE_DIALOG.confirm).toBe("Yes, close it");
    expect(CLOSE_DIALOG.dismiss).toBe("Keep it open");
  });
});

describe("closeCounterText: the dialog's plain counter line, in code points", () => {
  it("counts down to the limit", () => {
    expect(closeCounterText(0)).toBe("500 characters left");
    expect(closeCounterText(499)).toBe("1 character left");
    expect(closeCounterText(CLOSE_REASON_MAX)).toBe("0 characters left");
  });
  it("counts up past the limit", () => {
    expect(closeCounterText(CLOSE_REASON_MAX + 1)).toBe("1 character too many");
    expect(closeCounterText(600)).toBe("100 characters too many");
  });
});

describe("confirmClose for close: the reason, checked before anything is sent", () => {
  it("Send: one POST whose body is the trimmed reason and nothing else", async () => {
    const call = fakeCall();
    const op = make(call);
    await op.press(ITEM, "close");
    await op.confirmClose(ITEM, "  Duplicate of an older item  ");
    expect(posts(call)).toEqual([["POST", "/api/v1/work-items/" + ID + "/close", { reason: "Duplicate of an older item" }]]);
    expect(op.state).toMatchObject({ phase: "started", confirm: false });
  });

  it("an empty or whitespace-only box sends no body at all", async () => {
    const call = fakeCall();
    const op = make(call);
    await op.press(ITEM, "close");
    await op.confirmClose(ITEM, "   ");
    expect(posts(call)).toEqual([["POST", "/api/v1/work-items/" + ID + "/close", undefined]]);
  });

  it("no reason at all (note is undefined) sends no body either", async () => {
    const call = fakeCall();
    const op = make(call);
    await op.press(ITEM, "close");
    await op.confirmClose(ITEM);
    expect(posts(call)).toEqual([["POST", "/api/v1/work-items/" + ID + "/close", undefined]]);
  });

  it("exactly 500 code points is sent as the reason", async () => {
    const call = fakeCall();
    const op = make(call);
    const text = "a".repeat(CLOSE_REASON_MAX);
    await op.press(ITEM, "close");
    await op.confirmClose(ITEM, text);
    expect(posts(call)).toEqual([["POST", "/api/v1/work-items/" + ID + "/close", { reason: text }]]);
  });

  it("501 code points: nothing is sent and the dialog's state does not change (the confirm button's own aria-disabled already stops a click; a direct call does nothing too)", async () => {
    const call = fakeCall();
    const op = make(call);
    await op.press(ITEM, "close");
    const before = op.state;
    await op.confirmClose(ITEM, "a".repeat(CLOSE_REASON_MAX + 1));
    expect(call).not.toHaveBeenCalled();
    expect(op.state).toBe(before);
  });
});

describe("the activity read's closings, turned into the detail line and the History row's reason", () => {
  it("latestClosing: the last of the list (newest last), or null with none", () => {
    expect(latestClosing(null)).toBeNull();
    expect(latestClosing({})).toBeNull();
    expect(latestClosing({ closings: [] })).toBeNull();
    const a = { mine: false, name: "Ada", reason: "First", at: "2026-10-01T00:00:00.000Z" };
    const b = { mine: true, name: null, reason: null, at: "2026-10-02T00:00:00.000Z" };
    expect(latestClosing({ closings: [a, b] })).toBe(b);
  });

  it("closingAt: the closing whose transition `at` matches, or null -- not every move to closed writes one, so the newest in the list is not always the item's current closing", () => {
    const a = { mine: false, name: "Ada", reason: "First", at: "2026-10-01T00:00:00.000Z" };
    const b = { mine: true, name: null, reason: "Second", at: "2026-10-02T00:00:00.000Z" };
    expect(closingAt(null, "2026-10-01T00:00:00.000Z")).toBeNull();
    expect(closingAt({ closings: [a, b] }, "2026-10-01T00:00:00.000Z")).toBe(a);
    expect(closingAt({ closings: [a, b] }, "2026-10-02T00:00:00.000Z")).toBe(b);
    // A newer closed time with no matching closing (a superseded request, a withdrawn approval): no stale match.
    expect(closingAt({ closings: [a, b] }, "2026-10-03T00:00:00.000Z")).toBeNull();
  });

  it("closedByText: you, a named member, or a former member; null with no closing", () => {
    expect(closedByText(null)).toBeNull();
    expect(closedByText({ mine: true, name: null })).toBe("Closed by you");
    expect(closedByText({ mine: true, name: "Ada" })).toBe("Closed by you"); // mine wins: a caller's own display name is never shown instead
    expect(closedByText({ mine: false, name: "Ada" })).toBe("Closed by Ada");
    expect(closedByText({ mine: false, name: null })).toBe("Closed by a former member");
    expect(closedByText({ mine: false, name: "" })).toBe("Closed by a former member");
  });

  it("closingReasonAt: the reason of the closing whose transition `at` matches; null for no match, no reason, or a malformed read", () => {
    const data = { closings: [{ mine: true, name: null, reason: "Duplicate", at: "2026-10-03T10:30:00.000Z" }, { mine: false, name: "Ada", reason: null, at: "2026-10-05T00:00:00.000Z" }] };
    expect(closingReasonAt(data, "2026-10-03T10:30:00.000Z")).toBe("Duplicate");
    expect(closingReasonAt(data, "2026-10-05T00:00:00.000Z")).toBeNull(); // that closing has no reason
    expect(closingReasonAt(data, "2026-10-09T00:00:00.000Z")).toBeNull(); // no closing at that instant
    expect(closingReasonAt(null, "2026-10-03T10:30:00.000Z")).toBeNull();
    expect(closingReasonAt({ closings: "nope" }, "x")).toBeNull();
  });
});
