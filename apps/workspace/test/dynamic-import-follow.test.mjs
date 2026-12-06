// apps/workspace/test/dynamic-import-follow.test.mjs
//
// The build must follow every static-string import("./x.js") in a shell module,
// whatever the line layout (an inline `x ||= import("./deep-link.js")` was once
// silently skipped), ship the target as a lazy file, and fail loudly when a
// target is missing or a call's argument cannot be read at build time.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { build } from "../build/build.mjs";
import { scanModuleImports } from "../build/module-imports.mjs";

const dyn = (src) => scanModuleImports(src).dynamic.map((d) => d.spec);
const stat = (src) => scanModuleImports(src).static.map((d) => d.spec);

describe("scanModuleImports", () => {
  it("finds an inline ||= import in the middle of a line", () => {
    expect(dyn('let m; async function f() { m ||= import("./deep-link.js"); return m; }')).toEqual(["./deep-link.js"]);
  });

  it("finds an import inside an arrow function and after await", () => {
    expect(dyn('const f = () => import("./a.js");\nconst g = async () => { const x = await import(\'./b.js\'); };')).toEqual([
      "./a.js",
      "./b.js",
    ]);
  });

  it("finds an import whose call spans lines, and one with attributes", () => {
    expect(dyn('const f = () => import(\n  "./a.js"\n);')).toEqual(["./a.js"]);
    expect(dyn('import("./a.json", { with: { type: "json" } });')).toEqual(["./a.json"]);
  });

  it("accepts a plain string and a substitution-free template as literals", () => {
    const r = scanModuleImports('import("./a.js"); import(`./b.js`);');
    expect(r.dynamic.map((d) => d.spec)).toEqual(["./a.js", "./b.js"]);
    expect(r.nonLiteral).toEqual([]);
  });

  it("ignores an import() written inside a plain string", () => {
    const r = scanModuleImports('const s = "import(\'./a.js\')"; const t = \'x import("./b.js") y\';');
    expect(r.dynamic).toEqual([]);
    expect(r.nonLiteral).toEqual([]);
  });

  it("ignores a commented-out import, line or block", () => {
    const src = '// import("./a.js")\n/* import("./b.js")\n   import("./c.js") */\nconst x = 1; // await import("./d.js")\n';
    const r = scanModuleImports(src);
    expect(r.dynamic).toEqual([]);
    expect(r.nonLiteral).toEqual([]);
  });

  it("ignores text inside template literals but reads code in a substitution", () => {
    expect(dyn('const t = `import("./a.js") ${ 1 }`;')).toEqual([]);
    expect(dyn('const t = `x ${ await import("./b.js") } y`;')).toEqual(["./b.js"]);
  });

  it("does not treat a regex literal or a method named import as an import", () => {
    expect(dyn('const r = /import\\("\\.\\/a\\.js"\\)/; loader.import("./b.js");')).toEqual([]);
  });

  it("reports a non-literal argument with its line", () => {
    const r = scanModuleImports('const n = "./c.js";\nasync function f() { return import(n); }\nconst g = () => import("./a" + ".js");\nconst h = () => import(`./${n}.js`);');
    expect(r.dynamic).toEqual([]);
    expect(r.nonLiteral.map((n) => n.line)).toEqual([2, 3, 4]);
  });

  it("keeps finding static imports and re-exports, including multi-line ones", () => {
    const src = [
      'import "./a.js";',
      'import d from "./b.js";',
      'import * as ns from "./c.js";',
      'import d2, { x as y } from "./d.js";',
      "import {",
      "  p,",
      "  q,",
      '} from "./e.js";',
      'export * from "./f.js";',
      'export * as g from "./g.js";',
      'export { h } from "./h.js";',
      'export const NOT_AN_IMPORT = "./z.js";',
      "const m = import.meta.url;",
    ].join("\n");
    expect(stat(src)).toEqual(["./a.js", "./b.js", "./c.js", "./d.js", "./e.js", "./f.js", "./g.js", "./h.js"]);
  });

  it("throws on an unterminated string rather than guessing", () => {
    expect(() => scanModuleImports('const a = "oops;\nimport("./a.js");')).toThrow(/unterminated/);
  });
});

// ---------------------------------------------------------------------------
// build() against a synthetic shell tree
// ---------------------------------------------------------------------------

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop(), { recursive: true, force: true });
});
function scratch(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(d);
  return d;
}

