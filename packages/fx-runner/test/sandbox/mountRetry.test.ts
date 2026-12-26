/**
 * The one retry for a mount that went away while bubblewrap was binding it (`sandbox/mountRetry.ts`). The `bwrap` here is a stand-in script: it
 * fails the first N times with a given line on its error stream, and otherwise runs what follows `--`, so the runner's start mark and the command are
 * really run. The come-and-go mount itself is not reproduced by any test; `SEEN` is the message a CI run printed once.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorDetail } from "../../src/daemon/jobHandler.js";
import { bashSandboxUnusable } from "../../src/engines/claude/bashSandboxProbe.js";
import { EngineRefusal } from "../../src/engines/claude/refusal.js";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { STARTED_MARK, runWithMountRetry, vanishedMount, withStartMark } from "../../src/sandbox/mountRetry.js";
import { probeNestedMachine } from "../../src/sandbox/nestedProbe.js";
import { probeSandbox, type SandboxProbeInput } from "../../src/sandbox/probe.js";
import { bwrapCanCreateNamespaces } from "../helpers/bwrapProbe.js";
import { ROOT_TRUST, failing, fakeSandboxHost } from "../helpers/fakeSandboxHost.js";

const GONE = "/tmp/containerd-mount591516628";
const SEEN = `bwrap: Can't bind mount /oldroot/ on /newroot/: Unable to apply mount flags: remount /newroot${GONE}: Invalid argument`;
const OTHER = "bwrap: Can't create file /x: Read-only file system";
const ROOT_BIND = ["--ro-bind", "/", "/", "--bind", "/home/jane/ws", "/home/jane/ws"];

let dir: string;
let tools: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fxr-mount-"));
  tools = dir;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** A `bwrap` that fails its first `fails` runs with `error`; every run is counted. */
function standIn(fails: number, error: string): { bwrap: string; runs: () => number } {
  const bwrap = path.join(tools, "bwrap");
  const count = path.join(dir, "count");
  const message = path.join(dir, "message");
  writeFileSync(message, `${error}\n`);
  writeFileSync(count, "");
  writeFileSync(bwrap, `#!/bin/sh\necho >> '${count}'\nif [ "$(wc -l < '${count}')" -le ${fails} ]; then cat '${message}' >&2; exit 1; fi\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(bwrap, 0o755);
  return { bwrap, runs: () => readFileSync(count, "utf8").length };
}

const spawned = (file: string) => async (args: readonly string[]) => {
  const out = spawnSync(file, [...args], { encoding: "utf8", timeout: 20_000 });
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
};

describe("vanishedMount", () => {
  const args = [...ROOT_BIND, "--tmpfs", "/home/jane", "--", "true"];
  const line = (on: string, remount: string, reason = "Invalid argument"): string => `bwrap: Can't bind mount /oldroot${on} on /newroot${on}: Unable to apply mount flags: remount /newroot${remount}: ${reason}`;

  it("names the mount from the message a CI run printed", () => {
    expect(vanishedMount(args, `${SEEN}\n`)).toBe(GONE);
  });

  it.each([
    ["another reason", line("/", GONE, "Permission denied")],
    ["another error", OTHER],
    ["a second line", `${SEEN}\nsomething else`],
    ["a path we mounted ourselves", line("/", "/home/jane/ws")],
    ["a directory we hid", line("/", "/home/jane")],
    ["the bind itself", line("/home/jane/ws", "/home/jane/ws")],
    ["a path not below the bind", line("/home/jane/ws", GONE)],
    ["nothing", ""],
  ])("is not fooled by %s", (_what, stderr) => {
    expect(vanishedMount(args, stderr)).toBeUndefined();
  });
});

