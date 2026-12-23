import { execFileSync, spawn } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VERIFY_ANSWER_MAX_BYTES,
  VERIFY_ANSWER_MAX_OUTPUT_CHARS,
  VERIFY_ANSWER_SCRIPT,
  parseVerifyAnswerOutput,
  sandboxAnswerEnvelope,
  verifyAnswerCommand,
} from "../src/sandboxAnswer.js";
import { FX_AGENT_MCP_PATH, SANDBOX_VERIFY_METHOD, agentSettingsFor, cliToolSetFor, toolsForRole } from "../src/agentConfig.js";
import { FX_VERIFY_ANSWER_PATH, sandboxVerifyMcpConfig } from "../src/sandboxVerify.js";
import { createVercelSandboxPort, type SdkCommand, type SdkSandbox } from "../src/vercelSandboxPort.js";

/** D#6 P4b: the answer file read out of a sandbox. The command is the real script, run by node against real files. */
const ORIGIN = "https://app.example.test";
const CONFIG = JSON.stringify(sandboxVerifyMcpConfig({ method: SANDBOX_VERIFY_METHOD, baseUrl: ORIGIN }));
const ANSWER = JSON.stringify({ journeys: [], note: "é" });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function box(answer: string | Buffer | null = ANSWER): { dir: string; answer: string; config: string } {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "p4b-")));
  dirs.push(dir);
  mkdirSync(path.join(dir, "verify"));
  const file = path.join(dir, "verify", "answer.json");
  if (answer !== null) writeFileSync(file, answer, { mode: 0o600 });
  writeFileSync(path.join(dir, "mcp.json"), CONFIG);
  return { dir, answer: file, config: path.join(dir, "mcp.json") };
}
const run = (b: { answer: string; config: string }) =>
  execFileSync(process.execPath, ["-e", VERIFY_ANSWER_SCRIPT, b.answer, String(VERIFY_ANSWER_MAX_BYTES), b.config], { encoding: "utf8", timeout: 20_000, maxBuffer: 8 * VERIFY_ANSWER_MAX_BYTES });
const read = (b: { answer: string; config: string }) => parseVerifyAnswerOutput(run(b));

describe("the read command", () => {
  it("returns the file and the address the browser server was given", () => {
    expect(read(box())).toEqual({ ok: true, origin: ORIGIN, answer: JSON.parse(ANSWER) });
    expect(verifyAnswerCommand().args.slice(2)).toEqual([FX_VERIFY_ANSWER_PATH, String(VERIFY_ANSWER_MAX_BYTES), FX_AGENT_MCP_PATH]);
  });

  it("a missing file is missing", () => {
    expect(run(box(null))).toBe("missing");
  });

  it("refuses a symbolic link, a second hard link and a linked directory", () => {
    const soft = box(null);
    writeFileSync(path.join(soft.dir, "real.json"), ANSWER);
    symlinkSync(path.join(soft.dir, "real.json"), soft.answer);
    expect(run(soft)).toBe("link");

    const hard = box(null);
    writeFileSync(path.join(hard.dir, "real.json"), ANSWER);
    linkSync(path.join(hard.dir, "real.json"), hard.answer);
    expect(run(hard)).toBe("link");

    const parent = box();
    symlinkSync(path.join(parent.dir, "verify"), path.join(parent.dir, "other"));
    expect(run({ ...parent, answer: path.join(parent.dir, "other", "answer.json") })).toBe("link");
  });

  it("refuses a directory and a pipe, without waiting for a writer", () => {
    const d = box(null);
    mkdirSync(d.answer);
    expect(run(d)).toBe("not_file");
    const p = box(null);
    execFileSync("mkfifo", [p.answer]);
    expect(run(p)).toBe("not_file");
  });

  it("reads up to the bound and no further", () => {
    const pad = (size: number) => `{"journeys":[],"p":"${"x".repeat(size - 22)}"}`;
    expect(pad(VERIFY_ANSWER_MAX_BYTES).length).toBe(VERIFY_ANSWER_MAX_BYTES);
    expect(read(box(pad(VERIFY_ANSWER_MAX_BYTES))).ok).toBe(true);
    expect(run(box(pad(VERIFY_ANSWER_MAX_BYTES + 1)))).toBe("too_large");
  });

  it("an unreadable file is unreadable", () => {
    const b = box();
    chmodSync(b.answer, 0o000);
    if (process.getuid?.() !== 0) expect(run(b)).toBe("unreadable");
  });
});

describe("the command's output, checked again", () => {
  const out = (body: string | Buffer, origin = ORIGIN) => `ok ${origin} ${Buffer.from(body).toString("base64")}`;
  it.each([
    ["not JSON", out("{"), "malformed"],
    ["not UTF-8", out(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])), "malformed"],
    ["a model's sentence", out("All journeys pass."), "malformed"],
    ["no journeys", out('{"verdict":"pass"}'), "malformed"],
    ["not an address", out(ANSWER, "undefined"), "malformed"],
    ["another scheme", out(ANSWER, "http://app.example.test"), "unreadable"],
    ["a fourth word", `${out(ANSWER)} x`, "unreadable"],
    ["nothing", "", "unreadable"],
    ["a longer body than the bound", out(Buffer.alloc(VERIFY_ANSWER_MAX_BYTES + 3, 0x20)), "too_large"],
    ["more output than the bound", "x".repeat(VERIFY_ANSWER_MAX_OUTPUT_CHARS + 1), "too_large"],
  ])("refuses %s", (_label, output, reason) => {
    expect(parseVerifyAnswerOutput(output)).toEqual({ ok: false, reason });
  });

  it("the stored record names the run", () => {
    expect(sandboxAnswerEnvelope("r1", { ok: false, reason: "missing" })).toEqual({ fx_sandbox_answer: { v: 1, run_id: "r1", problem: "missing" } });
  });
});

