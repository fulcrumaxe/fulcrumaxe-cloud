import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadReviewContext } from "../../src/review/context.js";
import { buildReviewPrompt } from "../../src/review/reviewPrompts.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * D#1013: a Close reason is never in a prompt. `person_request` (loadReviewContext) matches only `request_changes:<correction
 * id>` refs joined to work_item_corrections, so a `close:<...>` transition can never reach it; and no review prompt builder
 * takes a close reason as input at all, so one cannot appear even by accident. Proven against an item closed with a reason,
 * reopened and approved (a build run started): the review context has `person_request` false and nothing in it, or in a
 * built reviewer prompt from it, holds a word of the reason.
 */
const h = pgHarness();
const SECRET_WORDS = "PEACHSHELL-CLOSE-REASON-WORDS";

describe("a Close reason is never in a review prompt [pg]", () => {
  it("person_request is false, and neither the review context nor a built prompt contains the reason's words", async () => {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    const discussionId = randomUUID();
    const ghNumber = 7001;
    await h.admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)`, [accountId, `cus_test_${accountId}`]);
    await h.admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, gh_owner, gh_name, product, execution_mode) VALUES ($1, $2, $3, 'acme', 'widgets', 'team', 'sandbox')`, [repoId, accountId, Math.floor(Math.random() * 1_000_000_000)]);
    await h.admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'triaged', $4)`, [workItemId, accountId, repoId, ghNumber]);
    await h.admin.query(`INSERT INTO discussions (id, account_id, number, repo_id, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, $4, 'feature', 'A feature', $5, 'internal', 'system')`, [discussionId, accountId, 1, repoId, workItemId]);
    await h.admin.query(`UPDATE work_items SET discussion_id = $1 WHERE id = $2`, [discussionId, workItemId]);
    await h.admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec body', encode(sha256(convert_to('spec body', 'UTF8')), 'hex'), 'system')`, [accountId, workItemId]);

    // Close with a reason, then reopen, as closeWorkItem's own transitions would record (source prefixed `close:`, never `request_changes:`).
    const closeTransition = (
      await h.admin.query<{ id: string }>(
        `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'triaged', 'closed', 'control_plane', $3, now()) RETURNING id`,
        [accountId, workItemId, `close:${randomUUID()}`],
      )
    ).rows[0]!.id;
    await h.admin.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, NULL)`, [closeTransition, accountId, workItemId, SECRET_WORDS]);
    await h.admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [workItemId]);
    await h.admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'closed', 'triaged', 'control_plane', $3, now())`, [accountId, workItemId, `reopen:${randomUUID()}`]);

    // Approved: a build run started (an executor run exists for the item).
    await h.admin.query(`UPDATE work_items SET stage = 'in_progress' WHERE id = $1`, [workItemId]);
    await h.admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'triaged', 'in_progress', 'control_plane', $3, now())`, [accountId, workItemId, `approve:${randomUUID()}`]);
    await h.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', 'running')`, [randomUUID(), accountId, workItemId]);

    const loaded = await loadReviewContext(h.pureAppUserPool, accountId, workItemId);
    if (!loaded.ok) throw new Error(loaded.reason);
    const { ctx } = loaded;
    expect(ctx.personRequestPending).toBe(false);
    expect(JSON.stringify(ctx)).not.toContain(SECRET_WORDS);

    const prompt = buildReviewPrompt({ role: "code-reviewer", owner: ctx.owner, name: ctx.name, issue: ctx.issue, pr: 41, headSha: "a".repeat(40), baseRef: "main", branch: ctx.branch, version: ctx.specVersion, spec: "1. Add a footer." });
    expect(prompt).not.toContain(SECRET_WORDS);
  });
});
