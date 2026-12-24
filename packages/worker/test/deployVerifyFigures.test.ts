import { describe, expect, it } from "vitest";
import { sandboxComputeUsdFor, sandboxTimeFor } from "@fx/runner";
import { VERIFY_SESSION_SECONDS } from "@fx/core/src/auth/verifyRunSession.js";
import { PREVIEW_COMPUTE_CAP_USD } from "../src/preview.js";
import { DEPLOY_VERIFY_MAX_MINUTES, deployVerifyCapUsd, deployVerifyFigures } from "../src/deployVerifyFigures.js";

/** D#6: what one check of a deployed app may use, by its number of points, and that the longest case fits what is around it. */
const MIN = 60_000;

describe("deploy verify figures", () => {
  it.each([
    [1, 8.5, 90, 300, 4],
    [3, 13.5, 150, 300, 8],
    [9, 28, 330, 380, 20],
    [15, 28, 500, 550, 32],
    [40, 28, 500, 550, 82],
  ])("%i points: %s minutes, %i turns, %i model calls, $%i at most", (points, minutes, turns, calls, usd) => {
    const f = deployVerifyFigures(points);
    expect([f.limits.maxRunMs, f.limits.maxTurns, f.limits.maxModelCalls, f.moneyUsd]).toEqual([minutes * MIN, turns, calls, usd]);
  });

  it("the configured per-run figure is the ceiling", () => {
    expect(deployVerifyCapUsd(1.25, 3)).toBe(1.25);
    expect(deployVerifyCapUsd(999, 3)).toBe(8);
  });

  it("the longest run fits the session, the browser server, the sandbox and the compute cap", () => {
    const longest = deployVerifyFigures(1000).limits;
    expect(longest.maxRunMs).toBe(DEPLOY_VERIFY_MAX_MINUTES * MIN);
    // The browser server closes after 30 minutes; the sign-in ends 45 minutes after the run row was made.
    expect(longest.maxRunMs).toBeLessThan(30 * MIN);
    const sandbox = sandboxTimeFor(longest, 0).timeoutMs;
    expect(sandbox).toBe(38 * MIN);
    expect(sandbox + 5 * MIN).toBeLessThan(VERIFY_SESSION_SECONDS * 1000);
    // What the seat reserves for compute, checked there against the same cap.
    expect(sandboxComputeUsdFor(longest.maxRunMs)).toBeLessThanOrEqual(PREVIEW_COMPUTE_CAP_USD);
  });
});
