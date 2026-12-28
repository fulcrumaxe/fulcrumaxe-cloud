import { describe, expect, it } from "vitest";
import { ENGINE_UPDATE_DOCUMENTS, GITHUB_GRAPHQL_DOCUMENTS, LOCAL_ONLY_ALLOWLIST, localOnlyGithub, localOnlyViolation, type GithubClient, type GithubRequest } from "../src/localOnlyGithub.js";
import { NO_CHECKS_WAIT_MS, assessEngineUpdateMerge } from "../src/engineUpdateMerge.js";
import type { EngineUpdateMergeState, HeadChecks } from "../src/runPullRequest.js";

/**
 * D#587 (A40, and A10 with a named method): the engine update's merge read is one fixed document, on the engineUpdate client only; the merge keeps its pin to one repository, number and head, and a method other than squash
 * is let through only when the pin itself names that method.
 */
const NOT = "not_allowlisted";
const SHA = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
const DOC = ENGINE_UPDATE_DOCUMENTS.EngineUpdateMerge;
const gql = (query: string, variables: Record<string, unknown>): GithubRequest => ({ method: "POST", path: "/graphql", body: { query, variables } });
const MERGE = (n: number, body: unknown): GithubRequest => ({ method: "PUT", path: `/repos/acme/widgets/pulls/${n}/merge`, body });

describe("A40 the engine update merge read", () => {
  it("selects the pull request's state, names, head, base, mergeability, and the repository's merge settings: no check, file, patch, comment, review, author or login", () => {
    for (const word of ["files", "patch", "diff", "comments", "reviews", "author", "login", "body", "title", "labels", "object(", "ref(", "mergedBy"]) expect(DOC, word).not.toContain(word);
    expect(DOC.match(/pullRequest\(/g)).toHaveLength(1);
    expect(DOC).toContain("mergeStateStatus");
    // This read's token may not read checks, so it asks for none.
    expect(DOC).not.toContain("statusCheckRollup");
  });

  it("is allowed on the engineUpdate client with exactly owner, name and number, and on no other client", () => {
    const ok = gql(DOC, { owner: "acme", name: "widgets", number: 7 });
    expect(localOnlyViolation(ok, [], { engineUpdate: true })).toBeNull();
    for (const variables of [{ owner: "acme", name: "widgets" }, { owner: "acme", name: "widgets", number: 0 }, { owner: "acme", name: "widgets", number: "7" }, { owner: "acme", name: "widgets", number: 7, cursor: "x" }, { owner: "..", name: "widgets", number: 7 }]) {
      expect(localOnlyViolation(gql(DOC, variables), [], { engineUpdate: true }), JSON.stringify(variables)).toBe(NOT);
    }
    for (const options of [{}, { gate1Attest: true }, { gate1Status: true }, { engineRemove: true }, { setupInstall: true }, { setupFinish: true }, { markReadyOnly: true }]) expect(localOnlyViolation(ok, [], options), JSON.stringify(options)).toBe(NOT);
    for (const edited of [DOC.replace("mergeStateStatus", "mergeStateStatus files(first: 1) { totalCount }"), DOC.replace("commit { oid }", "commit { oid statusCheckRollup { state } }"), `${DOC} `]) {
      expect(localOnlyViolation(gql(edited, { owner: "acme", name: "widgets", number: 7 }), [], { engineUpdate: true })).toBe(NOT);
    }
    expect(LOCAL_ONLY_ALLOWLIST.find((e) => e.id === "A40")).toMatchObject({ method: "POST", only: "engineUpdate" });
    expect(Object.values(GITHUB_GRAPHQL_DOCUMENTS)).not.toContain(DOC);
  });

  it("a caller can send it only by name, and the wrapper refuses it on a client without the option before anything is sent", async () => {
    const sent: GithubRequest[] = [];
    const inner: GithubClient = { request: async (req) => (sent.push(req), { status: 200, body: { data: {} } }) };
    await localOnlyGithub(inner, { engineUpdate: true }).graphql("EngineUpdateMerge", { owner: "acme", name: "widgets", number: 7 });
    await expect(localOnlyGithub(inner).graphql("EngineUpdateMerge", { owner: "acme", name: "widgets", number: 7 })).rejects.toMatchObject({ rule: NOT });
    expect(sent).toHaveLength(1);
  });
});

describe("A10 with a method named by the pin", () => {
  const pinned = (method?: "squash" | "merge" | "rebase") => ({ installMerge: { owner: "acme", name: "widgets", number: 7, sha: SHA, ...(method === undefined ? {} : { method }) } });

  it("a pin without a method holds squash and nothing else; a pin that names a method holds that method and nothing else", () => {
    for (const m of ["squash", "merge", "rebase"] as const) {
      expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: m }), [], pinned(m)), m).toBeNull();
      for (const other of ["squash", "merge", "rebase"] as const) if (other !== m) expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: other }), [], pinned(m)), `${m} pin, ${other} call`).toBe(NOT);
    }
    expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: "squash" }), [], pinned())).toBeNull();
    expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: "merge" }), [], pinned())).toBe(NOT);
    expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: "rebase" }), [], pinned())).toBe(NOT);
  });

  it("a merge or rebase body is refused on every client that is not pinned, and the pin still ties the call to its repository, number and head", () => {
    for (const options of [{}, { setupInstall: true }, { engineUpdate: true }, { gate1Attest: true }]) for (const m of ["merge", "rebase"]) expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: m }), [], options), `${JSON.stringify(options)} ${m}`).toBe(NOT);
    expect(localOnlyViolation(MERGE(8, { sha: SHA, merge_method: "merge" }), [], pinned("merge"))).toBe(NOT);
    expect(localOnlyViolation(MERGE(7, { sha: "f".repeat(40), merge_method: "merge" }), [], pinned("merge"))).toBe(NOT);
    expect(localOnlyViolation(MERGE(7, { sha: SHA, merge_method: "merge", commit_title: "x" }), [], pinned("merge"))).toBe(NOT);
    expect(localOnlyViolation({ method: "PUT", path: "/repos/acme/other/pulls/7/merge", body: { sha: SHA, merge_method: "merge" } }, [], pinned("merge"))).toBe(NOT);
  });

  it("a pin with a method this fence does not know is refused when the client is made", () => {
    const inner: GithubClient = { request: async () => ({ status: 200, body: {} }) };
    expect(() => localOnlyGithub(inner, { installMerge: { owner: "acme", name: "widgets", number: 7, sha: SHA, method: "fast-forward" as never } })).toThrow(TypeError);
  });
});

