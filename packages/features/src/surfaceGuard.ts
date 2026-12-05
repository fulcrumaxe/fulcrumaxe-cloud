import { getSurfaces, getSurfacesWith, type SurfaceClient, type SurfaceSnapshot } from "./surfaceRead.js";
import type { SurfaceKey } from "./surfaces.js";

/**
 * The second layer of the product-surface boundary (D#893): the start points inside the domain functions ask these helpers whether the account's
 * surface is on, so a hidden surface cannot start work even when a route gate is missed.
 *
 * - The answer is the surface reader's (30 s memo; a failed read answers the catalogue defaults for the deploy environment, never "all on"), so the
 *   guard fails closed in production and stays open in staging and dev.
 * - A refusal is one fixed code, `surface_off`, and one fixed log event with the surface key and a counted skip; never an account id, a title or a row.
 * - Rule for every caller: gate STARTS, check BEFORE the first write, never gate a settle or finish path.
 */

/** The one code every refusal carries. */
export const SURFACE_OFF_CODE = "surface_off";

/** The one log event a refusal or a skipped webhook event writes. */
export const SURFACE_SKIP_EVENT = "surface.start_refused";

export class SurfaceOffError extends Error {
  readonly code = SURFACE_OFF_CODE;
  constructor(readonly surface: SurfaceKey) {
    super(SURFACE_OFF_CODE);
    this.name = "SurfaceOffError";
  }
}

/**
 * Run roles that are engine work: never held by the `pipeline` surface at a start. The project survey is the engine product's own run (its role name is
 * `SURVEY_ROLE` of the runner protocol; `@fx/core`'s test pins the two together).
 */
export const ENGINE_RUN_ROLES: readonly string[] = Object.freeze(["project-surveyor"]);

type Pool = Parameters<typeof getSurfaces>[0];

const isOn = (snapshot: SurfaceSnapshot, key: SurfaceKey): boolean => snapshot.surfaces.find((s) => s.key === key)?.on === true;

/** One fixed line per refusal: the event, the surface and the place that refused. No account, no row, no text from a request. */
export function logSurfaceSkip(surface: SurfaceKey, where: string): void {
  console.warn(JSON.stringify({ event: SURFACE_SKIP_EVENT, code: SURFACE_OFF_CODE, surface, where }));
}

/** True when the surface is on for the account. */
export async function surfaceOnFor(pool: Pool, accountId: string, key: SurfaceKey): Promise<boolean> {
  return isOn(await getSurfaces(pool, accountId), key);
}

/** Throws `SurfaceOffError` (after one logged skip) when the surface is off for the account. Call it before the first write. */
export async function assertSurfaceOn(pool: Pool, accountId: string, key: SurfaceKey, where: string): Promise<void> {
  if (await surfaceOnFor(pool, accountId, key)) return;
  logSurfaceSkip(key, where);
  throw new SurfaceOffError(key);
}

/** The same check on a client already inside the account's transaction; a failed read does not abort that transaction. */
export async function surfaceOnWith(client: SurfaceClient, accountId: string, key: SurfaceKey): Promise<boolean> {
  return isOn(await getSurfacesWith(client, accountId), key);
}
