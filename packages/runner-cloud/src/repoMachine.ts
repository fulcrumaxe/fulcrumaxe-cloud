import type { PoolClient } from "pg";
import { RUNNER_ONLINE_SECONDS, runnerLiveSql } from "@fx/runner";
import { configuredWakeKey, readWakeKey } from "./wakeToken.js";

/**
 * Whether the machine of each repo is there, by the rule the Machines list uses (`runnerLiveSql`, as in placement.ts). It says nothing about the engine on it: an engine that has stopped
 * reporting leaves its machine online. A repo's machine is the one its project is placed on, else the runner of its newest engine session; a removed runner, or a repo with neither, is `none`.
 */
export type RepoMachine = "online" | "offline" | "none";

export async function readRepoMachines(client: Pick<PoolClient, "query">, accountId: string, repoIds: readonly string[], now: Date = new Date()): Promise<Map<string, RepoMachine>> {
  const out = new Map<string, RepoMachine>(repoIds.map((id) => [id, "none"]));
  if (repoIds.length === 0) return out;
  const live = runnerLiveSql({ runner: "rn", now: "$3", onlineSeconds: "$4", wakeEnabled: configuredWakeKey(() => readWakeKey(process.env)) !== null });
  const { rows } = await client.query<{ repo_id: string; live: boolean }>(
    `SELECT g.repo_id, COALESCE(${live}, false) AS live
       FROM unnest($2::uuid[]) AS g(repo_id)
       CROSS JOIN LATERAL (SELECT COALESCE(
              (SELECT p.runner_id FROM project_placements p WHERE p.account_id = $1 AND p.repo_id = g.repo_id LIMIT 1),
              (SELECT y.runner_id FROM engine_sessions y WHERE y.account_id = $1 AND y.repo_id = g.repo_id ORDER BY y.first_event_at DESC NULLS LAST, y.created_at DESC LIMIT 1)) AS runner_id) pick
       JOIN runners rn ON rn.id = pick.runner_id AND rn.account_id = $1 AND rn.revoked_at IS NULL`,
    [accountId, [...repoIds], now, RUNNER_ONLINE_SECONDS],
  );
  for (const r of rows) out.set(r.repo_id, r.live ? "online" : "offline");
  return out;
}
