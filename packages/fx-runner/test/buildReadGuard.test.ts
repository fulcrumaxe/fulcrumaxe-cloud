import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildReadGuardHook } from "../src/engines/claude/buildReadGuard.js";
import { guardTools, writeJobFiles } from "../src/engines/claude/settingsFile.js";
import { protectedPaths } from "../src/sandbox/sandboxSettings.js";

/**
 * The read guard of the build and review roles: their Read, Glob, Grep and LS run in the CLI, outside the shell sandbox. The made-up tree stands inside the package (not under the
 * shared temp directory) and holds the work folder, a named folder, a link into it from node_modules, and places a job must not reach.
 */
let root: string;
let ws: string;
let store: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(path.join(process.cwd(), ".fx-guard-"));
  ws = path.join(root, "work");
  store = path.join(root, "store");
  outside = path.join(root, "other project");
  for (const dir of [path.join(ws, "src", "app", "[...slug]"), path.join(ws, "node_modules"), path.join(store, "pkg"), outside]) mkdirSync(dir, { recursive: true });
  for (const file of [path.join(ws, "src", "a.ts"), path.join(ws, "src", "app", "[...slug]", "page.tsx"), path.join(ws, ".env"), path.join(store, "pkg", "package.json"), path.join(outside, ".env")]) writeFileSync(file, "made up\n");
  symlinkSync(path.join(store, "pkg"), path.join(ws, "node_modules", "pkg"));
  symlinkSync(outside, path.join(ws, "out-dir"));
  symlinkSync(path.join(outside, ".env"), path.join(ws, "out-file"));
  // Links inside the project, as a repository keeps them, and a folder a shell may have moved to that holds a way out.
  writeFileSync(path.join(ws, "AGENTS.md"), "made up\n");
  symlinkSync("AGENTS.md", path.join(ws, "CLAUDE.md"));
  symlinkSync("../CLAUDE.md", path.join(ws, "src", "twice"));
  mkdirSync(path.join(ws, "sub"));
  symlinkSync(outside, path.join(ws, "sub", "x"));
  symlinkSync(path.join(outside, ".env"), path.join(ws, "sub", "f"));
  symlinkSync(outside, path.join(ws, "sub", "-"));
  mkdirSync(path.join(ws, "app", "[id]"), { recursive: true });
  writeFileSync(path.join(ws, "app", "[id]", "page.tsx"), "made up\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 0 lets the call through, 2 refuses it. The command runs as the CLI runs a hook: by a shell, with the call on standard input. */
function ask(tool: string, input: Record<string, unknown>, ...from: [string | undefined] | []): number | null {
  const command = buildReadGuardHook(ws, [store], guardTools()).hooks[0]!.command;
  const cwd = from.length === 0 ? ws : from[0];
  // As the CLI sends a call: with the folder it is made from, before the tool's own input.
  const call = { session_id: "s", ...(cwd === undefined ? {} : { cwd }), tool_name: tool, tool_input: input, tool_use_id: "t" };
  return spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify(call), encoding: "utf8", timeout: 10_000 }).status;
}

