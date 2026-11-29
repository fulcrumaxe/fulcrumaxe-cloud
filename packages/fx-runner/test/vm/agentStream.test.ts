import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unixSocketsRefused } from "../helpers/needsHostSockets.js";
import { socketTmpRoot } from "../helpers/tmpRoot.js";
import { AgentClient, ExecStream, viaUnixSocket, type StreamItem } from "./helpers/agentClient.js";

/**
 * The agent's streaming exec and native kill (D#587 B-1b), checked with the agent's own code on a Unix socket (`--unix`), no VM. FX_TEST_AGENT_PY
 * points the run at a mutated copy, which is how each guard here was checked (a mutant must turn a test red).
 */
const GUEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "infra", "microvm-image", "guest");
const AGENT = process.env["FX_TEST_AGENT_PY"] ?? path.join(GUEST_DIR, "agent.py");
const bin = (name: string): string => {
  const found = (process.env["PATH"] ?? "").split(path.delimiter).map((d) => path.join(d, name)).find((f) => existsSync(f));
  if (found === undefined) throw new Error(`${name} is not on PATH`);
  return found;
};
const hasPython = spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"]).status === 0;
const hasSetsid = (process.env["PATH"] ?? "").split(path.delimiter).some((d) => d !== "" && existsSync(path.join(d, "setsid")));
if (!hasSetsid) console.info("[skip] setsid is not on PATH here (util-linux): the case that starts a descendant in its own session skips; hosted CI has it");
const skip = !hasPython || unixSocketsRefused();
const HOST_PATH = { PATH: process.env["PATH"] ?? "" };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/**
 * Every wait on a real condition (a file a command writes, a process that ends) gets this generous ceiling: it only bounds a test that would otherwise hang, so a busy
 * host (a full Gate 1 beside other suites) costs time, not a verdict. The cases that prove a bound on the agent itself (a timeout, a grace) say so where they assert it.
 */
