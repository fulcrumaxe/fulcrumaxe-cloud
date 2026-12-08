import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appCatalogCode } from '../src/appCatalog.js';
import { InvalidFilesError, PgBundleStore, assertValidFilePaths, storeBundle } from '../src/appBlobs.js';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** Forge workspace apps FA-02 (migration 1162): the content store, its shape and who can reach it. */

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');
const manifest = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'dist/index.html', scopes: ['engine:timeline:read'] };
const bundle = (js = 'console.log(1)') => [
  { path: 'dist/index.html', bytes: enc('<html></html>') },
  { path: 'dist/app.js', bytes: enc(js) },
];

describe('app blobs [pg]', () => {
  let pool: Pool;
  let admin: PoolClient;
  let store: PgBundleStore;
  const accounts: string[] = [];
  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [id]);
    accounts.push(id);
    return id;
  };
  const acting = (account: string) => admin.query(`SELECT set_config('app.account_id', $1, false)`, [account]);
  let A = '';
  let B = '';
  const count = async (sql: string, args: unknown[] = []): Promise<number> => Number((await admin.query<{ n: string }>(sql, args)).rows[0]!.n);
  const blobCount = (hashes: string[]) => count(`SELECT count(*) AS n FROM app_blobs WHERE sha256 = ANY($1)`, [hashes]);

  const as = async <T>(role: string, fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      return await fn(admin);
    } finally {
      await admin.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    admin = await pool.connect();
    store = new PgBundleStore(admin);
    A = await newAccount();
    B = await newAccount();
    await acting(A);
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]);
    admin.release();
    await pool.end();
  });

  it('FA-02.1 putting the same bytes twice stores one row and returns the same sha256', async () => {
    const bytes = enc(`same bytes ${randomUUID()}`);
    const a = await store.put(bytes, 'text/plain; charset=utf-8');
    const b = await store.put(bytes, 'text/javascript; charset=utf-8');
    expect(a.sha256).toBe(sha(bytes));
    expect(b.sha256).toBe(a.sha256);
    expect([a.created, b.created]).toEqual([true, false]);
    expect(await blobCount([a.sha256])).toBe(1);
    expect(await store.has(a.sha256)).toBe(true);
    expect(await store.has(sha('never stored'))).toBe(false);
  });

  it('FA-02.2 a refused bundle stores nothing: no blob and no listing', async () => {
    const holder = randomUUID();
    const marker = enc(`refused ${randomUUID()}`);
    const before = await count(`SELECT count(*) AS n FROM app_blobs`);
    const bad = [...bundle(), { path: '../escape.js', bytes: marker }];
    const r = await storeBundle(pool, A, holder, manifest, bad);
    expect(r).toMatchObject({ ok: false, code: 'path_traversal' });
    const big = await storeBundle(pool, A, holder, manifest, [...bundle(), { path: 'dist/big.bin', bytes: new Uint8Array(2 * 1024 * 1024 + 1) }]);
    expect(big).toMatchObject({ ok: false, code: 'bundle_file_too_large' });
    expect(await storeBundle(pool, A, holder, { ...manifest, unexpected: true }, bundle())).toMatchObject({ ok: false, code: 'manifest_unknown_field' });
    expect(await count(`SELECT count(*) AS n FROM app_blobs`)).toBe(before);
    expect(await count(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [holder])).toBe(0);
  });

  it('a bundle that passes is stored with its listing, and a failure half way leaves nothing', async () => {
    const holder = randomUUID();
    const js = `ok ${randomUUID()}`;
    const r = await storeBundle(pool, A, holder, manifest, bundle(js));
    expect(r.ok).toBe(true);
    // The type comes from the listing row; the blob's own first-writer type is never returned.
    const got = await store.read(holder, 'dist/app.js');
    expect(got?.contentType).toBe('text/javascript; charset=utf-8');
    expect(Buffer.from(got!.bytes).toString()).toBe(js);
    expect(await store.read(holder, 'dist/none.js')).toBeNull();
    expect(await count(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [holder])).toBe(2);
    expect(await store.has(sha(js))).toBe(true);
    // A holder is listed once: the second call fails in its transaction and its new blob goes with it.
    const fresh = `second ${randomUUID()}`;
    await expect(storeBundle(pool, A, holder, manifest, bundle(fresh))).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    expect(await store.has(sha(fresh))).toBe(false);
    await store.unlink(holder);
    await store.deleteUnreferenced([sha(js)]);
  });

  describe('FU-629: a duplicate or malformed path is the named invalid_files, never a constraint violation', () => {
    const listed = (holder: string) => count(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [holder]);
    const put = async () => {
      const text = `fu629 ${randomUUID()}`;
      await store.put(enc(text), 'text/plain; charset=utf-8');
      return sha(text);
    };

    it('a duplicate path is refused before the SQL and writes no rows', async () => {
      const holder = randomUUID();
      const h = await put();
      const files = [
        { path: 'a.txt', sha256: h, contentType: 'text/plain; charset=utf-8' },
        { path: 'a.txt', sha256: h, contentType: 'text/plain; charset=utf-8' },
      ];
      const err = await store.link(holder, files).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidFilesError);
      expect(appCatalogCode(err)).toBe('invalid_files');
      expect(await listed(holder)).toBe(0);
    });

    it.each(['../x', '/abs', 'a//b', 'a/', 'a/./b', '.', '..', 'sp ace', 'ü.txt', '', 'a'.repeat(201)])('the malformed path %j is refused before the SQL and writes no rows', async (path) => {
      const holder = randomUUID();
      const h = await put();
      const err = await store.link(holder, [{ path: 'ok.txt', sha256: h, contentType: 'text/plain; charset=utf-8' }, { path, sha256: h, contentType: 'text/plain; charset=utf-8' }]).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidFilesError);
      expect(appCatalogCode(err)).toBe('invalid_files');
      expect(await listed(holder)).toBe(0);
    });

    it('the pre-check accepts every path the database accepts', () => {
      expect(() => assertValidFilePaths(['a', 'dist/app.js', 'a/b/c.d-e_f@1+2~3', '.hidden', 'a/..b', 'a'.repeat(200)].map((path) => ({ path })))).not.toThrow();
    });

    it('backstop: the same refusals raised by the database itself are named too', async () => {
      const holder = randomUUID();
      const h = await put();
      const raw = (files: unknown) => admin.query(`SELECT app_blob_link($1::uuid, $2::jsonb)`, [holder, JSON.stringify(files)]).then(() => null, (e: unknown) => e);
      const f = { path: 'a.txt', sha256: h, content_type: 'text/plain; charset=utf-8' };
      expect(appCatalogCode(await raw([f, f]))).toBe('invalid_files');
      expect(appCatalogCode(await raw([{ ...f, path: '../x' }]))).toBe('invalid_files');
      expect(await listed(holder)).toBe(0);
      // A listed holder stays the unique violation it is, not a file-list refusal.
      expect(await raw([f])).toBeNull();
      expect(appCatalogCode(await raw([f]))).toBeNull();
      await store.unlink(holder);
    });
  });

  it('the database checks the hash and the size itself', async () => {
    await expect(admin.query(`SELECT app_blob_put($1, 'text/plain', $2)`, [sha('other'), Buffer.from('bytes')])).rejects.toMatchObject({ message: expect.stringContaining('do not match') });
    const big = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
    await expect(admin.query(`SELECT app_blob_put($1, 'application/octet-stream', $2)`, [sha(big), big])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
  });

  it('FA-02.4 deleting unreferenced blobs keeps the ones another version still lists', async () => {
    const v1 = randomUUID();
    const v2 = randomUUID();
    const shared = `shared ${randomUUID()}`;
    const only1 = `only one ${randomUUID()}`;
    const only2 = `only two ${randomUUID()}`;
    const loose = `never listed ${randomUUID()}`;
    for (const [holder, own] of [[v1, only1], [v2, only2]] as const) {
      const r = await storeBundle(pool, A, holder, manifest, [
        { path: 'dist/index.html', bytes: enc(shared) },
        { path: 'dist/app.js', bytes: enc(own) },
      ]);
      expect(r.ok).toBe(true);
    }
    await store.put(enc(loose), 'text/plain; charset=utf-8');
    const all = [shared, only1, only2, loose].map(sha);

    // A blob someone lists is refused by the table itself, whatever the caller does.
    await expect(admin.query(`DELETE FROM app_blobs WHERE sha256 = $1`, [sha(shared)])).rejects.toMatchObject({ code: '23001' }); // restrict_violation
    expect(await store.deleteUnreferenced(all)).toBe(1); // only the loose one
    expect(await blobCount(all)).toBe(3);

    await store.unlink(v1);
    expect(await store.deleteUnreferenced(all)).toBe(1); // only1 goes; shared stays for v2
    expect(await store.has(sha(only1))).toBe(false);
    expect(await store.has(sha(shared))).toBe(true);

    await store.unlink(v2);
    expect(await store.deleteUnreferenced(all)).toBe(2);
    expect(await blobCount(all)).toBe(0);
  });

  it('linking a blob that was never stored is refused', async () => {
    await expect(store.link(randomUUID(), [{ path: 'dist/a.js', sha256: sha('absent'), contentType: 'text/javascript; charset=utf-8' }])).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
  });

  it('a holder is written once: a second link with another path is refused and the list is unchanged', async () => {
    const holder = randomUUID();
    const x = `once ${randomUUID()}`;
    expect((await storeBundle(pool, A, holder, manifest, bundle(x))).ok).toBe(true);
    const extra = await store.put(enc(`extra ${randomUUID()}`), 'text/plain; charset=utf-8');
    await expect(store.link(holder, [{ path: 'dist/extra.txt', sha256: extra.sha256, contentType: 'text/plain; charset=utf-8' }])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    expect(await count(`SELECT count(*) AS n FROM app_blob_refs WHERE holder = $1`, [holder])).toBe(2);
    await store.unlink(holder);
    await store.deleteUnreferenced([extra.sha256, sha(x)]);
  });

  it("an account cannot link, unlink or read another account's holder, and an unset account is refused", async () => {
    const holder = randomUUID();
    const js = `owned ${randomUUID()}`;
    expect((await storeBundle(pool, A, holder, manifest, bundle(js))).ok).toBe(true);
    await acting(B);
    try {
      expect(await store.read(holder, 'dist/app.js')).toBeNull();
      expect(await store.unlink(holder)).toBe(0);
      expect(await store.deleteUnreferenced([sha(js)])).toBe(0);
      await expect(store.link(holder, [{ path: 'dist/evil.js', sha256: sha(js), contentType: 'text/javascript; charset=utf-8' }])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
      await admin.query(`SELECT set_config('app.account_id', '', false)`);
      for (const q of [`SELECT app_blob_unlink('${holder}')`, `SELECT app_blob_read('${holder}', 'dist/app.js')`, `SELECT app_blob_link('${randomUUID()}', '[]')`])
        await expect(admin.query(q)).rejects.toMatchObject({ code: '22023' });
    } finally {
      await acting(A);
    }
    expect(await store.has(sha(js))).toBe(true);
    expect((await store.read(holder, 'dist/app.js'))?.size).toBe(js.length);
    await store.unlink(holder);
    await store.deleteUnreferenced([sha(js)]);
  });

  it('the listing rows refuse an unsafe path or a header-injecting type', async () => {
    const f = await store.put(enc(`rows ${randomUUID()}`), 'text/plain; charset=utf-8');
    for (const path of ['../x', '/x', 'a\\b', 'a/./b', 'a//b', 'a\u0001b', 'a/', 'é'])
      // Straight to the database function: the constraint itself, which the helper's own pre-check (FU-629) would otherwise answer first.
      await expect(admin.query(`SELECT app_blob_link($1::uuid, $2::jsonb)`, [randomUUID(), JSON.stringify([{ path, sha256: f.sha256, content_type: 'text/plain' }])]), path).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    for (const contentType of ['text/plain\r\nX: y', 'text/plain\n', 'nope', 'text/html; charset=utf-8; x=1'])
      await expect(store.link(randomUUID(), [{ path: 'a.txt', sha256: f.sha256, contentType }]), contentType).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await store.deleteUnreferenced([f.sha256]);
  });

  describe('who can reach it', () => {
    it('app_user and platform_ops use the functions and cannot touch either table', async () => {
      const bytes = enc(`tenant ${randomUUID()}`);
      for (const role of ['app_user', 'platform_ops']) {
        await as(role, async (c) => {
          const put = await c.query(`SELECT app_blob_put($1, 'text/plain; charset=utf-8', $2) AS created`, [sha(bytes), Buffer.from(bytes)]);
          expect(put.rows[0].created).toBe(true);
          expect((await c.query(`SELECT app_blob_has($1) AS has`, [sha(bytes)])).rows[0].has).toBe(true);
          expect((await c.query(`SELECT 1 FROM app_blob_has($1) h WHERE h`, [sha(bytes)])).rows).toHaveLength(1);
        });
        for (const sql of [
          `SELECT * FROM app_blobs`,
          `SELECT sha256 FROM app_blob_refs`,
          `INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ('${'0'.repeat(64)}', 0, 'text/plain', ''::bytea)`,
          `DELETE FROM app_blobs`,
          `DELETE FROM app_blob_refs`,
        ]) {
          await as(role, async (c) => {
            await expect(c.query(sql)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
          });
        }
      }
    });

    it('other roles cannot run the functions, and the functions are definer-owned with a pinned search path', async () => {
      await as('ops_console', async (c) => {
        await expect(c.query(`SELECT app_blob_has($1)`, [sha('x')])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      });
      const { rows } = await admin.query<{ proname: string; owner: string; prosecdef: boolean; proconfig: string[] }>(
        `SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig FROM pg_proc WHERE proname LIKE 'app\\_blob\\_%' ORDER BY proname`,
      );
      expect(rows.map((r) => r.proname)).toEqual(['app_blob_has', 'app_blob_link', 'app_blob_put', 'app_blob_read', 'app_blob_sweep', 'app_blob_unlink']);
      for (const r of rows) {
        expect(r.owner).toBe('app_blob_definer');
        expect(r.prosecdef).toBe(true);
        expect(r.proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
      }
    });

    it('both tables have forced row security and no policy for anyone but the definer', async () => {
      const { rows } = await admin.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('app_blobs', 'app_blob_refs')`,
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) expect([r.relrowsecurity, r.relforcerowsecurity]).toEqual([true, true]);
      const pol = await admin.query<{ roles: string[] }>(`SELECT polroles::regrole[]::text[] AS roles FROM pg_policy WHERE polrelid IN ('app_blobs'::regclass, 'app_blob_refs'::regclass) AND polname NOT LIKE 'account\\_purge\\_%'`); // the two purge policies of 1185 (account_purger) are pinned in account-purge-inventory.pg.test.ts
      // 1170 (FA-11a) lets app_backend_definer read the size of a blob (column grant on sha256 and size only), through its own policy on app_blobs.
      expect(pol.rows.map((p) => p.roles).flat().sort()).toEqual(['app_backend_definer', 'app_blob_definer', 'app_blob_definer']);
    });
  });
});
