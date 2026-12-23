import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { RunnerCloudDeps } from "@fx/runner-cloud";
import { RunnerHttpError } from "@fx/runner-cloud";
import { RateLimitedError } from "@fx/api/src/errors.js";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { pickerRun } from "../app/api/runners/repos/picker/handler";

/** D#845 FU-240: the picker read is charged to the account first; a refused read touches neither the database nor GitHub. No network, no database. */
const deps = { appUserPool: { tag: "pool" } as unknown as Pool } as unknown as RunnerCloudDeps;
const principal = { accountId: "00000000-0000-4000-8000-0000000000a1", userId: "00000000-0000-4000-8000-0000000000b1" };
const allowed = vi.fn(async () => undefined);
const ok = { status: 200, body: { repos: [] } };

describe("GET /api/runners/repos/picker limit", () => {
  it("charges the caller's account and user, then reads", async () => {
    const limit = vi.fn(async () => undefined);
    const read = vi.fn(async () => ok);
    expect(await pickerRun(limit, read, null, allowed)(deps, principal)).toBe(ok);
    expect(limit).toHaveBeenCalledWith(deps.appUserPool, principal, SESSION_LIMITS.runnerRepoPicker);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("charges a verification run its own bucket, never the person's", async () => {
    const limit = vi.fn(async () => undefined);
    const runId = "00000000-0000-4000-8000-0000000000c1";
    await pickerRun(limit, vi.fn(async () => ok), null, allowed)(deps, { ...principal, verifyRunId: runId });
    expect(limit).toHaveBeenCalledWith(deps.appUserPool, { accountId: principal.accountId, userId: runId }, { ...SESSION_LIMITS.runnerRepoPicker, name: "verify-runner-repo-picker" });
  });

  it("over the cap: 429 rate_limited with retry_after and the header, and nothing is read", async () => {
    const limit = vi.fn(async () => {
      throw new RateLimitedError(41.2);
    });
    const read = vi.fn(async () => ok);
    const res = await pickerRun(limit, read, null, allowed)(deps, principal);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: { code: "rate_limited" }, retry_after: 42 });
    expect(res.headers).toEqual({ "retry-after": "42" });
    expect(read).not.toHaveBeenCalled();
  });

  it("a limiter that cannot run is an error, never an unlimited read", async () => {
    const limit = vi.fn(async () => {
      throw new Error("store down");
    });
    const read = vi.fn(async () => ok);
    await expect(pickerRun(limit, read, null, allowed)(deps, principal)).rejects.toThrow("store down");
    expect(read).not.toHaveBeenCalled();
  });

  it("a member is refused before the limit is charged: the account's budget is untouched", async () => {
    const limit = vi.fn(async () => undefined);
    const read = vi.fn(async () => ok);
    const gate = vi.fn(async () => {
      throw new RunnerHttpError(403, "forbidden", "only an owner or admin can pick a project");
    });
    await expect(pickerRun(limit, read, null, gate)(deps, principal)).rejects.toMatchObject({ status: 403 });
    expect(gate).toHaveBeenCalledWith(deps, principal);
    expect(limit).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
