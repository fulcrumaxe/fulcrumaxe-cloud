import { createPrivateKey } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import type { TokenScope } from "@fx/gh-policy";
import type { AppCredentialsSource } from "./appCredentials.js";
import { assertWriteInstallation } from "./writeInstallation.js";

/**
 * D#2 H13b, body criteria 3 and 4, and sec-criteria B4. Mints the GitHub
 * App JWT and, from it, a per-role, one-repo installation access token.
 *
 * Body criterion 4: `mintAppJwt` below is the ONLY place `privateKeyPem`
 * is read; every error this module throws is a fixed message with no
 * `cause`, so a bad/malformed key never gets echoed into a thrown error,
 * a log line or an HTTP response.
 *
 * B4: the cache key includes `role`, so a token cached for one role's
 * `decide()` `tokenScope` is never handed to a different role's request,
 * even against the same installation and repo.
 */

/** What a failed mint may pass on for diagnostics: the HTTP status and a letters-only message, nothing else. */
function refusalDiagnostic(err: unknown): { name: string; status: number; ghMessage?: string } | undefined {
  const e = (err && typeof err === "object" ? err : {}) as { status?: unknown; ghMessage?: unknown };
  if (typeof e.status !== "number" || !Number.isInteger(e.status) || e.status < 100 || e.status > 599) return undefined;
  const ghMessage = typeof e.ghMessage === "string" && /^[A-Za-z ]{1,80}$/.test(e.ghMessage) ? e.ghMessage : undefined;
  return { name: "MintRefused", status: e.status, ...(ghMessage ? { ghMessage } : {}) };
}

export class InstallationTokenError extends Error {
  readonly reason: string;
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`installationToken: ${reason}`, options);
    this.name = "InstallationTokenError";
    this.reason = reason;
  }
}

/**
 * D#2 Correction C28 §3 item 8: the mint call has its own timeout (10s,
 * `MINT_TIMEOUT_MS` in the route's handler, the only place that actually
 * runs a timer). A `requester` that times out throws this -- exported so
 * `getInstallationToken` below can tell it apart from every OTHER
 * requester failure (a 401, a network error, a malformed response) and
 * re-throw it AS ITSELF rather than collapsing it into the generic
 * `InstallationTokenError("mint_failed")` those get. That distinction is
 * what lets `decideProxyRequest` answer a mint TIMEOUT with 502
 * `upstream_unavailable` while every other mint failure still denies with
 * 403 `token_mint_failed`, unchanged from before this correction.
 */
export class MintTimeoutError extends Error {
  constructor() {
    super("installationToken: mint_timeout");
    this.name = "MintTimeoutError";
  }
}

/**
 * GitHub accepts both PKCS#1 ("BEGIN RSA PRIVATE KEY") and PKCS#8
 * ("BEGIN PRIVATE KEY") App key exports; jose's `importPKCS8` only reads
 * the latter. `node:crypto`'s `createPrivateKey` parses either and
 * re-exports PKCS#8, so this never depends on which format the operator
 * downloaded -- and never adds a dependency to do it.
 */
function toPkcs8Pem(pem: string): string {
  try {
    return createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString();
  } catch {
    throw new InstallationTokenError("private_key_invalid");
  }
}

/**
 * The App-level JWT GitHub's `/app/installations/{id}/access_tokens`
 * endpoint requires as bearer auth. `exp` is capped well under GitHub's
 * 10-minute ceiling; `iat` is backdated 60s for clock skew, the same
 * margin GitHub's own docs recommend.
 */
export async function mintAppJwt(
  appId: string,
  privateKeyPem: string,
  now: () => number = Date.now,
): Promise<string> {
  const key = await importPKCS8(toPkcs8Pem(privateKeyPem), "RS256");
  const iatSec = Math.floor(now() / 1000) - 60;
  const expSec = iatSec + 540;
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(iatSec)
    .setExpirationTime(expSec)
    .setIssuer(appId)
    .sign(key);
}

export interface MintedAccessToken {
  token: string;
  /** ISO-8601, as GitHub's API returns it. */
  expiresAt: string;
  /**
   * The permissions GitHub says the minted token holds (the `permissions` object of the mint response). Only the
   * `plan_read` purpose needs it: that purpose refuses a token that holds anything but `read`, and refuses a mint
   * response that does not say (D#483 S3, E2).
   */
  permissions?: Readonly<Record<string, string>>;
  /**
   * The repository names GitHub says the token covers (`repositories[].name` of the mint response). Only the `plane_push` purpose
   * needs it: that purpose refuses a token that covers anything but the one repository asked for.
   */
  repositories?: readonly string[];
}

/**
 * Calls GitHub's installation access-token endpoint. Injected rather than
 * hardcoded to `fetch` so the real implementation (in the route's handler)
 * can go through O3's pinned connector -- this is itself an "upstream
 * connection to GitHub" that O3 covers, not just the proxied request.
 */
export type AccessTokenRequester = (params: {
  installationId: number;
  appJwt: string;
  /** One repo name, or null for an installation-wide token (only `WideScope` produces null). */
  repositories: TokenScope["repositories"] | null;
  /** Permission name to level. `TokenScope` permissions are a subset; the `merge_gate` purpose adds the check, status and administration reads and the status write. */
  permissions: Readonly<Record<string, "read" | "write">>;
}) => Promise<MintedAccessToken>;

/**
 * The explicit installation-wide variant, for the repo sync's listing call
 * only. Read-only metadata by type, so a wide token can never carry a write.
 */
export interface WideScope {
  installationWide: true;
  permissions: { metadata: "read" };
}
const isWide = (s: TokenScope | WideScope): s is WideScope => "installationWide" in s;

/** The merge gate's scope: one repository and the fixed merge-gate permissions (built inside `getInstallationToken`, never taken from a caller). */
interface MergeGateScope {
  repositories: TokenScope["repositories"];
  permissions: Readonly<Record<string, "read" | "write">>;
}

interface CacheEntry {
  token: string;
  expiresAtMs: number;
}

/**
 * A tiny in-memory cache, module-instance-scoped (a warm Vercel Function
 * invocation reuses it; a cold start starts empty -- "caches" per body
 * criterion 3, never persisted anywhere durable). Keyed by installation +
 * role + repo + the exact permission set, so two different roles (or two
 * different permission scopes for the same role) never collide.
 */
/**
 * D#601 MEM-2: every installation token this process has cached and that has not expired, from any cache instance. The memory intake scans
 * a proposal against these values so a token an agent echoed into a memory is refused. It is a view of this process's own memory, never
 * persisted, and it holds a value only until its own expiry.
 */
