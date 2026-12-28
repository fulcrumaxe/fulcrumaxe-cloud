import type { Pool } from "pg";
import { CURRENT_PROTOCOL_VERSION, MAX_CREATED_SKEW_SECONDS, MIN_SUPPORTED_PROTOCOL_VERSION, type MemorySyncDownReply, type MemorySyncFile, type MemorySyncReply, type ClaimCapacity, type ContextLedgerBody, type DoneCheck, type Job, type LocalOnlyEvent, type PlaneMergeOrderedConfig, type PlaneMergeOrderedFact, type SignedJob, type StopReason, type SurveyFailureReason } from "@fulcrumaxe/runner-protocol";
import { reportError } from "@fx/telemetry";
import type { AppSecretSealer, MachineLoginSealer, StateCarrySealer } from "@fx/model-connection";
import type { CloudClose, ScopeRefusal } from "@fx/core/src/work-items/scopeRefusal.js";
import type { EngineUsagePort } from "./ingestEngineEvents.js";
import type { EngineCommandSigner } from "./engineCommands.js";
import type { EngineDecidePorts } from "./engineDecide.js";
import type { LocalOnlyGithub } from "./localOnlyGithub.js";
import type { RunPullRequestPort, SetupInstallPort } from "./runPullRequest.js";
import type { RunnerSeenReader } from "./wakeSeen.js";

/** The framework-free request and response the runner handlers speak. apps/web adapts `Request` and `NextResponse` to these. */
export interface RunnerHttpRequest {
  method: string;
  /** Header fields by lower-case name. */
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array;
  /** The client address the edge saw (display only, never an identity): set by the route from the same headers the rate limit reads. Absent in a test that sends none. */
  clientIp?: string;
}

export interface RunnerHttpResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** D#845 MC-9b2: set instead of a JSON `body` by the one route that answers raw bytes (a state chunk): the route sends them as `application/octet-stream`. */
  binary?: Uint8Array;
}

/** A refusal with a fixed status and code. Messages are fixed text, never an argument value or a database message. */
export class RunnerHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string = code,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "RunnerHttpError";
  }
}

export const errorResponse = (error: RunnerHttpError): RunnerHttpResponse => ({
  status: error.status,
  body: { error: { code: error.code, message: error.message }, ...error.extra },
});

/**
 * Runs a handler and turns whatever it throws into the response a route sends. A refusal keeps its fixed status and
 * code; anything else is a bare 500, so no database or library message ever reaches a runner.
 */
export async function toResponse(run: () => Promise<RunnerHttpResponse>): Promise<RunnerHttpResponse> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RunnerHttpError) return errorResponse(error);
    // The reporter logs the error's name and code, never its message (which may carry values from the request or the database).
    reportError(error, { stage: "runner.unhandled", route: "/api/runner" });
    return errorResponse(new RunnerHttpError(500, "internal", "internal error"));
  }
}

/** Any request body over this gets 413 before its signature is looked at (criterion 9). */
export const MAX_BODY_BYTES = 256 * 1024;
/** D#845 MC-9b2: the one route allowed a larger body, the state-carry chunk: one 4 MiB chunk of raw bytes and nothing more. */
export const CARRY_CHUNK_BODY_BYTES = 4 * 1024 * 1024;
/** A runner key older than this must be re-registered (criterion 6). */
export const MAX_KEY_AGE_DAYS = 90;
/**
 * How long a seen nonce is remembered, derived from the signature's own skew bound. A signature stays acceptable from
 * `created - skew` to `created + skew`, so a request first seen at the early edge can be replayed for twice the skew;
 * add a minute for the second the clock is read in and for clock steps. 180 with the current bound. The database
 * refuses anything shorter than 180 (migration 0724), so lowering the bound cannot quietly shorten the memory below it.
 */
export const NONCE_RETENTION_SECONDS = 2 * MAX_CREATED_SKEW_SECONDS + 60;
/** The protocol version this cloud speaks (one constant in runner-protocol, which fx-runner sends on hello too, so a bump moves both). A `hello` outside `MIN_SUPPORTED_PROTOCOL_VERSION` to current gets 426 (criterion 10). */
export { CURRENT_PROTOCOL_VERSION, MIN_SUPPORTED_PROTOCOL_VERSION };

