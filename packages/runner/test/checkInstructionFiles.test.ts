import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeCodeBackend } from "@fx/runtime/src/backends/claudeCode.js";
import { INSTRUCTION_FILE_EXCLUDES } from "../src/agentConfig.js";

// A plain script, run by node with no build step: imported by path, so it has no declarations.
const check = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/check-instruction-files.mjs")).href);

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as { port: number };
    s.close(() => resolve(port));
  });
});

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A sandbox on this machine. The stand-in model is the script's own source, run by a real node process and asked over real HTTP. The CLI is
 * the one thing that is not real: it sends the text of the files `loads` names, reads the note when told to, and prints a result line.
 */
/** `loads` names what the CLI of one checkout sends: the sources it was given, whether its settings carry the exclusion, and the checkout. */
function localSandbox(loads: (sources: string, excluded: boolean, dir: string) => string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "fx-instr-"));
  dirs.push(dir);
  const files = new Map<string, string>();
  const ports = new Map<string, number>();
  const done = (exitCode: number, out = "") => ({ exitCode, stdout: async () => out });
  const local = (p: string) => path.join(dir, path.basename(p));
  return {
    writeFiles: async (list: Array<{ path: string; content: Buffer }>) => {
      for (const f of list) files.set(f.path, f.content.toString());
    },
    runCommand: async (cmd: { cmd: string; args: string[]; env?: Record<string, string>; detached?: boolean }) => {
      if (cmd.detached) {
        const [source, log, port, note] = cmd.args as [string, string, string, string];
        const real = await freePort();
        ports.set(port, real);
        writeFileSync(local(source), files.get(source)!);
        children.push(spawn(process.execPath, [local(source), local(log), String(real), note], { stdio: "inherit" }));
        return done(0);
      }
      const [, script, , ...rest] = cmd.args as [string, string, string, ...string[]];
      if (script.startsWith("for i in")) {
        const log = local(/-f (\S+)\.ready/.exec(script)![1]!);
        for (let i = 0; i < 100 && !existsSync(`${log}.ready`); i++) await new Promise((r) => setTimeout(r, 100));
        return done(existsSync(`${log}.ready`) ? 0 : 1);
      }
      if (script.startsWith("cat ")) {
        const log = local(script.split(" ")[1]!);
        return done(0, existsSync(log) ? readFileSync(log, "utf8") : "");
      }
      if (script.startsWith('ln -s ')) {
        const [target, link] = rest as [string, string];
        files.set(link, files.get(path.posix.join(path.posix.dirname(link), target))!);
        return done(0);
      }
      if (!script.startsWith("cd ")) return done(0);
      const sources = rest[rest.indexOf("--setting-sources") + 1]!;
      const url = `http://127.0.0.1:${ports.get(new URL(cmd.env!.ANTHROPIC_BASE_URL!).port)}/v1/messages`;
      const ask = async (content: unknown) =>(await fetch(url, { method: "POST", body: JSON.stringify({ stream: true, tools: [{ name: "Read" }], messages: [{ role: "user", content }] }) })).text();
      const dir = script.split(" ")[1]!;
      const system = loads(sources, rest[rest.indexOf("--settings") + 1]!.endsWith("-excluded.json"), dir).map((f) => files.get(`${dir}/${f}`)).join("\n");
      const first = await ask(system);
      const note = JSON.parse(/"partial_json":("(?:[^"\\]|\\.)*")/.exec(first)![1]!) as string;
      await ask([{ type: "text", text: system }, { type: "tool_result", tool_use_id: "toolu_fx1", content: files.get((JSON.parse(note) as { file_path: string }).file_path) }]);
      return done(0, '{"type":"result"}\n');
    },
  };
}

