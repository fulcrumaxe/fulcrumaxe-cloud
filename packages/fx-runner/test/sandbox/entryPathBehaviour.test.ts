/**
 * D#587, the behavioural half of the entry-filter guard (CWE-426). test/sandbox/entryPathOrder.test.ts reads source and bundle text; it cannot see a PATH read that
 * its walker does not follow (a workspace or bare import such as runner-protocol), one it does not match (an aliased `const { env: e } = process`) or one that runs inside a
 * module-scope function call. This test runs the real thing: the bin bundle, built the way scripts/build-sea.mjs builds it, is started under a preload that wraps
 * `process.env` in a Proxy and records the stack of every touch of PATH. The FIRST touch must come from bin/entryPath.mjs, whatever form any other module's read takes.
 * `--version` with FX_FORBID_MODEL_CALLS=1 makes the program print a line and exit, so nothing is spawned and no model or network request is made.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = path.join(PACKAGE_DIR, "bin", "fx-runner.mjs");

/**
 * Same options as scripts/build-sea.mjs and test/sandbox/entryPathOrder.test.ts, with one difference: `import.meta.url` is the bin's own file URL instead of `undefined`.
 * bin/fx-runner.mjs calls scriptPath() at load time when it is not the single executable, and that throws on `undefined`; the define changes no module order and no PATH read.
 */
async function buildBinBundle(): Promise<string> {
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
    define: { "import.meta.url": JSON.stringify(pathToFileURL(BIN).href), __FX_BUILD_EPOCH__: '"0"', __FX_SIDECAR_DIGEST__: '""' },
  });
  return result.outputFiles[0]!.text;
}

// The preload runs before the bundle. It swaps process.env for a Proxy that records the stack of each get, set, has, delete and enumeration that names PATH
// (an enumeration copies PATH, so it counts). The log goes to a file because the program under test owns stdout.
const PRELOAD = `
const fs = require("node:fs");
const log = process.env.FX_PATH_TRACE_FILE;
delete process.env.FX_PATH_TRACE_FILE;
const record = (op) => fs.appendFileSync(log, JSON.stringify({ op, stack: new Error().stack }) + "\\n");
const isPath = (key) => typeof key === "string" && key.toUpperCase() === "PATH";
process.env = new Proxy(process.env, {
  get(target, key) { if (isPath(key)) record("get"); return Reflect.get(target, key); },
  set(target, key, value) { if (isPath(key)) record("set"); return Reflect.set(target, key, value); },
  has(target, key) { if (isPath(key)) record("has"); return Reflect.has(target, key); },
  deleteProperty(target, key) { if (isPath(key)) record("delete"); return Reflect.deleteProperty(target, key); },
  ownKeys(target) { record("enumerate"); return Reflect.ownKeys(target); },
  getOwnPropertyDescriptor(target, key) { if (isPath(key)) record("describe"); return Reflect.getOwnPropertyDescriptor(target, key); },
});
`;

/**
 * `// <path>` lines esbuild writes ahead of each module: [line number, module path], in file order, plus every column-0 `// ` line that did not parse as a module path.
 * Paths hold `+` (pnpm store names such as `@tufjs+models@5.0.0`) and end in `.json` as well as in code extensions. A line that does not parse is returned, never skipped:
 * the caller fails on it, because a module missing from the table would hand its PATH reads to the module before it.
 */
function moduleStarts(bundle: string): { starts: Array<[number, string]>; unparsed: string[] } {
  const starts: Array<[number, string]> = [];
  const unparsed: string[] = [];
  bundle.split("\n").forEach((line, index) => {
    if (!line.startsWith("// ")) return;
    const m = /^\/\/ ((?:\.\.\/)*[\w@+./-]+\.(?:mjs|cjs|js|ts|tsx|json))$/.exec(line);
    if (m === null) unparsed.push(line);
    else starts.push([index + 1, m[1]!]);
  });
  return { starts, unparsed };
}

interface PathTouch {
  op: string;
  module: string;
}