/** What the handlers need from the outside. Everything that varies in tests is here. */
export interface RunnerCloudDeps {
  /**
   * The web tier's login: tenant work and every SECURITY DEFINER function (0712, 0724). This package never holds the
   * platform_ops login; a test scans the source to keep it that way.
   */
  appUserPool: Pool;
  /**
   * EB-9a: what the engine decide route reads outside its own table, and its audit writer. Absent, the route uses the database ports and writes its
   * audit row through `writeEngineAudit`; a set of ports with no audit writer is 503 `not_configured` before anything is read or written.
   */
  engineDecide?: EngineDecidePorts | null;
  /**
   * D#845 MC-8a: seals and opens the Claude sign-in link and code under the machine key (apps/web supplies it from model-connection, the machine_ops code path). Absent, or answering
   * with a key error: the sign-in routes answer 503 `not_configured` and nothing is stored or opened.
   */
  machineLoginSealer?: MachineLoginSealer | null;
  /** D#845 MC-9b2: seals and opens the state-carry chunks under the machine key. Absent, or answering with a key error: the chunk routes answer 503 and nothing is stored or opened. */
  stateCarrySealer?: StateCarrySealer | null;
  /** Forge FA-11b: opens the installer's sealed app secrets under the machine key, for the one runner pull of a delivered start job. Absent, or answering with a key error: the pull answers 503 and nothing is opened. */
  appSecretSealer?: AppSecretSealer | null;
  /** The configured public origin (FX_APP_ORIGIN). The only source of the URL a signature is checked against. */
  origin: string | undefined;
  /** EB-8a: the signer for engine bridge commands (the job-signing key, held by the worker). Absent, or answering null, the pull route is 503 `not_configured` and delivers nothing. */
  engineCommandSigner?: (() => Promise<EngineCommandSigner | null>) | null;
  /**
   * D#845 ON-10b1: the worker's start of a survey run (`startSurveyRun`), or null while no worker is configured (the start is then 503 `not_configured` and writes nothing). Wired in apps/web the way
   * `engineCommandSigner` is.
   */
  surveyRuns?: (() => Promise<SurveyRunPort | null>) | null;
  /** D#845 ON-10b2: the deadline Workflow's start. `startSurvey` needs it: while it is absent the start is 503 `not_configured` and writes nothing, so no survey is ever started without its deadline. */
  surveyDeadline?: { start(args: { accountId: string; setupId: string; runId: string }): Promise<void> } | null;
  /** The worker's lease-fail method, or null while no worker is configured. Called after a revoke has committed. */
  failRunnerLeases: FailRunnerLeases | null;
  /**
   * D#893: whether a product surface is on for an account (apps/web hands in the stored-state reader). Absent, or answering anything but `true`, a gated surface reads as OFF:
   * the routes of that surface answer 404 `surface_off` and the claim hands out no run of a cloud-only kind. `engine` and `always` never ask it.
   */
  surfaceOn?: ((accountId: string, surface: string) => Promise<boolean>) | null;
  /** Forge FA-11a: how many app backends the account's plan allows (plan data with the paid check). Absent reads as 0: no backend, never unlimited. */
  appBackendLimit?: ((account: { plan: string; hosted_plan_paid: boolean | null; engine_plan_paid?: boolean | null }) => number) | null;
  /** D#893: the surface the route being served belongs to, set by the web route's `withSurface`. A runner-signed route that names one is refused, before its nonce is recorded, while that surface is off for the runner's account. */
  routeSurface?: string;
  /**
   * The worker's claim, heartbeat and events methods (D#6 R2b-3), or null while no worker is configured (the routes then answer
   * 503). They write `agent_runs`, which only the worker's login may do, so this package never holds that login.
   */
  leases?: RunnerLeaseOps | null;
  /**
   * The GitHub side of a runner's `done` for an executor run (D#6 R2b-3f): the one object that talks to GitHub about a `runner_local`
   * repository, through the local-only allowlist. Null while it is not configured; an executor's `done` is then 503 `not_configured`
   * and nothing is written. A reviewer's `done` needs no GitHub call and works without it.
   */
  pullRequests?: RunPullRequestPort | null;
  /**
   * The login (GraphQL's form: the App's slug) and immutable node id of the App bot that authors Discussions for this repository (asked with the repository's own installation token). A project's install writes them into the engine's config so the
   * engine's intake gate trusts the App's Discussions (by node id only). Absent or null: the install carries no pin. A throw fails the install issue with 503 `github_unavailable`.
   */
  appBotIdentity?: ((repo: { id: string; owner: string; name: string }) => Promise<{ login: string; node_id: string }>) | null;
  /**
   * D#845 Ruling 122: called after a runner's `push ok` report for a setup has been recorded, so the install pull request is opened right after the request is answered instead of on the next reconcile tick (apps/web hands it
   * to the after-response mechanism and runs the same claim and completion the tick runs). It must not wait; one that throws is logged and the report is still answered. The reconcile marker is still set, so the tick stays
   * the backstop. Absent: only the tick acts.
   */
  afterSetupPush?: ((setupId: string) => void) | null;
  /**
   * D#845 Ruling 122: called after the install merge route's own call moved the setup to the finish phase (never for a repeated click or a setup the webhook already moved), so the finish phase starts at once instead of on the webhook
   * or the reconcile tick, for that setup alone. It runs after the request's transactions have committed; it must not wait, and one that throws is logged and the merge is still answered. The webhook and the tick stay as backstops.
   */
  afterInstallMerge?: ((setupId: string) => void) | null;
  /**
   * D#587 bug 79: called after the update card's merge read moved an engine update from `await_merge` to its restart because GitHub (or the machine's own engine) said the update is in, with no webhook having done it. It is the
   * webhook's `afterEngineUpdateMerged`: apps/web issues the restart now. It runs after the request's transactions committed, must not wait, and one that throws is logged and the read is still answered; the reconcile tick, which counts a
   * waiting restart as work, stays the backstop. Absent: only the tick acts.
   */
  afterEngineUpdateMerged?: ((accountId: string, repoId: string) => void) | null;
  /** D#845 ON-20a: the install pull request's summary and merge read and write GitHub through this port (the run port plus the install step's calls). Null while it is not configured; the two routes then answer 503 `not_configured`. */
  setupInstall?: SetupInstallPort | null;
  /** Engine bridge EB-4: prices the tokens an engine batch reports (the worker's `recordEngineUsage`). Absent: the tokens are kept and no figure is recorded. */
  engineUsage?: EngineUsagePort | null;
  /** D#6 PUBLIC-MERGE PR2b: the merge-order routes' gate, store and GitHub reads. Null while it is not configured; those routes then answer 503 `not_configured`. */
  planeMerge?: PlaneMergePort | null;
  /** D#845 ON-8f: mints and revokes the one push credential of a project setup (a `setup_push` installation token for one customer repository). Null while it is not configured; the push-token route then answers 503 `not_configured`. */
  setupPush?: { mint(repo: { id: string; owner: string; name: string }): Promise<{ token: string; expiresAt: Date }>; revoke(token: string): Promise<void> } | null;
  /** D#845 ON-18: mints and revokes the repo-scoped token of a running engine session (an `engine_session` installation token for one customer repository). Null while it is not configured; the repo-token route then answers 503 `not_configured`. */
  engineRepoToken?: { mint(repo: { id: string; owner: string; name: string }): Promise<{ token: string; expiresAt: Date }>; revoke(token: string): Promise<void> } | null;
  /**
   * D#845 TR-3: the public code repository's credentials of a two-repo twin. `pr` mints (an `engine_code_pr` token: pull requests write, checks and statuses read) and `push` mints (an `engine_code_push` token: contents write, the host only), each
   * for one repository, never cached, and each with the revoke of a token that was made and not handed out. `openCheck` opens the GitHub reads of the two-repo check for the two repositories (FU-559: an `administration: read` installation
   * token each, minted on first use) and `close` revokes them. Null while it is not configured; the two routes then answer 503 `not_configured`.
   */
  engineCodeToken?: {
    pr: { mint(repo: { id: string; owner: string; name: string }): Promise<{ token: string; expiresAt: Date }>; revoke(token: string): Promise<void> };
    push: { mint(repo: { id: string; owner: string; name: string }): Promise<{ token: string; expiresAt: Date }>; revoke(token: string): Promise<void> };
    openCheck(repos: Array<{ id: string; owner: string; name: string }>): { deps: import("@fx/core/src/repos/twinTwoRepo.js").TwoRepoDeps; close(): Promise<void> };
  } | null;
  /** D#598 P1f-2: the GitHub access of the public-push routes. Null while it is not configured; those routes then answer 503 `not_configured`. */
  planePush?: PlanePushHostedPort | null;
  /**
   * D#598 P1f-2b: the platform's commit identity for a public push, read from the hosted settings on each call (apps/web supplies it from
   * `readPlanePushIdentity(process.env)`). Null, or absent, while a setting is missing or malformed: the token route then answers 503 `not_configured`
   * BEFORE it writes an attempt row or mints a token.
   */
  planePushIdentity?: (() => { name: string; email: string } | null) | null;
  /**
   * ON-2: the server key the typed device code is hashed with (HMAC-SHA256), read on each call (apps/web reads FX_DEVICE_CODE_KEY, `readDeviceCodeKey`).
   * Null, absent or throwing: the device flow answers 503 `not_configured` and stores nothing.
   */
  deviceCodeKey?: (() => Buffer | null) | null;
  /** ON-2: the most device-code starts in an hour across all addresses (apps/web reads FX_DEVICE_FLOW_GLOBAL_PER_HOUR; absent is 1,000). */
  deviceFlowGlobalPerHour?: (() => number) | null;
  /**
   * D#6 RUNNER-WAKE R3a: the HMAC key the wake token is minted with (apps/web reads FX_RUNNER_WAKE_KEY on each call, `readWakeKey`). Null, absent or
   * throwing: no grant is minted and hello and claim answer exactly as before.
   */
  wakeKey?: (() => Buffer | null) | null;
  /**
   * D#6 RUNNER-WAKE: reads the cached `seen:<rid>` stamps the wake endpoint writes (wakeSeen.ts), so the fleet read can count a wake-capable
   * runner's checks as contact. Absent: the database stamp alone decides, as before.
   */
  runnerSeen?: RunnerSeenReader | null;
  /** Where `done` writes its one-line JSON diagnostics for a pull request failure (default: `console.warn`). Tests inject a collector. */
  log?: (line: string) => void;
  /** The clock. Tests inject a fixed one. */
  now?: () => Date;
  /** A runner's request budget per minute across every route (default `RUNNER_REQUESTS_PER_MINUTE`). Tests lower it. */
  runnerRequestsPerMinute?: number;
  /** The wait between the repeated reads of a public-push report's check (default: a timer). Tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** The protocol version `hello` is judged against. Defaults to the constant. */
  currentProtocolVersion?: number;
  /** The oldest protocol version `hello` accepts. Defaults to the constant. */
  minSupportedProtocolVersion?: number;
  /**
   * The most active runners an account on this plan may hold, read from the plan data (D#6 R2b criterion 12; every plan
   * has one since D#605 FL-12a). Throws while the plan data is unavailable or has no figure for the plan: registering then
   * answers 503 and registers nothing. Absent is the same as unavailable. Never a null: no plan is unlimited.
   */
  maxRunners?: (plan: string) => number;
  /**
   * D#6 C42-3: the most runner runs an account may have running at once, in all and of the heavy class (plan data; the figures the claim refuses
   * against). Read only to tell a waiting run that an account cap holds it. Absent, or throwing while the plan data is unavailable, it names no cap.
   */
  accountRunnerCaps?: (accountId: string) => { total: number; heavy: number };
  /**
   * D#605 FL-9: the plan's figure for the runner jobs an account may have running at once, for the fleet page's account line: the runner plan's flat
   * figure (`hosted: false`), or a hosted plan's default, which the account's own setting replaces (`hosted: true`). Throws while the plan data cannot
   * say; the page then shows no limit. Absent is the same.
   */
  accountJobLimit?: (plan: string) => { jobs: number; hosted: boolean };
  /**
   * Whether a repository is private, asked of GitHub (apps/web supplies it). Anything but "private" keeps a repo off a
   * runner. Absent is "unknown".
   */
  repoVisibility?: (accountId: string, repoId: string, signal?: AbortSignal) => Promise<"private" | "public" | "unknown">;
  /**
   * Whether a repository is brand new (no commit at all), asked of GitHub live (apps/web supplies it). The server decides what a "new" project is; the client's `kind` and the
   * address's `?create=ok` only ask. Anything but "new" refuses `kind: "new"`. Absent is "unknown".
   */
  repoIsNew?: (accountId: string, repoId: string, signal?: AbortSignal) => Promise<"new" | "existing" | "unknown">;
  /** Test seam: the deadline for one newness read (default `REPO_NEWNESS_READ_TIMEOUT_MS`). */
  repoNewnessTimeoutMs?: number;
  /**
   * D#845 ON-7b: the GitHub account (user or organisation) one team installation sits on, asked of GitHub live (apps/web supplies it: `GET /app/installations/{id}` with the App
   * JWT). `null` is "not an owner" (gone, suspended, another App's). Throws when GitHub cannot say. Absent, the picker reports its owners as unknown.
   */
  installationAccount?: (ghInstallationId: number, signal: AbortSignal) => Promise<{ gh_id: number; login: string } | null>;
  /** Test seam: the deadline for all of one picker read's installation reads together (default `PICKER_OWNERS_TIMEOUT_MS`). */
  installationAccountTimeoutMs?: number;
  /** Test seam: the deadline for one visibility read (default `REPO_VISIBILITY_READ_TIMEOUT_MS`). Past it the read is "unknown". */
  repoVisibilityTimeoutMs?: number;
  /** Test seam: the deadline for all of one request's visibility reads together (default `REPO_VISIBILITY_TOTAL_TIMEOUT_MS`). */
  repoVisibilityTotalTimeoutMs?: number;
  /**
   * D#6 R-CHK-1: the text of `.fulcrumaxe/runner-sandbox.json` at the repository's default branch tip, or null when there is none (apps/web supplies it from the
   * read-only plan client). Read only to pre-fill the Repos form with a SUGGESTED check for an owner or admin; nothing it returns is ever used to run anything.
   * Absent, or throwing, the suggestion is "unavailable".
   */
  readAllowanceFile?: (target: { repoId: string; owner: string; name: string }) => Promise<string | null>;
  /** D#845 ON-16a1: the removal PR's client (apps/web: `openForEngineRemoval`, whose fence holds no DELETE). Absent: a ticked PR answers `github_unavailable`; the removal still happens. */
  engineRemovalGithub?: ((target: { repoId: string; owner: string; name: string }) => Promise<LocalOnlyGithub>) | null;
}

