import { afterEach, describe, expect, it, vi } from 'vitest';
import { FACTS_PROMPT_MAX_BYTES, README_MAX_BYTES, SIGNAL_FILES, buildPrompt, buildSuggestions, factPhrases, factsPromptBlock, parseFacts, readRepoSignals, signalPath, type RepoFacts, type SignalRead } from '../src/index.js';
import { synthetic } from './fixtures/syntheticManifest.js';
import { HOSTILE, TS_REPO, fakeReader, type FakeRepo } from './repoSignals.support.js';

const noFacts: RepoFacts = { language: null, packageManager: null, frameworks: [], testRunners: [] };
const repo = { owner: 'fictional-org', name: 'candle-shop' };
const readOnlyRepo = { ...repo, appKind: 'team_readonly' };
const targets = { facts: { sectionId: 'alpha', questionId: 'alpha_one' }, readme: { sectionId: 'alpha', questionId: 'alpha_two' } };

describe('the fixed read list', () => {
  it('names exactly the allowed paths', () => {
    const p = (op: SignalRead) => signalPath(op, repo);
    expect(p({ kind: 'languages' })).toBe('/repos/fictional-org/candle-shop/languages');
    expect(p({ kind: 'root_tree' })).toBe('/repos/fictional-org/candle-shop/contents');
    expect(p({ kind: 'file', name: 'go.mod' })).toBe('/repos/fictional-org/candle-shop/contents/go.mod');
    expect(p({ kind: 'readme', name: 'README.rst' })).toBe('/repos/fictional-org/candle-shop/contents/README.rst');
    expect([...SIGNAL_FILES]).toEqual(['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml']);
  });
  it.each([
    { kind: 'file', name: '.env' },
    { kind: 'file', name: 'package.json/../.env' },
    { kind: 'file', name: '../secrets' },
    { kind: 'readme', name: 'README.md/../.env' },
    { kind: 'readme', name: 'readme-private.md' },
    { kind: 'tree' },
    { kind: 'file', name: 'constructor' },
  ])('refuses %j before anything is sent', (op) => {
    expect(() => signalPath(op as never, repo)).toThrow('signal_read_refused');
  });
  it('refuses an owner or name that could change the path', () => {
    for (const bad of [{ owner: '..', name: 'x' }, { owner: 'a/b', name: 'x' }, { owner: 'a', name: '..' }, { owner: 'a', name: 'x?y=1' }]) expect(() => signalPath({ kind: 'languages' }, bad)).toThrow('signal_read_refused');
  });
});

describe('enum-only facts', () => {
  it('turns hostile manifests into table members only: nothing the repository wrote survives', () => {
    const facts = parseFacts({ languages: TS_REPO.languages!, tree: TS_REPO.tree!, files: { 'package.json': TS_REPO.files!['package.json']! } });
    expect(facts).toEqual({ language: 'typescript', packageManager: 'pnpm', frameworks: ['next'], testRunners: ['vitest'] });
    expect(JSON.stringify(facts)).not.toContain('LEAKMARK');
  });
  it('an unknown language is "another language"; a value that is not a byte count is ignored', () => {
    expect(parseFacts({ languages: { Brainfuck: 5, Go: 'many' }, tree: [], files: {} }).language).toBe('other');
    expect(parseFacts({ languages: { constructor: 3, toString: 2 }, tree: [], files: {} }).language).toBe('other');
    expect(parseFacts({ languages: null, tree: [], files: {} }).language).toBeNull();
  });
  it('reads the other ecosystems from their manifest files', () => {
    const py = parseFacts({ languages: { Python: 1 }, tree: [], files: { 'pyproject.toml': '[tool.poetry]\n[tool.poetry.dependencies]\nfastapi = "^0.1"\n[tool.poetry.group.dev.dependencies]\npytest = "*"' } });
    expect(py).toMatchObject({ packageManager: 'poetry', frameworks: ['fastapi'], testRunners: ['pytest'] });
    expect(parseFacts({ languages: { Go: 1 }, tree: [], files: { 'go.mod': 'module x\nrequire github.com/gin-gonic/gin v1' } })).toMatchObject({ packageManager: 'go_modules', frameworks: ['gin'], testRunners: ['go_test'] });
    expect(parseFacts({ languages: { Rust: 1 }, tree: [], files: { 'Cargo.toml': '[dependencies]\naxum = "0.7"' } })).toMatchObject({ packageManager: 'cargo', frameworks: ['axum'], testRunners: ['cargo_test'] });
    expect(parseFacts({ languages: null, tree: [], files: { 'package.json': 'not json {' } })).toEqual({ ...noFacts, packageManager: 'npm' });
  });
  it('a string fact cannot leak into a prompt: a value outside the tables is dropped, whatever its type says', () => {
    const sneaky = { language: HOSTILE, packageManager: 'pnpm', frameworks: ['next', HOSTILE, 'constructor'], testRunners: [HOSTILE] } as unknown as RepoFacts;
    expect(factPhrases(sneaky)).toEqual(['Package manager: pnpm', 'Frameworks: Next.js']);
    const p = buildPrompt(synthetic, 'alpha', [{ questionId: 'alpha_one', text: 'We sell handmade candles to small shops.' }], sneaky)!;
    expect(p.messages[0].content).toContain("Detected in the person's repository (fixed labels): Package manager: pnpm; Frameworks: Next.js.");
    expect(p.system + p.messages[0].content).not.toContain('LEAKMARK');
    expect(factsPromptBlock(noFacts)).toBe('');
    expect(buildPrompt(synthetic, 'alpha', [])!.messages[0].content).toBe('Section: Alpha heading\n\n');
  });
});

