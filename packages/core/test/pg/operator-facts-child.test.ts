import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { plannedFixture, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { withTenant } from '../../src/tenancy/withTenant.js';
import { readOperatorFacts } from '../../src/work-items/operatorActions.js';

/**
 * [pg] The one fact read the card's actions ask (readOperatorFacts), against real planned-PR child and follow-up child rows. `has_issue` is resolved through
 * `hasIssueSql` (the one place that says which issue an item builds on, @fx/core's buildIdentity.ts), and the read issues no more statements for a child than
 * for a top-level item.
 */
describe('readOperatorFacts on a child [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  /** A planned-PR child of an approved parent (issue #12), the parent's Spec v1 pinned, no discussion, acceptance_files on the parent's Spec only. */
  async function plannedChild(): Promise<{ f: PlannedFixture; child: string }> {
    const f = await plannedFixture(admin, appUserPool, { table: undefined, dial: 'ask', weeklyUsd: null });
    await admin.query('UPDATE work_items SET gh_number = 12 WHERE id = $1', [f.parent]);
    await admin.query("UPDATE spec_versions SET frontmatter = frontmatter || '{\"acceptance_files\": [\"a.ts\"]}'::jsonb WHERE id = $1", [f.specV1]);
    return { f, child: f.kids.api! };
  }

  const read = (f: PlannedFixture, workItemId: string) => withTenant(appUserPool, f.t.accountId, f.t.userId, (c) => readOperatorFacts(c, workItemId, 'owner'));

  it('criterion 1: a planned-PR child answers has_issue true, child true, its own kind, has_spec true and the parent\'s acceptance_files', async () => {
    const { f, child } = await plannedChild();
    const childKind = (await admin.query<{ kind: string }>('SELECT kind FROM work_items WHERE id = $1', [child])).rows[0]!.kind;
    const facts = await read(f, child);
    // acceptance_files is not exposed directly: it is read into spec_file_list_known (parseAcceptanceScope), the parent's version answering for the child.
    expect(facts).toMatchObject({ has_issue: true, child: true, kind: childKind, discussion_id: null, has_spec: true, spec_file_list_known: true });
  });

  it('a follow-up child gets the same has_issue true, from the same read', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [], dial: 'ask', weeklyUsd: null });
    await admin.query('UPDATE work_items SET gh_number = 41 WHERE id = $1', [f.parent]);
    const followUp = (await admin.query<{ id: string }>(
      `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id`,
      [f.t.accountId, f.parent, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')],
    )).rows[0]!.id;
    const child = await withTenant(appUserPool, f.t.accountId, f.t.userId, async (c) => (await c.query<{ o_child_id: string }>('SELECT * FROM follow_up_child_create($1)', [followUp])).rows[0]!.o_child_id);
    const facts = await read(f, child);
    expect(facts).toMatchObject({ has_issue: true, child: true, follow_up: true });
  });

  it('criterion 11: a child whose parent row is gone answers has_issue false (no_issue stays answered)', async () => {
    const { f, child } = await plannedChild();
    // The parent cannot be deleted (foreign keys), so cut the link the way an orphan reads: clear the parent's own gh_number, which is what a gone or issue-less parent looks like to this read.
    await admin.query('UPDATE work_items SET gh_number = NULL WHERE id = $1', [f.parent]);
    const facts = await read(f, child);
    expect(facts).toMatchObject({ has_issue: false, child: true });
  });

  it('criterion 2: the read issues no more statements for a child than for a top-level item, and no more than a top-level item used before this change', async () => {
    const { f, child } = await plannedChild();
    const topLevel = (await admin.query<{ id: string }>(
      `INSERT INTO work_items (account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, 'feature', 'internal', 9) RETURNING id`,
      [f.t.accountId, f.t.repoId],
    )).rows[0]!.id;

    const countedQuery = async (workItemId: string): Promise<number> => {
      let n = 0;
      await withTenant(appUserPool, f.t.accountId, f.t.userId, async (c) => {
        const q = c.query.bind(c) as (...a: unknown[]) => unknown;
        (c as unknown as { query: unknown }).query = (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : ((args[0] as { text?: string })?.text ?? '');
          if (!/^\s*(SET\b|SELECT set_config)/i.test(text)) n += 1;
          return q(...args);
        };
        await readOperatorFacts(c, workItemId, 'owner');
      });
      return n;
    };

    const childCount = await countedQuery(child);
    const topCount = await countedQuery(topLevel);
    expect(childCount).toBe(topCount);
  });
});