/** Runs `bundleText` from a scratch directory inside the package under the recording preload and returns every PATH touch with the module its code is in. */
function runAndTracePath(bundleText: string): { touches: PathTouch[]; status: number | null; stdout: string; stderr: string } {
  const scratch = path.join(PACKAGE_DIR, "node_modules", ".cache");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, "entry-path-behaviour-"));
  try {
    const bundleFile = path.join(dir, "fx-runner.cjs");
    const preloadFile = path.join(dir, "preload.cjs");
    const logFile = path.join(dir, "trace.jsonl");
    writeFileSync(bundleFile, bundleText);
    writeFileSync(preloadFile, PRELOAD);
    writeFileSync(logFile, "");
    const run = spawnSync(process.execPath, ["--require", preloadFile, bundleFile, "--version"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? "", HOME: dir, FX_FORBID_MODEL_CALLS: "1", FX_PATH_TRACE_FILE: logFile },
    });
    const { starts, unparsed } = moduleStarts(bundleText);
    expect(unparsed, "every `// ` line in the bundle must parse as a module marker").toEqual([]);
    const touches: PathTouch[] = [];
    for (const raw of readFileSync(logFile, "utf8").split("\n")) {
      if (raw === "") continue;
      const entry = JSON.parse(raw) as { op: string; stack: string };
      let moduleName = "(outside the bundle)";
      for (const frame of entry.stack.split("\n")) {
        const m = /\(?([^()\s]+fx-runner\.cjs):(\d+):\d+\)?\s*$/.exec(frame);
        if (m === null) continue;
        const line = Number(m[2]);
        moduleName = [...starts].reverse().find(([from]) => from <= line)?.[1] ?? "(before the first module)";
        break;
      }
      touches.push({ op: entry.op, module: moduleName });
    }
    return { touches, status: run.status, stdout: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the entry filter is the first code to touch PATH when the real bundle runs", () => {
  it("the program starts, prints its version and the first PATH access of the whole process is bin/entryPath.mjs", async () => {
    const run = runAndTracePath(await buildBinBundle());
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/\d+\.\d+\.\d+/);
    expect(run.touches.length).toBeGreaterThan(0);
    expect(run.touches[0]).toEqual({ op: "get", module: "bin/entryPath.mjs" });
    // the filter reads once and writes the filtered value back; every touch up to and including that write-back is the filter's own
    const firstWrite = run.touches.findIndex((t) => t.op === "set" || t.op === "delete");
    expect(firstWrite).toBeGreaterThan(0);
    expect(run.touches.slice(0, firstWrite + 1).map((t) => t.module)).toEqual(Array(firstWrite + 1).fill("bin/entryPath.mjs"));
  }, 90_000);

  it("module markers with a plus in the path or a .json module parse, and an unrecognised marker is reported", () => {
    const parsed = moduleStarts(
      ["// ../../node_modules/.pnpm/@tufjs+models@5.0.0/node_modules/@tufjs/models/dist/base.js", "x;", "// package.json", "y;", "// vmhelper/internal/hardening/hardening.json"].join("\n"),
    );
    expect(parsed.unparsed).toEqual([]);
    expect(parsed.starts.map(([, name]) => name)).toEqual(["../../node_modules/.pnpm/@tufjs+models@5.0.0/node_modules/@tufjs/models/dist/base.js", "package.json", "vmhelper/internal/hardening/hardening.json"]);
    expect(moduleStarts("// some future format <stdin>").unparsed).toEqual(["// some future format <stdin>"]);
  });

  it("the recorder sees the forms the static guard misses: an aliased read and a module-scope IIFE are attributed to their own module", () => {
    const bundle = [
      "// bin/entryPath.mjs",
      "const entry = process.env.PATH;",
      "// src/aliased.ts",
      "const { env: e } = process; const copy = e.PATH;",
      "// src/iife.ts",
      "(() => process.env.PATH)();",
    ].join("\n");
    const run = runAndTracePath(bundle);
    expect(run.touches.map((t) => t.module)).toEqual(["bin/entryPath.mjs", "src/aliased.ts", "src/iife.ts"]);
  });
});
