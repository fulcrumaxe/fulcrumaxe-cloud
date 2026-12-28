import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { accountDeps } from '../src/routes/account.js';
import { exportChunks } from '../src/account/export.js';
import { ALLOWED_DIGEST_COLUMNS, EXPORT_MANIFEST, FORBIDDEN_COLUMN, isForbiddenColumn, outputName } from '../src/account/manifest.js';
import { APP_EXCLUDED_REASONS, EXCLUDED_TABLES } from './helpers/excludedTables.js';
import { generateToken, displayHint } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { seedAccountWithMember } from './helpers/seed.js';

interface Who { accountId: string; userId: string }

/** PH-3.13 H6a: `POST /api/v1/account/export` through the real dispatcher against real Postgres, with the manifest's coverage and secret-column guards. */
describe('PH-3.13 H6a: account export', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    accountDeps.getPlatformOpsPool = () => platformOpsPool;
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function exportAs(who: Who | string, signedInMsAgo = 0): Promise<Response> {
    const h = new Headers();
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who, process.env, { now: () => Date.now() - signedInMsAgo })}`);
    return handleApiRequest(new Request('http://localhost/api/v1/account/export', { method: 'POST', headers: h }), appUserPool, platformOpsPool, ROUTES);
  }
  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
  const exportAudits = async (accountId: string) =>
    (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'account.export'`, [accountId])).rows as { actor: string; payload: Record<string, unknown> }[];

  /** One of each table the export reads, with a marker in every text column that must reach (or never reach) the file. */
  async function seedData(who: Who, tag: string): Promise<void> {
    const inst = (await admin.query(`INSERT INTO installations (account_id, gh_installation_id, app_kind) VALUES ($1, $2, 'team') RETURNING id`, [who.accountId, Math.floor(Math.random() * 1e9)])).rows[0].id;
    await admin.query(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, 77, $3, 'acme', $4)`, [who.accountId, inst, `product-${tag}`, `repo-${tag}`]);
    await admin.query(
      `INSERT INTO model_connections (account_id, provider, key_ciphertext, key_nonce, wrapped_dek, kek_version, key_fingerprint) VALUES ($1, 'anthropic', $2, $3, $4, 1, $5)`,
      [who.accountId, Buffer.from(`CIPHER-${tag}`), Buffer.from('NONCE'), Buffer.from(`WRAPPED-${tag}`), `FINGERPRINT-${tag}`],
    );
    await admin.query(`INSERT INTO invitations (account_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, 'member', $3, $4, now() + interval '1 day')`, [who.accountId, `invitee-${tag}@example.test`, `HASH-${tag}`, who.userId]);
    await admin.query(`INSERT INTO memory_entries (account_id, scope, kind, body, why, author_kind, created_by, content_sha256) VALUES ($1, 'account', 'fact', $2, 'because', 'person', $3, encode(sha256(convert_to($2, 'UTF8')), 'hex'))`, [who.accountId, `memory-${tag}`, who.userId]);
    await admin.query(`INSERT INTO project_drafts (account_id, repo_id, source, prd_md, roadmap, status) VALUES ($1, (SELECT id FROM repos WHERE account_id = $1), 'interview', $2, '[]'::jsonb, 'draft')`, [who.accountId, `prd-${tag}`]);
    // A closed item with the reason the person gave.
    const item = (await admin.query(`INSERT INTO work_items (account_id, repo_id, kind, provenance) VALUES ($1, (SELECT id FROM repos WHERE account_id = $1), 'feature', 'internal') RETURNING id`, [who.accountId])).rows[0].id;
    const closed = (await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'triaged', 'closed', now(), 'control_plane', 'close') RETURNING id`, [who.accountId, item])).rows[0].id;
    await admin.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, $5)`, [closed, who.accountId, item, `closing-reason-${tag}`, who.userId]);
    const app = (await admin.query(`INSERT INTO apps (account_id, name, created_by) VALUES ($1, $2, $3) RETURNING id`, [who.accountId, `app-${tag}`, who.userId])).rows[0].id;
    const ver = (await admin.query(
      `INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_by, decided_at) VALUES ($1, $2, $3, '1.0.0', $4::jsonb, $5, $6::jsonb, 'approved', $7, now()) RETURNING id`,
      [randomUUID(), who.accountId, app, JSON.stringify({ manifest_version: 1, name: `app-${tag}`, version: '1.0.0', entry: 'index.html', scopes: [] }), createHash('sha256').update(`bundle-${tag}`).digest('hex'), JSON.stringify([{ path: 'index.html', sha256: createHash('sha256').update(tag).digest('hex'), size: 4 }]), who.userId],
    )).rows[0].id;
    await admin.query(`INSERT INTO app_installs (account_id, app_id, version_id, installed_by) VALUES ($1, $2, $3, $4)`, [who.accountId, app, ver, who.userId]);
    // The marketplace records (migration 1217): the check report is machine output and carries a marker that must never reach the file.
    const listing = (await admin.query(`INSERT INTO app_listings (account_id, app_id, name, backend_kind) VALUES ($1, $2, $3, 'none') RETURNING id`, [who.accountId, app, `listing-${tag}`])).rows[0].id;
    await admin.query(`INSERT INTO publisher_terms_acceptances (account_id, terms_version, accepted_by) VALUES ($1, $2, $3)`, [who.accountId, `terms-${tag}`, who.userId]);
    await admin.query(
      `INSERT INTO app_submissions (account_id, listing_id, version_id, bundle_sha256, terms_version, publisher_domains, check_report, submitted_by) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [who.accountId, listing, ver, createHash('sha256').update(`bundle-${tag}`).digest('hex'), `terms-${tag}`, [`${tag}.example.org`], JSON.stringify({ marker: `CHECKREPORT-${tag}` }), who.userId],
    );
    await admin.query(`INSERT INTO app_install_secrets (install_id, account_id, name, sealed) SELECT id, account_id, 'API_KEY', $2 FROM app_installs WHERE app_id = $1`, [app, Buffer.from(`SEALED-${tag}`)]);
    await admin.query(`UPDATE users SET github_login = $2 WHERE id = $1`, [who.userId, `login-${tag}`]);
  }

  it('the manifest is complete: every table with an account_id column is listed or excluded, and nothing stale or secret-shaped is in either', async () => {
    const { rows } = await admin.query<{ t: string }>(
      `SELECT DISTINCT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables x ON x.table_name = c.table_name AND x.table_schema = c.table_schema AND x.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND (c.column_name = 'account_id' OR c.table_name IN ('accounts', 'users'))`,
    );
    const real = new Set(rows.map((r) => r.t));
    // The audit trail entry has no table of its own in the manifest: it is read through the tenant read function.
    const listed = new Set([...EXPORT_MANIFEST.filter((e) => !e.audit).map((e) => e.table), 'audit_log']);
    const excluded = new Set(EXCLUDED_TABLES);
    expect([...real].filter((t) => !listed.has(t) && !excluded.has(t)), 'unclassified tables').toEqual([]);
    expect([...excluded].filter((t) => !real.has(t)), 'excluded names that no longer exist').toEqual([]);
    expect([...excluded].filter((t) => listed.has(t)), 'in both lists').toEqual([]);
    expect(EXPORT_MANIFEST.flatMap((e) => e.columns.map(outputName).filter((c) => isForbiddenColumn(e.key, c)).map((c) => `${e.key}.${c}`))).toEqual([]);
    // The digest allowlist is exactly the named column, FORBIDDEN_COLUMN itself still catches it, and the same name under another entry is refused.
    expect([...ALLOWED_DIGEST_COLUMNS]).toEqual(['app_versions.bundle_sha256']);
    expect('bundle_sha256').toMatch(FORBIDDEN_COLUMN);
    expect(isForbiddenColumn('apps', 'bundle_sha256')).toBe(true);
    expect(isForbiddenColumn('app_versions', 'bundle_sha256')).toBe(false);
    expect(Object.keys(APP_EXCLUDED_REASONS).sort()).toEqual(['app_audit', 'app_backends', 'app_blob_refs', 'app_bridge_calls', 'app_install_secrets', 'app_model_limits']);
    for (const t of Object.keys(APP_EXCLUDED_REASONS)) expect(excluded.has(t), t).toBe(true);
    // Entries read through a function name a function call, never a bare table.
    for (const e of EXPORT_MANIFEST.filter((x) => x.viaFunction)) expect(e.from, e.key).toMatch(/^app_export_[a-z_]+\(\)$/);
    expect(new Set(EXPORT_MANIFEST.map((e) => e.key)).size).toBe(EXPORT_MANIFEST.length);
  });

  it('no listed column is binary (bytea), judged by the real column types, and the name rule catches the sealed, ct, sha256, fingerprint and user-code shapes', async () => {
    const BYTEA_OID = 17;
    for (const e of EXPORT_MANIFEST.filter((x) => !x.audit)) {
      const res = await admin.query(`SELECT ${e.columns.join(', ')} FROM ${e.from} LIMIT 0`);
      expect(res.fields.filter((f) => f.dataTypeID === BYTEA_OID).map((f) => `${e.key}.${f.name}`), e.key).toEqual([]);
    }
    for (const name of ['key_sealed', 'token_ct', 'body_sha256', 'rules_sha256', 'key_fingerprint', 'user_code', 'wrapped_dek', 'invitee_email']) expect(name).toMatch(FORBIDDEN_COLUMN);
    for (const name of ['body', 'title', 'created_at', 'decided_by_user_id', 'scope']) expect(name).not.toMatch(FORBIDDEN_COLUMN);
  });

  it('an owner downloads their data: every manifest table answers, the file is no-store, and it carries nothing secret or of another account', async () => {
    const a = await seedAccountWithMember(admin, { role: 'owner' });
    const b = await seedAccountWithMember(admin, { role: 'owner' });
    await seedData(a, 'alpha');
    await seedData(b, 'bravo');
    for (const w of [a, b]) await admin.query(`INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, $2, 'account.paused', '{}'::jsonb)`, [w.accountId, w.userId]);
    const res = await exportAs(a);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const text = await res.text();
    const file = JSON.parse(text) as { format_version: number; account_id: string; tables: Record<string, Record<string, unknown>[]> };
    expect(file.format_version).toBe(1);
    expect(file.account_id).toBe(a.accountId);
    expect(Object.keys(file.tables)).toEqual(EXPORT_MANIFEST.map((e) => e.key));
    expect(file.tables.repos).toMatchObject([{ gh_owner: 'acme', gh_name: 'repo-alpha', product: 'product-alpha' }]);
    expect(file.tables.members).toEqual([expect.objectContaining({ user_id: a.userId, github_login: 'login-alpha', role: 'owner' })]);
    expect(file.tables.model_connections).toMatchObject([{ provider: 'anthropic', status: 'unvalidated' }]);
    expect(file.tables.audit_trail!.map((r) => r.action)).toContain('account.paused');
    expect(file.tables.audit_trail!.every((r) => r.actor === a.userId)).toBe(true);
    expect(file.tables.accounts).toHaveLength(1);
    expect(file.tables.memory_entries).toMatchObject([{ body: 'memory-alpha', why: 'because' }]);
    expect(file.tables.project_drafts).toMatchObject([{ prd_md: 'prd-alpha' }]);
    // The person's own words about why they closed an item are theirs to take along.
    expect(file.tables.work_item_closings).toMatchObject([{ reason: 'closing-reason-alpha', closed_by: a.userId }]);
    expect(Object.keys(file.tables.work_item_closings![0]!).sort()).toEqual(['closed_at', 'closed_by', 'reason', 'transition_id', 'work_item_id']);
    for (const needle of ['CIPHER', 'NONCE', 'WRAPPED', 'FINGERPRINT', 'invitee-', 'HASH-', 'example.test', 'bravo', b.accountId, b.userId]) expect(text, needle).not.toContain(needle);
    for (const [tableKey, tableRows] of Object.entries(file.tables)) for (const row of tableRows) for (const k of Object.keys(row)) expect(isForbiddenColumn(tableKey, k), `${tableKey}.${k}`).toBe(false);
    // A's own app records are there, B's are not, and no sealed secret or file hash of either leaks.
    expect(file.tables.apps).toMatchObject([{ name: 'app-alpha', created_by: a.userId }]);
    expect(file.tables.app_versions).toMatchObject([{ app_id: file.tables.apps![0]!.id, version: '1.0.0', status: 'approved', manifest: { name: 'app-alpha' }, bundle_sha256: createHash('sha256').update('bundle-alpha').digest('hex') }]);
    expect(file.tables.app_installs).toMatchObject([{ app_id: file.tables.apps![0]!.id, version_id: file.tables.app_versions![0]!.id, installed_by: a.userId }]);
    // A's marketplace records are there (the submission, its terms acceptance and its listing), without the check report, and none of B's.
    expect(file.tables.app_listings).toMatchObject([{ app_id: file.tables.apps![0]!.id, name: 'listing-alpha', backend_kind: 'none' }]);
    expect(file.tables.publisher_terms_acceptances).toMatchObject([{ terms_version: 'terms-alpha', accepted_by: a.userId }]);
    expect(file.tables.app_submissions).toMatchObject([{ listing_id: file.tables.app_listings![0]!.id, version_id: file.tables.app_versions![0]!.id, state: 'pending', terms_version: 'terms-alpha', publisher_domains: ['alpha.example.org'], submitted_by: a.userId }]);
    for (const row of file.tables.app_submissions!) expect(Object.keys(row)).not.toContain('check_report');
    for (const needle of ['CHECKREPORT', 'listing-bravo', 'terms-bravo', 'bravo.example.org']) expect(text, needle).not.toContain(needle);
    for (const needle of ['SEALED', 'app-bravo', createHash('sha256').update('bundle-bravo').digest('hex')]) expect(text, needle).not.toContain(needle);
  });

  it('writes one account.export audit row naming the actor, with no data in it, and the next request inside 10 minutes is 429 with Retry-After and no second row', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    expect((await exportAs(o)).status).toBe(200);
    const rows = await exportAudits(o.accountId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(o.userId);
    expect(Object.keys(rows[0]!.payload).sort()).toEqual(['estimated_bytes', 'format_version']);
    const again = await exportAs(o);
    expect(again.status).toBe(429);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await code(again)).toBe('rate_limited');
    expect(await exportAudits(o.accountId)).toHaveLength(1);
  });

  it('allows 5 a day: four earlier exports leave room for one, five refuse the next with the wait that frees the oldest', async () => {
    const seedOld = (accountId: string, userId: string, n: number) =>
      admin.query(
        `INSERT INTO audit_log (account_id, actor, action, payload, created_at) SELECT $1, $2, 'account.export', '{}'::jsonb, now() - interval '2 hours' - n * interval '1 minute' FROM generate_series(1, $3) n`,
        [accountId, userId, n],
      );
    const four = await seedAccountWithMember(admin, { role: 'owner' });
    await seedOld(four.accountId, four.userId, 4);
    expect((await exportAs(four)).status).toBe(200);
    const five = await seedAccountWithMember(admin, { role: 'owner' });
    await seedOld(five.accountId, five.userId, 5);
    const refused = await exportAs(five);
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(86_400 - 2 * 3600 - 6 * 60 - 5);
    expect(wait).toBeLessThanOrEqual(86_400 - 2 * 3600);
    expect(await exportAudits(five.accountId)).toHaveLength(5);
  });

  it('two admins of one account exporting at the same time: exactly one succeeds, the other is 429, and one audit row is written', async () => {
    const first = await seedAccountWithMember(admin, { role: 'owner' });
    const secondUser = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [secondUser, `${secondUser}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [first.accountId, secondUser]);
    const results = await Promise.all([exportAs(first), exportAs({ accountId: first.accountId, userId: secondUser })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    await Promise.all(results.map((r) => r.text()));
    expect(await exportAudits(first.accountId)).toHaveLength(1);
  });

  it('refuses a member (insufficient_role), a token (session_required) and an old sign-in (reauth_required), and none of them is counted', async () => {
    const m = await seedAccountWithMember(admin, { role: 'member' });
    const res = await exportAs(m);
    expect(res.status).toBe(403);
    expect(await code(res)).toBe('insufficient_role');

    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(plaintext), displayHint: displayHint(plaintext), scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    const viaToken = await exportAs(plaintext);
    expect(viaToken.status).toBe(403);
    expect(await code(viaToken)).toBe('session_required');

    const stale = await exportAs(o, 16 * 60 * 1000);
    expect(stale.status).toBe(403);
    expect(await code(stale)).toBe('reauth_required');
    for (const who of [m, o]) expect(await exportAudits(who.accountId)).toHaveLength(0);
    // Signing in again (a fresh session) works.
    expect((await exportAs(o)).status).toBe(200);
  });

  it('is refused one at a time per person while an earlier download is still being read', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const first = await exportAs(o);
    expect(first.status).toBe(200);
    // The body has not been read yet, so the first is still in flight; the 10-minute rule and the in-flight guard both refuse a second.
    expect((await exportAs(o)).status).toBe(429);
    await first.text();
  });

  it('a file over the cap is refused before anything is counted, and a stream that passes the cap mid-way is cut with export_too_large', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    await seedData(o, 'big');
    const chunks: string[] = [];
    await expect(
      (async () => {
        for await (const c of exportChunks(appUserPool, o.accountId, o.userId, new Date(), 200)) chunks.push(c);
      })(),
    ).rejects.toMatchObject({ code: 'export_too_large', status: 413 });
    expect(chunks.join('')).not.toMatch(/\}\}$/);
    expect(await exportAudits(o.accountId)).toHaveLength(0);
  });

  it('the five account-undo actions are on the audit allowlist and an unknown one still is not', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const call = (action: string) => platformOpsPool.query(`SELECT audit_write_account_action($1, $2, $3, '{}'::jsonb)`, [o.accountId, o.userId, action]);
    for (const a of ['account.export', 'account.disconnect_all', 'account.delete_requested', 'account.delete_cancelled', 'account.purged']) await call(a);
    for (const a of ['account.paused', 'billing.portal_opened']) await call(a);
    await expect(call('account.deleted')).rejects.toMatchObject({ code: '22023' });
  });
});
