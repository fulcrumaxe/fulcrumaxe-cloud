import { withTenant } from '@fx/db/src/withTenant.js';
import { answersForRender, missingSections, type FinishCtx } from './finish.js';
import { renderPrd } from './renderPrd.js';
import { load } from './sessions.js';
import { InterviewValidationError, NotFoundError, type SessionStatus } from './types.js';

export interface PrdView {
  sessionId: string;
  rev: number;
  status: SessionStatus;
  /** The document as the finish would render it from the answers so far (the one renderer). */
  markdown: string;
  /** The template's own title, else the first section's heading. */
  title: string;
  unansweredRequired: string[];
  finishReady: boolean;
  /** The template's outline, for editing a section: ids and headings only, no prompt and no explanation. */
  sections: { sectionId: string; heading: string; required: boolean; questionIds: string[] }[];
}

/**
 * The caller's OWN session as a document. It reads the session as its own (`mineOnly`), so another member's, even for an owner or admin, is a NotFoundError and
 * no template text. The template reaches the caller only as the rendered document and its outline; the raw template stays on the server.
 */
export async function renderedPrd(ctx: FinishCtx, sessionId: string): Promise<PrdView> {
  const { accountId, userId } = ctx.principal;
  const s = await withTenant(ctx.pool, accountId, userId, (client) => load(client, ctx, sessionId, true));
  if (!s) throw new NotFoundError(`interview_sessions: no session ${sessionId}`);
  const manifest = ctx.manifests(s.manifestId, s.manifestVersion);
  if (!manifest) throw new InterviewValidationError('unknown_manifest');
  const missing = missingSections(manifest, s.answers);
  return {
    sessionId: s.id,
    rev: s.rev,
    status: s.status,
    markdown: renderPrd(manifest, answersForRender(manifest, s.answers)),
    title: manifest.title ?? manifest.sections[0]?.heading ?? manifest.id,
    unansweredRequired: missing,
    finishReady: missing.length === 0,
    sections: manifest.sections.map((sec) => ({ sectionId: sec.id, heading: sec.heading, required: sec.required, questionIds: sec.questions.map((q) => q.id) })),
  };
}
