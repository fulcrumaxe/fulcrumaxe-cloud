import { describe, expect, it } from 'vitest';
import { ModelCallError } from '@fx/model-call';
import { GOLDEN_EDIT_REQUESTS, GOLDEN_PROMPTS, applyEdits, explainModelFailure, nextVersion, parseEdits, validateArtifact } from '../src/index.js';
import { GOLDEN_PAGES, GOLDEN_REPLIES, blocks, expectOnlyRangeChanged, rewriteWholeFile } from './helpers/editWorld.js';

const eolOf = (html: string) => (html.includes('\r\n') ? '\r\n' : '\n');
/** The deterministic half of a turn: the model's reply text through parse and apply. */
function applyReply(html: string, reply: string) {
  const parsed = parseEdits(reply, eolOf(html));
  if (!parsed.ok) return parsed;
  return applyEdits(html, parsed.edits);
}

describe('the golden edit set', () => {
  it('has a page and a scripted edit for every golden request, and every page is a valid artifact', () => {
    expect(GOLDEN_EDIT_REQUESTS.map((g) => g.id).sort()).toEqual(GOLDEN_PROMPTS.map((g) => g.id).sort());
    for (const g of GOLDEN_EDIT_REQUESTS) {
      expect(GOLDEN_PAGES[g.id], g.id).toBeDefined();
      expect(GOLDEN_REPLIES[g.id], g.id).toBeDefined();
      expect(validateArtifact(GOLDEN_PAGES[g.id]!, 'Golden').ok, g.id).toBe(true);
    }
  });
});

