import type { Pool } from "pg";
import type { Target } from "@fx/features/src/surfaceClassification.js";
import { deployProfile, resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces.js";
import { machinesAllowsOperation } from "@fx/features/src/machinesProfile.js";
import { getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead.js";
import { ApiError } from "./errors.js";
import { surfaceOfOperation } from "./routeSurfaces.js";

/**
 * The server-side surface gate of `/api/v1` (D#893). The dispatcher asks
 * `requireSurface` once per call, after it knows who the caller is and
 * before the body is read, the session rate bucket is charged, anything is
 * stored for idempotency or any handler runs, so a refused call does no work.
 *
 * Fail closed, in three ways:
 *   - an operation with no classification is refused (the inventory test
 *     keeps that from happening in the shipped registry);
 *   - a surface key the catalogue does not know is off;
 *   - when the stored state cannot be read, `getSurfaces` answers the
 *     catalogue defaults for the deploy environment (engine only in
 *     production), never "all on".
 * `engine` and `always` operations never read the database: the base
 * product keeps working through a database blip.
 */

/** The refusal. One fixed message and code: it names no surface, so it tells a caller nothing about what exists. */
export function surfaceOffError(): ApiError {
  return new ApiError(404, "surface_off", "This feature is not part of your workspace yet.");
}

/** What the dispatcher reads through. Tests replace the members; nothing in production does. */
export interface SurfaceGateDeps {
  surfaceOf: (operationId: string) => Target | undefined;
  read: typeof getSurfaces;
}

export const surfaceGateDeps: SurfaceGateDeps = {
  surfaceOf: surfaceOfOperation,
  read: getSurfaces,
};

/** Throws the 404 `surface_off` unless `surface` is reachable for `accountId` (null: the environment level, for a caller with no account). */
export async function requireSurface(pool: Pool, accountId: string | null, surface: Target | undefined): Promise<void> {
  if (surface === undefined) throw surfaceOffError();
  // D#6: in the machines profile `engine` is a part that is not there, so it is not waved through.
  if (surface === "engine" && deployProfile() === "machines") throw surfaceOffError();
  if (surface === "always" || surface === "engine") return;
  const snapshot = await surfaceGateDeps.read(pool, accountId);
  if (surfaceFlags(snapshot)[surface] !== true) throw surfaceOffError();
}

/** The gate for one operation by id. */
export async function requireOperationSurface(pool: Pool, accountId: string | null, operationId: string): Promise<void> {
  // D#6: the machines profile answers a closed list of operations; an operation that is not on it, `always` ones too, is refused like a switched-off surface.
  if (deployProfile() === "machines" && !machinesAllowsOperation(operationId)) throw surfaceOffError();
  return requireSurface(pool, accountId, surfaceGateDeps.surfaceOf(operationId));
}

/** The gate for the surface a request body asks for (checkout plan, onboarding track); `undefined` means the body adds no requirement. */
export async function requireBodySurface(pool: Pool, accountId: string, surface: SurfaceKey | undefined): Promise<void> {
  if (surface === undefined) return;
  await requireSurface(pool, accountId, surface);
}

/**
 * The environment-level flags for the served API reference. A caller with no
 * database (or a failing one) gets the catalogue defaults for the deploy
 * environment, the same fallback `getSurfaces` itself applies.
 */
export async function environmentSurfaceFlags(getPool: () => Pool): Promise<Record<SurfaceKey, boolean>> {
  try {
    return surfaceFlags(await surfaceGateDeps.read(getPool(), null));
  } catch {
    // fx-swallow-ok: the pool could not even be built; the reference is then filtered by the catalogue defaults, never shown in full
    return surfaceFlags({ surfaces: resolveSurfaces({ deployEnv: process.env.FX_DEPLOY_ENV }), fallback: true });
  }
}
