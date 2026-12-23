import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createVerifyCloser, VERIFY_CLOSE_BATCH } from "../src/verifyCloser.js";

/** D#6 P5: what one tick asks for, and that one failure never holds back the rest. */
describe("createVerifyCloser", () => {
  const runs = ["r1", "r2", "r3"].map((run_id) => ({ account_id: "a", run_id, row_finished: false }));
  const pool = (asked: unknown[][], fail?: "rows") =>
    ({
      query: async (sql: string, values: unknown[]) => {
        asked.push(values);
        if (fail === "rows" && sql.includes("verify_row_list_unlisted")) throw new Error("down");
        return { rows: sql.includes("verify_run_list_dead") ? runs : [] };
      },
    }) as unknown as Pool;

  it("takes a bounded batch with the 20 minute bound, and goes past a run that cannot be ended", async () => {
    const asked: unknown[][] = [];
    const tried: string[] = [];
    const close = createVerifyCloser(pool(asked), async (_a, id) => {
      tried.push(id);
      if (id === "r1") throw new Error("refused");
      return true;
    });
    expect(await close()).toEqual({ rows: 0, runs: 2 });
    expect(tried).toEqual(["r1", "r2", "r3"]);
    expect(asked).toEqual([[VERIFY_CLOSE_BATCH], [VERIFY_CLOSE_BATCH, 20 * 60]]);
  });

  it("a row list that fails does not stop the run list, and nothing is thrown", async () => {
    expect(await createVerifyCloser(pool([], "rows"), async () => true)()).toEqual({ rows: 0, runs: 3 });
  });
});
