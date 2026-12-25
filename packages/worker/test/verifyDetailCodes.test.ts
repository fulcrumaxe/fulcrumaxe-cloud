import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUNNER_SETUP_DETAILS } from "@fulcrumaxe/runner-protocol";
import { VERIFY_DETAIL_CODES } from "@fx/core/src/verify/rows.js";

/**
 * D#749: the verify row's detail codes are exactly the pipeline's envelope rejections (plus `unknown_journey`) and the runner's named ends of a deploy verifier job. Core cannot import
 * either package, so its list is a copy; this keeps the three in step (a rejection or a runner end added without a detail code would be dropped from the card without a word).
 */
const ENVELOPE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "pipeline", "src", "verify", "envelope.ts"), "utf8");

describe("VERIFY_DETAIL_CODES", () => {
  it("holds every envelope rejection and unknown_journey", () => {
    const union = /export type EnvelopeRejection = ([^;]+);/.exec(ENVELOPE)?.[1] ?? "";
    const rejections = [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(rejections.length).toBeGreaterThan(0);
    expect(VERIFY_DETAIL_CODES.slice(0, rejections.length + 1)).toEqual([...rejections, "unknown_journey"]);
  });

  it("holds the runner's browser-job ends, each of which is a real runner_setup detail", () => {
    const refusedStarts = VERIFY_DETAIL_CODES.indexOf("public_repo");
    const runnerEnds = VERIFY_DETAIL_CODES.slice(VERIFY_DETAIL_CODES.indexOf("unknown_journey") + 1, refusedStarts);
    // The rest are the reasons a job is refused before it starts.
    const sandboxStarts = VERIFY_DETAIL_CODES.indexOf("sandbox_stopped");
    expect(VERIFY_DETAIL_CODES.slice(refusedStarts, sandboxStarts)).toEqual(["public_repo", "repo_visibility_unknown", "verified_consent_stale"]);
    // D#6 P5: then the ends of a check run in our sandbox, which no runner reports, then the two ways such a check's journey stays blocked, and last the cloud's own ends of a row (a result not saved, a repository or account no longer checkable).
    expect(VERIFY_DETAIL_CODES.slice(sandboxStarts)).toEqual(["sandbox_stopped", "sandbox_start_unconfirmed", "sandbox_not_started","sandbox_start_timed_out", "sandbox_start_busy", "sandbox_start_unpaid", "sandbox_start_not_allowed", "practice_not_made", "run_timed_out", "test_account_missing", "test_account_not_member", "test_account_not_allowed", "target_not_allowed", "sandbox_not_set_up", "run_cancelled", "person_step", "request_not_completed", "change_not_put_back", "change_left_standing", "nothing_saved", "save_unclear", "change_being_put_back", "result_not_saved", "repo_not_reachable", "account_inactive", "run_step_limit", "run_call_limit", "run_money_limit", "answer_not_final"]);
    for (const code of VERIFY_DETAIL_CODES.slice(sandboxStarts)) expect(RUNNER_SETUP_DETAILS, code).not.toContain(code);
    expect(runnerEnds).toEqual(["browser_not_connected", "verify_signin_missing", "verify_browser_unavailable", "verify_answer_missing"]);
    for (const code of runnerEnds) expect(RUNNER_SETUP_DETAILS, code).toContain(code);
    expect(RUNNER_SETUP_DETAILS.filter((d) => d.startsWith("verify_"))).toEqual(runnerEnds.filter((d) => d.startsWith("verify_")));
  });
});
