import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { provisionEphemeralPostgres, type EphemeralPostgres } from './support/ephemeral-pg.js';
import { guardPoolTeardown, type PoolTeardownGuard } from './support/pool-teardown.js';

interface ColumnPrivilege {
  table_name: string;
  column_name: string;
  privilege_type: string;
}

const MIGRATION_0619_FILENAME = '0619_gh_proxy_run_resolution.sql';

/**
 * S3 (D#2 H13c fix round 1, security review): a real before/after diff,
 * not an assertion about the post-migration state alone. This actually
 * migrates a throwaway cluster to 0613, snapshots
 * `information_schema.column_privileges` for `app_user` and
 * `partner_user` on the two tables 0619 touches (`agent_runs`, `repos`),
 * applies 0619 on the SAME database, and snapshots again.
 *
 * `partner_user` really does come out byte-identical before and after --
 * it never had a grant on either table, and 0619 doesn't give it one.
 *
 * `app_user` does NOT come out byte-identical, and that is expected, not
 * a regression: `app_user` already has a TABLE-WIDE grant on `repos`
 * (0001_core.sql), and 0619 adds two new columns to `repos`
 * (`gh_owner`, `gh_name`). PostgreSQL extends an existing table-wide
 * grant to a newly added column automatically -- that is what
 * `information_schema.column_privileges` is reporting, not a new GRANT
 * statement. The first `it` below confirms the reason directly: 0619's
 * own SQL text contains no statement naming `app_user` at all. The
 * second confirms the shape of the difference is EXACTLY that automatic
 * extension -- every pre-existing column is untouched, and the two new
 * columns carry the exact same privilege-type set `app_user` already had
 * on every other `repos` column, no more and no less.
 *
 * This needs its OWN ephemeral cluster (packages/db/test/globalSetup.ts's
 * shared one already has every migration, including 0619, applied before
 * any test file runs -- there is no "before" state left to read there).
 * Same throwaway-cluster helper every other project's globalSetup used to
 * hand-roll (D#56) and test-neon-shape.sh's own bash equivalent.
 *
 * Both roles' before/after snapshots are captured once in `beforeAll` --
 * the `it` blocks below just assert on them, so a failure in one role's
 * diff can never be masked by the other `it` re-running (or skipping)
 * the migration step.
 */