describe("runWithMountRetry over a stand-in bwrap", () => {
  const go = async (fails: number, error: string, script = 'echo ran >> "$0"') => {
    const tool = standIn(fails, error);
    const ran = path.join(dir, "ran");
    writeFileSync(ran, "");
    const seen: string[][] = [];
    const result = await runWithMountRetry([...ROOT_BIND, "--", "/bin/sh", "-c", script, ran], (args) => (seen.push(args), spawned(tool.bwrap)(args)));
    return { ...result, runs: tool.runs(), ran: readFileSync(ran, "utf8"), seen };
  };

  it("fails once: runs again with the same arguments, and the command runs exactly once", async () => {
    const out = await go(1, SEEN);
    expect(out.runs).toBe(2);
    expect(out.ran).toBe("ran\n");
    expect(out.outcome).toMatchObject({ code: 0, stderr: "" });
    expect(out.mount).toBeUndefined();
    expect(out.seen[1]).toEqual(out.seen[0]);
  });

  it("fails twice: no third run, the command never runs, and the mount is named", async () => {
    const out = await go(5, SEEN);
    expect(out.runs).toBe(2);
    expect(out.ran).toBe("");
    expect(out.mount).toBe(GONE);
    expect(out.outcome.code).toBe(1);
  });

  it("fails with another error: one run", async () => {
    const out = await go(5, OTHER);
    expect(out.runs).toBe(1);
    expect(out.mount).toBeUndefined();
    expect(out.outcome.stderr).toBe(`${OTHER}\n`);
  });

  it("a command that started and then printed the very same line is not run a second time", async () => {
    const out = await go(0, SEEN, `echo ran >> "$0"; printf '%s\\n' "bwrap: Can't bind mount /oldroot/ on /newroot/: Unable to apply mount flags: remount /newroot${GONE}: Invalid argument" >&2; exit 1`);
    expect(out.runs).toBe(1);
    expect(out.ran).toBe("ran\n");
    expect(out.outcome.stderr).toBe(`${SEEN}\n`);
    expect(out.outcome.stderr).not.toContain(STARTED_MARK);
  });

  it("without a command separator there is no mark, so there is no retry", async () => {
    let runs = 0;
    await runWithMountRetry(ROOT_BIND, async () => (runs++, { code: 1, stderr: SEEN }));
    expect(runs).toBe(1);
  });
});

describe("the callers", () => {
  const input = (): SandboxProbeInput => ({ platform: "linux", home: "/home/jane", stateDir: "/home/jane/.fx-runner", binaryDir: "/opt/engine", searchPath: `${tools}:${process.env["PATH"] ?? ""}` });
  /** A fake machine whose sandbox tool is the stand-in, really run. */
  const machine = (tool: { bwrap: string }) => ({ ...fakeSandboxHost(), run: async (_command: string, args: readonly string[]) => ({ ...(await spawned(tool.bwrap)(args)), timedOut: false }) });
  beforeEach(() => {
    writeFileSync(path.join(tools, "socat"), "#!/bin/sh\n");
    chmodSync(path.join(tools, "socat"), 0o755);
    vi.stubEnv("PATH", `${tools}:${process.env["PATH"] ?? ""}`);
  });

  it("the sandbox probe (doctor, the runner's start) passes after one vanished mount", async () => {
    const tool = standIn(1, SEEN);
    expect(await probeSandbox(input(), machine(tool))).toEqual({ ok: true, tool: "bubblewrap" });
    expect(tool.runs()).toBe(2);
  });

  it("the sandbox probe fails after two, and says which mount", async () => {
    const tool = standIn(5, SEEN);
    const result = await probeSandbox(input(), machine(tool));
    expect(result).toMatchObject({ ok: false, reason: "probe_failed_other" });
    expect(result.ok ? "" : result.detail).toContain(`twice: the mount at ${GONE}`);
    expect(tool.runs()).toBe(2);
  });

  it.each([
    ["one vanished mount", 1, SEEN, false, 2],
    ["two", 5, SEEN, `the sandbox could not be set up, twice: the mount at ${GONE} went away while bubblewrap was binding it`, 2],
    ["another bwrap error", 5, OTHER, true, 1],
  ] as const)("the check before a job starts, with %s", async (_what, fails, error, verdict, runs) => {
    const tool = standIn(fails, error);
    const run = (_file: string, args: readonly string[]) => spawned(tool.bwrap)(args);
    const answer = await bashSandboxUnusable({ permissions: { deny: [] } }, "/ws", { PATH: tools }, path.join(dir, "scratch"), run, trustIo(ROOT_TRUST));
    expect(answer).toBe(verdict);
    expect(tool.runs()).toBe(runs);
  });

  it("the job's end says the sentence in this machine's log", () => {
    const line = errorDetail(new EngineRefusal("sandbox_unusable", `the mount at ${GONE} went away`));
    expect(line).toBe(`: sandbox_unusable; why="the mount at ${GONE} went away"`);
    expect(errorDetail(new EngineRefusal("sandbox_unusable"))).toBe(": sandbox_unusable");
  });

  it("doctor's nested test retries without adding the shell line, and blames no profile for a vanished mount", async () => {
    standIn(0, SEEN); // only has to be there to be found: the fake host answers for it
    const host = fakeSandboxHost({ outcome: failing(SEEN) });
    const out = await probeNestedMachine({ platform: "linux", home: "/home/jane", stateDir: "/home/jane/.fx-runner", binaryPath: undefined, searchPath: tools }, host);
    expect(out.verdict).toMatchObject({ kind: "unknown", detail: expect.stringContaining(GONE) });
    expect(host.calls).toHaveLength(2);
    expect(host.calls[1]!.args).toEqual(host.calls[0]!.args);
    expect(host.calls[0]!.args).not.toContain("fx-start");
  });
});

