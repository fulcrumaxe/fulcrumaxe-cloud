/**
 * D#587 round 3 (CWE-426): the entry filter must run before ANY other module body, or a module that copies `process.env.PATH` when it is loaded keeps the raw value
 * (this happened in scripts/vm-doctor-host.mjs). Three checks: the bin's first import is the filter; no module the bin imports statically reads `process.env` at load
 * time (a module-scope read; reads inside a function run later and see the filtered value); and, in a bundle built the way scripts/build-sea.mjs builds it, the filter's module
 * is emitted straight after the modules it needs itself and before every other module.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = path.join(PACKAGE_DIR, "bin", "fx-runner.mjs");
const ENTRY_PATH = path.join(PACKAGE_DIR, "bin", "entryPath.mjs");

const rel = (file: string): string => path.relative(PACKAGE_DIR, file).split(path.sep).join("/");

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
}

/** The relative modules `file` imports or re-exports statically, in source order (a `.js` specifier names the `.ts` file beside it when there is one). */
function staticImports(file: string): string[] {
  const out: string[] = [];
  for (const stmt of parse(file).statements) {
    let spec: string | undefined;
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.importClause?.isTypeOnly === true) continue;
      spec = stmt.moduleSpecifier.text;
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
      spec = stmt.moduleSpecifier.text;
    }
    if (spec === undefined || !spec.startsWith(".")) continue;
    let target = path.resolve(path.dirname(file), spec);
    if (target.endsWith(".js") && existsSync(target.replace(/\.js$/, ".ts"))) target = target.replace(/\.js$/, ".ts");
    out.push(target);
  }
  return out;
}

/** Every module reachable from `entry` by static imports, in the order ES module evaluation runs their bodies (imports first, depth first, each once; `entry` last). */
function evaluationOrder(entry: string, seen = new Set<string>()): string[] {
  if (seen.has(entry)) return [];
  seen.add(entry);
  const order: string[] = [];
  for (const dep of staticImports(entry)) order.push(...evaluationOrder(dep, seen));
  order.push(entry);
  return order;
}

/** Where `file` touches the environment at load time: a `process.env` read, or an `env` imported from node:process, outside every function body. */
function moduleScopeEnvReads(file: string, text = readFileSync(file, "utf8")): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const hits: string[] = [];
  const at = (node: ts.Node): string => `${rel(file)}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`;
  const visit = (node: ts.Node, inFunction: boolean): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^(node:)?process$/.test(node.moduleSpecifier.text)) {
      const named = node.importClause?.namedBindings;
      if (named !== undefined && ts.isNamedImports(named) && named.elements.some((e) => (e.propertyName ?? e.name).text === "env")) hits.push(at(node));
    }
    if (!inFunction && ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && node.expression.text === "process") hits.push(at(node));
    const nowInFunction = inFunction || ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => visit(child, nowInFunction));
  };
  visit(source, false);
  return hits;
}

/** The modules whose load-time environment reads matter: every one the entry imports, except the entry itself (its own body runs after the filter) and the filter. */
const earlyModules = (): string[] => evaluationOrder(BIN).filter((file) => file !== BIN && file !== ENTRY_PATH);

describe("the entry filter runs before every other module body", () => {
  it("bin/fx-runner.mjs imports the filter first, before any other import", () => {
    const first = parse(BIN).statements.find((stmt) => ts.isImportDeclaration(stmt));
    expect(first !== undefined && ts.isImportDeclaration(first) && ts.isStringLiteral(first.moduleSpecifier) ? first.moduleSpecifier.text : undefined).toBe("./entryPath.mjs");
    expect(evaluationOrder(BIN).filter((file) => file !== ENTRY_PATH).length).toBeGreaterThan(50); // the walker really follows the graph
  });

  it("the filter module itself only filters the process's PATH and writes it back", () => {
    const text = readFileSync(ENTRY_PATH, "utf8");
    expect(text).toContain("filterProcessPath(entryPath, realUserTrust());");
    expect(text).toContain("else process.env.PATH = entryPath.PATH;");
    expect(text.indexOf("process.env.PATH")).toBeLessThan(text.indexOf("filterProcessPath("));
    expect(moduleScopeEnvReads(ENTRY_PATH).length).toBe(3); // the read, the delete and the write-back, all of PATH
  });

  it("no module the bin imports statically reads process.env when it is loaded (a copy taken there keeps the raw PATH)", () => {
    expect(earlyModules().flatMap((file) => moduleScopeEnvReads(file))).toEqual([]);
  });

  it("the guard catches the pattern that was fixed: a module-scope copy of PATH is a hit, the same read inside a function is not", () => {
    const doctor = path.join(PACKAGE_DIR, "scripts", "vm-doctor-host.mjs");
    expect(moduleScopeEnvReads(doctor, 'const ENV = { PATH: process.env.PATH ?? "", LC_ALL: "C" };\n')).toEqual(["scripts/vm-doctor-host.mjs:1"]);
    const other = path.join(PACKAGE_DIR, "x.mjs");
    expect(moduleScopeEnvReads(other, "const run = () => ({ PATH: process.env.PATH });\nexport function f(env = process.env) { return env; }\n")).toEqual([]);
    expect(moduleScopeEnvReads(other, 'import { env } from "node:process";\n').length).toBe(1);
  });

  it("in a bundle built the way scripts/build-sea.mjs builds it, the filter's module comes right after the modules it needs and before every other module", async () => {
    const result = await build({
      entryPoints: [BIN],
      absWorkingDir: PACKAGE_DIR,
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["@anthropic-ai/*", "playwright-core"],
      legalComments: "none",
      logLevel: "silent",
      define: { "import.meta.url": "undefined", __FX_BUILD_EPOCH__: '"0"', __FX_SIDECAR_DIGEST__: '""' },
    });
    const text = result.outputFiles[0]!.text;
    // esbuild writes one `// <path>` line ahead of each module's code, in the order the bodies run
    const emitted = [...text.matchAll(/^\/\/ ((?:bin|src|scripts)\/[^\n]+)$/gm)].map((m) => m[1]!);
    expect(emitted).toContain("bin/entryPath.mjs");
    const needed = new Set(evaluationOrder(ENTRY_PATH).map(rel)); // what the filter imports (they must run first), and the filter
    const bodies = [...new Set(emitted)]; // some modules carry two comment lines
    const filterIndex = bodies.indexOf("bin/entryPath.mjs");
    // every module before the filter is one the filter itself imports; every module after it is not (so each other module body, the entry's own first, runs after the filter)
    expect(bodies.slice(0, filterIndex).filter((name) => !needed.has(name))).toEqual([]);
    expect(bodies.slice(filterIndex + 1).filter((name) => needed.has(name))).toEqual([]);
    expect(bodies.indexOf("bin/fx-runner.mjs")).toBeGreaterThan(filterIndex);
    expect(bodies.length).toBeGreaterThan(needed.size + 50);
    // the filter's statements are in the bundle once, and after the last of its own imports
    expect(text.match(/filterProcessPath\(entryPath, realUserTrust\(\)\)/g)?.length).toBe(1);
  }, 60_000);
});
