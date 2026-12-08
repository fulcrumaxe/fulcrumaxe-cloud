import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import type { AppTokenSigner } from "./keyConfig.ts";

// The key settings (loading, comparison with the other signers) live in keyConfig.ts, which has no npm imports; they are re-exported so callers keep one import path.
export { loadAppTokenSigner } from "./keyConfig.ts";
export type { AppTokenOff, AppTokenSetup, AppTokenSigner, PublicJwk } from "./keyConfig.ts";

export const APP_TOKEN_TYP = "fx-app-token+jwt";
export const APP_TOKEN_MAX_LIFETIME_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AppTokenInput {
  /** The cloud web origin (the one that serves the key set). */
  issuer: string;
  userId: string;
  accountId: string;
  appId: string;
  installId: string;
  /** A subset of the install's approved app scopes; the caller passes only those. */
  scopes: readonly string[];
  audience: string;
  /** 1 to 300. */
  lifetimeSeconds: number;
}

/** Signs one token. Throws for input a verifier would refuse, so a token that could never be accepted is never handed out. */
export async function mintAppToken(signer: AppTokenSigner, input: AppTokenInput, now: Date): Promise<{ token: string; expiresAt: Date }> {
  if (![input.userId, input.accountId, input.appId, input.installId].every((v) => UUID.test(v))) throw new Error("app token: an id is not a uuid");
  if (!Number.isInteger(input.lifetimeSeconds) || input.lifetimeSeconds < 1 || input.lifetimeSeconds > APP_TOKEN_MAX_LIFETIME_SECONDS) throw new Error("app token: lifetime out of range");
  if (input.audience === "" || input.issuer === "" || new Set(input.scopes).size !== input.scopes.length) throw new Error("app token: empty or duplicate claim");
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + input.lifetimeSeconds;
  const token = await new SignJWT({ iss: input.issuer, sub: input.userId, acct: input.accountId, app: input.appId, inst: input.installId, scopes: [...input.scopes], aud: input.audience, iat, exp, jti: randomUUID() })
    .setProtectedHeader({ alg: "EdDSA", typ: APP_TOKEN_TYP, kid: signer.keyId })
    .sign(signer.privateKey);
  return { token, expiresAt: new Date(exp * 1000) };
}