describe("who can write the file", () => {
  it("the model has no built-in tool and only browser tools", () => {
    expect(cliToolSetFor("deploy-verifier", SANDBOX_VERIFY_METHOD)).toEqual([]);
    expect(toolsForRole("deploy-verifier", SANDBOX_VERIFY_METHOD).every((t) => t.startsWith("mcp__fxverify__"))).toBe(true);
    const permissions = agentSettingsFor("deploy-verifier", [], SANDBOX_VERIFY_METHOD).permissions as { defaultMode: string; deny: string[] };
    expect(permissions.defaultMode).toBe("dontAsk");
    expect(permissions.deny).toEqual(expect.arrayContaining(["Bash", "Write", "Edit", "NotebookEdit", "Task"]));
  });
});

/**
 * The part of @vercel/sandbox 3.5.1 the read uses, as strict as the real one about what matters here: `runCommand` on a stopped sandbox would resume it (counted),
 * `logs()` yields text in pieces of any size, and the command runs as a process with its own exit code. Sandbox paths are mapped into a temporary directory.
 */
function sdkWith(b: { answer: string; config: string }, knobs: { status?: string; flood?: boolean; hang?: boolean; exit?: number; throws?: boolean } = {}) {
  const seen = { gets: [] as boolean[], commands: 0, resumed: 0, kills: 0 };
  const sandbox = {
    name: "rn-box",
    status: knobs.status ?? "running",
    currentSession: () => ({ sessionId: "s1" }),
    async runCommand(params: { cmd: string; args: string[]; detached: true }): Promise<SdkCommand> {
      seen.commands += 1;
      if (sandbox.status !== "running") seen.resumed += 1;
      if (knobs.throws) throw new Error("provider failure");
      expect(params.detached).toBe(true);
      expect(params.cmd).toBe("/opt/fx/bin/node");
      const map: Record<string, string> = { [FX_VERIFY_ANSWER_PATH]: b.answer, [FX_AGENT_MCP_PATH]: b.config };
      const child = spawn(process.execPath, params.args.map((a) => map[a] ?? a), { stdio: ["ignore", "pipe", "ignore"] });
      const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(knobs.exit ?? code ?? 1)));
      return {
        async *logs() {
          if (knobs.hang) await new Promise<never>(() => undefined);
          if (knobs.flood) for (;;) yield { stream: "stdout", data: "A".repeat(65_536) };
          child.stdout.setEncoding("utf8");
          for await (const chunk of child.stdout) yield { stream: "stdout", data: chunk as string };
        },
        wait: async () => ({ exitCode: await exited }),
        kill: async () => {
          seen.kills += 1;
          child.kill();
        },
      };
    },
  };
  const sdk = {
    get: async (p: { resume?: boolean }) => (seen.gets.push(p.resume === true), sandbox as unknown as SdkSandbox),
    create: async () => Promise.reject(new Error("unused")),
  } as unknown as NonNullable<Parameters<typeof createVercelSandboxPort>[0]["sdk"]>;
  const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk, callTimeoutMs: 2_000 });
  return { seen, readAnswer: () => port.readVerifyAnswer!({ runId: "r1", sandboxName: "rn-box" }) };
}

describe("the Vercel port's readVerifyAnswer", () => {
  it("reads the file through one command without resuming", async () => {
    const s = sdkWith(box());
    expect(await s.readAnswer()).toEqual({ ok: true, origin: ORIGIN, answer: JSON.parse(ANSWER) });
    expect(s.seen).toEqual({ gets: [false], commands: 1, resumed: 0, kills: 0 });
  });

  it("never runs a command in a stopped sandbox", async () => {
    const s = sdkWith(box(), { status: "stopped" });
    expect(await s.readAnswer()).toEqual({ ok: false, reason: "sandbox_stopped" });
    expect(s.seen.commands).toBe(0);
  });

  it("stops collecting at the output bound and kills the command", async () => {
    const s = sdkWith(box(), { flood: true });
    expect(await s.readAnswer()).toEqual({ ok: false, reason: "too_large" });
    expect(s.seen.kills).toBe(1);
  }, 20_000);

  it.each([
    ["a command that never answers", { hang: true }, 1],
    ["a command that fails", { exit: 1 }, 0],
    ["a provider failure", { throws: true }, 0],
  ])("%s is unreadable, not a throw", async (_label, knobs, kills) => {
    const s = sdkWith(box(), knobs);
    expect(await s.readAnswer()).toEqual({ ok: false, reason: "unreadable" });
    expect(s.seen.kills).toBe(kills);
  }, 20_000);
});

describe("the answer as it is stored", () => {
  const origin = "https://app.example.test";
  it("replaces what jsonb refuses, in texts and in names: NUL and half characters", () => {
    const envelope = sandboxAnswerEnvelope("r", { ok: true, origin, answer: { journeys: ["a\u0000b", "c\ud83d", "\u{1F600}"], "k\u0000": 1 } });
    expect(envelope).toMatchObject({ fx_sandbox_answer: { answer: { journeys: ["a\ufffdb", "c\ufffd", "\u{1F600}"], "k\ufffd": 1 } } });
  });
  it("refuses an answer nested too deeply", () => {
    const deep = JSON.parse(`${"[".repeat(100_000)}${"]".repeat(100_000)}`) as unknown;
    expect(sandboxAnswerEnvelope("r", { ok: true, origin, answer: { journeys: deep } })).toMatchObject({ fx_sandbox_answer: { problem: "malformed" } });
  });
});
