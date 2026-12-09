import type { PoolClient } from "pg";
import { ENGINE_TWO_REPO_CAPABILITY } from "@fulcrumaxe/runner-protocol";
import { getTwoRepoCheck } from "@fx/core/src/repos/twinTwoRepo.js";
import { RunnerHttpError, type RunnerCloudDeps } from "./http.js";

/**
 * D#845 TR-3 (two-repo mode): what both code-token routes share. The public code repository of a twin is read from the twin's own row (`repo_twins.public_repo_id`) and never from the message; a code token is minted only while the twin
 * is `two_repo` and `ready`, the runner's latest hello lists `engine_two_repo_v1`, and the two-repo check passes (FU-560: every mint goes through `getTwoRepoCheck`, which re-checks when its stored answer is over an hour old or marked due).
 */
type Port = NonNullable<NonNullable<RunnerCloudDeps["engineCodeToken"]>["pr"]>;

/** The public repo's PR token: 12 an hour per runner and twin, like the private token's (its own bucket). */
export const CODE_PR_TOKEN_MINTS_PER_HOUR = 12;
/** The host push token: 30 an hour per runner and repository (about one push per pull request, plus two or three fix rounds, on a busy day). */
export const CODE_PUSH_TOKEN_MINTS_PER_HOUR = 30;

export interface CodeTwin {
  twinId: string;
  mode: string;
  state: string;
  publicRepo: { id: string; owner: string | null; name: string | null };
}

/** The live twin whose PRIVATE repository is `privateRepoId` (our row id), or null. Read inside the runner's own session, so row security shows only this account's. */
export async function readCodeTwin(client: PoolClient, accountId: string, privateRepoId: string): Promise<CodeTwin | null> {
  const row = (await client.query<{ id: string; mode: string; state: string; pub_id: string; gh_owner: string | null; gh_name: string | null }>(
    "SELECT t.id, t.mode, t.state, pub.id AS pub_id, pub.gh_owner, pub.gh_name FROM repo_twins t JOIN repos pub ON pub.account_id = t.account_id AND pub.id = t.public_repo_id WHERE t.account_id = $1 AND t.private_repo_id = $2 AND t.state <> 'removed'",
    [accountId, privateRepoId],
  )).rows[0];
  return row ? { twinId: row.id, mode: row.mode, state: row.state, publicRepo: { id: row.pub_id, owner: row.gh_owner, name: row.gh_name } } : null;
}

/** Whether this runner's latest hello lists the capability. */
export async function runnerListsTwoRepo(client: PoolClient, accountId: string, runnerId: string): Promise<boolean> {
  return ((await client.query("SELECT 1 FROM runner_capabilities WHERE account_id = $1 AND runner_id = $2 AND $3::text = ANY (capabilities)", [accountId, runnerId, ENGINE_TWO_REPO_CAPABILITY])).rowCount ?? 0) > 0;
}

/** A twin that may be handed code tokens right now (before the check): two-repo mode, ready, and a public repository that has a name on record. */
export const codeTwinUsable = (t: CodeTwin | null): t is CodeTwin & { publicRepo: { id: string; owner: string; name: string } } =>
  t !== null && t.mode === "two_repo" && t.state === "ready" && t.publicRepo.owner !== null && t.publicRepo.name !== null;

/**
 * The gate in front of every code-token mint: `getTwoRepoCheck` over the twin, never a flag read by hand. The check runs in its own tenant transaction with no runner in it (the definers that store its answer refuse a runner
 * session). Anything but a pass is 409 `two_repo_check_failed` with the closed code of what failed (`reason`), and nothing is minted; a check that could not be run at all fails closed the same way. The read tokens of a stale check are
 * revoked when it is done. Nothing of GitHub or of an error is sent.
 */
export async function requireTwoRepoCheck(deps: RunnerCloudDeps, accountId: string, twin: CodeTwin & { publicRepo: { id: string; owner: string; name: string } }, privateRepo: { id: string; owner: string; name: string }): Promise<void> {
  const port = deps.engineCodeToken;
  if (!port) throw new RunnerHttpError(503, "not_configured", "the runner API has no code repository credential configured");
  // The twin's own two rows are distinct by construction; a row that says otherwise is not a pair to hand a public token for.
  if (twin.publicRepo.id === privateRepo.id) throw new RunnerHttpError(409, "two_repo_check_failed", "the two-repo check did not pass", { reason: "twin_repo_not_private" });
  const open = port.openCheck([privateRepo, twin.publicRepo]);
  let result;
  try {
    result = await getTwoRepoCheck({ pool: deps.appUserPool, principal: { accountId, userId: null } }, twin.twinId, open.deps);
  } catch {
    // fx-swallow-ok: a check that could not be run (a read, a row that is gone) is a failed check: one fixed refusal, nothing of the error
    throw new RunnerHttpError(409, "two_repo_check_failed", "the two-repo check did not pass", { reason: "github_unavailable" });
  } finally {
    await open.close().catch(() => undefined);
  }
  if (!result.ok) throw new RunnerHttpError(409, "two_repo_check_failed", "the two-repo check did not pass", { reason: result.code });
}

/** One token from a port, with the same fixed refusals as the private token's mint. Nothing of GitHub or of the error is sent, and no token is in a message. */
export async function mintCodeToken(port: Port, repo: { id: string; owner: string; name: string }): Promise<{ token: string; expiresAt: Date }> {
  try {
    return await port.mint(repo);
  } catch (error) {
    // fx-swallow-ok: mapped to a fixed status below; nothing of the error (it may name an installation) is sent
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    const reason = typeof error === "object" && error !== null ? (error as { reason?: unknown }).reason : undefined;
    if (code === "app_not_installed") throw new RunnerHttpError(409, "app_not_installed", "the GitHub App is not installed on the repository");
    if (reason === "token_scope_mismatch") throw new RunnerHttpError(502, "token_scope_mismatch", "GitHub did not narrow the token as asked");
    throw new RunnerHttpError(503, "github_unavailable", "GitHub could not be asked");
  }
}