/** What the survey start needs of the worker. Plain ids and strings in, plain data out; structurally the worker's `startSurveyRun`. */
export interface SurveyRunPort {
  startSurveyRun(input: {
    accountId: string;
    userId: string;
    setupId: string;
    repoId: string;
    runnerId: string;
    owner: string;
    name: string;
    headSha: string;
    priorRunId: string | null;
    requiresEngine?: "microvm";
    /** D#845 ON-10e2a: the person consented to surveying this public repo; the worker writes the consent audit row in the run's create transaction. */
    publicConsented?: true;
  }): Promise<
    | { ok: true; runId: string }
    | { ok: false; status: 403; code: "forbidden" }
    | { ok: false; status: 409; code: "survey_running"; runId: string | null }
    | { ok: false; status: 409; code: "survey_not_started"; reason: string }
    | { ok: false; status: 500; code: "internal" }
  >;
  /** The deadline Workflow's look, used here only on the start's own failure path (`cancel: true`: end the run now, `cancelled`). */
  endSurveyAtDeadline(input: { accountId: string; setupId: string; runId: string; cancel?: boolean }): Promise<{ final: true } | { final: false; wakeAt: string }>;
}

/**
 * D#598 P1f-2: the hosted side's GitHub access to a paired PUBLIC repo (apps/web supplies it from `@fx/github`'s `createHostedPlanePush`). The only
 * place a restricted token is minted, and the only place a runner's report is checked against GitHub. Failures are thrown with a fixed `code`
 * (`app_not_installed`, `token_scope_mismatch`, `public_unavailable`). It holds no clone or push code and runs no process.
 */
