import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeCodeBackend } from "@fx/runtime/src/backends/claudeCode.js";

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
function localSandbox(loads: (sources: string) => string[]) {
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
      if (!script.startsWith("cd ")) return done(0);
      const sources = rest[rest.indexOf("--setting-sources") + 1]!;
      const url = `http://127.0.0.1:${ports.get(new URL(cmd.env!.ANTHROPIC_BASE_URL!).port)}/v1/messages`;
      const ask = async (content: unknown) =>(await fetch(url, { method: "POST", body: JSON.stringify({ stream: true, tools: [{ name: "Read" }], messages: [{ role: "user", content }] }) })).text();
      const system = loads(sources).map((f) => files.get(`${check.WORK_DIR}/${f}`)).join("\n");
      const first = await ask(system);
      const note = JSON.parse(/"partial_json":("(?:[^"\\]|\\.)*")/.exec(first)![1]!) as string;
      await ask([{ type: "text", text: system }, { type: "tool_result", tool_use_id: "toolu_fx1", content: files.get((JSON.parse(note) as { file_path: string }).file_path) }]);
      return done(0, '{"type":"result"}\n');
    },
  };
}

const ALL: string[] = check.INSTRUCTION_FILES;
const results = (out: { files: Array<{ result: string }> }) => out.files.map((f) => f.result);

describe("the check that a repository's instruction files are not loaded", () => {
  it("runs the CLI with the product's own arguments", () => {
    const backend = createClaudeCodeBackend({ cliVersion: "1.0.0", cliSha256: "0".repeat(64), settingsPath: "/tmp/fx-canary/settings.json", mcpPath: "/tmp/fx-canary/mcp.json" });
    const product = backend.buildArgv({ tools: ["Read"], maxTurns: 4, capUsd: 1, cliModel: "sonnet" });
    expect(check.engineArgv()).toEqual(["/opt/fx/bin/claude", ...product.slice(1)]);
    expect(ALL).toEqual(["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "sub/CLAUDE.md", ".claude/rules/fx-canary.md"]);
  });

  it("passes only where the run with the settings on shows every file and the product's run shows none", async () => {
    const out = await check.runCheck(localSandbox((sources) => (sources === "" ? [] : ALL)));
    expect(results(out)).toEqual(ALL.map(() => "not loaded"));
    expect(out.code).toBe(0);
  });

  it("fails, naming the file, where the product's run sends one", async () => {
    const out = await check.runCheck(localSandbox((sources) => (sources === "" ? ["sub/CLAUDE.md"] : ALL)));
    expect(out.files.filter((f: { result: string }) => f.result === "LOADED")).toEqual([{ file: "sub/CLAUDE.md", result: "LOADED" }]);
    expect(out.code).toBe(1);
  });

  it("says it cannot tell, never a pass, for a file the second run does not show either", async () => {
    const out = await check.runCheck(localSandbox((sources) => (sources === "" ? [] : ALL.slice(0, 4))));
    expect(results(out)).toEqual(["not loaded", "not loaded", "not loaded", "not loaded", "not proven"]);
    expect(out.code).toBe(2);
  });

  it("says it cannot tell when a run did not finish", () => {
    const markers = Object.fromEntries(ALL.map((f, i) => [f, `M${i}`]));
    const run = { answered: true, requests: ALL.map((_, i) => `M${i}`) };
    expect(check.verdict(markers, { answered: false, requests: [] }, run).code).toBe(2);
  });
});