const liveTokenExpiries = new Map<string, number>();

export function liveInstallationTokens(nowMs: number = Date.now()): string[] {
  for (const [token, expiresAtMs] of liveTokenExpiries) if (expiresAtMs <= nowMs) liveTokenExpiries.delete(token);
  return [...liveTokenExpiries.keys()];
}

/**
 * D#598 P1f-1: a token that is never cached (`fresh: true`) is still a live secret until it expires or is revoked, so the memory intake's
 * scan must know it. These two keep that view complete without touching any cache.
 */
export function noteLiveInstallationToken(token: string, expiresAtMs: number, nowMs: number = Date.now()): void {
  for (const [t, exp] of liveTokenExpiries) if (exp <= nowMs) liveTokenExpiries.delete(t);
  liveTokenExpiries.set(token, Math.max(expiresAtMs, liveTokenExpiries.get(token) ?? 0));
}

/** A revoked token is no longer a secret worth scanning for; dropping it keeps the view small. */
export function forgetLiveInstallationToken(token: string): void {
  liveTokenExpiries.delete(token);
}

export class InstallationTokenCache {
  private readonly entries = new Map<string, CacheEntry>();

  private static keyFor(installationId: number, appKind: string, role: string, scope: TokenScope | WideScope | MergeGateScope, namespace: string): string {
    const perms = Object.entries(scope.permissions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
    // A namespace (the runner git purpose) keeps its tokens apart from a sandbox run's: same role and same permissions, different authority.
    return `${namespace}${appKind}:${installationId}:${role}:${isWide(scope) ? "*wide*" : scope.repositories[0]}:${perms}`;
  }

  get(installationId: number, appKind: string, role: string, scope: TokenScope | WideScope | MergeGateScope, nowMs: number, namespace = ""): string | undefined {
    const entry = this.entries.get(InstallationTokenCache.keyFor(installationId, appKind, role, scope, namespace));
    if (!entry || entry.expiresAtMs <= nowMs) return undefined;
    return entry.token;
  }

  set(
    installationId: number,
    appKind: string,
    role: string,
    scope: TokenScope | WideScope | MergeGateScope,
    token: string,
    expiresAtMs: number,
    namespace = "",
  ): void {
    this.entries.set(InstallationTokenCache.keyFor(installationId, appKind, role, scope, namespace), { token, expiresAtMs });
    // The cache is given the real expiry minus the refresh margin; the scan keeps the token for its whole real life, so the margin is added back.
    // Expired values are dropped here too, so a process that only mints (the web proxy) never accumulates them.
    const now = Date.now();
    for (const [t, exp] of liveTokenExpiries) if (exp <= now) liveTokenExpiries.delete(t);
    liveTokenExpiries.set(token, Math.max(expiresAtMs + EXPIRY_SAFETY_MARGIN_MS, liveTokenExpiries.get(token) ?? 0));
  }
}

/**
 * D#2 H13e: what a minted token is for. `run` covers gh-proxy (every sandbox
 * GitHub request), PRs, merges and Discussion writes, and needs the write
 * (`team`) App. `preview_read` is H17's read-only preview and needs the
 * `team_readonly` App. `sitekit_read` is the site-kit App's read-only access
 * (repo sync first) and needs the `sitekit` App; that App never gets `run`.
 *
 * D#483 P3: `merge_gate` is the stage driver's merge gate and nothing else: it needs the write (`team`) App and a fixed
 * permission set no other purpose may ask for (see MERGE_GATE_PERMISSIONS). It exists so the check-run, status and
 * branch-protection reads, and the commit-status write, are NOT in the allowlist of every other purpose.
 */
export const MINT_PURPOSES = ["run", "preview_read", "sitekit_read", "merge_gate", "plan_read", "runner_git", "plane_push", "plane_merge", "plane_publish_read", "branch_delete", "branch_sync", "pairing_read", "issue_read", "receipt_block", "retraction", "revert_pr", "plane_parity", "setup_push", "setup_labels", "setup_finish", "setup_ready", "engine_session", "engine_code_pr", "engine_code_push", "two_repo_check_read", "engine_checks_read", "check_annotations"] as const;
export type MintPurpose = (typeof MINT_PURPOSES)[number];

/**
 * D#2 RC-1a (C64 section 3): the only permission keys an installation token
 * may ever request. Repo creation runs on the customer's user token, so no
 * purpose asks for `administration` (or a future creation key); a key outside
 * this list is refused before any credential is read.
 */
export const ALLOWED_TOKEN_PERMISSIONS: readonly string[] = ["metadata", "contents", "issues", "pull_requests", "discussions"];

/**
 * D#483 P3: the only permissions a `merge_gate` token ever asks for, whatever the caller's scope says. Reads: check runs
 * (`checks`), commit statuses and branch protection (`administration`, read only: GitHub serves protection and ruleset
 * reads under it). Writes: commit statuses (the platform's own `fulcrumaxe/review` status, owner ruling B), and
 * `contents` and `pull_requests` (the merge itself, made only when auto-merge is allowed). These keys are valid ONLY for
 * this purpose: `ALLOWED_TOKEN_PERMISSIONS` (every other purpose) holds none of `checks`, `statuses` or `administration`.
 */
export const MERGE_GATE_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({
  metadata: "read",
  checks: "read",
  statuses: "write",
  administration: "read",
  contents: "write",
  pull_requests: "write",
});

/**
 * D#598 P1c: the only permissions a `plane_push` token ever asks for, whatever the caller's scope says: write to the contents and
 * pull requests of ONE paired public repository. Never `workflows` (the host itself refuses a push that touches workflow files
 * without it), administration, secrets or issues. GitHub adds `metadata: read` to every token on its own; that is the only
 * permission the mint response may carry beyond these two (see `assertPlanePushToken`).
 */
export const PLANE_PUSH_PERMISSIONS: Readonly<Record<string, "write">> = Object.freeze({ contents: "write", pull_requests: "write" });

/**
 * D#6 PUBLIC-MERGE: the one permission a `plane_merge` token ever asks for. GitHub's merge endpoint (`PUT /pulls/{n}/merge`) needs `contents: write` and nothing
 * else (the runner reads the pull request through the same token, a read every token on a public repository may make), so the merge credential carries no
 * `pull_requests` write. Minted for ONE order, never cached, revoked by the runner after the one call.
 */
export const PLANE_MERGE_PERMISSIONS: Readonly<Record<string, "write">> = Object.freeze({ contents: "write" });

/**
 * D#598 P1f-5d: the only permission a `branch_delete` token ever asks for. GitHub has no narrower grant for removing a ref than `contents: write`, so
 * what makes the token delete-only is the client built on it (`installationHttp.ts` kind `branch_delete`: one pinned branch, GET and DELETE of that
 * ref, once) and the signed one-use grant in front of that (`branchDeleteToken.ts`). The token itself covers one repository and is never cached.
 */
export const BRANCH_DELETE_PERMISSIONS: Readonly<Record<string, "write">> = Object.freeze({ contents: "write" });

/**
 * D#845 ON-8f: the only permissions a `setup_push` token asks for: `contents: write` and `metadata: read` of ONE customer repository, for the runner's push of a project setup's install branch (or, when the
 * repository has no commit yet, its first commit). Never `workflows`, `pull_requests` or anything else. The token goes to the runner, never to a sandbox, is minted fresh for one job attempt and is revoked by the runner after the push.
 */
export const SETUP_PUSH_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", contents: "write" });

/** D#845 ON-8f: a `setup_push` mint must cover exactly the one repository and say `contents: write` and `metadata: read` and nothing else; a response that does not say is refused. */
export function assertSetupPushToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const keys = Object.keys(perms);
  if (perms.contents !== "write" || (perms.metadata !== undefined && perms.metadata !== "read") || keys.some((k) => k !== "contents" && k !== "metadata") || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * FIXROUND-BASE-SYNC: the only permissions a `branch_sync` token ever asks for: `contents: write` (GitHub's merges endpoint needs it) and `pull_requests: read` (the
 * pull request's base branch). As with `branch_delete`, what narrows the token is the client built on it (`installationHttp.ts` kind `branch_sync`: the one
 * pull request, the base branch's ref, and ONE merge into the pinned branch). One repository, never cached.
 */
export const BRANCH_SYNC_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ contents: "write", pull_requests: "read" });

/**
 * D#845 ON-8f2b: the only permissions a `setup_labels` token asks for: `issues: write` (creating a repository's labels is an issues write) and `metadata: read` of ONE customer repository, for the
 * install step's creation of the engine's labels. Not `contents` and not `pull_requests`. Minted fresh for one client and revoked by its `close()`. What narrows the token further is the client built on
 * it (`installationHttp.ts` kind `setup_labels`: `POST /labels` with one label row, and nothing else).
 */
export const SETUP_LABELS_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", issues: "write" });

/**
 * D#845 ON-13a4 (FU-261): the only permissions a `setup_finish` token asks for: `issues: write` and `discussions: write` (the first Discussions and the team-log issue) and `metadata: read` of ONE customer repository.
 * Not `contents`, not `pull_requests`. Minted fresh for one client and revoked by its `close()`, never cached; what narrows it further is the client built on it (`installationHttp.ts` kind `setup_finish`).
 */
export const SETUP_FINISH_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", issues: "write", discussions: "write" });

/**
 * D#845 ON-24a (FU-322, Ruling 127): the only permissions a `setup_ready` token asks for: `contents: write`, `pull_requests: write` and `metadata: read` of ONE customer repository, for the install and engine-update
 * step's one `MarkReady` call (GitHub refuses that mutation to a token holding `contents: read`). It adds no reach: the install step already holds `contents: write` on this repository through `setup_push`.
 * Minted fresh for one client and revoked by its `close()`, never cached; what narrows it further is the client built on it (`installationHttp.ts` kind `setup_ready`: `POST /graphql`, fenced to the one document).
 */
export const SETUP_READY_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", contents: "write", pull_requests: "write" });

/** D#845 ON-24a: a `setup_ready` mint must cover exactly the one repository and say `contents: write`, `pull_requests: write` and `metadata: read` and nothing else; a response that does not say is refused. */
export function assertSetupReadyToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const keys = Object.keys(perms);
  if (perms.contents !== "write" || perms.pull_requests !== "write" || (perms.metadata !== undefined && perms.metadata !== "read") || keys.some((k) => k !== "contents" && k !== "pull_requests" && k !== "metadata") || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** D#845 ON-13a4: a `setup_finish` mint must cover exactly the one repository and say `issues: write`, `discussions: write` and `metadata: read` and nothing else; a response that does not say is refused. */
export function assertSetupFinishToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const keys = Object.keys(perms);
  if (perms.issues !== "write" || perms.discussions !== "write" || (perms.metadata !== undefined && perms.metadata !== "read") || keys.some((k) => k !== "issues" && k !== "discussions" && k !== "metadata") || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#845 ON-18 (Ruling 126.5): the only permissions an `engine_session` token asks for: what the engine needs on ONE customer repository while its session runs. It goes to the guest's tmpfs only (never a host environment),
 * lasts an hour and is minted fresh for every refresh. Never `workflows`, `administration` or `actions`.
 */
export const ENGINE_SESSION_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", contents: "write", issues: "write", pull_requests: "write", discussions: "write" });

/** D#845 ON-18: an `engine_session` mint must cover exactly the one repository and say exactly the five permissions; a response that does not say is refused. */
export function assertEngineSessionToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exact = Object.entries(ENGINE_SESSION_PERMISSIONS).every(([k, level]) => (k === "metadata" ? perms[k] === undefined : false) || perms[k] === level);
  if (!exact || Object.keys(perms).some((k) => !(k in ENGINE_SESSION_PERMISSIONS)) || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#845 TR-3 (two-repo mode, section 3.2 option C): the public PR token a running engine session holds for the PUBLIC code repository, next to its `engine_session` token for the private twin. Exactly `pull_requests: write` (a pull request's
 * labels and comments, and opening and editing the engine's own pull requests), `checks: read` and `statuses: read`, with `metadata: read` that GitHub adds on its own. No `contents`: it cannot push a ref, write a file or call the merge API
 * (`PUT /pulls/{n}/merge` needs `contents: write`), and no `issues`, `discussions`, `workflows`, `actions` or `administration`. Valid for an hour, minted fresh on every ask, and in the guest's tmpfs only.
 */
export const ENGINE_CODE_PR_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", pull_requests: "write", checks: "read", statuses: "read" });

/**
 * D#845 TR-3: the host-only push token of the public code repository: `contents: write` and `metadata: read`, nothing else. It is minted for one push by the runner process (never the guest), attached by the git relay and revoked right after
 * the push. No `pull_requests`, `workflows` or `administration`.
 */
export const ENGINE_CODE_PUSH_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", contents: "write" });

/**
 * D#845 TR-3 / FU-559 item 1: the reads of the two-repo check (`GET /actions/permissions`, `/actions/permissions/workflow`, `/actions/runners`, the rulesets and the branch protection) are served under `administration: read`. This purpose is
 * those reads and nothing else: read levels only, one repository, minted for one check and revoked after it.
 */
export const TWO_REPO_CHECK_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", administration: "read" });

/** A response must say EXACTLY the asked-for set (GitHub's own `metadata: read` may be there or not); a missing level, a different level or an extra key is a mismatch, and so is a repository other than the one asked for. A response that does not say is refused. */
function assertExactToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string, asked: Readonly<Record<string, string>>): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exact = Object.entries(asked).every(([k, level]) => perms[k] === level || (k === "metadata" && perms[k] === undefined));
  if (!exact || Object.keys(perms).some((k) => !Object.hasOwn(asked, k)) || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** D#845 TR-3: the public PR token covers exactly `[publicRepo]` and says exactly `ENGINE_CODE_PR_PERMISSIONS`. The route also refuses a public repo that is the session's own (it takes the public repo from the twin row only, never from the message). */
export function assertEngineCodePrToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, publicRepo: string): void {
  assertExactToken(minted, publicRepo, ENGINE_CODE_PR_PERMISSIONS);
}

/** D#845 TR-3: the host push token covers exactly `[publicRepo]` and says exactly `contents: write` (and `metadata: read` when GitHub adds it). */
export function assertEngineCodePushToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, publicRepo: string): void {
  assertExactToken(minted, publicRepo, ENGINE_CODE_PUSH_PERMISSIONS);
}

/** D#845 FU-559: the two-repo check's read token says exactly `administration: read` (and `metadata: read`), on the one repository. */
export function assertTwoRepoCheckReadToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  assertExactToken(minted, repo, TWO_REPO_CHECK_READ_PERMISSIONS);
}

/** D#845 ON-8f2b: a `setup_labels` mint must cover exactly the one repository and say `issues: write` and `metadata: read` and nothing else; a response that does not say is refused. */
export function assertSetupLabelsToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const keys = Object.keys(perms);
  if (perms.issues !== "write" || (perms.metadata !== undefined && perms.metadata !== "read") || keys.some((k) => k !== "issues" && k !== "metadata") || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#7 DP6a (C22 B4): the only permissions a `receipt_block` token ever asks for: `pull_requests: write` (to update the pull request's body, the one
 * write it makes) and `checks: read` (a head's check runs, to measure the block against CI). Nothing else, and not `contents`. GitHub's answer to the mint is checked (`assertReceiptBlockToken`, as for `branch_sync`), and what narrows the token further is the client built on it (`installationHttp.ts` kind `receipt_block`: the one pull request, body only, and the check-run list).
 * One repository.
 */
export const RECEIPT_BLOCK_PERMISSIONS: Readonly<Record<string, "read" | "write">> = Object.freeze({ metadata: "read", checks: "read", pull_requests: "write" });

/**
 * D#7 DP7-2w: the only permissions a `revert_pr` token ever asks for: `contents: write` (the revert's new branch and commit) and `pull_requests: write`
 * (the revert's pull request), of ONE repository. The purpose accepts exactly this set (anything else is `purpose_not_allowed`) and no other purpose may use the
 * role name `revert_pr`. What narrows the token further is the client built on it (`installationHttp.ts` kind `revert_pr`: one merged pull request, one mutation).
 * Minted fresh and revoked by the client's `close()`.
 */
export const REVERT_PR_PERMISSIONS: Readonly<Record<string, "write">> = Object.freeze({ contents: "write", pull_requests: "write" });

/** D#7 DP7-2w: a `revert_pr` mint must cover exactly the one repository, hold `contents: write` and `pull_requests: write`, and nothing else but `metadata: read`. */
export function assertRevertPrToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exactOk = exact.length === 2 && exact.every(([k, v]) => REVERT_PR_PERMISSIONS[k] === v);
  if ((perms.metadata !== undefined && perms.metadata !== "read") || !exactOk || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** D#7 DP6a: a `receipt_block` mint must cover exactly the one repository and hold `pull_requests: write` and `checks: read`, and nothing else but `metadata: read`. */
export function assertReceiptBlockToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exactOk = exact.length === 2 && exact.every(([k, v]) => RECEIPT_BLOCK_PERMISSIONS[k] === v);
  if ((perms.metadata !== undefined && perms.metadata !== "read") || !exactOk || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#598 P1f-4b: the only permissions a `plane_publish_read` token ever asks for: reads of the contents of ONE private repository, for the publish
 * run's fetch of the item branch. Never a write, and never the issue, pull request or Discussion reads a `plan_read` token carries.
 */
export const PLANE_PUBLISH_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", contents: "read" });

/**
 * D#598 P1d-2: the only permissions a `plane_parity` token asks for: `metadata: read` and `contents: read` of ONE repository (either side of a pairing), for
 * the parity reads. Because `contents: read` could reach files, the HTTP kind holds an exact path list (installationHttp.ts). Fresh for every client, revoked on close.
 */
export const PLANE_PARITY_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", contents: "read" });

/**
 * D#598 PAIR-PICKER-API: the only permission a `pairing_read` token asks for: `metadata: read` of ONE repository, to read its public facts (visibility,
 * default branch) with the account's own installation instead of the shared unauthenticated allowance. Minted per read and revoked by the caller.
 */
export const PAIRING_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read" });

/** The only permission keys a `runner_git` token may ask for. GitHub itself refuses a push that touches .github/workflows/** for want of `workflows`. */
const RUNNER_GIT_PERMISSION_KEYS: readonly string[] = ["metadata", "contents"];

/** The only permissions a `preview_read` token ever asks for: reads, never a write. Issues are read because the preview prompt lists open issues. */
const PREVIEW_READ_PERMISSIONS: TokenScope["permissions"] = { metadata: "read", contents: "read", issues: "read" };

/**
 * D#483 S3 (M0, E1): the only permissions a `plan_read` token ever asks for, whatever the caller's scope says. The
 * importer reads the repository's roadmap file (contents), its issues and pull requests (the issues list carries both)
 * and its Discussions. Every value is `read`, and the mint refuses a response that says otherwise (`token_not_read_only`).
 * `pull_requests: read` is included (owner ruling Q-S3-2, 2026-10-05): the read App was granted it, and the importer
 * needs merged-PR evidence (`merged_at`, the PR body) to decide done from remaining. Read-only, like `issues`.
 */
export const PLAN_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({
  metadata: "read",
  contents: "read",
  issues: "read",
  pull_requests: "read",
  discussions: "read",
});

/** The only permissions a `sitekit_read` token ever asks for: reads, never a write. */
const SITEKIT_READ_PERMISSIONS: TokenScope["permissions"] = { metadata: "read", contents: "read" };

/** E2 (D#483 S3): every permission GitHub reports for a `plan_read` token must be exactly `read`, and at least one must be reported. */
export function assertTokenReadOnly(permissions: unknown): asserts permissions is Record<string, "read"> {
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) throw new InstallationTokenError("token_not_read_only");
  const entries = Object.entries(permissions as Record<string, unknown>);
  if (entries.length === 0 || entries.some(([, level]) => level !== "read")) throw new InstallationTokenError("token_not_read_only");
}

/**
 * D#598 P1c: GitHub's answer to a `plane_push` mint must say the token covers exactly the one repository asked for, and holds
 * `contents` and `pull_requests` at `write` and nothing else but the implicit `metadata: read`. A response that does not say
 * (no permissions, no repository list) is refused: the token is neither cached nor handed out.
 */
export function assertPlanePushToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const metadataOk = perms.metadata === undefined || perms.metadata === "read";
  const writes = exact.length === 2 && exact.every(([k, v]) => v === "write" && k in PLANE_PUSH_PERMISSIONS);
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!metadataOk || !writes || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#7 DP7b-w: the only permission sets a `retraction` token ever asks for, one per surface a deprecation notice can sit on: a GitHub release (`contents: write`),
 * an issue or pull request comment (`issues: write`) or a Discussion (`discussions: write`). Each is a single key. The client built on the token (`installationHttp.ts`
 * kind `retraction`) is pinned to one surface and one write, and a mint response that holds anything but the asked-for key (and `metadata: read`) is refused.
 * One repository, never cached.
 */
export const RETRACTION_PERMISSIONS = Object.freeze({
  release: Object.freeze({ contents: "write" }),
  comment: Object.freeze({ issues: "write" }),
  discussion: Object.freeze({ discussions: "write" }),
} as const);

/** D#7 DP7b-w: a `retraction` scope must be exactly one of the three sets above. */
export function isRetractionPermissionSet(perms: Readonly<Record<string, unknown>>): boolean {
  const keys = Object.keys(perms);
  return keys.length === 1 && perms[keys[0]!] === "write" && Object.values(RETRACTION_PERMISSIONS).some((set) => keys[0]! in set);
}

/** D#7 DP7b-w: a `retraction` mint must cover exactly the one repository, hold exactly the one asked-for `write` key, and nothing else but `metadata: read`. */
export function assertRetractionToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string, asked: Readonly<Record<string, string>>): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exactOk = exact.length === 1 && Object.keys(asked).length === 1 && asked[exact[0]![0]] === "write" && exact[0]![1] === "write";
  if ((perms.metadata !== undefined && perms.metadata !== "read") || !exactOk || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** D#6 PUBLIC-MERGE: a `plane_merge` mint must cover exactly the one repository asked for and hold `contents: write` and nothing else but `metadata: read`. */
export function assertPlaneMergeToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  assertBranchDeleteToken(minted, repo);
}

/** D#598 P1f-5d: GitHub's answer to a `branch_delete` mint must say the token covers exactly the one repository asked for and holds `contents: write` and nothing else but `metadata: read`. */
export function assertBranchDeleteToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if ((perms.metadata !== undefined && perms.metadata !== "read") || exact.length !== 1 || exact[0]![0] !== "contents" || exact[0]![1] !== "write" || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** FIXROUND-BASE-SYNC: a `branch_sync` mint must cover exactly the one repository, hold `contents: write` and `pull_requests: read`, and nothing else but `metadata: read`. */
export function assertBranchSyncToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const exact = Object.entries(perms).filter(([k]) => k !== "metadata");
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  const exactOk = exact.length === 2 && exact.every(([k, v]) => BRANCH_SYNC_PERMISSIONS[k] === v);
  if ((perms.metadata !== undefined && perms.metadata !== "read") || !exactOk || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#598 P1f-4b: GitHub's answer to a `plane_publish_read` mint must say the token covers exactly the one repository asked for and holds
 * `contents` (and the implicit `metadata`) at `read` and nothing else.
 */
export function assertPlanePublishReadToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const entries = Object.entries(perms);
  const readOnly = entries.every(([k, v]) => v === "read" && k in PLANE_PUBLISH_READ_PERMISSIONS) && perms.contents === "read";
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!readOnly || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * D#845 ON-27f (FU-324): the only permissions an `issue_read` token asks for: `metadata: read` and `issues: read` of ONE repository, to list and read the open issues of a twin's public repository. Read-only, fresh for every client and
 * revoked by its `close()`. It is its own purpose so that the shared `read` kind (a pull request read) is not widened for every caller.
 */
export const ISSUE_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", issues: "read" });

/** GitHub's answer to an `issue_read` mint must say the token covers exactly the one repository asked for, holds `issues: read` and nothing but reads of `metadata` and `issues`. */
export function assertIssueReadToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const readOnly = Object.entries(perms).every(([k, v]) => v === "read" && k in ISSUE_READ_PERMISSIONS) && perms.issues === "read";
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!readOnly || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * The one read of the checks on a pull request's head, and which of them the base branch requires: `checks: read`, `statuses: read`, `pull_requests: read` and
 * `contents: read` of ONE repository. Read-only, fresh for every client and revoked by its `close()`. Its own purpose so that the shared pull request token is not widened for every caller.
 * `contents` is needed for the commit itself: tried against a private repository on 2026-12-27, GitHub answered the same query on a token without it with
 * `FORBIDDEN` at `pullRequest.commits.nodes[0]` ("Resource not accessible by integration") and a null commit, so nothing about the checks could be read.
 */
export const ENGINE_CHECKS_READ_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read" });

/** GitHub's answer to an `engine_checks_read` mint must say the token covers exactly the one repository, holds `contents`, `checks` and `statuses` read, and nothing but reads from the fixed set. */
export function assertEngineChecksReadToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const readOnly = Object.entries(perms).every(([k, v]) => v === "read" && k in ENGINE_CHECKS_READ_PERMISSIONS) && perms.contents === "read" && perms.checks === "read" && perms.statuses === "read";
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!readOnly || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/**
 * The messages of a head's failed checks, for the fix round's prompt: `checks: read` for the check runs and their annotations, and `pull_requests: read` for the
 * names of the changed files, of ONE repository. Read-only, fresh for every client and revoked by its `close()`.
 */
export const CHECK_ANNOTATIONS_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({ metadata: "read", pull_requests: "read", checks: "read" });

/** GitHub's answer to a `check_annotations` mint must say the token covers exactly the one repository, holds `checks` read, and nothing but reads from the fixed set. */
export function assertCheckAnnotationsToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const readOnly = Object.entries(perms).every(([k, v]) => v === "read" && k in CHECK_ANNOTATIONS_PERMISSIONS) && perms.checks === "read";
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!readOnly || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

/** GitHub's answer to a `pairing_read` mint must say the token covers exactly the one repository asked for and holds `metadata: read` and nothing else. */
export function assertPairingReadToken(minted: Pick<MintedAccessToken, "permissions" | "repositories">, repo: string): void {
  const perms = minted.permissions;
  if (perms === undefined || perms === null || typeof perms !== "object" || Array.isArray(perms)) throw new InstallationTokenError("token_scope_mismatch");
  const readOnly = Object.entries(perms).every(([k, v]) => v === "read" && k in PAIRING_READ_PERMISSIONS);
  const repos = minted.repositories;
  const coversOnly = Array.isArray(repos) && repos.length === 1 && repos[0]!.toLowerCase() === repo.toLowerCase();
  if (!readOnly || !coversOnly) throw new InstallationTokenError("token_scope_mismatch");
}

export interface GetInstallationTokenParams {
  installationId: number;
  /** From the `installations` row, never from the request. Anything but the value the purpose requires is refused. */
  appKind: string | null | undefined;
  purpose: MintPurpose;
  role: string;
  scope: TokenScope | WideScope;
  appCredentials: AppCredentialsSource;
  requester: AccessTokenRequester;
  cache: InstallationTokenCache;
  now?: () => number;
  /**
   * D#598 P1f-1: skip the cache for both the read and the write. A fresh token is minted on every call and is never stored here, so a
   * caller that revokes it after one use (`revokeToken`) is not handed a token someone else already holds. Only `plane_push` and
   * `plane_publish_read` accept it: any other purpose refuses (`purpose_not_allowed`), so no other path can opt out of the cache by accident.
   */
  fresh?: boolean;
  /** D#598 P1f-2: told GitHub's own expiry (ms since the epoch) of a token minted fresh, so a caller can hand the real time on. Never called with the token. */
  onExpiry?: (expiresAtMs: number) => void;
  /** D#598 P1f-5d: called with a `branch_delete` or `branch_sync` token whose scope check failed, so the caller can revoke it before the error is thrown. */
  revoke?: (token: string) => Promise<void>;
}

/** Cached tokens are dropped 5 minutes before GitHub's own expiry, never used right up to the wire. */
const EXPIRY_SAFETY_MARGIN_MS = 5 * 60 * 1000;

export async function getInstallationToken(params: GetInstallationTokenParams): Promise<string> {
  const now = params.now ?? Date.now;
  const nowMs = now();

  // The type pins a WideScope to metadata:read; this pins it at runtime too
  // (a cast or a JSON-shaped value can get past the type). Before any cache or credential use.
  if (isWide(params.scope)) {
    const perms = Object.entries(params.scope.permissions as Record<string, unknown>);
    if (perms.length !== 1 || perms[0]![0] !== "metadata" || perms[0]![1] !== "read") {
      throw new InstallationTokenError("wide_scope_not_metadata_read");
    }
  }

  // The purpose check runs before the cache and before any credential is
  // read, so a refused kind gets no token and no GitHub call.
  // D#7 DP7-2w: the role name `revert_pr` belongs to the `revert_pr` purpose alone.
  if (params.role === "revert_pr" && params.purpose !== "revert_pr") throw new InstallationTokenError("purpose_not_allowed");
  let scope: TokenScope | WideScope | MergeGateScope = params.scope;
  let appKind: string;
  let allowed: readonly string[] = ALLOWED_TOKEN_PERMISSIONS;
  let namespace = "";
  if (params.purpose === "merge_gate") {
    // The write App, one repository, a fixed permission set. A wide scope has no business here.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: MERGE_GATE_PERMISSIONS };
    allowed = Object.keys(MERGE_GATE_PERMISSIONS);
    appKind = params.appKind;
  } else if (params.purpose === "run") {
    assertWriteInstallation(params.appKind);
    appKind = params.appKind;
  } else if (params.purpose === "runner_git") {
    // D#6 R5a-2c: a runner's git request, on the write App, for one repository and `metadata` and `contents` only. A scope that names anything
    // else (workflows, pull_requests) is refused below, and the tokens are cached apart from a sandbox run's.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    allowed = RUNNER_GIT_PERMISSION_KEYS;
    appKind = params.appKind;
    namespace = "runner_git:";
  } else if (params.purpose === "plane_push") {
    // D#598 P1c: the write App, ONE repository (the paired public repo) and a fixed write set. Cached apart from every other purpose.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PLANE_PUSH_PERMISSIONS };
    allowed = Object.keys(PLANE_PUSH_PERMISSIONS);
    appKind = params.appKind;
    namespace = "plane_push:";
  } else if (params.purpose === "plane_merge") {
    // D#6 PUBLIC-MERGE: the write App, ONE repository (the paired public repo) and `contents: write` only. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PLANE_MERGE_PERMISSIONS };
    allowed = Object.keys(PLANE_MERGE_PERMISSIONS);
    appKind = params.appKind;
    namespace = "plane_merge:";
  } else if (params.purpose === "branch_delete") {
    // D#598 P1f-5d: the write App, ONE repository (the private repository whose branch is being removed) and `contents: write`, nothing else. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: BRANCH_DELETE_PERMISSIONS };
    allowed = Object.keys(BRANCH_DELETE_PERMISSIONS);
    appKind = params.appKind;
    namespace = "branch_delete:";
  } else if (params.purpose === "setup_push") {
    // D#845 ON-8f: the write App, ONE repository and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: SETUP_PUSH_PERMISSIONS };
    allowed = Object.keys(SETUP_PUSH_PERMISSIONS);
    appKind = params.appKind;
    namespace = "setup_push:";
  } else if (params.purpose === "engine_session") {
    // D#845 ON-18: the write App, ONE repository and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: ENGINE_SESSION_PERMISSIONS };
    allowed = Object.keys(ENGINE_SESSION_PERMISSIONS);
    appKind = params.appKind;
    namespace = "engine_session:";
  } else if (params.purpose === "engine_code_pr") {
    // D#845 TR-3: the write App, ONE repository (the public code repository) and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: ENGINE_CODE_PR_PERMISSIONS };
    allowed = Object.keys(ENGINE_CODE_PR_PERMISSIONS);
    appKind = params.appKind;
    namespace = "engine_code_pr:";
  } else if (params.purpose === "engine_code_push") {
    // D#845 TR-3: the write App, ONE repository (the public code repository) and `contents: write`, nothing else. Fresh every time, host side only.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: ENGINE_CODE_PUSH_PERMISSIONS };
    allowed = Object.keys(ENGINE_CODE_PUSH_PERMISSIONS);
    appKind = params.appKind;
    namespace = "engine_code_push:";
  } else if (params.purpose === "two_repo_check_read") {
    // D#845 FU-559: the write App (the one installed on both repositories), ONE repository and the two read levels. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: TWO_REPO_CHECK_READ_PERMISSIONS };
    allowed = Object.keys(TWO_REPO_CHECK_READ_PERMISSIONS);
    appKind = params.appKind;
    namespace = "two_repo_check_read:";
  } else if (params.purpose === "setup_labels") {
    // D#845 ON-8f2b: the write App, ONE repository and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: SETUP_LABELS_PERMISSIONS };
    allowed = Object.keys(SETUP_LABELS_PERMISSIONS);
    appKind = params.appKind;
    namespace = "setup_labels:";
  } else if (params.purpose === "setup_finish") {
    // D#845 ON-13a4 (FU-261): the write App, ONE repository and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: SETUP_FINISH_PERMISSIONS };
    allowed = Object.keys(SETUP_FINISH_PERMISSIONS);
    appKind = params.appKind;
    namespace = "setup_finish:";
  } else if (params.purpose === "setup_ready") {
    // D#845 ON-24a (FU-322): the write App, ONE repository and exactly the fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: SETUP_READY_PERMISSIONS };
    allowed = Object.keys(SETUP_READY_PERMISSIONS);
    appKind = params.appKind;
    namespace = "setup_ready:";
  } else if (params.purpose === "branch_sync") {
    // FIXROUND-BASE-SYNC: the write App, ONE repository (the private repository whose pull request branch is brought up to date), a fixed set. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: BRANCH_SYNC_PERMISSIONS };
    allowed = Object.keys(BRANCH_SYNC_PERMISSIONS);
    appKind = params.appKind;
    namespace = "branch_sync:";
  } else if (params.purpose === "receipt_block") {
    // D#7 DP6a: the write App, ONE repository and a fixed set; cached apart from every other purpose (a `run` token holds more).
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: RECEIPT_BLOCK_PERMISSIONS };
    allowed = Object.keys(RECEIPT_BLOCK_PERMISSIONS);
    appKind = params.appKind;
    namespace = "receipt_block:";
  } else if (params.purpose === "retraction") {
    // D#7 DP7b-w: the write App, ONE repository and exactly one of the three retraction sets. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope) || !isRetractionPermissionSet(params.scope.permissions)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: params.scope.permissions as Record<string, "write"> };
    allowed = Object.keys(scope.permissions);
    appKind = params.appKind;
    namespace = "retraction:";
  } else if (params.purpose === "revert_pr") {
    // D#7 DP7-2w: the write App, ONE repository and exactly the fixed set. A caller that asks for any other set is refused, not narrowed. Fresh every time.
    assertWriteInstallation(params.appKind);
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    const asked = Object.entries(params.scope.permissions as Record<string, unknown>);
    if (asked.length !== 2 || !asked.every(([k, v]) => REVERT_PR_PERMISSIONS[k] === v)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: REVERT_PR_PERMISSIONS };
    allowed = Object.keys(REVERT_PR_PERMISSIONS);
    appKind = params.appKind;
    namespace = "revert_pr:";
  } else if (params.purpose === "issue_read" && (params.appKind === "team" || params.appKind === "team_readonly")) {
    // D#845 ON-27f (FU-324): one repository, metadata and issues read. Minted per client, never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: ISSUE_READ_PERMISSIONS };
    allowed = Object.keys(ISSUE_READ_PERMISSIONS);
    appKind = params.appKind;
    namespace = "issue_read:";
  } else if (params.purpose === "engine_checks_read" && params.appKind === "team") {
    // One repository, read-only. Minted per client, never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: ENGINE_CHECKS_READ_PERMISSIONS };
    allowed = Object.keys(ENGINE_CHECKS_READ_PERMISSIONS);
    appKind = params.appKind;
    namespace = "engine_checks_read:";
  } else if (params.purpose === "check_annotations" && params.appKind === "team") {
    // One repository, read-only. Minted per client, never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: CHECK_ANNOTATIONS_PERMISSIONS };
    allowed = Object.keys(CHECK_ANNOTATIONS_PERMISSIONS);
    appKind = params.appKind;
    namespace = "check_annotations:";
  } else if (params.purpose === "pairing_read" && (params.appKind === "team" || params.appKind === "team_readonly")) {
    // D#598 PAIR-PICKER-API: one repository, metadata read. Minted per read, never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PAIRING_READ_PERMISSIONS };
    allowed = Object.keys(PAIRING_READ_PERMISSIONS);
    appKind = params.appKind;
    namespace = "pairing_read:";
  } else if (params.purpose === "plane_publish_read" && (params.appKind === "team" || params.appKind === "team_readonly")) {
    // D#598 P1f-4b: one private repository, contents read. Minted anew for every proxied request of a publish run and never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PLANE_PUBLISH_READ_PERMISSIONS };
    allowed = Object.keys(PLANE_PUBLISH_READ_PERMISSIONS);
    appKind = params.appKind;
    namespace = "plane_publish_read:";
  } else if (params.purpose === "plane_parity" && (params.appKind === "team" || params.appKind === "team_readonly")) {
    // D#598 P1d-2: one repository, contents read. Minted fresh for each parity client and never cached.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PLANE_PARITY_PERMISSIONS };
    allowed = Object.keys(PLANE_PARITY_PERMISSIONS);
    appKind = params.appKind;
    namespace = "plane_parity:";
  } else if (params.purpose === "plan_read" && (params.appKind === "team_readonly" || params.appKind === "team")) {
    // D#483 S3: a one-repository, fixed, read-only set. An installation-wide token has no business here.
    if (isWide(params.scope)) throw new InstallationTokenError("purpose_not_allowed");
    scope = { repositories: params.scope.repositories, permissions: PLAN_READ_PERMISSIONS };
    allowed = Object.keys(PLAN_READ_PERMISSIONS);
    appKind = params.appKind;
  } else if (params.purpose === "preview_read" && params.appKind === "team_readonly") {
    // A wide token is already metadata-read only, a subset of what preview_read allows.
    if (!isWide(params.scope)) scope = { repositories: params.scope.repositories, permissions: PREVIEW_READ_PERMISSIONS };
    appKind = params.appKind;
  } else if (params.purpose === "sitekit_read" && params.appKind === "sitekit") {
    if (!isWide(params.scope)) scope = { repositories: params.scope.repositories, permissions: SITEKIT_READ_PERMISSIONS };
    appKind = params.appKind;
  } else {
    throw new InstallationTokenError("purpose_not_allowed");
  }

  if (Object.keys(scope.permissions).some((k) => !allowed.includes(k))) {
    throw new InstallationTokenError("permission_not_allowed");
  }

  const neverCached = params.purpose === "check_annotations" || params.purpose === "engine_checks_read" || params.purpose === "issue_read" ||params.purpose === "plane_push" || params.purpose === "plane_merge" || params.purpose === "plane_publish_read" || params.purpose === "branch_delete" || params.purpose === "branch_sync" || params.purpose === "pairing_read" || params.purpose === "retraction" || params.purpose === "revert_pr" || params.purpose === "plane_parity" || params.purpose === "setup_push" || params.purpose === "setup_labels" || params.purpose === "setup_finish" || params.purpose === "setup_ready" || params.purpose === "engine_session" || params.purpose === "engine_code_pr" || params.purpose === "engine_code_push" || params.purpose === "two_repo_check_read";
  if (params.fresh === true && !neverCached) throw new InstallationTokenError("purpose_not_allowed");
  // D#598 C4: a plane_push token is never cached on any path, so it is fresh whatever the caller passes. Nothing is read from or written to the cache for it.
  // The same holds for a plane_publish_read token, which is minted and revoked for one proxied request.
  const fresh = params.fresh === true || neverCached;
  const cached = fresh ? undefined : params.cache.get(params.installationId, appKind, params.role, scope, nowMs, namespace);
  if (cached) return cached;

  const credentials = params.appCredentials(appKind);
  const appJwt = await mintAppJwt(credentials.appId, credentials.privateKeyPem, now);
  let minted: MintedAccessToken;
  try {
    minted = await params.requester({
      installationId: params.installationId,
      appJwt,
      repositories: isWide(scope) ? null : scope.repositories,
      permissions: scope.permissions,
    });
  } catch (err) {
    // A timeout is re-thrown as itself (see MintTimeoutError's doc
    // comment) -- every other requester failure keeps collapsing into the
    // generic, no-detail error, exactly as before this correction.
    if (err instanceof MintTimeoutError) throw err;
    // The original error is never attached (its message could carry anything, e.g. a
    // login): only a refused mint's HTTP status and its letters-only upstream message.
    throw new InstallationTokenError("mint_failed", { cause: refusalDiagnostic(err) });
  }

  const expiresAtMs = Date.parse(minted.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    throw new InstallationTokenError("mint_failed");
  }
  // E2: a read token must be read-only in fact, not only by request. GitHub's own answer is checked, and a response that
  // does not state the permissions is refused, so the token is neither cached nor handed out.
  if (params.purpose === "plan_read") assertTokenReadOnly(minted.permissions);
  if (params.purpose === "plane_push") assertPlanePushToken(minted, (scope as MergeGateScope).repositories[0]);
  if (params.purpose === "plane_merge") {
    try {
      assertPlaneMergeToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      // A token wider than asked for is revoked at once rather than left to expire; the original refusal is what the caller sees.
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "plane_publish_read") assertPlanePublishReadToken(minted, (scope as MergeGateScope).repositories[0]);
  if (params.purpose === "plane_parity") {
    try {
      // The same shape as the publish read: exactly metadata and contents at read, and the one repository.
      assertPlanePublishReadToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "issue_read") {
    try {
      assertIssueReadToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "engine_checks_read") {
    try {
      assertEngineChecksReadToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "check_annotations") {
    try {
      assertCheckAnnotationsToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "pairing_read") {
    try {
      assertPairingReadToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "branch_delete") {
    try {
      assertBranchDeleteToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      // A token wider than asked for is revoked at once rather than left to expire; the original refusal is what the caller sees.
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "setup_push") {
    try {
      assertSetupPushToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "engine_session") {
    try {
      assertEngineSessionToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "engine_code_pr" || params.purpose === "engine_code_push" || params.purpose === "two_repo_check_read") {
    try {
      const repo = (scope as MergeGateScope).repositories[0];
      if (params.purpose === "engine_code_pr") assertEngineCodePrToken(minted, repo);
      else if (params.purpose === "engine_code_push") assertEngineCodePushToken(minted, repo);
      else assertTwoRepoCheckReadToken(minted, repo);
    } catch (error) {
      // A token wider than asked for is revoked at once rather than left to expire; the original refusal is what the caller sees.
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "setup_labels") {
    try {
      assertSetupLabelsToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "setup_finish") {
    try {
      assertSetupFinishToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "setup_ready") {
    try {
      assertSetupReadyToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "branch_sync") {
    try {
      assertBranchSyncToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "retraction") {
    try {
      assertRetractionToken(minted, (scope as MergeGateScope).repositories[0], scope.permissions as Record<string, string>);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (params.purpose === "receipt_block") assertReceiptBlockToken(minted, (scope as MergeGateScope).repositories[0]);
  if (params.purpose === "revert_pr") {
    try {
      assertRevertPrToken(minted, (scope as MergeGateScope).repositories[0]);
    } catch (error) {
      await params.revoke?.(minted.token).catch(() => undefined);
      throw error;
    }
  }
  if (fresh) {
    noteLiveInstallationToken(minted.token, expiresAtMs);
    params.onExpiry?.(expiresAtMs);
    return minted.token;
  }
  params.cache.set(
    params.installationId,
    appKind,
    params.role,
    scope,
    minted.token,
    expiresAtMs - EXPIRY_SAFETY_MARGIN_MS,
    namespace,
  );
  return minted.token;
}
