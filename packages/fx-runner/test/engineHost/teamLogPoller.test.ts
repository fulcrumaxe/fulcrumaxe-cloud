/**
 * D#587 bug 71: the host runs the engine's team-log poll itself (a fake script stands in; no process is started here).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHostInbox } from "../../src/engineHost/hostInbox.js";
import type { ProcessSpec } from "../../src/engineHost/inboxReader.js";
import { createTeamLogPoller, GH_CALL_TIMEOUT_S, loggableTail, MISSING_SAY_EVERY_MS, POLL_EVERY_MS, POLL_TIMEOUT_MS, STDERR_LOG_MAX, type TeamLogPoller } from "../../src/engineHost/teamLogPoller.js";
import { createTicker, type Ticker } from "../../src/engineHost/ticks.js";

const uid = process.getuid?.() ?? -1;
const START = Date.parse("2026-12-10T12:00:00.000Z");
const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

describe("createTeamLogPoller", () => {
  const checkout = "/work/engine";
  const run = (existing: string[], runProcess: (s: ProcessSpec) => Promise<boolean>, logs: string[] = [], layout: 1 | 2 | null = 1): TeamLogPoller =>
    createTeamLogPoller({ stateDir: "/state", checkout, env: { PATH: "/bin" }, runProcess, scriptExists: (f) => existing.includes(f), layout: () => layout, log: (l) => logs.push(l) });

  it("runs the poll script with fixed argv, the checkout as cwd, the state dir and the script's own gh limit in the env, and the poll limit, then the plan snapshot", async () => {
    const specs: ProcessSpec[] = [];
    const poller = run([`${checkout}/scripts/engine-team-log-poll.py`, `${checkout}/scripts/engine-plan-snapshot.py`], async (s) => (specs.push(s), true));
    expect(await poller.run()).toBe(true);
    expect(specs).toHaveLength(2);
    expect(specs[0]).toEqual({ file: "python3", args: [`${checkout}/scripts/engine-team-log-poll.py`], cwd: checkout, env: { PATH: "/bin", AUTONOMOUS_TEAM_STATE_DIR: "/state", ENGINE_TEAM_LOG_GH_TIMEOUT: String(GH_CALL_TIMEOUT_S) }, timeoutMs: POLL_TIMEOUT_MS, report: expect.any(Function) });
    expect(specs[1]?.args).toEqual([`${checkout}/scripts/engine-plan-snapshot.py`, "--if-changed"]);
  });

  // D#587 bug 118: the script's default for one gh call is 120 s and the host's limit for the whole run was 60 s, so a slow gh was always killed by the host before the script could give its own error.
  it("D#587 bug 118: the host's limit for the whole poll is longer than the limit it sets for one gh call, and a limit the host environment already names is kept", async () => {
    expect(POLL_TIMEOUT_MS).toBeGreaterThan(GH_CALL_TIMEOUT_S * 1000 * 2);
    const specs: ProcessSpec[] = [];
    const poller = createTeamLogPoller({ stateDir: "/state", checkout, env: { PATH: "/bin", ENGINE_TEAM_LOG_GH_TIMEOUT: "7" }, runProcess: async (s) => (specs.push(s), true), scriptExists: () => true, layout: () => 1 });
    await poller.run();
    expect(specs[0]?.env["ENGINE_TEAM_LOG_GH_TIMEOUT"]).toBe("7");
  });

  it("D#587 bug 118: a failed run logs how it ended and the redacted, bounded, one-line last of its error output; the same reason is not said twice, a new one is", async () => {
    const logs: string[] = [];
    let next: { code: number | null; timedOut: boolean; stderr: string } = { code: 1, timedOut: false, stderr: "engine-team-log-poll: RuntimeError\n" };
    const poller = createTeamLogPoller({
      stateDir: "/state",
      checkout,
      env: {},
      runProcess: async (s) => (s.report?.(next), false),
      scriptExists: (f) => f.endsWith("engine-team-log-poll.py"),
      layout: () => 1,
      log: (l) => logs.push(l),
      redact: (t) => t.split("sekrit-value-1").join("[redacted]"),
    });
    await poller.run();
    await poller.run();
    expect(logs).toEqual(["the engine's team-log poll failed or timed out (it exited with code 1; its error output: engine-team-log-poll: RuntimeError); it is tried again later"]);
    next = { code: null, timedOut: true, stderr: "" };
    await poller.run();
    expect(logs[1]).toBe("the engine's team-log poll failed or timed out (it ran out of time); it is tried again later");
    next = { code: 2, timedOut: false, stderr: "x ghp_abcdef0123456789 y sekrit-value-1 Bearer abcdefgh12345678 password=hunter2 github_pat_11ABCDEFG0xyz_Qrstuvw ftp://deploy:s3cr3tpw@host.example/x" };
    await poller.run();
    expect(logs[2]).toContain("[redacted]");
    for (const secret of ["ghp_abcdef", "sekrit-value-1", "abcdefgh12345678", "hunter2", "github_pat_11", "11ABCDEFG0xyz", "s3cr3tpw", "deploy:"]) expect(logs.join("\n")).not.toContain(secret);
  });

  it("loggableTail redacts a bare x-access-token:<plain value> outside any URL", () => {
    const line = loggableTail("fatal: auth failed for x-access-token:plainSecretValue123 on push");
    expect(line).not.toContain("plainSecretValue123");
    expect(line).toContain("[redacted]");
  });

  it("loggableTail redacts the whole text BEFORE it cuts, so the cut can never leave half a token", () => {
    const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
    // the token ends 270 characters before the end, so a cut to the last 300 characters would keep 30 of its characters if the cut came first
    const text = `${"x ".repeat(100)}${token}${" y".repeat(135)}`;
    const line = loggableTail(text);
    expect(line).not.toContain("A1b2C3");
    expect(line).not.toContain("ghp_");
    expect(line.startsWith("...")).toBe(true);
    // a registered secret and a URL credential in the same position are also gone
    const plain = "plainsecretvalue0123456789abcdef";
    const cut = loggableTail(`${"x ".repeat(100)}${plain} https://u:pw9876543@h.example/${" y".repeat(130)}`, (t) => t.split(plain).join("[redacted]"));
    expect(cut).not.toContain("plainsecret");
    expect(cut).not.toContain("pw9876543");
  });

  it("loggableTail: one line, no control characters, cut to the last STDERR_LOG_MAX characters, empty for none", () => {
    expect(loggableTail("")).toBe("");
    expect(loggableTail("a\nb\u0000c")).toBe("a b c");
    expect(loggableTail("z".repeat(STDERR_LOG_MAX * 3))).toBe(`...${"z".repeat(STDERR_LOG_MAX)}`);
  });

  it("a missing script (older engine) runs nothing and says so, again after the rate limit (never silent for good)", async () => {
    const logs: string[] = [];
    const specs: ProcessSpec[] = [];
    const clock = { t: 1_000 };
    const poller = createTeamLogPoller({ stateDir: "/state", checkout, env: {}, runProcess: async (s) => (specs.push(s), true), scriptExists: () => false, layout: () => 1, log: (l) => logs.push(l), now: () => clock.t });
    expect(await poller.run()).toBe(false);
    expect(await poller.run()).toBe(false);
    expect(specs).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(".fulcrumaxe/engine/scripts");
    expect(logs[0]).toContain("engine-team-log-poll.py is not in the folder");
    expect(logs[0]).not.toMatch(/both|first|second/);
    clock.t += MISSING_SAY_EVERY_MS - 1;
    await poller.run();
    expect(logs).toHaveLength(1);
    clock.t += 1;
    await poller.run();
    expect(logs).toHaveLength(2);
  });

  // D#587 bug 116: the cloud-installed engine (layout 2) keeps its scripts under .fulcrumaxe/engine/scripts; `<checkout>/scripts` does not exist there.
  it("layout 2: runs the poll and the plan snapshot from <checkout>/.fulcrumaxe/engine/scripts when <checkout>/scripts does not exist", async () => {
    const specs: ProcessSpec[] = [];
    const dir = `${checkout}/.fulcrumaxe/engine/scripts`;
    const poller = run([`${dir}/engine-team-log-poll.py`, `${dir}/engine-plan-snapshot.py`], async (s) => (specs.push(s), true), [], 2);
    expect(await poller.run()).toBe(true);
    expect(specs.map((s) => s.args)).toEqual([[`${dir}/engine-team-log-poll.py`], [`${dir}/engine-plan-snapshot.py`, "--if-changed"]]);
    expect(specs[0]?.cwd).toBe(checkout);
  });

  it("layout 1 runs from scripts/ and never from .fulcrumaxe/engine/scripts, even when a script is planted there (CWE-73); layout 2 never falls back to scripts/", async () => {
    const specs: ProcessSpec[] = [];
    const both = [`${checkout}/scripts/engine-team-log-poll.py`, `${checkout}/.fulcrumaxe/engine/scripts/engine-team-log-poll.py`];
    await run(both, async (s) => (specs.push(s), true), [], 1).run();
    expect(specs.map((s) => s.args)).toEqual([[`${checkout}/scripts/engine-team-log-poll.py`]]);
    specs.length = 0;
    await run([both[1] as string], async (s) => (specs.push(s), true), [], 1).run(); // only the planted one exists: nothing runs
    expect(specs).toEqual([]);
    await run(both, async (s) => (specs.push(s), true), [], 2).run();
    expect(specs.map((s) => s.args)).toEqual([[`${checkout}/.fulcrumaxe/engine/scripts/engine-team-log-poll.py`]]);
    specs.length = 0;
    await run([both[0] as string], async (s) => (specs.push(s), true), [], 2).run();
    expect(specs).toEqual([]);
    await run(both, async (s) => (specs.push(s), true), [], null).run(); // an unknown layout runs nothing
    expect(specs).toEqual([]);
  });

  it("looks the script up at each run: an engine installed after the host started is found at the next cycle", async () => {
    const present: string[] = [];
    const specs: ProcessSpec[] = [];
    const poller = run(present, async (s) => (specs.push(s), true), [], 2);
    expect(await poller.run()).toBe(false);
    present.push(`${checkout}/.fulcrumaxe/engine/scripts/engine-team-log-poll.py`);
    expect(await poller.run()).toBe(true);
    expect(specs).toHaveLength(1);
  });

  it("a failing or throwing script returns false, logs once and never throws", async () => {
    const logs: string[] = [];
    let mode: "fail" | "throw" = "fail";
    const poller = run([`${checkout}/scripts/engine-team-log-poll.py`], async () => {
      if (mode === "throw") throw new Error("/secret/path boom");
      return false;
    }, logs);
    expect(await poller.run()).toBe(false);
    mode = "throw";
    expect(await poller.run()).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("/secret");
  });

  it("with no runner or no checkout nothing runs", async () => {
    expect(await createTeamLogPoller({ stateDir: "/s", checkout: "", env: {}, runProcess: async () => true }).run()).toBe(false);
    expect(await createTeamLogPoller({ stateDir: "/s", checkout, env: {} }).run()).toBe(false);
  });
});

describe("the ticker runs the poller", () => {
  let dir: string;
  let ticker: Ticker;
  let t: { now: number };
  let runs: number;
  let release: (() => void) | undefined;
  let hold: boolean;
  let sent: string[];
  let readerRuns: number;
  let readerPending: boolean;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "fx-b71-"));
    t = { now: START };
    runs = 0;
    hold = false;
    release = undefined;
    sent = [];
    readerRuns = 0;
    readerPending = false;
    const poller: TeamLogPoller = {
      run: async () => {
        runs++;
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        return true;
      },
    };
    ticker = createTicker({
      send: (text) => (sent.push(text), true),
      touch: () => true,
      emit: () => undefined,
      now: () => t.now,
      after: () => () => undefined,
      settings: () => ({}),
      localClock: () => ({ date: "2026-12-10", hhmm: "10:00" }),
      credentialMode: () => "subscription",
      repoGhId: 1,
      gate: () => undefined,
      inbox: openHostInbox(dir, uid),
      teamLogPoller: poller,
      reader: {
        pending: () => readerPending,
        run: async () => {
          readerRuns++;
          readerPending = false;
          return true;
        },
      },
    });
  });
  afterEach(() => {
    ticker.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs on the first poll, then at most once per 90 s", async () => {
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    t.now += POLL_EVERY_MS - 1;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    t.now += 2;
    ticker.poll();
    await settle();
    expect(runs).toBe(2);
  });

  it("never runs two at once", async () => {
    hold = true;
    ticker.poll();
    await settle();
    t.now += POLL_EVERY_MS * 2;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    release?.();
    await settle();
    ticker.poll();
    await settle();
    expect(runs).toBe(2);
  });

  it("does not run during a turn, and runs once right after the turn ends", async () => {
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    ticker.request("loop");
    ticker.poll();
    await settle();
    expect(sent).toHaveLength(1);
    t.now += POLL_EVERY_MS * 3;
    ticker.poll();
    await settle();
    expect(runs).toBe(1); // a turn is in flight
    ticker.onTurn({ ok: true });
    await settle();
    expect(runs).toBe(2); // right after the turn, though 90 s has not passed since the last run
  });

  it("the inbox reader does not start while the poll runs, and runs as soon as it ends", async () => {
    hold = true;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    readerPending = true; // a command arrives during the poll
    t.now += 1000;
    ticker.poll();
    await settle();
    expect(readerRuns).toBe(0);
    release?.();
    await settle();
    expect(readerRuns).toBe(1); // promptly, not at the next 90 s
  });
});