export interface PlanePushHostedPort {
  /** A fresh, never-cached token for one repository, and the time the runner may rely on it until. */
  mintToken(codeRepo: string, accountId: string, ghRepoId?: number): Promise<{ token: string; expiresAt: Date }>;
  /** True only if the branch head is `headSha`, its single parent is `tipSha`, and `tipSha` is in public main's history. */
  verifyPushed(input: { accountId: string; codeRepo: string; branch: string; headSha: string; tipSha: string; ghRepoId?: number }): Promise<boolean>;
  /** D#845 ON-27c2: the one open pull request for exactly `headSha` on `branch` in `codeRepo` itself against `main`, or null. Absent from an older port: a twin publish cannot be checked, and stays where it is. */
  findOpenPullRequest?(input: { accountId: string; codeRepo: string; branch: string; headSha: string; ghRepoId?: number }): Promise<{ number: number; url: string } | null>;
  /** D#845 ON-27d3: the distinct logins of the authors of the public commits from `base` (exclusive) to `head`, or null when GitHub has no such comparison. Absent from an older port: the sync pull request lists none. */
  commitAuthors?(input: { accountId: string; codeRepo: string; base: string; head: string }): Promise<string[] | null>;
  /** A branch head on the public repository (a token minted and revoked per read), or null when the branch does not exist. Absent from an older port: a conflict round then cannot be judged and its republish is refused. */
  branchHead?(input: { accountId: string; codeRepo: string; branch: string }): Promise<string | null>;
  /** F6 (CWE-706): the GitHub id the public repository's name reaches now, or null when it reaches none. Absent from an older port: the id is then checked only where a token is minted. */
  repoIdentity?(input: { accountId: string; codeRepo: string }): Promise<number | null>;
  /** F3 (CWE-200): the names of the files the public commit `head` changes against `base` (a renamed file's old name too); `truncated` when GitHub's limit may have hidden some; null when there is no such comparison. Absent from an older port: a pushed publish cannot be checked, and stays where it is. */
  changedPaths?(input: { accountId: string; codeRepo: string; base: string; head: string; ghRepoId?: number }): Promise<{ paths: string[]; truncated: boolean } | null>;
  /** F3: deletes a `fx/publish-` branch while its head is still `headSha` (`gone` when it is not there, `moved` when another commit is on it, which is left). Absent from an older port: nothing is deleted. */
  deleteBranchAt?(input: { accountId: string; codeRepo: string; branch: string; headSha: string; ghRepoId?: number }): Promise<"deleted" | "gone" | "moved">;
  /** The pull request's address if it is OPEN with head ref `branch` in `codeRepo` itself, base `main` and an address in `codeRepo`; otherwise null. */
  verifyPullRequest(input: { accountId: string; codeRepo: string; branch: string; number: number }): Promise<{ url: string } | null>;
  /** D#6 ONE-CI-PER-ITEM: `ci:full` on a pull request the runner just opened (listed repositories only; best-effort, never throws). Absent from an older port: nothing is labelled. */
  ensureFullCiLabel?(input: { accountId: string; codeRepo: string; number: number }): Promise<unknown>;
  /** Revokes a token this side minted and could not hand out. True when it is gone (revoked, or already invalid); never throws. */
  revokeToken(token: string): Promise<boolean>;
  /**
   * D#6 PUBLIC-MERGE PR2b: a fresh, never-cached credential for one merge order on `codeRepo` alone: `read` (contents read) for the content check, `write`
   * (contents and pull requests write) for the one go. Absent from an older port: the merge-order routes then answer 503 `not_configured`.
   */
  mintMergeToken?(codeRepo: string, accountId: string, kind: "read" | "write"): Promise<{ token: string; expiresAt: Date }>;
  /**
   * The public pull request of a run the cloud's scope check refused: closed, with one plain comment (a token minted and revoked per call). `not_open` when it was not open. A throw whose `transient`
   * is true makes `done` answer 503 so the runner asks again; any other throw is logged and the verdict is recorded anyway. Absent from an older port: nothing is closed.
   */
  closeRefusedPullRequest?(input: { accountId: string; codeRepo: string; number: number; branch: string; comment: string; ghRepoId?: number }): Promise<{ result: "closed"; commented: boolean } | { result: "not_open" } | { result: "not_ours" }>;
}

