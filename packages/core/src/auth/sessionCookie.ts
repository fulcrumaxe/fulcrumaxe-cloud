import { SESSION_COOKIE_NAME } from './session.js';

/**
 * The ONE reader of the session cookie out of a raw `Cookie` header, used by the Next middleware, every `apps/web` route that resolves a session, and the `/api/v1` dispatcher.
 *
 * Two parsers used to disagree: Next's `req.cookies` keeps the LAST copy of a repeated cookie and misses `name =v` and a tab after the `;`, while the API's own hand-rolled one kept the
 * FIRST copy and trimmed the name. A gate that decided on one and a dispatcher that acted on the other could be steered, by the account holder, to different credentials. So this reader
 * never picks between copies: a header that names the session cookie more than once, in ANY spelling either old parser would have accepted, is `ambiguous`, and every caller refuses it
 * (401) rather than resolving it to one of them.
 *
 * Pure string work (no `next/server`, no Node-only import), so it runs in the Edge middleware as well as in the Node route handlers.
 *
 * What counts as "naming the session cookie": the part of a `;`-separated piece before its first `=` (the whole piece when it has no `=`), with surrounding space and tab removed, equal to
 * `SESSION_COOKIE_NAME` (case-sensitive, as cookie names are). That is the widest of the old spellings, so anything either old parser would have seen is counted.
 */
export type SessionCookieRead =
  /** No piece of the header names the session cookie. */
  | { kind: 'absent' }
  /** Exactly one piece does and its value is `value` (percent-decoded; surrounding space and tab removed). An empty value is `''`. */
  | { kind: 'one'; value: string }
  /** Exactly one piece does, but its value has a malformed `%` escape: no usable credential, treated as no session. */
  | { kind: 'undecodable' }
  /** More than one piece does: ambiguous, always refused. */
  | { kind: 'ambiguous' };

export function readSessionCookie(header: string | null | undefined): SessionCookieRead {
  if (!header) return { kind: 'absent' };
  let found: string | undefined;
  let count = 0;
  for (const piece of header.split(';')) {
    const eq = piece.indexOf('=');
    const name = (eq === -1 ? piece : piece.slice(0, eq)).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    count++;
    found = eq === -1 ? '' : piece.slice(eq + 1).trim();
  }
  if (count === 0) return { kind: 'absent' };
  if (count > 1) return { kind: 'ambiguous' };
  try {
    return { kind: 'one', value: decodeURIComponent(found ?? '') };
  } catch {
    // fx-swallow-ok: a cookie value with a malformed % escape (URIError) is no session; the caller is unauthenticated
    return { kind: 'undecodable' };
  }
}

/** True when the header carries the session cookie in any form, usable or not: it is what "a cookie credential was sent" means to the CSRF rules, so a malformed or duplicated one still gets the Origin check. */
export function hasSessionCookie(header: string | null | undefined): boolean {
  return readSessionCookie(header).kind !== 'absent';
}

/** The session token a request may authenticate with: the single copy's value, or `undefined` for absent, empty, undecodable and ambiguous alike (all unauthenticated). */
export function sessionTokenFromCookieHeader(header: string | null | undefined): string | undefined {
  const read = readSessionCookie(header);
  return read.kind === 'one' && read.value !== '' ? read.value : undefined;
}
