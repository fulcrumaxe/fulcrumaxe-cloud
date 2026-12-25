import { describe, expect, it } from 'vitest';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { buildVerifyPrompt, HONEST_ANSWER_LINE, HONEST_ANSWER_UNCHANGED_LINE, unchangedEvidenceLine } from '../src/verify/prompt.js';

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

  it('tells a check that may save, instead, where the result of a point that changes nothing is read and what its last read shows', () => {
    const marked: Journey[] = [
      { id: 'c1', source: 'criterion', text: 'Escape closes the dialog', change: 'none' },
      { id: 'c2', source: 'criterion', text: 'Escape takes the question back', change: 'none', persistence: 'view_only' },
      { id: 'c3', source: 'criterion', text: 'The theme is kept', change: 'theme' },
    ];
    const asked = (saves: boolean) => buildVerifyPrompt({ baseUrl: 'https://app.example', mergeSha: 'a'.repeat(40), deployedCommit: 'b'.repeat(40), journeys: marked, sandbox: { saves } });
    const under = (text: string, id: string) => text.split('\n')[text.split('\n').findIndex((l) => l.startsWith(`JOURNEY ${id} `)) + 1]!;
    for (const id of ['c1', 'c2']) {
      expect(under(asked(true), id)).toBe(unchangedEvidenceLine(id));
      expect(under(asked(true), id)).not.toMatch(/no reload is needed|must still be there/);
    }
    expect(unchangedEvidenceLine('c1')).toContain('after your very last action');
    expect(unchangedEvidenceLine('c1')).toContain('nothing clicked or typed since');
    // A point with a real change keeps its line, and with saving off every point does.
    expect(under(asked(true), 'c3')).toBe(under(asked(false), 'c3'));
    expect(under(asked(true), 'c3')).toContain('must still be there');
    expect(under(asked(false), 'c1')).toContain('must still be there');
    expect(under(asked(false), 'c2')).toContain('no reload is needed');
    expect(asked(true)).toContain(HONEST_ANSWER_UNCHANGED_LINE);
    expect(asked(true)).not.toContain(HONEST_ANSWER_LINE);
    expect(asked(false)).toContain(HONEST_ANSWER_LINE);
    expect(asked(false)).not.toContain('changes nothing');
  });

  it('never calls a pass a point that says what is there after a reload and does not find it', () => {
    const journeys: Journey[] = [{ id: 'c1', source: 'criterion', text: 'Reload the page: the Notes window is open again', change: 'none' }];
    const text = buildVerifyPrompt({ baseUrl: 'https://app.example', mergeSha: 'a'.repeat(40), deployedCommit: 'b'.repeat(40), journeys, sandbox: { saves: true } });
    const said = 'Where the journey itself says what is there after a reload, that must be on the page then; if it is not, the answer is "fail".';
    expect(unchangedEvidenceLine('c1')).toContain(`is normal and no fault. ${said}`);
    expect(HONEST_ANSWER_UNCHANGED_LINE).toContain(said);
    expect(text).toContain(unchangedEvidenceLine('c1'));
    expect(text).toContain(HONEST_ANSWER_UNCHANGED_LINE);
    // Nothing may say that the last read shows only one thing: it shows what the journey says is there too.
    expect(text).not.toContain('only shows');
  });

  it('says that fail and blocked are right answers', () => {
    expect(prompt).toContain(HONEST_ANSWER_LINE);
    expect(HONEST_ANSWER_LINE).toContain('"fail" is the right answer');
    expect(HONEST_ANSWER_LINE).toContain('"blocked"');
  });
});
