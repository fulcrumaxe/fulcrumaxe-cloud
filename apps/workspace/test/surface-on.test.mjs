// apps/workspace/test/surface-on.test.mjs
//
// D#893 PR-8b: surfaceOn() (apps/_lib/dom.js) is the one question the four in-app sections ask: does this account have a product area. Anything but a clear yes is a no,
// so an unread, failed or missing answer never shows a hosted part. The vitest environment is node, so `window` is stood in.
import { afterEach, describe, expect, it } from "vitest";
import { surfaceOn } from "../apps/_lib/dom.js";

const savedWindow = globalThis.window;
afterEach(() => {
  if (savedWindow === undefined) delete globalThis.window;
  else globalThis.window = savedWindow;
});

/** The same rules as the reader in shell/core/entitlements.js, over the map an answer carried. */
function reader(map) {
  const s = {
    _flags: null,
    on(key) { return key === "engine" ? true : !!this._flags && this._flags[key] === true; },
    _apply(m) { this._flags = m && typeof m === "object" ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === true])) : null; },
  };
  s._apply(map);
  return s;
}

describe("surfaceOn", () => {
  it("is off when the shell has no surfaces reader at all", () => {
    delete globalThis.window;
    expect(surfaceOn("pipeline")).toBe(false);
    globalThis.window = {};
    expect(surfaceOn("hosted_plans")).toBe(false);
  });

  it("follows the map the server sent", () => {
    globalThis.window = { FULCSurfaces: reader({ pipeline: true, hosted_plans: false, assistant: false }) };
    expect(surfaceOn("pipeline")).toBe(true);
    expect(surfaceOn("hosted_plans")).toBe(false);
    expect(surfaceOn("assistant")).toBe(false);
    expect(surfaceOn("not_a_surface")).toBe(false);
  });

  it("an unread map is off for every hosted area and on only for the engine", () => {
    globalThis.window = { FULCSurfaces: reader(null) };
    expect(surfaceOn("pipeline")).toBe(false);
    expect(surfaceOn("hosted_plans")).toBe(false);
    expect(surfaceOn("engine")).toBe(true);
  });

  it("a reader that answers something other than true is off", () => {
    globalThis.window = { FULCSurfaces: { on: () => "yes" } };
    expect(surfaceOn("pipeline")).toBe(false);
    globalThis.window = { FULCSurfaces: { on: () => undefined } };
    expect(surfaceOn("pipeline")).toBe(false);
  });
});
