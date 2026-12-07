import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSweeper, deleteInstall, installDir, writeRunnerRecord } from "../../src/daemon/appBackendFiles.js";
import { diskUsage } from "../../src/daemon/appBackendMonitors.js";
import { LIMITS, limitsProbe, removeRig, usable } from "../helpers/serviceRig.js";
import type { Options, Running } from "../helpers/supervisorLauncher.js";

/**
 * Forge FA-12b2, S-13 on the REAL launch path: an app that fills its own `data/` with links to `/`, to the runner's state directory and to another install, and a very deep chain, then the runner's own file
 * handling runs over it: the disk poll, the 30-day sweep and a delete. Every canary outside the app's directory must survive byte for byte, and nothing outside `app-backends/<A>/` may change.
 */
let dir: string;
let stateDir: string;
let launcher: { superviseInstall(options: Options): Running };
let hostile: string;
const running: Running[] = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const DAY = 24 * 60 * 60 * 1000;

const everything = (root: string, out: Record<string, string> = {}): Record<string, string> => {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    const info = lstatSync(full);
    if (info.isDirectory()) everything(full, out);
    else out[full] = info.isFile() ? readFileSync(full, "utf8") : "link";
  }
  return out;
};
/** The bytes of file data in a tree by an independent walk that never follows a link. */
const realBlocks = (root: string): number => {
  let total = 0;
  for (const name of readdirSync(root)) {
    const info = lstatSync(path.join(root, name));
    if (info.isDirectory()) total += realBlocks(path.join(root, name));
    else total += info.blocks * 512;
  }
  return total;
};

async function hostileRun(other: string): Promise<Running> {
  const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
  const run = launcher.superviseInstall({
    stateDir, tools: probe.tools, runtime: probe.runtime, runtimeDir: probe.runtimeDir, disableUserns: probe.disableUserns, installId: randomUUID(), limits: LIMITS, entryFile: hostile,
    secrets: Object.entries({ SCENARIO: "links", LINK_STATE: stateDir, LINK_OTHER: other, DEPTH: "900" }).map(([name, value]) => ({ name, value })), tag: "l",
  });
  running.push(run);
  const end = Date.now() + 60_000;
  while (!existsSync(path.join(run.dataDir, "done"))) {
    if (Date.now() > end) throw new Error("the hostile app never finished");
    await sleep(100);
  }
  return run;
}

describe.skipIf(!usable)("S-13: links in an app's data directory against the runner's own file handling", () => {
  let other: string;
  let outside: Record<string, string>;
  beforeAll(() => {
    dir = mkdtempSync("/tmp/fxs13-");
    stateDir = path.join(dir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    hostile = path.join(dir, "hostile.cjs");
    const launcherFile = path.join(dir, "launcher.cjs");
    const here = path.join(__dirname, "..", "helpers");
    buildSync({ entryPoints: [path.join(here, "appBackendHostile.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: hostile, logLevel: "silent" });
    buildSync({ entryPoints: [path.join(here, "supervisorLauncher.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: launcherFile, logLevel: "silent" });
    launcher = createRequire(__filename)(launcherFile);
    // Another install's directory with a big canary (a poll that followed the link would count it), and canaries in the runner's state directory.
    other = installDir(stateDir, randomUUID());
    mkdirSync(path.join(other, "data"), { recursive: true });
    writeFileSync(path.join(other, "canary"), randomBytes(2 * 1024 * 1024).toString("hex"));
    writeFileSync(path.join(other, "data", "db"), randomBytes(64).toString("hex"));
    writeFileSync(path.join(stateDir, "runner-key.canary"), randomBytes(32).toString("hex"));
    outside = everything(stateDir);
  });
  afterAll(async () => {
    await Promise.all(running.map((r) => r.supervisor.stop().catch(() => undefined)));
    removeRig({ dir } as never);
  });

  it("the disk poll counts only the app's own blocks and ends, however the links and the chain are laid", async () => {
    const run = await hostileRun(other);
    const seen = await diskUsage(run.dataDir);
    expect(seen.capped).toBe(false);
    expect(seen.bytes).toBe(realBlocks(run.dataDir));
    expect(seen.bytes).toBeLessThan(1024 * 1024);
    expect(seen.entries).toBeGreaterThan(900);
    await run.supervisor.stop();
    await deleteInstall(stateDir, path.basename(path.dirname(run.dataDir)));
  }, 120_000);

  it("a delete removes the app's directory and nothing the links point at", async () => {
    const run = await hostileRun(other);
    await run.supervisor.stop();
    const id = path.basename(path.dirname(run.dataDir));
    expect(lstatSync(path.join(run.dataDir, "to-root")).isSymbolicLink()).toBe(true);
    await deleteInstall(stateDir, id);
    expect(existsSync(installDir(stateDir, id))).toBe(false);
    for (const [file, text] of Object.entries(outside)) expect(readFileSync(file, "utf8"), file).toBe(text);
    expect(Object.keys(everything(stateDir)).sort()).toEqual(Object.keys(outside).sort());
  }, 120_000);

  it("the 30-day sweep removes an uninstalled app's directory and nothing the links point at", async () => {
    const run = await hostileRun(other);
    await run.supervisor.stop();
    const id = path.basename(path.dirname(run.dataDir));
    const now = Date.now();
    writeRunnerRecord(stateDir, id, { generation: 1, uninstalled_at: new Date(now - 31 * DAY).toISOString() });
    const sweep = createSweeper(() => undefined);
    const otherId = path.basename(other);
    expect(await sweep({ stateDir, desired: new Set([otherId]), busy: new Set(), nowMs: now })).toEqual([id]);
    expect(existsSync(installDir(stateDir, id))).toBe(false);
    for (const [file, text] of Object.entries(outside)) expect(readFileSync(file, "utf8"), file).toBe(text);
    expect(Object.keys(everything(stateDir)).sort()).toEqual(Object.keys(outside).sort());
  }, 120_000);
});
