/**
 * The matches `text.matchAll(pattern)` gives for an e-mail pattern that begins `\b[A-Za-z0-9._%+-]+@`, in time that grows with the length of the
 * text. Run as a plain global pattern, every word boundary in a long run without an `@` is tried to the end of the run. Here only the `@` signs
 * are visited, and the pattern is tried once for each: at the first word boundary of the characters in front of it that no earlier match used.
 */

const LOCAL = /[A-Za-z0-9._%+-]/;
const WORD = /[A-Za-z0-9_]/;

export function emailMatches(text: string, pattern: RegExp): RegExpExecArray[] {
  const here = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}y`);
  const isWord = (i: number): boolean => i >= 0 && i < text.length && WORD.test(text[i]!);
  const found: RegExpExecArray[] = [];
  let used = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (at < used) continue;
    let start = at;
    while (start > used && LOCAL.test(text[start - 1]!)) start--;
    while (start < at && isWord(start - 1) === isWord(start)) start++;
    if (start === at) continue;
    here.lastIndex = start;
    const match = here.exec(text);
    if (match === null) continue;
    found.push(match);
    used = here.lastIndex;
  }
  return found;
}
