import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppManifest } from '@fx/app-manifest';
import { AppCatalog } from '../src/appCatalog.js';
import { PgBundleStore } from '../src/appBlobs.js';
import { readUsercontentFile } from '../src/appUsercontent.js';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** Forge workspace apps FA-04 (migration 1173): what the usercontent host may ask the database, and who may ask it. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes: ['repos:read'] } as AppManifest;

describe('app usercontent resolver [pg]', () => {
  let pool: Pool;
  /** The web tier's own login: the reader must work, and only work, as app_user. */
  let web: Pool;
  let db: PoolClient;
  let cat: AppCatalog;
  let store: PgBundleStore;
  const accounts: string[] = [];
  const U = randomUUID();
  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await db.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [id]);
    accounts.push(id);
    return id;
  };
  const acting = (account: string) => db.query(`SELECT set_config('app.account_id', $1, false)`, [account]);
  /** An installed app with two files; the bundle hash and the install id. */
  const installed = async (tag: string) => {
    const files = [];
    for (const [path, text, contentType] of [['index.html', `<html>${tag}</html>`, 'text/html; charset=utf-8'], ['app.js', `js ${tag}`, 'text/javascript; charset=utf-8']] as const) {
      await store.put(new TextEncoder().encode(text), contentType);
      files.push({ path, sha256: sha(text), contentType });
    }
    const app = await cat.create(`App ${tag}`, U, 99);
    const bundleSha256 = sha(`bundle ${tag}`);
    const version = await cat.createVersion(app, U, { version: '1.0.0', manifest, bundleSha256, files });
    const install = await cat.install(app, U, bundleSha256, ['repos:read']);
    return { app, version, install, bundleSha256 };
  };
  const resolve = async (install: string) => (await db.query(`SELECT * FROM app_usercontent_resolve($1)`, [install])).rows;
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
    web = createPool(process.env.DATABASE_URL_APP_USER!);
    db = await pool.connect();
    cat = new AppCatalog(db);
    store = new PgBundleStore(db);
    await acting(await newAccount());
  });
  afterAll(async () => {
    await db.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]);
    db.release();
    await web.end();
    await pool.end();
  });

  it('answers the approved version of an install, one row per file, and nothing else about it', async () => {
    const i = await installed(randomUUID());
    const rows = await resolve(i.install);
    expect(rows.map((r) => r.path).sort()).toEqual(['app.js', 'index.html']);
    expect(rows.every((r) => r.version_id === i.version && r.bundle_sha256 === i.bundleSha256)).toBe(true);
    expect(Object.keys(rows[0]).sort()).toEqual(['account_id', 'bundle_sha256', 'content_type', 'path', 'sha256', 'version_id']);
  });

  it('answers nothing for an install that is unknown or uninstalled, so the two cannot be told apart', async () => {
    const i = await installed(randomUUID());
    expect(await resolve(randomUUID())).toEqual([]);
    await cat.uninstall(i.app, U);
    expect(await resolve(i.install)).toEqual([]);
    await cat.remove(i.app, U);
  });

  it('answers nothing when the install points at a version that is not approved', async () => {
    const i = await installed(randomUUID());
    await db.query(`UPDATE app_versions SET status = 'pending', decided_at = NULL WHERE id = $1`, [i.version]);
    expect(await resolve(i.install)).toEqual([]);
    await db.query(`UPDATE app_versions SET status = 'approved', decided_at = now() WHERE id = $1`, [i.version]);
    await cat.remove(i.app, U);
  });

  it('only app_user may call it: PUBLIC and the other roles are refused, and it is definer-owned with a pinned search_path', async () => {
    const i = await installed(randomUUID());
    await asRole('app_user', async () => {
      expect((await db.query(`SELECT * FROM app_usercontent_resolve($1)`, [i.install])).rows).toHaveLength(2);
    });
    for (const role of ['platform_ops', 'app_blob_definer']) {
      await asRole(role, async () => {
        await expect(db.query(`SELECT * FROM app_usercontent_resolve($1)`, [i.install]), role).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      });
    }
    await db.query('BEGIN');
    try {
      await db.query(`CREATE ROLE usercontent_probe NOLOGIN`);
      await db.query(`SET LOCAL ROLE usercontent_probe`);
      await expect(db.query(`SELECT * FROM app_usercontent_resolve($1)`, [i.install])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    } finally {
      await db.query('ROLLBACK');
    }
    const { rows } = await db.query<{ owner: string; prosecdef: boolean; proconfig: string[]; acl: string[] }>(
      `SELECT pg_get_userbyid(proowner) AS owner, prosecdef, proconfig, proacl::text[] AS acl FROM pg_proc WHERE proname = 'app_usercontent_resolve'`,
    );
    expect(rows).toHaveLength(1);
    expect([rows[0]!.owner, rows[0]!.prosecdef, rows[0]!.proconfig]).toEqual(['app_catalog_definer', true, ['search_path=pg_catalog, public, pg_temp']]);
    expect(rows[0]!.acl.filter((a) => a.startsWith('=') || a.startsWith('platform_ops'))).toEqual([]);
    await cat.remove(i.app, U);
  });

  describe('reading a file as the web login', () => {
    it('runs as app_user, and a connection that cannot roll back is dropped from the pool, not reused', async () => {
      expect((await web.query<{ u: string }>(`SELECT current_user AS u`)).rows[0]!.u).toBe('app_user');
      const released: unknown[] = [];
      const client = {
        query: async (sql: string) => {
          if (sql === 'ROLLBACK') throw new Error('connection lost');
          return { rows: [] };
        },
        release: (err?: unknown) => released.push(err),
      };
      await readUsercontentFile({ connect: async () => client as never }, randomUUID(), sha('x'), 'index.html');
      expect(released).toHaveLength(1);
      expect(released[0]).toBeInstanceOf(Error);
    });

    it('serves the listed bytes, and answers not_found for a wrong hash, an unlisted path and an unknown install without the account id in any of them', async () => {
      const tag = randomUUID();
      const i = await installed(tag);
      const accountId = (await resolve(i.install))[0]!.account_id as string;
      const results = [
        await readUsercontentFile(web, i.install, i.bundleSha256, 'index.html'),
        await readUsercontentFile(web, i.install, sha('another bundle'), 'index.html'),
        await readUsercontentFile(web, i.install, i.bundleSha256, 'missing.js'),
        await readUsercontentFile(web, randomUUID(), i.bundleSha256, 'index.html'),
      ];
      expect(results.map((r) => r.kind)).toEqual(['file', 'not_found', 'not_found', 'not_found']);
      const first = results[0]!;
      expect(first.kind === 'file' && Buffer.from(first.file.bytes).toString()).toBe(`<html>${tag}</html>`);
      expect(JSON.stringify(results)).not.toContain(accountId);
      await cat.remove(i.app, U);
    });

    it('serves nothing when the stored bytes no longer match the hash the listing names', async () => {
      const i = await installed(randomUUID());
      await db.query(`UPDATE app_versions SET files = jsonb_set(files, '{0,sha256}', to_jsonb($2::text)) WHERE id = $1`, [i.version, sha('claimed hash')]);
      const r = await readUsercontentFile(web, i.install, i.bundleSha256, 'index.html');
      expect(r.kind).toBe('tampered');
      await cat.remove(i.app, U);
    });
  });
});
