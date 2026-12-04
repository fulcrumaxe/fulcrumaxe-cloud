import type { PoolClient } from "pg";
import {
  HttpSignatureError,
  verifyRunnerRequest as verifySignature,
  type Ed25519Jwk,
  type VerifiedSignature,
} from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import { isUsableEd25519Key } from "./strictEd25519.js";
import { RUNNER_REQUESTS_PER_MINUTE, takeBudget } from "./rateBudget.js";
import { MAX_BODY_BYTES, MAX_KEY_AGE_DAYS, NONCE_RETENTION_SECONDS, RunnerHttpError, pgCode, type RunnerCloudDeps, type RunnerHttpRequest } from "./http.js";

/**
 * D#6 R2a: the one door every `/api/runner/*` request goes through (README.md lists the checks). It refuses an oversize
 * body (413) before any signature work, checks the signature against `origin + path` from configuration (never the Host
 * header), looks the key up on every request (a revoked runner is refused at once), refuses a small-order key and a key
 * over 90 days old, and, for a once-only endpoint, a nonce it has already seen (kept for the span `http.ts` derives
 * from the signature skew). The tenant is the runner's own row.
 * Only a `VerifiedRunner` returned from here can be given to `withRunnerSession`.
 */

export interface VerifiedRunner {
  readonly runnerId: string;
  readonly accountId: string;
  readonly registeredBy: string;
  readonly credentialMode: string;
  /** The thumbprint of the key the request was verified against. */
  readonly jkt: string;
  /** The public `x` of that key (it is public). The wake token carries it so the wake endpoint can check a signature with no lookup. */
  readonly publicKeyX: string;
  /** When this key reaches the age limit (its registration or last rotation plus 90 days): the wake allow record never outlives it. */
  readonly keyValidUntil: Date;
}

const minted = new WeakSet<object>();

function mint(runner: VerifiedRunner): VerifiedRunner {
  const frozen = Object.freeze({ ...runner });
  minted.add(frozen);
  return frozen;
}

interface RunnerRow {
  id: string;
  account_id: string;
  registered_by: string;
  credential_mode: string;
  public_key_jwk: Ed25519Jwk;
  jkt: string;
  created_at: Date;
  key_rotated_at: Date | null;
}

const UNAUTHORIZED = (): RunnerHttpError => new RunnerHttpError(401, "unauthorized", "the request is not signed by a registered runner");

/** The URL the signature must have been made for. Throws 503 when the origin is not configured. */
export function signedUrl(origin: string | undefined, path: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin ?? "");
  } catch {
    throw new RunnerHttpError(503, "not_configured", "the runner API has no configured origin");
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.pathname !== "/" || parsed.search !== "" || parsed.username !== "") {
    throw new RunnerHttpError(503, "not_configured", "the runner API has no configured origin");
  }
  return `${parsed.origin}${path}`;
}

type KeyResolver = (keyid: string) => Ed25519Jwk | undefined | Promise<Ed25519Jwk | undefined>;

async function checkSignature(deps: Pick<RunnerCloudDeps, "origin" | "now">, path: string, req: RunnerHttpRequest, resolveKey: KeyResolver, maxBodyBytes: number = MAX_BODY_BYTES): Promise<VerifiedSignature> {
  if (req.body.byteLength > maxBodyBytes) throw new RunnerHttpError(413, "body_too_large", "the request body is too large");
  const url = signedUrl(deps.origin, path);
  try {
    return await verifySignature({ method: req.method, url, headers: req.headers, body: req.body }, resolveKey, deps.now?.());
  } catch (error) {
    if (error instanceof HttpSignatureError) throw UNAUTHORIZED();
    throw error;
  }
}

/** The refusal of a product surface the account does not have (D#893). One fixed code and message: it names no surface, so it tells a caller nothing about what exists. */
export const surfaceOffError = (): RunnerHttpError => new RunnerHttpError(404, "surface_off", "This feature is not part of your workspace yet.");

/** True when `surface` is on for the account. `engine` and `always` are on without a read; any other surface is off unless the reader says `true` (no reader: off). */
export async function runnerSurfaceOn(deps: Pick<RunnerCloudDeps, "surfaceOn">, accountId: string, surface: string): Promise<boolean> {
  if (surface === "engine" || surface === "always") return true;
  return (await deps.surfaceOn?.(accountId, surface)) === true;
}

/** Throws the 404 `surface_off` unless the account has `surface`. */
export async function requireRunnerSurface(deps: Pick<RunnerCloudDeps, "surfaceOn">, accountId: string, surface: string): Promise<void> {
  if (!(await runnerSurfaceOn(deps, accountId, surface))) throw surfaceOffError();
}

