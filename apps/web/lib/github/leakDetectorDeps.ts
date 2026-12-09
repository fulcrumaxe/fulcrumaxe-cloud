import { DISABLE_AUTO_MERGE_DOCUMENT, LEAK_DISMISS_MESSAGE, loadAppCredentials, readAppBotUserId, type InstallationHttp, type LeakDetectorDeps } from "@fx/github";
import { createPinnedAppFetch, openInstallationHttp } from "./installationHttp";

/**
 * D#845 TR-10: what the leak detector needs from this app. The bot is the `team` App's (the App the public repository's webhooks come from), and its
 * numeric user id is read through the same pinned fetch as its login. Each host-side action opens its own `leak_response` client (a host-minted token,
 * pinned to one pull request and one action) and sends that one request. A non-2xx answer, or a GraphQL answer that carries errors, is a failure, which
 * the detector records on the finding.
 */
export function buildLeakDetectorDeps(env: Record<string, string | undefined> = process.env, open: typeof openInstallationHttp = openInstallationHttp): LeakDetectorDeps {
  const fail = (): never => {
    throw new Error("leak detector: the host action was refused");
  };
  const using = async (http: InstallationHttp, send: () => Promise<{ status: number; body: unknown }>, okStatus: number): Promise<void> => {
    try {
      const res = await send();
      const errors = typeof res.body === "object" && res.body !== null && "errors" in res.body;
      if (res.status !== okStatus || errors) fail();
    } finally {
      await http.close?.();
    }
  };
  return {
    botUserId: () => {
      const credentials = loadAppCredentials(env)("team");
      const fetchImpl = createPinnedAppFetch();
      return readAppBotUserId({ appId: credentials.appId, privateKeyPem: credentials.privateKeyPem, fetchImpl, userFetchImpl: fetchImpl });
    },
    dismissReview: async ({ repoId, owner, name, prNumber, reviewId }) => {
      const http = await open("leak_response", { repoId, owner, name, prNumber, leak: { kind: "dismiss_review", reviewId } });
      await using(http, () => http.request({ method: "PUT", path: `/repos/${owner}/${name}/pulls/${prNumber}/reviews/${reviewId}/dismissals`, body: { message: LEAK_DISMISS_MESSAGE } }), 200);
    },
    disableAutoMerge: async ({ repoId, owner, name, prNumber, nodeId }) => {
      const http = await open("leak_response", { repoId, owner, name, prNumber, leak: { kind: "disable_auto_merge", nodeId } });
      await using(http, () => http.request({ method: "POST", path: "/graphql", body: { query: DISABLE_AUTO_MERGE_DOCUMENT, variables: { id: nodeId } } }), 200);
    },
  };
}
