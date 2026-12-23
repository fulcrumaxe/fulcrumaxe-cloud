import { describe, expect, it } from 'vitest';
import { PUBLIC_CHANGE_REFUSAL_REASON, privatePathChangeSentence, publicChangeNextStep, publicChangeSentence,publishScanHaltSentence } from '../src/repos/publicChangeCopy.js';

describe('the card sentence for a change that edits private-only paths', () => {
  it('names the paths and what to change, and never says Build again (it would be refused the same way)', () => {
    for (const runtime of ['runner', 'sandbox', null]) {
      const s = publicChangeSentence('refused', 'private_path_change', runtime, ['docs/ops/plan.md', 'docs/ops/b.md']);
      expect(s).toBe(privatePathChangeSentence(['docs/ops/plan.md', 'docs/ops/b.md']));
      expect(s).toContain('docs/ops/plan.md, docs/ops/b.md');
      expect(s).toContain("Take them out of the Spec's file list");
      expect(s).not.toMatch(/Build again/);
      expect(s).not.toContain('must not be public');
    }
  });

  it('shows five paths and counts the rest', () => {
    const paths = Array.from({ length: 8 }, (_, i) => `docs/ops/f${i}.md`);
    const s = privatePathChangeSentence(paths);
    expect(s).toContain('docs/ops/f4.md and 3 more');
    expect(s).not.toContain('f5.md');
  });

  it('with no path known it still reads as a sentence', () => {
    expect(privatePathChangeSentence([])).toMatch(/^Refused: the change edits private-only paths, which the public repository never receives\./);
  });

  it('a real scan refusal keeps its own words', () => {
    expect(publicChangeSentence('refused', 'scan_refused', 'runner', ['docs/ops/x.md'])).toBe(`Refused: ${PUBLIC_CHANGE_REFUSAL_REASON.scan_refused}. Use Build again to try once more.`);
  });
});

describe('the sentence of an item halted for a refused public change', () => {
  it('names each refusal by place, with the rule key only for someone who may see it, five at most, and carries no other field of an entry', () => {
    const entry = (i: number) => ({ place: `apps/f${i}.ts:7`, rule_key: 'pricing.example.outputUsd', value: '4.25', content: 'const price = 4.25;' });
    const entries = Array.from({ length: 7 }, (_, i) => entry(i));
    const s = publishScanHaltSentence('scan_refused', entries, true);
    const placesOnly = publishScanHaltSentence('scan_refused', entries);
    expect(placesOnly).toContain('apps/f0.ts:7, apps/f1.ts:7');
    expect(placesOnly).not.toContain('pricing.example');
    expect(publishScanHaltSentence('scan_refused', [{ place: '-', rule_key: 'pricing.example.outputUsd' }])).not.toContain('pricing.example');
    expect(s).toContain('apps/f0.ts:7 (pricing.example.outputUsd)');
    expect(s).toContain('and 2 more');
    expect(s).not.toContain('apps/f5.ts');
    expect(s).not.toContain('4.25');
    expect(s).not.toContain('const price');
  });

  it('private paths keep their own words, which do not offer Build again', () => {
    const s = publishScanHaltSentence('private_path_change', [{ place: 'docs/ops/a.md', rule_key: 'overlay' }]);
    expect(s).toBe(privatePathChangeSentence(['docs/ops/a.md']));
  });

  it('with no entry stored it still reads as a sentence', () => {
    expect(publishScanHaltSentence('scan_identity_mismatch', [])).toContain(PUBLIC_CHANGE_REFUSAL_REASON.scan_identity_mismatch);
  });
});

describe('the next step on a card refused for something a newer main cures', () => {
  const at = new Date('2026-12-23T07:58:11Z');
  const step = (over: Partial<Parameters<typeof publicChangeNextStep>[0]> = {}) => publicChangeNextStep({ code: 'base_diverged', pushes: 1, autoAt: null, stacked: false, ...over });
  it('promises the one automatic try only while it can still come', () => {
    expect(step()).toMatch(/tries once more by itself/);
    for (const over of [{ pushes: 2 }, { stacked: true }, { pushes: 2, autoAt: at }]) expect(step(over), JSON.stringify(over)).not.toMatch(/tries once more/);
  });
  it('after it, says when it was made and that a person can press', () => {
    expect(step({ pushes: 2, autoAt: at })).toBe('The cloud tried once more by itself at 2026-12-23 07:58 UTC and was refused again. Press Try the push again, or close this item and start the change as a new one');
  });
  it('names no button once all three pushes are used', () => {
    expect(step({ pushes: 3, autoAt: at })).not.toMatch(/Try the push again/);
  });
});
