import { describe, expect, it } from 'vitest';
import { ARTIFACT_MAX_BYTES, extractHtml, validateArtifact } from '../src/index.js';

// Model output is untrusted and the validator is synchronous: a page at the size cap must be judged in linear time, whatever its shape.
const BUDGET_MS = 1000;
const OPEN = '<!doctype html><html><head><title>t</title></head><body>';
const CLOSE = '</body></html>';
/** A page of exactly the cap (or a hair under) built by repeating `unit`; the unit has no closing `>` in the shapes that matter. */
const atCap = (unit: string, tail = ''): string => {
  const room = ARTIFACT_MAX_BYTES - OPEN.length - CLOSE.length - tail.length - 8;
  return OPEN + unit.repeat(Math.floor(room / unit.length)) + tail + CLOSE;
};
const timed = (html: string) => {
  expect(new TextEncoder().encode(html).byteLength).toBeLessThanOrEqual(ARTIFACT_MAX_BYTES);
  const t0 = performance.now();
  const r = validateArtifact(html, 'Demo', { declaredHosts: ['cdn.example.com'] });
  const ms = performance.now() - t0;
  return { r, ms };
};

describe('validateArtifact stays linear at the size cap', () => {
  it.each([
    ['many unclosed <link rel=stylesheet  (the host scan)', atCap('<link rel=stylesheet ')],
    ['many unclosed <link rel=stylesheet href= with a value', atCap('<link rel=stylesheet href=a ')],
    ['many unclosed <script src= tags', atCap('<script src=x ')],
    ['one huge <link> tag of rel=stylesheet repeats', OPEN + '<link ' + 'rel=stylesheet '.repeat(16000) + '>' + CLOSE],
    ['one huge <link> tag of href= repeats after a rel', OPEN + '<link rel=stylesheet ' + 'href= '.repeat(35000) + '>' + CLOSE],
    ['one huge unclosed tag with no > at all', OPEN + '<link rel=stylesheet ' + 'x'.repeat(250000) + CLOSE],
    ['one huge <img> tag of src=" repeats', OPEN + '<img ' + 'src="'.repeat(45000) + '>' + CLOSE],
    ['many unclosed <meta tags (the http-equiv rule)', atCap('<meta ')],
    ['one huge <meta> tag', OPEN + '<meta ' + 'content '.repeat(30000) + '>' + CLOSE],
    ['many unclosed <form tags (the action rule)', atCap('<form ')],
    ['one huge <form> tag of action repeats', OPEN + '<form ' + 'action '.repeat(30000) + '>' + CLOSE],
    ['many unclosed <a tags (the anchor rule)', atCap('<a ')],
    ['many unclosed <img tags (the reference loop)', atCap('<img ')],
    ['many unclosed <img src= tags', atCap('<img src=')],
    ['many unclosed <use xlink:href= tags', atCap('<use xlink:href= ')],
    ['xmlns=" with no closing quote', atCap('xmlns=" ', ' xmlns=\'')],
    ['url( with long whitespace', atCap('url(    ')],
    ['fetch and new with long whitespace', atCap('new          fetch          ')],
    ['many absolute hosts', atCap('//a.example.com ')],
    ['many declared script hosts', atCap('<script src="https://cdn.example.com/a.js"></script>')],
    ['many ">" and no "<"', OPEN + '>'.repeat(250000) + CLOSE],
    ['many "<" and no ">"', OPEN + '<'.repeat(250000) + CLOSE],
    ['many title=" with no closing quote', atCap('<p title="')],
    ["many title=' with no closing quote", atCap("<p title='")],
    ['many tags with an unclosed quote, then a closing > far away', atCap('<meta title="', '>')],
    ['alternating quotes', atCap('<p a=" b=\' ')],
    ['alternating quote tags', atCap('<p a="x\'><p a=\'x">')],
    ['one huge quoted value', OPEN + '<p title="' + 'x<y>z '.repeat(40000) + '">' + CLOSE],
    ['many < followed by spaces (the page-wide element names)', atCap('<    ')],
    ['many < then / (the page-wide element names)', atCap('</ ')],
    ['many near-miss element names', atCap('<ifram <objec <embe <bas <fram ')],
    ['many "action" with spaces and no =', atCap('action     ')],
    ['many <form and action', atCap('<form action ')],
    ['many http-equi near misses', atCap('http-equi ')],
    ['a = quote in tag names, never closed', atCap('<x=" ')],
    ['one huge plain-reader tag: many quotes, no > or <', OPEN + '<p ' + 'a=" '.repeat(60000) + CLOSE],
    ['one huge single-quoted value full of < and >', OPEN + "<p title='" + '<>'.repeat(120000) + "'>" + CLOSE],
  ])('%s', (_n, html) => {
    const { r, ms } = timed(html);
    expect(r).toBeDefined();
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

describe('extractHtml stays linear', () => {
  it.each([
    ['unclosed fences, repeated', '`a```\n`'.slice(1)],
    ['unclosed html fences, repeated', 'a```html\n'],
    ['fences with no newline, repeated', 'a```'],
    ['fence then spaces, repeated', '```   '],
  ])('%s', (_n, unit) => {
    const text = unit.repeat(Math.floor(ARTIFACT_MAX_BYTES / unit.length));
    const t0 = performance.now();
    extractHtml(text);
    expect(performance.now() - t0).toBeLessThan(BUDGET_MS);
  });
  it('a reply over the cap is refused at once, without being read', () => {
    const t0 = performance.now();
    expect(extractHtml('a```\n'.repeat(400_000))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(BUDGET_MS);
  });
});
