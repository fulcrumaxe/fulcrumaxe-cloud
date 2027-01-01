import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { HOLD_SEEN, PLATFORM_HOLD_CODE,TAKE_BACK_ASKED_CODE, TAKE_BACK_ASKED_KEY, listHeadRemovals, recordDriverEvent } from '@fx/core/src/work-items/driverEvents.js';
import { readMergeQueueState, readQueuedToMerge } from '@fx/core/src/work-items/mergeReadiness.js';
import { readPersonRemovalHold } from '@fx/core/src/work-items/queueRemovalHold.js';
import type { GithubWebhookPayload } from '../src/eventMapper.js';
import { privateQueuePair } from '../src/privateQueuePair.js';
import { handleGithubWebhookEventForApp } from '../src/webhookGate.js';
import { verifyWebhookSignature } from '../src/webhookSignature.js';
import { loadFixture } from './helpers/fixtures.js';
import { seedAccountWithRepo, type SeedRefs } from './helpers/seed.js';

/**
 * D#694 B7-1, survey item 3 [pg]: a delivery for a paired item's PUBLIC pull request (on the code repository, matched by the push record's repository, number and
 * generated branch) is linked to the item for `enqueued`, `dequeued` and `closed`. Each delivery is a body signed with the webhook secret, checked with the same
 * `verifyWebhookSignature` the route uses (a changed byte fails), and then handled by the route's own `handleGithubWebhookEventForApp` over real Postgres: the
 * resolved tenant, the item lookup and the writes are all the real ones.
 *
 * Not covered here, said in the PR: the Next.js request shell around those two calls (apps/web/app/api/github/webhook/handler.test.ts holds it, with a fake
 * `handle`, because that package has no Postgres).
 */
const SECRET = 'paired-queue-webhook-secret';
const HEAD = 'c'.repeat(40);
const PR = 12;
const CODE_REPO = 'acme/widgets-public';

