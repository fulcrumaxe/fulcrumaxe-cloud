import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPool } from '../src/pool.js';

/**
 * Repo guard: stacked PERMISSIVE write policies.
 *
 * Postgres ORs every permissive policy that applies to a role and command: the
 * role may do whatever ANY arm allows, and WITH CHECK is ORed the same way. A
 * second permissive arm added "for one more case" therefore widens the first,
 * and a comment on an arm cannot narrow what the union admits (this is how
 * setup_install_definer ended up able to move any account's setup row). A
 * RESTRICTIVE policy is ANDed on top and holds the fence that every arm must
 * share (usually the account predicate).
 *
 * For each (table, role, command in INSERT/UPDATE/DELETE) with two or more
 * permissive policies and no restrictive one, the group must be on the list
 * below with a reason. The list is seeded with what the migrated chain holds
 * today; every other group fails.
 */

const WRITE_COMMANDS = ['INSERT', 'UPDATE', 'DELETE'] as const;

const ACCOUNT_FENCED_ARMS = 'arms are disjoint by action or state and each carries the account predicate; the union is the union of the listed cases';
const CALLER_SPLIT_ARMS = 'one arm for a person session (app.runner_id unset), one for the runner row it owns; each arm is account-fenced and they cannot both match one session';
const CROSS_ACCOUNT_PRUNE = 'one account-fenced read-write arm plus a retention prune arm that is cross-account by design (age or expiry predicate only)';

/** `table|role|COMMAND` to a one-line reason the stacking is acceptable (or the open finding it is tracked under). */
const ALLOWED_STACKED_POLICIES: Record<string, string> = {
  'audit_log|onboarding_ops|INSERT': ACCOUNT_FENCED_ARMS,
  'audit_log|receipt_writer|INSERT': ACCOUNT_FENCED_ARMS,
  'audit_log|runner_concurrency_definer|INSERT': ACCOUNT_FENCED_ARMS,
  'audit_log|runner_provisioning_definer|INSERT':
    'the second arm (member-removal revoke) has no account predicate by design: it only writes the one action with actor system:membership',
  'audit_log|runner_settings_definer|INSERT': ACCOUNT_FENCED_ARMS,
  'decision_asks|receipt_writer|UPDATE':
    'the sweep arm is cross-account (any open or overdue ask may go to withdrawn with a reason) because the timeout sweep has no session account; its callers are not checked here',
  'engine_commands|app_user|INSERT': 'a member may insert only kind watch; an owner or admin session may insert any kind; both account-fenced',
  'engine_commands|app_user|UPDATE': CALLER_SPLIT_ARMS,
  'engine_plan_chunks|engine_bridge_definer|DELETE': CROSS_ACCOUNT_PRUNE,
  'engine_plan_snapshots|engine_bridge_definer|DELETE': CROSS_ACCOUNT_PRUNE,
  'engine_updates|engine_update_definer|UPDATE': 'one account-fenced arm plus a platform_ops-session-only arm limited to phase push going forward',
  'machine_commands|app_user|UPDATE': CALLER_SPLIT_ARMS,
  'machine_login_requests|machine_ops|DELETE': 'login arm is account-fenced and live-only; prune arm is expired-only with no session account; the two row sets cannot overlap',
  'machine_login_requests|machine_ops|INSERT': 'login arm is account-fenced and live-only; prune arm is expired-only with no session account; the two row sets cannot overlap',
  'machine_login_requests|machine_ops|UPDATE': 'login arm is account-fenced and live-only; prune arm is expired-only with no session account; the two row sets cannot overlap',
  'project_setups|setup_install_definer|UPDATE':
    'OPEN FINDING (PH-4.4-F2, FU-397): four arms with no account predicate OR into any account row to any install/await_merge/finish phase; fix with a restrictive account fence and remove this entry',
  'run_action_requests|platform_ops|INSERT':
    'both arms apply only when SESSION_USER is not platform_ops; the system-resume arm reads the row account, not the session account, for the one system principal kind',
  'runner_device_codes|onboarding_ops|INSERT': 'insert arm creates only pending unbound codes; the prune arm adds no insert case a caller can use',
  'runner_device_codes|onboarding_ops|UPDATE':
    'NOT JUSTIFIED: the device update arm is USING true / CHECK true, so it already admits every row and the prune arm adds nothing; the update path relies on the function body alone',
  'managed_servers|runner_provisioning_definer|UPDATE':
    'the runner-link arm is account-fenced; the boot-report arm (1158) matches only the one row whose hash equals the transaction-local setting that machine_server_boot_report sets from its own argument, and the role holds UPDATE on the four boot-step columns beside runner_id only',
  'runner_provisioning_tokens|runner_provisioning_definer|UPDATE':
    'account-fenced update arm plus a membership-removal revoke arm with no account predicate, limited to unused unrevoked tokens going to revoked',
  'sandbox_commands|app_user|UPDATE': CALLER_SPLIT_ARMS,
  'vercel_oauth_states|app_user|DELETE': 'one arm for the person who started the sign-in (own row), one for an owner or admin of the same account (clears every pending sign-in on disconnect); both account-fenced and active-account-fenced',
  'spend_reservations|run_handoff_complete_definer|UPDATE': 'three arms, each account-fenced and tied to its handoff row, differing in state transition (attach, release, release attached)',
};

