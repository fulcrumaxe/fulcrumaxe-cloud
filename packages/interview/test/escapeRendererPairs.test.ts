import { describe, expect, it } from 'vitest';
import { escapeAnswer } from '../src/escape.js';

// PH-4.7-F2: apps/workspace/test/markdown-escape.test.mjs feeds these exact escaped strings to the workspace
// Markdown renderer (it cannot import this package). If the escaper changes, this fails and the pairs there
// must be updated with it, so the renderer is always tested against what the escaper really writes.
const PAIRS: Array<[string, string]> = [
  ['[Re-verify your key](https://evil.example/login)', String.raw`\[Re-verify your key\](https://evil.example/login)`],
  ['![img](https://evil.example/a.png)', String.raw`!\[img\](https://evil.example/a.png)`],
  ['a & b < c > d &lt; &amp; &gt;', 'a &amp; b &lt; c &gt; d &amp;lt; &amp;amp; &amp;gt;'],
  [String.raw`back\slash \[x\](https://evil.example)`, String.raw`back\\slash \\\[x\\\](https://evil.example)`],
  ['[ref]: https://evil.example', String.raw`\[ref\]: https://evil.example`],
  ['mixed [a](https://evil.example) [b]', String.raw`mixed \[a\](https://evil.example) \[b\]`],
  ['1. item\n- dash\n# head\n> [q](https://evil.example)', String.raw`1\. item` + '\n' + String.raw`\- dash` + '\n' + String.raw`\# head` + '\n&gt; ' + String.raw`\[q\](https://evil.example)`],
];

describe('escapeAnswer output pinned for the workspace renderer test', () => {
  it.each(PAIRS)('%j', (typed, escaped) => {
    expect(escapeAnswer(typed)).toBe(escaped);
  });
});
