import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_START_TIMEOUT_MS, DEFAULT_SDK_CALL_TIMEOUT_MS, RESUME_SETTLE_WAIT_MS, replaceCleanupMs } from "@fx/runner";

/**
 * A preview's perform now waits for the agent command to exist (up to the start window) after the sandbox is created.
 * If the run-action claim lease were shorter than that, the minute sweep would claim the same action again while the
 * first perform is still waiting and run a second perform. The lease is pinned against the window here, in the one
 * package that can see both (the pipeline package does not depend on the runner).
 */
describe("run-action claim lease vs the agent start window", () => {
  it("is longer than the start window by at least two minutes (sandbox create and the writes around the wait)", () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "pipeline", "src", "runActions", "workflow.ts"), "utf8");
    const lease = Number(/export const CLAIM_LEASE_SECONDS = (\d+);/.exec(source)?.[1]);
    expect(Number.isInteger(lease)).toBe(true);
    expect(lease * 1000).toBeGreaterThanOrEqual(AGENT_START_TIMEOUT_MS + 120_000);
    expect(lease).toBeLessThanOrEqual(3600); // the definer's own ceiling
  });

  // A resumed round has two waits in one perform: the first window, which on a kept sandbox from another image lasts as long as the wait for it to stop, and
  // then the whole start window of the new sandbox. What is left (90 s here) is for the looks, the delete, the create and the writes between them.
  it("holds a resumed round that waits for its old sandbox and then starts a new one", () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "pipeline", "src", "runActions", "workflow.ts"), "utf8");
    const lease = Number(/export const CLAIM_LEASE_SECONDS = (\d+);/.exec(source)?.[1]);
    expect(lease * 1000).toBeGreaterThanOrEqual(RESUME_SETTLE_WAIT_MS + AGENT_START_TIMEOUT_MS + 90_000);
    // Within that: the removal of the old sandbox's saved copies (at most 15 s), its delete and the new create.
    expect(replaceCleanupMs(DEFAULT_SDK_CALL_TIMEOUT_MS)).toBe(15_000);
    expect(lease * 1000).toBeGreaterThanOrEqual(RESUME_SETTLE_WAIT_MS + AGENT_START_TIMEOUT_MS + replaceCleanupMs(DEFAULT_SDK_CALL_TIMEOUT_MS) + 2 * DEFAULT_SDK_CALL_TIMEOUT_MS);
  });
});
