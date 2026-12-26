import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CHECK_JOB_MIN_PROTOCOL,
  HelloMessage,
  JobSchema,
  LIGHT_JOB_ROLES,
  PINNED_COMMIT_JOB_ROLES,
  DEPLOY_VERIFIER_ROLE,
  DISCOVERY_ANALYST_ROLE,
  PROPOSAL_VERIFIER_ROLE,
  SURVEY_ROLE,
  PROPOSAL_VERIFIER_RUNNER_TOOLS,
  REVIEW_JOB_ROLES,
  RUNNER_CAPABILITIES,
  RUNNER_CAPABILITY_FOR_ROLE,
  RUNNER_ELIGIBLE_ROLES,
  UX_DESIGNER_CAPABILITY,
  RESEARCHER_WEB_CAPABILITY,
  RESEARCHER_RUNNER_TOOLS,
  NO_CHECKOUT_ROLES,
  VERIFIER_READ_GUARD_SCRIPT,
  isGuardableCheckout,
  isReviewJobRole,
  jobCarriesPinnedCommit,
  verifierGuardCommand,
  verifierReadGuardHook,
} from "../src/index.js";
import { sampleJob } from "./helpers/sampleJob.js";
import { readFileSync } from "node:fs";

const hello = JSON.parse(readFileSync(new URL("./fixtures/hello-legacy.json", import.meta.url), "utf8")) as Record<string, unknown>;

const SHA = "a".repeat(40);

/** D#483 S4-b2c: the claim verifier as a runner job, on the protocol side. */
describe("the claim verifier role on the wire", () => {
  it("is runner eligible and light, without raising the check floor (still 8)", () => {
    expect(CHECK_JOB_MIN_PROTOCOL).toBe(8);
    expect(LIGHT_JOB_ROLES).toContain(PROPOSAL_VERIFIER_ROLE);
    expect(JobSchema.safeParse(sampleJob({ role: PROPOSAL_VERIFIER_ROLE, review: { head_sha: SHA } })).success).toBe(true);
  });

  it("is not a review role (no merge gate, no review prompt, no sandbox route) but its job carries the pinned commit", () => {
    expect(isReviewJobRole(PROPOSAL_VERIFIER_ROLE)).toBe(false);
    expect((REVIEW_JOB_ROLES as readonly string[]).includes(PROPOSAL_VERIFIER_ROLE)).toBe(false);
    expect([...PINNED_COMMIT_JOB_ROLES]).toEqual([...REVIEW_JOB_ROLES, PROPOSAL_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE, DEPLOY_VERIFIER_ROLE, SURVEY_ROLE]);
    expect(jobCarriesPinnedCommit(DISCOVERY_ANALYST_ROLE)).toBe(true);
    expect(isReviewJobRole(DISCOVERY_ANALYST_ROLE)).toBe(false);
    expect(jobCarriesPinnedCommit(PROPOSAL_VERIFIER_ROLE)).toBe(true);
    for (const role of ["executor", "docs-writer", "project-manager", "", "constructor"]) expect(jobCarriesPinnedCommit(role), role).toBe(false);
  });

  it("a runner built before it refuses the job at parse: the role is a closed enum, so an old schema without it fails", () => {
    const oldRoles = new Set(["executor", "project-manager", "technical-architect", "product-owner", "cost-analyst", "performance-expert", "security-expert", "docs-writer", "accessibility-reviewer", "code-reviewer", "security-reviewer", "acceptance-tester", "debater"]);
    expect(oldRoles.has(PROPOSAL_VERIFIER_ROLE)).toBe(false);
    // The schema is strict: a role string outside the list does not parse, which is what a protocol-8 runner's own copy does with this role.
    expect(JobSchema.safeParse(sampleJob({ role: "proposal-verifier-x", review: { head_sha: SHA } })).success).toBe(false);
  });

  // Bug 135: the same older-runner case for the UX designer seat. A runner built before the role was runner-eligible has the role enum without it, so a claim reply holding such a job fails
  // the runner's strict parse (`invalid_reply`) and the run would die as `runner_lost`. The role is therefore gated by a capability the new runner lists, so the old one is never offered it.
  it("ux-designer: an older runner's closed role list refuses the job, so the role is gated by ux_designer_v1", () => {
    const oldRoles = RUNNER_ELIGIBLE_ROLES.filter((r) => r !== "ux-designer") as [string, ...string[]];
    expect(z.enum(oldRoles).safeParse("ux-designer").success).toBe(false);
    expect(z.enum(oldRoles).safeParse("accessibility-reviewer").success).toBe(true);
    expect(JobSchema.safeParse(sampleJob({ role: "ux-designer" })).success).toBe(true);
    expect(UX_DESIGNER_CAPABILITY).toBe("ux_designer_v1");
    expect(RUNNER_CAPABILITY_FOR_ROLE["ux-designer"]).toBe(UX_DESIGNER_CAPABILITY);
    expect(RUNNER_CAPABILITIES).toContain(UX_DESIGNER_CAPABILITY);
    expect(HelloMessage.safeParse({ ...hello, capabilities: [UX_DESIGNER_CAPABILITY] }).success).toBe(true);
  });

  // Bug 135 part 2: the researcher is gated the same way, by a capability the runner lists only when its owner turned web access on.
  it("researcher: an older runner's closed role list refuses the job, so the role is gated by researcher_web_v1, and the job's tool list is the web pair and a Read", () => {
    const oldRoles = RUNNER_ELIGIBLE_ROLES.filter((r) => r !== "researcher") as [string, ...string[]];
    expect(z.enum(oldRoles).safeParse("researcher").success).toBe(false);
    expect(JobSchema.safeParse(sampleJob({ role: "researcher" })).success).toBe(true);
    expect(RESEARCHER_WEB_CAPABILITY).toBe("researcher_web_v1");
    expect(RUNNER_CAPABILITY_FOR_ROLE.researcher).toBe(RESEARCHER_WEB_CAPABILITY);
    expect(HelloMessage.safeParse({ ...hello, capabilities: [RESEARCHER_WEB_CAPABILITY] }).success).toBe(true);
    expect([...RESEARCHER_RUNNER_TOOLS]).toEqual(["WebFetch", "WebSearch", "Read"]);
    expect([...NO_CHECKOUT_ROLES]).toEqual(["researcher"]);
  });

  it("is gated by the proposal_verifier capability, and no other role is", () => {
    // D#6 RUNNER-WAKE R3a: wake_v1 is a capability too, but it gates no role (below).
    expect([...RUNNER_CAPABILITIES]).toEqual(["proposal_verifier", "check_only_v1", "wake_v1", "plane_merge_v1", "memory_limit_v1", "plane_merge_queue_v1", "discovery_analyst", "conflict_facts_v1", "ordered_facts_v1", "tip_publish_v1", "mem_proposal_v1", "browser_chrome_v1", "deploy_order_v1", "browser_playwright_v1", "overlap_facts_v1", "engine_bridge_v1", "sandbox_commands_v1", "device_register_v1", "project_setup_v1", "survey_v1", "machine_login_v1", "repo_token_refresh_v1", "watch_mode_v1", "kvm_fact_v1", "preflight_v1", "heartbeat_inventory_v1", "engine_lease_v1", "survey_public_v1", "twin_v1", "platform_fact_v1", "engine_carry_v1", "gh_login_v1", "engine_session_v1", "app_backend_v1", "app_publish_v1", "engine_migrate_layout_v1", "engine_two_repo_v1", "mem_sync_v1", "mem_restore_v1", "engine_token_login_v1", "ux_designer_v1", "researcher_web_v1"]);
    expect(RUNNER_CAPABILITY_FOR_ROLE).toEqual({ [PROPOSAL_VERIFIER_ROLE]: "proposal_verifier", [DISCOVERY_ANALYST_ROLE]: "discovery_analyst", [SURVEY_ROLE]: "survey_v1", "ux-designer": "ux_designer_v1", researcher: "researcher_web_v1" });
    expect(LIGHT_JOB_ROLES).toContain(DISCOVERY_ANALYST_ROLE);
    expect(JobSchema.safeParse(sampleJob({ role: DISCOVERY_ANALYST_ROLE, review: { head_sha: SHA } })).success).toBe(true);
    // The analyst's job carries a pinned commit, and the schema refuses a malformed one. A job with no `review` at all parses here (the field is optional
    // for every role); that absence is refused by the runner's verifyJob as review_sha_missing (fx-runner proposalVerifierRunner.test.ts, run for both roles).
    expect(jobCarriesPinnedCommit(DISCOVERY_ANALYST_ROLE)).toBe(true);
    for (const bad of ["", "abc", "A".repeat(40), "a".repeat(41)]) expect(JobSchema.safeParse(sampleJob({ role: DISCOVERY_ANALYST_ROLE, review: { head_sha: bad } })).success, bad).toBe(false);
  });

  it("the runner tool list is the bare Read, Glob and Grep: no Bash, no LS, no edit, no network", () => {
    expect([...PROPOSAL_VERIFIER_RUNNER_TOOLS]).toEqual(["Read", "Glob", "Grep"]);
    expect(Object.isFrozen(PROPOSAL_VERIFIER_RUNNER_TOOLS)).toBe(true);
  });
});

