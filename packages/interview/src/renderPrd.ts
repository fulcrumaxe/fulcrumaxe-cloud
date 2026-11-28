import { escapeAnswer } from './escape.js';

export { escapeAnswer };

/** What the renderer takes of a template: its headings and its question prompts, in order. A real manifest satisfies this shape as it is. */
export interface RenderManifest {
  sections: ReadonlyArray<{ id: string; heading: string; questions: ReadonlyArray<{ id: string; prompt: string }> }>;
}

/** S4d: the limit on the final UTF-8 body. Over it is refused, never truncated. */
export const MAX_BODY_BYTES = 64 * 1024;
/** S4d: the title is capped separately from the body. */
export const MAX_TITLE_BYTES = 200;

export class PayloadTooLargeError extends Error {
  readonly code = 'payload_too_large';
  constructor(readonly limit: number, what: 'body' | 'title') {
    super(`payload_too_large: the ${what} is over the limit of ${limit} bytes`);
  }
}

export function assertTitleWithinLimit(title: string): void {
  if (new TextEncoder().encode(title).length > MAX_TITLE_BYTES) throw new PayloadTooLargeError(MAX_TITLE_BYTES, 'title');
}

const SOURCE_LABEL = { user: 'your answer', upload: 'an uploaded document', repo_signal: 'your repository' } as const;

export interface AnswerInput {
  status: 'answered' | 'skipped' | 'not_sure';
  text?: string;
  source?: keyof typeof SOURCE_LABEL;
  /** The answer to a model follow-up. The follow-up's question text is never stored here (S4b). */
  additional?: string;
}
export type Answers = Record<string, AnswerInput>;

const STATUSES: readonly string[] = ['answered', 'skipped', 'not_sure'];

/** Refuses an answer that is not the shape above, rather than rendering it. The answers come from a jsonb column, so nothing here is taken on trust. */
function checkAnswer(id: string, a: unknown): AnswerInput & { source: keyof typeof SOURCE_LABEL } {
  const o = a as Partial<Record<keyof AnswerInput, unknown>> | null;
  const source = o?.source ?? 'user';
  if (
    typeof o !== 'object' || o === null || !STATUSES.includes(o.status as string) || !Object.hasOwn(SOURCE_LABEL, source as string) ||
    (o.text !== undefined && typeof o.text !== 'string') || (o.additional !== undefined && typeof o.additional !== 'string')
  ) {
    throw new TypeError(`renderPrd: the answer for ${id} is not a valid answer`);
  }
  return { status: o.status as AnswerInput['status'], text: o.text as string | undefined, additional: o.additional as string | undefined, source: source as keyof typeof SOURCE_LABEL };
}

const NOT_ANSWERED = '_Not answered._';

/**
 * Renders a PRD body from a manifest and the answers so far. Pure.
 *
 * The body holds only manifest text (headings, prompts) and user or upload
 * text, and all of the latter goes through `escapeAnswer` (S4a). Model text
 * has no way in (S4b): the only inputs are the manifest and the answers.
 * Answers for ids that are not in the manifest are ignored.
 */
export function renderPrd(manifest: RenderManifest, answers: Answers): string {
  const parsed = new Map(Object.entries(answers).map(([id, a]) => [id, checkAnswer(id, a)]));
  const parts: string[] = [];
  const open: string[] = [];

  for (const section of manifest.sections) {
    parts.push(`## ${section.heading}`);
    const blocks: string[] = [];
    for (const q of section.questions) {
      const a = parsed.get(q.id);
      if (a?.status === 'not_sure') open.push(`- ${section.heading}: ${q.prompt}`);
      const text = a?.status === 'answered' ? a.text?.trim() : undefined;
      if (a === undefined || !text) continue;
      const source = SOURCE_LABEL[a.source];
      blocks.push(`**${q.prompt}**`, escapeAnswer(text), `_Source: ${source}_`);
      const extra = a.additional?.trim();
      if (extra) blocks.push('**Additional detail**', escapeAnswer(extra), `_Source: ${source}_`);
    }
    parts.push(...(blocks.length > 0 ? blocks : [NOT_ANSWERED]));
  }

  if (open.length > 0) parts.push('## Open questions', open.join('\n'));

  const body = parts.join('\n\n') + '\n';
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) throw new PayloadTooLargeError(MAX_BODY_BYTES, 'body');
  return body;
}