/** D#519 MQ4-e2-b: the runner's verdict on a refused merge call, as the store keeps it on the order it ends (packages/worker `PlaneMergeConflict`, which this package cannot import). */
export interface PlaneMergeConflictRecord {
  verdict: "conflict_platform" | "conflict_foreign";
  baseSha: string;
  baseRef: string;
  files: readonly string[];
}

/**
 * D#6 PUBLIC-MERGE PR2b: the part of a merge order the routes read (the shape of packages/worker `PlaneMergeOrder`, which this package cannot import).
 * Every value here is the cloud's own row; nothing a runner sent is ever copied into it.
 */
export interface PlaneMergeOrderFacts {
  id: string;
  workItemId: string;
  planePushId: string;
  repoId: string;
  codeRepo: string;
  prNumber: number;
  expectedPublicHead: string;
  reviewedHead: string;
  pairingDigest: string;
  state: string;
  leaseGeneration: number;
  writeTokenIssuedAt: Date | null;
  outcomeCode: string | null;
  /** D#483 S5-j2c1: the verdict the runner attested with the go; `none` frees the lease when the order ends enqueued, anything else (or null) holds it. */
  orderedVerdict?: string | null;
}
export interface PlaneMergeLease {
  accountId: string;
  runnerId: string;
  orderId: string;
  leaseGeneration: number;
  /** D#483 S5-j2c1: the runner's attested migration-order verdict, stored with the go. */
  orderedVerdict?: string;
}
/** The order store (packages/worker `RunnerPlaneMergeStore`), as the routes use it. */
export interface PlaneMergeStorePort {
  claimNext(input: { accountId: string; runnerId: string }): Promise<{ kind: "claimed"; order: PlaneMergeOrderFacts; facts: { publicBranch: string; privateOwner: string; privateName: string; overlayGlobs: string[] } } | { kind: "none" }>;
  grantReadToken(lease: PlaneMergeLease): Promise<{ kind: "granted"; order: PlaneMergeOrderFacts } | { kind: "already_issued" } | { kind: "fenced"; reason: string }>;
  fence(lease: PlaneMergeLease): Promise<{ kind: "ok"; order: PlaneMergeOrderFacts } | { kind: "fenced"; reason: string }>;
  authorize(lease: PlaneMergeLease): Promise<{ kind: "authorized"; order: PlaneMergeOrderFacts } | { kind: "already_issued" } | { kind: "fenced"; reason: string }>;
  finish(input: { accountId: string; orderId: string; to: string; code: string; actor: { by: "runner"; runnerId: string; leaseGeneration: number } | { by: "cloud" }; conflict?: PlaneMergeConflictRecord }): Promise<{ kind: "finished"; order: PlaneMergeOrderFacts } | { kind: "fenced"; reason: string } | { kind: "not_allowed"; from: string } | { kind: "not_found" }>;
  /** One order by id, whatever its state (a late report for an order that is already over looks it up); null when there is none. */
  getById(input: { accountId: string; orderId: string }): Promise<PlaneMergeOrderFacts | null>;
  /** The runner's trust, read now (not revoked, registered by a current owner or admin, in scope of the repository, not paused or draining, listing the capability). */
  runnerTrusted(input: { accountId: string; runnerId: string; repoId: string }): Promise<boolean>;
  /** D#694 B7-1: whether the runner's latest hello listed the capability (the recorded set, read now). */
  runnerHasCapability(input: { accountId: string; runnerId: string; capability: string }): Promise<boolean>;
}
/** What the go phase concluded, from the whole gate run again on fresh reads. */
/** `go` carries the code repository's merge mode as the cloud read it (D#694 B7-1); the verify reply sends it only to a runner that listed `plane_merge_queue_v1`. */
export type PlaneMergeGoResult = { kind: "go"; mergeMode: "queue" | "direct" } | { kind: "blocked"; reasons: string[] } | { kind: "head_moved" } | { kind: "pr_not_open" } | { kind: "refused"; reason: string };
/** The cloud's own read of the public pull request through its fenced client (paths and states only). */
export interface PublicPullFacts {
  open: boolean;
  merged: boolean;
  headSha: string;
}
/** D#694 B7-1: the public pull request and its merge-queue entry (null when it is not queued), read through the fenced client. */
export interface PublicQueueFacts extends PublicPullFacts {
  entryId: string | null;
}
/**
 * D#6 PUBLIC-MERGE PR2b: everything the three merge-order routes need beyond the signature check, supplied by apps/web (the gate, the fenced GitHub client and the
 * item records live in packages this one cannot import). `goPhase` runs the whole merge gate again from fresh reads with the runner's attestation; the gate
 * calls `delegate` at its single merge call site, and only if every condition is met.
 */
