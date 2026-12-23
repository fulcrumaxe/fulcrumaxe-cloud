import { describe, expect, it } from 'vitest';
import { fixCannotSentence, fixRoundsUsedSentence, objectionsText } from '../src/work-items/fixStuck.js';
import { classifyStall, type StallFacts } from '../src/work-items/stalled.js';

/** The notices for an item whose automatic fixes cannot go further: who is quoted as objecting, and what the sentences read like. */

const by = (envelope: Record<string, unknown>, role = 'code_reviewer') => ({ role, envelope });

describe('who is quoted as objecting', () => {
  it.each(['pass', 'PASS', ' Pass\n'])('a reviewer who answered %j passed, and is not quoted', (verdict) => {
    expect(objectionsText([by({ verdict, findings: ['nit: rename'] })])).toBe('');
  });

  it('findings given as one text or as an object are shown, as a list is', () => {
    expect(objectionsText([by({ verdict: 'needs-fix', findings: 'the year is wrong', summary: 'other' })])).toBe('Code reviewer: the year is wrong');
    expect(objectionsText([by({ verdict: 'needs-fix', findings: { footer: 'the year is wrong', count: 2 }, summary: 'other' })])).toBe('Code reviewer: footer: the year is wrong; count: 2');
    expect(objectionsText([by({ verdict: 'needs-fix', findings: [{ file: 'a.ts' }, 'second'] })])).toBe('Code reviewer: {"file":"a.ts"}; second');
    for (const findings of ['', [], {}, null]) expect(objectionsText([by({ verdict: 'needs-fix', findings, summary: 'the summary' })])).toBe('Code reviewer: the summary');
  });
});

describe('the last objection ends before the next sentence starts', () => {
  const open = by({ verdict: 'needs-fix', findings: ['the year is wrong'] });

  it('all rounds used', () => {
    expect(fixRoundsUsedSentence([open], false)).toContain('Code reviewer: the year is wrong. Review the pull request yourself');
    expect(fixRoundsUsedSentence([open], true)).toContain('the year is wrong. The pull request');
    expect(fixRoundsUsedSentence([by({ verdict: 'needs-fix', findings: ['is it right?'] })], false)).toContain('is it right? Review');
  });

  it('a fix round that cannot fix it', () => {
    const s = fixCannotSentence({ cannot_fix: 'the file is not mine to change' }, [open]);
    expect(s).toContain('Its reason: the file is not mine to change. The reviewers');
    expect(s).toContain('the year is wrong. An owner or admin');
  });
});

describe('the stalled list has a sentence for the recorded codes', () => {
  const why = (code: string): string => {
    const at = new Date('2026-10-25T19:00:00.000Z');
    const facts: StallFacts = { stage: 'needs_human', halted: false, liveRun: false, pendingRequest: false, waitingAsk: false, last: { kind: 'stopped', code, reasons: [], at }, lastActivity: at, now: new Date('2026-10-25T20:00:00.000Z') };
    return classifyStall({ ...facts, stage: 'changes_requested' })!.why;
  };

  it('fix_cannot_in_code, as the driver records it', () => {
    expect(why('fix_cannot_in_code')).toContain('the agent says the finding cannot be fixed in the code');
  });

  it('session_overwritten', () => {
    expect(why('session_overwritten')).toContain('has since been used to build another part of this item');
  });
});
