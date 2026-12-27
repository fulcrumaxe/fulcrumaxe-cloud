/**
 * Git path A, the cloud-verified path (D#6 R5a-3, correction C27 section 4). The same four steps as path B (`GitPath`), but every network
 * command goes through the cloud's GitHub proxy instead of to GitHub with the user's credentials. The only credential is a ticket the cloud
 * signs for this one run (`POST /api/runner/git-ticket`, valid 5 minutes); the proxy checks it and mints the GitHub token inside its own function.
 *
 *  - One ticket covers one git command: a mirror sync, or one push chunk. Each is asked for fresh, and a ticket older than 240 s is replaced
 *    before the next command (`TICKET_REUSE_MS`).
 *  - The ticket rides in the environment only (`GIT_CONFIG_COUNT`), as an `http.<proxy>/.extraHeader` scoped to the proxy's address. It is never
 *    in argv, in the mirror's config file or in a log. The user's credential helper is emptied for that address, so it is never asked.
 *  - The proxy's address is the one in the ticket reply, used only when this build pins it for the cloud (`PINNED_GIT_PROXIES`). Anything else
 *    is `git_proxy_unpinned`, before any git runs.
 *  - Pushes are cut to fit the proxy's cap (`planChunks`); a commit that cannot fit stops the run with nothing pushed.
 *  - Path A needs a mirror that lasts (C27 section 4.4): a mirrors directory in a temp directory or on tmpfs/ramfs is `path_a_no_mirror`.
 * The mirror's `remote.origin.url` is set on every sync, so one repo's mirror can serve both paths.
 */
import { realpathSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GitTicketResult } from "./client.js";
import { assertGitVersion, createGit, GitPathError, type Git, type GitCapture, type GitDeps } from "./git.js";
import { mirrorCheckBase, mirrorNixSource, PUSHING_ROLES, updateWorkspaceBranch, type GitJob, type GitPath, type GitPathDeps } from "./gitPath.js";
import { createMirrors, githubUrl, type Mirrors, type RepoRef } from "./mirror.js";
import { LISTING_CAP } from "./repoMap.js";
import { pinWorkspaceGit } from "./hostRead.js";
import { cleanResumedWorkspace, type SandboxedPurge } from "./resumeClean.js";
import { pushSinkOf } from "./pushLog.js";
import { publishBranch, pushPlan, workspaceHead, type PushLease } from "./push.js";
import { gitProxyHashFor, gitProxyPinned, PINNED_GIT_PROXIES, type PinnedGitProxies } from "../keyring.js";

/** A ticket is not used for a command that starts more than this long after it was made (the proxy accepts it for 300 s). */
export const TICKET_REUSE_MS = 240_000;
/** Linux `statfs` types of memory-backed file systems: tmpfs and ramfs. */
export const MEMORY_FS_TYPES: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

export interface GitPathADeps extends Omit<GitDeps, "mapHttp">, Pick<GitPathDeps, "mirrorsRoot" | "stateDir" | "keepClear" | "signal" | "log" | "pushLog"> {
  /** The cloud address this runner is registered with (its pinned proxy is looked up by it). */
  cloudOrigin: string;
  /** Asks the cloud for a ticket for this run: the signed client's `gitTicket`. */
  mintTicket: (runId: string, leaseGeneration: number) => Promise<GitTicketResult>;
  /** Default: the build's table. Replaceable by a test only. */
  pinned?: PinnedGitProxies;
  now?: () => number;
  platform: NodeJS.Platform;
  /** macOS: the purge run in a child under `sandbox-exec` (D#6 RESUME-CLEAN-MAC); without it the clean-up of a resumed workspace is skipped there. */
  sandboxedPurge?: SandboxedPurge;
  /** Like `capture` with a large output limit, for listing a resumed workspace's ignored files. */
  captureLarge?: GitCapture;
  /** Replaceable so a test can answer for tmpfs. */
  statfs?: (target: string) => { type: number };
  tmpDir?: string;
}

