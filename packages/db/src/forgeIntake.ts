/**
 * Whether the engine product ("Forge") takes anything NEW: an Engine plan or more engines, a first project set-up, the engine on a repository it has never had,
 * a server, a private twin. This is the one place that decides it; no database row and no setting reads or overrides it. What already exists is not asked:
 * it keeps running, stopping, updating, moving and being removed, and its bills are paid as before.
 *
 * To offer the engine again, set `open` to true here. It is a property, not a constant, so that the tests of what the engine does can run with it open.
 */
export const forgeIntake: { open: boolean } = { open: false };

export const FORGE_CLOSED_CODE = "forge_closed";
export const FORGE_CLOSED_SENTENCE = "New engine projects, engine plans and servers are not offered. What you already have keeps working.";

/**
 * SQL, true when the engine has had the repository `repo` of account `account` (both SQL expressions): a set-up of any phase, a session or a project on a
 * machine. With `bridged`, a runner that has reported bridging it counts too: only for connecting that bridge. The report is the runner's own word, and an
 * engine it then runs is not asked about the plan, so no set-up, new tick or operate rests on it. Every place that asks "has the engine had this repository" uses this one expression.
 */
export function engineHadSql(account: string, repo: string, o: { bridged: boolean }): string {
  const tables = ["project_setups", "engine_sessions", "project_placements", ...(o.bridged ? ["engine_runner_bridges"] : [])];
  return `(${tables.map((t) => `EXISTS (SELECT 1 FROM ${t} h WHERE h.account_id = ${account} AND h.repo_id = ${repo})`).join(" OR ")})`;
}

/** The same as a query: `$1` the account, `$2` the repository, the answer in `had`. */
export const engineHasHadSql = (o: { bridged: boolean }): string => `SELECT ${engineHadSql("$1", "$2", o)} AS had`;

/**
 * Whether the engine has had anything for this account (`$1`), the answer in `had`: a set-up, a session, a project on a machine, a bridge or a ticked
 * repository, or a paid engine. The screens that run an engine are offered on this while nothing new is taken.
 */
export const ACCOUNT_HAS_ENGINE_SQL = `SELECT (${["project_setups", "engine_sessions", "project_placements", "engine_runner_bridges", "engine_bridge_repos"]
  .map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE account_id = $1)`)
  .join(" OR ")} OR EXISTS (SELECT 1 FROM accounts WHERE id = $1 AND engine_quantity > 0)) AS had`;
