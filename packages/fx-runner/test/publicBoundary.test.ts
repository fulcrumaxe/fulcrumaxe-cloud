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

  it("the load scan flags the loader-internal forms the specifier scan cannot see, and nothing that only reads", () => {
    const rows: Array<[string, string]> = [
      ["module.constructor._load", '(module.constructor as any)._load("left-pad");'],
      ["require.main.constructor._load", '(require.main!.constructor as any)._load("left-pad");'],
      ["Module._load via node:module", 'import Module from "node:module"; (Module as any)._load("left-pad");'],
      ["namespace createRequire", 'import * as NM from "node:module"; NM.createRequire(import.meta.url)("left-pad");'],
      ["import.meta.resolve", 'import.meta.resolve("left-pad");'],
      ["computed concat key on a namespace import", 'import * as NM from "node:module"; NM["create" + "Require"](import.meta.url)("left-pad");'],
      ["computed variable key", 'const k = "req" + "uire"; (module as any)[k]("left-pad");'],
      ["computed key held in a const literal", 'const k2 = "require"; (module as any)[k2]("left-pad");'],
      ["require.cache entry exports", "Object.values(require.cache)[0]?.exports;"],
      ["process.getBuiltinModule with concat", '(process as any)["getBuiltin" + "Module"]("node:os");'],
      ["process computed variable key", "(process as any)[name]('node:os');"],
      ["destructured _load", 'import Module from "node:module"; const { _load } = Module as any;'],
      ["module held as a value", "const m = module; m.children;"],
      ["import.meta computed key", 'import.meta[key]("left-pad");'],
      ["import.meta held as a value", "const meta = import.meta; meta.resolve;"],
      ["const-aliased node:module", 'const M = require("node:module"); M[name];'],
      ["template-folded key", "NM[`create${'Require'}`];"],
      // Round 2 (review of #1782): a loader that leaves the file, a load the alias tracking does not follow, and `process` or `globalThis` as a value.
      ["re-exported namespace alias", 'import * as NM from "node:module"; export { NM };'],
      ["re-exported alias under another name", 'import * as NM from "node:module"; export { NM as Loader };'],
      ["default-exported alias", 'import NM from "node:module"; export default NM;'],
      ["export * as from node:module", 'export * as NMod from "node:module";'],
      ["export * from node:module", 'export * from "node:module";'],
      ["re-exported createRequire", 'export { createRequire } from "node:module";'],
      ["re-exported _load", 'export { _load } from "node:module";'],
      ["dynamic import destructured with a computed key", 'const { [k]: cr } = await import("node:module"); cr(import.meta.url);'],
      ["dynamic import handed to then()", 'import("node:module").then((NM: any) => NM[k](import.meta.url));'],
      ["inline cast require with a computed key", '(require("node:module") as any)[k](import.meta.url);'],
      ["later assignment of the require", 'let M: any; M = require("node:module"); M.x;'],
      ["require of node:module passed on", 'use(require("node:module"));'],
      ["module.require of node:module held in a ternary", 'const M = ok ? module.require("node:module") : null;'],
      ["process held in a const", "const p: any = process; p[k]('node:os');"],
      ["process through globalThis", "(globalThis as any).process[k]('node:os');"],
      ["process through globalThis with a folded key", '(globalThis as any)["pro" + "cess"].x;'],
      ["globalThis held in a const", "const g: any = globalThis; g.process;"],
      ["Reflect.get on process", "Reflect.get(process, k)('node:os');"],
      ["getOwnPropertyDescriptor on process", "Object.getOwnPropertyDescriptor(process, k);"],
      ["process destructured with a computed key", "const { [k]: gb } = process as any; gb('node:os');"],
      ["process destructured with a name", "const { env } = process;"],
      ["process passed to a function", "use(process);"],
      // Round 3 (review of #1782): a binding is local only to the references its own scope reaches, `node:process` imports are `process`, and `globalThis.globalThis` is the global object.
      ["real process beside a parameter named process", "export function f(process: unknown): unknown { return process; } const p: any = process; p[k]('node:os');"],
      ["real process beside a catch variable named process", "try { go(); } catch (process) { stop(process); } Reflect.get(process, k)('node:os');"],
      ["real globalThis beside a parameter named globalThis", "export const f = (globalThis: unknown): unknown => globalThis; (globalThis as any).process[k]('node:os');"],
      ["real process beside a nested local process", "export function f(): number { const process = { pid: 1 }; return process.pid; } use(process);"],
      ["real process beside a block-scoped process", "{ const process = 1; use(process); } use(process);"],
      ["real process beside a for-loop process", "for (const process of list) use(process); use(process);"],
      ["real process after a function-scoped var process elsewhere", "function f(): void { var process = 1; use(process); } use(process);"],
      ["real process beside a method parameter named process", "export class C { m(process: number): number { return process; } } use(process);"],
      ["real module beside a parameter named module", "export function f(module: { name: string }): string { return module.name; } (module as any)[k]('left-pad');"],
      ["real module beside a catch variable named module", "try { go(); } catch (module) { stop(module); } (module as any)[k]('left-pad');"],
      ["real Module beside a nested local Module", "export function f(): unknown { const Module = class {}; return new Module(); } const m = Module; m.x;"],
      ["process through a function expression name", "const f = function process(): void { use(process); }; use(process);"],
      ["process default import held", 'import proc from "node:process"; (proc as any)[k]("node:os");'],
      ["process default import held in a const", 'import proc from "process"; const q: any = proc; q.x;'],
      ["process namespace import default", 'import * as P from "node:process"; (P as any).default[k]("node:os");'],
      ["process namespace import default held", 'import * as P from "node:process"; const q: any = (P as any).default; q.x;'],
      ["process namespace import held", 'import * as P from "node:process"; use(P);'],
      ["process default under another name", 'import { default as pp } from "node:process"; (pp as any)[k]("node:os");'],
      ["process import-equals alias", 'import pe = require("node:process"); (pe as any)[k]("node:os");'],
      ["process dynamic import bound", 'const Q: any = await import("node:process"); Q.default[k]("node:os");'],
      ["process dynamic import default destructured", 'const { default: dp } = await import("node:process"); (dp as any)[k]("node:os");'],
      ["process dynamic import default read", '(await import("node:process")).default[k]("node:os");'],
      ["process dynamic import handed to then", 'import("node:process").then((P: any) => P.default[k]("node:os"));'],
      ["process require bound", 'const rp: any = require("node:process"); rp[k]("node:os");'],
      ["process require passed on", 'use(require("process"));'],
      ["globalThis.globalThis.process", "((globalThis as any).globalThis).process[k]('node:os');"],
      ["globalThis.global.process", "(globalThis as any).global.process[k]('node:os');"],
      ["global.globalThis.process", "(global as any).globalThis.process[k]('node:os');"],
      ["a longer global chain", "(globalThis as any).global.globalThis.global.process.x;"],
      ["global chain by string key", '(globalThis as any)["global"]["process"][k]("node:os");'],
      ["global chain with a computed key", "(globalThis as any).globalThis[k]('node:os');"],
      ["global chain held as a value", "const g: any = (globalThis as any).globalThis; g.process;"],
      ["process behind a declare const", 'declare const process: any; (process as any)[k]("node:os");'],
      ["process behind a declare function", 'declare function process(): void; (process as any)[k]("node:os");'],
      ["globalThis behind a declare var", 'declare var globalThis: any; (globalThis as any).process[k]("node:os");'],
      ["module behind a declare let", 'declare let module: any; (module as any)[k]("left-pad");'],
      ["process behind a declare enum", 'declare enum process { A } (process as any)[k]("node:os");'],
      ["process behind a declare namespace", 'declare namespace N { var process: number; } (process as any)[k]("node:os");'],
      ["process var inside a namespace does not hoist out", 'namespace N { var process = 1; void process; } (process as any)[k]("node:os");'],
      ["process in a computed method key beside a parameter of that name", 'export class C { [(process as any)[k]("node:os")](process: unknown): unknown { return process; } }'],
      ["process in a computed object-method key beside a parameter of that name", 'export const o = { [(process as any)[k]("node:os")](process: unknown): unknown { return process; } };'],
      ["process behind a type-only import", 'import type { X as process } from "./t.js"; (process as any)[k]("node:os");'],
      ["process behind an inline type-only import", 'import { type X as process } from "./t.js"; (process as any)[k]("node:os");'],
      // Round 4 follow-ups: a type-only import-equals binds nothing, a class name binds only in the class body, and loader escapes that need no checker.
      ["process behind a type-only import-equals", 'import type process = require("./x.js"); (process as any)[k]("node:os");'],
      ["process in a class-expression decorator beside a class named process", 'export const C = @dec((process as any)[k]("node:os")) class process {};'],
      ["process in a class-expression heritage beside a class named process", 'export const C = class process extends (process as any)[k]("node:os") {};'],
      ["process.dlopen", 'process.dlopen(mod, "/tmp/x.node");'],
      ["process.binding", 'process.binding("fs");'],
      ["process._linkedBinding", 'process._linkedBinding("x");'],
      ["process.dlopen by string key", 'process["dlopen"](mod, "/tmp/x.node");'],
      ["process.binding through globalThis", '(globalThis as any).process.binding("fs");'],
      ["dlopen imported from node:process", 'import { dlopen } from "node:process"; dlopen(mod, "/tmp/x.node");'],
      ["process.binding on a node:process default import", 'import proc from "node:process"; proc.binding("fs");'],
      ["new Function with a body string", 'export const f = new Function("return process")();'],
      ["Function called without new", 'export const g = Function("return this")();'],
      ["eval of a string", 'eval("1 + 1");'],
      ["eval of a variable", "eval(code);"],
      ["indirect eval through the comma operator", "(0, eval)(code);"],
      ["globalThis.eval", "(globalThis as any).eval(code);"],
      ["new globalThis.Function", "new (globalThis as any).Function(code);"],
      ["Reflect.get on a constructor reached by an alias of require.main", "const m = require.main; Reflect.get(m!.constructor, k)('left-pad');"],
      ["Reflect.get on module.constructor", "Reflect.get(module.constructor, k)('left-pad');"],
      ["Reflect.get on require.main.constructor", "Reflect.get(require.main!.constructor, k);"],
      ["Reflect.getOwnPropertyDescriptor on an aliased constructor", "const m: any = other; Reflect.getOwnPropertyDescriptor(m.constructor, k);"],
      ["Object.getOwnPropertyDescriptor on a constructor by string key", 'Object.getOwnPropertyDescriptor(m["constructor"], k);'],
      ["Reflect.get of the constructor name off require.main", 'Reflect.get(require.main!, "constructor");'],
      ["Reflect.get of a folded constructor name off module", 'Reflect.get(module, "con" + "structor");'],
      ["real _load stays flagged beside a local module", 'const module = 1; (require.main!.constructor as any)._load("left-pad");'],
      ["real Module._load stays flagged beside a local module", 'const module = 1; import M from "node:module"; (M as any)._load("left-pad");'],
      ["_load read off another object", "other._load('x');"],
      ["Reflect.get with a loader name", "Reflect.get(other, '_load');"],
    ];
    for (const [label, form] of rows) expect(opaqueLoads(form), label).not.toEqual([]);
    const reads = [
      "const u = import.meta.url;", "const d = import.meta.dirname;", "const f = import.meta.filename;", "const e = process.env[name];", "const a = process.argv[2];",
      'const p = require.resolve.paths("m");', "const o = { module: 1 }; o.module;", "const m = pkg.manifest.module;", 'declare module "x" { export const y: number; }',
      'import { builtinModules } from "node:module"; const b = builtinModules.includes(name);',
      'export { builtinModules, isBuiltin } from "node:module";', 'const { builtinModules: bm } = require("node:module"); export const n = bm.length;',
      'export const b = (await import("node:module")).builtinModules;', 'export const c = require("node:module").builtinModules;',
      "const e = process.env[name]; const a = process.argv.slice(2); process.on('exit', () => 1); process.exitCode = 1;", 'const v = process["platform"];',
      'export const t = typeof process !== "undefined";', "export type P = typeof process; export function f(p: NodeJS.Process): void { void p; }",
      'import process from "node:process"; export const pid = process.pid;',
      'import { env } from "node:process"; export const home = env.HOME;', 'import { env, argv } from "node:process"; export const a = argv[2] ?? env["HOME"];',
      'import process, { env } from "node:process"; export const e = process.env[name] ?? env.X;', 'import * as P from "node:process"; export const pid = P.pid; export const e2 = P.env[name];',
      'import { default as proc } from "node:process"; export const pid = proc.pid;', 'const pr = await import("node:process"); export const a2 = pr.argv.length;',
      'const { env: penv } = await import("node:process"); export const h = penv.HOME;', 'export const e3 = require("node:process").env.HOME;',
      "export const a3 = globalThis.setTimeout; export const a4 = (globalThis as any).fetch; export const t2 = typeof globalThis;",
    ];
    for (const form of reads) expect(opaqueLoads(form), form).toEqual([]);
  });

  it("names that only look like loader internals are the file's own: a local module, a _cache field, a _load method, a string", () => {
    const own = [
      "const module = { job: (x: number) => x }; export const a = module.job(1);",
      "export function f(module: { name: string }): string { return module.name; }",
      "const Module = class {}; export const m = new Module();",
      "export class C { private _cache = new Map<string, number>(); get(k: string): number | undefined { return this._cache.get(k); } }",
      'export class D { async _load(): Promise<number> { return 1; } run(): Promise<number> { return this._load(); } }',
      'export const s = "mainModule";',
      "const _cache = new Map<string, number>(); export const n = _cache.size;",
      "export const o = { _cache: 1, _load(): number { return 2; }, mainModule: 3 };",
      "export function g(process: { argv: string[] }): number { return h(process); }",
      // A local that shadows only the references its own scope reaches.
      "export function f(process: { argv: string[]; [k: string]: unknown }, k: string): unknown { const p = process; return p[k] ?? process[k]; }",
      "try { go(); } catch (process) { stop(process); Reflect.get(process, 'x'); }",
      "export function f(): unknown { const process: Record<string, unknown> = {}; const p = process; return p[name]; }",
      "export const f = (globalThis: Record<string, unknown>, k: string): unknown => globalThis[k];",
      "export function f(module: Record<string, unknown>, k: string): unknown { return module[k]; }",
      "{ const process = { pid: 1 }; use(process); }", "for (const process of list) { use(process); }", "function f(): void { var process = 1; if (go()) { use(process); } }",
      "export class C { m(process: { argv: string[] }): number { return h(process); } }",
      "export class R8P { m(): number { return 1; } } export function r8f(process: R8P): number { return process.m(); }",
      "namespace R8Q { var process = 1; export const v = process; } export const r8g = R8Q.v;",
      'import module from "./job.js"; export const j = module.run();',
      'export class E { constructor(private readonly _load: () => number) {} go(): number { return this._load(); } }',
      'this["_cache"];',
      // Round 4 follow-ups: controls for each new rule.
      'import process = require("./job.js"); export const j = (process as any)[k]("x");',
      "export const C = class process { m(): unknown { return process; } };",
      "export const f = function process(): number { return process.length; };",
      "export const D = class process {}; export const d = new D();",
      "export function f(process: { dlopen: number; binding: number }): number { return process.dlopen + process.binding; }",
      "export const o = { dlopen: 1, binding: 2, _linkedBinding: 3 }; export const n = o.dlopen + o.binding + o._linkedBinding;",
      'export const p = process.platform; export const pid = process.pid; process.on("exit", () => 1);',
      'import { env } from "node:process"; export const h = env.HOME;',
      "export function g(eval2: number, Fn: number): number { return eval2 + Fn; }",
      "export const t: Function = () => 1; export type F = Function; export const fnName = (f: Function): string => f.name;",
      "export function run(Function: (s: string) => number): number { return Function('1'); }",
      "export function ev(eval: (s: string) => number): number { return eval('1'); }",
      "export const empty = new Function(); export const e2 = Function();",
      "export const w = new Worker(file); export const s = new Set([1]);",
      "export const a = Reflect.get(cfg, k); export const b = Object.getOwnPropertyDescriptor(cfg, k); export const c = Reflect.has(cfg, 'constructor'); export const keys = Object.keys(cfg);",
      "export class K { name(): unknown { return Reflect.get(this.constructor, 'x'); } }",
      "export const n = err.constructor.name; export const pr = Object.getPrototypeOf(err);",
      'export const q = Reflect.get(other, "constructor");',
    ];
    for (const form of own) expect(opaqueLoads(form), form).toEqual([]);
    // The failure says what to do when the flagged name is the file's own.
    expect(opaqueLoads("other._cache.get(1);")).toEqual(["_cache (looks like a loader internal; rename it if this is your own binding)"]);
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
