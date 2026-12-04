import type { Pool } from "pg";
import { reportError } from "@fx/telemetry";

/**
 * D#893 PR-5c: the stored surface layers of the account that owns a sandbox's live run, read on the narrow gh-proxy login.
 *
 * The question goes to `resolve_sandbox_surface_states` (migration 1160). Its one input is the sandbox name from the verified OIDC claim; the account comes from the
 * run row alone, so no caller can ask about another account. The answer is the raw layers (the layering itself, account over environment over catalogue default,
 * stays in packages/features and is applied by the caller), plus the account id.
 *
 * Fails closed by returning null: no row (no single live run), a row without a well-formed account id, a null name, or any database error. The caller treats null as
 * "the surface cannot be read" and refuses.
 */
export interface RunSurfaceLayers {
  accountId: string;
  environmentRows: { surfaceKey: string; state: string }[];
  accountRows: { surfaceKey: string; state: string }[];
}

export type RunSurfaceReader = (sandboxName: string) => Promise<RunSurfaceLayers | null>;

interface StatesRow {
  account_id: unknown;
  surface_key: unknown;
  env_state: unknown;
  account_state: unknown;
}

const QUERY = "SELECT account_id, surface_key, env_state, account_state FROM public.resolve_sandbox_surface_states($1)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createRunSurfaceReader(ghProxyPool: Pool): RunSurfaceReader {
  return async function readRunSurfaces(sandboxName: string): Promise<RunSurfaceLayers | null> {
    if (typeof sandboxName !== "string" || sandboxName === "") return null;
    let rows: StatesRow[];
    try {
      rows = (await ghProxyPool.query<StatesRow>(QUERY, [sandboxName])).rows;
    } catch (err) {
      reportError(err, { stage: "github.run_surface_read" });
      return null;
    }
    if (rows.length === 0) return null;
    const first = rows[0]!;
    if (typeof first.account_id !== "string" || !UUID.test(first.account_id)) return null;
    const environmentRows: RunSurfaceLayers["environmentRows"] = [];
    const accountRows: RunSurfaceLayers["accountRows"] = [];
    for (const row of rows) {
      // Every row must name the same account; a mix means the answer cannot be trusted.
      if (row.account_id !== first.account_id) return null;
      if (row.surface_key === null) continue;
      if (typeof row.surface_key !== "string") return null;
      if (typeof row.env_state === "string") environmentRows.push({ surfaceKey: row.surface_key, state: row.env_state });
      if (typeof row.account_state === "string") accountRows.push({ surfaceKey: row.surface_key, state: row.account_state });
    }
    return { accountId: first.account_id, environmentRows, accountRows };
  };
}
