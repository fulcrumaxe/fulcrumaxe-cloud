import { GITHUB_IDENTITY_PATH, GithubIdentityMessage, GithubIdentityReply } from "@fulcrumaxe/runner-protocol";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { NO_STORE } from "./machineLogin.js";
import { verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * D#845 ON-19b1: POST /api/runner/github-identity. The runner says which GitHub account is signed in on its machine (numeric id, login, scope names; never a token), or that GitHub refused the token, or that nobody is signed in.
 * It is stored on the runner's own facts row (migration 1134) by the definer that names the runner from the session. 200 `{recorded: true}`; 409 `no_facts` for a runner that has not yet sent its facts (hello first).
 */
export async function githubIdentityReportRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, GITHUB_IDENTITY_PATH, req, { replay: "once" });
  const m = parseMessage(GithubIdentityMessage, parseJsonBody(req));
  const args = m.state === "ok" ? ["ok", m.github_user_id, m.github_login, m.scopes] : m.state === "invalid" ? ["invalid", null, null, null] : [null, null, null, null];
  const ok = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => (await client.query<{ ok: boolean }>("SELECT runner_github_identity_record($1::text, $2::bigint, $3::text, $4::text[]) AS ok", args)).rows[0]?.ok === true),
  );
  if (!ok) throw new RunnerHttpError(409, "no_facts", "this runner has not reported its machine facts yet");
  return { status: 200, body: GithubIdentityReply.parse({ recorded: true }), headers: NO_STORE };
}