describe('byte-identical diff: an edit changes only the named range', () => {
  it.each(GOLDEN_EDIT_REQUESTS)('golden edit $id', (g) => {
    const before = GOLDEN_PAGES[g.id]!;
    const { search, replace } = GOLDEN_REPLIES[g.id]!;
    const out = applyReply(before, blocks({ search, replace }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.html).not.toBe(before);
    expectOnlyRangeChanged(before, out.html, search, replace);
    expect(validateArtifact(out.html, 'Golden').ok).toBe(true);
  });

  it('several edits in one reply, given in any order, still move nothing else', () => {
    const before = GOLDEN_PAGES.landing!;
    const a = { search: '\t<p>Open 7 to 5, every day.</p>', replace: '\t<p>Open 6 to 6, every day.</p>' };
    const b = { search: '\t<h2>Contact</h2>', replace: '\t<h2>Find us</h2>' };
    const forward = applyReply(before, blocks(a, b));
    const backward = applyReply(before, blocks(b, a));
    expect(forward.ok && backward.ok).toBe(true);
    if (!forward.ok || !backward.ok) return;
    expect(backward.html).toBe(forward.html);
    expect(forward.html).toBe(before.replace(a.search, a.replace).replace(b.search, b.replace));
  });

  it('a deletion (empty replace) removes only the searched text', () => {
    const before = GOLDEN_PAGES.landing!;
    const out = applyReply(before, '<<<<<<< SEARCH\n\t<h2>Contact</h2>\n\t<p>Call us on 555 0100</p>\n=======\n>>>>>>> REPLACE');
    expect(out.ok).toBe(true);
    if (out.ok) expectOnlyRangeChanged(before, out.html, '\t<h2>Contact</h2>\n\t<p>Call us on 555 0100</p>', '');
  });

  it('text the model writes around the blocks is ignored', () => {
    const before = GOLDEN_PAGES.counter!;
    const out = applyReply(before, 'Sure, here is the change.\n\n' + blocks(GOLDEN_REPLIES.counter!) + '\n\nDone.');
    expect(out.ok && out.html).toBe(before.replace('n += 1;', 'n += 5;'));
  });
});

describe('mutation check: a whole-file rewrite fails the diff test', () => {
  it.each(['landing', 'todo'])('the diff check rejects a tidied-up rewrite of the %s page', (id) => {
    const before = GOLDEN_PAGES[id]!;
    const { search, replace } = GOLDEN_REPLIES[id]!;
    const rewritten = rewriteWholeFile(before, search, replace);
    expect(rewritten).not.toBe(before.replace(search, replace));
    expect(() => expectOnlyRangeChanged(before, rewritten, search, replace)).toThrow();
  });
  it('the diff check also rejects a changed byte far from the edit', () => {
    const before = GOLDEN_PAGES.counter!;
    const { search, replace } = GOLDEN_REPLIES.counter!;
    const moved = before.replace(search, replace).replace('padding:.5em 1em', 'padding:.5em 1em;');
    expect(() => expectOnlyRangeChanged(before, moved, search, replace)).toThrow();
  });
  it('a model reply that is the whole page (not edit blocks) is refused, not applied', () => {
    const before = GOLDEN_PAGES.landing!;
    const rewritten = rewriteWholeFile(before, GOLDEN_REPLIES.landing!.search, GOLDEN_REPLIES.landing!.replace);
    expect(applyReply(before, '```html\n' + rewritten + '\n```')).toMatchObject({ ok: false, code: 'no_edit' });
  });
});

describe('anchor refusals', () => {
  const page = GOLDEN_PAGES.landing!;
  it('refuses an anchor that is not in the file', () => {
    expect(applyReply(page, blocks({ search: '<h1>Welcome</h1>', replace: 'x' }))).toMatchObject({ ok: false, code: 'anchor_missing' });
  });
  it('refuses an anchor that appears more than once, even where the copies overlap', () => {
    expect(applyReply(page, blocks({ search: '<p>', replace: '<p class="a">' }))).toMatchObject({ ok: false, code: 'anchor_ambiguous' });
    expect(applyReply('<html>aaa</html>', blocks({ search: 'aa', replace: 'b' }))).toMatchObject({ ok: false, code: 'anchor_ambiguous' });
  });
  it('refuses an empty anchor, overlapping edits, a block without a divider or a close, and a reply with no block', () => {
    expect(applyReply(page, '<<<<<<< SEARCH\n\n=======\nx\n>>>>>>> REPLACE')).toMatchObject({ ok: false, code: 'empty_anchor' });
    expect(applyReply(page, blocks({ search: '<h2>Contact</h2>\n\t<p>Call', replace: 'a' }, { search: 'Contact</h2>', replace: 'b' }))).toMatchObject({ ok: false, code: 'anchors_overlap' });
    expect(applyReply(page, '<<<<<<< SEARCH\n<h2>Contact</h2>\n>>>>>>> REPLACE')).toMatchObject({ ok: false, code: 'bad_edit' });
    expect(applyReply(page, '<<<<<<< SEARCH\n<h2>Contact</h2>\n=======\nx')).toMatchObject({ ok: false, code: 'bad_edit' });
    expect(applyReply(page, 'I changed it.')).toMatchObject({ ok: false, code: 'no_edit' });
  });
  it('one bad anchor among good ones applies none of them', () => {
    expect(applyReply(page, blocks({ search: '<h2>Contact</h2>', replace: 'a' }, { search: 'not there', replace: 'b' }))).toMatchObject({ ok: false, code: 'anchor_missing' });
  });
  it('refuses more than twenty edits and an over-long reply', () => {
    const many = blocks(...Array.from({ length: 21 }, () => ({ search: 'a', replace: 'b' })));
    expect(applyReply(page, many)).toMatchObject({ ok: false, code: 'too_many_edits' });
    expect(parseEdits('x'.repeat(100 * 1024), '\n')).toMatchObject({ ok: false, code: 'too_large' });
  });
});

describe('an edit that covers most of the page is a rewrite and is refused', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `<p>line number ${String(i).padStart(3, '0')}</p>`);
  const page = '<html>\n' + lines.join('\n') + '\n</html>';
  const span = (from: number, to: number) => lines.slice(from, to).join('\n');
  it.each(['landing', 'todo'])('the whole %s page as one search, with the tidied rewrite as its replace, is refused', (id) => {
    const before = GOLDEN_PAGES[id]!;
    const rewritten = rewriteWholeFile(before, GOLDEN_REPLIES[id]!.search, GOLDEN_REPLIES[id]!.replace);
    expect(applyReply(before, blocks({ search: before, replace: rewritten }))).toMatchObject({ ok: false, code: 'edit_too_broad' });
    expect(applyEdits(before, [{ search: before, replace: rewritten }])).toMatchObject({ ok: false, code: 'edit_too_broad' });
  });
  it('one block over half of the page is refused', () => {
    expect(applyReply(page, blocks({ search: span(0, 60), replace: 'x' }))).toMatchObject({ ok: false, code: 'edit_too_broad' });
  });
  it('several blocks that are each small but together cover over half are refused, and nothing is applied', () => {
    const many = [0, 10, 20, 30, 40, 50].map((from) => ({ search: span(from, from + 9), replace: 'x' }));
    expect(many.every((m) => m.search.length < page.length / 2)).toBe(true);
    expect(applyReply(page, blocks(...many))).toMatchObject({ ok: false, code: 'edit_too_broad' });
  });
  it('a large edit just under the cap is applied, and only that range moves', () => {
    const search = span(0, 45);
    expect(search.length).toBeLessThan(page.length / 2);
    const out = applyReply(page, blocks({ search, replace: '<p>short</p>' }));
    expect(out.ok && out.html).toBe(page.replace(search, '<p>short</p>'));
    const two = applyReply(page, blocks({ search: span(0, 20), replace: 'a' }, { search: span(50, 70), replace: 'b' }));
    expect(two.ok).toBe(true);
  });
});

describe('model failures are named for the person', () => {
  it('maps no key, over budget and a rejected key, and leaves unknown errors alone', () => {
    const noKey = Object.assign(new Error('model_connections: no connection for account a'), { name: 'NotFoundError' });
    expect(explainModelFailure(noKey)).toBe('no_key');
    expect(explainModelFailure(new ModelCallError('credits_exhausted', 'x', 402))).toBe('over_budget');
    expect(explainModelFailure(new ModelCallError('key_rejected', 'x', 401))).toBe('key_rejected');
    expect(explainModelFailure(new ModelCallError('timeout', 'x'))).toBe('model_failed');
    expect(explainModelFailure(new ModelCallError('unsupported_provider', 'x'))).toBe('wrong_key_kind');
    expect(explainModelFailure(new ModelCallError('subscription_credential', 'x'))).toBe('wrong_key_kind');
    expect(explainModelFailure(new ModelCallError('forbidden', 'x'))).toBeNull();
    expect(explainModelFailure(new Error('boom'))).toBeNull();
  });
  it('counts versions up', () => {
    expect(nextVersion('1.0.0')).toBe('1.0.1');
    expect(nextVersion('1.4.9')).toBe('1.4.10');
    expect(nextVersion('weird')).toBe('1.0.1');
  });
});
