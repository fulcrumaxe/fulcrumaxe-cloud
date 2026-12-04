import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listSourcePaths } from '../../test-guard/src/sourceFiles.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    ['node_modules', 'dist', '.next', '.claude'].includes(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx|mjs|js)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

describe('S2b / import boundary lint', () => {
  it('only @fx/model-call imports @fx/model-connection/keyAccess, and index.ts does not re-export it', () => {
    // Git's file list, not a directory walk: a web build's ignored workflow bundles inline other packages' source.
    const importers = listSourcePaths(ROOT, ['packages', 'apps'], ['node_modules', 'dist', '.next', '.claude'])
      .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
      .filter((f) => /(from|import)\s*\(?\s*['"][^'"]*keyAccess(\.js)?['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .filter((f) => !f.startsWith('packages/model-call/'));
    expect(importers).toEqual([]);
    expect(read('packages/model-connection/src/index.ts')).not.toMatch(/keyAccess|withOpenedKey/);
  });

  it('inside model-call only keyUse.ts imports keyAccess: every call, visionTurn.ts included, opens the key through it', () => {
    const own = walk(join(ROOT, 'packages/model-call/src')).filter((f) => /(from|import)\s*\(?\s*['"][^'"]*keyAccess(\.js)?['"]/.test(readFileSync(f, 'utf8')));
    expect(own.map((f) => relative(ROOT, f))).toEqual(['packages/model-call/src/keyUse.ts']);
    expect(readFileSync(join(ROOT, 'packages/model-call/src/visionTurn.ts'), 'utf8')).toContain("from './keyUse.js'");
  });

  it('no module-scope mutable state in the key-handling modules', () => {
    const files = [...walk(join(ROOT, 'packages/model-call/src')), join(ROOT, 'packages/model-connection/src/keyAccess.ts')];
    expect(files.length).toBeGreaterThanOrEqual(5);
    const state = /^(export\s+)?(let|var)\s|^(export\s+)?const\s.*=\s*(new\s+(Map|Set|WeakMap|WeakSet)\b|\{\}|\[\]|Object\.create\()/;
    for (const f of files) {
      const bad = readFileSync(f, 'utf8').split('\n').filter((l) => state.test(l));
      expect({ f: relative(ROOT, f), bad }).toEqual({ f: relative(ROOT, f), bad: [] });
    }
  });
});
