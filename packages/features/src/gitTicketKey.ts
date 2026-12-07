import { createPrivateKey, createPublicKey, type JsonWebKey } from "node:crypto";

/**
 * The git-ticket key's setting names, the one place they are read, and a read-only look at the key's public half. The worker's ticket
 * signer loads its settings through readGitTicketSettings, and the web tier's app token signer asks gitTicketPublicKeyFor whether it reuses
 * the key. This file imports nothing but node:crypto so the web build's env check (plain Node type stripping) can load it by path.
 */
export const GIT_TICKET_SIGNING_KEY_ENV = "FX_GIT_TICKET_SIGNING_KEY_PEM";
export const GIT_TICKET_KEY_ID_ENV = "FX_GIT_TICKET_KEY_ID";

/** The two settings, trimmed, as the worker's signer loader reads them. The only reader of the names besides the env manifest. */
export function readGitTicketSettings(env: Readonly<Record<string, string | undefined>>): { pem: string | undefined; keyId: string | undefined } {
  return { pem: env[GIT_TICKET_SIGNING_KEY_ENV]?.trim(), keyId: env[GIT_TICKET_KEY_ID_ENV]?.trim() };
}

/**
 * The public half of the git-ticket key, for a caller that only has to tell whether another signer reuses it (the app token signer's
 * separate-key check). Read-only: it returns the key id and the Ed25519 public key `x` (either may be null when unset or not a key),
 * never the private key, never throws, and reports nothing, so the settings stay read in this file alone.
 */
export function gitTicketPublicKeyFor(env: Readonly<Record<string, string | undefined>>): { keyId: string | null; x: string | null } {
  const keyId = env[GIT_TICKET_KEY_ID_ENV]?.trim() || null;
  const pem = env[GIT_TICKET_SIGNING_KEY_ENV]?.trim();
  let x: string | null = null;
  if (pem) {
    try {
      const key = createPrivateKey(pem.replace(/\\n/g, "\n"));
      if (key.asymmetricKeyType === "ed25519") x = (createPublicKey(key).export({ format: "jwk" }) as JsonWebKey).x ?? null;
    } catch {
      // fx-swallow-ok: a value that is not a key is reported by loadGitTicketSigner; here it simply cannot match another signer's key
    }
  }
  return { keyId, x };
}
