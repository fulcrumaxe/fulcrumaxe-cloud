// apps/workspace/test/no-absolute-module-paths.test.mjs
//
// D#473 FA-06.2: the built workspace is served under its content-hashed `/s/<hash>/` prefix, where nothing answers at `/apps/...` or `/core/...`. A module that imports
// another by an absolute path ("/apps/team/team-command-bar.js") works from a source tree served at the root and 404s in the product. Every import in the shell and the
// apps must be module-relative. The built-output case (the real parser loaded under the prefix) is e2e/apps-engine-command-built.spec.ts.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
function* sources(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.(js|mjs)$/.test(name)) yield p;
  }
}
/** A static `from "/x"`, a bare `import "/x"` or a dynamic `import("/x")` whose specifier starts with a single slash. */
const ABSOLUTE = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'`])\/(?!\/)[^"'`]*\1/;

describe("no module is imported by an absolute path", () => {
  it("shell/ and apps/ import only by relative or full-URL specifier", () => {
    const hits = [];
    for (const dir of ["shell", "apps"]) {
      for (const file of sources(join(ROOT, dir))) {
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return;
          if (ABSOLUTE.test(line)) hits.push(`${file.slice(ROOT.length)}:${i + 1}`);
        });
      }
    }
    expect(hits).toEqual([]);
  });
  it("the pattern catches the bug it is there for", () => {
    for (const bad of [`await import("/apps/team/team-command-bar.js")`, `import x from '/core/a.js'`, `import "/core/a.js"`]) expect(ABSOLUTE.test(bad), bad).toBe(true);
    for (const ok of [`await import("../apps/team/team-command-bar.js")`, `import x from "./a.js"`, `import("https://x.test/a.js")`]) expect(ABSOLUTE.test(ok), ok).toBe(false);
  });
});
