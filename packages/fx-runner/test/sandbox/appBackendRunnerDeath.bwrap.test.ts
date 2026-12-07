import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScopeControl } from "../../src/sandbox/serviceScope.js";
import { LIMITS, capture, limitsProbe, removeRig, tools, usable } from "../helpers/serviceRig.js";

/**
 * Forge FA-12b2, S-12 and the graceful shutdown of the design, on the REAL supervisor and the real launch path (systemd scope, prlimit, bubblewrap, the service filter, Node 22). A child process stands in for
 * the runner and supervises two installs; the test kills it with SIGKILL (nothing may outlive it) or asks it to stop with SIGTERM (every scope must end empty within 15 seconds). Where the namespaces are unavailable
 * the suite skips; the PR records a run where it does not.
 */
let dir: string;
let childFile: string;
let config: string;
const children: ChildProcess[] = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const scope = () => createScopeControl({ systemctl: (tools as NonNullable<typeof tools>).systemctl, runtimeDir: (limitsProbe as { runtimeDir: string }).runtimeDir, capture });

/** Starts the stand-in runner and resolves once both of its services are running, with their scopes and the processes in them. */
async function runner(): Promise<{ child: ChildProcess; units: string[]; pids: number[]; lines: string[]; exited: Promise<number | null> }> {
  const child = spawn(process.execPath, [childFile, config], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const lines: string[] = [];
  let buffered = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      lines.push(buffered.slice(0, at));
      buffered = buffered.slice(at + 1);
    }
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const end = Date.now() + 90_000;
  while (!lines.some((l) => l.includes("ready"))) {
    if (Date.now() > end) throw new Error("the stand-in runner never reported its services running");
    await sleep(100);
  }
  const units = (JSON.parse(lines.find((l) => l.includes("ready")) as string) as { ready: string[] }).ready;
  const pids = (await Promise.all(units.map((u) => scope().procs(u)))).flat();
  return { child, units, pids, lines, exited };
}
const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);

describe.skipIf(!usable)("the runner's death and shutdown on the real launch path", () => {
  beforeAll(() => {
    dir = mkdtempSync("/tmp/fxrd-");
    const stateDir = path.join(dir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const here = path.join(__dirname, "..", "helpers");
    const hostile = path.join(dir, "hostile.cjs");
    childFile = path.join(dir, "child.cjs");
    for (const [entry, outfile] of [["appBackendHostile.ts", hostile], ["lifecycleChild.ts", childFile]] as const) buildSync({ entryPoints: [path.join(here, entry)], bundle: true, platform: "node", format: "cjs", target: "node22", outfile, logLevel: "silent" });
    const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
    config = JSON.stringify({ stateDir, tools: probe.tools, runtime: probe.runtime, runtimeDir: probe.runtimeDir, disableUserns: probe.disableUserns, limits: LIMITS, entryFile: hostile });
  });
  afterAll(async () => {
    for (const child of children) child.kill("SIGKILL");
    await sleep(500);
    removeRig({ dir } as never);
  });

  it("S-12: killing the runner outright leaves no process of either service and no live scope within 5 seconds", async () => {
    const run = await runner();
    expect(run.pids.length).toBeGreaterThanOrEqual(2);
    expect(run.pids.every(alive)).toBe(true);
    run.child.kill("SIGKILL");
    await run.exited;
    const end = Date.now() + 5_000;
    let left = run.pids.filter(alive);
    while (left.length > 0 && Date.now() < end) {
      await sleep(100);
      left = run.pids.filter(alive);
    }
    expect(left).toEqual([]);
    for (const unit of run.units) expect(await scope().procs(unit)).toEqual([]);
  }, 150_000);

  it("SIGTERM to the runner ends both services within 15 seconds, the scopes empty, and the runner exits cleanly", async () => {
    const run = await runner();
    const began = Date.now();
    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(0);
    expect(Date.now() - began).toBeLessThan(15_000);
    expect(run.lines.some((l) => l.includes('"shutdown":{"empty":true}'))).toBe(true);
    for (const unit of run.units) expect(await scope().procs(unit)).toEqual([]);
    expect(run.pids.filter(alive)).toEqual([]);
  }, 150_000);
});
