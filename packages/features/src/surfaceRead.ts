import { withTenant } from "@fx/db/src/withTenant.js";
import { normalizeDeployEnv, resolveSurfaces, SURFACE_KEYS, type DeployStage, type ResolvedSurface, type SurfaceKey, type SurfaceRow } from "./surfaces.js";

/**
 * The read path of the product surfaces (D#893): one query through
 * `surface_states()` (migration 1154), a short per-instance memo, and a
 * fallback that can never show more than the catalogue says.
 *
 * - `surface_states()` returns raw rows `(surface_key, env_state, account_state)`;
 *   the layering (account over environment over catalogue default, `engine`
 *   always on) stays in `resolveSurfaces()` and is NOT repeated here. This file
 *   only maps each row into the resolver's `{ surfaceKey, state }` shape.
 * - The memo is 30 s: turning a surface on or off reaches every warm instance
 *   within that window. Account entries are keyed by account id and capped.
 * - If the read fails, the answer is the catalogue default for `FX_DEPLOY_ENV`
 *   (never "all on"; in production that is engine only, so the base product
 *   keeps working through a database blip). The fallback is logged and is NOT
 *   memoised, so the first read after the database is back sees the real rows.
 */

type DbPool = Parameters<typeof withTenant>[0];

export const SURFACE_MEMO_TTL_MS = 30_000;
export const SURFACE_MEMO_MAX_ACCOUNTS = 1000;

/** One row of `surface_states()`, as the database returns it. */
export interface SurfaceStateRow {
  readonly surface_key: string;
  readonly env_state: string | null;
  readonly account_state: string | null;
}

export interface SurfaceSnapshot {
  readonly surfaces: readonly ResolvedSurface[];
  /** True when the database could not be read and these are the catalogue defaults. */
  readonly fallback: boolean;
}

/** What the fallback reports: the deploy stage it fell back to and the error's class name, never a message or a row. */
export interface SurfaceFallbackInfo {
  readonly deployEnv: DeployStage;
  readonly errorName: string;
}

export interface SurfaceReaderOptions {
  /** Clock in ms. Defaults to `Date.now`; tests pass a fake. */
  readonly now?: () => number;
  /** The deploy environment, read at each call. Defaults to `process.env.FX_DEPLOY_ENV`. */
  readonly deployEnv?: () => string | null | undefined;
  /** Called once per failed read. Defaults to one fixed console.warn line plus these two fields. */
  readonly onFallback?: (info: SurfaceFallbackInfo) => void;
  readonly ttlMs?: number;
  readonly maxAccounts?: number;
  /** Replaces the database read (tests). Receives `null` for the environment level. */
  readonly readRows?: (pool: DbPool, accountId: string | null) => Promise<readonly SurfaceStateRow[]>;
}

/** Maps `surface_states()` rows to the resolver's two row lists. A null state means "no row at that level". */
export function mapSurfaceStates(rows: readonly SurfaceStateRow[]): { environmentRows: SurfaceRow[]; accountRows: SurfaceRow[] } {
  const environmentRows: SurfaceRow[] = [];
  const accountRows: SurfaceRow[] = [];
  for (const row of rows) {
    if (row.env_state !== null) environmentRows.push({ surfaceKey: row.surface_key, state: row.env_state });
    if (row.account_state !== null) accountRows.push({ surfaceKey: row.surface_key, state: row.account_state });
  }
  return { environmentRows, accountRows };
}

/** The real read: one `surface_states()` call, scoped to the account when one is given (the function reads the session's own account only). */
async function queryStates(pool: DbPool, accountId: string | null): Promise<readonly SurfaceStateRow[]> {
  const sql = "SELECT surface_key, env_state, account_state FROM surface_states()";
  if (accountId === null) return (await pool.query<SurfaceStateRow>(sql)).rows;
  return withTenant(pool, accountId, async (client) => (await client.query<SurfaceStateRow>(sql)).rows);
}

/** `{ pipeline: false, ... }` for every key; the shape of the health line and of later entitlement reads. */
export function surfaceFlags(snapshot: SurfaceSnapshot): Record<SurfaceKey, boolean> {
  const flags = {} as Record<SurfaceKey, boolean>;
  for (const key of SURFACE_KEYS) flags[key] = snapshot.surfaces.find((s) => s.key === key)?.on === true;
  return flags;
}

interface MemoEntry {
  readonly at: number;
  readonly snapshot: SurfaceSnapshot;
}

export interface SurfaceReader {
  /** `accountId` omitted or null reads the environment level (no account's overrides). */
  get(pool: DbPool, accountId?: string | null): Promise<SurfaceSnapshot>;
  clear(): void;
}

export function createSurfaceReader(options: SurfaceReaderOptions = {}): SurfaceReader {
  const now = options.now ?? Date.now;
  const deployEnv = options.deployEnv ?? ((): string | undefined => process.env.FX_DEPLOY_ENV);
  const onFallback = options.onFallback ?? ((info: SurfaceFallbackInfo): void => console.warn("surfaces: read failed, using the catalogue defaults", info));
  const ttl = options.ttlMs ?? SURFACE_MEMO_TTL_MS;
  const maxAccounts = options.maxAccounts ?? SURFACE_MEMO_MAX_ACCOUNTS;
  const readRows = options.readRows ?? queryStates;
  let environmentEntry: MemoEntry | undefined;
  const accountEntries = new Map<string, MemoEntry>();

  const fresh = (entry: MemoEntry | undefined): SurfaceSnapshot | undefined => (entry !== undefined && now() - entry.at < ttl && now() >= entry.at ? entry.snapshot : undefined);

  return {
    async get(pool, accountId = null) {
      const hit = fresh(accountId === null ? environmentEntry : accountEntries.get(accountId));
      if (hit !== undefined) return hit;
      const env = deployEnv();
      try {
        const { environmentRows, accountRows } = mapSurfaceStates(await readRows(pool, accountId));
        const snapshot: SurfaceSnapshot = { surfaces: resolveSurfaces({ deployEnv: env, environmentRows, accountRows }), fallback: false };
        const entry: MemoEntry = { at: now(), snapshot };
        if (accountId === null) environmentEntry = entry;
        else {
          accountEntries.delete(accountId);
          if (accountEntries.size >= maxAccounts) {
            const oldest = accountEntries.keys().next();
            if (!oldest.done) accountEntries.delete(oldest.value);
          }
          accountEntries.set(accountId, entry);
        }
        return snapshot;
      } catch (err) {
        // fx-swallow-ok: the failed read is reported through onFallback (one logged line) and answered with the catalogue defaults, never with more than they allow
        onFallback({ deployEnv: normalizeDeployEnv(env), errorName: err instanceof Error ? err.name : "unknown" });
        return { surfaces: resolveSurfaces({ deployEnv: env }), fallback: true };
      }
    },
    clear() {
      environmentEntry = undefined;
      accountEntries.clear();
    },
  };
}

const defaultReader = createSurfaceReader();

/** The process-wide reader: `getSurfaces(pool)` for the environment, `getSurfaces(pool, accountId)` for one account. */
export function getSurfaces(pool: DbPool, accountId?: string | null): Promise<SurfaceSnapshot> {
  return defaultReader.get(pool, accountId);
}

/** Test seam for the process-wide reader's memo. */
export function clearSurfaceMemo(): void {
  defaultReader.clear();
}
