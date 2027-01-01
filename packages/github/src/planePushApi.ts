import type { AppCredentialsSource } from "./appCredentials.js";
import { GH_OWNER_LOGIN_RE, GH_REPO_NAME_RE } from "./eventMapper.js";
import { InstallationTokenCache, InstallationTokenError, MintTimeoutError, forgetLiveInstallationToken, getInstallationToken, mintAppJwt, type AccessTokenRequester } from "./installationToken.js";

/**
 * D#598 P1c: the GitHub API calls an executor makes to the paired PUBLIC repo, and nothing else.
 *
 *   mintPushToken   finds the write App's installation on that repo (`GET /repos/<o>/<n>/installation`, as the App) and mints a token
 *                   with the `plane_push` purpose: this one repository, `contents` and `pull_requests` write, and a response from
 *                   GitHub that is checked to say exactly that. An App that is not installed there is `app_not_installed`. The installation GitHub
 *                   names must also be one the caller says belongs to the account the push is for (`ownsInstallation`, required): any other
 *                   is `code_repo_installation_not_owned` and nothing is minted.
 *                   The token is minted anew on every call and never enters the cache (D#598 C4), so it can be revoked after one use.
 *   revokeToken     `DELETE /installation/token` with the token itself as the bearer: GitHub answers 204, and the token answers 401 afterwards.
 *   branchExists    `GET /git/ref/heads/<branch>`: a branch that exists is never pushed over.
 *   branchHead      the same ref read, answering the head sha (or null for no such branch).
 *   openPullRequest `POST /pulls`, the one call that makes the pushed branch a pull request.
 *
 * The host is fixed to api.github.com (the origin can be replaced for a test server only through `apiOrigin`, which must be https).
 * Every path is built here from a validated owner, name and branch. Redirects are an error, every call has a timeout, and no error
 * carries a token, a header, a request body or GitHub's text: failures carry a fixed `code` from the route's refusal list.
 */

export type PlanePushApiFailure = "app_not_installed" | "code_repo_installation_not_owned" | "token_scope_mismatch" | "public_unavailable" | "pr_failed" | "repo_identity_changed";

export class PlanePushApiError extends Error {
  /** D#6 REPUBLISH-TRANSIENT-RETRY: set only for a 5xx or a transport failure of a read, which `retryTransientRead` may repeat. */
  readonly transient: boolean;
  constructor(readonly code: PlanePushApiFailure, transient = false) {
    super(`planePushApi: ${code}`);
    this.name = "PlanePushApiError";
    this.transient = transient;
  }
}

/** True when the GitHub installation id is a live team-App installation of the account the push is for. Supplied by the caller, who knows the account. */
export type PushInstallationOwnership = (ghInstallationId: number) => Promise<boolean>;

export interface PlanePushApiDeps {
  appCredentials: AppCredentialsSource;
  requester: AccessTokenRequester;
  cache: InstallationTokenCache;
  fetchImpl?: typeof fetch;
  apiOrigin?: string;
  now?: () => number;
}

const CALL_TIMEOUT_MS = 15_000;
const FULL_CI_LABEL = "ci:full";
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,330}$/;

function split(codeRepo: string): { owner: string; name: string } {
  const [owner, name, extra] = codeRepo.split("/");
  if (extra !== undefined || !owner || !name || !GH_OWNER_LOGIN_RE.test(owner) || !GH_REPO_NAME_RE.test(name) || name === "." || name === "..") throw new PlanePushApiError("public_unavailable");
  return { owner, name };
}