/** The deepest existing ancestor of `target`, resolved through links (a mirrors root that is not made yet is judged by where it will be). */
function resolvedAncestor(target: string): string {
  let current = path.resolve(target);
  for (;;) {
    try {
      return realpathSync(current);
    } catch {
      // fx-swallow-ok: not made yet; the nearest directory that exists decides
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

const under = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export function createGitPathA(deps: GitPathADeps): GitPath {
  const git = createGit({ ...deps, mapHttp: true });
  // The same runner with the large capture, for the list of a resumed workspace's ignored files; the plain one when none is given.
  const listingGit = deps.captureLarge === undefined ? git : createGit({ ...deps, capture: deps.captureLarge });
  const pinned = deps.pinned ?? PINNED_GIT_PROXIES;
  const now = deps.now ?? Date.now;
  const platform = deps.platform;
  const snapshotsRoot = path.join(deps.stateDir, "git-snapshots");
  // The mirrors are the same directory path B uses; this path only changes what it fetches from and pushes to.
  const forObjects = createMirrors({ git, mirrorsRoot: deps.mirrorsRoot, stateDir: deps.stateDir, ...(deps.signal === undefined ? {} : { signal: deps.signal }), ...(deps.keepClear === undefined ? {} : { keepClear: deps.keepClear }) });

  /** Proxy address of a repo: the pinned origin plus the GitHub path, with the owner and name checked again. */
  const proxyUrl = (origin: string, repo: RepoRef): string => `${origin}/api/gh-proxy${new URL(githubUrl(repo)).pathname}`;

  /** Asks for a ticket and turns every way it can fail into a closed code. Pins the proxy before anything else is done with the reply. */
  async function mint(lease: PushLease): Promise<{ ticket: string; origin: string }> {
    const reply = await deps.mintTicket(lease.runId, lease.leaseGeneration);
    if (reply.kind === "stop") throw new GitPathError("git_stopped");
    if (reply.kind === "error") {
      if (reply.status === 401) throw new GitPathError("git_revoked");
      // 503 not_configured is the cloud saying it has no ticket key: a cloud-side setting, so the card must not blame the runner. Any other failure stays a refusal.
      throw new GitPathError(reply.status === 503 && reply.code === "not_configured" ? "git_ticket_unavailable" : "git_ticket_refused");
    }
    if (!gitProxyPinned(deps.cloudOrigin, reply.proxyOrigin, pinned)) throw new GitPathError("git_proxy_unpinned");
    return { ticket: reply.ticket, origin: reply.proxyOrigin };
  }

  /**
   * A git that carries a fresh ticket (and the repo's proxy address) for one stretch of work. A command that starts after
   * `TICKET_REUSE_MS` gets a new ticket first.
   */
  async function open(job: GitJob, lease: PushLease): Promise<{ git: Git; url: string; mirrors: Mirrors }> {
    let current = await mint(lease);
    let madeAt = now();
    const configOf = (c: { ticket: string; origin: string }): Array<readonly [string, string]> => [
      [`http.${c.origin}/.extraHeader`, `fx-git-ticket: ${c.ticket}`],
      [`credential.${c.origin}/.helper`, ""],
      ["http.followRedirects", "false"],
      ["protocol.version", "2"],
    ];
    const ticketed: Git = {
      async run(code, args, config) {
        if (now() - madeAt > TICKET_REUSE_MS) {
          current = await mint(lease);
          madeAt = now();
        }
        return git.run(code, args, [...configOf(current), ...(config ?? [])]);
      },
    };
    const url = proxyUrl(current.origin, job.repo);
    const mirrors = createMirrors({ git: ticketed, mirrorsRoot: deps.mirrorsRoot, stateDir: deps.stateDir, ...(deps.signal === undefined ? {} : { signal: deps.signal }), ...(deps.keepClear === undefined ? {} : { keepClear: deps.keepClear }), remoteUrl: () => url });
    return { git: ticketed, url, mirrors };
  }

  /** Throws `path_a_no_mirror` when the mirrors directory would not outlive the run. Looks at the file system only. */
  function assertPersistentMirrors(): void {
    const real = resolvedAncestor(deps.mirrorsRoot);
    if (under(real, resolvedAncestor(deps.tmpDir ?? tmpdir()))) throw new GitPathError("path_a_no_mirror");
    if (platform === "linux") {
      let type: number;
      try {
        type = (deps.statfs ?? statfsSync)(real).type;
      } catch {
        // fx-swallow-ok: a file system that cannot be asked about is not shown to persist
        throw new GitPathError("path_a_no_mirror");
      }
      if (MEMORY_FS_TYPES.has(type)) throw new GitPathError("path_a_no_mirror");
    }
  }

  return {
    check(job, lease) {
      // Nothing is made and no network is touched: the pin and the mirror location are judged first.
      if (gitProxyHashFor(deps.cloudOrigin, pinned) === undefined) throw new GitPathError("git_proxy_unpinned");
      assertPersistentMirrors();
      if (job.branch_prefix !== "fx/") throw new GitPathError("push_ref_refused");
      pushPlan(lease, job.continues);
    },
    async resume(job, lease, workspace) {
      if (job.continues === null) return null;
      const session = await open(job, lease);
      await assertGitVersion(session.git);
      const { dir, tip } = await session.mirrors.continuationTip(job.repo, job.continues);
      try {
        if ((await workspaceHead(session.git, dir, workspace, snapshotsRoot)) !== tip) return null;
        // A kept workspace is re-vetted and re-pinned here, not refused outright: its shape and its config keys are checked again (hostRead.ts) and every later
        // host read carries the nested-repository neutral arguments. Its safety therefore rests on those static checks, not on a record of what the agent did in the earlier round.
        await pinWorkspaceGit(listingGit, workspace, path.join(dir, "objects"));
        // At the tip and about to be reused: drop the first round's ignored build output (D#6 RUNNER-RESUME-CLEAN). A local read, so the plain git, no ticket.
        await cleanResumedWorkspace(listingGit, workspace, deps.log, deps.captureLarge === undefined ? 64 * 1024 : LISTING_CAP, platform, deps.sandboxedPurge);
        // Behind the default branch: brought up to date here, with local git only (no ticket); see `updateWorkspaceBranch`.
        const updated = await updateWorkspaceBranch(git, dir, job, workspace);
        return updated === null ? null : { base: tip, ...updated };
      } catch (error) {
        if (error instanceof GitPathError && !["base_conflict", "git_stopped", "git_revoked", "clone_limited", "git_proxy_unpinned", "git_ticket_refused", "git_ticket_unavailable"].includes(error.code)) return null;
        throw error;
      }
    },
    async prepare(job, lease, workspace) {
      const session = await open(job, lease);
      await assertGitVersion(session.git);
      const prepared = await session.mirrors.prepareWorkspace(job.repo, lease, workspace, job.continues, job.review ?? null);
      const updated = await updateWorkspaceBranch(git, forObjects.dir(job.repo), job, workspace);
      if (updated === null) throw new GitPathError("workspace_failed");
      return { ...prepared, ...updated };
    },
    readGrants: (job) => [forObjects.objects(job.repo)],
    tip: (job, workspace) => workspaceHead(git, forObjects.dir(job.repo), workspace, snapshotsRoot).catch(() => null),
    mirrorDir: (job) => forObjects.dir(job.repo),
    // D#6 R-CHK-2b: the same pin as path B, from the same mirror the run was just synced into. A local read with the plain git: no ticket is asked for and nothing is fetched.
    checkBase: (job, sha) => mirrorCheckBase(git, forObjects.dir(job.repo), sha),
    // D#6 R-CHK-2c: the dev shell's source under path B's rules (the default branch's flake, a branch commit replaced by its merge-base), from the same mirror and
    // the same plain git: local reads only, no ticket, no fetch.
    nixSource: (job, sha) => mirrorNixSource(git, forObjects.dir(job.repo), sha),
    async publish(job, lease, workspace, base, stopped) {
      // A check-only job pushes nothing, however its publish is reached.
      if (!PUSHING_ROLES.has(job.role) || job.check_only !== undefined) return { pushed: false };
      const transport = {
        async open() {
          const session = await open(job, lease);
          return { git: session.git, url: session.url };
        },
      };
      return publishBranch(git, forObjects.dir(job.repo), "", workspace, base, lease, snapshotsRoot, { continues: job.continues, transport, ...(stopped === undefined ? {} : { stopped }), ...pushSinkOf(deps.pushLog, job) });
    },
  };
}

