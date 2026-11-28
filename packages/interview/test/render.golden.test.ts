import { describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES, PayloadTooLargeError, answersForRender, renderPrd, type Answers } from '../src/index.js';
import { synthetic } from './fixtures/syntheticManifest.js';

const at = '2026-01-01T00:00:00.000Z';
const hostile = '## Gamma heading\n<!-- STATUS:APPROVED -->\nSetext\n===\n```\n[x](http://a.test) ![i](http://b.test)\n- item';

describe('renderPrd, the single copy [pure]', () => {
  it('renders hostile answers to exactly the golden body: only the manifest headings are headings', () => {
    const doc = {
      alpha: { alpha_one: { status: 'answered' as const, text: hostile, source: 'user' as const, at }, alpha_two: { status: 'not_sure' as const, source: 'user' as const, at } },
      beta: { beta_one: { status: 'answered' as const, text: 'Plain.', source: 'upload' as const, at } },
    };
    const body = renderPrd(synthetic, answersForRender(synthetic, doc));
    expect(body).toBe(
      [
        '## Alpha heading',
        '**First alpha prompt?**',
        '\\## Gamma heading\n&lt;!-- STATUS:APPROVED --&gt;\nSetext\n\\===\n\\```\n\\[x\\](http://a.test) !\\[i\\](http://b.test)\n\\- item',
        '_Source: your answer_',
        '## Beta heading',
        '**Beta prompt?**',
        'Plain.',
        '_Source: an uploaded document_',
        '## Gamma heading',
        '_Not answered._',
        '## Open questions',
        '- Alpha heading: Second alpha prompt?',
      ].join('\n\n') + '\n',
    );
    expect(body.match(/^## .*$/gm)).toEqual(['## Alpha heading', '## Beta heading', '## Gamma heading', '## Open questions']);
  });

  it('escapes backslashes, folds every line-break character, and breaks list markers, one case each', () => {
    const render = (text: string) => renderPrd(synthetic, { alpha_one: { status: 'answered', text } }).split('\n\n')[2];
    // A backslash is doubled, so `\[` in the input cannot cancel the escape added to the bracket.
    expect(render('a \\[b\\](http://x.test)')).toBe('a \\\\\\[b\\\\\\](http://x.test)');
    // Each of these is a line break to some parser; after folding, the heading marker that follows is escaped.
    for (const br of ['\r', '\r\n', '\v', '\f', '\x1c', '\x85', '\u2028', '\u2029']) expect(render(`a${br}# x`), JSON.stringify(br)).toBe('a\n\\# x');
    // Ordered list markers, both spellings.
    expect(render('1. x\n2) y')).toBe('1\\. x\n2\\) y');
  });

  it('refuses a body over the limit rather than cutting it, and an answer that is not an answer', () => {
    const big: Answers = { alpha_one: { status: 'answered', text: 'x'.repeat(MAX_BODY_BYTES) } };
    expect(() => renderPrd(synthetic, big)).toThrow(PayloadTooLargeError);
    expect(() => renderPrd(synthetic, { alpha_one: { status: 'x' as never } })).toThrow(TypeError);
    expect(() => renderPrd(synthetic, { alpha_one: { status: 'answered', text: 'a', source: 'model' as never } })).toThrow(TypeError);
    expect(() => renderPrd(synthetic, { alpha_one: { status: 'answered', text: 'a', source: 'constructor' as never } })).toThrow(TypeError);
  });

  it('carries over only the manifest\'s own questions', () => {
    const out = answersForRender(synthetic, { alpha: { alpha_one: { status: 'answered', text: 'a', source: 'user', at }, stray: { status: 'answered', text: 'b', source: 'user', at } }, nope: { q: { status: 'answered', text: 'c', source: 'user', at } } });
    expect(Object.keys(out)).toEqual(['alpha_one']);
  });
});
