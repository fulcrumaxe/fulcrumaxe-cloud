import type { Pool } from "pg";
import { createPool } from "@fx/db/src/pool";
import { getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead";
import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";

let cachedPool: Pool | undefined;

/** The platform_ops pool, built on the first operator health call (the environment-level read needs no account). Null while the login is not configured. */
function platformOpsPool(): Pool | null {
  if (cachedPool) return cachedPool;
  const url = process.env.DATABASE_URL_PLATFORM_OPS;
  if (!url) return null;
  cachedPool = createPool(url);
  return cachedPool;
}

/**
 * The environment-level surface flags for the operator's health call. The read is memoised for 30 s inside @fx/features, so a polling
 * operator costs one indexed query per 30 s. A missing login or a failed read answers the catalogue defaults for this deploy environment
 * (the reader logs the failure itself); health must not fail because it could not look.
 */
export async function readSurfaceFlags(): Promise<Record<SurfaceKey, boolean>> {
  const pool = platformOpsPool();
  if (pool === null) return surfaceFlags({ surfaces: resolveSurfaces({ deployEnv: process.env.FX_DEPLOY_ENV }), fallback: true });
  return surfaceFlags(await getSurfaces(pool));
}