export interface PlaneMergePort {
  store: PlaneMergeStorePort;
  goPhase(input: {
    accountId: string;
    order: PlaneMergeOrderFacts;
    attestation: { reviewedHead: string; publicHead: string; same: boolean; incomplete: boolean; paths: readonly string[]; ordered?: PlaneMergeOrderedFact; orderedCapable?: boolean };
    /** The runner listed `plane_merge_queue_v1`: only such a runner is given a queue repository's order (D#694 B7-1). */
    queueCapable: boolean;
    delegate: () => Promise<{ delegated: true } | { delegated: false; reason: string }>;
  }): Promise<PlaneMergeGoResult>;
  /** D#483 S5-j2c1: the repository's ordered-resource configuration for a runner that listed `ordered_facts_v1` (only what `readOrderedConfig` accepted). Absent from an older port: no key is sent. */
  orderedConfig?(input: { accountId: string; repoId: string }): Promise<PlaneMergeOrderedConfig>;
  /** The public pull request, read through the fenced client. Throws when GitHub cannot be asked. */
  readPublicPull(input: { accountId: string; order: PlaneMergeOrderFacts }): Promise<PublicPullFacts>;
  /** The public pull request with its queue entry, for a runner's `enqueued` report. Throws when GitHub cannot be asked. */
  readPublicQueue(input: { accountId: string; order: PlaneMergeOrderFacts }): Promise<PublicQueueFacts>;
  /** A verified enqueue: the item's `merge_enqueued` fact, with the public pull request's number, head and entry id (the same row the webhook writes). */
  recordEnqueued(input: { accountId: string; order: PlaneMergeOrderFacts; entryId: string }): Promise<void>;
  /** A verified merge: recorded as the gate's merge, the item's pull-request state reconciled, and the private copy closed (best effort). */
  recordMerged(input: { accountId: string; order: PlaneMergeOrderFacts }): Promise<{ privateCopy: "closed" | "left" | "failed" }>;
}

export type FailRunnerLeases = (input: { accountId: string; runnerId: string; reason: "runner_revoked" }) => Promise<{ runIds: string[]; complete: boolean }>;

/**
 * What the lease routes ask of the worker, as plain data (the shapes of packages/worker `RunnerClaimFacade`, which this
 * package cannot import: the worker depends on it). `accountId` and `runnerId` are always the verified runner's.
 */
