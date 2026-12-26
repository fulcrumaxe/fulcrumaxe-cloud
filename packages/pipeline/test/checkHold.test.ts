import { describe, expect, it } from "vitest";
import { hasOwnRequiredSuccess, type CiSnapshot } from "../src/build/mergeGate.js";
import { judgeCheckHold, type CheckResultRow } from "../src/review/checkHold.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const CMD = "c".repeat(64);
const row = (over: Partial<CheckResultRow> = {}): CheckResultRow => ({ reported: true, exitCode: 0, timedOut: false, reason: null, headSha: HEAD, commandSha256: CMD, runnerProtocol: 34, trusted: true, ...over });
const failed = (over: Partial<CheckResultRow> = {}) => row({ exitCode: 1, headSha: OLD, ...over });
const notRun = (over: Partial<CheckResultRow> = {}) => row({ exitCode: null, reason: "start_failed", headSha: OLD, ...over });
const missing = (over: Partial<CheckResultRow> = {}) => row({ reported: false, exitCode: null, headSha: null, commandSha256: null, ...over });

const NEWER = "d".repeat(40);
const judge = (rows: readonly CheckResultRow[], heads: readonly string[] = [HEAD], command: string | null = CMD) => judgeCheckHold(rows, heads, command);

describe("judgeCheckHold", () => {
  it("holds nothing with no rows or only passes, wherever they ran", () => {
    expect(judge([])).toBeNull();
    expect(judge([row({ headSha: OLD }), row({ headSha: NEWER })])).toBeNull();
    expect(judge([row({ headSha: OLD, trusted: false })])).toBeNull();
  });

  it.each([
    ["an exit code", failed(), "failed"],
    ["a time-out", failed({ exitCode: null, timedOut: true }), "failed"],
    ["a failure with no commit", failed({ headSha: null }), "failed"],
    ["a check not run", notRun(), "not_run"],
    ["no result at all", missing(), "not_run"],
    ["a pass without a commit from a runner that sends it", row({ headSha: null }), "not_run"],
  ] as const)("holds %s, and a pass on exactly the head clears it", (_name, bad, held) => {
    expect(judge([bad])).toBe(held);
    expect(judge([bad, row()])).toBeNull();
    expect(judge([bad, row({ headSha: NEWER })])).toBe(held);
  });

  it("only a trusted pass of the current command counts, and it never replaces an older failure otherwise", () => {
    const onHead = failed({ headSha: HEAD });
    expect(judge([onHead, row({ trusted: false })])).toBe("failed");
    expect(judge([onHead, row({ commandSha256: "e".repeat(64) })])).toBe("failed");
    expect(judge([onHead, row()], [HEAD], null)).toBe("failed");
    expect(judge([onHead, row({ commandSha256: null })], [HEAD], null)).toBe("failed");
  });

  it("releases a failure of an earlier command with the next pass of the current one", () => {
    expect(judge([failed({ commandSha256: "e".repeat(64) }), row()])).toBeNull();
  });

  it("on one head the newest wins", () => {
    expect(judge([failed({ headSha: HEAD }), row()])).toBeNull();
    expect(judge([row(), failed({ headSha: HEAD })])).toBe("failed");
  });

  it("a failure without a commit after a pass holds; a run that brought nothing does not, whatever the order", () => {
    expect(judge([row(), failed({ headSha: null })])).toBe("failed");
    expect(judge([failed({ headSha: null }), row()])).toBeNull();
    expect(judge([row(), missing()])).toBeNull();
    expect(judge([row(), notRun({ headSha: null })])).toBeNull();
  });

  it("a carried pass counts, and anything said about the newer head wins over it", () => {
    expect(judge([failed(), row({ headSha: OLD })], [HEAD, OLD])).toBeNull();
    expect(judge([row({ headSha: OLD }), failed({ headSha: HEAD })], [HEAD, OLD])).toBe("failed");
    expect(judge([failed({ headSha: HEAD }), row({ headSha: OLD })], [HEAD, OLD])).toBe("failed");
  });

  it("an older runner's pass without a commit neither clears nor holds", () => {
    const old = row({ headSha: null, runnerProtocol: 33 });
    expect(judge([old])).toBeNull();
    expect(judge([failed(), old])).toBe("failed");
  });

  it("says when the failure that holds is an older runner's", () => {
    expect(judge([failed({ headSha: null, runnerProtocol: 33 })])).toBe("failed_old_runner");
    expect(judge([failed({ headSha: null, runnerProtocol: 33 }), failed()])).toBe("failed");
  });

  it("a failure among results that were only not run is said as failed", () => {
    expect(judge([notRun(), failed(), missing()])).toBe("failed");
  });
});

describe("hasOwnRequiredSuccess", () => {
  const ci = (over: Partial<CiSnapshot> = {}): CiSnapshot => ({ headSha: HEAD, checkRuns: [{ name: "tests", status: "completed", conclusion: "success", appId: 7 }], checkRunsTotalCount: 1, statuses: [], statusesTotalCount: 0, requiredContexts: ["tests"], requiredAppChecks: [], ...over });
  const concluded = (conclusion: string) => ci({ checkRuns: [{ name: "tests", status: "completed", conclusion, appId: 7 }] });

  it("is a required check of the repository's own that concluded success on this head", () => {
    expect(hasOwnRequiredSuccess(ci(), HEAD)).toBe(true);
    expect(hasOwnRequiredSuccess(ci({ checkRuns: [], statuses: [{ context: "tests", state: "success" }] }), HEAD)).toBe(true);
    expect(hasOwnRequiredSuccess(ci({ requiredAppChecks: [{ context: "tests", appId: 7 }] }), HEAD)).toBe(true);
  });

  it.each([
    ["skipped", concluded("skipped")],
    ["neutral", concluded("neutral")],
    ["not required", ci({ requiredContexts: [] })],
    ["our own status", ci({ requiredContexts: ["fulcrumaxe/review"], checkRuns: [], statuses: [{ context: "fulcrumaxe/review", state: "success" }] })],
    ["a run of the name from another app", ci({ requiredAppChecks: [{ context: "tests", appId: 8 }] })],
    ["rules that could not be read", ci({ protectionUnreadable: true })],
    ["another head", ci({ headSha: OLD })],
  ] as const)("is not: %s", (_name, snapshot) => {
    expect(hasOwnRequiredSuccess(snapshot, HEAD)).toBe(false);
  });
});
