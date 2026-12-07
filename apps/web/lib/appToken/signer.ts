import { createPrivateKey, createPublicKey, randomUUID, type JsonWebKey, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { gitTicketPublicKeyFor } from "../../../../packages/features/src/gitTicketKey.ts";
import { APP_ENV } from "../../../../packages/features/src/appEnv.ts";

/**
 * Forge workspace apps (FA-09): the signer for app tokens. Its key is its own: it is never the git ticket key or the runner job key (T12), and a deployment whose
 * settings make it the same as either is refused here, so the apps' tokens stay off and the env report names the setting. Only the web tier holds the private half.
 *
 * Every token this signer makes is a JWS compact token, `alg` EdDSA, with these claims and no others: `iss` (the app's origin), `sub` (user id), `acct`, `app`,
 * `inst`, `scopes`, `aud`, `iat`, `exp` and `jti` (new for each token). `exp` is at most 300 s after `iat`; each token is minted per call and there is no refresh.
 */
export const APP_TOKEN_TYP = "fx-app-token+jwt";
export const APP_TOKEN_MAX_LIFETIME_SECONDS = 300;
/** The runner job settings: named, and read only to compare them with the app's own. The git ticket key is read through the shared key module (gitTicketPublicKeyFor). */
const RUNNER_JOB = { pem: "FX_RUNNER_JOB_SIGNING_KEY_PEM", kid: "FX_RUNNER_JOB_SIGNER_ID" } as const;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Env = Readonly<Record<string, string | undefined>>;
export type AppTokenOff = "not_configured" | "invalid" | "same_key_id_as_other_signer" | "same_key_as_other_signer";

export interface PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
}
export interface AppTokenSigner {
  keyId: string;
  privateKey: KeyObject;
  /** The current public key, then the previous one while a rotation is in flight. Never more than two. */
  jwks: { keys: PublicJwk[] };
}
export type AppTokenSetup = { ok: true; signer: AppTokenSigner } | { ok: false; reason: AppTokenOff; variable?: string };

const set = (env: Env, name: string): string | undefined => {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
};

/** The public key x of an Ed25519 PEM, or null when the value is not one. Never throws and never echoes the value. */
function publicX(pem: string | undefined): string | null {
  if (pem === undefined) return null;
  try {
    const key = createPrivateKey(pem.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "ed25519") return null;
    return (createPublicKey(key).export({ format: "jwk" }) as JsonWebKey).x ?? null;
  } catch {
    // fx-swallow-ok: a value that is not a key is reported by its own validation; here it simply cannot match
    return null;
  }
}

function previousKey(raw: string): PublicJwk | null {
  try {
    const j: unknown = JSON.parse(raw);
    if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
    const r = j as Record<string, unknown>;
    if (r.kty !== "OKP" || r.crv !== "Ed25519" || typeof r.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(r.x) || typeof r.kid !== "string" || !KEY_ID.test(r.kid)) return null;
    if (Object.keys(r).some((m) => !["kty", "crv", "x", "kid", "alg", "use"].includes(m))) return null;
    if (r.alg !== undefined && r.alg !== "EdDSA") return null;
    return { kty: "OKP", crv: "Ed25519", x: r.x, kid: r.kid, alg: "EdDSA", use: "sig" };
  } catch {
    // fx-swallow-ok: not JSON, so not a usable key; the caller turns this into `invalid`
    return null;
  }
}

/**
 * Reads the app token settings. Off (never throws, never echoes a value) when they are missing, half set, malformed, or the same as another signer's: the key id
 * of the git ticket or runner job signer, or either's public key, including through the previous-key setting.
 */
export function loadAppTokenSigner(env: Env): AppTokenSetup {
  const pem = set(env, APP_ENV.tokenSigningKeyPem);
  const kid = set(env, APP_ENV.tokenKeyId);
  const prevRaw = set(env, APP_ENV.tokenPreviousPublicJwk);
  if (pem === undefined && kid === undefined) return { ok: false, reason: "not_configured" };
  if (pem === undefined) return { ok: false, reason: "not_configured", variable: APP_ENV.tokenSigningKeyPem };
  if (kid === undefined) return { ok: false, reason: "not_configured", variable: APP_ENV.tokenKeyId };
  if (!KEY_ID.test(kid)) return { ok: false, reason: "invalid", variable: APP_ENV.tokenKeyId };
  let privateKey: KeyObject;
  let x: string;
  try {
    privateKey = createPrivateKey(pem.replace(/\\n/g, "\n"));
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
    x = (createPublicKey(privateKey).export({ format: "jwk" }) as JsonWebKey).x as string;
  } catch {
    // fx-swallow-ok: the answer is the typed refusal below, which names the variable and never the value
    return { ok: false, reason: "invalid", variable: APP_ENV.tokenSigningKeyPem };
  }
  const prev = prevRaw === undefined ? null : previousKey(prevRaw);
  if (prevRaw !== undefined && (prev === null || prev.kid === kid || prev.x === x)) return { ok: false, reason: "invalid", variable: APP_ENV.tokenPreviousPublicJwk };
  const git = gitTicketPublicKeyFor(env);
  const others = [
    { kid: git.keyId, x: git.x },
    { kid: set(env, RUNNER_JOB.kid) ?? null, x: publicX(set(env, RUNNER_JOB.pem)) },
  ];
  for (const other of others) {
    if (other.kid !== null && (other.kid === kid || other.kid === prev?.kid)) return { ok: false, reason: "same_key_id_as_other_signer", variable: APP_ENV.tokenKeyId };
    if (other.x !== null && (other.x === x || other.x === prev?.x)) return { ok: false, reason: "same_key_as_other_signer", variable: APP_ENV.tokenSigningKeyPem };
  }
  const keys: PublicJwk[] = [{ kty: "OKP", crv: "Ed25519", x, kid, alg: "EdDSA", use: "sig" }];
  if (prev !== null) keys.push(prev);
  return { ok: true, signer: { keyId: kid, privateKey, jwks: { keys } } };
}

export interface AppTokenInput {
  /** The app's own origin. */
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
