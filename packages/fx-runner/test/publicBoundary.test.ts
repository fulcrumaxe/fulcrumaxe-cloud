import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { TOKEN_SHAPE_PATTERN_SOURCES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { blankComments, importSpecifiers, PACKAGE_DIR, filesUnder, opaqueLoads } from "./helpers/srcFiles.js";

const manifest = JSON.parse(readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8")) as {
  private?: boolean;
  license?: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const sourceFiles = filesUnder(path.join(PACKAGE_DIR, "src")).filter((f) => f.endsWith(".ts"));
const testFiles = filesUnder(path.join(PACKAGE_DIR, "test")).filter((f) => f.endsWith(".ts"));

describe("licence and manifest", () => {
  it("LICENSE is the repository's own LICENSE, byte for byte", () => {
    const own = readFileSync(path.join(PACKAGE_DIR, "LICENSE"));
    const root = readFileSync(path.join(PACKAGE_DIR, "..", "..", "LICENSE"));
    expect(createHash("sha256").update(own).digest("hex")).toBe(createHash("sha256").update(root).digest("hex"));
  });

  it("package.json is private, proprietary, names the Node minimum and the package", () => {
    expect(manifest).toMatchObject({ name: "@fulcrumaxe/fx-runner", private: true, license: "UNLICENSED", engines: { node: ">=22.22.2" } });
  });

  it("has a README", () => {
    expect(existsSync(path.join(PACKAGE_DIR, "README.md"))).toBe(true);
  });

  it("depends on no @anthropic-ai package, in any dependency list", () => {
    const all = { ...manifest.dependencies, ...manifest.devDependencies };
    expect(Object.keys(all).filter((name) => name.startsWith("@anthropic-ai/"))).toEqual([]);
  });
});

describe("boundary: what the source may import, and every workspace import is declared", () => {
  it("src loads no module in a way the import scan cannot see: no createRequire, no computed import() or require()", () => {
    for (const file of sourceFiles) expect(opaqueLoads(readFileSync(file, "utf8")), file).toEqual([]);
  });

  it("the scans see template-literal and computed loads, and createRequire", () => {
    const tick = "`";
    const sample = `import(${tick}./${"$"}{name}.js${tick}); require(name); createRequire(import.meta.url); import(${tick}node:fs${tick}); import("node:fs");`;
    expect(opaqueLoads(sample)).toEqual(["createRequire", "import(`./${name}.js`)", "require(name)"]);
    expect(importSpecifiers(`import(${tick}@scope/pkg${tick})`)).toEqual(["@scope/pkg"]);
  });

  it("the import scan reads real imports only: every import form is found, comment words and strings are not", () => {
    const tick = "`";
    const forms = [
      'import a from "m1";', 'import "m2";', 'import type { T } from "m3";', 'import { type U } from "m4";', 'export { x } from "m5";', 'export * from "m6";',
      'export type { V } from "m7";', 'const d = await import("m8");', 'const r = require("m9");', 'import e = require("m10");', 'type W = import("m11").X;',
      `import(${tick}m12${tick});`, 'import {\n  a,\n} from "m13";',
      'const a = module.require("m14");', 'const b = require.main?.require("m15");', 'const c = require.main!.require("m16");', 'const d = (module.require)("m17");',
      'const e = module["require"]("m18");', 'const f = X.y?.require("m19");', 'const g = require?.("m20");',
    ];
    for (const [i, form] of forms.entries()) expect(importSpecifiers(form), form).toEqual([`m${i + 1}`]);
    const comments = [`// reads from ${tick}start${tick}`, `/* from ${tick}start${tick} */`, `/**\n * Runs from ${tick}start${tick} and from "stop" onward.\n */`, "// import x from 'y'", "/* require('z') */"];
    for (const c of comments) expect(importSpecifiers(`${c}\nconst ok = 1;`), c).toEqual([]);
    expect(importSpecifiers(`/** from ${tick}start${tick} */\nimport a from "real";`)).toEqual(["real"]);
    // A // inside a string survives.
    expect(importSpecifiers('const u = "http://x"; import b from "after";')).toEqual(["after"]);
  });

  it("a specifier inside a // or /* */ comment is not recorded; one after a string or regex that looks like a comment is", () => {
    const tick = "`";
    for (const c of ["// require('c1')", "/* require('c1') */", "/* a\n * import x from 'c1'\n */", "const q = 1; // import('c1')", "f(a /* require('c1') */);", `/** ${tick}from "c1"${tick} */`]) {
      expect(importSpecifiers(`${c}\nconst ok = 1;`), c).toEqual([]);
    }
    // Strings and regex literals that contain comment openers are not comments: what follows is still read.
    expect(importSpecifiers('const s = "// x"; eval("require(\'in-str\')");')).toEqual(["in-str"]);
    expect(importSpecifiers('const s = "/* x"; import a from "after-str"; const t = "*/";')).toEqual(["after-str"]);
    expect(importSpecifiers("const r = /\\/\\*/; import a from 'after-re';")).toEqual(["after-re"]);
    expect(importSpecifiers(`const t = ${tick}// x${tick}; require("after-tpl");`)).toEqual(["after-tpl"]);
    // Comment text keeps its length and lines.
    const src = "a; // c\n/* d\ne */ b;";
    expect(blankComments(src)).toBe("a;     \n    \n     b;");
  });

  it("code loaded from inside a string counts as that import, as it did when the pattern ran over raw text", () => {
    const tick = "`";
    const dollar = "$";
    const payloads = [
      `eval("require('left-pad')");`, `eval("import('left-pad')");`, `new Function("return import('left-pad')")();`,
      `new Worker("require('left-pad')", { eval: true });`, `spawn(process.execPath, ["-e", "require('left-pad')"]);`,
      `eval(${tick}require('left-pad')${tick});`, `eval(${tick}x${dollar}{a} require('left-pad')${tick});`, `eval(${tick}${dollar}{a}; require('left-pad') ${dollar}{b}${tick});`,
      `eval("import x from 'left-pad'");`, `eval('require("left-pad")');`, `o.import("left-pad");`, `o?.import('left-pad');`,
    ];
    for (const form of payloads) expect(importSpecifiers(form), form).toContain("left-pad");
    // A specifier that spans a template substitution is recorded as main recorded it, raw.
    expect(importSpecifiers(`spawn(process.execPath, ["-e", ${tick}import x from "left-${dollar}{a1}";${tick}]);`)).toContain("left-${a1}");
    expect(importSpecifiers(`eval("require('node:os')");`)).toEqual(["node:os"]);
    // An escaped quote hides the specifier from the pattern, as it did on main; the load scan flags that form instead.
    expect(opaqueLoads(`eval("require(\\"left-pad\\")");`)).not.toEqual([]);
    // Prose in a template that mentions a command in backticks is not a load.
    expect(importSpecifiers("const m = `no answer from \\`ls\\``;")).toEqual([]);
    // Words that are not a load stay out.
    expect(importSpecifiers('const s = "from here"; const t = "require is a word"; const u = "import it";')).toEqual([]);
  });

  it("astral characters before a comment do not move the blanked window onto the code after it", () => {
    const emoji = "\u{1F600}".repeat(20);
    const tick = "`";
    const forms = [
      `export const e1 = "${emoji}"; /* ${"c".repeat(30)} */eval("require('left-pad')");`,
      `export const e2 = "${emoji}"; /* ${"c".repeat(30)} */spawn(process.execPath, ["-e", "require('left-pad')"]);`,
      `export const e3 = ${tick}${emoji}${tick}; // ${"c".repeat(30)}\neval("require('left-pad')");`,
    ];
    for (const form of forms) expect(importSpecifiers(form), form).toContain("left-pad");
  });

  it("a // inside a JSDoc tag is part of the JSDoc, not a line comment that runs past its end", () => {
    for (const form of [
      `/** @see // */ export const j1 = eval("require('left-pad')");`,
      `/** @param // */ export function j2() { return eval("require('left-pad')"); }`,
      `/**\n * @see // here\n */\nexport const j3 = eval("require('left-pad')");`,
      `/** @link http://x */ export const j4 = eval("require('left-pad')");`,
    ]) expect(importSpecifiers(form), form).toContain("left-pad");
    // The JSDoc text itself is still a comment.
    expect(importSpecifiers(`/** @see // require('c1') */\nconst ok = 1;`)).toEqual([]);
  });

  it("blankComments keeps the length and every non-comment character, over a corpus with emoji, JSDoc, CRLF and a BOM", () => {
    const emoji = "\u{1F600}\u{1F680}".repeat(10);
    const tick = "`";
    const code = [
      `export const s = "${emoji}";`, 'const u = "http://x /* y */";', "const r = /\\/\\*/;", `const t = ${tick}// x ${emoji}${tick};`,
      "eval(\"require('left-pad')\");", "const a = 1 / 2; const b = 3 + 4;",
    ];
    const comments = ["// line", `// ${emoji} line`, "/* block */", `/* ${emoji}\n multi */`, "/** @see // */", "/** @param // x\n * @returns // y\n */", `/** ${emoji} */`];
    const pieces = [...code.map((c) => ({ c, comment: false })), ...comments.map((c) => ({ c, comment: true }))];
    const blank = (c: string): string => c.replace(/[^\r\n]/g, " ");
    let checked = 0;
    for (const bom of ["", "\uFEFF"]) {
      for (const eol of ["\n", "\r\n"]) {
        for (const a of pieces) for (const b of pieces) for (const c of pieces) {
          const parts = [a, b, c];
          const input = bom + parts.map((x) => x.c).join(eol) + eol;
          const expected = bom + parts.map((x) => (x.comment ? blank(x.c) : x.c)).join(eol) + eol;
          const out = blankComments(input);
          expect(out.length).toBe(input.length);
          expect(out).toBe(expected);
          checked++;
        }
      }
    }
    expect(checked).toBe(2 * 2 * pieces.length ** 3);
  });

  it("require as an object key, a parameter or a property signature is a name, not a value; every real value use is still flagged", () => {
    const names = ["const o = { require: true };", "function f(require: string) { return 1; }", "interface I { require: (s: string) => void }", "type T = { require: boolean };"];
    for (const form of names) expect(opaqueLoads(form), form).toEqual([]);
    for (const form of ["const o = { require };", "const o = { r: require };", "f(require);", "const { require: r } = module;"]) expect(opaqueLoads(form), form).not.toEqual([]);
  });

  it("the load scan flags every opaque way to load code, and passes plain literal loads and inert require members", () => {
    const flagged = [
      "const r = require;", "const r = module.require;", 'const r = require.call(null, "m");', 'require.apply(null, ["m"]);', "const r = require.bind(null);",
      'process.getBuiltinModule("node:fs");', "const { getBuiltinModule } = process;", 'process["getBuiltinModule"]("node:fs");', "module.require(name);", "require.main?.require(name);",
      "X.require(`./${n}.js`);", "require?.(name);", 'module["require"](name);', "const { require: r } = module;", 'const r = module["require"];', "const r = (require);",
    ];
    for (const form of flagged) expect(opaqueLoads(form), form).not.toEqual([]);
    const fine = ['const a = require("m");', 'const a = module.require("m");', "const m = require.main;", 'const p = require.resolve("m");', 'const a = import("m");', "const o = { required: 1 };", "// const r = require;"];
    for (const form of fine) expect(opaqueLoads(form), form).toEqual([]);
  });

  // The third-party libraries the runner may import: the TUF client its updater is built on (D#6 R6-2a, correction C38 section 2), and js-yaml (D#6 C44-4), which
  // parses a repo's lockfile and workspace file for the host-side install's pre-check (exact version, in dependencies).
  // And playwright-core (D#749 V2c-2a), which the verify browser server uses to drive Chromium; only src/verifyBrowser/driver.ts imports it, as a type and as the lazy load.
  // It is declared exactly in package.json (a test below pins that), and no other third-party import is allowed.
  const THIRD_PARTY = new Set(["tuf-js", "tuf-js/dist/error.js", "js-yaml", "playwright-core"]);
  // The one protocol subpath src may import besides the root (D#598 P1f-3): the public-push route and its scanner, which run the version-control tool for the
  // run-end hook. Only this exact subpath; the root never exports them (runner-protocol's root-closure test), and the files below are the only importers.
  const PLANE_PUSH_SUBPATH = "@fulcrumaxe/runner-protocol/planePush";
  // D#694 B7-1: planePushGithub.ts imports the two queue documents it sends (runner-protocol keeps the strings; a test in @fx/github holds them equal to the pinned originals).
  const PLANE_PUSH_IMPORTERS = ["src/commands/run.ts", "src/daemon/conflictAttest.ts", "src/daemon/conflictFacts.ts", "src/daemon/orderedFacts.ts", "src/daemon/planeMerge.ts", "src/daemon/planePush.ts", "src/daemon/planePushGithub.ts", "src/setup/twinPublish.ts", "src/setup/twinSync.ts", "src/setup/twinSyncDirect.ts"];

  // The TUF client, the build trust and the release selection live in the neutral @fulcrumaxe/release-verify (D#845 ON-4a: the web app must not import this package, so the shared verifier cannot live here).
  const RELEASE_VERIFY = /^@fulcrumaxe\/release-verify(?:\/(?:tuf|pinnedFetcher|buildConfig|trustedRoot|release))?$/;

  it("src imports only itself, node built-ins, the protocol package, the shared release verifier and the TUF client", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        const ok = spec.startsWith("node:") || (spec.startsWith(".") && path.resolve(path.dirname(file), spec).startsWith(PACKAGE_DIR + path.sep)) || spec === "@fulcrumaxe/runner-protocol" || spec === PLANE_PUSH_SUBPATH || THIRD_PARTY.has(spec) || RELEASE_VERIFY.test(spec);
        if (!ok) violations.push(`${path.relative(PACKAGE_DIR, file)}: ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("the planePush subpath is imported only by the run-end hook, the merge-order handler, its conflict and ordering facts, its GitHub calls and the command that wires them, and no other protocol subpath is allowed", () => {
    const importers = new Set<string>();
    for (const file of sourceFiles) {
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        if (spec.startsWith("@fulcrumaxe/runner-protocol/")) {
          expect(spec, path.relative(PACKAGE_DIR, file)).toBe(PLANE_PUSH_SUBPATH);
          importers.add(path.relative(PACKAGE_DIR, file).split(path.sep).join("/"));
        }
      }
    }
    expect([...importers].sort()).toEqual(PLANE_PUSH_IMPORTERS);
  });

  const GIT_RUNNING = ["routeAndPush", "createGitTransport", "planePushGit", "assertSafeLocalConfig", "gitCommitSource"];
  const rootGitImports = (text: string): string[] =>
    [...text.matchAll(/\bimport\b[^;]*?\bfrom\s*["']@fulcrumaxe\/runner-protocol["']/g)].flatMap((m) => GIT_RUNNING.filter((name) => new RegExp(`\\b${name}\\b`).test(m[0])));

  it("no src file names a git-running export of the protocol package in an import of its root", () => {
    for (const file of sourceFiles) expect(rootGitImports(readFileSync(file, "utf8")), path.relative(PACKAGE_DIR, file)).toEqual([]);
  });

  it("control: the root-import check fires on a git-running name from the root, and not on the subpath or an ordinary import", () => {
    expect(rootGitImports('import { routeAndPush, type X } from "@fulcrumaxe/runner-protocol";')).toEqual(["routeAndPush"]);
    expect(rootGitImports('import {\n  createGitTransport,\n} from "@fulcrumaxe/runner-protocol";')).toEqual(["createGitTransport"]);
    expect(rootGitImports(`import { routeAndPush } from "${PLANE_PUSH_SUBPATH}";`)).toEqual([]);
    expect(rootGitImports('import { PlanePushTokenReply } from "@fulcrumaxe/runner-protocol";')).toEqual([]);
  });

  it("every workspace package a file imports is in package.json: src in dependencies, tests in either list", () => {
    const missing: string[] = [];
    for (const file of [...sourceFiles, ...testFiles]) {
      const inTest = file.startsWith(path.join(PACKAGE_DIR, "test"));
      const declared = inTest ? { ...manifest.dependencies, ...manifest.devDependencies } : { ...manifest.dependencies };
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
        if ((name.startsWith("@fx/") || name.startsWith("@fulcrumaxe/")) && !declared[name]) missing.push(`${path.relative(PACKAGE_DIR, file)}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("js-yaml is declared as an exact version, in dependencies", () => {
    expect(manifest.dependencies?.["js-yaml"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("playwright-core is declared as an exact version, in dependencies, and only the verify browser driver imports it", () => {
    expect(manifest.dependencies?.["playwright-core"]).toMatch(/^\d+\.\d+\.\d+$/);
    const importers = sourceFiles.filter((f) => importSpecifiers(readFileSync(f, "utf8")).includes("playwright-core")).map((f) => path.relative(PACKAGE_DIR, f).split(path.sep).join("/"));
    expect(importers).toEqual(["src/verifyBrowser/driver.ts"]);
  });

  it("the TUF client is declared as an exact version, in dependencies", () => {
    expect(manifest.dependencies?.["tuf-js"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.devDependencies?.["@tufjs/models"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("src never reaches into another package by path", () => {
    for (const file of sourceFiles) expect(readFileSync(file, "utf8"), file).not.toMatch(/\.\.\/\.\.\/\.\.\/|packages\//);
  });
});

describe("G4: nothing secret in the source, the tests or the README", () => {
  it("holds no credential-shaped string", () => {
    const found: string[] = [];
    for (const file of [...sourceFiles, ...testFiles, path.join(PACKAGE_DIR, "README.md")]) {
      const text = readFileSync(file, "utf8");
      for (const source of TOKEN_SHAPE_PATTERN_SOURCES) if (new RegExp(source).test(text)) found.push(`${path.relative(PACKAGE_DIR, file)}: ${source}`);
    }
    expect(found).toEqual([]);
  });

  it("the scan can find a token: the pattern list is not empty and matches a planted one", () => {
    expect(TOKEN_SHAPE_PATTERN_SOURCES.length).toBeGreaterThan(0);
    const planted = ["sk-ant-", "api03-", "A".repeat(24)].join("");
    expect(TOKEN_SHAPE_PATTERN_SOURCES.some((source) => new RegExp(source).test(`const key = "${planted}";`))).toBe(true);
  });
});

describe("D#519 MQ4-RUNNER-PUSH-LOG: the push log is local-only", () => {
  // The only files that touch the log. None builds a message to the cloud from it; the cloud client, the job handler and the protocol never see it. D#519 MQ4-e2-a: the conflict facts READ it (`records()`),
  // and the merge handler hands it over; what leaves the machine is a closed verdict and paths, never a record.
  const LOG_USERS = ["src/commands/run.ts", "src/daemon/conflictAttest.ts", "src/daemon/conflictFacts.ts", "src/daemon/gitPath.ts", "src/daemon/gitPathA.ts", "src/daemon/planeMerge.ts", "src/daemon/push.ts", "src/daemon/pushLog.ts"];

  it("no source file outside the wiring names the log's file or reads its entries", () => {
    const users = sourceFiles.filter((f) => /PUSH_LOG_FILE|pushLog|PushLog|push-log/.test(readFileSync(f, "utf8"))).map((f) => path.relative(PACKAGE_DIR, f).split(path.sep).join("/"));
    expect(users.sort()).toEqual(LOG_USERS);
  });

  it("the log module sends nothing: no network, no client, no cloud import", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "src", "daemon", "pushLog.ts"), "utf8");
    expect(importSpecifiers(text)).toEqual(["node:crypto", "node:fs", "node:path", "./ledger.js"]);
  });

  it("D#519 MQ4-e2-c1: the conflict attestation only reads the log (records()), and the job handler never sees it: it is handed a function", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "src", "daemon", "conflictAttest.ts"), "utf8");
    expect(text).not.toMatch(/\.append\(|\.close\(|sinkFor|PUSH_LOG_FILE/);
    expect(text).toContain("records()");
    expect(readFileSync(path.join(PACKAGE_DIR, "src", "daemon", "jobHandler.ts"), "utf8")).not.toMatch(/PUSH_LOG_FILE|pushLog|PushLog|push-log/);
  });

  it("the conflict facts only read the log: they never append, and what they return holds no record field", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "src", "daemon", "conflictFacts.ts"), "utf8");
    expect(text).not.toMatch(/\.append\(|\.close\(|sinkFor|PUSH_LOG_FILE|job_id|started_at/);
    expect(text).toContain("records()");
  });
});