describe('a paired public pull request: queue deliveries reach the item [pg]', () => {
  let adminPool: Pool;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let admin: PoolClient;
  let refs: SeedRefs;
  let privateRepoId: string;

  beforeAll(async () => {
    adminPool = createPool(process.env.GITHUB_DATABASE_URL!);
    appUserPool = createPool(process.env.GITHUB_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.GITHUB_DATABASE_URL_PLATFORM_OPS!);
    admin = await adminPool.connect();
    // The account's repository 9001 is the CODE repository here (a delivery from it resolves the tenant); the item is built in a private one.
    refs = await seedAccountWithRepo(admin, 7_800_000);
    privateRepoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, 9002, 'team')`, [privateRepoId, refs.accountId, refs.installationId]);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [appUserPool, platformOpsPool, adminPool]) await p.end();
  });

  /** An item with a platform-managed public pull request: its `plane_pushes` row names the code repository, the number and (generated) the branch. */
  async function pairedItem(): Promise<{ workItemId: string; branch: string; number: number }> {
    const workItemId = randomUUID();
    const number = PR + Math.floor(Math.random() * 100_000);
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage) VALUES ($1, $2, $3, 'feature', NULL, 'internal', 'pr_opened')`, [workItemId, refs.accountId, privateRepoId]);
    const { rows } = await admin.query<{ branch: string }>(
      `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
       VALUES ($1, $2, $3, $4, $5, 'pr_opened', $6, $6, $7, $8, $9) RETURNING branch`,
      [refs.accountId, workItemId, privateRepoId, CODE_REPO, 'd'.repeat(64), HEAD, number, `https://github.com/${CODE_REPO}/pull/${number}`, 'a'.repeat(40)],
    );
    return { workItemId, branch: rows[0]!.branch, number };
  }

  /** The delivery, as GitHub sends it: the exact bytes, signed with the secret, checked, then handled. A redelivery has the same delivery id. */
  async function deliver(item: { branch: string; number: number }, action: string, over: { ownBranch?: boolean; merged?: boolean; reason?: string; delivery?: string; head?: string; sender?: string } = {}) {
    const real = loadFixture<Record<string, unknown>>(over.merged ? 'pull_request.closed.merged.json' : 'pull_request.closed.unmerged.json');
    const pr = real.pull_request as Record<string, unknown>;
    const payload = {
      ...real,
      action,
      ...(over.reason !== undefined ? { reason: over.reason } : {}),
      ...(over.sender !== undefined ? { sender: { ...(real.sender as object), type: over.sender } } : {}),
      installation: { id: refs.ghInstallationId },
      repository: { ...(real.repository as object), id: refs.ghRepoId, full_name: CODE_REPO },
      pull_request: { ...pr, number: item.number, body: 'Mirrors a private change.', head: { ...(pr.head as Record<string, unknown>), ref: item.branch, sha: over.head ?? HEAD, ...(over.ownBranch ? { repo: { ...(real.repository as object), id: refs.ghRepoId, full_name: CODE_REPO } } : {}) }, ...(over.ownBranch ? { base: { ...(pr.base as Record<string, unknown>), ref: 'main', repo: { ...(real.repository as object), id: refs.ghRepoId, full_name: CODE_REPO, default_branch: 'main' } } } : {}), merged: over.merged === true },
    };
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    expect(verifyWebhookSignature(body, signature, SECRET)).toBe(true);
    expect(verifyWebhookSignature(`${body} `, signature, SECRET), 'one extra byte fails the signature').toBe(false);
    return handleGithubWebhookEventForApp({ appUserPool, platformOpsPool, hooks: {} }, 'pull_request', JSON.parse(body) as GithubWebhookPayload, over.delivery ?? `d-${randomUUID()}`, 'team');
  }
  const events = async (workItemId: string, kind: string) =>
    (await admin.query(`SELECT code, reasons, head_sha, pr_number, queue_entry_id, dedupe_key FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = $3 ORDER BY seq`, [refs.accountId, workItemId, kind])).rows;
  const stageOf = async (id: string) => (await admin.query<{ stage: string }>('SELECT stage FROM work_items WHERE id = $1', [id])).rows[0]!.stage;

  it('enqueued: one merge_enqueued for the PUBLIC number and head, however often it is delivered', async () => {
    const item = await pairedItem();
    for (let i = 0; i < 3; i++) await deliver(item, 'enqueued', { delivery: 'same-delivery' });
    expect(await events(item.workItemId, 'merge_enqueued')).toEqual([{ code: 'queue', reasons: [], head_sha: HEAD, pr_number: item.number, queue_entry_id: null, dedupe_key: `enqueued:${HEAD}` }]);
  });

  it('enqueued after the cloud recorded its own enqueue (the runner path): the same dedupe key, so there is one row, and it keeps the entry id', async () => {
    const item = await pairedItem();
    await withTenant(appUserPool, refs.accountId, (c) =>
      recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_enqueued', dedupeKey: `enqueued:${HEAD}`, code: 'queue', headSha: HEAD, prNumber: item.number, queueEntryId: 'MQE_kwDOentry' }),
    );
    expect(await deliver(item, 'enqueued')).toMatchObject({ handled: true, result: { applied: 'queue_event_recorded', recorded: false } });
    expect(await events(item.workItemId, 'merge_enqueued')).toEqual([{ code: 'queue', reasons: [], head_sha: HEAD, pr_number: item.number, queue_entry_id: 'MQE_kwDOentry', dedupe_key: `enqueued:${HEAD}` }]);
  });

  it('dequeued: one merge_dequeued per delivery, with the public number and head, naming the entry of the enqueued head', async () => {
    const item = await pairedItem();
    await deliver(item, 'enqueued');
    await withTenant(appUserPool, refs.accountId, (c) =>
      recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_enqueued', dedupeKey: `enqueued:${HEAD}:x`, code: 'queue', headSha: HEAD, prNumber: item.number, queueEntryId: 'MQE_kwDOentry' }),
    );
    for (let i = 0; i < 2; i++) await deliver(item, 'dequeued', { reason: 'MERGE_CONFLICT', delivery: 'dq-one' });
    expect(await events(item.workItemId, 'merge_dequeued')).toMatchObject([{ code: 'merge_conflict', head_sha: HEAD, pr_number: item.number, queue_entry_id: 'MQE_kwDOentry' }]);
  });

  it('closed (merged): the item moves to merged, and a queued item records merged_via_queue with the public number and head', async () => {
    const item = await pairedItem();
    await deliver(item, 'enqueued');
    expect(await deliver(item, 'closed', { merged: true })).toMatchObject({ handled: true });
    expect(await stageOf(item.workItemId)).toBe('merged');
    expect(await events(item.workItemId, 'merged_via_queue')).toMatchObject([{ head_sha: HEAD, pr_number: item.number }]);
    // Closed without a merge is linked too: the item is found (the stage follows the pull request), and a queue merge is not recorded for it.
    const other = await pairedItem();
    expect(await deliver(other, 'closed')).toMatchObject({ handled: true });
    expect(await events(other.workItemId, 'merged_via_queue')).toEqual([]);
  });

  /** The close of the item's private pull request, delivered by the private repository: the platform closes it once the public copy is merged. */
  async function closePrivate(workItemId: string) {
    const issue = 1 + Math.floor(Math.random() * 1_000_000);
    await admin.query('UPDATE work_items SET gh_number = $2 WHERE id = $1', [workItemId, issue]);
    const real = loadFixture<Record<string, unknown>>('pull_request.closed.unmerged.json');
    const pr = real.pull_request as { head: { repo: object }; base: { repo: object } };
    const repository = { ...(real.repository as object), id: 9002, full_name: 'acme/widgets' };
    const payload = {
      ...real,
      installation: { id: refs.ghInstallationId },
      repository,
      pull_request: { ...pr, number: 3, body: `Closes #${issue}`, head: { ...pr.head, ref: `fx/issue-${issue}`, repo: { ...pr.head.repo, id: 9002 } }, base: { ...pr.base, repo: { ...pr.base.repo, id: 9002 } } },
    };
    return handleGithubWebhookEventForApp({ appUserPool, platformOpsPool, hooks: {} }, 'pull_request', payload as unknown as GithubWebhookPayload, `d-${randomUUID()}`, 'team');
  }

  it("the private pull request's close after the public merge is nothing new; the item stays merged", async () => {
    const item = await pairedItem();
    await deliver(item, 'closed', { merged: true });
    expect(await closePrivate(item.workItemId)).toMatchObject({ handled: true, result: { applied: 'transitioned', recorded: false } });
    expect(await stageOf(item.workItemId)).toBe('merged');
  });

  it('any other move out of merged still fails: a close from the public repository, and a private close when no public merge is on record', async () => {
    const item = await pairedItem();
    await deliver(item, 'closed', { merged: true });
    await expect(deliver(item, 'closed')).rejects.toThrow(/merged/);
    const unrecorded = await pairedItem();
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [unrecorded.workItemId]);
    await expect(closePrivate(unrecorded.workItemId)).rejects.toThrow(/merged/);
  });

  const PRIVATE_HEAD = 'a'.repeat(40);
  /** What the merge gate writes for a paired item: `head_sha` is the private head the reviewers judged, and the key names the public head it sent to the queue. */
  async function gateSent(key = `enqueued:${HEAD}`, privateNumber = 3): Promise<Awaited<ReturnType<typeof pairedItem>>> {
    const item = await pairedItem();
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, 'code-reviewer', 'production', 'succeeded', $3)`, [refs.accountId, item.workItemId, PRIVATE_HEAD]);
    await withTenant(appUserPool, refs.accountId, async (c) => {
      const fact = { workItemId: item.workItemId, headSha: PRIVATE_HEAD, prNumber: privateNumber, dialVersion: 0 };
      await recordDriverEvent(c, refs.accountId, { ...fact, kind: 'merge_gate', dedupeKey: `${PRIVATE_HEAD}:${HEAD}:merge_enqueued`, code: 'merge_enqueued' });
      await recordDriverEvent(c, refs.accountId, { ...fact, kind: 'merge_enqueued', dedupeKey: key, code: 'queue' });
    });
    return item;
  }

  it('closed (merged) at the public head the gate sent, which is not the private head on its fact: no escalation, and the policy receipt', async () => {
    const item = await gateSent();
    await deliver(item, 'closed', { merged: true });
    expect(await events(item.workItemId, 'merged_via_queue')).toMatchObject([{ head_sha: HEAD }]);
    expect(await events(item.workItemId, 'escalated')).toEqual([]);
    const receipts = await admin.query(`SELECT chosen, actor FROM decision_receipts WHERE work_item_id = $1 AND decision_type = 'merge_after_reviews'`, [item.workItemId]);
    expect(receipts.rows).toEqual([{ chosen: 'act', actor: 'policy' }]);
  });

  it('closed (merged) at another head than the public one sent, the private head included: escalated', async () => {
    for (const head of ['e'.repeat(40), PRIVATE_HEAD]) {
      const item = await gateSent();
      await deliver(item, 'closed', { merged: true, head });
      expect(await events(item.workItemId, 'escalated')).toMatchObject([{ code: 'merged_head_differs', head_sha: head }]);
    }
  });

  it('closed (merged) when the enqueue fact does not name the public head: it cannot be compared, so it is escalated', async () => {
    const item = await gateSent('enqueued:nohead');
    await deliver(item, 'closed', { merged: true });
    expect(await events(item.workItemId, 'escalated')).toMatchObject([{ code: 'merged_head_differs' }]);
  });

  it("a person's removal of the public pull request is seen by every reader of the item's private pair, and their merge by hand gets no policy receipt", async () => {
    const item = await gateSent();
    await deliver(item, 'enqueued');
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    await withTenant(appUserPool, refs.accountId, async (c) => {
      expect(await readMergeQueueState(c, refs.accountId, item.workItemId), 'the card').toMatchObject({ state: 'removed', removed_by: 'person' });
      expect(await readQueuedToMerge(c, refs.accountId, item.workItemId, 3), 'not Queued').toBeNull();
      expect(await listHeadRemovals(c, refs.accountId, item.workItemId, PRIVATE_HEAD, 3), 'no retry').toEqual([{ reasons: ['actor_user'] }]);
      expect(await readPersonRemovalHold(c, refs.accountId, item.workItemId), 'the hold').toBe('person');
    });
    await deliver(item, 'closed', { merged: true });
    expect((await admin.query(`SELECT 1 FROM decision_receipts WHERE work_item_id = $1`, [item.workItemId])).rowCount).toBe(0);
  });

  const held = (workItemId: string) => withTenant(appUserPool, refs.accountId, (c) => readPersonRemovalHold(c, refs.accountId, workItemId));
  /** A run-action request as a person's press files it (`press:` on its hash, written by the server), or one something else filed. */
  const request = (workItemId: string, hash: string, o: { key?: string; state?: string } = {}) =>
    admin.query(`INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash, state, outcome, finished_at) VALUES ($1, 'advance_work_item', $2, $3, 'session', $4, $5, $6, '{"advance":"started"}'::jsonb, now())`, [refs.accountId, workItemId, `session:${randomUUID()}`, o.key ?? randomUUID(), hash, o.state ?? 'done']);
  /** The hash of the item's own start, which Check the merge and Queue again file; `otherHash` is what Request changes files (it names the note too). */
  const startHash = (workItemId: string) => `press:${createHash('sha256').update(`advance_work_item:${workItemId}`).digest('hex')}`;
  const otherHash = 'press:request-changes';
  const heldAt = (workItemId: string, head: string) => withTenant(appUserPool, refs.accountId, (c) => readPersonRemovalHold(c, refs.accountId, workItemId, head));

  it("only a person's press after the removal ends the hold: a request without the mark does not, and a later removal holds again", async () => {
    const item = await gateSent();
    await request(item.workItemId, startHash(item.workItemId));
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    expect(await held(item.workItemId), 'a press from before the removal').toBe('person');
    await request(item.workItemId, startHash(item.workItemId).slice('press:'.length));
    expect(await held(item.workItemId), 'no mark').toBe('person');
    await request(item.workItemId, startHash(item.workItemId));
    expect(await held(item.workItemId)).toBeNull();
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    expect(await held(item.workItemId)).toBe('person');
  });

  it('Check the merge and Queue again end the hold for the head taken out; other presses only for a new head; answering a question and a press that did not get through never', async () => {
    const item = await gateSent();
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    for (const state of ['refused', 'failed']) await request(item.workItemId, startHash(item.workItemId), { state });
    expect(await held(item.workItemId), 'the press did not get through').toBe('person');
    await request(item.workItemId, startHash(item.workItemId), { key: `startask:${randomUUID()}` });
    await request(item.workItemId, startHash(item.workItemId), { key: `subitem:${randomUUID()}` });
    expect(await heldAt(item.workItemId, 'b'.repeat(40)), 'an answer, even for a new head').toBe('person');
    expect(await heldAt(item.workItemId, PRIVATE_HEAD)).toBe('person');
    await request(item.workItemId, otherHash);
    expect(await heldAt(item.workItemId, PRIVATE_HEAD), 'Request changes, the same head').toBe('person');
    expect(await heldAt(item.workItemId, 'b'.repeat(40)), 'Request changes, the new head').toBeNull();
    // Build again is the item's own start, pressed while the item needs a person.
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'pr_opened', 'needs_human', now(), 'control_plane', $3)`, [refs.accountId, item.workItemId, randomUUID()]);
    await request(item.workItemId, startHash(item.workItemId));
    expect(await heldAt(item.workItemId, PRIVATE_HEAD), 'Build again, the same head').toBe('person');
    expect(await heldAt(item.workItemId, 'b'.repeat(40)), 'Build again, the new head').toBeNull();
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'needs_human', 'pr_opened', now(), 'control_plane', $3)`, [refs.accountId, item.workItemId, randomUUID()]);
    await request(item.workItemId, startHash(item.workItemId));
    expect(await heldAt(item.workItemId, PRIVATE_HEAD)).toBeNull();
  });

  it("Back to discussion and Treat as a feature start the same request but are not a queue press; a recorded Queue again is one, wherever the item is", async () => {
    const item = await gateSent();
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'needs_human', 'discussing', now(), 'control_plane', $3)`, [refs.accountId, item.workItemId, randomUUID()]);
    await request(item.workItemId, startHash(item.workItemId));
    expect(await heldAt(item.workItemId, PRIVATE_HEAD)).toBe('person');
    expect(await heldAt(item.workItemId, 'b'.repeat(40)), 'a real change after it').toBeNull();
    await admin.query(`INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, $2, 'work_item.sent_back', $3::jsonb)`, [refs.accountId, randomUUID(), JSON.stringify({ action: 'queue_again', work_item_id: item.workItemId, pr_number: 3, head_sha: PRIVATE_HEAD })]);
    expect(await heldAt(item.workItemId, PRIVATE_HEAD)).toBeNull();
  });

  it("a removal recorded under a success reason holds nothing", async () => {
    const item = await gateSent();
    await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_dequeued', dedupeKey: `s:${randomUUID()}`, code: 'merge', reasons: ['actor_user'], headSha: PRIVATE_HEAD, prNumber: 3 }));
    expect(await held(item.workItemId)).toBeNull();
  });

  it('the public head the gate sent is found on its fact even after the push record moved on', async () => {
    const item = await gateSent();
    await admin.query('UPDATE plane_pushes SET head_sha = $2, source_head = $3 WHERE work_item_id = $1', [item.workItemId, 'e'.repeat(40), 'f'.repeat(40)]);
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    expect(await events(item.workItemId, 'merge_dequeued')).toMatchObject([{ reasons: ['actor_user'], head_sha: PRIVATE_HEAD, pr_number: 3 }]);
  });

  it('a pull request a runner merges keeps the public pair, and only the code repository is paired', async () => {
    const item = await gateSent();
    const pair = (repoFullName: string) => withTenant(appUserPool, refs.accountId, (c) => privateQueuePair(c, refs.accountId, item.workItemId, { repoFullName, prNumber: item.number, headSha: HEAD }));
    expect(await pair(CODE_REPO)).toEqual({ prNumber: 3, headSha: PRIVATE_HEAD, determined: true });
    expect(await pair('acme/widgets')).toEqual({ prNumber: item.number, headSha: HEAD, determined: true });
    const delegated = await pairedItem();
    await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: delegated.workItemId, kind: 'merge_gate', dedupeKey: `g:${randomUUID()}`, code: 'merge_delegated', headSha: PRIVATE_HEAD, prNumber: 3, dialVersion: 0 }));
    await deliver(delegated, 'dequeued', { reason: 'MANUAL' });
    expect(await events(delegated.workItemId, 'merge_dequeued')).toMatchObject([{ pr_number: delegated.number, head_sha: HEAD }]);
  });

  it("GitHub's own removal and the platform's take-back of its own arm are not a person's", async () => {
    for (const reason of ['CI_FAILURE', 'MERGE_CONFLICT']) {
      const item = await gateSent();
      await deliver(item, 'dequeued', { reason, sender: 'Bot' });
      expect(await held(item.workItemId), reason).toBeNull();
    }
    const item = await gateSent();
    await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_dequeued', dedupeKey: `hold:${randomUUID()}`, code: PLATFORM_HOLD_CODE, reasons: ['hold_stopped'], headSha: PRIVATE_HEAD, prNumber: 3 }));
    await deliver(item, 'dequeued', { reason: 'MANUAL', sender: 'Bot' });
    expect(await held(item.workItemId), "GitHub's report of our own dequeue").toBeNull();
  });

  const takeBack = (workItemId: string) =>
    withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId, kind: 'merge_dequeued', dedupeKey: `hold:${randomUUID()}`, code: PLATFORM_HOLD_CODE, reasons: ['hold_stopped'], headSha: PRIVATE_HEAD, prNumber: 3 }));
  /** holdDisarm's record that it is about to take the newest arm back: a start hold's, or any other hold's. */
  const intent = async (workItemId: string, [code, key]: readonly [string, string]) => {
    const arm = (await admin.query("SELECT max(seq) AS seq FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_enqueued'", [workItemId])).rows[0].seq;
    await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId, kind: 'platform_check', dedupeKey: `${key}${arm}`, code }));
  };
  const INTENTS = [['gate_ask_held', 'held:dq:arm:'], [TAKE_BACK_ASKED_CODE, TAKE_BACK_ASKED_KEY]] as const;
  const armed = async () => {
    const item = await gateSent();
    await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_enqueued', dedupeKey: `enqueued:${HEAD}`, code: 'queue', headSha: PRIVATE_HEAD, prNumber: 3, dialVersion: 0 }));
    return item;
  };
  const counted = (workItemId: string) => withTenant(appUserPool, refs.accountId, (c) => listHeadRemovals(c, refs.accountId, workItemId, PRIVATE_HEAD, 3));

  it("after our take-back, a queuing again on GitHub counts as an enqueue: a person's removal after it is theirs", async () => {
    const item = await armed();
    await takeBack(item.workItemId);
    await deliver(item, 'enqueued');
    expect(await events(item.workItemId, 'platform_check')).toMatchObject([{ reasons: [] }]);
    await deliver(item, 'dequeued', { reason: 'MANUAL' });
    expect(await held(item.workItemId)).toBe('person');
    expect(await counted(item.workItemId)).toEqual([{ reasons: ['actor_user'] }]);
  });

  it("a removal from before the take-back was recorded as coming is not its answer; one that came after that record is", async () => {
    const early = await armed();
    await deliver(early, 'dequeued', { reason: 'MANUAL' });
    for (const i of INTENTS) await intent(early.workItemId, i);
    await takeBack(early.workItemId);
    expect(await held(early.workItemId), 'the removal came first').toBe('person');
    for (const i of INTENTS) {
      const ours = await armed();
      await intent(ours.workItemId, i);
      await deliver(ours, 'dequeued', { reason: 'MANUAL', sender: 'Bot' });
      await takeBack(ours.workItemId);
      expect(await held(ours.workItemId), `${i[0]}: GitHub told of our dequeue before we wrote it down`).toBeNull();
      expect(await counted(ours.workItemId)).toEqual([]);
    }
  });

  it("a take-back GitHub refused does not excuse a person's removal once a later take-back succeeds", async () => {
    for (const i of INTENTS) {
      const item = await armed();
      await intent(item.workItemId, i);
      await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'platform_check', dedupeKey: `hold:${randomUUID()}`, code: HOLD_SEEN.couldNot }));
      await deliver(item, 'dequeued', { reason: 'MANUAL' });
      await takeBack(item.workItemId);
      expect(await held(item.workItemId), i[0]).toBe('person');
      expect(await counted(item.workItemId), i[0]).toEqual([{ reasons: ['actor_user'] }]);
    }
  });

  it('a record of a take-back answers only for the newest queue entry: a removal after a second queuing is not excused by the record on the first', async () => {
    for (const i of INTENTS) {
      const item = await armed();
      await intent(item.workItemId, i);
      await withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind: 'merge_enqueued', dedupeKey: `enqueued:${HEAD}:again`, code: 'queue', headSha: PRIVATE_HEAD, prNumber: 3, dialVersion: 0 }));
      await deliver(item, 'dequeued', { reason: 'MANUAL' });
      await takeBack(item.workItemId);
      expect(await held(item.workItemId), i[0]).toBe('person');
      expect(await counted(item.workItemId), i[0]).toEqual([{ reasons: ['actor_user'] }]);
    }
  });

  it("one answered take-back answers only the first report of a removal after either kind of record; the second is a person's", async () => {
    for (const i of INTENTS) {
      const item = await armed();
      await intent(item.workItemId, i);
      await deliver(item, 'dequeued', { reason: 'MANUAL', sender: 'Bot' });
      await deliver(item, 'dequeued', { reason: 'MANUAL', sender: 'Bot' });
      await takeBack(item.workItemId);
      expect(await events(item.workItemId, 'merge_dequeued'), i[0]).toHaveLength(3);
      expect(await counted(item.workItemId), i[0]).toEqual([{ reasons: ['actor_user'] }]);
      expect(await held(item.workItemId), i[0]).toBe('person');
    }
  });

  it("one item's private number is another's public number: the removal reaches only the item whose public pull request it is", async () => {
    const theirs = await gateSent();
    const other = await gateSent(`enqueued:${'f'.repeat(40)}`, theirs.number);
    await deliver(theirs, 'dequeued', { reason: 'MANUAL' });
    expect(await events(other.workItemId, 'merge_dequeued')).toEqual([]);
    expect(await held(other.workItemId)).toBeNull();
    expect(await events(theirs.workItemId, 'merge_dequeued')).toMatchObject([{ head_sha: PRIVATE_HEAD, pr_number: 3 }]);
  });

  it("the enqueued delivery before the gate's own write is stored under the private pair, and the merge keeps its receipt", async () => {
    const item = await pairedItem();
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, 'code-reviewer', 'production', 'succeeded', $3)`, [refs.accountId, item.workItemId, 'a'.repeat(40)]);
    const gate = (kind: 'review_status' | 'merge_gate' | 'merge_enqueued', dedupeKey: string, code: string) =>
      withTenant(appUserPool, refs.accountId, (c) => recordDriverEvent(c, refs.accountId, { workItemId: item.workItemId, kind, dedupeKey, code, headSha: PRIVATE_HEAD, prNumber: 3, ...(kind === 'review_status' ? {} : { dialVersion: 0 }) }));
    await gate('review_status', 'status', 'posted');
    await deliver(item, 'enqueued');
    await gate('merge_gate', `${PRIVATE_HEAD}:${HEAD}:merge_enqueued`, 'merge_enqueued');
    await gate('merge_enqueued', `enqueued:${HEAD}`, 'queue');
    expect(await events(item.workItemId, 'merge_enqueued')).toMatchObject([{ head_sha: PRIVATE_HEAD, pr_number: 3 }]);
    await deliver(item, 'closed', { merged: true });
    expect(await events(item.workItemId, 'escalated')).toEqual([]);
    expect((await admin.query(`SELECT 1 FROM decision_receipts WHERE work_item_id = $1`, [item.workItemId])).rowCount).toBe(1);
  });

  it('a removal that cannot be tied to what was sent is held as nobody\'s we can name', async () => {
    const item = await gateSent();
    await deliver(item, 'dequeued', { reason: 'DEQUEUED', sender: 'Bot', head: 'e'.repeat(40) });
    expect(await events(item.workItemId, 'merge_dequeued')).toMatchObject([{ reasons: ['actor_unknown', 'head_unknown'], pr_number: 3 }]);
    await withTenant(appUserPool, refs.accountId, async (c) => expect(await readMergeQueueState(c, refs.accountId, item.workItemId)).toMatchObject({ state: 'removed', removed_by: 'unknown' }));
  });

  it('a removal whose head is not known is lifted by no new head, only by Check the merge or Queue again', async () => {
    const item = await gateSent();
    await deliver(item, 'dequeued', { reason: 'DEQUEUED', sender: 'Bot', head: 'e'.repeat(40) });
    await request(item.workItemId, otherHash);
    expect(await heldAt(item.workItemId, 'b'.repeat(40)), 'Request changes and a new head').toBe('unknown');
    await request(item.workItemId, startHash(item.workItemId));
    expect(await heldAt(item.workItemId, 'b'.repeat(40))).toBeNull();
  });

  it("one that names GitHub's own cause is GitHub's: no hold", async () => {
    for (const reason of ['CI_FAILURE', 'MERGE_CONFLICT']) {
      const item = await gateSent();
      await deliver(item, 'dequeued', { reason, sender: 'Bot', head: 'e'.repeat(40) });
      expect(await events(item.workItemId, 'merge_dequeued'), reason).toMatchObject([{ reasons: ['actor_app', 'head_unknown'] }]);
      expect(await held(item.workItemId), reason).toBeNull();
    }
  });

  it('a delivery for another number or another branch of the code repository is linked to no item', async () => {
    const item = await pairedItem();
    expect(await deliver({ branch: item.branch, number: item.number + 1 }, 'enqueued')).toMatchObject({ handled: true, result: { applied: 'skipped' } });
    expect(await deliver({ branch: 'fx/p-00000000-0000-4000-8000-000000000000', number: item.number }, 'enqueued')).toMatchObject({ handled: true, result: { applied: 'skipped' } });
    expect(await events(item.workItemId, 'merge_enqueued')).toEqual([]);
  });

  const pushState = async (workItemId: string) => (await admin.query<{ state: string }>('SELECT state FROM plane_pushes WHERE work_item_id = $1', [workItemId])).rows[0]!.state;

  it.each([
    ['the app', { sender: 'Bot' }, false],
    ['a person', { sender: 'User' }, false],
    ['the merge queue', { sender: 'Bot' }, true],
  ])('the push record learns of a merge by %s, once, however often it is delivered', async (_who, over, queued) => {
    const item = await pairedItem();
    if (queued) await deliver(item, 'enqueued');
    expect(await pushState(item.workItemId)).toBe('pr_opened');
    for (let i = 0; i < 2; i++) expect(await deliver(item, 'closed', { ...over, ownBranch: true, merged: true, delivery: `merge-${item.number}` })).toMatchObject({ handled: true });
    expect(await pushState(item.workItemId)).toBe('pr_merged');
    expect(await stageOf(item.workItemId)).toBe('merged');
  });

  it('says so also when a read moved the item first, and says nothing for a close without a merge, a branch a person took over, or another number', async () => {
    const late = await pairedItem();
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [late.workItemId]);
    await deliver(late, 'closed', { ownBranch: true, merged: true });
    expect(await pushState(late.workItemId)).toBe('pr_merged');

    const unmerged = await pairedItem();
    await deliver(unmerged, 'closed', { ownBranch: true });
    expect(await pushState(unmerged.workItemId)).toBe('pr_opened');

    const taken = await pairedItem();
    await admin.query('UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1', [taken.workItemId]);
    await deliver(taken, 'closed', { ownBranch: true, merged: true });
    expect(await pushState(taken.workItemId)).toBe('pr_opened');

    const other = await pairedItem();
    await deliver({ branch: other.branch, number: other.number + 1 }, 'closed', { ownBranch: true, merged: true });
    expect(await pushState(other.workItemId)).toBe('pr_opened');
  });
});
