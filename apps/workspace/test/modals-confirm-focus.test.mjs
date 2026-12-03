// apps/workspace/test/modals-confirm-focus.test.mjs
//
// FU-447: the shell's confirm dialog focuses YES by default, so a bare Enter confirms. A confirm that charges money asks for NO to be focused instead;
// every other confirm keeps its first control. The module is loaded against a minimal fake document.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function fakeElement(tag) {
  const el = {
    tag, id: "", className: "", textContent: "", children: [], onclick: null, focused: false, classList: { add() {}, remove() {} },
    appendChild(c) { el.children.push(c); return c; },
    replaceChildren(...c) { el.children = c; },
    addEventListener() {},
    focus() { el.focused = true; },
    querySelector(sel) {
      const wanted = sel.split(",").map((x) => x.trim());
      const walk = (n) => { for (const c of n.children) { if (wanted.includes(c.tag)) return c; const d = walk(c); if (d) return d; } return null; };
      return walk(el);
    },
  };
  return el;
}

describe("the shell confirm's default focus", () => {
  let win;
  beforeEach(async () => {
    vi.useFakeTimers();
    win = { addEventListener() {} };
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", { createElement: fakeElement, body: fakeElement("body"), getElementById: () => null, querySelector: () => null, addEventListener() {} });
    vi.resetModules();
    await import("../shell/core/modals.js");
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const open = (...args) => {
    const overlay = document.body.children[0];
    const promise = win.fulcConfirm(...args);
    vi.advanceTimersByTime(100);
    const buttons = [];
    const walk = (n) => { for (const c of n.children) { if (c.tag === "button") buttons.push(c); walk(c); } };
    walk(overlay);
    return { promise, yes: buttons.find((b) => b.id === "fulc-modal-yes"), no: buttons.find((b) => b.id === "fulc-modal-no") };
  };

  it("keeps YES first for an ordinary confirm", async () => {
    const d = open("Remove it?");
    expect(d.yes.focused).toBe(true);
    expect(d.no.focused).toBe(false);
    d.yes.onclick();
    expect(await d.promise).toBe(true);
  });

  it("focuses NO, not YES, when the confirm charges money", async () => {
    const d = open("Add an engine for $13 a month?", { focus: "no" });
    expect(d.no.focused).toBe(true);
    expect(d.yes.focused).toBe(false);
    d.no.onclick();
    expect(await d.promise).toBe(false);
  });
});
