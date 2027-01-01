import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { createPool } from '../src/pool.js';
import { seedAccount } from './helpers/seed.js';

/**
 * PH-3.13 H6d (migration 1185): every table is either emptied by the purge, kept by name, or named here with the reason it is out of scope. A table that is
 * added later and is none of these fails this file, so a new account-scoped table cannot ship with data the purge forgets.
 */

/**
 * The records that survive a purge (D#454 Q10): the billing record, the closed account row, and the audit trail for its retention period. The four after
 * stripe_webhook_events are the platform's own append-only security records (who at the platform looked at the account): the purge gets no DELETE on them and
 * no policy, and whether they are later erased or pseudonymised is a privacy-review call for the retention job.
 */
const KEPT = ['accounts', 'audit_log', 'ledger', 'stripe_webhook_events', 'platform_audit', 'staff_audit_log', 'support_access_log', 'support_grants', 'machine_payment_problems', 'machine_purged_sessions'];
const SECURITY_RECORDS = ['platform_audit', 'staff_audit_log', 'support_access_log', 'support_grants'];
/** Append-only claim evidence that a kept ledger row points at. The purge refuses an account that holds any of it (a decision for the privacy review). */
const REFUSED = ['claim_attestations', 'claim_fundings', 'task_claims'];
/** No account_id column, and removed when their parent row goes (a cascading foreign key to a table the purge empties). */
const CASCADE_CHILDREN = ['aap_idempotency', 'app_install_scopes'];
/** `users` is handled by name inside the function (a former member with no other account or partner); `revoked_sessions` goes with the user. */
const USER_SCOPED = ['users', 'revoked_sessions'];
/** Platform-wide tables: nothing in them belongs to one customer account (staff, partners, routing, reconcile state, global settings, installer facts keyed by GitHub ids). */
const PLATFORM = [
  'app_blobs', 'capacity_queue_settings', 'cron_last_tick', 'engine_releases', 'error_events', 'fake_provider_state', 'installation_installers', 'machine_payment_disputes', 'machine_payment_reversals', 'partner_audit_log', 'partner_branding',
  'partner_domains', 'partner_members', 'partner_retail_prices', 'partners', 'plan_kind_switch_audit', 'plan_kind_switches', 'platform_staff', 'rate_limit_windows',
  'reconcile_breaker_holds', 'reconcile_jobs', 'routing_rows', 'routing_tables', 'sandbox_reap_settings', 'sandbox_reap_settings_audit', 'schema_migrations',
  'sitekit_preview_stamps', 'staff_auth_rate', 'staff_enrollment_tokens', 'staff_used_challenges', 'staff_webauthn_credentials', 'surface_settings',
];
/**
 * Every DELETE trigger on a table the purge empties, reviewed against it. A trigger can refuse the delete or write rows back (the purge runs as account_purger, which
 * three of these guards recognise), so a new one has to be read and added here by name.
 */
const DELETE_TRIGGERS = [
  'account_members.account_members_keep_an_owner',
  'account_members.runner_provisioning_tokens_minter_removed',
  'account_members.runner_revoke_on_member_removed',
  'engine_bridge_repos.engine_bridge_repos_operate_queue_del',
  // D#6 (1284): never refuses. It copies the session and account id of an unfinished checkout into a kept table, so that money arriving later is still told of.
  'machine_checkouts.machine_checkout_keep_open',
  'proposals.proposals_delete_guard',
  'repo_local_review_optins.repo_local_review_optins_platform_ops_guard',
  'run_action_requests.run_action_requests_write_guard',
  'runner_registration_codes.runner_registration_codes_platform_ops_guard',
  'runner_request_nonces.runner_request_nonces_platform_ops_guard',
  'runners.runners_platform_ops_guard',
];

/**
 * Every foreign key onto users with an action that WRITES when a users row goes (the purge deletes former members who belong to no other account or partner):
 * SET NULL clears an attribution column in whatever account holds it, CASCADE removes the person's own rows there. Both run as the table owner, outside the
 * purge's row policies, so each one was read against the purge. (A NULL runner_plan_asks.plan_holder is a designed state: 0982 says the ask stays and names no one.)
 */
