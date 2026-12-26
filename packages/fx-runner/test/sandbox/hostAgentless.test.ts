import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanEnv } from "../../src/job/cleanEnv.js";
import { createHostSandbox } from "../../src/sandbox/hostSandbox.js";
import { checkCanLaunch } from "../helpers/bwrapProbe.js";
import { socketTmpRoot } from "../helpers/tmpRoot.js";

/**
 * A start with no agent, on the real host adapter: it builds the run's sandbox exactly as for an agent and then starts none, so a check can be launched in it
 * with no model runtime ever made. Nothing is executed. Only the launch itself needs the sandbox tools: a machine without them (the hosted runner) checks the rest
 * and says in its output that the launch part was left out.
 */
const canLaunch = checkCanLaunch();
if (!canLaunch) console.info("[skip] the launch part of the agentless start row: no launch can be made on this machine");
const root = mkdtempSync(path.join(socketTmpRoot(), "agentless-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the host sandbox started with no agent", () => {
  it("makes no runtime, can launch the check afterwards, and stops and deletes", async () => {
    const home = path.join(root, "home");
    const workspace = path.join(home, ".cache", "fx-runner", "workspaces", "run-1");
    const tempRoot = path.join(home, ".cache", "fx-runner", "tmp");
    const stateDir = path.join(home, ".fx-runner");
    for (const dir of [workspace, tempRoot, stateDir, path.join(root, "bin")]) mkdirSync(dir, { recursive: true });
    let runtimes = 0;
    const host = createHostSandbox({
      credentials: { mode: "subscription" },
      makeRuntime: () => {
        runtimes += 1;
        throw new Error("no runtime may be made for a start with no agent");
      },
      home,
      stateDir,
      binaryDir: path.join(root, "bin"),
      tempRoot,
      workspaceRoot: path.dirname(workspace),
      packageStoreRoot: path.join(home, ".cache", "fx-runner", "pnpm-store"),
    });
    const handle = await host.createSandbox({ sandboxName: "rn-agentless", retention: { persistent: false }, timeoutMs: 600_000 });
    expect(host.checkLaunch(handle, ["true"], false)).toBeUndefined();

    const started = host.startDetached(handle, { runId: "r1", role: "executor", roleCard: "x", prompt: "p", model: "sonnet", capUsd: 0, workdir: workspace, networkPolicy: [], env: cleanEnv({ mode: "subscription" }), onEvent: () => undefined, agentless: true } as never);
    await started.launched;
    await started.hookFired;

    expect(runtimes).toBe(0);
    if (canLaunch) {
      const launch = host.checkLaunch(handle, ["true"], false);
      expect(launch).toBeDefined();
      expect(launch).not.toHaveProperty("refused");
    }
    await host.stop(handle);
    await host.deleteSandbox(handle);
  });
});