describe("hello capabilities", () => {
  const parse = (capabilities: unknown) => HelloMessage.safeParse({ ...hello, capabilities }).success;

  it("are optional: a hello without them still parses, so a runner built before them is unchanged", () => {
    expect(HelloMessage.safeParse(hello).success).toBe(true);
    expect(parse([])).toBe(true);
    expect(parse(["proposal_verifier"])).toBe(true);
    expect(parse(["discovery_analyst"])).toBe(true);
    expect(parse(["conflict_facts_v1"])).toBe(true);
  });

  it("refuse an unknown code, a repeat, a non-list and anything that is not a string", () => {
    for (const bad of [["proposal_verifier", "proposal_verifier"], ["shell"], ["Proposal_Verifier"], "proposal_verifier", [1], [null], {}]) expect(parse(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("the shared read guard", () => {
  it("builds the sandbox's exact command for its checkout", () => {
    expect(verifierGuardCommand("/vercel/sandbox/repo")).toBe(`/bin/sh -c '${VERIFIER_READ_GUARD_SCRIPT}' fx-read-guard /vercel/sandbox/repo`);
    expect(verifierReadGuardHook("/w").matcher).toBe("Read|Glob|Grep");
    expect(verifierReadGuardHook("/w").hooks).toHaveLength(1);
  });

  it("refuses a checkout the command could not carry unquoted (fail closed: no settings, no run)", () => {
    for (const dir of ["", "relative/dir", "/a b", "/a;rm -rf", "/a'b", "/a$(x)", "/a/../b", "/a/./b", "/a/", "/a\nb", "/a`b`", "/a*", "/-x"]) {
      expect(isGuardableCheckout(dir), JSON.stringify(dir)).toBe(false);
      expect(() => verifierGuardCommand(dir), JSON.stringify(dir)).toThrow();
    }
    for (const dir of ["/home/u/.local/state/fx-runner/workspaces/0b6c1a8e-0d6e-4c4b-9d2a-2b7f9e4e1c11", "/vercel/sandbox/repo", "/w"]) expect(isGuardableCheckout(dir), dir).toBe(true);
  });
});