const USER_FK_ACTIONS: string[] = [
  'account_members.user_id CASCADE',
  'account_notices.user_id CASCADE',
  'assistant_conversations.created_by SET NULL',
  'assistant_link_codes.user_id CASCADE',
  'board_listings.listed_by SET NULL',
  'board_repo_settings.updated_by SET NULL',
  'installation_pending_claims.user_id CASCADE',
  'memory_entries.approved_by SET NULL',
  'memory_entries.created_by SET NULL',
  'memory_entry_opens.user_id CASCADE',
  'partner_members.user_id CASCADE',
  'plan_imports.requested_by_user_id SET NULL',
  'proposals.decided_by_user_id SET NULL',
  'receipt_reviews.reviewed_by SET NULL',
  'repo_pairing.updated_by SET NULL',
  'repo_twins.created_by SET NULL',
  'repo_twins.rules_approved_by SET NULL',
  'revoked_sessions.user_id CASCADE',
  'runner_plan_asks.plan_holder SET NULL',
  'runner_settings.drained_by SET NULL',
  'runner_settings.paused_by SET NULL',
  'runner_settings.updated_by SET NULL',
  'twin_issue_imports.brought_by SET NULL',
  'vercel_oauth_states.user_id CASCADE',
  'verify_person_answers.answered_by SET NULL',
  'verify_settings.updated_by SET NULL',
  'work_item_closings.closed_by SET NULL',
  'work_item_corrections.created_by SET NULL',
  'work_item_corrections.decided_by SET NULL',
];