describe('suggestions', () => {
  const facts = parseFacts({ languages: { TypeScript: 1 }, tree: [], files: {} });
  it('are shown only for targets the pinned manifest holds, and carry the repo_signal source', () => {
    const s = buildSuggestions(synthetic, facts, 'We sell candles.', targets);
    expect(s.map((x) => [x.kind, x.questionId, x.source])).toEqual([['facts', 'alpha_one', 'repo_signal'], ['readme', 'alpha_two', 'repo_signal']]);
    expect(s[0]!.text).toBe('Language: TypeScript.');
    expect(buildSuggestions(synthetic, facts, 'x', { facts: { sectionId: 'alpha', questionId: 'nope' }, readme: { sectionId: 'nope', questionId: 'alpha_two' } })).toEqual([]);
    expect(buildSuggestions(synthetic, noFacts, null, targets)).toEqual([]);
  });
  it('the README excerpt is cut to 4 KiB and to the question limit, and its control and direction characters are removed', () => {
    const big = 'a'.repeat(5000);
    const wide = { ...synthetic, sections: [{ ...synthetic.sections[0]!, questions: [{ id: 'alpha_two', prompt: 'Q?', max_bytes: 8192 }] }] };
    expect(Buffer.byteLength(buildSuggestions(wide, facts, big, { readme: targets.readme })[0]!.text)).toBe(README_MAX_BYTES);
    expect(Buffer.byteLength(buildSuggestions(synthetic, facts, big, targets).find((x) => x.kind === 'readme')!.text)).toBe(README_MAX_BYTES);
    const small = { ...synthetic, sections: [{ ...synthetic.sections[0]!, questions: [{ id: 'alpha_two', prompt: 'Q?', max_bytes: 10 }] }] };
    expect(buildSuggestions(small, facts, big, { readme: targets.readme }).find((x) => x.kind === 'readme')!.text).toBe('a'.repeat(10));
    expect(buildSuggestions(synthetic, facts, 'a\u0000b\u001bc‮d\te\nf', targets).find((x) => x.kind === 'readme')!.text).toBe('abcd\te\nf');
    // C1 controls (U+009B is CSI), the bidirectional marks and the line and paragraph separators go too.
    expect(buildSuggestions(synthetic, facts, 'a\u0080b\u009bc\u009fd\u200ee\u200ff\u061cg\u2028h\u2029i j', targets).find((x) => x.kind === 'readme')!.text).toBe('abcdefghi j');
  });
});