describe("the build and review read guard", () => {
  it("allows the work folder (its .env and a catch-all route folder included), the named folder and a node_modules link into it", () => {
    for (const file of ["src/a.ts", ".env", "src/app/[...slug]/page.tsx", "src/not-there-yet.ts", "new/folder/x.ts", "node_modules/pkg/package.json"]) expect(ask("Read", { file_path: path.join(ws, file) }), file).toBe(0);
    expect(ask("Read", { file_path: path.join(store, "pkg", "package.json") })).toBe(0);
    expect(ask("Grep", { pattern: "x|{/etc}", path: path.join(ws, "node_modules", "pkg") })).toBe(0);
    expect(ask("Grep", { pattern: "x", glob: "*.{ts,tsx}" })).toBe(0);
    expect(ask("Glob", { pattern: "**/*.{ts,tsx}" })).toBe(0);
    expect(ask("Glob", { pattern: "src/{app,lib}/*.ts", path: ws })).toBe(0);
    expect(ask("LS", { path: ws })).toBe(0);
  });

  it("refuses everything else, by path, by link and by pattern", () => {
    expect(ask("Read", { file_path: path.join(outside, ".env") })).toBe(2);
    expect(ask("Read", { file_path: "/etc/hostname" })).toBe(2);
    expect(ask("Read", { file_path: path.join(ws, "out-dir", ".env") })).toBe(2);
    expect(ask("Read", { file_path: path.join(ws, "out-file") })).toBe(2);
    expect(ask("Read", { file_path: `${ws}/../other project/.env` })).toBe(2);
    expect(ask("Read", { file_path: "~/.ssh/id" })).toBe(2);
    expect(ask("Grep", { pattern: "made", path: outside })).toBe(2);
    expect(ask("Grep", { pattern: "made", path: root })).toBe(2);
    expect(ask("LS", { path: "/" })).toBe(2);
    for (const pattern of [`${outside}/*`, "/*", "/etc/hostname", "{/etc,src}/*", "{,}/etc/*", "src/{..,x}/*", "../*", "out-dir/*"]) expect(ask("Glob", { pattern }), pattern).toBe(2);
    expect(ask("Glob", { pattern: "*", path: outside })).toBe(2);
  });

  it("follows a link inside the project to where it ends, and takes an escaped bracket as the character it is", () => {
    for (const file of ["CLAUDE.md", "src/twice"]) expect(ask("Read", { file_path: path.join(ws, file) }), file).toBe(0);
    expect(ask("Grep", { pattern: "made", path: path.join(ws, "CLAUDE.md") })).toBe(0);
    for (const pattern of ["app/\\[id\\]/*.tsx", "app/[id]/*.tsx", "app/\\[id\\]/page.tsx", "app/(marketing)/*.tsx"]) expect(ask("Glob", { pattern }), pattern).toBe(0);
    for (const pattern of ["\\.\\./*", ".{.,x}/*", "+(/etc)/*", "[/]etc/*", "\\{/etc,x\\}/*"]) expect(ask("Glob", { pattern }), pattern).toBe(2);
  });

  it("takes a relative path from the folder the call is made from, not from the project folder", () => {
    const sub = path.join(ws, "sub");
    const calls: Array<[string, Record<string, unknown>]> = [["Grep", { pattern: "made", path: "x" }], ["Glob", { pattern: "*", path: "x" }], ["Glob", { pattern: "x/*" }], ["LS", { path: "x" }], ["LS", { path: "-" }], ["Read", { file_path: "x/.env" }], ["Read", { file_path: "f" }]];
    for (const [tool, input] of calls) expect(ask(tool, input, sub), `${tool} ${JSON.stringify(input)}`).toBe(2);
    expect(ask("Read", { file_path: "a.ts" }, path.join(ws, "src"))).toBe(0);
    expect(ask("Grep", { pattern: "made" }, path.join(ws, "src"))).toBe(0);
    // No folder, or one outside what the job may read: a relative path is refused, an absolute one is still judged.
    for (const cwd of [undefined, outside, "relative", `${ws}/sub/x`]) {
      expect(ask("Read", { file_path: "src/a.ts" }, cwd), String(cwd)).toBe(2);
      expect(ask("Grep", { pattern: "made" }, cwd), String(cwd)).toBe(2);
    }
    expect(ask("Read", { file_path: path.join(ws, "src", "a.ts") }, undefined)).toBe(0);
  });

  it("holds the edit tools to the work folder, whatever the size of the new text", () => {
    const big = 'line with "quotes" and a } brace\n'.repeat(20_000);
    for (const tool of ["Write", "Edit", "MultiEdit"]) {
      expect(ask(tool, { file_path: path.join(ws, "src", "new.ts"), content: big }), tool).toBe(0);
      expect(ask(tool, { file_path: path.join(ws, "CLAUDE.md"), content: big }), tool).toBe(0);
      expect(ask(tool, { file_path: path.join(ws, "out-file"), content: big }), tool).toBe(2);
      expect(ask(tool, { file_path: path.join(ws, "out-dir", "new"), content: big }), tool).toBe(2);
      // A named folder may be read and not written.
      expect(ask(tool, { file_path: path.join(store, "pkg", "package.json"), content: "x" }), tool).toBe(2);
      expect(ask(tool, { file_path: "f", content: "x" }, path.join(ws, "sub")), tool).toBe(2);
      expect(ask(tool, { content: big }), tool).toBe(2);
    }
    expect(ask("NotebookEdit", { notebook_path: path.join(ws, "n.ipynb"), new_source: "x" })).toBe(0);
    expect(ask("NotebookEdit", { notebook_path: path.join(outside, "n.ipynb"), new_source: "x" })).toBe(2);
  });

  it("lets this session read its own saved command output, and nothing else beside it", () => {
    // The layout the CLI uses under its config folder: <project>/<session>.jsonl, and <project>/<session>/tool-results/.
    const config = path.join(root, "cli-config", "projects", "-made-up");
    const results = path.join(config, "s-1", "tool-results");
    for (const dir of [results, path.join(config, "s-2", "tool-results")]) mkdirSync(dir, { recursive: true });
    for (const file of [path.join(results, "out.txt"), path.join(config, "s-2", "tool-results", "out.txt"), path.join(config, "s-1.jsonl"), path.join(root, "cli-config", ".credentials.json")]) writeFileSync(file, "made up\n");
    symlinkSync(path.join(outside, ".env"), path.join(results, "way-out"));
    const command = buildReadGuardHook(ws, [store], guardTools()).hooks[0]!.command;
    const run = (tool: string, input: Record<string, unknown>): number | null => {
      const call = { session_id: "s-1", transcript_path: path.join(config, "s-1.jsonl"), cwd: ws, tool_name: tool, tool_input: input, tool_use_id: "t" };
      return spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify(call), encoding: "utf8", timeout: 10_000 }).status;
    };
    expect(run("Read", { file_path: path.join(results, "out.txt") })).toBe(0);
    expect(run("Grep", { pattern: "made", path: results })).toBe(0);
    for (const file of [path.join(config, "s-2", "tool-results", "out.txt"), path.join(config, "s-1.jsonl"), path.join(root, "cli-config", ".credentials.json"), path.join(results, "way-out")]) {
      expect(run("Read", { file_path: file }), file).toBe(2);
    }
    expect(run("Grep", { pattern: "made", path: config })).toBe(2);
    expect(run("Write", { file_path: path.join(results, "out.txt"), content: "x" })).toBe(2);
  });

  it("reads a package in a real pnpm layout: the relative link under node_modules, into .pnpm", () => {
    // This checkout's own install: `packages/fx-runner/node_modules/vitest` is a link into the repository's `node_modules/.pnpm`.
    const repo = path.resolve(process.cwd(), "..", "..");
    const pkg = path.join(process.cwd(), "node_modules", "vitest");
    expect(lstatSync(pkg).isSymbolicLink()).toBe(true);
    const command = buildReadGuardHook(repo, [], guardTools()).hooks[0]!.command;
    const run = (tool: string, input: Record<string, unknown>): number | null =>
      spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name: tool, tool_input: input, tool_use_id: "t" }), encoding: "utf8", timeout: 10_000 }).status;
    expect(run("Read", { file_path: path.join(pkg, "package.json") })).toBe(0);
    expect(run("Grep", { pattern: "version", path: pkg })).toBe(0);
    expect(run("Glob", { pattern: "node_modules/vitest/*.json", path: process.cwd() })).toBe(0);
  });

  it("fails closed on a call it cannot read", () => {
    expect(ask("Bash", { command: "ls" })).toBe(2);
    expect(ask("Grep", { pattern: "x".repeat(20_000) })).toBe(2);
  });

  it("is in a build and a review job's settings, over the folders the sandbox block lets the job read", () => {
    for (const role of ["executor", "code-reviewer"]) {
      const jobDir = path.join(root, `job-${role}`);
      const { settings } = writeJobFiles(jobDir, ws, role, { enabled: true, filesystem: { allowRead: [ws, store] } }, protectedPaths({ home: path.join(root, "home"), stateDir: path.join(root, "state"), binaryDir: path.join(root, "bin") }));
      const file = settings as { disableAllHooks: boolean; hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; onFailure: string }> }> } };
      expect(file.disableAllHooks, role).toBe(false);
      expect(file.hooks.PreToolUse).toHaveLength(1);
      expect(file.hooks.PreToolUse[0]!.matcher).toBe("Read|Glob|Grep|LS|Edit|MultiEdit|Write|NotebookEdit");
      const hook = file.hooks.PreToolUse[0]!.hooks[0]!;
      expect(hook.onFailure).toBe("block");
      expect(hook.command).toMatch(/^unset .*; exec \/bin\/sh -c /);
      expect(hook.command).toContain(`fx-read-guard '${ws}' `);
      expect(hook.command.endsWith(`'${store}' '/nix/store'`)).toBe(true);
    }
  });
});
