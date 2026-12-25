import type { PrCloseHttp } from "@fx/worker";
import { fenceForPrClose } from "./localOnlyHttp";
import { createRunPullRequestPort, type GithubRequest, type PullRequestRepo, type RunPullRequestPort, type SetupFinishPort } from "@fx/runner-cloud";
import type { ContinuationBasePort } from "@fx/runner";
import { createBranchSyncPort, type BranchSyncPort, type InstallationHttpRequest } from "@fx/github";
import { openInstallationHttp, readRepoAppLogin } from "./installationHttp";

/**
 * D#6 R2b-3e: the live GitHub side of the `done` pull request for a `runner_local` repo. The client is the App's installation on the
 * repository (the same stored installation `createAppRepoVisibility` reads through; `openInstallationHttp` resolves it from our own
 * `repos` and `installations` rows), opened with the `runner_pr` token: one repository, metadata and contents read, pull requests
 * write. `createRunPullRequestPort` puts every call through `localOnlyGithub`, so only the allowlist's A1 to A5 ever reach it; this
 * file only translates a request into the installation client's shape.
 */
const METHODS = new Set<string>(["GET", "POST", "PATCH", "PUT"]);

/** The raw pull-request installation client. Private to this file on purpose: it can send any GraphQL and its token reads contents, so no caller outside gets it unfenced. */
function openRunnerPrHttp(open: typeof openInstallationHttp, repo: { repoId: string; owner: string; name: string }) {
  return open("runner_pr", { repoId: repo.repoId, owner: repo.owner, name: repo.name });
}

/**
 * The branch cleanup sweep's client for a paired item's private pull request (lib/github/prClose.ts): the pull-request installation client already
 * behind the local-only fence, for every mode, so only the allowlist's A3 (list by head) and A5 (close) can be sent and GraphQL, contents and anything
 * else are refused before a request. The raw client is never returned.
 */
export async function openFencedPrCloseClient(open: typeof openInstallationHttp, repo: { repoId: string; owner: string; name: string }): Promise<PrCloseHttp> {
  return fenceForPrClose(await openRunnerPrHttp(open, repo));
}

export function createAppRunPullRequestPort(deps: { open?: typeof openInstallationHttp; appLogin?: (repo: PullRequestRepo) => Promise<string> } = {}): SetupFinishPort {
  const open = deps.open ?? openInstallationHttp;
  const appLogin = deps.appLogin ?? ((repo: PullRequestRepo) => readRepoAppLogin(repo.id));
  return createRunPullRequestPort({
    appLogin,
    async open(repo, purpose) {
      // D#845 ON-8f2b: the install step's labels need `issues: write` and `POST /labels`, which the pull request kind holds neither of; they go through the `setup_labels` kind (the one write, exact list).
      // D#845 ON-13a4: the finish phase's Discussions and issues go through the `setup_finish` kind (Discussions and Issues write, no contents), never the pull request token.
      const target = { repoId: repo.id, owner: repo.owner, name: repo.name };
      // D#845 ON-24a (FU-322): the install and engine-update pull request's mark-ready goes through the `setup_ready` kind (contents write, `POST /graphql` only); the port fences it to the one MarkReady document.
      // D#845 ON-20a: the install merge (A10) goes through the merge gate's client, the only pull request kind whose token holds contents write; the port's `installMerge` pin leaves it that one call.
      // D#845 ON-27f: the public repository's issues are READ through the read-only `issue_read` kind (a GET-only client whose token holds `issues: read` and `metadata: read` and no write), and the one copy is opened through the `twin_issue` kind (one POST, exact body).
      const http = purpose === "issue_read" ? await open("issue_read", target) : purpose === "twin_issue" ? await open("twin_issue", target) : purpose === "setup_labels" ? await open("setup_labels", target) : purpose === "setup_finish" ? await open("setup_finish", target) : purpose === "setup_ready" ? await open("setup_ready", target) : purpose === "setup_merge" ? await open("merge_gate", target) : purpose === "engine_checks" ? await open("engine_checks_read", target) :await openRunnerPrHttp(open, target);
      return {
        request(req: GithubRequest) {
          if (!METHODS.has(req.method)) return Promise.reject(new Error("method_refused"));
          // The client sets its own Accept (application/vnd.github+json), authorization and API version; the caller's headers are not forwarded.
          const out: InstallationHttpRequest = { method: req.method as InstallationHttpRequest["method"], path: req.path, query: req.query, body: req.body };
          return http.request(out);
        },
        // A client that holds a credential to release (`setup_labels` revokes its token) is closed by the port that opened it.
        ...(http.close === undefined ? {} : { close: () => http.close!() }),
      };
    },
  });
}

/**
 * D#6 R2b-3f: a continuation's branch head, read at its dispatch through the same port (the default branch, then `RunBranchState`). The
 * answer is the branch's head object id, or null when the branch does not exist yet; anything GitHub cannot answer is a throw.
 */
export function createAppContinuationBase(port: RunPullRequestPort = createAppRunPullRequestPort()): ContinuationBasePort {
  return {
    async headOid({ repo, branch }) {
      const base = await port.defaultBranch(repo);
      const state = await port.branchState({ repo, branch, base });
      return state.exists ? state.headOid : null;
    },
  };
}

/** FIXROUND-BASE-SYNC: the live port that brings an item pull request branch up to date with its base before a fix round (packages/github branchSync.ts), over the pinned branch-sync client. */
export function createAppBranchSync(open: typeof openInstallationHttp = openInstallationHttp): BranchSyncPort {
  return createBranchSyncPort(open);
}

/**
 * Restack (packages/worker restack.ts): points a stacked piece's private pull request at the default branch once its parent has merged. Over the same pull-request client, one read and at most one `PATCH` whose only key is
 * `base`; a pull request already on the default branch is left alone, so asking again changes nothing. Any other answer throws a fixed word.
 */
export function createAppPrRetarget(open: typeof openInstallationHttp = openInstallationHttp, pauseMs = 300): (input: { repo: { id: string; owner: string; name: string }; prNumber: number; branch: string }) => Promise<void> {
  return async ({ repo, prNumber, branch }) => {
    const http = await openRunnerPrHttp(open, { repoId: repo.id, owner: repo.owner, name: repo.name });
    // A passing fault is tried a few times; a lasting refusal is answered at once.
    const send = async (request: Parameters<typeof http.request>[0]) => {
      for (let attempt = 0; ; attempt++) {
        const res = await http.request(request);
        if (res.status < 500 && res.status !== 429) return res;
        if (attempt === 2) throw new Error("retarget_unavailable");
        await new Promise((resolve) => setTimeout(resolve, pauseMs * (attempt + 1)));
      }
    };
    try {
      const path = `/repos/${repo.owner}/${repo.name}/pulls/${prNumber}`;
      const read = await send({ method: "GET", path: `/repos/${repo.owner}/${repo.name}/pulls`, query: { state: "open", head: `${repo.owner}:${branch}`, per_page: 30 } });
      const pulls = read.status === 200 && Array.isArray(read.body) ? (read.body as Array<{ number?: unknown; base?: { ref?: unknown; repo?: { default_branch?: unknown } } }>) : null;
      const pull = pulls?.find((p) => p.number === prNumber);
      const main = pull?.base?.repo?.default_branch;
      if (typeof main !== "string" || main === "") throw new Error("retarget_unreadable");
      if (pull!.base!.ref === main) return;
      const patched = await send({ method: "PATCH", path, body: { base: main } });
      if (patched.status !== 200) throw new Error("retarget_refused");
    } finally {
      await http.close?.();
    }
  };
}
