import { resolveChecked } from "@fx/net-guard";
import { platformOpsPool } from "@fx/api/src/sse/pools.js";
import type { RunnerCloudDeps } from "@fx/runner-cloud";
import { InstallationTokenCache, createRepoInstallationResolver, createSetupPushPort, createTwoRepoReadPort, loadAppCredentials, type SetupPushDeps, type SetupPushPort } from "@fx/github";
import { buildAccessTokenRequester, nodeHttpsPinnedRequester } from "../../app/api/gh-proxy/[...path]/handler";

/** D#845 ON-18: the live side of a running session's repo token (an `engine_session` token: one repository, the five permissions). The same App credentials and requester as the setup push; minted fresh per ask, never cached. */
export function createLiveEngineRepoTokenPort(env: NodeJS.ProcessEnv = process.env): SetupPushPort {
  return createSetupPushPort(
    {
      resolveInstallation: (repoId) => createRepoInstallationResolver(platformOpsPool())(repoId),
      appCredentials: loadAppCredentials(env),
      requester: buildAccessTokenRequester({ resolveUpstream: (host, lookupFn) => resolveChecked(host, lookupFn), forwardPinned: nodeHttpsPinnedRequester }),
      cache: new InstallationTokenCache(),
    },
    "engine_session",
  );
}

/**
 * D#845 ON-8f: the live side of a project setup's push credential. A `setup_push` token (one customer repository, contents write and metadata read) is minted per call, never cached, and handed to the runner, which
 * revokes it after the push. It needs no setting of its own: the App credentials are the ones the other GitHub calls use, and a missing App makes the mint fail closed.
 */
export function createLiveSetupPushPort(env: NodeJS.ProcessEnv = process.env): SetupPushPort {
  return createSetupPushPort({
    resolveInstallation: (repoId) => createRepoInstallationResolver(platformOpsPool())(repoId),
    appCredentials: loadAppCredentials(env),
    requester: buildAccessTokenRequester({ resolveUpstream: (host, lookupFn) => resolveChecked(host, lookupFn), forwardPinned: nodeHttpsPinnedRequester }),
    cache: new InstallationTokenCache(),
  });
}

/**
 * D#845 TR-3 / FU-559: the live side of a two-repo twin's public code repository. `pr` mints the `engine_code_pr` token and `push` the host-only `engine_code_push` token (each for one repository, fresh, never cached, with the revoke for one
 * that was made and not handed out); `openCheck` opens the check's GitHub reads for the two repositories, each served by an `administration: read` token minted on first use and revoked by `close`. The same App credentials and requester as
 * the other ports; nothing is read from the environment until a mint needs it, and a missing App makes every mint fail closed. The slug of the write App is read on each check (the classic-protection bypass list names it; unset reads as "no
 * slug", which refuses any app on that list).
 */
export function createLiveEngineCodeTokenPorts(env: NodeJS.ProcessEnv = process.env): NonNullable<RunnerCloudDeps["engineCodeToken"]> {
  const deps: SetupPushDeps = {
    resolveInstallation: (repoId) => createRepoInstallationResolver(platformOpsPool())(repoId),
    appCredentials: loadAppCredentials(env),
    requester: buildAccessTokenRequester({ resolveUpstream: (host, lookupFn) => resolveChecked(host, lookupFn), forwardPinned: nodeHttpsPinnedRequester }),
    cache: new InstallationTokenCache(),
  };
  return {
    pr: createSetupPushPort(deps, "engine_code_pr"),
    push: createSetupPushPort(deps, "engine_code_push"),
    openCheck: (repos) => {
      const reads = createTwoRepoReadPort(deps, repos);
      return { deps: { github: reads, appSlug: env.GITHUB_APP_TEAM_SLUG?.trim() ?? "" }, close: () => reads.close() };
    },
  };
}