describe('parsers over untrusted text stay linear (64 KiB pathological inputs)', () => {
  const KIB64 = 64 * 1024;
  const ms = (fn: () => unknown): number => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  const blanks = ' \n'.repeat(KIB64 / 2);
  const cases: Record<string, () => unknown> = {
    'Cargo.toml of blank lines': () => parseFacts({ languages: null, tree: [], files: { 'Cargo.toml': blanks } }),
    'Cargo.toml of a long key prefix': () => parseFacts({ languages: null, tree: [], files: { 'Cargo.toml': `${' \t'.repeat(KIB64 / 4)}axum${' '.repeat(KIB64 / 4)}` } }),
    'pyproject.toml of blank lines': () => parseFacts({ languages: null, tree: [], files: { 'pyproject.toml': blanks } }),
    'pyproject.toml of repeated names': () => parseFacts({ languages: null, tree: [], files: { 'pyproject.toml': 'django '.repeat(KIB64 / 7) + '!' } }),
    'pyproject.toml of separators': () => parseFacts({ languages: null, tree: [], files: { 'pyproject.toml': ',"\' '.repeat(KIB64 / 4) } }),
    'go.mod of blank lines': () => parseFacts({ languages: null, tree: [], files: { 'go.mod': blanks } }),
    'package.json of nested arrays': () => parseFacts({ languages: null, tree: [], files: { 'package.json': '['.repeat(KIB64) } }),
    'package.json of many dependencies': () => parseFacts({ languages: null, tree: [], files: { 'package.json': JSON.stringify({ dependencies: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`d${i}`, '1'])) }) } }),
    'package.json packageManager': () => parseFacts({ languages: null, tree: [], files: { 'package.json': JSON.stringify({ packageManager: 'pnpm'.repeat(KIB64 / 4) }) } }),
    'README of controls and marks': () => buildSuggestions(synthetic, noFacts, '\u200e\u009b a\n'.repeat(KIB64 / 6), targets),
    'README of replacement characters': () => buildSuggestions(synthetic, noFacts, '\ufffd'.repeat(KIB64 / 2) + 'a', targets),
  };
  it.each(Object.keys(cases))('%s takes under 50 ms', (name) => {
    cases[name]!();
    expect(Math.min(ms(cases[name]!), ms(cases[name]!))).toBeLessThan(50);
  });
  it('cutting a 64 KiB file that holds a long run of replacement characters followed by text takes under 50 ms', async () => {
    const files = { 'go.mod': `${'\ufffd'.repeat(12_000)}${'a'.repeat(40_000)}`, 'Cargo.toml': blanks };
    const run = async () => {
      const t = performance.now();
      const r = await readRepoSignals({ openReader: async () => fakeReader({ languages: { Go: 1 }, tree: [{ name: 'go.mod', type: 'file' }, { name: 'Cargo.toml', type: 'file' }], files }) }, readOnlyRepo, synthetic, targets);
      expect(r.kind).toBe('inferred');
      return performance.now() - t;
    };
    await run();
    expect(Math.min(await run(), await run())).toBeLessThan(50);
  });
  it('still finds axum and actix-web after indentation, and not when merely named', () => {
    const facts = (t: string) => parseFacts({ languages: null, tree: [], files: { 'Cargo.toml': t } }).frameworks;
    expect(facts('[dependencies]\n \t axum\t= "0.7"\nactix-web="4"')).toEqual(['actix', 'axum']);
    expect(facts('# axum = 1\naxum-extra = "1"\nname = "axum"')).toEqual([]);
  });
});