interface PolicyRow {
  tablename: string;
  policyname: string;
  permissive: 'PERMISSIVE' | 'RESTRICTIVE';
  cmd: string;
  roles: string[];
}

const appliesTo = (p: PolicyRow, role: string) => p.roles.includes(role) || p.roles.includes('public');
const coversCommand = (p: PolicyRow, cmd: string) => p.cmd === 'ALL' || p.cmd === cmd;

/** Groups that stack permissive write policies with no restrictive policy over them, as `table|role|COMMAND` keys with the stacked policy names. */
function stackedGroups(rows: PolicyRow[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const tables = new Set(rows.map((r) => r.tablename));
  for (const table of tables) {
    const mine = rows.filter((r) => r.tablename === table);
    const roles = new Set(mine.flatMap((r) => r.roles));
    for (const role of roles) {
      for (const cmd of WRITE_COMMANDS) {
        const here = mine.filter((p) => appliesTo(p, role) && coversCommand(p, cmd));
        const permissive = here.filter((p) => p.permissive === 'PERMISSIVE');
        if (permissive.length >= 2 && !here.some((p) => p.permissive === 'RESTRICTIVE')) {
          out.set(`${table}|${role}|${cmd}`, permissive.map((p) => p.policyname).sort());
        }
      }
    }
  }
  return out;
}

describe('stacked permissive write policies', () => {
  let pool: Pool;
  let rows: PolicyRow[];

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    const { rows: found } = await pool.query<PolicyRow>(
      `SELECT tablename::text, policyname::text, permissive, cmd, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'public'`,
    );
    rows = found;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('reads policies from the migrated chain (sanity)', () => {
    expect(rows.length).toBeGreaterThan(500);
    expect(rows.some((r) => r.permissive === 'RESTRICTIVE')).toBe(true);
  });

  it('no role has two or more permissive write policies on one table and command without a restrictive policy, unless listed with a reason', () => {
    const unlisted = [...stackedGroups(rows)]
      .filter(([key]) => !(key in ALLOWED_STACKED_POLICIES))
      .map(
        ([key, names]) =>
          `${key} is written by ${names.length} permissive policies (${names.join(', ')}) and no restrictive one, so the role gets the OR of all of them. Merge them into one policy, or add a RESTRICTIVE policy that carries the shared fence (for example account_id = app.account_id), or add '${key}' to ALLOWED_STACKED_POLICIES in this file with a one-line reason.`,
      );
    expect(unlisted).toEqual([]);
  });

  it('every allowlist entry carries a real reason', () => {
    for (const [key, reason] of Object.entries(ALLOWED_STACKED_POLICIES)) {
      expect(key).toMatch(/^\w+\|\w+\|(INSERT|UPDATE|DELETE)$/);
      expect(reason.trim().length, key).toBeGreaterThan(30);
    }
  });

  describe('the check itself', () => {
    const p = (policyname: string, permissive: PolicyRow['permissive'], cmd: string, roles: string[]): PolicyRow => ({ tablename: 't', policyname, permissive, cmd, roles });

    it('counts ALL as every write command and a public policy as applying to every role', () => {
      const out = stackedGroups([p('a', 'PERMISSIVE', 'ALL', ['r']), p('b', 'PERMISSIVE', 'INSERT', ['public'])]);
      expect([...out.keys()]).toEqual(expect.arrayContaining(['t|r|INSERT']));
      expect(out.has('t|r|UPDATE')).toBe(false);
    });

    it('is quiet for one permissive arm, for SELECT, and when a restrictive policy covers the command', () => {
      expect(stackedGroups([p('a', 'PERMISSIVE', 'SELECT', ['r']), p('b', 'PERMISSIVE', 'SELECT', ['r'])]).size).toBe(0);
      expect(stackedGroups([p('a', 'PERMISSIVE', 'UPDATE', ['r']), p('b', 'RESTRICTIVE', 'UPDATE', ['r'])]).size).toBe(0);
      expect(stackedGroups([p('a', 'PERMISSIVE', 'UPDATE', ['r']), p('b', 'PERMISSIVE', 'UPDATE', ['r']), p('c', 'RESTRICTIVE', 'ALL', ['r'])]).size).toBe(0);
      expect(stackedGroups([p('a', 'PERMISSIVE', 'UPDATE', ['r']), p('b', 'PERMISSIVE', 'UPDATE', ['r']), p('c', 'RESTRICTIVE', 'INSERT', ['r'])]).size).toBe(1);
    });
  });
});
