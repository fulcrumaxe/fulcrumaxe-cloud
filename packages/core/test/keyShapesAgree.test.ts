import { hasHighConfidenceSecret, redactShapes } from '@fulcrumaxe/runner-protocol';
import { describe, expect, it } from 'vitest';
import { redactEventText } from '../src/events/redact.js';

// Made-up values, built from parts so that no secret scan takes this file for one.
const TAIL = ['Q7m2Xk9p', 'L4vN8rT1', 'wZ6cY3hB', 'd5Fj0GsA', 'e2Ku9MnP'].join('');

/** The lists that mask are not one list, so they are held together by what they do. */
describe('D#6: the masks agree on these key forms', () => {
  it.each([
    // A Google key stands in many web apps' own config by design: it is masked and never refuses anything.
    ['a Google API key', ['AIza', TAIL.slice(0, 35)].join(''), false],
    ['a GitLab token', ['glpat', TAIL.slice(0, 20)].join('-'), true],
    ['an npm token', ['npm', TAIL.slice(0, 36)].join('_'), true],
  ])('%s is masked by each', (_name, key, refuses) => {
    for (const text of [`key ${key} here`, `KEY_VALUE=${key}`]) {
      expect(redactShapes(text)).not.toContain(key);
      expect(redactEventText(text)).not.toContain(key);
      expect(hasHighConfidenceSecret(text)).toBe(refuses);
    }
  });
});
