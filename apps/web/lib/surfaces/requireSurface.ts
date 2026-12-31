import type { Pool } from "pg";
import { getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead";
import { deployProfile, isSurfaceKey } from "@fx/features/src/surfaces";

/**
 * The web side of the product surface gate (D#893): one question, "does this account have this surface", asked by every gated runner route.
 *
 * Fail closed, in four ways:
 *   - an unknown surface key is off;
 *   - `engine` and `always` are on WITHOUT a read, so the base product keeps working through a database blip;
 *   - when the stored state cannot be read, `getSurfaces` answers the catalogue defaults for the deploy environment (engine only in production), never "all on";
 *   - a read that throws is a thrown error (a 500), never an "on".
 *
 * `surfaceDeps.read` is the one seam: tests replace it, nothing in `src` does.
 */
export const surfaceDeps: { read: typeof getSurfaces } = { read: getSurfaces };

export async function surfaceIsOn(pool: Pool, accountId: string, surface: string): Promise<boolean> {
  if (surface === "always") return true;
  if (surface === "engine") return deployProfile() !== "machines";
  if (!isSurfaceKey(surface)) return false;
  return surfaceFlags(await surfaceDeps.read(pool, accountId))[surface] === true;
}
