import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const SKIP = new Set(['node_modules', '.next', '.git', 'dist', 'coverage']);

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = path.join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/**
 * The interview's template text is served by one authenticated read for the person's own session and by nothing else. So no static asset (anything under a `public`
 * directory) and no JSON data file of the product tree may hold a template: a manifest is recognised by its question limit key beside a prompt.
 */
describe('no interview template text in a public file or static asset', () => {
  const files = [...walk(path.join(ROOT, 'apps'), []), ...walk(path.join(ROOT, 'packages'), [])];
  const marker = (text: string) => /"max_bytes"\s*:\s*\d/.test(text) && /"prompt"\s*:\s*"/.test(text);

  it('finds no manifest in any static asset or JSON file', () => {
    const asset = (f: string) => f.split(path.sep).includes('public') || f.endsWith('.json');
    const hits = files.filter((f) => asset(f) && !f.endsWith('pnpm-lock.yaml') && marker(readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f));
    expect(hits).toEqual([]);
  });

  it('recognises a manifest when one is there', () => {
    expect(marker('{"sections":[{"questions":[{"id":"q","prompt":"p","max_bytes":10}]}]}')).toBe(true);
    expect(marker('{"questions":[{"id":"q"}]}')).toBe(false);
  });
});