export interface RunnerLeaseOps {
  claimRunnerRun(input: { accountId: string; runnerId: string; /** D#893: false hands out only runs of an engine kind (a survey); the route always says. */ pipelineRuns: boolean; capacity?: ClaimCapacity }): Promise<
    { kind: "claimed"; signedJob: SignedJob; runId: string; leaseGeneration: number } | { kind: "idle"; retryAfter: number }
  >;
  heartbeatRunnerRun(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<
    { verdict: "ok"; leaseExpiresAt: Date } | { verdict: string; reason: StopReason }
  >;
  ingestRunnerEvents(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number; events: readonly LocalOnlyEvent[] }): Promise<
    | { outcome: "accepted"; stored: number; duplicates: number; leaseExpiresAt: Date; /** Why the batch ended the run, when it did (D#6 C43-6 reads `usage_limit`). Absent from an older worker. */ ended?: string | null }
    | { outcome: "seq_order" }
    | { outcome: "seq_not_increasing"; lastAcceptedSeq: number }
    | { outcome: "fenced"; reason: StopReason }
  >;
  /** `done`, first half: the fence, with the lease extended. `proceed`, a stop, or the verdict this runner's earlier `done` stored. */
  beginRunnerDone(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<
    { kind: "proceed" } | { kind: "fenced"; reason: StopReason } | { kind: "replay"; verdict: RunnerDoneStored }
  >;
  /**
   * `git-ticket`, first half (D#6 R5a-2b, C27 section 1.1): the fence WITHOUT extending the lease, then the run's own facts. A stop, or the
   * role, runtime, own execution mode, dispatch repository and signed job the route decides on.
   */
  gitTicketContext(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<
    | { kind: "fenced"; reason: StopReason }
    | { kind: "context"; role: string; runtime: string; executionMode: string; repo: { id: string; owner: string; name: string } | null; job: Job | null; boundBranch?: string | null }
  >;
  /** `git-ticket`, second half: the signed ticket, or null while the signing key or the forward host is not configured (the route then answers 503). */
  signGitTicket(input: { issuer: string; runnerId: string; accountId: string; runId: string; leaseGeneration: number; repo: { id: string; owner: string; name: string }; ref: string }): Promise<{ ticket: string; expiresAt: Date; proxyOrigin: string } | null>;
  /**
   * D#598 P1f-2: the public-push token and report routes (see packages/worker `RunnerPlanePushFacade`, which this package cannot import). Absent from an
   * older worker: the routes then answer 503 `not_configured`.
   */
  planePushGrant?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number; /** D#598 P1g-3a-3: the runner asks to publish the branch tip (a fix round that added no commit). */ atTip?: true }): Promise<
    | { kind: "fenced"; reason: StopReason }
    | { kind: "not_paired" }
    | { kind: "pairing_changed" }
    | { kind: "already_issued" }
    | { kind: "public_unavailable" }
    | { kind: "attempts_exhausted" }
    | { kind: "refused"; code: string }
    | { kind: "granted"; attemptId: string; id: string; codeRepo: string; branch: string; itemTitle: string; prFooter: string | null; issueNumber: number | null; child: boolean; updateOf: string | null; /** True when the run is a merge-conflict round of the item (its end is judged against the public main tip). */ conflictRound?: boolean }
  >;
  /** D#598 P1f-2b: the repository's live pairing, only while its digest equals the build-start stamp. Read-only; the hook calls it twice. */
  planePushPairing?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<
    | { kind: "fenced"; reason: StopReason }
    | { kind: "not_paired" }
    | { kind: "pairing_changed" }
    | { kind: "pairing"; codeRepo: string; overlayGlobs: string[]; identifierRulesPath: string | null; planDataRulesPath: string | null; pairingDigest: string }
  >;
  planePushSettleGrant?(
    input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number; attemptId: string } & ({ issued: true } | { issued: false; code: string }),
  ): Promise<boolean | { kind: "refused"; code: string }>;
  planePushReportContext?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<
    | { kind: "fenced"; reason: StopReason }
    | { kind: "not_paired" }
    | { kind: "context"; plane: { id: string; codeRepo: string; branch: string; state: string; pairingDigest: string }; attempt: { id: string; tokenIssued: boolean; finished: boolean; outcome: string | null; /** Set only when this evaluation may check the attempt's refused report against GitHub again; the worker has already counted it. */ reverify?: { check: "head_unconfirmed" | "pr_unconfirmed"; headSha: string; tipSha: string; prNumber?: number } } | null; /** Set for a conflict round: the public main tip the cloud recorded at its grant (null when none was recorded). */ conflictRound?: { tip: string | null } }
  >;
  planePushRecordReport?(input: {
    accountId: string;
    runnerId: string;
    runId: string;
    leaseGeneration: number;
    planePushId: string;
    outcome: {
      state: "scanning" | "pushed" | "pr_opened" | "refused" | "pushed_pr_not_opened" | "no_public_change" | "updated";
      code?: string;
      refusals?: ReadonlyArray<{ kind: string; place: string; rule_key: string }>;
      headSha?: string;
      tipSha?: string;
      prNumber?: number;
      prUrl?: string;
    } | null;
    terminal: boolean;
    label: string;
    tokenRevoked?: boolean;
    /** Stored on the attempt when this report ends it as `report_mismatch` (head_unconfirmed / pr_unconfirmed only). */
    refused?: { check: "head_unconfirmed" | "pr_unconfirmed"; headSha: string; tipSha: string; prNumber?: number };
    /** The outcome re-checks this attempt's own refused report: recorded only while the attempt, the row and the shas still match. */
    reverify?: boolean;
  }): Promise<{ kind: "fenced"; reason: StopReason } | { kind: "not_paired" } | { kind: "recorded"; recorded: boolean }>;
  /**
   * D#601 MEM-6: the proposals a person said yes to at a terminal, after a run of this runner ended (packages/worker `ingestRunnerMemoryProposals`, which this package cannot import).
   * Counts only. `run_not_yours`: no such run of this runner and account. `run_not_finished`: the run has not ended succeeded or failed. `capability_missing`: the runner's latest hello did not list `mem_proposal_v1`.
   * Absent from an older worker: the route then answers 503 `not_configured`.
   */
  memoryProposals?(input: { accountId: string; runnerId: string; runId: string; proposals: ReadonlyArray<{ scope: string; kind: string; body: string }> }): Promise<
    { kind: "run_not_yours" | "run_not_finished" | "capability_missing" } | { kind: "ingested" | "already_ingested"; stored: number; refused: number }
  >;
  /**
   * D#601 memory sync: the files a runner found in the memory directory of its placed project (packages/worker `createRunnerMemorySyncFacade`, which this package cannot import). The account and runner are the verified signature's;
   * the repository is the one placed on that runner, read from the cloud's own rows. Per-file results and counts only, never a byte of text. `rate_limited`: the project already stored today's allowance of cards.
   * Absent from an older worker: the route then answers 503 `not_configured`.
   */
  memorySync?(input: { accountId: string; runnerId: string; files: ReadonlyArray<{ name: string; sha256: string; kind: MemorySyncFile["kind"]; body: string; why: string | null }>; tooLarge?: readonly string[]; gone?: readonly string[]; deletedLocally?: readonly string[] }): Promise<
    | { kind: "ingested"; stored: number; alreadyKnown: number; refused: number; files: Array<{ name: string; result: MemorySyncReply["files"][number]["result"]; id?: string }> }
    | { kind: "rate_limited"; retryAfter: number }
  >;
  /** D#601 memory sync: the approved memories of the project placed on this runner, and the ids of that repository's memories that are no longer approved. Two empty lists when nothing is placed or the repository cannot be named. */
  memorySyncDown?(input: { accountId: string; runnerId: string }): Promise<{ memories: MemorySyncDownReply["memories"]; notApproved: string[] }>;
  /**
   * D#473 FA-10b2: publish an app folder of a connected repository at an exact commit as a pending version (packages/worker `publishAppFromRunner`, which this package cannot import).
   * The account and runner are the verified signature's. `refused` carries a named code and no file content. Absent from an older worker: the route then answers 503 `not_configured`.
   */
  /** True when the worker can read repositories to publish from; checked before the budget is spent. Absent: assumed ready. */
  appPublishReady?(): Promise<boolean>;
  appPublish?(input: { accountId: string; runnerId: string; repoId: string; commitSha: string; appPath: string }): Promise<
    { kind: "published"; appId: string; versionId: string; created: boolean; versionHash: string } | { kind: "refused"; code: string }
  >;
  /**
   * D#599 HO-2b: `done` from a run that has a live handoff finishes the handoff instead of judging the run: the parent ends handed off (it
   * has no result of its own) and the new run is made on the other side. `none` means no handoff was live and the ordinary `done` goes on;
   * `retry` means GitHub could not be asked and nothing was written. Absent from an older worker.
   */
  completeHandoffOnDone?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number }): Promise<{ kind: "completed" } | { kind: "none" } | { kind: "retry" } | { kind: "fenced"; reason: StopReason }>;
  /**
   * D#6 CHECKFIX-SUCCESS-AS-FAILED: BEFORE `done` closes the private pull request of a run its scope check refused, records that refusal on the run (so the webhook leaves the item at In
   * progress), under the fence, and answers the run's public pull request when the platform opened one and no person took the branch over. Absent from an older worker: the pull request is
   * closed without the record, as before.
   */
  noteScopeRefusal?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number; refusal: ScopeRefusal }): Promise<{ kind: "fenced"; reason: StopReason } | { kind: "noted"; publicPr: { codeRepo: string; number: number; branch: string } | null; publicSkipped?: "pairing_changed" }>;
  /**
   * D#6 SCOPE-REFUSAL-FOLLOWUPS: the same record-then-answer step for a close the cloud makes for another cause than the scope check (a pull request whose files it could not read, closed unjudged):
   * records `run.cloud_pr_closed` under the fence and answers the run's public pull request. Absent from an older worker: the pull request is closed without the record, as before.
   */
  noteCloudClose?(input: { accountId: string; runnerId: string; runId: string; leaseGeneration: number; close: CloudClose }): Promise<{ kind: "fenced"; reason: StopReason } | { kind: "noted"; publicPr: { codeRepo: string; number: number; branch: string } | null; publicSkipped?: "pairing_changed" }>;
  /** `done`, second half: records the cloud's verdict under the fence, in one transaction. */
  finishRunnerDone(input: {
    accountId: string;
    runnerId: string;
    runId: string;
    leaseGeneration: number;
    verdict: RunnerDoneStored;
    sessionId?: string;
    agentOutput?: Record<string, unknown>;
    /** The runner's context ledger (D#600 CX-1b), already schema-checked; absent from an older runner. */
    contextLedger?: ContextLedgerBody;
    /** D#6 R-CHK-3: the check result, passed on only when the run's own signed job carried a check; recorded with the verdict. */
    check?: DoneCheck;
    /** D#6: the commit the check answers for (confirmed here, or null) and the digest of the command the signed job asked for. */
    checkedOn?: { headSha: string | null; commandSha256: string };
    /**
     * D#845 ON-10a: set exactly on a survey run's `done`, from the run's own role. `draft` is the cloud-parsed answer (already redacted); `failed` is why there is none. The worker writes the draft (or the failure) in the
     * same transaction as the verdict, and stores only `{draft_id}` or `{code}` as the run's envelope, never `agentOutput`.
     */
    survey?: { draft: { prd_md: string; roadmap: ReadonlyArray<Record<string, unknown>> } } | { failed: Extract<SurveyFailureReason, "no_output" | "output_invalid" | "output_too_large"> };
  }): Promise<{ kind: "recorded"; verdict: RunnerDoneStored } | { kind: "fenced"; reason: StopReason } | { kind: "replay"; verdict: RunnerDoneStored }>;
}