// A shell whose entry is core/entry.js with the given body; `extra` adds files.
function runShell(entrySrc, extra = {}, opts = {}) {
  const shellDir = scratch("dyn-shell-");
  const files = {
    "index.html": '<!DOCTYPE html>\n<head>\n<script type="module" src="core/entry.js" data-core></script>\n</head>\n',
    "core/entry.js": entrySrc,
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(shellDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  const dir = scratch("dyn-cfg-");
  const profilePath = join(dir, "profile.json");
  writeFileSync(profilePath, JSON.stringify({ name: "fixture", app_modules: [], drop_core: [], features: {} }));
  const allowlistPath = join(dir, "allowlist.txt");
  writeFileSync(allowlistPath, ["index.html", "core/*.js"].join("\n"));
  const buildInfoPath = join(dir, "BUILD-INFO.json");
  writeFileSync(buildInfoPath, JSON.stringify({ files: {}, added: [] }));
  return build({ profilePath, shellDir, outDir: join(scratch("dyn-out-"), "dist"), allowlistPath, buildInfoPath, ...opts });
}

const LAZY = "core/deep-link.js";
const DEEP = { "core/deep-link.js": "export const open = () => 1;\n" };

describe("build follows dynamic imports wherever they sit", () => {
  it("ships the target of an inline ||= import as a lazy file", () => {
    const r = runShell('let m;\nexport async function open() { m ||= import("./deep-link.js"); return m; }\n', DEEP);
    expect(r.copiedFiles).toContain(LAZY);
    expect(r.lazyFiles).toContain(LAZY);
    expect(r.bootFiles).not.toContain(LAZY);
  });

  it("ships the target of an import inside an arrow function", () => {
    const r = runShell('export const open = () => import("./deep-link.js");\n', DEEP);
    expect(r.lazyFiles).toContain(LAZY);
    expect(r.copiedFiles).toContain(LAZY);
  });

  it("ships the target of an import written with a plain string argument mid-expression", () => {
    const r = runShell('export const go = async (ok) => ok && (await import("./deep-link.js")).open();\n', DEEP);
    expect(r.lazyFiles).toContain(LAZY);
  });

  it("does not follow a commented-out import", () => {
    const r = runShell('// export const open = () => import("./deep-link.js");\n/* import("./deep-link.js") */\nexport const x = 1;\n', DEEP);
    expect(r.copiedFiles).not.toContain(LAZY);
  });

  it("does not follow an import() that is only text inside a string", () => {
    const r = runShell('export const doc = "call import(\'./deep-link.js\') later";\n', DEEP);
    expect(r.copiedFiles).not.toContain(LAZY);
  });

  it("a module also reached by a static import stays boot", () => {
    const r = runShell('import "./deep-link.js";\nexport const open = () => import("./deep-link.js");\n', DEEP);
    expect(r.bootFiles).toContain(LAZY);
    expect(r.lazyFiles).not.toContain(LAZY);
  });
});

describe("build fails loudly", () => {
  it("when a dynamic import target does not exist", () => {
    expect(() => runShell('export const open = () => import("./nope.js");\n')).toThrow(/missing file[\s\S]*nope\.js/);
  });

  it("when a dynamic import target does not exist and the call is inline", () => {
    expect(() => runShell("let m;\nexport const f = () => { m ||= import('./nope.js'); };\n")).toThrow(/nope\.js/);
  });

  it("when an import() has a non-literal argument", () => {
    expect(() => runShell('const n = "./deep-link.js";\nexport const open = () => import(n);\n', DEEP)).toThrow(
      /non-literal[\s\S]*core\/entry\.js:2/
    );
  });

  it("when an import() argument is a template with a substitution", () => {
    expect(() => runShell("export const open = (n) => import(`./${n}.js`);\n", DEEP)).toThrow(/non-literal/);
  });

  it("unless the file is explicitly allowlisted", () => {
    const r = runShell('const n = "./deep-link.js";\nexport const open = () => import(n);\n', DEEP, {
      dynamicImportAllowlist: new Set(["core/entry.js"]),
    });
    expect(r.copiedFiles).not.toContain(LAZY);
  });

  it("tolerates a missing target only for a listed optional import", () => {
    const src = 'export const f = async () => { try { await import("./maybe.js"); } catch {} };\n';
    expect(() => runShell(src)).toThrow(/maybe\.js/);
    const r = runShell(src, {}, { optionalDynamicImports: new Set(["core/entry.js|./maybe.js"]) });
    expect(r.copiedFiles).not.toContain("core/maybe.js");
    const r2 = runShell(src, { "core/maybe.js": "export const m = 1;\n" }, { optionalDynamicImports: new Set(["core/entry.js|./maybe.js"]) });
    expect(r2.lazyFiles).toContain("core/maybe.js");
  });
});
