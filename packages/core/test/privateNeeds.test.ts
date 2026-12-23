import { describe, expect, it } from 'vitest';
import { privateNeedsSentence, privateOnlyNeeds } from '../src/work-items/privateNeeds.js';

const OVERLAY = ['.autonomous-team/**', 'docs/ops/**', 'scripts/ops/**', 'CLAUDE.md'];
const needs = (body: string, over: { acceptanceFiles?: unknown; privateFiles?: unknown; privateMentioned?: unknown } = {}) =>
  privateOnlyNeeds({ overlayGlobs: OVERLAY, body, acceptanceFiles: over.acceptanceFiles ?? ['src/a.ts'], privateFiles: over.privateFiles, privateMentioned: over.privateMentioned });
const NONE = { paths: [], unclear: [] };
const held = (body: string) => {
  const n = needs(body);
  return n.paths.length + n.unclear.length > 0 || n.paragraph === true;
};

describe('what holds: the structure, never the wording', () => {
  it('a listed entry: private_files whatever it holds, acceptance_files only for a private path', () => {
    expect(needs('1. Show the year.', { acceptanceFiles: ['src/a.ts', 'docs/ops/', '.autonomous-team/*.json', 'docs/'], privateFiles: ['CLAUDE.md'] })).toEqual({
      paths: ['CLAUDE.md', 'docs/ops', '.autonomous-team/*.json'],
      unclear: [],
    });
    expect(needs('x', { acceptanceFiles: ['.autonomous-team/'] }).paths).toEqual(['.autonomous-team']);
    expect(needs('x', { acceptanceFiles: ['src/a.ts'] })).toEqual(NONE);
  });

  it('every sentence that got past the word rules now holds', () => {
    for (const body of [
      'Add to `docs/ops/staging.md` that operators must not change the value by hand.',
      'Document in `docs/ops/staging.md` that we never write secrets to logs.',
      'Update `docs/ops/staging.md` to say the old setting is unchanged.',
      'Record the setting in `docs/ops/staging.md` for reference.',
      'Add a row to `docs/ops/staging.md`, leaving the other rows as-is.',
      '`docs/ops/staging.md` gets a row for `FX_NEW`.\nDo not change the other rows of `docs/ops/staging.md`.',
      'Left for a person (private paths, not built here):\n- `docs/ops/staging.md`: a row for FX_NEW (do not add the value itself)',
      '## Left for a person (private paths, not built here)\n\n`scripts/ops/seed.sh` must refuse to run twice and never delete rows.',
    ]) expect(held(body), body).toBe(true);
  });

  it('the paragraph holds whenever it has content, with or without a path anybody can read in it', () => {
    for (const what of ['docs/ops', './docs/ops/staging.md', 'update the ops runbook', 'staging.md']) {
      expect(held(`Left for a person (private paths, not built here):\n- ${what}`), what).toBe(true);
    }
    expect(needs('Left for a person (private paths, not built here): update the ops runbook')).toEqual({ ...NONE, paragraph: true });
    expect(needs('## Left for a person (private paths, not built here)\n\n## Tests\nadd one')).toEqual(NONE);
    expect(needs('Left for a person (private paths):\n```\n### Files this Spec allows\nsrc/a.ts')).toEqual(NONE);
  });

  it('a mention in neither list holds as unclear, whatever the sentence says, and the sentence says so', () => {
    for (const body of ['Nothing in `docs/ops/staging.md` changes.', 'This needs no edit to `docs/ops/staging.md`.', 'Leave `docs/ops/staging.md` alone.']) {
      expect(needs(body), body).toEqual({ paths: [], unclear: ['docs/ops/staging.md'] });
    }
    expect(privateNeedsSentence(needs('Follow `CLAUDE.md`.'))).toContain('CLAUDE.md, which only the private repository holds, and it is unclear whether a change is needed there.');
  });

  it('"mentioned only" does not hold, found loosely: ./, a unique bare file name, a directory without its slash', () => {
    const body = 'See `./docs/ops/staging.md`, staging.md and docs/ops.';
    expect(needs(body, { privateMentioned: ['docs/ops/'] })).toEqual(NONE);
    expect(needs('See staging.md.', { privateMentioned: ['docs/ops/staging.md'] })).toEqual(NONE);
    // A bare name two known paths end in stands for neither.
    expect(needs('See staging.md.', { privateMentioned: ['docs/ops/staging.md', '.autonomous-team/staging.md'] })).toEqual(NONE);
    expect(needs('See staging.md and `docs/ops/staging.md`.').unclear).toEqual(['docs/ops/staging.md']);
    // Needing a change wins over mentioning it.
    expect(needs('x', { privateFiles: ['CLAUDE.md'], privateMentioned: ['CLAUDE.md'] }).paths).toEqual(['CLAUDE.md']);
  });

  it('a public path asks for nothing, listed or not; a list that cannot be read holds what the Spec says is left', () => {
    expect(needs('1. Update `src/a.ts` and e.g. the README.')).toEqual(NONE);
    expect(needs('x', { privateFiles: ['none', 'src/a.ts', 'n/a'] })).toEqual(NONE);
    expect(needs('x', { privateFiles: ['docs/ops/a.md: add a row'] }).paths).toEqual(['docs/ops/a.md']);
    expect(privateOnlyNeeds({ overlayGlobs: ['../x'], body: 'docs/ops/a.md', acceptanceFiles: [], privateFiles: null })).toEqual(NONE);
    expect(privateOnlyNeeds({ overlayGlobs: ['../x'], body: 'x', acceptanceFiles: [], privateFiles: ['CLAUDE.md'] }).paths).toEqual(['CLAUDE.md']);
  });

  it('markdown around a path, and the cheap spellings of one, are read as the path', () => {
    const p = 'docs/ops/staging.md';
    for (const text of [`**${p}**`, `*${p}*`, `_${p}_`, `[${p}]`, `[[${p}]]`, `@${p}`, `[${p}](https://example.com/x)`, `**${p}**.`, `_**${p}**_`, 'docs//ops/staging.md', 'docs/./ops/staging.md',
      'docs\\ops\\staging.md', `[the doc](https://github.com/acme/private/blob/main/${p}#L3)`]) {
      expect(privateOnlyNeeds({ overlayGlobs: OVERLAY, body: `Edit ${text} now.`, acceptanceFiles: [], privateFiles: [], repos: ['acme/private'] }).unclear, text).toEqual([p]);
    }
    expect(needs('Edit **CLAUDE.md** now.').unclear).toEqual(['CLAUDE.md']);
    // A pattern in the text stays one.
    expect(needs('Edit docs/ops/** now.').unclear).toEqual(['docs/ops/**']);
    // A link into somebody else's repository is not this one's file.
    expect(needs(`See https://github.com/other/repo/blob/main/${p}`)).toEqual(NONE);
  });

  it('a private file written from the root, with a leading slash, is still that path', () => {
    for (const [body, path] of [
      ['Update `/docs/ops/staging.md` with a row.', 'docs/ops/staging.md'],
      ['[the runbook](/docs/ops/staging.md)', 'docs/ops/staging.md'],
      ['**/docs/ops/staging.md**', 'docs/ops/staging.md'],
      ['Extend /scripts/ops/seed.sh.', 'scripts/ops/seed.sh'],
      ['Follow /CLAUDE.md.', 'CLAUDE.md'],
    ] as const) expect(needs(body), body).toEqual({ paths: [], unclear: [path] });
  });

  it('a paragraph that only says there is nothing does not hold', () => {
    for (const what of [' none.', ' Nothing.', ' N/A', '\n- None', '\n\n**none**\n']) {
      expect(needs(`Left for a person (private paths, not built here):${what}`), what).toEqual(NONE);
    }
    expect(needs('Left for a person (private paths):\n- none\n- the ops runbook')).toEqual({ ...NONE, paragraph: true });
    expect(needs('Left for a person (private paths): nothing but the ops runbook')).toEqual({ ...NONE, paragraph: true });
  });

  it('a route is not a path', () => {
    for (const body of ['`/docs/ops/staging`', 'POST /docs/ops/hooks.md', 'POST docs/ops/hooks.md', 'GET `scripts/ops/x.sh`', 'Serve /scripts/ops/run.', 'Serve /src/a.ts']) expect(needs(body), body).toEqual(NONE);
    // The verb in a sentence is not the method.
    expect(needs('Delete docs/ops/a.md').unclear).toEqual(['docs/ops/a.md']);
  });

  it('the sentence names the paths, cuts a long list, and speaks of auto-merge only when it was on', () => {
    const text = privateNeedsSentence({ paths: Array.from({ length: 10 }, (_, i) => `docs/ops/${i}.md`), unclear: [] });
    expect(text).toMatch(/^Do not count this as finished yet\. .*docs\/ops\/0\.md.* and 2 more in the private repository/);
    expect(text).toContain('then merge on GitHub. A person merging there is how this ends: GitHub records who merged and which commit. There is no button to clear it, on purpose.');
    expect(text).not.toMatch(/auto-merge|split|null|undefined/i);
    expect(privateNeedsSentence({ paths: ['CLAUDE.md'], unclear: [] }, { armed: true })).toContain("GitHub's auto-merge was on");
    expect(privateNeedsSentence({ paths: ['CLAUDE.md'], unclear: [], split: true })).toContain('an earlier piece may already have done it');
  });
});
