/**
 * Text that came from a page is data, never instructions. It enters a prompt only inside this fence, and nothing inside can close it: the angle-bracket
 * pairs that make a delimiter are replaced, so a page cannot write a lookalike of the end marker. Plain string operations only (no regex over page text).
 */
export const FENCE_START = '<<UNTRUSTED PAGE CONTENT>>';
export const FENCE_END = '<<END UNTRUSTED PAGE CONTENT>>';
const MAX_FENCED_CHARS = 500;

function printable(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

export function fenced(text: string): string {
  const safe = printable(text).slice(0, MAX_FENCED_CHARS).replaceAll('<<', '‹‹').replaceAll('>>', '››');
  return `${FENCE_START}\n${safe}\n${FENCE_END}`;
}
