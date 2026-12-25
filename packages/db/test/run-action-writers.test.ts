import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The start check (migration 1239) reads a 'run_action.requested' audit row as a person's press unless it is the dial's or marked automatic. So every writer of that row
 * is named here as one or the other: a new one fails this until someone decides which it is (and marks it, if nobody pressed anything).
 *
 * The holds in @fx/core's restackHold.ts ask the opposite way round, fail closed: only a request whose `request_hash` carries the mark of a press
 * (runActions/press.ts) is a person's. So what is checked here is who may write that mark.
 */
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Source files that call run_action_request (directly or through requestRunAction), by who pressed. */
const PERSON = [
  'packages/api/src/routes/proposal-shared.ts',
  'packages/api/src/routes/run-actions.ts',
  'packages/api/src/routes/work-item-actions.ts',
  'packages/core/src/corrections/accept.ts',
  'packages/core/src/decisions/answer.ts',
  'packages/core/src/decisions/startAnswer.ts',
];
/** Files that file a request nobody pressed, or both: each must write its mark. */
const MARKED: Record<string, string> = {
  // "Mark done" is a press; the check's restart is marked.
  'packages/core/src/setup-requests/store.ts': 'packages/core/src/setup-requests/store.ts',
  // A person's Approve is a press; the released-pieces pass and the dial's retry call it and mark what they filed.
  'packages/core/src/decisions/childLaunch.ts': 'packages/worker/src/autoStartSweep.ts',
  'packages/core/src/decisions/approveSubItem.ts': 'packages/worker/src/autoStartSweep.ts',
  'packages/worker/src/reversalCompensate.ts': 'packages/worker/src/reversalCompensate.ts',
  // Calls only the dial's definer (actor 'policy'), and the released-pieces pass, which marks.
  'packages/worker/src/autoStartSweep.ts': 'packages/worker/src/autoStartSweep.ts',
};
const WRAPPER = 'packages/core/src/runActions/request.ts';
/** Migrations that write the row themselves: run_action_request's own restatements, the onboarding preview's (a person), the reconcile (a person's answer) and the dial's ('policy'). */
const MIGRATIONS = ['0658_run_action_requests.sql', '0685_onboarding_previews.sql', '0708_advance_work_item_run_action.sql', '0769_respec_work_item_run_action.sql', '0791_amend_spec_run_action.sql', '0860_resume_decision_run_action.sql', '0901_dial_start_definers.sql'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'test' || name === 'dist' || name.startsWith('.')) return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('who writes run_action.requested', () => {
  const files = [...readdirSync(path.join(ROOT, 'packages')).map((p) => path.join(ROOT, 'packages', p, 'src')), path.join(ROOT, 'apps/web/app'), path.join(ROOT, 'apps/web/lib')]
    .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } })
    .flatMap(sources);

  it('every caller is on the person list or the marked list', () => {
    const callers = files.filter((f) => /FROM run_action_request(_by_dial)?\(|\brequestRunAction\(/.test(code(f))).map((f) => path.relative(ROOT, f))
      .filter((f) => f !== WRAPPER);
    expect(callers.sort()).toEqual([...PERSON, ...Object.keys(MARKED)].sort());
  });

  it('every marked writer writes a mark', () => {
    for (const marker of Object.values(MARKED)) expect(code(path.join(ROOT, marker)), marker).toMatch(/run_action_mark_automatic|child_launch_release_audit/);
  });

  /** Files that write the mark of a press, and where a person pressed: `always` writes it on every request, `passed on` only for a caller that says `pressed: true`. */
  const MARKS_ALWAYS = ['packages/api/src/routes/proposal-shared.ts', 'packages/api/src/routes/run-actions.ts', 'packages/api/src/routes/work-item-actions.ts', 'packages/core/src/decisions/startAnswer.ts'];
  const MARKS_PASSED_ON = ['packages/core/src/decisions/approveSubItem.ts', 'packages/core/src/decisions/childLaunch.ts'];
  /** Files that may say a person pressed: the routes of the Approve buttons and the answer to an ask. */
  const SAYS_PRESSED = ['packages/api/src/routes/run-actions.ts', 'packages/api/src/routes/split-parent-children.ts', 'packages/api/src/routes/subItemApprovals.ts', 'packages/core/src/decisions/answer.ts'];
  // All but the first only read it (`queueIntent.ts` asks whether a press ended a removal; it files no request).
  const DEFINITION = ['packages/core/src/runActions/press.ts', 'packages/core/src/work-items/heldStarts.ts', 'packages/core/src/work-items/queueIntent.ts', 'packages/core/src/work-items/restackHold.ts'];
  const rel = (f: string) => path.relative(ROOT, f);
  const having = (re: RegExp) => files.filter((f) => re.test(code(f))).map(rel).sort();

  it('only a person\'s own paths can write the mark of a press', () => {
    // However it is written: the helpers, the constant, the literal, or the module under another name.
    expect(having(/pressedHash|markedIf|PRESS_MARK|['"`]press:|runActions\/press/)).toEqual([...MARKS_ALWAYS, ...MARKS_PASSED_ON, ...DEFINITION].sort());
    for (const file of MARKS_PASSED_ON) {
      const source = code(path.join(ROOT, file));
      expect(source, file).not.toMatch(/pressedHash\(|PRESS_MARK/);
      for (const call of source.match(/markedIf\([^,]+,/g) ?? []) expect(call, file).toBe('markedIf(input.pressed === true,');
    }
    expect(having(/\bpressed: true\b/)).toEqual(SAYS_PRESSED);
    const dir = path.join(ROOT, 'packages/db/migrations');
    expect(readdirSync(dir).filter((f) => f.endsWith('.sql') && readFileSync(path.join(dir, f), 'utf8').includes("'press:"))).toEqual([]);
  });

  /** Every mention of `pressed` where a request is filed or passed on, by file. A new one in any spelling (`pressed: !0`, `{ pressed }`) changes a count here. */
  const PRESSED_MENTIONS: Record<string, number> = {
    'packages/api/src/routes/run-actions.ts': 1,
    'packages/api/src/routes/split-parent-children.ts': 2,
    'packages/api/src/routes/subItemApprovals.ts': 2,
    'packages/core/src/decisions/answer.ts': 1,
    'packages/core/src/decisions/approveSubItem.ts': 4,
    'packages/core/src/decisions/childLaunch.ts': 2,
    'packages/core/src/runActions/press.ts': 2,
    // A variable in the reading of a criterion's words (a key or button is named there) and one word in a pattern of those words. Nothing about who pressed, and no request.
    'packages/core/src/verify/backingOut.ts': 6,
    // A word in a pattern of the verify criteria, not a request.
    'packages/core/src/verify/criteria.ts': 1,
    'packages/core/src/work-items/heldStarts.ts': 2,
    'packages/worker/src/compositionRoot.ts': 4,
    'packages/worker/src/restack.ts': 2,
  };
  /** The functions that write the mark on every request they file, and who may call them. */
  const ALWAYS_MARKING: Record<string, Record<string, number>> = {
    answerStartAsk: {
      'packages/core/src/decisions/answer.ts': 2,
      'packages/core/src/decisions/startAnswer.ts': 1,
    },
    startFiler: {
      'packages/api/src/routes/proposal-envelopes.ts': 2,
      'packages/api/src/routes/proposal-shared.ts': 1,
      'packages/api/src/routes/proposals.ts': 2,
    },
  };

  it('no other path can say a person pressed, or call what always marks', () => {
    const scope = files.filter((f) => /^(packages\/(api|core|worker)\/src|apps\/web\/(app|lib))\//.test(rel(f)) && !/\.test\./.test(f));
    const count = (re: RegExp) => Object.fromEntries(scope.map((f) => [rel(f), code(f).match(re)?.length ?? 0] as const).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));
    expect(count(/\bpressed\b/g)).toEqual(PRESSED_MENTIONS);
    for (const [name, callers] of Object.entries(ALWAYS_MARKING)) expect(count(new RegExp(`\\b${name}\\b`, 'g')), name).toEqual(callers);
  });

  it('no new migration writes the row itself', () => {
    const dir = path.join(ROOT, 'packages/db/migrations');
    const writers = readdirSync(dir).filter((f) => f.endsWith('.sql') && /'run_action\.requested',\s*(jsonb_build_object|\n)/.test(readFileSync(path.join(dir, f), 'utf8')));
    expect(writers).toEqual(MIGRATIONS);
  });
});
