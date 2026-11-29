import { withTenant } from '@fx/db/src/withTenant.js';
import { ForbiddenError } from '@fx/core/src/tenancy/errors.js';
import type { InterviewCtx } from './types.js';

const pgCode = (e: unknown): string | undefined => (e as { code?: string }).code;
type Ctx = Pick<InterviewCtx, 'pool' | 'principal'>;

/** Whether a plain member of the caller's account may start an interview. Off until an owner or admin turns it on; owners and admins always may. */
export async function getMembersMayStart(ctx: Ctx): Promise<boolean> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    try {
      return (await client.query<{ v: boolean }>('SELECT interview_member_start_allowed() AS v')).rows[0]!.v;
    } catch (e) {
      if (pgCode(e) === '42501') throw new ForbiddenError('interview: not a member of this account');
      throw e;
    }
  });
}

/** Turns the members' switch on or off. Owner or admin only (the database checks, and writes one audit row for a real change); anyone else gets ForbiddenError. */
export async function setMembersMayStart(ctx: Ctx, enabled: boolean): Promise<{ previous: boolean; changed: boolean }> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    try {
      const r = (await client.query<{ previous: boolean; changed: boolean }>('SELECT * FROM interview_member_start_set($1)', [enabled])).rows[0]!;
      return { previous: r.previous, changed: r.changed };
    } catch (e) {
      if (pgCode(e) === '42501') throw new ForbiddenError('interview: only an owner or admin can change this');
      throw e;
    }
  });
}
