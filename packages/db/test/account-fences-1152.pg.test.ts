import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { withdrawStaleAsks, reconcileResumeRequests } from '../src/decisionAsks.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/**
 * [pg] PH-4.10al, migration 1152: five definer or table writes are held to the session's own account. Every case has two halves: the forged or cross-account
 * write is refused, and the real caller of the same object still works (the request definer for the identity, the device flow, the machine create and the
 * keep-orphan write, the withdraw sweep and the resume reconcile).
 *
 * The forged writes run as the definer role itself on the superuser connection (`SET LOCAL ROLE` in a transaction that is always rolled back), with the
 * session settings the real callers carry. current_user is then the role, as inside its SECURITY DEFINER functions; session_user is not platform_ops.
 */
const INVOKER_LOGIN = 'fx_ph410al_invoker';
const HEX = (): string => randomBytes(32).toString('hex');
const X43 = (): string => randomBytes(32).toString('base64url');
const FACTS = { os: 'linux', arch: 'x64', kvm: true, hostname: 'build-box-1', ip_country: 'DE' };
const OPTIONS = [{ id: 'apply', label: 'Apply the change' }, { id: 'skip', label: 'Skip it' }];
const TYPE = 'test_strategy_choice';

describe('account fences (1152) [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let invokerPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let memberB: string;

  /** Run `fn` as `role` with the given session settings; always rolled back, so a probe leaves nothing behind. */
  async function asRole<T>(role: string, session: { account?: string; user?: string }, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      if (session.account) await admin.query(`SELECT set_config('app.account_id', $1, true)`, [session.account]);
      if (session.user) await admin.query(`SELECT set_config('app.user_id', $1, true)`, [session.user]);
      return await fn(admin);
    } finally {
      await admin.query('ROLLBACK');
    }
  }
  const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INVOKER_LOGIN}') THEN
          CREATE ROLE ${INVOKER_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        END IF;
      END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${INVOKER_LOGIN}`);
    const u = new URL(process.env.DATABASE_URL_APP_USER!);
    u.username = INVOKER_LOGIN;
    u.password = '';
    invokerPool = createPool(u.toString());
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    memberB = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [memberB, `${memberB}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [b.accountId, memberB]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), invokerPool.end()]);
  });

  describe('repo_github_identity: repo_identity_definer sees and writes its session account only', () => {
    it('the definer reads one account, updates one account, and cannot insert for another', async () => {
      await admin.query(`INSERT INTO repo_github_identity (account_id, repo_id, identity) VALUES ($1, $2, 'app'), ($3, $4, 'app')`, [a.accountId, a.repoId, b.accountId, b.repoId]);
      await asRole('repo_identity_definer', { account: a.accountId }, async (c) => {
        expect((await c.query('SELECT account_id FROM repo_github_identity WHERE account_id IN ($1, $2)', [a.accountId, b.accountId])).rows).toEqual([{ account_id: a.accountId }]);
        expect((await c.query(`UPDATE repo_github_identity SET identity = 'app', updated_at = now() WHERE repo_id = $1`, [b.repoId])).rowCount).toBe(0);
        expect((await c.query(`UPDATE repo_github_identity SET identity = 'app', updated_at = now() WHERE repo_id = $1`, [a.repoId])).rowCount).toBe(1);
      });
      await asRole('repo_identity_definer', { account: a.accountId }, (c) =>
        refused(c.query(`INSERT INTO repo_github_identity (account_id, repo_id, identity) VALUES ($1, $2, 'app')`, [b.accountId, randomUUID()])));
    });

    it('a session with no account sees and changes nothing', async () => {
      await asRole('repo_identity_definer', {}, async (c) => {
        expect((await c.query('SELECT 1 FROM repo_github_identity WHERE account_id IN ($1, $2)', [a.accountId, b.accountId])).rowCount).toBe(0);
        expect((await c.query(`UPDATE repo_github_identity SET updated_at = now() WHERE repo_id = $1`, [a.repoId])).rowCount).toBe(0);
      });
    });

    it('the real caller: an owner of the account still sets the identity through repo_github_identity_set', async () => {
      const r = await withTenant(appPool, a.accountId, a.userId, (c) => c.query('SELECT previous, changed FROM repo_github_identity_set($1, $2)', [a.repoId, 'app']));
      expect(r.rows[0]).toMatchObject({ previous: 'app', changed: false });
      // another account's repo is no repo of the caller's: the function says so (its own check), the policy is only the second line
      await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query('SELECT * FROM repo_github_identity_set($1, $2)', [b.repoId, 'app']))).rejects.toMatchObject({ code: PG_ERROR.NO_DATA_FOUND });
    });
  });

  describe('runner_device_codes: the onboarding role binds a code to the session account only', () => {
    const startCode = async () => {
      const s = { device: HEX(), user: HEX(), jkt: X43() };
      await appPool.query('SELECT runner_device_start($1, $2, $3::jsonb, $4, $5::jsonb, $6, 10, 100000)', [s.device, s.user, JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: X43() }), s.jkt, JSON.stringify(FACTS), HEX()]);
      return s;
    };
    const idOf = async (user: string) => (await admin.query('SELECT id FROM runner_device_codes WHERE user_code_hash = $1', [user])).rows[0].id as string;

    it('with an account in the session: binding to another account, approving as another person and touching another account\'s code are refused', async () => {
      const s = await startCode();
      const id = await idOf(s.user);
      await asRole('onboarding_ops', { account: a.accountId, user: a.userId }, (c) => refused(c.query(`UPDATE runner_device_codes SET status = 'approved', account_id = $2 WHERE id = $1`, [id, b.accountId])));
      await asRole('onboarding_ops', { account: a.accountId, user: a.userId }, (c) => refused(c.query(`UPDATE runner_device_codes SET status = 'approved', account_id = $2, approved_by = $3 WHERE id = $1`, [id, a.accountId, memberB])));
      // a code B already holds is not A's to deny, even though A's session sees it
      await admin.query(`UPDATE runner_device_codes SET account_id = $2, status = 'denied' WHERE id = $1`, [id, b.accountId]);
      await asRole('onboarding_ops', { account: a.accountId, user: a.userId }, async (c) => {
        expect((await c.query(`UPDATE runner_device_codes SET attempts = attempts + 1 WHERE id = $1`, [id])).rowCount).toBe(0);
      });
    });

    it('with no account in the session (the signed poll): the status moves, but the binding and the approval record cannot', async () => {
      const s = await startCode();
      const id = await idOf(s.user);
      await asRole('onboarding_ops', {}, async (c) => {
        expect((await c.query(`UPDATE runner_device_codes SET status = 'expired', last_polled_at = now(), attempts = attempts + 1 WHERE id = $1`, [id])).rowCount).toBe(1);
      });
      await asRole('onboarding_ops', {}, (c) => refused(c.query(`UPDATE runner_device_codes SET account_id = $2 WHERE id = $1`, [id, a.accountId])));
      await asRole('onboarding_ops', {}, (c) => refused(c.query(`UPDATE runner_device_codes SET approved_by = $2 WHERE id = $1`, [id, a.userId])));
      await asRole('onboarding_ops', {}, (c) => refused(c.query(`UPDATE runner_device_codes SET approved_at = now() WHERE id = $1`, [id])));
    });

    it('the real callers: start, lookup, approve (binds and records the runner), poll, link record and deny all still work', async () => {
      const s = await startCode();
      const as = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, a.userId, fn);
      expect((await as((c) => c.query('SELECT outcome FROM runner_device_lookup($1)', [s.user]))).rows[0].outcome).toBe('ok');
      expect((await appPool.query('SELECT outcome FROM runner_device_poll($1, $2, 5)', [s.device, s.jkt])).rows[0].outcome).toBe('pending');
      const approved = (await as((c) => c.query('SELECT outcome, runner_id FROM runner_device_approve($1, NULL, 1000)', [s.user]))).rows[0];
      expect(approved.outcome).toBe('ok');
      expect((await admin.query('SELECT account_id, approved_by, runner_id, status FROM runner_device_codes WHERE user_code_hash = $1', [s.user])).rows[0]).toEqual({ account_id: a.accountId, approved_by: a.userId, runner_id: approved.runner_id, status: 'approved' });
      expect((await as((c) => c.query('SELECT machine_link_record($1) AS n', [approved.runner_id]))).rows[0].n).toBeGreaterThanOrEqual(0);
      await admin.query('UPDATE runner_device_codes SET last_polled_at = now() - interval \'1 minute\' WHERE user_code_hash = $1', [s.user]);
      expect((await appPool.query('SELECT outcome, runner_id FROM runner_device_poll($1, $2, 5)', [s.device, s.jkt])).rows[0]).toMatchObject({ outcome: 'approved', runner_id: approved.runner_id });
      expect((await admin.query('SELECT status FROM runner_device_codes WHERE user_code_hash = $1', [s.user])).rows[0].status).toBe('consumed');
      const d = await startCode();
      expect((await as((c) => c.query('SELECT runner_device_deny($1) AS outcome', [d.user]))).rows[0].outcome).toBe('ok');
      expect((await admin.query('SELECT account_id, status FROM runner_device_codes WHERE user_code_hash = $1', [d.user])).rows[0]).toEqual({ account_id: a.accountId, status: 'denied' });
    });
  });

  describe('managed_servers.kept_by is the session user', () => {
    let cred: string;
    let tok: string;
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    // The create route's statement (servers.ts) and the orphan sweep's (lifecycle.ts), as written there.
    const CREATE_SQL = `INSERT INTO managed_servers (id, account_id, kind, credential_id, name, server_type, location, status, price_hourly_gross, price_monthly_gross, ipv4_monthly_gross, ipv4_hourly_gross, currency, provisioning_token_id, created_by, idempotency_key, provider_ssh_key_id)
       VALUES ($1, $2, 'hetzner_cloud', $3, $4, 'cx22', 'nbg1', 'creating', 0.01, 5, 0.5, 0.0007, 'EUR', $5, $6, $7, NULL)`;
    const ORPHAN_SQL = `INSERT INTO managed_servers (account_id, kind, credential_id, provider_server_id, name, server_type, location, public_ipv4, status, created_by)
           VALUES ($1, 'hetzner_cloud', $2, $3, 'orph', 'cx22', 'nbg1', '203.0.113.9'::inet, 'orphaned', $4)
           ON CONFLICT (credential_id, provider_server_id) WHERE provider_server_id IS NOT NULL DO NOTHING`;
    const asA = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, a.userId, fn);

    beforeAll(async () => {
      cred = (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $2, $3, $4, 1, 'a1b2', $5) RETURNING id`,
        [a.accountId, sealed.ciphertext, sealed.nonce, sealed.dek, a.userId])).rows[0].id;
      tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id`, [a.accountId, a.userId, sha256Hex()])).rows[0].id;
    });

    it('the real inserts (create, orphan sweep) still work for a member session', async () => {
      const id = randomUUID();
      await asA((c) => c.query(CREATE_SQL, [id, a.accountId, cred, 'made', tok, a.userId, randomUUID()]));
      await asA((c) => c.query(ORPHAN_SQL, [a.accountId, cred, '9200001', a.userId]));
      expect((await admin.query(`SELECT status, kept_by FROM managed_servers WHERE id = $1`, [id])).rows[0]).toEqual({ status: 'creating', kept_by: null });
    });

    it('a member cannot insert a row that is already kept, by anyone', async () => {
      for (const who of [a.userId, memberB]) {
        await refused(asA((c) => c.query(`INSERT INTO managed_servers (account_id, kind, credential_id, provider_server_id, name, status, created_by, kept_at, kept_by) VALUES ($1, 'hetzner_cloud', $2, '9200002', 'x', 'orphaned', $3, now(), $4)`, [a.accountId, cred, a.userId, who])));
      }
      await refused(asA((c) => c.query(`INSERT INTO managed_servers (account_id, kind, credential_id, provider_server_id, name, status, created_by, kept_at) VALUES ($1, 'hetzner_cloud', $2, '9200003', 'x', 'orphaned', $3, now())`, [a.accountId, cred, a.userId])));
    });

    it('keepOrphan sets kept_by to the session user; another user id is refused; clearing and other updates are not', async () => {
      await asA((c) => c.query(ORPHAN_SQL, [a.accountId, cred, '9200004', a.userId]));
      const id = (await admin.query(`SELECT id FROM managed_servers WHERE provider_server_id = '9200004'`)).rows[0].id as string;
      const keep = (who: string) => asA((c) => c.query(`UPDATE managed_servers SET kept_at = now(), kept_by = $3 WHERE account_id = $1 AND id = $2 AND status = 'orphaned' AND kept_at IS NULL`, [a.accountId, id, who]));
      await refused(keep(memberB));
      expect((await keep(a.userId)).rowCount).toBe(1);
      expect((await admin.query('SELECT kept_by FROM managed_servers WHERE id = $1', [id])).rows[0].kept_by).toBe(a.userId);
      // an unrelated write to the kept row, and the sweep's clear, are not blocked
      await asA((c) => c.query(`UPDATE managed_servers SET name = 'renamed' WHERE id = $1`, [id]));
      await refused(asA((c) => c.query(`UPDATE managed_servers SET kept_by = $2 WHERE id = $1`, [id, memberB])));
      await asA((c) => c.query(`UPDATE managed_servers SET kept_at = NULL, kept_by = NULL WHERE id = $1`, [id]));
      expect((await admin.query('SELECT kept_by, kept_at FROM managed_servers WHERE id = $1', [id])).rows[0]).toEqual({ kept_by: null, kept_at: null });
    });
  });

  describe('decision_asks: the receipt writer\'s sweep arm is account-fenced when the session has an account', () => {
    async function item(t: SeedRefs): Promise<{ workItemId: string; runId: string }> {
      const workItemId = randomUUID();
      const runId = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'closed')`, [workItemId, t.accountId, t.repoId]);
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, created_at) VALUES ($1, $2, $3, 'executor', 'local', 'succeeded', now() - interval '1 hour')`, [runId, t.accountId, workItemId]);
      return { workItemId, runId };
    }
    const RAISE_SQL = `SELECT decision_ask_raise('human_over_the_loop', $1::text, $2::uuid, $3::uuid, $4::jsonb, 'apply', 'because', '["trusted"]'::jsonb, 60, 'stop_and_flag', 0) AS id`;
    const raise = async (t: SeedRefs): Promise<string> => {
      const it1 = await item(t);
      return withTenant(invokerPool, t.accountId, async (c) => (await c.query<{ id: string }>(RAISE_SQL, [TYPE, it1.workItemId, it1.runId, JSON.stringify(OPTIONS)])).rows[0]!.id);
    };
    const stateOf = async (id: string) => (await admin.query('SELECT state FROM decision_asks WHERE id = $1', [id])).rows[0].state as string;

    it('a sweep run inside account A\'s session moves A\'s ask and leaves B\'s; with no account it moves both (the worker tick)', async () => {
      const askA = await raise(a);
      const askB = await raise(b);
      const moved = await withTenant(invokerPool, a.accountId, (c) => c.query<{ o_ask_id: string }>('SELECT o_ask_id FROM decision_ask_withdraw(500)'));
      expect(moved.rows.map((r) => r.o_ask_id)).toContain(askA);
      expect(moved.rows.map((r) => r.o_ask_id)).not.toContain(askB);
      expect(await stateOf(askA)).toBe('withdrawn');
      expect(await stateOf(askB)).toBe('open');
      const tick = await withdrawStaleAsks(invokerPool, 500);
      expect(tick.map((m) => m.askId)).toContain(askB);
      expect(await stateOf(askB)).toBe('withdrawn');
    });

    it('as the receipt writer, an UPDATE of another account\'s open ask matches nothing in an account session (and a WITH CHECK write to another account is refused)', async () => {
      const askB = await raise(b);
      await asRole('receipt_writer', { account: a.accountId }, async (c) => {
        expect((await c.query(`UPDATE decision_asks SET state = 'withdrawn', withdrawn_reason = 'item_closed' WHERE id = $1`, [askB])).rowCount).toBe(0);
      });
      await asRole('receipt_writer', {}, async (c) => {
        expect((await c.query(`UPDATE decision_asks SET state = 'withdrawn', withdrawn_reason = 'item_closed' WHERE id = $1`, [askB])).rowCount).toBe(1);
      });
    });
  });

  describe('run_action_requests: the system-resume insert is account-fenced when the session has an account', () => {
    const SYSTEM_ROW = `INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, request_hash, resume_halt_epoch) VALUES ($1, 'resume_decision', $2, 'system', 'system', 'h', 0)`;

    it('with an account in the session the row must be that account\'s; with none (the reconcile) it may be any active account\'s', async () => {
      await asRole('platform_ops', { account: a.accountId }, (c) => refused(c.query(SYSTEM_ROW, [b.accountId, randomUUID()])));
      await asRole('platform_ops', { account: a.accountId }, async (c) => expect((await c.query(SYSTEM_ROW, [a.accountId, randomUUID()])).rowCount).toBe(1));
      await asRole('platform_ops', {}, async (c) => expect((await c.query(SYSTEM_ROW, [b.accountId, randomUUID()])).rowCount).toBe(1));
    });

    it('the real caller: the reconcile on the receipt login still makes a system request for an answered ask', async () => {
      const wi = randomUUID();
      const run = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'issue', 'internal', 'in_progress')`, [wi, b.accountId, b.repoId]);
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', 'succeeded')`, [run, b.accountId, wi]);
      const ask = await withTenant(invokerPool, b.accountId, async (c) => (await c.query<{ id: string }>(RAISE_ASK, [TYPE, wi, run, JSON.stringify(OPTIONS)])).rows[0]!.id);
      await admin.query(`UPDATE decision_asks SET state = 'answered', answered_option = 'apply', answered_by = $2, answered_at = now() WHERE id = $1`, [ask, b.userId]);
      const made = await reconcileResumeRequests(invokerPool, 500);
      expect(made.map((m) => m.askId)).toContain(ask);
      expect((await admin.query(`SELECT requested_by, principal_kind FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1`, [ask])).rows[0]).toEqual({ requested_by: 'system', principal_kind: 'system' });
    });
  });
});

const RAISE_ASK = `SELECT decision_ask_raise('human_over_the_loop', $1::text, $2::uuid, $3::uuid, $4::jsonb, 'apply', 'because', '["trusted"]'::jsonb, 60, 'stop_and_flag', 0) AS id`;
