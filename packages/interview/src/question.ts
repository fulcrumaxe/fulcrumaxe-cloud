import { withTenant } from '@fx/db/src/withTenant.js';
import { load } from './sessions.js';
import { missingSections, type FinishCtx } from './finish.js';
import { InterviewValidationError, NotFoundError, type SessionStatus } from './types.js';

export interface CurrentQuestion {
  sessionId: string;
  rev: number;
  status: SessionStatus;
  /** The first question, in the template's order, that has no answer, skip or not-sure yet; null when every one has one, and always for a finished or abandoned session. */
  question: { sectionId: string; heading: string; required: boolean; questionId: string; prompt: string; maxBytes: number; position: number; total: number } | null;
  /** Every required section has an answer: Finish would be accepted. */
  finishReady: boolean;
}

/**
 * The question the person is on, with the template's own words. This is the only place those words leave the service, so it reads the session as its OWN
 * (`mineOnly`): another member's session, even for an owner or admin who may read its answers, is a NotFoundError and no template text.
 */
export async function currentQuestion(ctx: FinishCtx, sessionId: string): Promise<CurrentQuestion> {
  const { accountId, userId } = ctx.principal;
  const s = await withTenant(ctx.pool, accountId, userId, (client) => load(client, ctx, sessionId, true));
  if (!s) throw new NotFoundError(`interview_sessions: no session ${sessionId}`);
  const manifest = ctx.manifests(s.manifestId, s.manifestVersion);
  if (!manifest) throw new InterviewValidationError('unknown_manifest');
  const live = s.status === 'active' || s.status === 'capped';
  const all = manifest.sections.flatMap((sec) => sec.questions.map((q) => ({ sec, q })));
  const at = live ? all.findIndex(({ sec, q }) => s.answers[sec.id]?.[q.id] === undefined) : -1;
  const hit = at < 0 ? null : all[at]!;
  return {
    sessionId: s.id,
    rev: s.rev,
    status: s.status,
    question: hit
      ? { sectionId: hit.sec.id, heading: hit.sec.heading, required: hit.sec.required, questionId: hit.q.id, prompt: hit.q.prompt, maxBytes: hit.q.max_bytes, position: at + 1, total: all.length }
      : null,
    finishReady: missingSections(manifest, s.answers).length === 0,
  };
}
