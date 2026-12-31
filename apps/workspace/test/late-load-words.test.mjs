// A part of the desktop that is fetched late and does not arrive: the browser keeps a failed import(), so the words name a reload and never promise a retry.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

describe("the desktop's wallpaper rules when they cannot be fetched", () => {
  // The one line of desktop.js that fetches them, run with a stand-in for import() that fails and keeps failing, as the browser's does.
  const line = /^ {2}const wallpaperRules = .*$/m.exec(source("shell/core/desktop.js"))[0];
  const failed = Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
  failed.catch(() => {});

  it("says to reload, each time it is asked, and runs nothing", async () => {
    const said = [];
    let ran = 0;
    const rules = new Function("load", "FULCNotify", line.replace("import(", "load(") + "\nreturn wallpaperRules;")(() => failed, { notify: (text, kind) => said.push([text, kind]) });
    await rules(() => ran++);
    await rules(() => ran++);
    expect(ran).toBe(0);
    expect(said).toEqual(Array(2).fill(["Wallpapers could not be loaded. Reload the page to see them.", "warning"]));
  });

  it("no caller treats the failure as a wallpaper that is gone", () => {
    expect(source("shell/core/desktop.js")).not.toMatch(/wallpaperRules\(\)/);
  });
});

describe("no late-loading message promises a retry", () => {
  // The messages of each file's late parts, by their subject. Other "couldn't be loaded" words there are about a request to the server, which can be tried again.
  it.each([
    ["apps/team/team-app.js", /The (Console|command bar|explanation) could not be loaded[^"]*/g, 3],
    ["apps/team/team-console.js", /The (explanation|open asks|settings check|linked item) could not be loaded[^"]*/g, 4],
    ["apps/runners/runners-app.js", /The (place|remove) sheet could not be loaded[^"]*/g, 2],
    ["apps/runners/runners-entry.js", /The Machines app could not be loaded[^"]*/g, 1],
  ])("%s", (path, subjects, count) => {
    const messages = source(path).match(subjects) ?? [];
    expect(messages).toHaveLength(count);
    for (const m of messages) expect(m).toMatch(/\. Reload the page to see (it|them)\.$/);
  });
});
