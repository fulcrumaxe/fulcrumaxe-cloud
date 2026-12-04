import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createRunSurfaceReader } from "../src/runSurfaceReader.js";
import { captureReports } from "./helpers/captureReports.js";

/** D#893 PR-5c: the reader of the layers of a run's account. Every shape the database should never answer is null, so the gate refuses. */

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

const poolOf = (rows: unknown[] | Error): { pool: Pool; query: ReturnType<typeof vi.fn> } => {
  const query = vi.fn(async () => {
    if (rows instanceof Error) throw rows;
    return { rows };
  });
  return { pool: { query } as unknown as Pool, query };
};

describe("createRunSurfaceReader", () => {
  it("maps the layers and the account id, and asks only for the sandbox name", async () => {
    const { pool, query } = poolOf([
      { account_id: A, surface_key: "assistant", env_state: "on", account_state: "off" },
      { account_id: A, surface_key: "pipeline", env_state: null, account_state: "on" },
    ]);
    expect(await createRunSurfaceReader(pool)("sb")).toEqual({
      accountId: A,
      environmentRows: [{ surfaceKey: "assistant", state: "on" }],
      accountRows: [{ surfaceKey: "assistant", state: "off" }, { surfaceKey: "pipeline", state: "on" }],
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("resolve_sandbox_surface_states($1)"), ["sb"]);
  });

  it("an anchor row (no surface key) is the account with no layers", async () => {
    const { pool } = poolOf([{ account_id: A, surface_key: null, env_state: null, account_state: null }]);
    expect(await createRunSurfaceReader(pool)("sb")).toEqual({ accountId: A, environmentRows: [], accountRows: [] });
  });

  it("is null for no row, a malformed account id, a mix of accounts, an empty name", async () => {
    expect(await createRunSurfaceReader(poolOf([]).pool)("sb")).toBeNull();
    expect(await createRunSurfaceReader(poolOf([{ account_id: "nope", surface_key: null, env_state: null, account_state: null }]).pool)("sb")).toBeNull();
    expect(await createRunSurfaceReader(poolOf([
      { account_id: A, surface_key: "pipeline", env_state: null, account_state: "on" },
      { account_id: B, surface_key: "memory", env_state: null, account_state: "on" },
    ]).pool)("sb")).toBeNull();
    const { pool, query } = poolOf([]);
    expect(await createRunSurfaceReader(pool)("")).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("is null on a database error, and reports a coded class without the message", async () => {
    const reports = captureReports();
    expect(await createRunSurfaceReader(poolOf(new Error("password=hunter2")).pool)("sb")).toBeNull();
    expect(reports.everything()).not.toContain("hunter2");
  });
});
