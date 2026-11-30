import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { InterviewUnconfiguredError, MANIFEST_BUNDLE_ENV, listManifests, loadManifests } from '../src/index.js';
import { bundleCandidates } from '../src/manifests.js';
import { synthetic } from './fixtures/syntheticManifest.js';

describe('bundle path resolution [pure]', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fu348p-bundle-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = JSON.stringify([synthetic]);
  const inDir = <T>(fn: () => T): T => {
    const prev = process.cwd();
    process.chdir(dir);
    try {
      return fn();
    } finally {
      process.chdir(prev);
    }
  };

  it('an absolute path is the only candidate', () => {
    expect(bundleCandidates('/fictional/place/b.json', '/srv/app')).toEqual(['/fictional/place/b.json']);
  });
  it('a relative path is tried against the working directory, then apps/web under it', () => {
    expect(bundleCandidates('b.json', '/srv/app')).toEqual(['/srv/app/b.json', '/srv/app/apps/web/b.json']);
  });
  it('an absolute path still loads', () => {
    writeFileSync(path.join(dir, 'abs.json'), bundle);
    expect(loadManifests({ [MANIFEST_BUNDLE_ENV]: path.join(dir, 'abs.json') })(synthetic.id, synthetic.version)?.id).toBe(synthetic.id);
  });
  it('a relative path is read from the working directory', () => {
    writeFileSync(path.join(dir, 'b.json'), bundle);
    expect(inDir(() => loadManifests({ [MANIFEST_BUNDLE_ENV]: 'b.json' })(synthetic.id, synthetic.version)?.id)).toBe(synthetic.id);
  });
  it('a relative path falls back to apps/web under the working directory', () => {
    mkdirSync(path.join(dir, 'apps', 'web'), { recursive: true });
    writeFileSync(path.join(dir, 'apps', 'web', 'c.json'), bundle);
    expect(inDir(() => listManifests({ [MANIFEST_BUNDLE_ENV]: 'c.json' }))).toHaveLength(1);
  });
  it('a missing relative file and an unset value stay "not set up"', () => {
    inDir(() => {
      expect(() => loadManifests({ [MANIFEST_BUNDLE_ENV]: 'nope.json' })).toThrow(InterviewUnconfiguredError);
      expect(() => loadManifests({})).toThrow(/no manifest bundle is configured/);
    });
  });
  it('a symlink is still refused when reached by a relative path', () => {
    writeFileSync(path.join(dir, 'real.json'), bundle);
    symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'link.json'));
    inDir(() => expect(() => loadManifests({ [MANIFEST_BUNDLE_ENV]: 'link.json' })).toThrow(InterviewUnconfiguredError));
  });
});