describe('migration 0619: app_user and partner_user column privileges are unchanged (D#2 H13c fix round 1, S3)', () => {
  let pg: EphemeralPostgres;
  let pool: Pool;
  let guard: PoolTeardownGuard | undefined;
  let beforeMigrationsDir: string;
  let appUserBefore: ColumnPrivilege[];
  let appUserAfter: ColumnPrivilege[];
  let partnerUserBefore: ColumnPrivilege[];
  let partnerUserAfter: ColumnPrivilege[];

  async function columnPrivileges(grantee: string): Promise<ColumnPrivilege[]> {
    const { rows } = await pool.query<ColumnPrivilege>(
      `SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
        WHERE grantee = $1 AND table_name IN ('agent_runs', 'repos')
        ORDER BY table_name, column_name, privilege_type`,
      [grantee],
    );
    return rows;
  }

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: 'fx_614_role_diff_test', tmpPrefix: 'fx-614-diff-' });
    pool = createPool(pg.url);
    guard = guardPoolTeardown(pool, 'roleDiffPool');

    // Every migration file EXCEPT 0619 -- the "before" state -- and except the files that grant a column 0619 adds
    // (repos.gh_owner, repos.gh_name), which cannot apply without it. They apply right after 0619 in the second run below,
    // and give app_user and partner_user nothing on either table.
    const NEEDS_0619_COLUMNS = ['0765_runner_git_path_a.sql', '0772_verified_sandbox_reviews.sql', '0784_runner_concurrency_and_first_clone.sql', '0857_runner_undo_paths.sql', '1072_setup_install_pr.sql', '1073_setup_install_watch.sql', '1085_setup_finish.sql', '1088_setup_install_base.sql', '1099_twin_exclusion_connect.sql', '1100_engine_system_start.sql', '1105_engine_operate_queue.sql', '1107_setup_finish_twin_paths.sql', '1108_twin_seed.sql', '1109_engine_update_pr.sql', '1110_twin_publish.sql', '1111_twin_sync.sql', '1115_twin_sync_pr.sql', '1120_setup_install_merged.sql', '1123_state_carry.sql', '1124_state_carry_start.sql', '1130_engine_start_version.sql', '1133_machine_park.sql', '1137_identity_switch_restart.sql', '1135_machine_snapshot_orphans.sql', '1136_machine_unpark_schema.sql', '1138_engine_start_quantity_lock.sql', '1139_unpark_token_checks.sql', '1140_state_carry_start_quantity_lock.sql'];
    // 1152 (PH-4.10al) grants INSERT on managed_servers.provider_ssh_key_id, a column 1136 adds, so it also runs after the partial database.
    NEEDS_0619_COLUMNS.push('1152_account_fences.sql');
    NEEDS_0619_COLUMNS.push('1141_unpark_token_per_job.sql');
    NEEDS_0619_COLUMNS.push('1142_unpark_token_binds_itself.sql');
    NEEDS_0619_COLUMNS.push('1145_setup_finish_make_due.sql');
    NEEDS_0619_COLUMNS.push('1146_setup_finish_failure_codes.sql');
    NEEDS_0619_COLUMNS.push('1148_setup_finish_manual_retry_limits.sql');
    NEEDS_0619_COLUMNS.push('1153_twin_rule_pin.sql');
    NEEDS_0619_COLUMNS.push('1167_twin_two_repo_mode.sql');
    NEEDS_0619_COLUMNS.push('1189_twin_sync_direct.sql');
    NEEDS_0619_COLUMNS.push('1191_app_model_limits.sql');
    NEEDS_0619_COLUMNS.push('1192_vercel_connections_oauth.sql');
    NEEDS_0619_COLUMNS.push('1193_twin_leak_detector.sql');
    NEEDS_0619_COLUMNS.push('1201_engine_update_installed_version.sql');
    // 1202 (D#587 bug 16) restates 1138's and 1140's start issuers over 1100's role, so it goes with them.
    NEEDS_0619_COLUMNS.push('1202_engine_start_reissue.sql');
    NEEDS_0619_COLUMNS.push('1205_engine_update_completes.sql');
    // 1220 (D#587 bug 102) restates 1202's start issuers and listers over 1100's role, so it goes with them.
    NEEDS_0619_COLUMNS.push('1220_engine_start_halt_gate.sql');
    NEEDS_0619_COLUMNS.push('1150_column_scoped_writes.sql');
    NEEDS_0619_COLUMNS.push('1151_setup_install_fence.sql');
    // 1185 (PH-3.13 H6d) grants and polices every table with an account_id column, among them ones created by files held back above, so it runs after the partial database too.
    NEEDS_0619_COLUMNS.push('1185_account_purge.sql');
    // 1195 (D#587 bug 16) adds a function to 1100's role, which is only made after 0619's columns exist, so it also runs after the partial database.
    NEEDS_0619_COLUMNS.push('1195_machine_runner_lists.sql');
    // 1200 (D#955) restates 1185's table list and grants its role on two new tables, so it runs after the partial database too.
    NEEDS_0619_COLUMNS.push('1200_account_wallpapers.sql', '1206_engine_update_auto_apply.sql');
    // 1213 (D#601 memory sync) restates memory_validate over 0793/0880's role, 1185's account_purge_tables() and grants account_purger on its two new tables, so it runs after them here too.
    NEEDS_0619_COLUMNS.push('1213_memory_sync_additions.sql');
    // 1215 (D#845 twin create) restates 1213's account_purge_tables() and grants account_purger on its new table, so it runs after them here too.
    NEEDS_0619_COLUMNS.push('1215_twin_create_requests.sql');
    // 1217 (D#473 FA-17) restates 1215's account_purge_tables() and grants account_purger on its three new tables, so it goes with 1185.
    NEEDS_0619_COLUMNS.push('1217_app_marketplace_submissions.sql');
    // 1233 (D#7) restates 1217's account_purge_tables() and grants account_purger on its new table, so it goes with 1185.
    NEEDS_0619_COLUMNS.push('1233_receipt_reviews.sql');
    // 1242 (D#6) restates 1233's account_purge_tables() and grants account_purger on its new table, so it goes with 1185.
    NEEDS_0619_COLUMNS.push('1242_verify_person_answers.sql');
    // 1244 (D#6) restates 1242's account_purge_tables() and puts a guard on every table that exists, so it runs after all the held-back ones.
    NEEDS_0619_COLUMNS.push('1244_verify_changes.sql');
    // 1245 (D#6) replaces 1244's functions, so it runs after it.
    NEEDS_0619_COLUMNS.push('1245_verify_restore_order.sql', '1246_verify_practice_objects.sql', '1247_verify_practice_closes.sql', '1248_verify_parts.sql', '1249_verify_parts_pass_guard.sql', '1250_sandbox_leftover_snapshots.sql', '1251_verify_onboarding_interview.sql', '1254_audit_check_ordered.sql', '1255_work_item_closings.sql', '1263_verify_practice_queue.sql', '1280_machine_licences.sql', '1281_machine_licence_writes.sql', '1282_machine_checkouts.sql', '1283_machine_checkout_followup.sql', '1284_machine_purged_sessions.sql', '1285_machine_licence_installations.sql', '1286_machine_checkouts_leaving.sql');
    // 1235 (D#6 P5) grants its list role a column read of repos.gh_owner, which 0619 adds.
    NEEDS_0619_COLUMNS.push('1238_verify_closer_lists.sql');
    // 1221 (D#587 Scaleway S1) rewrites 1136's managed_servers_ssh_key_check, so it goes with 1136.
    NEEDS_0619_COLUMNS.push('1221_machine_provider_scaleway.sql');
    beforeMigrationsDir = mkdtempSync(path.join(tmpdir(), 'fx-614-diff-migrations-'));
    const files = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f !== '0619_gh_proxy_run_resolution.sql' && !NEEDS_0619_COLUMNS.includes(f));
    for (const f of files) {
      copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(beforeMigrationsDir, f));
    }

    await runMigrations(pool, beforeMigrationsDir);
    appUserBefore = await columnPrivileges('app_user');
    partnerUserBefore = await columnPrivileges('partner_user');

    await runMigrations(pool, DEFAULT_MIGRATIONS_DIR); // applies 0619, then the files held back above -- everything else is already recorded.
    appUserAfter = await columnPrivileges('app_user');
    partnerUserAfter = await columnPrivileges('partner_user');
  }, 90_000);

  afterAll(async () => {
    // D#219 follow-up: pool.end() resolves before the sockets have closed, so
    // wait for them, and stop the cluster last whatever happened above.
    try {
      guard?.assertNoCheckedOutClients();
      await guard?.endAndWaitForSockets();
    } finally {
      pg?.cleanup();
      if (beforeMigrationsDir) rmSync(beforeMigrationsDir, { recursive: true, force: true });
    }
  });

  it('migration 0619 contains no GRANT/REVOKE statement naming app_user or partner_user', () => {
    const sql = readFileSync(path.join(DEFAULT_MIGRATIONS_DIR, MIGRATION_0619_FILENAME), 'utf8');
    // Strip `--` line comments first -- this file's own prose mentions
    // `app_user` by name (explaining 0001_core.sql's pre-existing
    // `tenant_isolation` grant for context), which is not a statement
    // this migration executes.
    const withoutComments = sql
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');
    expect(withoutComments).not.toMatch(/\bapp_user\b/);
    expect(withoutComments).not.toMatch(/\bpartner_user\b/);
  });

  it('app_user: every pre-existing agent_runs/repos column privilege is unchanged; the two new repos columns (gh_owner, gh_name) get exactly the SAME privilege-type set app_user already had on every other repos column -- the automatic table-wide-grant extension, not a new grant', () => {
    expect(appUserBefore.length).toBeGreaterThan(0); // sanity: app_user's table-wide grants exist pre-0619.

    const newRepoColumns = new Set(['gh_owner', 'gh_name']);
    const appUserAfterExcludingNewColumns = appUserAfter.filter((r) => !(r.table_name === 'repos' && newRepoColumns.has(r.column_name)));
    expect(appUserAfterExcludingNewColumns).toEqual(appUserBefore);

    const otherRepoPrivilegeTypes = new Set(appUserBefore.filter((r) => r.table_name === 'repos').map((r) => r.privilege_type));
    const newColumnPrivileges = appUserAfter.filter((r) => r.table_name === 'repos' && newRepoColumns.has(r.column_name));
    expect(new Set(newColumnPrivileges.map((r) => r.privilege_type))).toEqual(otherRepoPrivilegeTypes);
    expect(newColumnPrivileges).toHaveLength(newRepoColumns.size * otherRepoPrivilegeTypes.size);
  });

  it('partner_user: column privileges on agent_runs/repos are identical before and after 0619', () => {
    // partner_user has no grant on either table before OR after -- 0619
    // never mentions it -- so this is also `[]` on both sides, but read
    // live off the same before/after migration run as app_user's, not
    // asserted as a hardcoded assumption.
    expect(partnerUserAfter).toEqual(partnerUserBefore);
  });
});