const CLAUDE: string[] = check.INSTRUCTION_FILES;
const AGENTS: string[] = check.AGENTS_FILES;
const ALL = [...CLAUDE, ...AGENTS];
const filesOf = (dir: string) => (dir === check.AGENTS_DIR ? AGENTS : CLAUDE);
type Out = { code: number; files: Array<Record<string, string>> };
const column = (out: Out, key = "result") => out.files.map((f) => f[key]);
const loaded = (out: Out) => out.files.filter((f) => f.result === "LOADED").map((f) => f.file);

describe("the check that a repository's instruction files are not loaded", () => {
  it("runs the CLI with the product's own arguments", () => {
    const backend = createClaudeCodeBackend({ cliVersion: "1.0.0", cliSha256: "0".repeat(64), settingsPath: "/tmp/fx-canary/settings.json", mcpPath: "/tmp/fx-canary/mcp.json" });
    const product = backend.buildArgv({ tools: ["Read"], maxTurns: 4, capUsd: 1, cliModel: "sonnet" });
    expect(check.engineArgv()).toEqual(["/opt/fx/bin/claude", ...product.slice(1)]);
    expect(check.EXCLUDES).toEqual(INSTRUCTION_FILE_EXCLUDES);
    expect(ALL).toEqual(["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "sub/CLAUDE.md", ".claude/rules/fx-canary.md", "sub/.hidden/CLAUDE.md", ".claude/rules/fx-linked.md", "AGENTS.md", ".claude/AGENTS.md", "sub/AGENTS.md"]);
  });

  it("passes only where the run with the settings on shows every file and the shipped run shows none, and says what today's arguments and the patterns do", async () => {
    const out = await check.runCheck(localSandbox((sources, excluded, dir) => (excluded ? [] : sources !== "" ? filesOf(dir) : dir === check.WORK_DIR ? ["sub/CLAUDE.md"] : [])));
    expect(column(out)).toEqual(ALL.map(() => "not loaded"));
    expect(column(out, "today")).toEqual(ALL.map((f) => (f === "sub/CLAUDE.md" ? "LOADED" : "not loaded")));
    expect(column(out, "patterns")).toEqual(ALL.map(() => "not loaded"));
    expect(out.code).toBe(0);
  });

  it("fails, naming the file, where the shipped run sends one, also from the checkout that has only AGENTS.md", async () => {
    const out = await check.runCheck(localSandbox((sources, _excluded, dir) => (sources !== "" ? filesOf(dir) : dir === check.AGENTS_DIR ? ["AGENTS.md"] : [])));
    expect(loaded(out)).toEqual(["AGENTS.md"]);
    expect(column(out, "patterns")).toEqual(ALL.map(() => "LOADED"));
    expect(out.code).toBe(1);
  });

  it("fails where the patterns keep a file out of nothing, even while the product's arguments leave it out anyway", async () => {
    const past = ["sub/.hidden/CLAUDE.md", ".claude/rules/fx-linked.md"];
    const out = await check.runCheck(localSandbox((sources, excluded, dir) => (sources === "" ? [] : !excluded ? filesOf(dir) : filesOf(dir).filter((f) => past.includes(f)))));
    expect(column(out)).toEqual(ALL.map(() => "not loaded"));
    expect(check.notExcluded(out.files)).toEqual(past);
    expect(out.code).toBe(1);
  });

  it("says it cannot tell, never a pass, for a file the run with the settings on does not show either", async () => {
    const out = await check.runCheck(localSandbox((sources, excluded, dir) => (sources !== "" && !excluded && dir === check.WORK_DIR ? CLAUDE : [])));
    expect(column(out)).toEqual(ALL.map((f) => (CLAUDE.includes(f) ? "not loaded" : "not proven")));
    expect(out.code).toBe(2);
  });

  it("says it cannot tell when a run did not finish", () => {
    const markers = Object.fromEntries(ALL.map((f, i) => [f, `M${i}`]));
    const run = { answered: true, requests: ALL.map((_, i) => `M${i}`) };
    const silent = { answered: false, requests: [] };
    expect(check.codeFor(check.judge(ALL, markers, { today: silent, excluded: silent, control: run, patterns: silent }))).toBe(2);
  });
});
