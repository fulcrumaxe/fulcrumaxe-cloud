import { describe, expect, it } from 'vitest';
import { REVIEW_LIMITS, readReviewRounds } from '../src/work-items/reviewFindings.js';

const at = new Date('2026-12-23T10:00:00Z');
const row = (head: string, role: string, envelope: unknown, status = 'succeeded') => ({ head_sha: head, created_at: at, role, status, envelope });
/** Rows are given newest first, as the query returns them. */
const read = (rows: unknown[]) => readReviewRounds({ query: (async () => ({ rows })) as never }, 'a', 'w');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('what the reviewers said, as the card is given it', () => {
  it('groups by reviewed head, newest first, each role once, those who did not pass first', async () => {
    const rounds = await read([
      row(B, 'acceptance-tester', { verdict: 'pass', findings: [], summary: 'fine', not_checked: 'runner mode' }),
      row(B, 'code-reviewer', { verdict: 'needs-fix', findings: ['a.ts:3 - wrong - fix it'], summary: 's' }),
      row(B, 'code-reviewer', { verdict: 'pass', findings: [] }),
      row(A, 'code-reviewer', { verdict: 'pass' }),
    ]);
    expect(rounds.map((r) => r.head)).toEqual([B, A]);
    expect(rounds[0]!.reviewers.map((r) => [r.role, r.verdict, r.earlier_asked_changes])).toEqual([['code-reviewer', 'needs-fix', false], ['acceptance-tester', 'pass', false]]);
    expect(rounds[0]!.reviewers[0]!.findings).toEqual(['a.ts:3 - wrong - fix it']);
    expect(rounds[0]!.reviewers[1]!.not_checked).toBe('runner mode');
  });

  it('a later run that passed, or gave no verdict, never hides an earlier needs-fix on the same head', async () => {
    for (const later of [row(A, 'code-reviewer', { verdict: 'pass' }), row(A, 'code-reviewer', null, 'timed_out')]) {
      const [round] = await read([later, row(A, 'code-reviewer', { verdict: 'needs-fix', findings: ['x'] })]);
      expect(round!.reviewers).toMatchObject([{ earlier_asked_changes: true }]);
    }
    const [other] = await read([row(B, 'code-reviewer', { verdict: 'pass' }), row(A, 'code-reviewer', { verdict: 'needs-fix' })]);
    expect(other!.reviewers[0]!.earlier_asked_changes).toBe(false);
  });

  it('reads a verdict as the gate does', async () => {
    for (const [envelope, status, verdict] of [
      [null, 'timed_out', 'none'],
      [{ verdict: 'pass' }, 'failed', 'none'],
      [null, 'succeeded', 'none'],
      [{ verdict: '  ' }, 'succeeded', 'none'],
      [{ verdict: 'needs-fix', environment_failure: true }, 'succeeded', 'none'],
      [{ verdict: 'pass', environment_failure: true, findings: ['real'] }, 'succeeded', 'fail'],
      [{ verdict: 'Pass' }, 'succeeded', 'pass'],
      [{ verdict: ' pass\n' }, 'succeeded', 'pass'],
      [{ verdict: 'rejected' }, 'succeeded', 'fail'],
      [{ findings: ['sql injection'] }, 'succeeded', 'fail'],
      [{ verdict: 'unverifiable' }, 'succeeded', 'unverifiable'],
      [null, 'running', 'running'],
    ] as const) {
      const [round] = await read([row(A, 'code-reviewer', envelope, status)]);
      expect(round!.reviewers[0]!.verdict, `${status} ${JSON.stringify(envelope)}`).toBe(verdict);
    }
  });

  it('a second reviewer without proof asked for nothing; with proof, the card shows the command and what it printed', async () => {
    const proof = { finding: 'a.ts:3 loses the draft', severity: 'work_lost', command: 'pnpm test draft', output: 'expected "" to be "x"\u202e' };
    const [round] = await read([row(A, 'debater', { verdict: 'needs-fix', findings: ['style'], summary: 's' })]);
    expect(round!.reviewers[0]).toMatchObject({ verdict: 'unproven', findings: ['style'] });
    const [proven] = await read([row(A, 'debater', { verdict: 'needs-fix', findings: ['style'], proven: [proof] })]);
    expect(proven!.reviewers[0]).toMatchObject({ verdict: 'needs-fix', findings: ['a.ts:3 loses the draft (work lost)', 'Command: pnpm test draft', 'Output: expected "" to be "x"'] });
    const [other] = await read([row(A, 'code-reviewer', { verdict: 'needs-fix', findings: ['style'] })]);
    expect(other!.reviewers[0]!.verdict).toBe('needs-fix');
  });

  it('findings written as objects are shown as file, line and message; the others are counted', async () => {
    const [round] = await read([row(A, 'code-reviewer', { verdict: 'needs-fix', findings: [{ file: 'a.ts', line: 3, message: 'bad' }, { path: 'b.ts', description: 'worse' }, { severity: 'high' }, 7] })]);
    expect(round!.reviewers[0]).toMatchObject({ findings: ['a.ts:3 - bad', 'b.ts - worse'], findings_unshown: 2, findings_more: 0 });
    const [one] = await read([row(A, 'code-reviewer', { verdict: 'needs-fix', findings: { a: 'bad' } })]);
    expect(one!.reviewers[0]).toMatchObject({ findings: [], findings_unshown: 1 });
  });

  it('a running reviewer is listed; an earlier needs-fix keeps its findings; an unverifiable answer lists its criteria', async () => {
    const [round] = await read([
      row(A, 'code-reviewer', null, 'running'),
      row(A, 'code-reviewer', { verdict: 'needs-fix', findings: ['x'] }),
      row(A, 'acceptance-tester', { verdict: 'unverifiable', unverifiable: [{ criterion: 'c', reason: 'r' }] }),
    ]);
    expect(round!.reviewers).toMatchObject([
      { role: 'acceptance-tester', verdict: 'unverifiable', unverified: ['c - r'] },
      { role: 'code-reviewer', verdict: 'running', earlier_asked_changes: true, earlier_findings: ['x'] },
    ]);
  });

  it('drops characters that draw nothing before it redacts, and cuts between characters', async () => {
    const token = `ghp_${'A1'.repeat(10)}\u00ad${'A1'.repeat(10)}`;
    const [round] = await read([row(A, 'code-reviewer', { verdict: 'fail', findings: [token, 'jane\u2060@example.com a\u061cb\u180e', `${'x'.repeat(298)}\u{1F600}yy`] })]);
    const [secret, mail, long] = round!.reviewers[0]!.findings;
    expect(secret).not.toContain('ghp_');
    expect(mail).toBe('[redacted] ab');
    expect(long).toBe(`${'x'.repeat(298)}…`);
  });

  it('redacts secrets and email addresses before cutting, drops hidden characters and counts what it leaves out', async () => {
    const token = `ghp_${'A1'.repeat(20)}`;
    const long = `${'x'.repeat(REVIEW_LIMITS.findingChars - 10)} ${token}`;
    const [round] = await read([row(A, 'code-reviewer', { verdict: 'fail', findings: [`mail jane.doe@example.co.uk\u202e\nnow ${token}`, long, 7, '  ', ...Array.from({ length: 12 }, (_, i) => `f${i}`)], not_checked: 'ask a@b.io' })]);
    const said = round!.reviewers[0]!;
    expect(said.findings[0]).not.toMatch(/jane|example\.co|ghp_|\u202e|\n/);
    expect(said.findings[0]).toContain('[redacted]');
    expect(said.findings[1]!.length).toBeLessThanOrEqual(REVIEW_LIMITS.findingChars);
    expect(said.findings[1]).not.toContain('ghp_');
    expect(said.findings).toHaveLength(REVIEW_LIMITS.findings);
    expect(said.findings_more).toBe(4);
    expect(said.findings_unshown).toBe(1);
    expect(said.not_checked).toBe('ask [redacted]');
  });

  it('a pass the platform marked as not counted is no pass, and an unverifiable answer that names a defect asks for changes', async () => {
    const [round] = await read([
      { ...row(A, 'code-reviewer', { verdict: 'pass' }), not_counted: true },
      row(A, 'acceptance-tester', { verdict: 'unverifiable', findings: ['the total is wrong'], unverifiable: [{ criterion: 'c', reason: 'r' }] }),
      row(A, 'security-reviewer', { verdict: 'unverifiable', findings: ['none.'], unverifiable: [{ criterion: 'c', reason: 'r' }] }),
    ]);
    expect(Object.fromEntries(round!.reviewers.map((r) => [r.role, r.verdict]))).toEqual({ 'code-reviewer': 'not-counted', 'acceptance-tester': 'needs-fix', 'security-reviewer': 'unverifiable' });
  });

  it('carries how many of an earlier run\'s findings are left out or cannot be shown', async () => {
    const many = Array.from({ length: REVIEW_LIMITS.findings + 2 }, (_, i) => `f${i}`);
    const [round] = await read([row(A, 'code-reviewer', { verdict: 'pass' }), row(A, 'code-reviewer', { verdict: 'needs-fix', findings: [...many, { severity: 'high' }, '\u200b'] })]);
    expect(round!.reviewers[0]).toMatchObject({ earlier_asked_changes: true, earlier_findings_more: 3, earlier_findings_unshown: 1 });
  });

  it('a pass made from a run that rejected reads as the gate reads it; a pass the pipeline started is its own line', async () => {
    const first = { ...row(A, 'code-reviewer', { verdict: 'needs-fix', findings: ['x'] }), id: '1', parent_run_id: null, pipeline: true };
    const child = { ...row(A, 'code-reviewer', { verdict: 'pass' }), id: '2', parent_run_id: '1', pipeline: false };
    const [held] = await read([child, first]);
    expect(held!.reviewers).toMatchObject([{ verdict: 'needs-fix', earlier_asked_changes: true, earlier_findings: ['x'] }]);
    const [fresh] = await read([{ ...child, pipeline: true }, first]);
    expect(fresh!.reviewers).toMatchObject([{ verdict: 'pass', earlier_asked_changes: true }]);
  });

  it('any reviewer\'s `unverifiable` with no criterion listed reads as unverifiable, since it goes to a person', async () => {
    const [round] = await read([
      row(A, 'acceptance-tester', { verdict: 'unverifiable', unverifiable: [] }),
      row(A, 'code-reviewer', { verdict: 'unverifiable', unverifiable: [] }),
    ]);
    expect(Object.fromEntries(round!.reviewers.map((r) => [r.role, r.verdict]))).toEqual({ 'acceptance-tester': 'unverifiable', 'code-reviewer': 'unverifiable' });
  });

  it('keeps the newest rounds only', async () => {
    expect(await read(Array.from({ length: 8 }, (_, i) => row(String(i).repeat(40), 'code-reviewer', { verdict: 'pass' })))).toHaveLength(REVIEW_LIMITS.rounds);
  });
});
