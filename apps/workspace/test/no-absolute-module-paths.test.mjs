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

/**
 * The source with every comment blanked out (newlines kept, so line numbers still match): a `//` line comment, a one-line or multi-line block comment. Quoted
 * strings and template literals are walked past, so a `//` inside "https://x" is not a comment and an import specifier is still seen. A doc comment that mentions
 * a path such as `a.from`/`a.to` is prose, not an import.
 */
export function stripComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && !(c !== "`" && src[j] === "\n")) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

describe("no module is imported by an absolute path", () => {
  it("shell/ and apps/ import only by relative or full-URL specifier", () => {
    const hits = [];
    for (const dir of ["shell", "apps"]) {
      for (const file of sources(join(ROOT, dir))) {
        stripComments(readFileSync(file, "utf8")).split("\n").forEach((line, i) => {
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
  it("comments of every shape are ignored", () => {
    const hit = (src) => stripComments(src).split("\n").some((l) => ABSOLUTE.test(l));
    for (const prose of [
      "/** the `filters.from`/`filters.to` range */",
      "/* from `a`/`b` */",
      "/**\n * from `a`/`b`\n * import('/x/y.js')\n */\nconst a = 1;",
      "const a = 1; // import x from '/core/a.js'",
      "const a = 1; /* import x from '/core/a.js' */ const b = 2;",
    ]) expect(hit(prose), prose).toBe(false);
  });
  it("an absolute import in code still fails, even beside comments", () => {
    const hit = (src) => stripComments(src).split("\n").some((l) => ABSOLUTE.test(l));
    for (const bad of [
      `/** doc */ import x from "/core/a.js";`,
      `/* a */ await import("/apps/a.js"); // note`,
      `const u = "https://x.test/a"; import y from '/core/b.js';`,
      `/**\n * doc\n */\nimport "/core/a.js";`,
      `// note\nimport "/core/a.js";`,
    ]) expect(hit(bad), bad).toBe(true);
  });
});
