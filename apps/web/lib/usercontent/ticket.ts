import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Forge workspace apps (FA-04): the load ticket. The shell asks for one, signed in, for one of its account's installs, and puts it on the iframe's `src`.
 * The usercontent host serves a DOCUMENT only with a ticket for that install and bundle hash, so an app's own frame, which the browser labels like the
 * shell's, cannot load another install's page: it has no ticket for it. The ticket is an HMAC over the install id, the bundle hash and the expiry, valid
 * for about a minute. Its key is derived from the session secret with a fixed label, so no setting is added and the key is not the session key itself.
 * Node only (crypto); the middleware step carries the ticket in a header and never reads it.
 */

export const TICKET_TTL_MS = 60_000;
const LABEL = "fx-usercontent-load-ticket-v1";

function sign(secret: string, install: string, bundleSha256: string, expiresMs: number): Buffer {
  const key = createHmac("sha256", secret).update(LABEL).digest();
  return createHmac("sha256", key).update(`${install}.${bundleSha256}.${expiresMs}`).digest();
}

/** `<expiry ms>.<signature>`; both parts are URL-safe. */
export function mintTicket(secret: string, install: string, bundleSha256: string, now: number): { ticket: string; expiresAt: number } {
  const expiresAt = now + TICKET_TTL_MS;
  return { ticket: `${expiresAt}.${sign(secret, install, bundleSha256, expiresAt).toString("base64url")}`, expiresAt };
}

/** False for a missing secret, a missing or malformed ticket, an expired one, one for another install or hash, and one whose expiry is further out than a ticket lives. */
export function verifyTicket(secret: string | undefined, ticket: string | null, install: string, bundleSha256: string, now: number): boolean {
  if (!secret || secret.length < 32 || !ticket) return false;
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!m) return false;
  const expiresMs = Number(m[1]);
  if (expiresMs <= now || expiresMs - now > TICKET_TTL_MS) return false;
  const given = Buffer.from(m[2]!, "base64url");
  const want = sign(secret, install, bundleSha256, expiresMs);
  return given.length === want.length && timingSafeEqual(given, want);
}