const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => spawnSync(candidate, ["--version"]).status === 0);

describe("a view that does not bind the whole machine", () => {
  const smallest = ["--ro-bind", "/nix/store", "/nix/store", "--", "/nix/store/x/bin/nix", "print-dev-env"];

  it("gets no shell line in front, and is not retried: it need not hold /bin/sh", async () => {
    const calls: string[][] = [];
    const out = await runWithMountRetry(smallest, async (args) => {
      calls.push(args);
      return { code: 1, stdout: "", stderr: SEEN };
    });
    expect(withStartMark(smallest)).toEqual(smallest);
    expect(calls).toEqual([smallest]);
    expect(out.mount).toBeUndefined();
  });
});

describe.skipIf(BWRAP === undefined || !bwrapCanCreateNamespaces(BWRAP))("the start mark under the real bubblewrap", () => {
  const args = (...command: string[]): string[] => ["--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--", ...command];

  it("changes nothing for the command: its arguments, its output and its exit status", async () => {
    const out = await runWithMountRetry(args("/bin/sh", "-c", 'printf "%s|" "$@"; exit 7', "x", "a b", "$HOME", ""), spawned(BWRAP!));
    expect(out.outcome).toEqual({ code: 7, stdout: "a b|$HOME||", stderr: "" });
    expect(out.mount).toBeUndefined();
  });

  it("starts the program of a view that holds no /bin/sh", async () => {
    const binds = ["/nix/store", "/usr", "/lib", "/lib64"].filter((dir) => existsSync(dir)).flatMap((dir) => ["--ro-bind", dir, dir]);
    const program = realpathSync(spawnSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim());
    const out = await runWithMountRetry(["--unshare-user", ...binds, "--", program, "-c", "test ! -e /bin/sh && echo ran-without-it"], spawned(BWRAP!));
    expect(out.outcome).toMatchObject({ code: 0, stdout: "ran-without-it\n" });
  });

  it("is printed before the command runs", () => {
    const out = spawnSync(BWRAP!, withStartMark(args("/bin/sh", "-c", "echo after >&2")), { encoding: "utf8" });
    expect(out.stderr).toBe(`${STARTED_MARK}\nafter\n`);
  });
});
