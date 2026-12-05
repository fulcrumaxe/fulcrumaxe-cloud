import { describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from '../../src/auth/session.js';
import { hasSessionCookie, readSessionCookie, sessionTokenFromCookieHeader } from '../../src/auth/sessionCookie.js';

const N = SESSION_COOKIE_NAME;

describe('readSessionCookie: the one strict session-cookie parser', () => {
  it('uses the __Host- prefixed name', () => {
    expect(N).toBe('__Host-fx_session');
  });

  it('a single copy resolves to its value', () => {
    expect(readSessionCookie(`${N}=abc.def`)).toEqual({ kind: 'one', value: 'abc.def' });
    expect(sessionTokenFromCookieHeader(`${N}=abc.def`)).toBe('abc.def');
  });

  it('a single copy among unrelated cookies resolves; unrelated cookies alone are absent', () => {
    expect(readSessionCookie(`a=1; ${N}=tok; b=2`)).toEqual({ kind: 'one', value: 'tok' });
    expect(readSessionCookie('a=1; b=2')).toEqual({ kind: 'absent' });
    expect(readSessionCookie(`fx_has_session=1; x${N}=1; ${N}x=2; ${N.toLowerCase()}=3`)).toEqual({ kind: 'absent' });
  });

  it('no header, or an empty one, is absent', () => {
    expect(readSessionCookie(null)).toEqual({ kind: 'absent' });
    expect(readSessionCookie(undefined)).toEqual({ kind: 'absent' });
    expect(readSessionCookie('')).toEqual({ kind: 'absent' });
    expect(hasSessionCookie(null)).toBe(false);
    expect(sessionTokenFromCookieHeader('')).toBeUndefined();
  });

  it.each([
    ['the same value twice', `${N}=a; ${N}=a`],
    ['two different values', `${N}=a; ${N}=b`],
    ['a valid-looking token then junk', `${N}=tok.en; ${N}=x`],
    ['junk then a valid-looking token', `${N}=x; ${N}=tok.en`],
    ['a space before the equals sign on the second copy', `${N}=a; ${N} =b`],
    ['a space before the equals sign on the first copy', `${N} =a; ${N}=b`],
    ['a tab after the semicolon', `${N}=a;\t${N}=b`],
    ['a tab before the equals sign', `${N}=a; ${N}\t=b`],
    ['no space after the semicolon', `${N}=a;${N}=b`],
    ['copies separated by an unrelated cookie', `${N}=a; other=1; ${N}=b`],
    ['an empty second copy', `${N}=a; ${N}=`],
    ['an empty first copy', `${N}=; ${N}=b`],
    ['a copy with no equals sign', `${N}=a; ${N}`],
    ['three copies', `${N}=a; ${N}=b; ${N}=c`],
  ])('duplicate copies are ambiguous, never resolved to one: %s', (_label, header) => {
    expect(readSessionCookie(header)).toEqual({ kind: 'ambiguous' });
    expect(sessionTokenFromCookieHeader(header)).toBeUndefined();
    // Still "a session cookie was sent", so the CSRF rules treat it as a cookie request.
    expect(hasSessionCookie(header)).toBe(true);
  });

  it.each([
    ['a space before the equals sign', `${N} =tok`],
    ['a tab before the equals sign', `${N}\t=tok`],
    ['spaces around the name and the value', `  ${N}  =  tok  `],
    ['a tab after the semicolon', `a=b;\t${N}=tok`],
    ['no space after the semicolon', `a=b;${N}=tok`],
  ])('a single copy in a whitespace spelling is seen (the old Next reader missed it): %s', (_label, header) => {
    expect(readSessionCookie(header)).toEqual({ kind: 'one', value: 'tok' });
  });

  it('an empty value is a present cookie with no usable token', () => {
    expect(readSessionCookie(`${N}=`)).toEqual({ kind: 'one', value: '' });
    expect(hasSessionCookie(`${N}=`)).toBe(true);
    expect(sessionTokenFromCookieHeader(`${N}=`)).toBeUndefined();
    expect(sessionTokenFromCookieHeader(`${N}=   `)).toBeUndefined();
  });

  it('a malformed % escape is no usable token (and not a thrown error)', () => {
    expect(readSessionCookie(`${N}=%E0%A4%A`)).toEqual({ kind: 'undecodable' });
    expect(sessionTokenFromCookieHeader(`${N}=%E0%A4%A`)).toBeUndefined();
    expect(hasSessionCookie(`${N}=%E0%A4%A`)).toBe(true);
  });

  it('a percent-encoded value is decoded; a value containing = is kept whole', () => {
    expect(readSessionCookie(`${N}=a%20b`)).toEqual({ kind: 'one', value: 'a b' });
    expect(readSessionCookie(`${N}=a=b==`)).toEqual({ kind: 'one', value: 'a=b==' });
  });

  it('only the exact, case-sensitive name counts', () => {
    expect(readSessionCookie(`${N.toUpperCase()}=a; ${N}=b`)).toEqual({ kind: 'one', value: 'b' });
    expect(readSessionCookie(`fx_session=a; ${N}=b`)).toEqual({ kind: 'one', value: 'b' });
  });
});
