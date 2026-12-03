// FU-425: the shell's window raise rules, pinned on the source (the window manager needs a real DOM; the behaviour itself is driven in e2e/window-raise.spec.ts).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p) => readFileSync(new URL("../shell/core/" + p, import.meta.url), "utf8");

describe("window raise", () => {
  it("raises a window on a press anywhere inside it, in the capture phase, so an app that stops the event cannot keep it behind", () => {
    const wm = read("window-manager.js");
    expect(wm).toMatch(/win\.addEventListener\('pointerdown', function \(\) \{\s*_raiseOnPress\(appId\);\s*\}, true\);/);
    expect(wm).toMatch(/function _raiseOnPress\(appId\) \{\s*if \(isOnTop\(appId\)\) return;\s*focus\(appId\);/);
  });

  it("says a window is on top only when it is focused and no visible window of the workspace is stacked above it", () => {
    const wm = read("window-manager.js");
    expect(wm).toMatch(/function isOnTop\(appId\)[\s\S]*classList\.contains\('active'\)[\s\S]*z >= _topVisibleZ\(appId\)/);
    expect(wm).toMatch(/isOnTop: isOnTop,/);
  });

  it("a dock tap on an open window minimizes it only when it is on top; a covered one is brought forward", () => {
    const tb = read("taskbar.js");
    expect(tb).toMatch(/active\.id === appId &&\s*\(!window\.FULCWM\.isOnTop \|\| window\.FULCWM\.isOnTop\(appId\)\) &&/);
    expect(tb).toMatch(/\} else \{\s*window\.FULCWM\.focus\(appId\);/);
  });
});