describe('account purge: table inventory (D#454 H6d)', () => {
  let admin: Pool;
  let listed: string[];
  const q = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> => (await admin.query(sql, args)).rows as T[];

  beforeAll(async () => {
    admin = createPool(process.env.DATABASE_URL!);
    listed = (await q<{ t: string }>('SELECT unnest(account_purge_tables()) AS t')).map((r) => r.t);
  });
  afterAll(async () => {
    await admin.end();
  });

  it('every table with an account_id column is purged, kept or refused by name, and nothing named is stale or in two lists', async () => {
    const real = (await q<{ t: string }>(`SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)`)).map((r) => r.t);
    const named = [...listed, ...KEPT.filter((t) => t !== 'accounts'), ...REFUSED];
    expect(new Set(listed).size, 'a table is listed twice').toBe(listed.length);
    expect(real.filter((t) => !named.includes(t)).sort(), 'tables with an account_id column that the purge neither empties nor keeps by name').toEqual([]);
    expect(named.filter((t) => !real.includes(t)).sort(), 'names with no such table (or no account_id column)').toEqual([]);
    expect(listed.filter((t) => KEPT.includes(t) || REFUSED.includes(t))).toEqual([]);
  });

  it('every table without an account_id column is a cascade child of a purged table, the user tables, or a named platform table', async () => {
    const without = (await q<{ t: string }>(`SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)`)).map((r) => r.t);
    const named = ['accounts', ...CASCADE_CHILDREN, ...USER_SCOPED, ...PLATFORM];
    expect(without.filter((t) => !named.includes(t)).sort(), 'tables with no account_id column that are in no list').toEqual([]);
    expect(named.filter((t) => !without.includes(t)).sort(), 'names that are not account_id-less tables').toEqual([]);
    for (const child of CASCADE_CHILDREN) {
      const cascade = await q<{ parent: string }>(
        `SELECT confrelid::regclass::text AS parent FROM pg_constraint WHERE contype = 'f' AND conrelid = $1::regclass AND confdeltype = 'c'`,
        [child],
      );
      expect(cascade.some((r) => listed.includes(r.parent)), `${child} cascades from a purged table`).toBe(true);
    }
  });

  it('the purge role holds DELETE on exactly the listed tables, and a row policy for the account it is bound to on each one that has row security', async () => {
    const held = await q<{ t: string }>(`SELECT c.relname AS t FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'public'::regnamespace AND a.grantee = 'account_purger'::regrole AND a.privilege_type = 'DELETE'`);
    expect(held.map((r) => r.t).filter((t) => t !== 'users').sort()).toEqual([...listed].sort());
    for (const t of [...KEPT, ...REFUSED]) {
      expect((await q<{ h: boolean }>('SELECT has_table_privilege($1, $2, $3) AS h', ['account_purger', t, 'DELETE']))[0]!.h, `DELETE on ${t}`).toBe(false);
    }
    const withPolicy = (await q<{ t: string }>(`SELECT tablename AS t FROM pg_policies WHERE schemaname = 'public' AND policyname = 'account_purge_delete'`)).map((r) => r.t);
    const rowSecurity = (await q<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relname = ANY($1::text[])`, [listed])).map((r) => r.t);
    expect(withPolicy.filter((t) => t !== 'users').sort()).toEqual(rowSecurity.sort());
  });

  it('children come before parents: for every NO ACTION or RESTRICT foreign key between two listed tables, the child is deleted first', async () => {
    const edges = await q<{ child: string; parent: string }>(
      `SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent FROM pg_constraint
        WHERE contype = 'f' AND confdeltype IN ('a', 'r') AND conrelid::regclass::text = ANY($1::text[]) AND confrelid::regclass::text = ANY($1::text[]) AND conrelid <> confrelid`,
      [listed],
    );
    expect(edges.length).toBeGreaterThan(20);
    const bad = edges.filter((e) => listed.indexOf(e.child) > listed.indexOf(e.parent)).map((e) => `${e.child} -> ${e.parent}`);
    expect(bad).toEqual([]);
    // The one ordering the catalog cannot show: the bridge-repo delete trigger queues work, which must be emptied after it.
    expect(listed.indexOf('engine_bridge_repos')).toBeLessThan(listed.indexOf('engine_operate_queue'));
  });

  it('no listed table is referenced by a kept or refused table with a NO ACTION or RESTRICT key (deleting it would be refused)', async () => {
    const blockers = await q<{ child: string; parent: string }>(
      `SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent FROM pg_constraint
        WHERE contype = 'f' AND confdeltype IN ('a', 'r') AND conrelid::regclass::text = ANY($1::text[]) AND confrelid::regclass::text = ANY($2::text[])`,
      [[...KEPT.filter((t) => t !== 'accounts'), ...REFUSED], listed],
    );
    // task_claims -> board_listings is the one: claim records are refused whole by the function, so the listing is never reached while they exist.
    expect(blockers.map((b) => `${b.child} -> ${b.parent}`).sort()).toEqual(['task_claims -> board_listings']);
  });

  it('every DELETE trigger on a purged table is one that was read against the purge', async () => {
    const found = (await q<{ t: string }>(
      `SELECT tgrelid::regclass::text || '.' || tgname AS t FROM pg_trigger WHERE NOT tgisinternal AND tgname <> 'zz_verify_change' /* 1244: on every table; runs only for a verification run, which the purge never is */ AND (tgtype & 8) = 8 AND tgrelid::regclass::text = ANY($1::text[])`,
      [listed],
    )).map((r) => r.t);
    expect(found.sort()).toEqual([...DELETE_TRIGGERS].sort());
  });

  it('the guards that fence platform_ops name account_purger, and the run-action guard lets in exactly account_purger, for DELETE only', async () => {
    const bodies = await q<{ proname: string; src: string }>(
      `SELECT proname, prosrc AS src FROM pg_proc WHERE proname IN ('account_members_keep_an_owner', 'runner_tables_platform_ops_guard', 'run_action_requests_write_guard') ORDER BY 1`,
    );
    expect(bodies.map((b) => b.proname)).toEqual(['account_members_keep_an_owner', 'run_action_requests_write_guard', 'runner_tables_platform_ops_guard']);
    for (const b of bodies) expect(b.src.match(/account_purger/g)?.length, b.proname).toBe(1);
    // The exact exemption, so widening it to another role (or to every operation) fails here: one `current_user =` test in the function, and it is this one.
    const guard = bodies.find((b) => b.proname === 'run_action_requests_write_guard')!.src;
    expect(guard.match(/current_user/g)?.length, 'current_user tests in the run-action guard').toBe(1);
    expect(guard).toContain("IF current_user = 'account_purger' AND TG_OP = 'DELETE' THEN\n    RETURN OLD;\n  END IF;");
    const runner = bodies.find((b) => b.proname === 'runner_tables_platform_ops_guard')!.src;
    expect(runner).toContain("AND current_user <> 'account_purger' THEN");
    const owner = bodies.find((b) => b.proname === 'account_members_keep_an_owner')!.src;
    expect(owner).toContain("OR current_user = 'account_purger'\n");
  });

  it('behaviour: a role other than account_purger that can delete run_action_requests is still refused a live one, and account_purger is not', async () => {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('CREATE ROLE fx_purge_probe NOLOGIN');
      await c.query('GRANT SELECT, DELETE ON run_action_requests TO fx_purge_probe');
      await c.query('CREATE POLICY fx_purge_probe_all ON run_action_requests TO fx_purge_probe USING (true)');
      const seeded = (await seedAccount(c, randomUUID())).accountId;
      const live = (await c.query<{ id: string }>(
        `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, request_hash) VALUES ($1, 'cancel_run', gen_random_uuid(), 'x', 'session', 'h') RETURNING id`,
        [seeded],
      )).rows[0]!.id;
      await c.query('SAVEPOINT probe');
      await c.query('SET LOCAL SESSION AUTHORIZATION fx_purge_probe');
      await expect(c.query('DELETE FROM run_action_requests WHERE id = $1', [live])).rejects.toMatchObject({ message: expect.stringContaining('a live request is never deleted') });
      await c.query('ROLLBACK TO SAVEPOINT probe');
      await c.query('RESET SESSION AUTHORIZATION');
      await c.query(`SELECT set_config('app.purge_account_id', $1, true)`, [seeded]);
      await c.query('SET LOCAL SESSION AUTHORIZATION account_purger');
      expect((await c.query('DELETE FROM run_action_requests WHERE account_id = $1', [seeded])).rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('every row policy the purge adds (account_purge_*) is for account_purger alone, on a table the purge touches, and none is on a security record', async () => {
    const pols = await q<{ tablename: string; policyname: string; roles: string[] }>(
      `SELECT tablename, policyname, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE 'account\\_purge\\_%'`,
    );
    expect(pols.length).toBeGreaterThan(200);
    expect(pols.filter((p) => p.roles.length !== 1 || p.roles[0] !== 'account_purger').map((p) => `${p.tablename}.${p.policyname} ${p.roles}`)).toEqual([]);
    // The policy-name exclusion (NOT LIKE 'account\\_purge\\_%') in the pinned tests is safe only while every policy of that name is the purge role's.
    expect(pols.filter((p) => SECURITY_RECORDS.includes(p.tablename)).map((p) => p.tablename)).toEqual([]);
  });

  it('the platform security records are kept: the purge role holds no privilege on them at all, and they are not in the purge list', async () => {
    expect(listed.filter((t) => SECURITY_RECORDS.includes(t))).toEqual([]);
    for (const t of SECURITY_RECORDS) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        expect((await q<{ h: boolean }>('SELECT has_table_privilege($1, $2, $3) AS h', ['account_purger', t, priv]))[0]!.h, `${priv} on ${t}`).toBe(false);
      }
      expect((await q<{ h: boolean }>('SELECT has_any_column_privilege($1, $2, $3) AS h', ['account_purger', t, 'SELECT']))[0]!.h, `column SELECT on ${t}`).toBe(false);
    }
  });

  it('deleting a former member\'s users row acts on other tables through exactly these foreign keys (SET NULL clears an attribution column, CASCADE removes the person\'s own rows); a new one fails here and is read first', async () => {
    const found = (await q<{ x: string }>(
      `SELECT k.conrelid::regclass::text || '.' || a.attname || ' ' || CASE k.confdeltype WHEN 'n' THEN 'SET NULL' WHEN 'c' THEN 'CASCADE' ELSE 'SET DEFAULT' END AS x
         FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
        WHERE k.contype = 'f' AND k.confrelid = 'public.users'::regclass AND k.confdeltype IN ('n', 'c', 'd')`,
    )).map((r) => r.x);
    expect(found.sort()).toEqual([...USER_FK_ACTIONS].sort());
  });
});
