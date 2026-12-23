import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { buildVerifyPrompt, HONEST_ANSWER_LINE } from '../src/verify/prompt.js';

/** D#6: the tester is told, journey by journey, what a pass has to show. */
const journeys: Journey[] = [
  { id: 'c1', source: 'criterion', text: 'Save a note' },
  { id: 'c2', source: 'criterion', text: 'Filter the list', persistence: 'view_only' },
];
const prompt = buildVerifyPrompt({ baseUrl: 'https://app.example', mergeSha: 'a'.repeat(40), deployedCommit: 'b'.repeat(40), journeys });

describe('the verify prompt names the evidence of each journey', () => {
  it('says under each header whether a reload is needed and what must be true after it', () => {
    expect(prompt).toMatch(/^JOURNEY c1 \(criterion\):\nEvidence for c1: a reload is needed\. After your action, reload the page, read it again, .* must still be there\.$/m);
    expect(prompt).toMatch(/^JOURNEY c2 \(criterion, view only\):\nEvidence for c2: view only, so no reload is needed/m);
  });

  it('says that fail and blocked are right answers', () => {
    expect(prompt).toContain(HONEST_ANSWER_LINE);
    expect(HONEST_ANSWER_LINE).toContain('"fail" is the right answer');
    expect(HONEST_ANSWER_LINE).toContain('"blocked"');
  });
});
