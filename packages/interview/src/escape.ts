/**
 * S4a: turns user or upload text into inert Markdown. Whatever it holds, the
 * result cannot open a heading, an HTML comment or tag, a thematic break, a
 * setext underline, a list item (and so nothing nested in one), a code fence,
 * a link, an image or a reference definition in the document it is placed in.
 *
 * Pure; each rule is its own step so a test can prove it is load-bearing.
 */

// Bidi controls and zero-width characters, which can disguise text. ZWNJ and
// ZWJ (U+200C, U+200D) are kept: some scripts and emoji need them, and they
// are not whitespace to any Markdown parser.
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// Everything a JS or Python line splitter treats as a line break, besides \n.
const LINE_BREAKS = /\r\n|[\r\v\f\x1c-\x1e\u0085\u2028\u2029]/g;

export function escapeAnswer(text: string): string {
  return text
    .replace(/\0/g, '')
    .replace(INVISIBLE, '')
    .replace(LINE_BREAKS, '\n')
    .replace(/\\/g, '\\\\') // before any step below adds a backslash, so `\[` in the input cannot cancel ours
    .replace(/&/g, '&amp;') // first, so the entities below survive
    .replace(/</g, '&lt;') // `<!--`, `<h2>`, any raw HTML
    .replace(/>/g, '&gt;') // `-->`, blockquote openers
    .replace(/[[\]]/g, '\\$&') // links, references and, since `![` needs a bare `[`, images
    .split('\n')
    .map(escapeLine)
    .join('\n');
}

function escapeLine(line: string): string {
  let out = line;
  // List marker, at any indent: `- x`, `+ x`, `* x`, `1. x`, `1) x`. Anything after it
  // would be parsed as a nested block (`- # x` is a heading, `- ```js` a fence).
  out = out.replace(/^([ \t]*)([-+*]|\d{1,9}[.)])(?=[ \t]|$)/, (_m, ws: string, mark: string) =>
    /^\d/.test(mark) ? `${ws}${mark.slice(0, -1)}\\${mark.slice(-1)}` : `${ws}\\${mark}`,
  );
  // ATX heading: `# x`, however it is indented.
  out = out.replace(/^([ \t]*)#/, '$1\\#');
  // Setext underline or thematic break: `---`, `===`, `***`, `- - -`.
  if (/^[ \t]*(?:[-=]+|(?:[-*_][ \t]*){3,})[ \t]*$/.test(out)) out = out.replace(/^([ \t]*)/, '$1\\');
  // Code fence: three or more backticks or tildes at the start of a line.
  out = out.replace(/^([ \t]*)(`{3,}|~{3,})/, '$1\\$2');
  return out;
}
