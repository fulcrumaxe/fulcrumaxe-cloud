import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The start check (migration 1239) reads a 'run_action.requested' audit row as a person's press unless it is the dial's or marked automatic. So every writer of that row
 * is named here as one or the other: a new one fails this until someone decides which it is (and marks it, if nobody pressed anything).
 *
 * The holds in @fx/core's restackHold.ts answer the same question from the request row, by its idempotency key: a writer that files without a press uses one of
 * `AUTOMATIC_REQUEST_KEYS`.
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

  it('every request nobody pressed is filed under a key the holds know as the product\'s', () => {
    const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
    const writers: Record<string, string> = {
      'dial:': 'packages/db/migrations/0901_dial_start_definers.sql',
      'child:': 'packages/core/src/decisions/childLaunch.ts',
      'reversal:': 'packages/worker/src/reversalCompensate.ts',
      'setup_request_restart:': 'packages/core/src/setup-requests/store.ts',
    };
    // Read as text: this package does not depend on @fx/core.
    const listed = /AUTOMATIC_REQUEST_KEYS = Object\.freeze\(\[([^\]]*)\]/.exec(read('packages/core/src/work-items/restackHold.ts'))?.[1] ?? '';
    expect([...listed.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual(Object.keys(writers));
    for (const [key, file] of Object.entries(writers)) expect(read(file), file).toContain(key);
  });

  it('no new migration writes the row itself', () => {
    const dir = path.join(ROOT, 'packages/db/migrations');
    const writers = readdirSync(dir).filter((f) => f.endsWith('.sql') && /'run_action\.requested',\s*(jsonb_build_object|\n)/.test(readFileSync(path.join(dir, f), 'utf8')));
    expect(writers).toEqual(MIGRATIONS);
  });
});
