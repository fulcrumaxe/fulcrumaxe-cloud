import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SurfaceOffError } from "@fx/features/src/surfaceGuard.js";
import { clearSurfaceMemo } from "@fx/features/src/surfaceRead.js";
import type { AdvanceStartArgs } from "../src/advance.js";
import { guardStartAdvance } from "../src/startAdvanceGuard.js";

/** D#893 PR-6: the workflow start is a start point. The read cannot be made here (a pool that never connects), so the answer is the catalogue default of the environment. */
const brokenPool = { connect: async () => { throw new Error("connection refused"); }, query: async () => { throw new Error("connection refused"); } } as never;
const args: AdvanceStartArgs = { accountId: "11111111-1111-4111-8111-111111111111", userId: "22222222-2222-4222-8222-222222222222", workItemId: "33333333-3333-4333-8333-333333333333", actionId: "44444444-4444-4444-8444-444444444444", haltEpoch: 0 };

beforeEach(() => {
  clearSurfaceMemo();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearSurfaceMemo();
});

describe("guardStartAdvance", () => {
  it("engine-only (production): refuses with surface_off and never calls the workflow starter", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    const start = vi.fn(async () => undefined);
    const err = await guardStartAdvance(brokenPool, start)(args).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SurfaceOffError);
    expect((err as SurfaceOffError).code).toBe("surface_off");
    expect(start).not.toHaveBeenCalled();
  });

  it("all-on (staging): starts the workflow with the same arguments", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "staging");
    const start = vi.fn(async () => undefined);
    await guardStartAdvance(brokenPool, start)(args);
    expect(start).toHaveBeenCalledWith(args);
  });

  it("a starter failure still reaches the caller (the guard hides nothing)", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "dev");
    await expect(guardStartAdvance(brokenPool, async () => { throw new Error("workflow down"); })(args)).rejects.toThrow("workflow down");
  });
});

describe("the composition root", () => {
  it("hands the guarded starter to every module and the raw one to none", () => {
    const src = readFileSync(new URL("../src/compositionRoot.ts", import.meta.url), "utf8");
    expect(src).toContain("guardStartAdvance(pools.runnerPool, options.advance.startAdvance)");
    expect(src).not.toContain("startAdvance: options.advance?.startAdvance");
    expect(src.match(/startAdvance(?=[,\s}])/g)!.length).toBeGreaterThanOrEqual(5);
  });
});
