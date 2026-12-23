import { decodeProtectedHeader } from 'jose';

/** The `kid` of a verification token (verifyRunSession.ts). The ordinary check knows only kids derived from the session secret. */
export const VERIFY_TOKEN_KID = 'fx-verify-v1';

/**
 * True when a cookie value says it is a verification token. It proves nothing: it only picks which check the value must pass.
 * Its own file so that the Edge middleware can ask without loading anything that needs a database.
 */
export function isVerifyTokenShaped(token: string): boolean {
  try {
    return decodeProtectedHeader(token).kid === VERIFY_TOKEN_KID;
  } catch {
    // fx-swallow-ok: a value that is not a token at all is not a verification token; the ordinary check then refuses it
    return false;
  }
}
