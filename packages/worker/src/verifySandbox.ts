import type { Pool } from "pg";
import { getMemberRole } from "@fx/core/src/tenancy/authorize.js";
import { withPlatformOps } from "@fx/core/src/tenancy/withPlatformOps.js";
import { isSigninAllowed, signinAllowlist } from "@fx/core/src/auth/signinAllowlist.js";
import { revokeVerifySession, signVerifySession, verifySessionSettings, verifySigningConfigured } from "@fx/core/src/auth/verifyRunSession.js";
import { restoreVerifyRun } from "@fx/core/src/verify/changes.js";
import { createPracticeObjects, type PracticeNeeds } from "@fx/core/src/verify/practice.js";
import type { VerifyDetailCode } from "@fx/core/src/verify/rows.js";
import { operatorTokenFor, verifyTargetHost, type VerifyAccessPort, type VerifyRouteEntry, type VerifyTarget } from "@fx/runner";

/**
 * D#6 P5: whether a repository's merged changes are checked in our sandbox, and the sign-in such a check uses. Every answer is read from the settings of #1956
 * (`verifySessionSettings`) and the database at the time of asking. The token goes to the caller (the sandbox target's firewall policy) and nowhere else.
 */
export interface VerifySandboxHooks {
  /** This deployment's own host names, from the platform's variables (never from a repository or a page). */
  ownHosts: (env: Record<string, string | undefined>) => ReadonlySet<string>;
  /** The deployment protection secret, only for one of our own hosts. */
  bypassSecretFor: (url: URL, env: Record<string, string | undefined>) => string | undefined;
  /** `@fx/api`'s `verifyFirewallRoutes`. */
  routes: () => readonly VerifyRouteEntry[];
  /** `@fx/api`'s `verifyExcusedNames`: refused reads the app's shell makes by itself, as stored. */
  excused: () => ReadonlySet<string>;
  /** `@fx/api`'s `verifySavesOn`: whether a check may save at all on this deployment. */
  saves: () => boolean;
}

export interface VerifySandbox extends VerifyAccessPort {
  enabled(repoId: string): boolean;
  excused: ReadonlySet<string>;
  saves(): boolean;
  /** The practice objects a check that may save gets (migration 1246). */
  practice(runId: string, repoId: string, itemTitle: string, needs: PracticeNeeds): Promise<void>;
  /** Why no session could be signed for this account and address, or null. Signs nothing. */
  check(accountId: string, baseUrl: string): Promise<VerifyDetailCode | null>;
}

export function createVerifySandbox(deps: { pool: Pool; platformOpsPool: Pool; env: Record<string, string | undefined>; hooks: VerifySandboxHooks }): VerifySandbox {
  const { env, hooks } = deps;
  const targetOf = (baseUrl: string): VerifyTarget => ({ baseUrl, deployKind: env.FX_DEPLOY_KIND, ownHosts: hooks.ownHosts(env) });

  async function check(accountId: string, baseUrl: string): Promise<VerifyDetailCode | null> {
    const settings = verifySessionSettings(env);
    if (settings === null) return "target_not_allowed";
    try {
      verifyTargetHost(targetOf(baseUrl));
    } catch {
      // fx-swallow-ok: answered with a closed word; the address is not echoed
      return "target_not_allowed";
    }
    const user = await withPlatformOps(deps.platformOpsPool, async (client) => (await client.query<{ github_login: string | null }>("SELECT github_login FROM users WHERE id = $1", [settings.userId])).rows[0]);
    // Our own setup, not the named account: the signing secret, the subscription switch, its token, the account list and the sign-in list.
    if (!verifySigningConfigured(env) || operatorTokenFor(env, accountId) === undefined || signinAllowlist(env) === null) return "sandbox_not_set_up";
    if (user === undefined) return "test_account_missing";
    if ((await getMemberRole(deps.pool, accountId, settings.userId)) === null) return "test_account_not_member";
    if (!isSigninAllowed(user.github_login, env)) return "test_account_not_allowed";
    return null;
  }

  return {
    check,
    excused: hooks.excused(),
    saves: () => hooks.saves(),
    practice: (runId, repoId, itemTitle, needs) => createPracticeObjects(deps.platformOpsPool, runId, repoId, itemTitle, needs),
    enabled: (repoId) => verifySessionSettings(env)?.repoIds.has(repoId.toLowerCase()) === true,
    async open({ accountId, runId, baseUrl }) {
      if ((await check(accountId, baseUrl)) !== null) return null;
      // Signing checks the run, the repository, the account and the user again.
      const signed = await signVerifySession({ pool: deps.pool, platformOpsPool: deps.platformOpsPool }, { accountId, runId }, env);
      if (signed === null) return null;
      const bypassSecret = hooks.bypassSecretFor(new URL(baseUrl), env);
      return { sessionToken: signed.token, target: targetOf(baseUrl), routes: hooks.routes(), ...(bypassSecret !== undefined && { bypassSecret }) };
    },
    async revoke(runId) {
      // With the settings off no session is accepted at all, so there is nothing to revoke.
      const settings = verifySessionSettings(env);
      if (settings !== null) await revokeVerifySession(deps.platformOpsPool, settings.userId, runId);
      // What the run changed goes back now; a failure here is retried by the verify stage sweep.
      await restoreVerifyRun(deps.platformOpsPool, runId);
    },
  };
}