/** What a finished-by-`done` run stored (the shape of packages/worker `RunnerDoneVerdict`, which this package cannot import). */
export interface RunnerDoneStored {
  outcome: "succeeded" | "failed";
  failureReason: "no_commit" | "scope_unknown" | "scope_violation" | "pr_rejected" | "internal_error" | "taken_over" | "check_failed" | "check_not_run" | "survey_output_invalid" | null;
  prNumber: number | null;
  /** The run branch the verdict was judged on (`fx/<run>-g<generation>` for a fresh run, a continuation's own branch otherwise); set exactly when `prNumber` is (C25 section 1.2). */
  branch?: string;
  /** D#598 P1f-5c: the run branch's head as the cloud read it from GitHub when it judged the run (never from the runner). Set with `prNumber`; the branch cleanup deletes the branch only while its head is still this commit. */
  headOid?: string;
  prHttpStatus?: number;
  /** Why a `scope_unknown` ended the run, where that matters to the words shown: a renamed file, or a change type GitHub reported that the port does not know. */
  detail?: "renamed" | "unknown_change_type" | "no_file_list" | "no_file_change" | "no_branch";
}

/** The leases object, or 503 when the worker is not configured. */
export function requireLeases(deps: RunnerCloudDeps): RunnerLeaseOps {
  if (!deps.leases) throw new RunnerHttpError(503, "not_configured", "the runner API has no worker configured");
  return deps.leases;
}

/** A refusal the worker made on purpose (42501: the runner is gone or revoked) is the same 401 as any unverified request. */
export async function asRunner<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (pgCode(error) === "42501") throw new RunnerHttpError(401, "unauthorized", "the request is not signed by a registered runner");
    throw error;
  }
}

/** The body as JSON, or 400. */
export function parseJsonBody(req: RunnerHttpRequest): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body));
  } catch {
    throw new RunnerHttpError(400, "invalid_json", "the body is not valid JSON");
  }
}

/** Parses `value` with a strict message schema, or throws 400. The schema's own error text is never echoed. */
export function parseMessage<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
  return result.data;
}

/** The signed-in user a session route acts for. Always taken from the verified session, never from the request. */
export interface SessionPrincipal {
  accountId: string;
  userId: string;
  /** D#6: set when the caller is a verification run, not the person: it has its own rate buckets and sees no personal data. */
  verifyRunId?: string;
}

/** The Postgres error code of a thrown error, if it has one. */
export const pgCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
