import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppManifest } from '@fx/app-manifest';
import { AppCatalog, appCatalogCode } from '../src/appCatalog.js';
import { InvalidFilesError, PgBundleStore } from '../src/appBlobs.js';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** Forge workspace apps FA-03 (migration 1164): the catalogue, its refusals and who can reach it. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const SCOPES = ['engine:timeline:read', 'repos:read'];
const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes: SCOPES } as AppManifest;

describe('app catalogue [pg]', () => {
  let pool: Pool;
  let db: PoolClient;
  let cat: AppCatalog;
  let store: PgBundleStore;
  const accounts: string[] = [];
  let A = '';
  let B = '';
  const U = randomUUID();
  const acting = (account: string) => db.query(`SELECT set_config('app.account_id', $1, false)`, [account]);
  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await db.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [id]);
    accounts.push(id);
    return id;
  };
  const refusal = (p: Promise<unknown>): Promise<string | null> => p.then(() => null, appCatalogCode);
  const n = async (sql: string, args: unknown[] = []): Promise<number> => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
  /** Stores two blobs for the tag and returns a version input over them. */
  const bundle = async (tag: string, source?: { repoId: string; commit: string; path: string }) => {
    const parts = [['index.html', `<html>${tag}</html>`, 'text/html; charset=utf-8'], ['app.js', `js ${tag}`, 'text/javascript; charset=utf-8']] as const;
    const files = [];
    for (const [path, text, contentType] of parts) {
      await store.put(new TextEncoder().encode(text), contentType);
      files.push({ path, sha256: sha(text), contentType });
    }
    return { version: '1.0.0', manifest, bundleSha256: sha(`bundle ${tag}`), files, ...(source ? { source } : {}) };
  };
  const hashes = (v: { files: { sha256: string }[] }) => v.files.map((f) => f.sha256);
  const blobs = (h: string[]) => n(`SELECT count(*) AS n FROM app_blobs WHERE sha256 = ANY($1)`, [h]);
  const asRole = async (role: string, fn: () => Promise<void>) => {
    await db.query('BEGIN');
    try {
      await db.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await db.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    db = await pool.connect();
    cat = new AppCatalog(db);
    store = new PgBundleStore(db);
    A = await newAccount();
    B = await newAccount();
    await acting(A);
  });
  afterAll(async () => {
    await db.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]);
    db.release();
    await pool.end();
  });

  it('FA-03.1 the plan cap: refused at the limit and at a missing limit, a deleted app frees its slot', async () => {
    const mine = await newAccount();
    await acting(mine);
    expect(await refusal(cat.create('None', U, 0))).toBe('app_limit_reached');
    const first = await cat.create('One', U, 2);
    await cat.create('Two', U, 2);
    expect(await refusal(cat.create('Three', U, 2))).toBe('app_limit_reached');
    expect(await n(`SELECT count(*) AS n FROM apps WHERE account_id = $1`, [mine])).toBe(2);
    await cat.remove(first, U);
    await cat.create('Three', U, 2);
    await acting(A);
  });

  it('FU-629 a duplicate or malformed path in a version is invalid_files before the SQL, and no version or listing row is written', async () => {
    const app = await cat.create('Dup path', U, 99);
    const v = await bundle(randomUUID());
    const [first, second] = v.files;
    for (const files of [[first!, { ...second!, path: first!.path }], [first!, { ...second!, path: '../escape.js' }]]) {
      const err = await cat.createVersion(app, U, { ...v, files }).then(() => null, (e: unknown) => e);
      expect(err, files[1]!.path).toBeInstanceOf(InvalidFilesError);
      expect(appCatalogCode(err)).toBe('invalid_files');
    }
    expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [app])).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM app_blob_refs`)).toBe(0);
    await cat.remove(app, U);
  });

  it('FA-03.1 install names the exact hash and only scopes the manifest asks for', async () => {
    const app = await cat.create('Install', U, 99);
    const v = await bundle(randomUUID());
    await cat.createVersion(app, U, v);
    expect(await refusal(cat.install(app, U, sha('some other bundle'), SCOPES))).toBe('version_mismatch');
    expect(await refusal(cat.install(app, U, v.bundleSha256, ['runs:read']))).toBe('scope_not_requested');
    await cat.install(app, U, v.bundleSha256, ['repos:read']);
    expect(await refusal(cat.install(app, U, v.bundleSha256, []))).toBe('already_installed');
    expect((await cat.list()).find((r) => r.appId === app)).toMatchObject({ status: 'approved', installed: true, approvedScopes: ['repos:read'], requestedScopes: SCOPES });
    await cat.remove(app, U);
  });

  it('FA-03.1 a new upload is pending: the approved version keeps its scopes until approve, and reject deletes it with its files', async () => {
    const app = await cat.create('Update', U, 99);
    const v1 = await bundle(randomUUID());
    const t2 = randomUUID();
    const v2 = await bundle(t2);
    const v3 = await bundle(randomUUID());
    await cat.createVersion(app, U, v1);
    await cat.install(app, U, v1.bundleSha256, SCOPES);
    await cat.createVersion(app, U, v2);
    let rows = (await cat.list()).filter((r) => r.appId === app);
    expect(rows.map((r) => [r.bundleSha256, r.status, r.installed])).toEqual([[v2.bundleSha256, 'pending', false], [v1.bundleSha256, 'approved', true]]);
    expect(rows[1]!.approvedScopes).toEqual([...SCOPES].sort());
    // Reject: the pending version and its blobs go, the approved one stays.
    await cat.reject(app, U);
    expect(await blobs(hashes(v2))).toBe(0);
    expect(await blobs(hashes(v1))).toBe(2);
    expect(await refusal(cat.reject(app, U))).toBe('no_pending_version');
    // A second upload replaces an unanswered pending one (two stored versions at most).
    await bundle(t2);
    await cat.createVersion(app, U, v2);
    await cat.createVersion(app, U, v3);
    expect(await blobs(hashes(v2))).toBe(0);
    expect(await refusal(cat.approve(app, U, v2.bundleSha256, SCOPES))).toBe('version_mismatch');
    await cat.approve(app, U, v3.bundleSha256, ['repos:read']);
    rows = (await cat.list()).filter((r) => r.appId === app);
    expect(rows.map((r) => [r.bundleSha256, r.status, r.installed, r.approvedScopes])).toEqual([[v3.bundleSha256, 'approved', true, ['repos:read']]]);
    expect(await blobs(hashes(v1))).toBe(0);
    const audit = await db.query<{ action: string; detail: unknown }>(`SELECT action, detail FROM app_audit_list(50) WHERE app_id = $1`, [app]);
    expect(audit.rows.find((a) => a.action === 'version_approved')!.detail).toEqual({ added: [], removed: ['engine:timeline:read'] });
    await cat.remove(app, U);
  });

  it('FA-03.2 a version published from a repo records repo id, commit and path; one without a source records none', async () => {
    const app = await cat.create('Source', U, 99);
    const repo = randomUUID();
    const commit = 'a'.repeat(40);
    await cat.createVersion(app, U, await bundle(randomUUID(), { repoId: repo, commit, path: 'apps/board' }));
    expect((await cat.list()).find((r) => r.appId === app)).toMatchObject({ sourceRepoId: repo, sourceCommit: commit, sourcePath: 'apps/board' });
    await cat.remove(app, U);
    const plain = await cat.create('Plain', U, 99);
    await cat.createVersion(plain, U, await bundle(randomUUID()));
    expect((await cat.list()).find((r) => r.appId === plain)).toMatchObject({ sourceRepoId: null, sourceCommit: null, sourcePath: null });
    // A source is all three fields or none.
    const half = [plain, sha('x'), JSON.stringify([{ path: 'a', sha256: sha('x'), content_type: 'text/plain' }]), U];
    await store.put(new TextEncoder().encode('x'), 'text/plain; charset=utf-8');
    await expect(db.query(`SELECT app_version_create($1, '1', $6::jsonb, $2, $3, $4, $5, NULL, NULL)`, [...half, randomUUID(), JSON.stringify(manifest)])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await cat.remove(plain, U);
  });

  it('uninstall keeps the app and its versions, revoke drops one scope, delete leaves audit rows that still name the app', async () => {
    const app = await cat.create('Undo', U, 99);
    const v = await bundle(randomUUID());
    await cat.createVersion(app, U, v);
    await cat.install(app, U, v.bundleSha256, SCOPES);
    await cat.revokeScope(app, U, 'repos:read');
    expect(await refusal(cat.revokeScope(app, U, 'repos:read'))).toBe('scope_not_approved');
    expect((await cat.list()).find((r) => r.appId === app)!.approvedScopes).toEqual(['engine:timeline:read']);
    await cat.uninstall(app, U);
    expect(await refusal(cat.uninstall(app, U))).toBe('app_not_installed');
    expect((await cat.list()).find((r) => r.appId === app)).toMatchObject({ installed: false, approvedScopes: [] });
    expect(await blobs(hashes(v))).toBe(2);
    await cat.install(app, U, v.bundleSha256, SCOPES);
    await cat.remove(app, U);
    expect(await blobs(hashes(v))).toBe(0);
    expect((await cat.list()).some((r) => r.appId === app)).toBe(false);
    const audit = await db.query<{ action: string; app_name: string }>(`SELECT action, app_name FROM app_audit_list(200) WHERE app_id = $1 ORDER BY id`, [app]);
    expect(audit.rows.map((a) => a.action)).toEqual(['app_created', 'version_uploaded', 'installed', 'scope_revoked', 'uninstalled', 'installed', 'app_deleted']);
    expect(new Set(audit.rows.map((a) => a.app_name))).toEqual(new Set(['Undo']));
  });

  it('delete keeps a blob that another app still lists', async () => {
    const a = await cat.create('Shared A', U, 99);
    const b = await cat.create('Shared B', U, 99);
    const va = await bundle(randomUUID());
    const vb = { ...va, bundleSha256: sha(`another ${randomUUID()}`) };
    await cat.createVersion(a, U, va);
    await cat.createVersion(b, U, vb);
    await cat.remove(a, U);
    expect(await blobs(hashes(va))).toBe(2);
    await cat.remove(b, U);
    expect(await blobs(hashes(va))).toBe(0);
  });

  describe('scope checks fail closed', () => {
    /** A version row whose manifest has no usable scopes list; app_version_create refuses these, so it is written as the superuser. */
    const plant = async (app: string, manifestJson: string, status: 'pending' | 'approved') => {
      const bundleSha256 = sha(`planted ${randomUUID()}`);
      await db.query(
        `INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at)
         VALUES ($1, current_setting('app.account_id')::uuid, $2, '9.9.9', $3::jsonb, $4, '[{"path":"a.js"}]', $5, CASE WHEN $5 = 'approved' THEN now() END)`,
        [randomUUID(), app, manifestJson, bundleSha256, status],
      );
      return bundleSha256;
    };
    const badManifests = ['{}', 'null', '{"scopes":null}', '{"scopes":"repos:read"}', '{"scopes":{"repos:read":true}}'];

    it('install refuses every scope when the manifest has no scopes list', async () => {
      for (const m of badManifests) {
        const app = await cat.create('Bad install', U, 99);
        const hash = await plant(app, m, 'pending');
        expect(await refusal(cat.install(app, U, hash, ['repos:read'])), m).toBe('scope_not_requested');
        expect(await refusal(cat.install(app, U, hash, ['runs:read'])), m).toBe('scope_not_requested');
        expect(await n(`SELECT count(*) AS n FROM app_installs WHERE app_id = $1`, [app])).toBe(0);
        await cat.remove(app, U);
      }
    });

    it('approve refuses a scope the new manifest does not list, and every scope when it has no list', async () => {
      const app = await cat.create('Approve scopes', U, 99);
      const v1 = await bundle(randomUUID());
      await cat.createVersion(app, U, v1);
      await cat.install(app, U, v1.bundleSha256, SCOPES);
      const narrow = await bundle(randomUUID());
      await cat.createVersion(app, U, { ...v1, ...narrow, manifest: { ...manifest, scopes: ['repos:read'] } as AppManifest });
      expect(await refusal(cat.approve(app, U, narrow.bundleSha256, ['repos:read', 'engine:timeline:read']))).toBe('scope_not_requested');
      expect((await cat.list()).find((r) => r.installed)!.approvedScopes).toEqual([...SCOPES].sort());
      await cat.reject(app, U);
      for (const m of badManifests) {
        const hash = await plant(app, m, 'pending');
        expect(await refusal(cat.approve(app, U, hash, ['repos:read'])), m).toBe('scope_not_requested');
        await cat.reject(app, U);
      }
      expect((await cat.list()).find((r) => r.installed)!.approvedScopes).toEqual([...SCOPES].sort());
      await cat.remove(app, U);
    });

    it('a new version whose manifest has no scopes list is refused and leaves nothing', async () => {
      const app = await cat.create('Bad upload', U, 99);
      const v = await bundle(randomUUID());
      for (const m of badManifests) expect(await refusal(cat.createVersion(app, U, { ...v, manifest: JSON.parse(m) })), m).toBe('invalid_manifest');
      expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [app])).toBe(0);
      await cat.remove(app, U);
    });
  });

  it('the plan cap is only counted at READ COMMITTED: concurrent creates under REPEATABLE READ or SERIALIZABLE are refused', async () => {
    const mine = await newAccount();
    const clients = await Promise.all([pool.connect(), pool.connect()]);
    try {
      for (const level of ['REPEATABLE READ', 'SERIALIZABLE'])
        await Promise.all(
          clients.map(async (c) => {
            await c.query(`BEGIN ISOLATION LEVEL ${level}`);
            try {
              await c.query(`SELECT set_config('app.account_id', $1, true)`, [mine]);
              await expect(c.query(`SELECT app_create('Racer', NULL, 1)`), level).rejects.toMatchObject({ code: '25000' });
            } finally {
              await c.query('ROLLBACK');
            }
          }),
        );
      expect(await n(`SELECT count(*) AS n FROM apps WHERE account_id = $1`, [mine])).toBe(0);
      // At READ COMMITTED two concurrent creates against a limit of 1 admit exactly one.
      const results = await Promise.all(
        clients.map(async (c) => {
          await c.query('BEGIN');
          try {
            await c.query(`SELECT set_config('app.account_id', $1, true)`, [mine]);
            await c.query(`SELECT app_create('Racer', NULL, 1)`);
            await c.query('COMMIT');
            return 'ok';
          } catch (e) {
            await c.query('ROLLBACK');
            return appCatalogCode(e);
          }
        }),
      );
      expect(results.sort()).toEqual(['app_limit_reached', 'ok']);
    } finally {
      clients.forEach((c) => c.release());
    }
  });

  describe('FU-518', () => {
    it('an empty bundle is refused and leaves no row', async () => {
      const app = await cat.create('Empty', U, 99);
      const v = await bundle(randomUUID());
      expect(await refusal(cat.createVersion(app, U, { ...v, files: [] }))).toBe('empty_bundle');
      expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [app])).toBe(0);
      await cat.remove(app, U);
    });

    it('a version and its files are one transaction: a blob that was never stored leaves no version row', async () => {
      const app = await cat.create('Atomic', U, 99);
      const v = await bundle(randomUUID());
      const ghost = { path: 'ghost.js', sha256: sha('never stored'), contentType: 'text/javascript; charset=utf-8' };
      await expect(cat.createVersion(app, U, { ...v, files: [...v.files, ghost] })).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
      expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [app])).toBe(0);
      expect(await n(`SELECT count(*) AS n FROM app_blob_refs WHERE sha256 = $1`, [ghost.sha256])).toBe(0);
      await cat.remove(app, U);
    });

    it('the holder is the version id, made by the database; app_user and platform_ops cannot list or unlist a holder by hand', async () => {
      const app = await cat.create('Holder', U, 99);
      const v = await bundle(randomUUID());
      const vid = await cat.createVersion(app, U, v);
      expect((await store.read(vid, 'app.js'))?.size).toBeGreaterThan(3);
      expect(await n(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [vid])).toBe(2);
      for (const role of ['app_user', 'platform_ops'])
        for (const sql of [`SELECT app_blob_link('${randomUUID()}', '[]')`, `SELECT app_blob_unlink('${vid}')`])
          await asRole(role, async () => {
            await expect(db.query(sql), `${role} ${sql}`).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
          });
      expect(await n(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [vid])).toBe(2);
      await cat.remove(app, U);
      expect(await n(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [vid])).toBe(0);
    });
  });

  describe('accounts and roles', () => {
    it("one account cannot see, install, approve, reject, revoke, uninstall or delete another's app", async () => {
      const app = await cat.create('Mine', U, 99);
      const v = await bundle(randomUUID());
      const vid = await cat.createVersion(app, U, v);
      await cat.install(app, U, v.bundleSha256, SCOPES);
      await acting(B);
      try {
        expect(await cat.list()).toEqual([]);
        expect((await db.query(`SELECT * FROM app_audit_list(200)`)).rows).toEqual([]);
        expect(await store.read(vid, 'app.js')).toBeNull();
        const attempts = [() => cat.install(app, U, v.bundleSha256, []), () => cat.approve(app, U, v.bundleSha256, []), () => cat.reject(app, U), () => cat.revokeScope(app, U, 'repos:read'), () => cat.uninstall(app, U), () => cat.remove(app, U), () => cat.createVersion(app, U, v)];
        for (const attempt of attempts) expect(await refusal(attempt())).toBe('app_not_found');
      } finally {
        await acting(A);
      }
      expect((await cat.list()).find((r) => r.appId === app)).toMatchObject({ installed: true });
      await cat.remove(app, U);
    });

    it('an unset account is refused by every function', async () => {
      await db.query(`SELECT set_config('app.account_id', '', false)`);
      try {
        const id = `'${randomUUID()}'`;
        const calls = [
          `app_create('x', NULL, 1)`, `app_version_create(${id}, '1', '{"scopes":[]}', '${sha('x')}', '[]', NULL, NULL, NULL, NULL)`, `app_install(${id}, '${sha('x')}', ARRAY[]::text[], NULL)`,
          `app_version_approve(${id}, '${sha('x')}', ARRAY[]::text[], NULL)`, `app_version_reject(${id}, NULL)`, `app_scope_revoke(${id}, 'repos:read', NULL)`, `app_uninstall(${id}, NULL)`,
          `app_delete(${id}, NULL)`, `app_catalog_list()`, `app_audit_list(1)`,
        ];
        expect(calls).toHaveLength(10);
        for (const sql of calls) await expect(db.query(`SELECT * FROM ${sql}`), sql).rejects.toMatchObject({ code: '22023' });
      } finally {
        await acting(A);
      }
    });

    it('app_user and platform_ops run the functions and touch no table; the functions are definer-owned and pinned', async () => {
      for (const role of ['app_user', 'platform_ops']) {
        await asRole(role, async () => {
          const id = (await db.query<{ id: string }>(`SELECT app_create('Role ${role}', NULL, 99) AS id`)).rows[0]!.id;
          await db.query(`SELECT app_id FROM app_catalog_list()`);
          await db.query(`SELECT app_delete($1, NULL)`, [id]);
        });
        for (const t of ['apps', 'app_versions', 'app_installs', 'app_install_scopes', 'app_audit'])
          await asRole(role, async () => {
            await expect(db.query(`SELECT * FROM ${t}`), t).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
          });
      }
      await asRole('app_user', async () => {
        await expect(db.query(`SELECT app_version_drop($1)`, [randomUUID()])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      });
      const { rows } = await db.query<{ owner: string; prosecdef: boolean; proconfig: string[] }>(
        `SELECT pg_get_userbyid(proowner) AS owner, prosecdef, proconfig FROM pg_proc WHERE proname ~ '^app_(create|version_|install(?!_secret)|scope_|uninstall|delete|catalog_list|audit_list)'`,
      );
      expect(rows).toHaveLength(11);
      for (const r of rows) expect([r.owner, r.prosecdef, r.proconfig]).toEqual(['app_catalog_definer', true, ['search_path=pg_catalog, public, pg_temp']]);
      // The bridge (migration 1171) adds one SELECT policy to each catalogue table except app_audit; everything else here stays catalogue-only.
      const pol = await db.query<{ tbl: string; roles: string[]; cmd: string }>(
        `SELECT polrelid::regclass::text AS tbl, polroles::regrole[]::text[] AS roles, polcmd AS cmd FROM pg_policy WHERE polrelid::regclass::text = ANY($1)`,
        [['apps', 'app_versions', 'app_installs', 'app_install_scopes', 'app_audit']],
      );
      const bridge = pol.rows.filter((p) => p.roles.includes('app_bridge_definer'));
      expect(bridge.map((p) => [p.tbl, p.roles, p.cmd]).sort()).toEqual(
        ['app_install_scopes', 'app_installs', 'app_versions', 'apps'].map((t) => [t, ['app_bridge_definer'], 'r']).sort(),
      );
      // 1170 (FA-11a): app_backend_definer reads four of these tables, by column and in the session's account (neon-shape entry 1170). 1216 (FA-16a) adds one INSERT policy on app_audit for the secret-set audit row.
      // Each of those policies names exactly one role, so an extra grantee on a bridge or backend policy still fails here.
      const backend = pol.rows.filter((p) => p.roles.includes('app_backend_definer'));
      expect(backend.map((p) => p.roles)).toEqual(Array(backend.length).fill(['app_backend_definer']));
      expect(backend.map((p) => p.tbl).sort()).toEqual(['app_audit', 'app_install_scopes', 'app_installs', 'app_versions', 'apps']);
      const catalogue = pol.rows.filter((p) => !p.roles.includes('app_bridge_definer') && !p.roles.includes('app_backend_definer') && !p.roles.includes('account_purger') && !p.roles.includes('app_market_definer'));
      // 1217 (FA-17): app_market_definer reads two of these tables (apps, app_versions) by column and in the session's account (neon-shape entry 1217).
      expect(pol.rows.filter((p) => p.roles.includes('app_market_definer')).map((p) => [p.tbl, p.roles, p.cmd]).sort()).toEqual([['app_versions', ['app_market_definer'], 'r'], ['apps', ['app_market_definer'], 'r']]); // 1185's purge policies are pinned in account-purge-inventory.pg.test.ts
      expect(catalogue.map((p) => p.roles)).toEqual(Array(5).fill(['app_catalog_definer']));
      expect(catalogue.map((p) => p.tbl).sort()).toEqual(['app_audit', 'app_install_scopes', 'app_installs', 'app_versions', 'apps']);
    });
  });

  describe('FU-609 (migration 1181): the files list is checked before it is stored', () => {
    /** Calls the function directly so the list can be any JSON, which the typed client cannot build. */
    const create = (app: string, files: unknown) =>
      db.query(`SELECT app_version_create($1::uuid, '1.0.0', $2::jsonb, $3, $4::jsonb, $5::uuid, NULL, NULL, NULL) AS id`, [app, JSON.stringify(manifest), sha('bundle fu609'), JSON.stringify(files), U]).then(() => null, appCatalogCode);
    const good = async () => {
      const text = `fu609 ${randomUUID()}`;
      await store.put(new TextEncoder().encode(text), 'text/plain; charset=utf-8');
      return { path: 'a.txt', sha256: sha(text), content_type: 'text/plain; charset=utf-8' };
    };

    it('a valid list is accepted and stored exactly as sent', async () => {
      const app = await cat.create('Valid', U, 99);
      const f = await good();
      expect(await create(app, [f])).toBeNull();
      expect((await db.query(`SELECT files FROM app_versions WHERE app_id = $1`, [app])).rows[0]!.files).toEqual([f]);
      await cat.remove(app, U);
    });

    it('a missing key, an extra key, a bad hash, a wrong type, a bad path length, a non-object element and a non-array are all invalid_files and leave no row', async () => {
      const app = await cat.create('Invalid', U, 99);
      const f = await good();
      const { content_type: _ct, ...noType } = f;
      const cases: [string, unknown][] = [
        ['missing key', [noType]],
        ['extra key', [{ ...f, size: 3 }]],
        ['upper-case hash', [{ ...f, sha256: f.sha256.toUpperCase() }]],
        ['short hash', [{ ...f, sha256: f.sha256.slice(1) }]],
        ['non-hex hash', [{ ...f, sha256: 'z'.repeat(64) }]],
        ['numeric path', [{ ...f, path: 7 }]],
        ['null content type', [{ ...f, content_type: null }]],
        ['empty path', [{ ...f, path: '' }]],
        ['201-character path', [{ ...f, path: 'a'.repeat(201) }]],
        ['non-object element', [f, 'a.txt']],
        ['an object', { ...f }],
        ['a string', 'a.txt'],
        ['201 files', Array.from({ length: 201 }, (_, i) => ({ ...f, path: `f${i}` }))],
      ];
      for (const [name, files] of cases) expect(await create(app, files), name).toBe('invalid_files');
      expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [app])).toBe(0);
      await cat.remove(app, U);
    });

    it('the empty list stays empty_bundle, as does SQL NULL; a JSON null is a non-array', async () => {
      const app = await cat.create('Empty2', U, 99);
      expect(await create(app, [])).toBe('empty_bundle');
      expect(await create(app, null)).toBe('invalid_files');
      const sqlNull = await db.query(`SELECT app_version_create($1::uuid, '1.0.0', $2::jsonb, $3, NULL, $4::uuid, NULL, NULL, NULL)`, [app, JSON.stringify(manifest), sha('x'), U]).then(() => null, appCatalogCode);
      expect(sqlNull).toBe('empty_bundle');
      await cat.remove(app, U);
    });
  });
});
