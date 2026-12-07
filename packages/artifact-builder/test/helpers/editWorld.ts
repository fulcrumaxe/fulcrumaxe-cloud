import { expect } from 'vitest';

/**
 * Golden pages for the edit tests. They are written the way a person (or a model) leaves a page, so a rewrite that "tidies" it shows: tabs, trailing spaces, blank-line
 * runs, a CRLF page, non-ASCII text. Each must pass the artifact validator (it trims, so none has leading or trailing whitespace).
 */
export const GOLDEN_PAGES: Record<string, string> = {
  landing: [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '\t<meta charset="utf-8">',
    '\t<title>Café Brun</title>',
    '\t<style>',
    '\t\t:root{--ink:#222;--gap:1rem}',
    '\t\tbody  {  margin:0;   color:var(--ink)  }   ',
    '\t</style>',
    '</head>',
    '<body>',
    '\t<h1>Welcome to Café Brun</h1>   ',
    '',
    '',
    '\t<p>Open 7 to 5, every day.</p>',
    '\t<h2>Contact</h2>',
    '\t<p>Call us on 555 0100</p>',
    '</body>',
    '</html>',
  ].join('\n'),
  counter: [
    '<!doctype html>',
    '<html lang="en"><head><title>Counter</title><style>button{padding:.5em 1em}</style></head>',
    '<body>',
    '  <h1 id="n">0</h1>',
    '  <button id="plus">+</button> <button id="reset">Reset</button>',
    '  <script>',
    '    var n = +localStorage.getItem("n") || 0;',
    '    function show(){ document.getElementById("n").textContent = n; }',
    '    document.getElementById("plus").onclick = function(){ n += 1; localStorage.setItem("n", n); show(); };',
    '    document.getElementById("reset").onclick = function(){ n = 0; localStorage.setItem("n", n); show(); };',
    '    show();',
    '  </script>',
    '</body></html>',
  ].join('\n'),
  // CRLF line endings throughout.
  todo: [
    '<!doctype html>',
    '<html lang="en">',
    '<head><title>Todo</title></head>',
    '<body>',
    '<h1>Todo</h1>',
    '<form id="f"><label>Item <input id="i"></label> <button>Add</button></form>',
    '<ul id="l"></ul>',
    '<script>',
    'document.getElementById("f").onsubmit = function (e) {',
    '  e.preventDefault();',
    '  var li = document.createElement("li");',
    '  li.textContent = document.getElementById("i").value;',
    '  document.getElementById("l").appendChild(li);',
    '};',
    '</script>',
    '</body>',
    '</html>',
  ].join('\r\n'),
};

/** What the fake model answers for each golden request: one anchored edit, as the skill asks. The anchors are written in the page's own line ending. */
export const GOLDEN_REPLIES: Record<string, { search: string; replace: string }> = {
  landing: { search: '\t<h1>Welcome to Café Brun</h1>   ', replace: '\t<h1>Fresh bread daily</h1>   ' },
  counter: { search: 'n += 1;', replace: 'n += 5;' },
  todo: { search: '<h1>Todo</h1>', replace: '<h1>Todo</h1>\r\n<p>Press Enter to add.</p>' },
};

/** The model's reply for some edits: blocks with LF line ends, as a model writes them (the editor re-joins with the page's own ending). */
export const blocks = (...edits: { search: string; replace: string }[]): string =>
  edits.map((e) => `<<<<<<< SEARCH\n${e.search.replace(/\r\n/g, '\n')}\n=======\n${e.replace.replace(/\r\n/g, '\n')}\n>>>>>>> REPLACE`).join('\n\n');

/**
 * The byte-identical diff test: `after` must equal `before` with ONE range replaced. Everything before the range, and everything after it, is compared as bytes;
 * the range itself must be exactly the replacement. Any moved, re-indented or re-emitted byte elsewhere fails.
 */
export function expectOnlyRangeChanged(before: string, after: string, search: string, replace: string): void {
  const at = before.indexOf(search);
  expect(at, 'the search text is in the old page').toBeGreaterThanOrEqual(0);
  const b = Buffer.from(before);
  const a = Buffer.from(after);
  const head = Buffer.byteLength(before.slice(0, at));
  const tail = Buffer.byteLength(before.slice(at + search.length));
  expect(a.subarray(0, head).equals(b.subarray(0, head)), 'bytes before the edit are unchanged').toBe(true);
  expect(a.subarray(a.length - tail).equals(b.subarray(b.length - tail)), 'bytes after the edit are unchanged').toBe(true);
  expect(a.subarray(head, a.length - tail).toString('utf8'), 'the edited range is exactly the replacement').toBe(replace);
}

/** What a whole-file rewrite does to a page: the edit made, and the rest "tidied" (tabs to spaces, trailing spaces and blank-line runs gone, CRLF to LF). */
export const rewriteWholeFile = (before: string, search: string, replace: string): string =>
  before.replace(search, replace).replace(/\r\n/g, '\n').replace(/\t/g, '  ').replace(/[ ]+\n/g, '\n').replace(/\n{2,}/g, '\n');
