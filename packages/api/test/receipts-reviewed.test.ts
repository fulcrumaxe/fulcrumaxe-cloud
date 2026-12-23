import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { delegationToken } from './helpers/delegationFixture.js';

/**
 * [pg] D#7 part 1 of 2: `POST /api/v1/receipts/{id}/reviewed` and the three fields it adds to the receipt list, called through the real
 * `handleApiRequest` against real Postgres (RLS, the definer, `member_visible`). Reviewing has no owner-or-admin gate -- any active
 * member, unlike a reversal.
 */
interface Identity { accountId: string; userId: string }
interface ErrorBody { error: { code: string; message: string } }
interface ReviewedDto { reviewed_at: string; reviewed_by_name: string }
interface ReceiptDto { id: string; class: number; reviewed_at: string | null; reviewed_by_name: string | null; can_review: boolean }

describe('D#7 part 1 of 2: POST /api/v1/receipts/{id}/reviewed', () => {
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
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  async function call(identity: Identity, method: string, urlPath: string, bearer?: string): Promise<Response> {
    const headers = new Headers();
    if (bearer) headers.set('authorization', `Bearer ${bearer}`);
    else headers.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    return handleApiRequest(new Request(`http://localhost/api/v1${urlPath}`, { method, headers }), appUserPool, platformOpsPool, ROUTES);
  }
  const mark = (who: Identity, id: string, bearer?: string) => call(who, 'POST', `/receipts/${id}/reviewed`, bearer);
  const list = (who: Identity, itemId: string, bearer?: string) => call(who, 'GET', `/work-items/${itemId}/receipts`, bearer);
  const errOf = async (res: Response): Promise<ErrorBody> => (await res.json()) as ErrorBody;

  async function addMember(accountId: string, role: 'admin' | 'member' = 'member', name?: string): Promise<Identity> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [userId, `${userId}@example.test`, name ?? null]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function fixture() {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, settings) VALUES ($1, $2, $3, 'team', 'acme', 'docs', '{}'::jsonb)`, [repoId, owner.accountId, Math.floor(Math.random() * 1e9)]);
    return { owner, repoId };
  }
  type Fx = Awaited<ReturnType<typeof fixture>>;
  async function item(f: Fx): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'in_progress', $4)`, [id, f.owner.accountId, f.repoId, Math.floor(Math.random() * 1e9)]);
    return id;
  }
  async function receipt(f: Fx, itemId: string | null, cls = 'human_over_the_loop'): Promise<string> {
    const id = (await admin.query<{ id: string }>(
      `INSERT INTO decision_receipts (account_id, work_item_id, decision_type, class, chosen, rejected_alternative, actor) VALUES ($1, $2, 'start_work_small', $3, 'start', 'hold', 'policy') RETURNING id`,
      [f.owner.accountId, itemId, cls],
    )).rows[0]!.id;
    return id;
  }
  const readToken = async (who: Identity, scope = 'read'): Promise<string> => {
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: who.accountId, createdBy: who.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: [scope] as never, expiresAt: new Date(Date.now() + 86_400_000) });
    return plaintext;
  };

  it('200 with both fields, never null or empty, stamped with the reviewer', async () => {
    const f = await fixture();
    const w = await item(f);
    const rid = await receipt(f, w);
    const res = await mark(f.owner, rid);
    expect(res.status).toBe(200);
    const dto = (await res.json()) as ReviewedDto;
    expect(dto.reviewed_by_name).toBe('A team member'); // the seeded owner carries no name or github login
    expect(new Date(dto.reviewed_at).getTime()).not.toBeNaN();
    const row = (await admin.query(`SELECT reviewed_by FROM receipt_reviews WHERE receipt_id = $1`, [rid])).rows[0];
    expect(row.reviewed_by).toBe(f.owner.userId);
  });

  it('a name or login made only of blanks is never returned, by the press or by the list', async () => {
    const f = await fixture();
    const w = await item(f);
    const read = async (who: Identity, rid: string) => ((await (await list(who, w)).json()) as { receipts: ReceiptDto[] }).receipts.find((r) => r.id === rid)!.reviewed_by_name;
    for (const [name, login, want] of [['   ', null, 'A team member'], [' \t\n', '  ', 'A team member'], ['  ', 'ada-l', 'ada-l'], [' Ada ', null, 'Ada']] as const) {
      const who = await addMember(f.owner.accountId, 'member', name);
      if (login !== null) await admin.query(`UPDATE users SET github_login = $2 WHERE id = $1`, [who.userId, login]);
      const rid = await receipt(f, w);
      expect(((await (await mark(who, rid)).json()) as ReviewedDto).reviewed_by_name).toBe(want);
      expect(await read(f.owner, rid)).toBe(want);
    }
  });

  it('an idempotent second press, including by a second member, answers the first press and writes once', async () => {
    const f = await fixture();
    const w = await item(f);
    const rid = await receipt(f, w);
    const named = await addMember(f.owner.accountId, 'member', 'Ada');
    const first = (await (await mark(named, rid)).json()) as ReviewedDto;
    const again = (await (await mark(named, rid)).json()) as ReviewedDto;
    expect(again).toEqual(first);
    const other = await addMember(f.owner.accountId, 'member', 'Grace');
    const second = (await (await mark(other, rid)).json()) as ReviewedDto;
    expect(second).toEqual(first);
    expect(first.reviewed_by_name).toBe('Ada'); // the first presser's name, not the second's
    expect((await admin.query(`SELECT count(*)::int AS n FROM receipt_reviews WHERE receipt_id = $1`, [rid])).rows[0].n).toBe(1);
  });

  it('409 not_reviewable for class 3 and class 1', async () => {
    const f = await fixture();
    const w = await item(f);
    for (const cls of ['human_in_the_loop', 'automated_with_monitoring']) {
      const rid = await receipt(f, w, cls);
      const res = await mark(f.owner, rid);
      expect([res.status, (await errOf(res)).error.code], cls).toEqual([409, 'not_reviewable']);
    }
  });

  it("404 for another account's receipt, an unknown receipt and an id that is not a UUID", async () => {
    const f = await fixture();
    const other = await fixture();
    const w = await item(other);
    const theirs = await receipt(other, w);
    for (const id of [theirs, randomUUID(), 'not-a-uuid']) {
      const res = await mark(f.owner, id);
      expect([res.status, (await errOf(res)).error.code], id).toEqual([404, 'not_found']);
    }
    expect((await admin.query(`SELECT count(*)::int AS n FROM receipt_reviews WHERE receipt_id = $1`, [theirs])).rows[0].n).toBe(0);
  });

  it('403 session_required for a delegation token and for an ordinary token, whatever its scope', async () => {
    const f = await fixture();
    const w = await item(f);
    const rid = await receipt(f, w);
    const delegation = await delegationToken(appUserPool, f.owner, f.repoId);
    expect([(await mark(f.owner, rid, delegation)).status]).toEqual([403]);
    for (const scope of ['read', 'work_items:write', 'corrections:write']) {
      const token = await readToken(f.owner, scope);
      const res = await mark(f.owner, rid, token);
      expect([res.status, (await errOf(res)).error.code], scope).toEqual([403, 'session_required']);
    }
    expect((await admin.query(`SELECT count(*)::int AS n FROM receipt_reviews WHERE receipt_id = $1`, [rid])).rows[0].n).toBe(0);
  });

  describe('the receipt list', () => {
    it('shows reviewed_at, reviewed_by_name and can_review, with "a former member" once the reviewer is deleted, and total unchanged', async () => {
      const f = await fixture();
      const w = await item(f);
      const unreviewed = await receipt(f, w);
      const reviewed = await receipt(f, w);
      const gone = await addMember(f.owner.accountId, 'member', 'Temp');
      await mark(gone, reviewed);
      await admin.query(`DELETE FROM account_members WHERE user_id = $1`, [gone.userId]);
      await admin.query(`DELETE FROM users WHERE id = $1`, [gone.userId]);

      const res = await list(f.owner, w);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { receipts: ReceiptDto[]; total: number };
      expect(body.total).toBe(2);
      const byId = new Map(body.receipts.map((r) => [r.id, r]));
      expect(byId.get(unreviewed)).toMatchObject({ reviewed_at: null, reviewed_by_name: null, can_review: true });
      expect(byId.get(reviewed)).toMatchObject({ reviewed_by_name: 'a former member', can_review: false });
      expect(typeof byId.get(reviewed)!.reviewed_at).toBe('string');
    });

    it('reviewed_by_name is null for a delegation-token read even on a reviewed receipt', async () => {
      const f = await fixture();
      const w = await item(f);
      const rid = await receipt(f, w);
      await mark(f.owner, rid);
      const delegation = await delegationToken(appUserPool, f.owner, f.repoId);
      const body = (await (await list(f.owner, w, delegation)).json()) as { receipts: ReceiptDto[] };
      const row = body.receipts.find((r) => r.id === rid)!;
      expect(row.reviewed_at).not.toBeNull();
      expect(row.reviewed_by_name).toBeNull();
      expect(row.can_review).toBe(false);
    });

    it('can_review is false for a class 3 receipt, a reversal, and a receipt something else reverses', async () => {
      const f = await fixture();
      const w = await item(f);
      const cls3 = await receipt(f, w, 'human_in_the_loop');
      const original = await receipt(f, w);
      await admin.query(`INSERT INTO decision_receipts (account_id, work_item_id, decision_type, class, chosen, rejected_alternative, actor, reverses_receipt_id) VALUES ($1, $2, 'reversal_recorded', 'human_over_the_loop', 'reversed', 'reverse_refused', 'person', $3)`, [f.owner.accountId, w, original]);
      const body = (await (await list(f.owner, w)).json()) as { receipts: ReceiptDto[] };
      const byId = new Map(body.receipts.map((r) => [r.id, r]));
      expect(byId.get(cls3)!.can_review).toBe(false);
      expect(byId.get(original)!.can_review).toBe(false); // something reverses it
      const reversalRow = [...byId.values()].find((r) => r.id !== cls3 && r.id !== original)!;
      expect(reversalRow.can_review).toBe(false); // it is itself a reversal
    });
  });
});
