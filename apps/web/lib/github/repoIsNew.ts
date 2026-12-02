import type { Pool } from "pg";
import { platformOpsPool } from "@fx/api/src/sse/pools.js";
import { withPlatformOps } from "@fx/core/src/tenancy/withPlatformOps.js";
import { openInstallationHttp } from "./installationHttp";

/**
 * PH-4.9-F3: whether a repository is brand new, asked of GitHub on every call through our App's read token (never remembered). "New" is a repository with no commit at all, which is
 * what the picker's create flow makes (`auto_init: false`): `GET /repos/{owner}/{name}/commits?per_page=1` answers 409 "Git Repository is empty." for it, and 200 with at least one commit
 * for anything that holds history. Everything else (a transport failure, a 403 or 404, a 409 without that message, a 200 with no commit, a body of another shape) is "unknown", which refuses.
 * The owner and name come from our own `repos` row, matched on the account as well as the id.
 */
export type RepoNewnessAnswer = "new" | "existing" | "unknown";

export function createAppRepoIsNew(deps: { pool?: () => Pool; open?: typeof openInstallationHttp } = {}) {
  const pool = deps.pool ?? platformOpsPool;
  const open = deps.open ?? openInstallationHttp;
  return {
    async isNew({ accountId, repoId }: { accountId: string; repoId: string }): Promise<RepoNewnessAnswer> {
      try {
        const rows = await withPlatformOps(pool(), async (client) => {
          const { rows } = await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE id = $1 AND account_id = $2", [repoId, accountId]);
          return rows;
        });
        const row = rows[0];
        if (!row || !row.gh_owner || !row.gh_name) return "unknown";
        const http = await open("read", { repoId, owner: row.gh_owner, name: row.gh_name });
        const res = await http.request({ method: "GET", path: `/repos/${row.gh_owner}/${row.gh_name}/commits`, query: { per_page: 1 } });
        if (res.status === 200) return Array.isArray(res.body) && res.body.length >= 1 ? "existing" : "unknown";
        const message = typeof res.body === "object" && res.body !== null ? (res.body as { message?: unknown }).message : undefined;
        return res.status === 409 && typeof message === "string" && message.toLowerCase().includes("empty") ? "new" : "unknown";
      } catch {
        // fx-swallow-ok: fail closed; "unknown" refuses with a fixed code, and the error text can carry the request URL
        return "unknown";
      }
    },
  };
}