describe("the decision (no I/O)", () => {
  const facts = { head: SHA, to: "1.2.0" };
  const clean: EngineUpdateMergeState = { state: "OPEN", merged: false, draft: false, headRef: "fx/engine-update-1.2.0", headSha: SHA, baseRef: "main", defaultBranch: "main", sameRepository: true, mergeable: "MERGEABLE", mergeState: "CLEAN", allowed: { squash: true, merge: true, rebase: true } };

  type Read = Extract<HeadChecks, { read: true }>;
  const green: Read = { read: true, youngSince: "2026-12-10T10:00:00.000Z", red: [], running: [], total: 1 };
  const assess = (f: typeof facts, s: EngineUpdateMergeState | null, opts: Parameters<typeof assessEngineUpdateMerge>[3] = {}, checks: HeadChecks = green) => assessEngineUpdateMerge(f, s, checks, opts);

  it("merges only a clean, mergeable pull request whose checks passed, choosing squash, then merge, then rebase", () => {
    expect(assess(facts, clean)).toEqual({ ok: true, method: "squash" });
    expect(assess(facts, { ...clean, allowed: { squash: false, merge: true, rebase: true } })).toEqual({ ok: true, method: "merge" });
    expect(assess(facts, { ...clean, allowed: { squash: false, merge: false, rebase: true } })).toEqual({ ok: true, method: "rebase" });
    expect(assess(facts, { ...clean, allowed: { squash: false, merge: false, rebase: false } })).toEqual({ ok: false, reason: "merge_method" });
  });

  it("a head commit with no checks at all: waits while it is young, then needs the person's explicit confirmation, and nothing else lets it through", () => {
    const none: Read = { ...green, total: 0 };
    const at = Date.parse("2026-12-10T10:00:00.000Z");
    const min = 60 * 1000;
    expect(NO_CHECKS_WAIT_MS).toBe(10 * min);
    // (a) pushed less than 10 minutes ago: CI may not have registered yet, so it is pending, whatever is confirmed
    expect(assess(facts, clean, { now: at }, none)).toEqual({ ok: false, reason: "checks_pending" });
    expect(assess(facts, clean, { now: at + 10 * min - 1, confirmNoChecks: true }, none)).toEqual({ ok: false, reason: "checks_pending" });
    // (b) 10 minutes or more: no_checks without the confirmation, a merge with it
    expect(assess(facts, clean, { now: at + 10 * min }, none)).toEqual({ ok: false, reason: "no_checks" });
    expect(assess(facts, clean, { now: at + 3 * 60 * min }, none)).toEqual({ ok: false, reason: "no_checks" });
    expect(assess(facts, clean, { now: at + 10 * min, confirmNoChecks: true }, none)).toEqual({ ok: true, method: "squash" });
    expect(assess(facts, clean, { now: at + 10 * min, confirmNoChecks: false }, none)).toEqual({ ok: false, reason: "no_checks" });
    // no date, or one in the future, is young
    expect(assess(facts, clean, { now: at + 99 * min, confirmNoChecks: true }, { ...none, youngSince: null })).toEqual({ ok: false, reason: "checks_pending" });
    expect(assess(facts, clean, { now: at - 5 * min, confirmNoChecks: true }, none)).toEqual({ ok: false, reason: "checks_pending" });
    // the confirmation never overrides a real check result or any other refusal
    const late = { now: at + 99 * min, confirmNoChecks: true };
    expect(assess(facts, clean, late, { ...green, red: ["ci"] })).toEqual({ ok: false, reason: "checks_failed" });
    expect(assess(facts, clean, late, { ...green, running: ["ci"] })).toEqual({ ok: false, reason: "checks_pending" });
    expect(assess(facts, clean, late, { read: false })).toEqual({ ok: false, reason: "checks_unread" });
    expect(assess(facts, { ...clean, mergeState: "BLOCKED" }, { now: at + 99 * min, confirmNoChecks: true }, none)).toEqual({ ok: false, reason: "blocked" });
    expect(assess(facts, { ...clean, draft: true }, { now: at + 99 * min, confirmNoChecks: true }, none)).toEqual({ ok: false, reason: "draft" });
  });

  it("everything else is a refusal with a reason, and a different update branch name or version is a different pull request", () => {
    expect(assess(facts, null)).toEqual({ ok: false, reason: "pr_changed" });
    expect(assess({ ...facts, to: "1.3.0" }, clean)).toEqual({ ok: false, reason: "pr_changed" });
    expect(assess({ ...facts, head: "e".repeat(40) }, clean)).toEqual({ ok: false, reason: "pr_changed" });
    expect(assess(facts, { ...clean, defaultBranch: null })).toEqual({ ok: false, reason: "pr_changed" });
    expect(assess(facts, { ...clean, merged: true, state: "MERGED" })).toEqual({ ok: false, reason: "merged" });
    expect(assess(facts, { ...clean, merged: true, state: "MERGED", headSha: "e".repeat(40) })).toEqual({ ok: false, reason: "pr_changed" });
    for (const state of ["BEHIND", "BLOCKED", "DIRTY", "DRAFT", "HAS_HOOKS", "UNKNOWN", "UNSTABLE"] as const) expect(assess(facts, { ...clean, mergeState: state }).ok, state).toBe(false);
    expect(assess(facts, { ...clean, mergeable: "UNKNOWN" })).toEqual({ ok: false, reason: "computing" });
  });
});
