import { describe, expect, it } from 'vitest';
import { ARTIFACT_MAX_BYTES, extractHtml, validateArtifact } from '../src/index.js';

const page = (body: string, head = '') => `<!doctype html><html lang="en"><head><title>t</title>${head}</head><body>${body}</body></html>`;
const code = (html: string, declaredHosts?: string[]) => {
  const r = validateArtifact(html, 'Demo', { declaredHosts });
  return r.ok ? 'ok' : r.code;
};

describe('validateArtifact refusals', () => {
  it('accepts a plain self-contained page, with an svg namespace and a link to elsewhere', () => {
    const r = validateArtifact(page('<h1>Hi</h1><svg xmlns="http://www.w3.org/2000/svg"></svg><a href="https://example.com/x">out</a><style>p{background:url(data:image/png;base64,AA==)}</style><script>document.title="x"</script>'), 'Demo');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.scopes).toEqual([]);
      expect(r.manifest.entry).toBe('index.html');
      expect(r.files).toHaveLength(1);
    }
  });
  it('refuses empty, oversize and non-HTML replies', () => {
    expect(code('  ')).toBe('empty');
    expect(code(page('x'.repeat(ARTIFACT_MAX_BYTES)))).toBe('too_large');
    expect(code('here is some prose')).toBe('not_html');
    expect(code('<html><body>cut off')).toBe('not_html');
  });
  it.each([
    ['a second script file', page('', '<script src="app.js"></script>'), 'second_file'],
    ['a second stylesheet', page('', '<link rel="stylesheet" href="style.css">'), 'second_file'],
    ['a css url to another file', page('<style>a{background:url(bg.png)}</style>'), 'second_file'],
    ['an @import', page('<style>@import "a.css";</style>'), 'forbidden_element'],
    ['an outside script', page('', '<script src="https://cdn.example.com/x.js"></script>'), 'undeclared_host'],
    ['an outside stylesheet', page('', '<link rel="stylesheet" href="https://fonts.example.com/a.css">'), 'undeclared_host'],
    ['a protocol-relative script', page('', '<script src="//cdn.example.com/x.js"></script>'), 'external_request'],
    ['an outside image', page('<img src="https://t.example.com/p.gif">'), 'external_request'],
    ['a url in script', page('<script>var u="https://evil.example.com/x"</script>'), 'external_request'],
    ['a fetch', page('<script>fetch("/x")</script>'), 'external_request'],
    ['a websocket', page('<script>new WebSocket("wss://a.example.com")</script>'), 'external_request'],
    ['a dynamic import', page('<script>import("./a.js")</script>'), 'external_request'],
    ['a peer connection', page('<script>var c=new RTCPeerConnection()</script>'), 'external_request'],
    ['a peer connection built through window', page('<script>var C=window.RTCPeerConnection;</script>'), 'external_request'],
    ['a stylesheet whose href comes after rel on an outside host', page('', '<link rel=stylesheet class=x href=https://fonts.example.com/a.css>'), 'undeclared_host'],
    ['a stylesheet link whose href comes before its rel', page('', '<link href=https://fonts.example.com/a.css rel=stylesheet>'), 'external_request'],
    ['a script that follows an unclosed tag', page('<div <script src=app.js></script>'), 'second_file'],
    ['a form action in single quotes', page("<form method=post action='https://x.example.com'></form>"), 'forbidden_element'],
    ['an iframe', page('<iframe src="about:blank"></iframe>'), 'forbidden_element'],
    ['a base element', page('', '<base href="https://x.example.com/">'), 'forbidden_element'],
    ['a meta refresh', page('', '<meta http-equiv="refresh" content="0;url=https://x.example.com">'), 'forbidden_element'],
    ['a form that posts away', page('<form action="https://x.example.com"></form>'), 'forbidden_element'],
  ])('refuses %s', (_n, html, expected) => {
    expect(code(html)).toBe(expected);
  });
  it.each([
    ['a meta refresh after a < in a quoted value', page('', '<meta title="<" http-equiv=refresh content="0;url=/\\evil/">'), 'forbidden_element'],
    ['a meta refresh after a < in a single-quoted value', page('', "<meta title='<' http-equiv=refresh content='0;url=/evil/'>"), 'forbidden_element'],
    ['a meta refresh after a > in a quoted value', page('', '<meta content="a>b" http-equiv=refresh>'), 'forbidden_element'],
    ['a form action after a < in a quoted value', page('<form title="<" action="/\\evil/"></form>'), 'forbidden_element'],
    ['a script src after a < in a quoted value', page('', '<script title="<" src="/\\evil/x.js"></script>'), 'external_request'],
    ['a script src after a < with a relative src', page('', '<script title="<" src="x.js"></script>'), 'second_file'],
    ['a stylesheet href after a < in a quoted value', page('', '<link title="<" rel=stylesheet href="/\\evil/a.css">'), 'external_request'],
    ['an image src after a < in a quoted value', page('<img title="<" src="/\\evil/p.gif">'), 'external_request'],
    ['an image src after a > in a quoted value', page('<img title="a>b" src="x.gif">'), 'second_file'],
    ['a backslash-slash url', page('<img src="/\\evil.example/p.gif">'), 'external_request'],
    ['a double-backslash url', page('<img src="\\\\evil.example/p.gif">'), 'external_request'],
    ['a url split by a tab between the slashes', page('<img src="/\t/evil.example/p.gif">'), 'external_request'],
    ['a url split by a newline between the slashes', page('<img src="/\n/evil.example/p.gif">'), 'external_request'],
    ['a script with two src, the second on an outside host', page('', '<script src="https://cdn.example.com/a.js" src="https://evil.example.org/b.js"></script>'), 'undeclared_host'],
  ])('refuses %s', (_n, html, expected) => {
    expect(code(html, ['cdn.example.com'])).toBe(expected);
  });
  // A quote after an `=` that a browser does not read as a quote hid the real tag from the quote-aware reader (12 shapes the previous head refused).
  it.each([
    ['an iframe hidden behind a quote in a tag name', page('<x="><iframe src=about:blank></iframe><p title="">'), 'forbidden_element'],
    ['a meta refresh hidden behind a quote in a tag name', page('<x="><meta http-equiv=refresh content="0;url=http:evil.example"><p title="">'), 'forbidden_element'],
    ['a meta refresh hidden behind a quote after a bare =', page('<p =">x<meta http-equiv=refresh content=0><p title="">'), 'forbidden_element'],
    ['a meta refresh hidden behind a quote after ==', page('<p a==">x<meta http-equiv=refresh content=0><p title="">'), 'forbidden_element'],
    ['a base element hidden behind a quote in a script body', page('<script>var t=1<x="; </script><base href="/x"><p title="">'), 'forbidden_element'],
    ['a meta refresh hidden behind a quote in a script body', page('<script>if(a<b){x="</script><meta http-equiv=refresh content=0>"}</script>'), 'forbidden_element'],
    ['a meta refresh hidden behind a quote in a comment', page('<!-- a="--><meta http-equiv="refresh" content="0;url=http:evil.example">'), 'forbidden_element'],
    ['an iframe hidden behind a quote in a comment', page('<!-- title="--><iframe src=about:blank></iframe><!-- " -->'), 'forbidden_element'],
    ['a form action hidden behind a quote in a comment', page('<!-- a="--><form action="/x"></form><p b="">'), 'forbidden_element'],
    ['an outside image hidden behind a quote in a tag name', page('<a="><img src="//evil.example/p.gif"><p title="">'), 'external_request'],
    ['a fetch hidden behind a quote in a tag name', page('<a="><script>fetch("/x")</script><p title="">'), 'external_request'],
    ['a second script file hidden behind a quote in a comment', page('<!-- a="--><script src="app.js"></script><p b="">'), 'second_file'],
    // Shapes that passed at both earlier heads: the tag ends at the `<` for the validator but not for a browser.
    ['a meta refresh after an unquoted < in a value', page('', '<meta a=< http-equiv=refresh content="0;url=/evil/">'), 'forbidden_element'],
    ['a meta refresh after a backtick value holding <', page('', '<meta a=`<` http-equiv=refresh content="0;url=/evil/">'), 'forbidden_element'],
    ['a meta refresh after an attribute with no = holding "<"', page('', '<meta a"<" http-equiv=refresh content="0;url=/evil/">'), 'forbidden_element'],
    // Page-wide rules, whatever the tag structure.
    ['an iframe with spaces after the <', page('< iframe src=about:blank></iframe>'), 'forbidden_element'],
    ['an uppercase IFRAME', page('<IFRAME src=about:blank></IFRAME>'), 'forbidden_element'],
    ['a closing frameset', page('</frameset>'), 'forbidden_element'],
    ['an object element', page('<object data=x></object>'), 'forbidden_element'],
    ['an embed element', page('<embed src=x>'), 'forbidden_element'],
    ['a portal element', page('<portal src=x></portal>'), 'forbidden_element'],
    ['an applet element', page('<applet code=x></applet>'), 'forbidden_element'],
    ['a formaction anywhere', page('<button formaction="/x">go</button>'), 'forbidden_element'],
    ['http-equiv in plain text', page('<p>the http-equiv attribute</p>'), 'forbidden_element'],
    ['a form with action=# (over-refused on purpose)', page('<form action="#"></form>'), 'forbidden_element'],
  ])('refuses %s', (_n, html, expected) => {
    expect(code(html)).toBe(expected);
  });
  it('a two-src script is still refused when the outside src is undeclared', () => {
    expect(code(page('', '<script src="https://cdn.example.com/a.js" src="https://evil.example.org/b.js"></script>'), ['cdn.example.com'])).toBe('undeclared_host');
  });
  it('accepts harmless words that only look like a forbidden element name', () => {
    expect(code(page('<p>an iframe is a frame; the base idea, an object, an embed</p><baseline-x></baseline-x>'))).toBe('ok');
  });
  it('says the bundle problem in plain words, not a code', () => {
    const r = validateArtifact(page('x'), '<b>', {});
    expect(r).toMatchObject({ ok: false, code: 'bundle_invalid' });
    expect(r.ok ? '' : r.detail).toMatch(/^[a-z ]+$/);
  });
  it('still accepts a quoted < or > that hides nothing', () => {
    expect(code(page('<p title="a<b" data-x=\'c>d\'>hi</p><img src="data:image/gif;base64,AA==" alt="x>y">'))).toBe('ok');
  });
  it('an outside script host is allowed only when declared, and only in script or stylesheet position', () => {
    const html = page('', '<script src="https://cdn.example.com/x.js"></script>');
    expect(code(html, ['cdn.example.com'])).toBe('ok');
    expect(code(html, ['other.example.com'])).toBe('undeclared_host');
    expect(code(page('<img src="https://cdn.example.com/p.gif">', '<script src="https://cdn.example.com/x.js"></script>'), ['cdn.example.com'])).toBe('external_request');
    expect(code(html, ['not a host'])).toBe('bad_declared_host');
    expect(code(page('', '<script src="http://cdn.example.com/x.js"></script>'), ['cdn.example.com'])).toBe('external_request');
  });
  it('refuses a name the manifest rules refuse', () => {
    expect(validateArtifact(page('x'), '<b>', {})).toMatchObject({ ok: false, code: 'bundle_invalid' });
  });
});

describe('extractHtml', () => {
  it('takes the one fenced block and drops the talk around it', () => {
    expect(extractHtml('Sure!\n```html\n<!doctype html><html></html>\n```\nEnjoy')).toBe('<!doctype html><html></html>');
  });
  it('takes a bare document and refuses prose', () => {
    expect(extractHtml('<!doctype html><html></html>')).not.toBeNull();
    expect(extractHtml('I cannot do that')).toBeNull();
  });
  it('handles CRLF fences, a bare fence and an unclosed fence', () => {
    expect(extractHtml('```html\r\n<html></html>\r\n```')).toBe('<html></html>');
    expect(extractHtml('```\n<!doctype html><html></html>\n```')).toBe('<!doctype html><html></html>');
    expect(extractHtml('```html\n<html></html>')).toBeNull();
    expect(extractHtml('x```y\n```html\n<html></html>\n```')).toBe('<html></html>');
  });
  it('refuses a reply over the page cap plus a small margin', () => {
    expect(extractHtml('```html\n<html>' + 'a'.repeat(ARTIFACT_MAX_BYTES + 5000) + '</html>\n```')).toBeNull();
  });
});