export function createPlanePushApi(deps: PlanePushApiDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = new URL(deps.apiOrigin ?? "https://api.github.com");
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.username) throw new Error("planePushApi: apiOrigin must be a plain https origin");

  async function call(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, auth: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await fetchImpl(new URL(path, origin), {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${auth}`,
          "user-agent": "fulcrumaxe-cloud",
          "x-github-api-version": "2022-11-28",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch {
      // fx-swallow-ok: replaced by a fixed code; the original's text can carry the request URL
      throw new PlanePushApiError("public_unavailable", true);
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // fx-swallow-ok: a body that is not JSON reads as null, which every caller treats as "not the shape expected"
      parsed = null;
    }
    return { status: res.status, body: parsed };
  }

  type MintKind = "push" | "merge_read" | "merge_write";
  async function mintFor(codeRepo: string, kind: MintKind, opts: { ownsInstallation: PushInstallationOwnership; onExpiry?: (expiresAtMs: number) => void; ghRepoId?: number }): Promise<string> {
    const token = await mintByName(codeRepo, kind, opts);
    // F6 (CWE-706): a name can be re-created by someone else after a rename or transfer, and the App is installed account-wide. When the caller knows the repository's GitHub id, the repository the name
    // reaches now must be that one; a token for any other is revoked before anyone sees it.
    if (opts.ghRepoId === undefined) return token;
    let current: number | null;
    try {
      current = await repoIdOf({ codeRepo, token });
    } catch (error) {
      await revokeQuietly(token);
      throw error;
    }
    if (current !== opts.ghRepoId) {
      await revokeQuietly(token);
      throw new PlanePushApiError("repo_identity_changed");
    }
    return token;
  }

  async function revokeQuietly(token: string): Promise<void> {
    try {
      await call("DELETE", "/installation/token", token);
      forgetLiveInstallationToken(token);
    } catch {
      // fx-swallow-ok: a revoke that cannot be made leaves the token to lapse at its own expiry; the caller is already refusing it
    }
  }

  /** The GitHub id of the repository `owner/name` reaches now (`GET /repos/<o>/<n>`), or null when there is none. A redirect is an error, so a renamed repository answers null, never the new name's id. */
  async function repoIdOf(input: { codeRepo: string; token: string }): Promise<number | null> {
    const { owner, name } = split(input.codeRepo);
    const res = await call("GET", `/repos/${owner}/${name}`, input.token);
    if (res.status === 404 || res.status === 301) return null;
    const id = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { id?: unknown }).id : undefined;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new PlanePushApiError("public_unavailable", res.status >= 500);
    return id;
  }

  async function mintByName(codeRepo: string, kind: MintKind, opts: { ownsInstallation: PushInstallationOwnership; onExpiry?: (expiresAtMs: number) => void }): Promise<string> {
    // Fail closed: a caller that cannot say whose installation this is gets no token.
    if (typeof opts?.ownsInstallation !== "function") throw new PlanePushApiError("code_repo_installation_not_owned");
    const { owner, name } = split(codeRepo);
    const credentials = deps.appCredentials("team");
    const jwt = await mintAppJwt(credentials.appId, credentials.privateKeyPem, deps.now);
    const found = await call("GET", `/repos/${owner}/${name}/installation`, jwt);
    if (found.status === 404) throw new PlanePushApiError("app_not_installed");
    const id = found.status === 200 && found.body !== null && typeof found.body === "object" ? (found.body as { id?: unknown }).id : undefined;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new PlanePushApiError("public_unavailable");
    let owned: boolean;
    try {
      owned = (await opts.ownsInstallation(id)) === true;
    } catch {
      // fx-swallow-ok: an ownership lookup that cannot be answered is a refusal to mint, never a mint
      throw new PlanePushApiError("public_unavailable");
    }
    if (!owned) throw new PlanePushApiError("code_repo_installation_not_owned");
    try {
      return await getInstallationToken({
        installationId: id,
        appKind: "team",
        // The read credential is the read-only contents purpose; the merge write credential is its own purpose (`contents: write` only); a push is the plane-push purpose.
        purpose: kind === "merge_read" ? "plane_publish_read" : kind === "merge_write" ? "plane_merge" : "plane_push",
        role: kind === "push" ? "plane_push" : kind === "merge_read" ? "plane_merge_read" : "plane_merge_write",
        scope: { repositories: [name], permissions: kind === "merge_read" ? { metadata: "read", contents: "read" } : kind === "merge_write" ? { contents: "write" } : { contents: "write", pull_requests: "write" } },
        appCredentials: deps.appCredentials,
        requester: deps.requester,
        cache: deps.cache,
        ...(opts.onExpiry ? { onExpiry: opts.onExpiry } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });
    } catch (err) {
      if (err instanceof InstallationTokenError && err.reason === "token_scope_mismatch") throw new PlanePushApiError("token_scope_mismatch");
      // GitHub refuses a mint for a repository the installation does not cover with 404 or 422.
      const status = err instanceof InstallationTokenError ? (err.cause as { status?: unknown } | undefined)?.status : undefined;
      if (status === 404 || status === 422) throw new PlanePushApiError("app_not_installed");
      if (err instanceof MintTimeoutError || err instanceof InstallationTokenError) throw new PlanePushApiError("public_unavailable");
      throw err;
    }
  }

  return {
    async mintPushToken(codeRepo: string, opts: { ownsInstallation: PushInstallationOwnership; onExpiry?: (expiresAtMs: number) => void; ghRepoId?: number }): Promise<string> {
      return mintFor(codeRepo, "push", opts);
    },

    /**
     * D#6 PUBLIC-MERGE PR2b: the two credentials of a merge order on a paired public repository, each for ONE repository and minted anew on every call (never
     * cached, so it can be revoked after use). `read` is `contents: read` (the runner fetches the commits it compares) and nothing else; `write` is the `plane_merge`
     * set (`contents: write` only: that is all GitHub's merge endpoint needs; no `pull_requests` write) and is only ever minted for the one go of one order. The installation is found
     * and its ownership checked exactly as for a push.
     */
    async mintMergeToken(codeRepo: string, kind: "read" | "write", opts: { ownsInstallation: PushInstallationOwnership; onExpiry?: (expiresAtMs: number) => void; ghRepoId?: number }): Promise<string> {
      return mintFor(codeRepo, kind === "read" ? "merge_read" : "merge_write", opts);
    },

    /**
     * Revokes an installation token (`DELETE /installation/token`, authenticated by the token itself). Resolves true on GitHub's 204 and
     * on a 401 (already expired or revoked: there is nothing left to revoke, which is the state wanted). Anything else, or a failure to
     * reach GitHub, resolves false: the caller records `token_revoked: false` and the token lapses at its own expiry. It never throws
     * and carries the token in nothing it returns.
     */
    async revokeToken(token: string): Promise<boolean> {
      try {
        const res = await call("DELETE", "/installation/token", token);
        if (res.status === 204 || res.status === 401) {
          forgetLiveInstallationToken(token);
          return true;
        }
        return false;
      } catch {
        // fx-swallow-ok: a revoke that cannot be made is reported as false; the token lapses at the host's fixed expiry
        return false;
      }
    },

    async branchHead(input: { codeRepo: string; branch: string; token: string }): Promise<string | null> {
      const { owner, name } = split(input.codeRepo);
      if (!BRANCH.test(input.branch) || input.branch.includes("..")) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/git/ref/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`, input.token);
      if (res.status === 404) return null;
      const sha = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { object?: { sha?: unknown } }).object?.sha : undefined;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new PlanePushApiError("public_unavailable");
      return sha;
    },

    /** The parents of a commit on the public repo (`GET /git/commits/<sha>`), or null when GitHub has no such commit. */
    async commitParents(input: { codeRepo: string; sha: string; token: string }): Promise<string[] | null> {
      const { owner, name } = split(input.codeRepo);
      if (!/^[0-9a-f]{40}$/.test(input.sha)) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/git/commits/${input.sha}`, input.token);
      if (res.status === 404 || res.status === 422) return null;
      const parents = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { parents?: unknown }).parents : undefined;
      if (!Array.isArray(parents) || !parents.every((p) => p !== null && typeof p === "object" && /^[0-9a-f]{40}$/.test(String((p as { sha?: unknown }).sha)))) throw new PlanePushApiError("public_unavailable");
      return parents.map((p) => (p as { sha: string }).sha);
    },

    /**
     * D#845 ON-27d3: the distinct GitHub logins of the authors of the commits from `base` (exclusive) to `head` on the public repo (`GET /compare/<base>...<head>`, the 250 commits GitHub lists at most), in the order they first appear;
     * null when GitHub has no such comparison. A commit whose author has no GitHub account adds none. A login that is not a GitHub login's shape is dropped, never passed on.
     */
    async commitAuthors(input: { codeRepo: string; base: string; head: string; token: string }): Promise<string[] | null> {
      const { owner, name } = split(input.codeRepo);
      if (!/^[0-9a-f]{40}$/.test(input.base) || !/^[0-9a-f]{40}$/.test(input.head)) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/compare/${input.base}...${input.head}`, input.token);
      if (res.status === 404 || res.status === 422) return null;
      const commits = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { commits?: unknown }).commits : undefined;
      if (!Array.isArray(commits)) throw new PlanePushApiError("public_unavailable");
      const logins = commits.map((c) => (c !== null && typeof c === "object" ? (c as { author?: { login?: unknown } | null }).author?.login : undefined));
      return [...new Set(logins.filter((l): l is string => typeof l === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}|[A-Za-z0-9-]{0,34}\[bot\])$/.test(l)))];
    },

    /**
     * True when the commit is in `main`'s history (`GET /compare/main...<sha>` says the commit is `behind` main or `identical` to it). False for a
     * commit that is ahead of or has diverged from main, and for one GitHub does not know.
     */
    async inMainHistory(input: { codeRepo: string; sha: string; token: string }): Promise<boolean> {
      const { owner, name } = split(input.codeRepo);
      if (!/^[0-9a-f]{40}$/.test(input.sha)) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/compare/main...${input.sha}`, input.token);
      if (res.status === 404 || res.status === 422) return false;
      const status = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { status?: unknown }).status : undefined;
      if (typeof status !== "string") throw new PlanePushApiError("public_unavailable");
      return status === "behind" || status === "identical";
    },

    /** A pull request on the public repo (`GET /pulls/<n>`): its head ref and repository, base ref and address, or null when there is none. */
    async pullRequest(input: { codeRepo: string; number: number; token: string }): Promise<{ headRef: string; headRepo: string; baseRef: string; url: string; state: string } | null> {
      const { owner, name } = split(input.codeRepo);
      if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/pulls/${input.number}`, input.token);
      if (res.status === 404) return null;
      const b = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { head?: { ref?: unknown; repo?: { full_name?: unknown } | null }; base?: { ref?: unknown }; html_url?: unknown; state?: unknown; merged?: unknown }) : undefined;
      if (!b || typeof b.head?.ref !== "string" || typeof b.base?.ref !== "string" || typeof b.html_url !== "string") throw new PlanePushApiError("public_unavailable");
      return { headRef: b.head.ref, headRepo: typeof b.head.repo?.full_name === "string" ? b.head.repo.full_name : "", baseRef: b.base.ref, url: b.html_url, state: b.state === "open" && b.merged !== true ? "open" : "closed" };
    },

    /** D#6 REPUBLISH-CLOSED-PR: the live state of a pull request (`GET /pulls/<n>`): `open`, `closed` (unmerged), `merged`, or `unknown` (no such pull request, or a state GitHub did not name). A rate limit or 5xx throws, never reads as closed. */
    async pullRequestState(input: { codeRepo: string; number: number; token: string }): Promise<"open" | "closed" | "merged" | "unknown"> {
      const { owner, name } = split(input.codeRepo);
      if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/pulls/${input.number}`, input.token);
      if (res.status === 404) return "unknown";
      // A 5xx is a blip the caller may read again; every other status (a 403 or 429 rate limit included) is thrown as it always was.
      if (res.status >= 500) throw new PlanePushApiError("public_unavailable", true);
      const b = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { state?: unknown; merged?: unknown }) : undefined;
      if (!b) throw new PlanePushApiError("public_unavailable");
      if (b.state === "open" && b.merged !== true) return "open";
      return b.state === "closed" ? (b.merged === true ? "merged" : "closed") : "unknown";
    },

    /** D#6 STACK-THREE-DEEP: how a public pull request ended and where it went (`GET /pulls/<n>`): its state, whether it merged, the branch it targeted and the repository's default branch, and for a merged one the commit the merge made (`mergeSha`) and how many commits it had (`commits`). Null for no such pull request; a rate limit, a 5xx or a body that is not a pull request throws. */
    async pullRequestBase(input: { codeRepo: string; number: number; token: string }): Promise<{ state: "open" | "closed"; merged: boolean; baseRef: string; defaultBranch: string; mergeSha?: string; commits?: number } | null> {
      const { owner, name } = split(input.codeRepo);
      if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/pulls/${input.number}`, input.token);
      if (res.status === 404) return null;
      if (res.status >= 500) throw new PlanePushApiError("public_unavailable", true);
      const b = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { state?: unknown; merged?: unknown; merge_commit_sha?: unknown; commits?: unknown; base?: { ref?: unknown; repo?: { default_branch?: unknown } | null } }) : undefined;
      if (!b || (b.state !== "open" && b.state !== "closed")) throw new PlanePushApiError("public_unavailable");
      // An open pull request's `merge_commit_sha` is GitHub's test merge, not a commit of any branch, so only a merged one's is passed on.
      const mergeSha = b.merged === true && typeof b.merge_commit_sha === "string" ? { mergeSha: b.merge_commit_sha } : {};
      const commits = b.merged === true && typeof b.commits === "number" ? { commits: b.commits } : {};
      return { state: b.state, merged: b.merged === true, baseRef: typeof b.base?.ref === "string" ? b.base.ref : "", defaultBranch: typeof b.base?.repo?.default_branch === "string" ? b.base.repo.default_branch : "", ...mergeSha, ...commits };
    },

    /** The GitHub id the name reaches now, or null (see `repoIdOf`). */
    repoId: repoIdOf,

    /**
     * Names of the files a commit changes (`GET /commits/<head>`, whose `files` GitHub pages with `page`/`per_page` up to 3000 files; the compare endpoint lists at most 300 and does not page them), a renamed file's old name too, or null when GitHub has no such commit.
     * The caller has already checked that `head` has the one parent `base`, so the commit's own list is the change against `base`. `truncated` says GitHub's 3000-file limit was reached and the list may be incomplete: the caller must not read it as "no more".
     */
    async changedPaths(input: { codeRepo: string; base: string; head: string; token: string }): Promise<{ paths: string[]; truncated: boolean } | null> {
      const { owner, name } = split(input.codeRepo);
      if (!/^[0-9a-f]{40}$/.test(input.base) || !/^[0-9a-f]{40}$/.test(input.head)) throw new PlanePushApiError("public_unavailable");
      const perPage = 100;
      const limit = 3000;
      const paths: string[] = [];
      let seen = 0;
      for (let page = 1; page <= limit / perPage; page++) {
        const res = await call("GET", `/repos/${owner}/${name}/commits/${input.head}?per_page=${perPage}&page=${page}`, input.token);
        if (res.status === 404 || res.status === 422) return null;
        if (res.status >= 500 || res.status === 429) throw new PlanePushApiError("public_unavailable", true);
        const files = res.status === 200 && res.body !== null && typeof res.body === "object" ? (res.body as { files?: unknown }).files : undefined;
        if (!Array.isArray(files)) throw new PlanePushApiError("public_unavailable");
        for (const f of files) {
          const e = f !== null && typeof f === "object" ? (f as { filename?: unknown; previous_filename?: unknown }) : {};
          if (typeof e.filename !== "string") throw new PlanePushApiError("public_unavailable");
          paths.push(e.filename);
          if (typeof e.previous_filename === "string") paths.push(e.previous_filename);
        }
        seen += files.length;
        if (files.length < perPage) return { paths, truncated: seen >= limit };
      }
      return { paths, truncated: true };
    },

    /**
     * Deletes a publish branch (`DELETE /git/refs/heads/<branch>`) only while its head is still `headSha`: `deleted`, `gone` (no such branch, which is the state wanted) or `moved` (another commit is on it; it is left).
     * Only a `fx/publish-` branch is ever deleted. The read and the delete are two calls; the branch is the platform's own and nothing else pushes to it.
     */
    async deleteBranchAt(input: { codeRepo: string; branch: string; headSha: string; token: string }): Promise<"deleted" | "gone" | "moved"> {
      const { owner, name } = split(input.codeRepo);
      if (!BRANCH.test(input.branch) || input.branch.includes("..") || !input.branch.startsWith("fx/publish-") || !/^[0-9a-f]{40}$/.test(input.headSha)) throw new PlanePushApiError("public_unavailable");
      const refPath = `/repos/${owner}/${name}/git/ref/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`;
      const read = await call("GET", refPath, input.token);
      if (read.status === 404) return "gone";
      const sha = read.status === 200 && read.body !== null && typeof read.body === "object" ? (read.body as { object?: { sha?: unknown } }).object?.sha : undefined;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new PlanePushApiError("public_unavailable", read.status >= 500 || read.status === 429);
      if (sha !== input.headSha) return "moved";
      const res = await call("DELETE", `/repos/${owner}/${name}/git/refs/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`, input.token);
      if (res.status === 204) return "deleted";
      if (res.status === 404 || res.status === 422) return "gone";
      throw new PlanePushApiError("public_unavailable", res.status >= 500 || res.status === 429);
    },

    async branchExists(input: { codeRepo: string; branch: string; token: string }): Promise<boolean> {
      const { owner, name } = split(input.codeRepo);
      if (!BRANCH.test(input.branch) || input.branch.includes("..")) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/git/ref/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`, input.token);
      if (res.status === 200) return true;
      if (res.status === 404) return false;
      throw new PlanePushApiError("public_unavailable");
    },

    /**
     * A public pull request the platform refused after it was published (the cloud's scope check ended the run `failed`): closed, then one plain comment saying why. Only a pull request that is
     * OPEN and comes from the recorded branch of this repository is touched: a closed, merged or unknown one answers `not_open` and nothing is written (so a retry never closes twice and never comments twice). The branch and its content are never touched.
     * The comment is best-effort after the close (`commented` says whether it landed); a rate limit or 5xx on the read or the close throws `public_unavailable`, retryable.
     */
    async closeRefusedPullRequest(input: { codeRepo: string; number: number; branch: string; token: string; comment: string }): Promise<{ result: "closed"; commented: boolean } | { result: "not_open" } | { result: "not_ours" }> {
      const { owner, name } = split(input.codeRepo);
      if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new PlanePushApiError("public_unavailable");
      const path = `/repos/${owner}/${name}/pulls/${input.number}`;
      const read = await call("GET", path, input.token);
      if (read.status === 404) return { result: "not_open" };
      if (read.status >= 500 || read.status === 429) throw new PlanePushApiError("public_unavailable", true);
      const b = read.status === 200 && read.body !== null && typeof read.body === "object" ? (read.body as { state?: unknown; merged?: unknown; head?: { ref?: unknown; repo?: { full_name?: unknown } | null } | null }) : undefined;
      if (!b) throw new PlanePushApiError("public_unavailable");
      if (b.state !== "open" || b.merged === true) return { result: "not_open" };
      // The stored number alone is not enough: the pull request must still come from the platform's own branch of this repository, or it is someone else's and is left as it is.
      if (b.head?.ref !== input.branch || typeof b.head?.repo?.full_name !== "string" || b.head.repo.full_name.toLowerCase() !== input.codeRepo.toLowerCase()) return { result: "not_ours" };
      const closed = await call("PATCH", path, input.token, { state: "closed" });
      const cb = closed.body !== null && typeof closed.body === "object" ? (closed.body as { state?: unknown; number?: unknown }) : {};
      if (closed.status !== 200 || cb.state !== "closed" || cb.number !== input.number) throw new PlanePushApiError("public_unavailable", closed.status >= 500 || closed.status === 429);
      let commented = false;
      try {
        commented = (await call("POST", `/repos/${owner}/${name}/issues/${input.number}/comments`, input.token, { body: input.comment })).status === 201;
      } catch {
        // fx-swallow-ok: the pull request is already closed; a comment that could not be posted is reported as `commented: false`, never as a failed close
        commented = false;
      }
      return { result: "closed", commented };
    },

    /**
     * D#6 PLANE-PUSH-REVERIFY-BOUND: the open pull requests whose head is `branch` of this repository (`GET /pulls?state=open&head=<owner>:<branch>`), at most two of them (a second means
     * the answer is ambiguous). Each: number, address, head ref and repository, head sha and base ref. A body that is not a list of pull requests throws.
     */
    async openPullRequestsForBranch(input: { codeRepo: string; branch: string; token: string }): Promise<Array<{ number: number; url: string; headRef: string; headRepo: string; headSha: string; baseRef: string }>> {
      const { owner, name } = split(input.codeRepo);
      if (!BRANCH.test(input.branch) || input.branch.includes("..")) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/pulls?state=open&per_page=2&head=${encodeURIComponent(`${owner}:${input.branch}`)}`, input.token);
      if (res.status >= 500 || res.status === 429) throw new PlanePushApiError("public_unavailable", true);
      if (res.status !== 200 || !Array.isArray(res.body)) throw new PlanePushApiError("public_unavailable");
      return res.body.slice(0, 2).map((p: unknown) => {
        const b = p !== null && typeof p === "object" ? (p as { number?: unknown; html_url?: unknown; state?: unknown; head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null }; base?: { ref?: unknown } }) : {};
        if (typeof b.number !== "number" || !Number.isSafeInteger(b.number) || typeof b.html_url !== "string" || typeof b.head?.ref !== "string" || typeof b.head?.sha !== "string" || typeof b.base?.ref !== "string") throw new PlanePushApiError("public_unavailable");
        return { number: b.number, url: b.html_url, headRef: b.head.ref, headRepo: typeof b.head.repo?.full_name === "string" ? b.head.repo.full_name : "", headSha: b.head.sha, baseRef: b.base.ref };
      });
    },

    /** The head commits of the closed pull requests (merged or not) whose head is this branch of this repository, newest first. */
    async closedPullRequestHeads(input: { codeRepo: string; branch: string; token: string }): Promise<string[]> {
      const { owner, name } = split(input.codeRepo);
      if (!BRANCH.test(input.branch) || input.branch.includes("..")) throw new PlanePushApiError("public_unavailable");
      const res = await call("GET", `/repos/${owner}/${name}/pulls?state=closed&per_page=100&head=${encodeURIComponent(`${owner}:${input.branch}`)}`, input.token);
      if (res.status >= 500 || res.status === 429) throw new PlanePushApiError("public_unavailable", true);
      if (res.status !== 200 || !Array.isArray(res.body)) throw new PlanePushApiError("public_unavailable");
      return res.body.flatMap((p: unknown) => {
        const head = p !== null && typeof p === "object" ? (p as { head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } }).head : undefined;
        const here = typeof head?.repo?.full_name === "string" && head.repo.full_name.toLowerCase() === input.codeRepo.toLowerCase();
        return here && head.ref === input.branch && typeof head.sha === "string" ? [head.sha] : [];
      });
    },

    /**
     * D#6 ONE-CI-PER-ITEM: puts `ci:full` on a pull request the platform just opened, so the public CI's first run already reads it. Idempotent and respectful of a person: when the pull request's
     * issue events already hold ANY event of that label (ours earlier, or a person taking it off), nothing is added. The one write is `POST /issues/{n}/labels` with exactly `{ labels: ["ci:full"] }`.
     * Returns whether the label was added. A read or write GitHub cannot answer throws `public_unavailable`; callers treat the label as best-effort (the cloud's Gate 1 adds it itself later).
     */
    async ensureFullCiLabel(input: { codeRepo: string; number: number; token: string }): Promise<"added" | "present"> {
      const { owner, name } = split(input.codeRepo);
      if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new PlanePushApiError("public_unavailable");
      const base = `/repos/${owner}/${name}/issues/${input.number}`;
      for (let page = 1; page <= 10; page++) {
        const events = await call("GET", `${base}/events?per_page=100&page=${page}`, input.token);
        if (events.status >= 500 || events.status === 429) throw new PlanePushApiError("public_unavailable", true);
        if (events.status !== 200 || !Array.isArray(events.body)) throw new PlanePushApiError("public_unavailable");
        for (const e of events.body) {
          const ev = e !== null && typeof e === "object" ? (e as { event?: unknown; label?: { name?: unknown } | null }) : {};
          if ((ev.event === "labeled" || ev.event === "unlabeled") && ev.label?.name === FULL_CI_LABEL) return "present";
        }
        if (events.body.length < 100) break;
        if (page === 10) throw new PlanePushApiError("public_unavailable");
      }
      const res = await call("POST", `${base}/labels`, input.token, { labels: [FULL_CI_LABEL] });
      if (res.status !== 200) throw new PlanePushApiError("public_unavailable", res.status >= 500 || res.status === 429);
      return "added";
    },

    async openPullRequest(input: { codeRepo: string; branch: string; base: string; title: string; body: string; token: string }): Promise<{ number: number; url: string }> {
      const { owner, name } = split(input.codeRepo);
      const res = await call("POST", `/repos/${owner}/${name}/pulls`, input.token, { title: input.title, head: input.branch, base: input.base, body: input.body, maintainer_can_modify: false });
      const b = res.body !== null && typeof res.body === "object" ? (res.body as { number?: unknown; html_url?: unknown }) : {};
      const expectedUrl = new RegExp(`^https://github\\.com/${owner}/${name.replace(/[.]/g, "\\.")}/pull/(\\d+)$`, "i");
      if (res.status !== 201 || typeof b.number !== "number" || !Number.isSafeInteger(b.number) || typeof b.html_url !== "string" || expectedUrl.exec(b.html_url)?.[1] !== String(b.number)) {
        throw new PlanePushApiError(res.status >= 500 || res.status === 429 ? "public_unavailable" : "pr_failed");
      }
      return { number: b.number, url: b.html_url };
    },
  };
}
