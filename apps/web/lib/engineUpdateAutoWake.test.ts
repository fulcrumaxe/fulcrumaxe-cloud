import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { engineUpdateWakeSha, wakeEngineUpdateAuto } from "./engineUpdateAutoWake";

const REPO = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";
const ACCOUNT = "1a8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";
const pr = (action: string, ref: string) => ({ action, pull_request: { number: 7, head: { ref } } });

const SHA = "c".repeat(40);
/** D#587 B: only a green check or success status for a commit sha wakes the automatic merge; pull request events never do. Only the project's own setting decides whether anything is merged (engineUpdateAuto.pg.test.ts). */
describe("engineUpdateWakeSha", () => {
  it("returns the commit of a finished green check or a success status", () => {
    expect(engineUpdateWakeSha("check_run", { action: "completed", check_run: { conclusion: "success", head_sha: SHA } })).toBe(SHA);
    expect(engineUpdateWakeSha("check_suite", { action: "completed", check_suite: { conclusion: "success", head_sha: SHA } })).toBe(SHA);
    expect(engineUpdateWakeSha("status", { state: "success", sha: SHA })).toBe(SHA);
  });
  it("never wakes for a pull request event, whatever the action or branch (a fresh head has had no check pass)", () => {
    for (const action of ["opened", "reopened", "synchronize", "ready_for_review", "edited", "closed", "labeled"]) expect(engineUpdateWakeSha("pull_request", { action, pull_request: { head: { ref: "fx/engine-update-1.5.0", sha: SHA } } }), action).toBeNull();
  });
  it("does not wake for a check that is red, pending or neutral, or one that has not completed", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "neutral", "skipped", "action_required", null]) {
      expect(engineUpdateWakeSha("check_run", { action: "completed", check_run: { conclusion, head_sha: SHA } })).toBeNull();
      expect(engineUpdateWakeSha("check_suite", { action: "completed", check_suite: { conclusion, head_sha: SHA } })).toBeNull();
    }
    expect(engineUpdateWakeSha("check_run", { action: "created", check_run: { conclusion: "success", head_sha: SHA } })).toBeNull();
    expect(engineUpdateWakeSha("status", { state: "pending", sha: SHA })).toBeNull();
    expect(engineUpdateWakeSha("status", { state: "failure", sha: SHA })).toBeNull();
  });
  it("needs a real 40-hex commit, and ignores every other event and hostile payloads", () => {
    for (const head_sha of ["abc", "C".repeat(40), 7, null, undefined, "c".repeat(41)]) expect(engineUpdateWakeSha("check_suite", { action: "completed", check_suite: { conclusion: "success", head_sha } })).toBeNull();
    expect(engineUpdateWakeSha("push", { ref: "refs/heads/fx/engine-update-1.5.0", after: SHA })).toBeNull();
    expect(engineUpdateWakeSha("issues", {})).toBeNull();
    for (const p of [null, undefined, 3, "x", [], {}]) for (const e of ["pull_request", "check_run", "check_suite", "status"]) expect(engineUpdateWakeSha(e, p)).toBeNull();
  });
});

describe("wakeEngineUpdateAuto", () => {
  const pool = {} as Pool;
  const green = { eventName: "check_suite", payload: { action: "completed", check_suite: { conclusion: "success", head_sha: SHA } } } as never;
  it("runs the merge for the delivery's own account and repository, and builds the GitHub port only when the run asks for it", async () => {
    const run = vi.fn(async (..._a: unknown[]) => ({ done: "off" as const }));
    const port = vi.fn();
    const out = await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, ...(green as object) } as never, { run, port: port as never });
    expect(out).toEqual({ done: "off" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toBe(ACCOUNT);
    expect(run.mock.calls[0]![2]).toBe(REPO);
    expect(run.mock.calls[0]![3]).toBe(SHA); // the run is told which commit the check was about
    expect(port).not.toHaveBeenCalled(); // the run read the setting (off) and never needed GitHub
  });
  it("a red check, an unrelated event or a delivery with no repository runs nothing", async () => {
    const run = vi.fn();
    const red = { eventName: "check_suite", payload: { action: "completed", check_suite: { conclusion: "failure", head_sha: SHA } } };
    const opened = { eventName: "pull_request", payload: { action: "opened", pull_request: { head: { ref: "fx/engine-update-1.5.0", sha: SHA } } } };
    expect(await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, ...opened } as never, { run: run as never })).toBeNull();
    expect(await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, ...red } as never, { run: run as never })).toBeNull();
    expect(await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, eventName: "issues", payload: {} } as never, { run: run as never })).toBeNull();
    expect(await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: "", ...(green as object) } as never, { run: run as never })).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it("a failure of the run is the caller's (the webhook logs a fixed line and the delivery stands)", async () => {
    const run = vi.fn(async (..._a: unknown[]): Promise<never> => { throw new Error("github down"); });
    await expect(wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, ...(green as object) } as never, { run })).rejects.toThrow("github down");
  });
  it("a delivery waits no longer than its budget for a slow merge attempt, and a late failure after that is dropped, not thrown", async () => {
    const run = vi.fn((..._a: unknown[]) => new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("late")), 60)));
    const out = await wakeEngineUpdateAuto(pool, { accountId: ACCOUNT, repoId: REPO, ...(green as object) } as never, { run: run as never, budgetMs: 10 });
    expect(out).toEqual({ done: "slow" });
    await new Promise((r) => setTimeout(r, 100));
  });
});
