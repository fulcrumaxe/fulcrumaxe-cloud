// apps/workspace/test/app-late-register.test.mjs
//
// FULCApps.register announces itself with one 'fulc:apps-changed' window event, but only once the desktop is up, and
// several registrations in the same frame share one event. The taskbar and the desktop rebuild on that event.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let events;
let frames;

beforeEach(async () => {
  events = [];
  frames = [];
  globalThis.window = {
    dispatchEvent: (e) => events.push(e.type),
    requestAnimationFrame: (fn) => frames.push(fn),
  };
  vi.resetModules();
  await import("../shell/core/app-registry.js");
});

afterEach(() => {
  delete globalThis.window;
});

const flush = () => frames.splice(0).forEach((f) => f());

describe("late app registration", () => {
  it("does nothing while boot has not reached the desktop", () => {
    window.currentStep = "COMMAND";
    window.FULCApps.register("a", { title: "A" });
    flush();
    expect(frames).toEqual([]);
    expect(events).toEqual([]);
  });

  it("announces once, on the next frame, after the desktop is up", () => {
    window.currentStep = "DESKTOP";
    window.FULCApps.register("a", { title: "A" });
    expect(events).toEqual([]);
    flush();
    expect(events).toEqual(["fulc:apps-changed"]);
  });

  it("shares one event between registrations in the same frame, then announces the next one again", () => {
    window.currentStep = "DESKTOP";
    window.FULCApps.register("a", { title: "A" });
    window.FULCApps.register("b", { title: "B" });
    window.FULCApps.register("c", { title: "C" });
    flush();
    expect(events).toEqual(["fulc:apps-changed"]);
    window.FULCApps.register("d", { title: "D" });
    flush();
    expect(events).toEqual(["fulc:apps-changed", "fulc:apps-changed"]);
  });
});
