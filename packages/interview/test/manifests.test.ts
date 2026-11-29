import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterviewUnconfiguredError, MANIFEST_BUNDLE_ENV, listManifests, loadManifests } from '../src/index.js';
import { synthetic } from './fixtures/syntheticManifest.js';

describe('loadManifests, the deploy-time bundle [pure]', () => {
  let dir: string;
  const write = (name: string, content: unknown) => {
    const p = path.join(dir, name);
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
    return p;
  };
  const load = (p: string | undefined) => loadManifests({ [MANIFEST_BUNDLE_ENV]: p });
  const unconfigured = (p: string | undefined) => {
    try {
      load(p);
    } catch (e) {
      return e;
    }
    return undefined;
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'fx-interview-bundle-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('answers interview_unconfigured when no bundle is named, the file is missing, a symlink, a directory or not JSON', () => {
    write('real.json', [synthetic]);
    symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'link.json'));
    mkdirSync(path.join(dir, 'adir'));
    for (const p of [undefined, '', path.join(dir, 'missing.json'), path.join(dir, 'link.json'), path.join(dir, 'adir'), write('junk.json', 'not json')]) {
      expect(unconfigured(p), String(p)).toBeInstanceOf(InterviewUnconfiguredError);
      expect(unconfigured(p)).toMatchObject({ code: 'interview_unconfigured' });
    }
  });

  it('refuses a bundle that is the wrong shape, without echoing any of it', () => {
    const hostile = [
      [{ ...synthetic, id: 'Not Valid' }],
      [{ ...synthetic, sections: [] }],
      [{ ...synthetic, sections: [{ ...synthetic.sections[0], heading: 'two\nlines' }] }],
      [{ ...synthetic, sections: [{ ...synthetic.sections[0], required: 'yes' }] }],
      [{ ...synthetic, sections: [synthetic.sections[0], synthetic.sections[0]] }],
      [synthetic, synthetic],
      { manifests: 'x' },
    ];
    hostile.forEach((b, i) => {
      const e = unconfigured(write(`bad${i}.json`, b)) as InterviewUnconfiguredError;
      expect(e, String(i)).toBeInstanceOf(InterviewUnconfiguredError);
      expect(e.message).not.toContain('Alpha heading');
    });
  });

  it('refuses a bundle over 4 MiB that is otherwise valid, and accepts one just under it', () => {
    const pad = (n: number) => JSON.stringify([synthetic]) + ' '.repeat(n - JSON.stringify([synthetic]).length);
    expect(unconfigured(write('big.json', pad(4 * 1024 * 1024 + 1)))).toBeInstanceOf(InterviewUnconfiguredError);
    expect(load(write('edge.json', pad(4 * 1024 * 1024)))('prd', '1')).toEqual(synthetic);
  });

  it('does not block on a pipe at the path', () => {
    const fifo = path.join(dir, 'pipe.json');
    execFileSync('mkfifo', [fifo]);
    expect(unconfigured(fifo)).toBeInstanceOf(InterviewUnconfiguredError);
  });

  it('refuses every character the escaper folds into a line break in a heading or prompt', () => {
    for (const ch of ['\v', '\f', '\x1c', '\x1d', '\x1e', '\u0085', '\u2028', '\u2029']) {
      const q = { ...synthetic.sections[0]!.questions[0]!, prompt: `a${ch}# b` };
      expect(unconfigured(write('lb.json', [{ ...synthetic, sections: [{ ...synthetic.sections[0], questions: [q] }] }])), JSON.stringify(ch)).toBeInstanceOf(InterviewUnconfiguredError);
    }
  });

  it('serves the manifests of a good bundle by id and version, as a list or as { manifests }', () => {
    for (const b of [[synthetic], { manifests: [synthetic] }]) {
      const find = load(write('good.json', b));
      expect(find('prd', '1')).toEqual(synthetic);
      expect(find('prd', '2')).toBeUndefined();
      expect(find('other', '1')).toBeUndefined();
    }
  });

  it('lists the templates by title with nothing else, falls back to the id, and refuses what loadManifests refuses', () => {
    const bare = { ...synthetic, id: 'alpha-doc', title: undefined };
    const list = listManifests({ [MANIFEST_BUNDLE_ENV]: write('list.json', [synthetic, bare]) });
    expect(list).toEqual([{ id: 'alpha-doc', version: '1', title: 'alpha-doc' }, { id: 'prd', version: '1', title: 'Product requirements' }]);
    expect(Object.keys(list[0]!).sort()).toEqual(['id', 'title', 'version']);
    expect(() => listManifests({})).toThrow(InterviewUnconfiguredError);
    expect(() => listManifests({ [MANIFEST_BUNDLE_ENV]: write('badtitle.json', [{ ...synthetic, title: 'two\nlines' }]) })).toThrow(InterviewUnconfiguredError);
    const q = { ...synthetic.sections[0]!.questions[0]!, why: 'two\nlines' };
    expect(() => loadManifests({ [MANIFEST_BUNDLE_ENV]: write('badwhy.json', [{ ...synthetic, sections: [{ ...synthetic.sections[0], questions: [q] }] }]) })).toThrow(InterviewUnconfiguredError);
  });

  it('keeps manifest text out of every public file: no manifest-shaped file under src, and no template JSON beside the sources', () => {
    const root = path.join(__dirname, '..');
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : files(path.join(d, e.name))) : [path.join(d, e.name)]));
    for (const f of files(path.join(root, 'src'))) {
      expect(f.endsWith('.json'), f).toBe(false);
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/"max_bytes"|max_bytes:\s*\d+\s*}/);
    }
    expect(statSync(path.join(root, 'package.json')).isFile()).toBe(true);
    expect(readdirSync(root).filter((n) => n.endsWith('.json') && n !== 'package.json' && n !== 'tsconfig.json')).toEqual([]);
  });
});