const WAIT_MS = 30_000;
async function waitFile(file: string, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} did not appear within ${ms} ms`);
    await sleep(10);
  }
}

/** The agent, with Popen made slow when `slowStart` is set, so a kill can be made to arrive while a command is still starting. */
async function startAgent(dir: string, name: string, slowStart = false, env: Record<string, string> = {}): Promise<{ proc: ChildProcess; client: AgentClient; connect: () => Promise<net.Socket> }> {
  const sock = path.join(dir, `${name}.sock`);
  const wrapper = path.join(dir, `${name}.py`);
  // A slow start is held until the test releases it (a gate file), not for a fixed second: the test says when it is "inside the start" and when the start may go on.
  const entered = path.join(dir, `${name}.entered`);
  const gate = path.join(dir, `${name}.go`);
  writeFileSync(wrapper, `import os, subprocess, sys, time\nsys.path.insert(0, ${JSON.stringify(path.dirname(AGENT))})\nimport agent\nreal = subprocess.Popen\n\ndef slow(*a, **k):\n    open(${JSON.stringify(entered)}, "w").close()\n    end = time.time() + 120\n    while not os.path.exists(${JSON.stringify(gate)}) and time.time() < end:\n        time.sleep(0.01)\n    return real(*a, **k)\n\n${slowStart ? "subprocess.Popen = slow\n" : ""}sys.argv = ["agent.py", "--unix", ${JSON.stringify(sock)}]\nagent.main()\n`);
  const proc = spawn("python3", ["-I", wrapper], { stdio: "ignore", env: { ...process.env, ...env } });
  await waitFile(sock);
  const connect = viaUnixSocket(sock);
  return { proc, client: new AgentClient(connect), connect };
}

const stateOf = (pid: string): string => {
  try {
    return /^\d+ \(.*\) (\S)/.exec(readFileSync(path.join("/", "proc", pid, "stat"), "utf8"))?.[1] ?? "gone";
  } catch {
    return "gone";
  }
};
async function waitGone(pid: string): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  let state = stateOf(pid);
  while (!["gone", "Z"].includes(state) && Date.now() < deadline) {
    await sleep(25);
    state = stateOf(pid);
  }
  return state;
}
const hwmKb = (pid: number): number => Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
const exits = (items: StreamItem[]): StreamItem[] => items.filter((i) => i.ev === "exit");

describe.skipIf(skip)("agent.py streaming exec and kill", () => {
  let dir: string;
  let a: Awaited<ReturnType<typeof startAgent>>;
  let slow: Awaited<ReturnType<typeof startAgent>>;
  let stall: Awaited<ReturnType<typeof startAgent>>;
  const live: ExecStream[] = [];
  const open = async (agent: typeof a, header: Record<string, unknown>, stdin?: Buffer): Promise<ExecStream> => {
    const s = await ExecStream.open(agent.connect, header, stdin);
    live.push(s);
    return s;
  };
  /** Starts a command on the slow agent and returns once the agent is inside its Popen (the start is under way and the id is registered), held there until `releaseStart`. */
  const holdStart = async (id: string, argv: string[]): Promise<ExecStream> => {
    rmSync(path.join(dir, "slow.entered"), { force: true });
    rmSync(path.join(dir, "slow.go"), { force: true });
    const s = await open(slow, { id, argv });
    await waitFile(path.join(dir, "slow.entered"));
    return s;
  };
  const releaseStart = (): void => writeFileSync(path.join(dir, "slow.go"), "");
  beforeAll(async () => {
    dir = mkdtempSync(path.join(socketTmpRoot(), "fx-stream-"));
    a = await startAgent(dir, "a");
    slow = await startAgent(dir, "slow", true);
    stall = await startAgent(dir, "stall", false, { FX_AGENT_STALL_S: "1" });
  });
  afterAll(() => {
    for (const s of live) s.socket.destroy();
    a.proc.kill("SIGKILL");
    slow.proc.kill("SIGKILL");
    stall.proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it("advertises the streaming ops without changing the protocol number", async () => {
    expect(await a.client.ping()).toEqual({ ok: true, proto: 1, caps: ["exec_stream", "kill", "token"] });
  });

  it("delivers stdout and stderr as ordered frames while the process runs, and the exit exactly once at the end", async () => {
    // Streaming is proved by order, not by a clock: the command writes one line, then blocks until the test has READ that frame and opens the next gate. A buffering agent would
    // deliver nothing until the command ended, so the test would never get its first frame to open the gate (it fails at the ceiling instead). The gates also fix the order in which
    // the two pipes are written, which a fixed sleep between writes only made likely.
    const gates = Array.from({ length: 6 }, (_, i) => path.join(dir, `order1.gate${i}`));
    const wait = (g: string): string => `while [ ! -e ${g} ]; do ${bin("sleep")} 0.01; done`;
    const script = ["1", "2", "3"].map((n, i) => `echo o${n}; ${wait(gates[2 * i]!)}; echo e${n} >&2; ${wait(gates[2 * i + 1]!)}`).join("; ");
    const s = await open(a, { id: "order1", env: HOST_PATH, argv: [bin("sh"), "-c", `${script}; exit 4`] });
    const items: StreamItem[] = [];
    for (let i = 0; i < 6; i++) {
      const frame = await s.next();
      expect(frame, `frame ${i}`).toMatchObject({ ev: "data", stream: i % 2 === 0 ? "stdout" : "stderr", seq: i });
      items.push(frame!);
      expect(exits(items), "no exit before the command is let go").toEqual([]);
      writeFileSync(gates[i]!, "");
    }
    items.push(...(await s.all()));
    const data = items.filter((i) => i.ev === "data") as Array<Extract<StreamItem, { ev: "data" }>>;
    expect(data.map((d) => `${d.stream}:${d.data.toString().trim()}`)).toEqual(["stdout:o1", "stderr:e1", "stdout:o2", "stderr:e2", "stdout:o3", "stderr:e3"]);
    expect(items.map((i) => (i as { seq: number }).seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(exits(items)).toEqual([{ ev: "exit", seq: 6, exit: 4, signal: null, timed_out: false }]);
    expect(items[items.length - 1]!.ev).toBe("exit");
  });

  it("feeds stdin, reports a program that cannot start, a signal and a timeout, each with one exit frame", async () => {
    const cat = await (await open(a, { id: "stdin1", argv: [bin("cat")] }, Buffer.from("piped"))).all();
    expect(Buffer.concat(cat.filter((i) => i.ev === "data").map((i) => (i as { data: Buffer }).data)).toString()).toBe("piped");
    expect(exits(cat)).toMatchObject([{ exit: 0 }]);
    expect(await (await open(a, { id: "nope1", argv: ["/nonexistent/tool"] })).all()).toMatchObject([{ ev: "exit", exit: 127 }]);
    expect(await (await open(a, { id: "sig1", argv: [bin("sh"), "-c", "kill -9 $$"] })).all()).toMatchObject([{ ev: "exit", exit: null, signal: 9 }]);
    const t0 = Date.now();
    const timed = await (await open(a, { id: "to1", argv: [bin("sleep"), "30"], timeout_s: 0.3 })).all();
    expect(timed).toMatchObject([{ ev: "exit", exit: null, signal: 9, timed_out: true }]);
    expect(Date.now() - t0, "ended by its own 0.3 s timeout, not by the 30 s sleep").toBeLessThan(25_000);
  });

  it("a command that closes its output but keeps running still ends with its own exit code; a grandchild that outlives the leader is killed with it", async () => {
    expect(await (await open(a, { id: "closed1", env: HOST_PATH, argv: [bin("sh"), "-c", `exec >&- 2>&-; ${bin("sleep")} 0.6; exit 5`] })).all()).toMatchObject([{ ev: "exit", exit: 5, signal: null }]);
    const pidFile = path.join(dir, "orphan.pid");
    const t0 = Date.now();
    const items = await (await open(a, { id: "orphan1", argv: [bin("sh"), "-c", `${bin("sleep")} 30 & echo $! > ${pidFile}; exit 0`] })).all();
    expect(exits(items)).toMatchObject([{ exit: 0 }]);
    expect(Date.now() - t0, "the stream ended on the leader's exit, not when the 30 s grandchild did").toBeLessThan(25_000);
    expect(["gone", "Z"]).toContain(await waitGone(readFileSync(pidFile, "utf8").trim()));
  });

  // `setsid` (util-linux) is what puts the descendant in its own session. A host whose PATH lacks it cannot make that descendant at all, so the case skips there and says so.
  it.skipIf(!hasSetsid)("a descendant that left the process group is still ended by the timeout, by a kill and by the leader's exit, and the stream ends within a bound", async () => {
    const setsid = bin("setsid");
    const trickle = (pidFile: string): string => `${setsid} ${bin("sh")} -c 'trap "" PIPE; echo $$ > ${pidFile}; while :; do printf x 2>/dev/null; ${bin("sleep")} 0.1; done'`;
    const pidOf = async (file: string): Promise<string> => {
      await waitFile(file);
      await sleep(50);
      return readFileSync(file, "utf8").trim();
    };
    // (1) the leader waits for it; timeout_s 2 must end the stream, and the escapee, in bounded time
    const p1 = path.join(dir, "esc1.pid");
    const t1 = Date.now();
    const timed = await (await open(a, { id: "esc1", timeout_s: 2, argv: [bin("sh"), "-c", `${trickle(p1)} & wait`] })).all();
    expect(exits(timed)).toMatchObject([{ timed_out: true }]);
    expect(Date.now() - t1, "bounded: the escapee writes forever").toBeLessThan(WAIT_MS);
    expect(["gone", "Z"]).toContain(await waitGone(await pidOf(p1)));
    // (2) the leader exits at once and the escapee keeps writing: the stream ends POST_EXIT_S after the exit, whatever arrives
    const p2 = path.join(dir, "esc2.pid");
    const t2 = Date.now();
    const left = await (await open(a, { id: "esc2", timeout_s: 60, argv: [bin("sh"), "-c", `${trickle(p2)} & ${bin("sleep")} 0.3; exit 0`] })).all();
    expect(exits(left)).toMatchObject([{ exit: 0, timed_out: false }]);
    expect(Date.now() - t2, "bounded: the escapee writes forever").toBeLessThan(WAIT_MS);
    expect(["gone", "Z"]).toContain(await waitGone(await pidOf(p2)));
    // (3) kill reaches it: SIGKILL must end the command although the escapee is outside the group
    const p3 = path.join(dir, "esc3.pid");
    const s3 = await open(a, { id: "esc3", timeout_s: 60, argv: [bin("sh"), "-c", `${trickle(p3)} & wait`] });
    const escapee = await pidOf(p3);
    expect(await a.client.kill("esc3", "SIGKILL")).toMatchObject({ ok: true, signalled: true });
    const t3 = Date.now();
    expect(exits(await s3.all())).toMatchObject([{ signal: 9 }]);
    expect(Date.now() - t3, "bounded: the escapee writes forever").toBeLessThan(WAIT_MS);
    expect(["gone", "Z"]).toContain(await waitGone(escapee));
  }, 120_000);

  it("a start that fails leaves no record: kill says unknown_id and the id can be used again", async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["nul1", { argv: ["a\u0000b"] }],
      ["nul2", { argv: [bin("echo")], cwd: "/tmp\u0000x" }],
      ["nul3", { argv: [bin("echo")], env: { K: "v\u0000" } }],
      ["cwd1", { argv: [bin("echo")], cwd: 5 }],
      ["env1", { argv: [bin("echo")], env: { "A=B": "v" } }],
      ["ent1", { argv: ["/nonexistent/tool"] }],
      ["dir1", { argv: [bin("echo")], cwd: path.join(dir, "no-such-dir") }],
    ];
    const started = async (): Promise<number> => ((await a.client.counters()) as { agent: { exec: number } }).agent.exec;
    for (const [id, extra] of bad) {
      const before = await started();
      await (await open(a, { id, ...extra })).all();
      // what is refused before a command is registered is not counted as started; only a spawn that fails (a missing program or directory) is
      expect((await started()) - before, id).toBe(id.startsWith("ent") || id.startsWith("dir") ? 1 : 0);
      expect(await a.client.kill(id), id).toMatchObject({ ok: false, code: "unknown_id" });
      expect(await (await open(a, { id, argv: [bin("echo"), "again"] })).all(), id).toMatchObject([{ ev: "data" }, { ev: "exit", exit: 0 }]);
    }
  });

  it("a kill during start keeps the strongest signal: KILL is not weakened by a later TERM", async () => {
    const s = await holdStart("strong1", [bin("sleep"), "30"]);
    expect(await slow.client.kill("strong1", "SIGKILL")).toMatchObject({ signalled: true });
    expect(await slow.client.kill("strong1", "SIGTERM")).toMatchObject({ signalled: true });
    releaseStart();
    expect(await s.all()).toMatchObject([{ ev: "exit", signal: 9 }]);
  });

  it("keeps the last 256 finished commands, oldest first out, and never forgets a running one", async () => {
    const keep = await open(a, { id: "keep1", argv: [bin("sleep"), "60"] });
    for (let batch = 0; batch < 15; batch++) {
      await Promise.all(Array.from({ length: 20 }, async (_, i) => (await open(a, { id: `ev${batch * 20 + i}`, argv: [bin("sh"), "-c", "exit 0"] })).all()));
    }
    expect(await a.client.kill("ev0")).toMatchObject({ ok: false, code: "unknown_id" });
    expect(await a.client.kill("ev299")).toMatchObject({ ok: true, signalled: false, exit: 0 });
    expect(await a.client.kill("keep1", "SIGKILL")).toMatchObject({ ok: true, signalled: true });
    await keep.all();
  }, 60_000);

  it("never signals a command whose leader has been reaped", () => {
    const script = `import sys, subprocess, signal, time\nsys.path.insert(0, ${JSON.stringify(path.dirname(AGENT))})\nimport agent\np = subprocess.Popen([${JSON.stringify(bin("sleep"))}, "30"], start_new_session=True)\nentry = {"id": "u", "proc": p, "pending": None, "result": {"exit": 0}}\nagent.signal_group(entry, signal.SIGKILL)\ntime.sleep(0.4)\nprint("alive" if p.poll() is None else "dead")\np.kill()\n`;
    expect(spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" }).stdout.trim()).toBe("alive");
  });

  it("kills a command whose reader stops reading for STALL_S", async () => {
    const pidFile = path.join(dir, "stall.pid");
    await ExecStream.open(stall.connect, { id: "stall1", argv: [bin("sh"), "-c", `echo $$ > ${pidFile}; exec ${bin("yes")}`] }).then((s) => live.push(s));
    // STALL_S is 1 s here. Wait on the event (the command's process ends) without sending it anything: asking earlier would signal the command ourselves and the recorded signal would be ours.
    await waitFile(pidFile);
    expect(["gone", "Z"]).toContain(await waitGone(readFileSync(pidFile, "utf8").trim()));
    let r: Record<string, unknown> = {};
    for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; await sleep(25)) {
      r = await stall.client.kill("stall1");
      if (r["signalled"] === false) break;
    }
    expect(r).toMatchObject({ ok: true, signalled: false, signal: 9 });
  }, 90_000);

  it("stops after GRACE_BYTES of output once the leader has gone, long before the wall-clock bound", async () => {
    const t0 = Date.now();
    const items = await (await open(a, { id: "grace1", argv: [bin("sh"), "-c", `${bin("yes")} & exit 0`] })).all();
    expect(exits(items)).toMatchObject([{ exit: 0 }]);
    // POST_EXIT_S is 5 s: a stream that ended on GRACE_BYTES ends well inside it, one that ran to the wall-clock bound does not. The bound stays under 5 s because that is the claim.
    expect(Date.now() - t0).toBeLessThan(4500);
  });

  it("holds backpressure with 10 MB and a slow reader: the child blocks and the agent's memory stays flat", async () => {
    const marker = path.join(dir, "producer-done");
    const total = 10 << 20;
    const before = hwmKb(a.proc.pid!);
    const s = await open(a, { id: "big1", argv: [bin("sh"), "-c", `${bin("head")} -c ${total} /dev/zero; echo done > ${marker}`] });
    let got = 0;
    const first = (await s.next()) as Extract<StreamItem, { ev: "data" }>;
    got += first.data.length;
    // the reader goes quiet: the agent may hold one chunk, the kernel a few hundred KB, and the producer must still be stuck on its pipe
    await sleep(1500);
    expect(existsSync(marker), "the producer ran to the end while nobody read: output is being buffered").toBe(false);
    expect(hwmKb(a.proc.pid!) - before).toBeLessThan(3000);
    // a slow drain: a short pause every few frames
    let frames = 0;
    let largest = first.data.length;
    for (let e = await s.next(); e !== null && e.ev === "data"; e = await s.next()) {
      got += e.data.length;
      largest = Math.max(largest, e.data.length);
      if (++frames % 40 === 0) await sleep(20);
      if (got >= total) break;
    }
    expect(got).toBe(total);
    expect(largest, "a frame carries at most 64 KiB").toBeLessThanOrEqual(65536);
    // A frame is whatever the pipe holds when the agent reads: 64 KiB while the child outruns the reader, but only the producer's own 8 KiB writes when a busy host lets the agent keep up,
    // so the frame count (160 up to 1280) depends on load. What is guarded is "read in large chunks, not byte-sized or 4 KiB ones": an average frame of at least 6 KiB.
    expect(frames, "frames are read in large chunks, not byte-sized ones").toBeLessThan(total / 6144);
    expect(exits(await s.all())).toMatchObject([{ exit: 0, signal: null }]);
    expect(existsSync(marker)).toBe(true);
    expect(hwmKb(a.proc.pid!) - before, "the agent's peak memory grew with the output").toBeLessThan(3000);
  }, 60_000);

  it("kill signals the command's whole process group, and the exit arrives once on the stream", async () => {
    const pidFile = path.join(dir, "gc.pid");
    const bare = path.join(dir, "gc-bare.pid"); // a group member that cleared its environment: only the group signal reaches it
    const s = await open(a, { id: "k1", argv: [bin("sh"), "-c", `${bin("sleep")} 30 & echo $! > ${pidFile}; ${bin("env")} -i ${bin("sleep")} 30 & echo $! > ${bare}; wait`] });
    await waitFile(pidFile);
    await waitFile(bare);
    await sleep(100);
    const grandchild = readFileSync(pidFile, "utf8").trim();
    const bareChild = readFileSync(bare, "utf8").trim();
    expect(await a.client.kill("k1")).toEqual({ ok: true, signalled: true });
    const items = await s.all();
    expect(exits(items)).toMatchObject([{ exit: null, signal: 15, timed_out: false }]);
    expect(["gone", "Z"]).toContain(await waitGone(grandchild));
    expect(["gone", "Z"]).toContain(await waitGone(bareChild));
    // SIGKILL by name, on a command that ignores TERM
    const stubborn = await open(a, { id: "k2", env: HOST_PATH, argv: [bin("sh"), "-c", "trap '' TERM; echo up; while :; do sleep 1; done"] });
    expect(await stubborn.next()).toMatchObject({ ev: "data", data: Buffer.from("up\n") });
    expect(await a.client.kill("k2", "SIGTERM")).toMatchObject({ signalled: true });
    await sleep(300);
    expect(await a.client.kill("k2", "SIGKILL")).toMatchObject({ signalled: true });
    expect(exits(await stubborn.all())).toMatchObject([{ signal: 9 }]);
  });

  it("a kill that arrives while the command is still starting takes effect as soon as the process exists", async () => {
    const t0 = Date.now();
    const s = await holdStart("start1", [bin("sleep"), "30"]); // the agent is inside Popen, which the wrapper holds back
    expect(await slow.client.kill("start1", "SIGKILL")).toEqual({ ok: true, signalled: true });
    releaseStart();
    expect(await s.all()).toMatchObject([{ ev: "exit", exit: null, signal: 9 }]);
    expect(Date.now() - t0, "ended by the kill, not by the 30 s sleep").toBeLessThan(25_000);
  });

  it("a kill after the command has ended signals nothing and returns the recorded result, every time", async () => {
    const s = await open(a, { id: "done1", argv: [bin("sh"), "-c", "exit 7"] });
    expect(exits(await s.all())).toMatchObject([{ exit: 7 }]);
    for (let i = 0; i < 2; i++) expect(await a.client.kill("done1")).toEqual({ ok: true, signalled: false, exit: 7, signal: null, timed_out: false });
    const done2Pid = path.join(dir, "done2.pid");
    const killed = await open(a, { id: "done2", argv: [bin("sh"), "-c", `echo $$ > ${done2Pid}; exec ${bin("sleep")} 30`] });
    await waitFile(done2Pid);
    await a.client.kill("done2", "SIGKILL");
    await killed.all();
    expect(await a.client.kill("done2")).toEqual({ ok: true, signalled: false, exit: null, signal: 9, timed_out: false });
  });

  it("answers a closed error for an unknown, malformed or reused id and for a signal it does not allow", async () => {
    expect(await a.client.kill("never-ran")).toMatchObject({ ok: false, code: "unknown_id" });
    for (const id of ["", "a b", "x".repeat(65), "../etc", 7 as unknown as string]) expect(await a.client.kill(id), JSON.stringify(id)).toMatchObject({ ok: false, code: "bad_id" });
    expect(await a.client.kill("done1", "SIGSEGV")).toMatchObject({ ok: false, code: "bad_signal" });
    expect(await a.client.kill("done1", 9 as unknown as string)).toMatchObject({ ok: false, code: "bad_signal" });
    for (const id of [undefined, "", "a/b", "y".repeat(65)]) expect(await (await open(a, { id, argv: [bin("echo")] })).all(), String(id)).toMatchObject([{ ev: "error", header: { ok: false, code: "bad_id" } }]);
    const dupPid = path.join(dir, "dup1.pid");
    const busy = await open(a, { id: "dup1", argv: [bin("sh"), "-c", `echo $$ > ${dupPid}; exec ${bin("sleep")} 30`] });
    await waitFile(dupPid);
    expect(await (await open(a, { id: "dup1", argv: [bin("echo")] })).all()).toMatchObject([{ ev: "error", header: { ok: false, code: "duplicate_id" } }]);
    expect(await (await open(a, { id: "done1", argv: [bin("echo")] })).all()).toMatchObject([{ ev: "error", header: { code: "duplicate_id" } }]);
    await a.client.kill("dup1", "SIGKILL");
    await busy.all();
  });

  it("kills the command when the host disconnects or stops reading, so nothing outlives its reader", async () => {
    const pidFile = path.join(dir, "yes.pid");
    const s = await open(a, { id: "gone1", argv: [bin("sh"), "-c", `echo $$ > ${pidFile}; exec ${bin("yes")}`] });
    await s.next();
    s.socket.destroy();
    // Wait on the real event (the command's process ends) without sending it anything: a poll by `kill` would itself
    // deliver SIGTERM and could win the race against the agent's own SIGKILL, so the recorded signal would be 15, not 9.
    const pid = readFileSync(pidFile, "utf8").trim();
    const deadline = Date.now() + WAIT_MS;
    let state = stateOf(pid);
    while (!["gone", "Z"].includes(state) && Date.now() < deadline) {
      await sleep(25);
      state = stateOf(pid);
    }
    expect(["gone", "Z"]).toContain(state);
    // Now only the agent's record is awaited; the command is already dead, so these kills signal nothing live.
    let last: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      last = await a.client.kill("gone1");
      if (last["signalled"] === false) break;
      await sleep(25);
    }
    expect(last).toMatchObject({ ok: true, signalled: false, signal: 9 });
  });

  it("refuses malformed frames with an error and no process, and keeps serving", async () => {
    const raw = (bytes: Buffer): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const s = net.createConnection(path.join(dir, "a.sock"));
        const got: Buffer[] = [];
        const timer = setTimeout(() => reject(new Error("no reply")), 3000);
        s.on("data", (c) => got.push(c));
        s.on("error", reject);
        s.on("close", () => {
          clearTimeout(timer);
          resolve(Buffer.concat(got));
        });
        s.on("connect", () => {
          s.write(bytes);
          setTimeout(() => s.end(), 300);
        });
      });
    const framed = (body: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, body.length]), body]);
    const length = (n: number): Buffer => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    };
    const errorOf = (reply: Buffer): Record<string, unknown> => JSON.parse(reply.subarray(4, 4 + reply.readUInt32BE(0)).toString()) as Record<string, unknown>;
    // an oversized header is refused before its body is read
    for (const claimed of [(1 << 20) + 1, 0xffffffff]) expect(errorOf(await raw(length(claimed)))).toMatchObject({ ok: false, error: expect.stringContaining("header too large") });
    // not JSON, JSON that is not an object, a bad stdin size, argv of the wrong type, an env that is not a map
    expect(errorOf(await raw(framed(Buffer.from("not json"))))).toMatchObject({ ok: false });
    expect(errorOf(await raw(framed(Buffer.from("[1,2]"))))).toMatchObject({ ok: false });
    expect(errorOf(await raw(framed(Buffer.from(JSON.stringify({ op: "exec_stream", id: "m1", argv: ["x"], stdin_size: 2 ** 40 })))))).toMatchObject({ ok: false, error: "ValueError: bad size" });
    expect(errorOf(await raw(framed(Buffer.from(JSON.stringify({ op: "exec_stream", id: "m2", argv: [] })))))).toMatchObject({ ok: false, error: expect.stringContaining("argv") });
    expect(errorOf(await raw(framed(Buffer.from(JSON.stringify({ op: "exec_stream", id: "m3", argv: ["x", 7] })))))).toMatchObject({ ok: false, error: expect.stringContaining("argv") });
    expect(errorOf(await raw(framed(Buffer.from(JSON.stringify({ op: "exec_stream", id: "m4", argv: ["x"], env: ["a"] })))))).toMatchObject({ ok: false });
    // a refused request leaves no registered command behind: its id is free and unknown
    expect(await a.client.kill("m2")).toMatchObject({ code: "unknown_id" });
    expect(await a.client.kill("m3")).toMatchObject({ code: "unknown_id" });
    expect(await a.client.ping()).toMatchObject({ ok: true });
  });
});
