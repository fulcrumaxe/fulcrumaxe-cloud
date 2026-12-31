import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { debaterAsReviewed, debaterStanding, debaterWithoutProofSql, passWordSql, rejectsSql } from "@fx/core/src/runActions/retryKind.js";

/** [pg] The debater's proof rule is written twice, in SQL for the gate and in TypeScript for the pipeline and the card. Both must answer every shape the same. */
describe("a debater needs proof [pg]", { timeout: 60_000 }, () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool(process.env.WORKER_DATABASE_URL!);
  });
  afterAll(async () => {
    await pool.end();
  });

  const proof = { finding: "a.ts:3 loses the draft", severity: "work_lost", command: "pnpm test draft", output: "AssertionError: expected '' to be 'x'" };
  const needs = (over: Record<string, unknown> = {}) => ({ verdict: "needs-fix", findings: ["a.ts:1 - style"], ...over });
  type Standing = "proven" | "without_proof" | null;
  const cases: Array<[string, Record<string, unknown>, Standing]> = [
    ["no proven at all", needs(), "without_proof"],
    ["needs-fix with nothing listed", { verdict: "needs-fix" }, "without_proof"],
    ["the word with space and a fail that lists something", { verdict: " needs-fix\n" }, "without_proof"],
    ["a fail that lists why it could not review stays a fail", { verdict: "fail", findings: ["git rev-parse HEAD prints another commit, so I could not review this change"] }, null],
    ["a fail with nothing listed is a review that could not be done", { verdict: "fail", findings: [] }, null],
    ["could not verify, beside a defect, is read as written", { verdict: "unverifiable", findings: ["a.ts:3 drops the draft"] }, null],
    ["two different verdicts", needs({ verdicts_differ: true }), null],
    ["a pass", { verdict: "pass", findings: ["a note"] }, null],
    ["no verdict word", { findings: ["x"] }, null],
    ["could not run the tests", needs({ environment_failure: true }), null],
    ["one complete entry", needs({ proven: [proof] }), "proven"],
    ["a complete entry among broken ones", needs({ proven: [null, "x", {}, proof] }), "proven"],
    ["a fail beside a proof is a fail", { verdict: "fail", findings: ["x"], proven: [proof] }, null],
    ["proven not a list", needs({ proven: proof }), "without_proof"],
    ["proven empty", needs({ proven: [] }), "without_proof"],
    ["a severity not of the list", needs({ proven: [{ ...proof, severity: "minor" }] }), "without_proof"],
    ...(["finding", "severity", "command", "output"] as const).flatMap((k): Array<[string, Record<string, unknown>, Standing]> => [
      [`no ${k}`, needs({ proven: [{ ...proof, [k]: undefined }] }), "without_proof"],
      [`an empty ${k}`, needs({ proven: [{ ...proof, [k]: " \n" }] }), "without_proof"],
      [`a ${k} that is not text`, needs({ proven: [{ ...proof, [k]: 1 }] }), "without_proof"],
    ]),
  ];

  const sql = async (role: string, envelope: unknown, status = "succeeded") =>
    (await pool.query<{ without: boolean; pass: boolean; rejects: boolean }>(
      `SELECT ${debaterWithoutProofSql("a")} AS without, ${passWordSql("a")} AS pass, ${rejectsSql("a")} AS rejects FROM (SELECT $1::text AS role, $2::text AS status, $3::jsonb AS envelope) a`,
      [role, status, JSON.stringify(envelope)])).rows[0]!;

  it.each(cases)("%s", async (_name, envelope, standing) => {
    const stored = JSON.parse(JSON.stringify(envelope)) as Record<string, unknown>;
    expect(debaterStanding("debater", stored)).toBe(standing);
    expect((await sql("debater", stored)).without).toBe(standing === "without_proof");
    if (standing === "without_proof") {
      expect(await sql("debater", stored)).toEqual({ without: true, pass: true, rejects: false });
      expect(debaterAsReviewed("debater", stored)).toMatchObject({ verdict: "pass" });
    }
    // Only the debater is read so.
    expect((await sql("code-reviewer", stored)).without).toBe(false);
    expect(debaterAsReviewed("code-reviewer", stored)).toBe(stored);
  });

  it("masks a key and an address a command printed, before the fix round sees them", () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const read = debaterAsReviewed("debater", needs({ proven: [{ ...proof, command: `curl -H 'authorization: ${key}' x`, output: `token ${key} of person@example.com` }] }));
    const text = JSON.stringify(read!.findings);
    expect(text).not.toContain(key);
    expect(text).not.toContain("person@example.com");
    expect(text).toContain("[redacted]");
  });

  it("hands a fix round the proven findings alone", () => {
    const read = debaterAsReviewed("debater", needs({ findings: ["a.ts:1 - style"], proven: [proof] }));
    expect(read).toMatchObject({ verdict: "needs-fix" });
    expect(read!.findings).toEqual(["a.ts:3 loses the draft [work_lost] Shown by: pnpm test draft -- output: AssertionError: expected '' to be 'x'"]);
  });
});