/** Verifies a request signed by an already registered runner. */
export async function verifyRunnerRequest(
  deps: RunnerCloudDeps,
  path: string,
  req: RunnerHttpRequest,
  options: { replay: "once" | "none"; /** A route that takes a larger body than every other (the state-carry chunk) says so here; the cap is still checked before any signature work. */ maxBodyBytes?: number },
): Promise<VerifiedRunner> {
  const seen: { row?: RunnerRow } = {};
  const signature = await checkSignature(deps, path, req, async (keyid) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(keyid)) return undefined;
    // Before any tenant is known: one exact key through runner_lookup_by_jkt (0724), which finds active runners only.
    const { rows } = await deps.appUserPool.query<RunnerRow>("SELECT * FROM runner_lookup_by_jkt($1)", [keyid]);
    const found = rows[0];
    if (!found || !isUsableEd25519Key(found.public_key_jwk.x)) return undefined;
    seen.row = found;
    return found.public_key_jwk;
  }, options.maxBodyBytes);
  const row = seen.row;
  if (!row) throw UNAUTHORIZED();

  const now = deps.now?.() ?? new Date();
  const keyAgeMs = now.getTime() - (row.key_rotated_at ?? row.created_at).getTime();
  if (keyAgeMs > MAX_KEY_AGE_DAYS * 86_400_000) {
    throw new RunnerHttpError(401, "reregister_required", "this runner's key is too old; register it again");
  }

  // D#893: a route of a cloud-only surface asks now that the runner (and so the account) is known, and before anything is written: no budget bump, no nonce row.
  if (deps.routeSurface !== undefined) await requireRunnerSurface(deps, row.account_id, deps.routeSurface);

  // The runner's own request budget (PH-4.2 F3), counted in the shared database store and checked before the nonce row is written, so a flood by a key holder costs one counter bump each.
  const limit = deps.runnerRequestsPerMinute ?? RUNNER_REQUESTS_PER_MINUTE;
  const wait = await withTenant(deps.appUserPool, row.account_id, (client) => takeBudget(client, row.account_id, `runner-req.${row.id}`, limit, 60));
  if (wait !== null) throw new RunnerHttpError(429, "rate_limited", "too many requests from this runner; try again shortly", { retry_after: wait });

  if (options.replay === "once") {
    if (!signature.nonce) throw UNAUTHORIZED();
    // Prune and record in one definer call (0724): it files the nonce under the runner's own account.
    let fresh: boolean;
    try {
      const { rows } = await deps.appUserPool.query<{ fresh: boolean }>("SELECT runner_nonce_record($1, $2, $3) AS fresh", [row.id, signature.nonce, NONCE_RETENTION_SECONDS]);
      fresh = rows[0]?.fresh === true;
    } catch (error) {
      // Revoked between the lookup and here, or a nonce the table refuses: the same answer as any unverified request.
      if (["P0002", "22023"].includes(pgCode(error) ?? "")) throw UNAUTHORIZED();
      throw error;
    }
    if (!fresh) throw new RunnerHttpError(409, "nonce_reused", "this request was already received");
  }
  const keyValidUntil = new Date((row.key_rotated_at ?? row.created_at).getTime() + MAX_KEY_AGE_DAYS * 86_400_000);
  return mint({ runnerId: row.id, accountId: row.account_id, registeredBy: row.registered_by, credentialMode: row.credential_mode, jkt: row.jkt, publicKeyX: row.public_key_jwk.x, keyValidUntil });
}

/**
 * D#6 RUNNER-WAKE R3b: verifies a request signed by the one key a wake token names, with NO database read: the same RFC 9421 checks as every
 * runner request (method, target URI against the configured origin, body digest, a nonce present, `created` inside the skew window, and the
 * key id equal to the key's own thumbprint), but the key comes from the verified token instead of `runner_lookup_by_jkt`. Any other key id,
 * and a small-order or malformed key, is 401. The nonce is not recorded (the same as hello and heartbeat): a replay inside the skew window
 * gets the same answer the runner already had.
 */
export async function verifyKeyBoundRequest(deps: Pick<RunnerCloudDeps, "origin" | "now">, path: string, req: RunnerHttpRequest, key: { jkt: string; x: string }): Promise<VerifiedSignature> {
  if (!isUsableEd25519Key(key.x)) throw UNAUTHORIZED();
  const jwk: Ed25519Jwk = { kty: "OKP", crv: "Ed25519", x: key.x };
  return checkSignature(deps, path, req, (keyid) => (keyid === key.jkt ? jwk : undefined));
}

/**
 * Verifies a request signed by the key it carries (a registration, which has no runner row yet). Returns the key's
 * thumbprint. A small-order or malformed key is refused here as well.
 */
export async function verifySelfSignedRequest(deps: RunnerCloudDeps, path: string, req: RunnerHttpRequest, jwk: Ed25519Jwk): Promise<string> {
  if (!isUsableEd25519Key(jwk.x)) throw new RunnerHttpError(400, "invalid_key", "the public key is not usable");
  const signature = await checkSignature(deps, path, req, (keyid) => (keyid.length === 43 ? jwk : undefined));
  return signature.keyid;
}

/**
 * Runs `fn` in a tenant transaction with `app.runner_id` set to the verified runner's id, for that transaction only. This
 * is the ONLY place that sets it (session and API-token routes never do), which keeps 0712's `runner_rotate_key` and
 * `runner_self_revoke` out of a signed-in member's reach. Anything `verifyRunnerRequest` did not return is refused.
 */
export async function withRunnerSession<T>(pool: RunnerCloudDeps["appUserPool"], runner: VerifiedRunner, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (!minted.has(runner)) throw new Error("withRunnerSession: not a verified runner");
  return withTenant(pool, runner.accountId, async (client) => {
    await client.query("SELECT set_config('app.runner_id', $1, true)", [runner.runnerId]);
    return fn(client);
  });
}