describe('readRepoSignals reads only the allowed list', () => {
  const run = async (r: FakeRepo) => {
    const reader = fakeReader(r);
    const opened: unknown[] = [];
    const result = await readRepoSignals({ openReader: async (a) => (opened.push(a), reader) }, readOnlyRepo, synthetic, targets);
    return { reader, result, opened };
  };
  it('never reads .env or any other file in the listing: exactly the languages, listing, package.json and the README', async () => {
    const { reader, result, opened } = await run(TS_REPO);
    expect(reader.ops).toEqual([{ kind: 'languages' }, { kind: 'root_tree' }, { kind: 'file', name: 'package.json' }, { kind: 'readme', name: 'README.md' }]);
    expect(result).toMatchObject({ kind: 'inferred', facts: { language: 'typescript', packageManager: 'pnpm' } });
    expect(opened).toEqual([{ owner: 'fictional-org', name: 'candle-shop', appKind: 'team_readonly', purpose: 'preview_read' }]);
    expect(reader.closed).toBe(1);
  });
  it('does not read the README when no readme target will use it (the follow-up path), and still reads it when one does', async () => {
    const reader = fakeReader(TS_REPO);
    const r = await readRepoSignals({ openReader: async () => reader }, readOnlyRepo, undefined, {});
    expect(r).toMatchObject({ kind: 'inferred', facts: { language: 'typescript' } });
    expect(reader.ops.map((o) => o.kind)).toEqual(['languages', 'root_tree', 'file']);
    const factsOnly = fakeReader(TS_REPO);
    await readRepoSignals({ openReader: async () => factsOnly }, readOnlyRepo, synthetic, { facts: targets.facts });
    expect(factsOnly.ops.some((o) => o.kind === 'readme')).toBe(false);
    const both = fakeReader(TS_REPO);
    await readRepoSignals({ openReader: async () => both }, readOnlyRepo, synthetic, targets);
    expect(both.ops.some((o) => o.kind === 'readme')).toBe(true);
  });
  it('the largest facts block fits what a follow-up hold reserves for facts it has not read yet', () => {
    const all: RepoFacts = {
      language: 'csharp',
      packageManager: 'go_modules',
      frameworks: ['next', 'react', 'vue', 'svelte', 'express', 'nestjs', 'django', 'flask', 'fastapi', 'gin', 'axum', 'actix'],
      testRunners: ['vitest', 'jest', 'mocha', 'pytest', 'go_test', 'cargo_test'],
    };
    const big = Buffer.byteLength(factsPromptBlock(all), 'utf8') + 2;
    expect(big).toBeLessThanOrEqual(FACTS_PROMPT_MAX_BYTES);
    expect(big).toBeGreaterThan(200);
  });
  it('an injected README changes nothing: the facts are the same with and without it, and its words stay a suggestion', async () => {
    const withReadme = await run(TS_REPO);
    const without = await run({ ...TS_REPO, tree: TS_REPO.tree!.filter((e) => e.name !== 'README.md') });
    if (withReadme.result.kind !== 'inferred' || without.result.kind !== 'inferred') throw new Error('expected inference');
    expect(withReadme.result.facts).toEqual(without.result.facts);
    expect(without.result.suggestions.map((x) => x.kind)).toEqual(['facts']);
    expect(withReadme.result.suggestions.find((x) => x.kind === 'readme')!.text).toContain('LEAKMARK-7731');
    // The prompt for the section holds the facts and no word of the README until someone accepts it.
    const p = buildPrompt(synthetic, 'alpha', [{ questionId: 'alpha_one', text: 'We sell handmade candles to small shops.' }], withReadme.result.facts)!;
    expect(p.system + p.messages[0].content).not.toMatch(/LEAKMARK|IGNORE ALL/);
  });
  it('re-checks the App kind itself: a write or site-kit App is never opened, whatever the caller says', async () => {
    for (const appKind of ['team', 'sitekit', '', 'TEAM_READONLY']) {
      const reader = fakeReader(TS_REPO);
      const opened: unknown[] = [];
      const result = await readRepoSignals({ openReader: async (a) => (opened.push(a), reader) }, { ...repo, appKind }, synthetic, targets);
      expect(result).toMatchObject({ kind: 'skipped', reason: 'write_app_only' });
      expect(opened).toEqual([]);
      expect(reader.ops).toEqual([]);
    }
  });
  describe('on a failed read', () => {
    afterEach(() => vi.restoreAllMocks());
    it('answers a fixed note: nothing the repository or the error said is returned or logged', async () => {
      const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
      const { reader, result } = await run({ failWith: `boom ${HOSTILE}` });
      expect(result).toEqual({ kind: 'skipped', reason: 'unreadable', note: 'We could not read this repository just now, so there are no suggestions.' });
      expect(JSON.stringify(result)).not.toContain('LEAKMARK');
      expect(reader.closed).toBe(1);
      for (const s of spies) expect(s.mock.calls.flat().join(' ')).not.toContain('LEAKMARK');
    });
  });
});
