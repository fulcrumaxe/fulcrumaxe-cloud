import type { Pool } from "pg";
import { createPool } from "@fx/db/src/pool";
import { getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead";
import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";

/**
 * D#893 PR-5b: the surface gate of a cron that starts or sweeps work of one cloud-only surface. A cron has no caller, so there is no account to ask: it answers
 * "is this surface on for anyone". It is NOT on when
 *
 *   - the environment level says off (stored row, or the catalogue default for `FX_DEPLOY_ENV`: engine only in production), AND
 *   - no account holds an `on` override for it.
 *
 * When it is not on, the cron answers a counted skip and opens no worker, so an engine-only environment spends nothing here. When it is on, the cron runs as before.
 * What this does NOT do is filter the rows of one account whose override is `off` while the surface is on elsewhere: the sweeps list through database functions with a
 * batch limit, so a filter applied after the list would let rows of an off account fill the batch and starve the accounts that have the surface. Per-account filtering
 * needs those list functions changed (a migration); until then such an account's rows are swept with everyone's.
 *
 * Fails closed, never errors:
 *   - the environment read is `getSurfaces` (30 s memo; a failed read answers the catalogue defaults, never "all on");
 *   - a failed override read is "no override" (so the cron skips, in production);
 *   - no platform_ops login configured answers the catalogue defaults;
 *   - an unknown or `engine` surface is decided without a read (`engine` is on, anything unknown is off).
 *
 * The override answer is memoised for 30 s per surface, the same window as the rest of the surface reads, so a once-a-minute cron costs one tiny query a minute while off.
 */
export const CRON_SURFACE_TTL_MS = 30_000;

/** The body of a skipped tick: a 200, never an error, with a reason a log search can count. */
export const SURFACE_OFF_SKIP = { skipped: true, reason: "surface_off" } as const;

export interface CronSurfaceDeps {
  /** The platform_ops pool (it can read every account's overrides); null while its login is not configured. */
  pool(): Pool | null;
  read: typeof getSurfaces;
  /** True when some account holds an `on` override for the surface. */
  anyOverrideOn(pool: Pool, surface: SurfaceKey): Promise<boolean>;
  deployEnv(): string | undefined;
  now(): number;
}

let cachedPool: Pool | undefined;

const realDeps: CronSurfaceDeps = {
  pool: () => {
    if (cachedPool) return cachedPool;
    const url = process.env.DATABASE_URL_PLATFORM_OPS;
    if (!url) return null;
    cachedPool = createPool(url);
    return cachedPool;
  },
  read: getSurfaces,
  anyOverrideOn: async (pool, surface) => (await pool.query("SELECT 1 FROM account_surfaces WHERE surface_key = $1 AND state = 'on' LIMIT 1", [surface])).rows.length > 0,
  deployEnv: () => process.env.FX_DEPLOY_ENV,
  now: Date.now,
};

export function createCronSurfaceCheck(overrides: Partial<CronSurfaceDeps> = {}): (surface: string) => Promise<boolean> {
  const deps = { ...realDeps, ...overrides };
  const memo = new Map<string, { at: number; on: boolean }>();
  return async (surface) => {
    if (surface === "engine") return true;
    const defaults = surfaceFlags({ surfaces: resolveSurfaces({ deployEnv: deps.deployEnv() }), fallback: true }) as Record<string, boolean>;
    if (!Object.hasOwn(defaults, surface)) return false;
    const pool = deps.pool();
    if (pool === null) return defaults[surface] === true;
    let envOn = defaults[surface] === true;
    try {
      envOn = (surfaceFlags(await deps.read(pool)) as Record<string, boolean>)[surface] === true;
    } catch {
      // fx-swallow-ok: the reader already answers the catalogue defaults on a failed read; a throw anyway keeps those defaults, never "on"
    }
    if (envOn) return true;
    const hit = memo.get(surface);
    if (hit !== undefined && deps.now() - hit.at >= 0 && deps.now() - hit.at < CRON_SURFACE_TTL_MS) return hit.on;
    let on = false;
    try {
      on = await deps.anyOverrideOn(pool, surface as SurfaceKey);
    } catch {
      // fx-swallow-ok: a failed override read is "no override": the cron skips (off), it never runs because a read failed
      on = false;
    }
    memo.set(surface, { at: deps.now(), on });
    return on;
  };
}

/** The check the cron routes use. */
export const cronSurfaceActive = createCronSurfaceCheck();
