import { withTenant } from '@fx/db/src/withTenant.js';
import { ForbiddenError } from '@fx/core/src/tenancy/errors.js';
import { renderPrd, type Answers } from './renderPrd.js';
import { load } from './sessions.js';
import {
  FinishIncompleteError,
  InterviewSetupForbiddenError,
  InterviewValidationError,
  NotFoundError,
  SetupMovedError,
  SessionNotActiveError,
  StaleRevError,
  type AnswerDoc,
  type FinishManifest,
  type FinishManifestLookup,
  type InterviewCtx,
  type InterviewSession,
} from './types.js';

export type FinishCtx = Omit<InterviewCtx, 'manifests'> & { manifests: FinishManifestLookup };

/** The renderer keys answers by question id; a session keys them by section and then question. Only the manifest's own questions are carried over. */
export function answersForRender(manifest: FinishManifest, doc: AnswerDoc): Answers {
  const out: Answers = {};
  for (const s of manifest.sections) {
    for (const q of s.questions) {
      const a = doc[s.id]?.[q.id];
      if (a) out[q.id] = { status: a.status, text: a.text, source: a.source };
    }
  }
  return out;
}

/** The ids of the required sections that have no answered question yet. */
export function missingSections(manifest: FinishManifest, doc: AnswerDoc): string[] {
  return manifest.sections.filter((s) => s.required && !s.questions.some((q) => doc[s.id]?.[q.id]?.status === 'answered')).map((s) => s.id);
}

const pgCode = (e: unknown): string | undefined => (e as { code?: string }).code;

/**
 * Finishes the caller's own session: renders its PRD and hands it to the plan review as one draft (source interview). The PRD is rendered from the answers
 * read at `rev`, and the database re-checks that rev under the session's row lock in the same transaction as the draft insert, so a concurrent edit makes this
 * a StaleRevError and never a PRD that is out of date. A repeat finish returns the first draft and makes no other.
 */
export async function finishSession(ctx: FinishCtx, input: { sessionId: string; rev: number }): Promise<{ session: InterviewSession; draftId: string | null }> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const s = await load(client, ctx, input.sessionId, true);
    if (!s) throw new NotFoundError(`interview_sessions: no session ${input.sessionId}`);
    if (s.status === 'finished') return { session: s, draftId: s.projectDraftId };
    if (s.status !== 'active' && s.status !== 'capped') throw new SessionNotActiveError(s.status);
    if (s.rev !== input.rev) throw new StaleRevError(s.rev);
    const manifest = ctx.manifests(s.manifestId, s.manifestVersion);
    if (!manifest) throw new InterviewValidationError('unknown_manifest');
    const missing = missingSections(manifest, s.answers);
    if (missing.length > 0) throw new FinishIncompleteError(missing);
    const prd = renderPrd(manifest, answersForRender(manifest, s.answers));
    let r: { o_result: string; o_draft: string | null };
    try {
      r = (await client.query<{ o_result: string; o_draft: string | null }>('SELECT * FROM interview_session_finish($1, $2, $3)', [s.id, input.rev, prd])).rows[0]!;
    } catch (e) {
      if (pgCode(e) === 'IV403') throw new InterviewSetupForbiddenError();
      if (pgCode(e) === '42501') throw new ForbiddenError('interview: not a member of this account');
      throw e;
    }
    const after = (await load(client, ctx, s.id, true))!;
    if (r.o_result === 'ok') return { session: after, draftId: r.o_draft };
    if (r.o_result === 'stale_rev') throw new StaleRevError(after.rev);
    if (r.o_result === 'not_active') throw new SessionNotActiveError(after.status);
    if (r.o_result === 'setup_moved') throw new SetupMovedError();
    if (r.o_result === 'no_repo') throw new InterviewValidationError('no_repo');
    throw new NotFoundError(`interview_sessions: no session ${s.id}`);
  });
}
