import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RateLimitedError } from "../errors.js";
import { PgRateLimitStore, type RateLimitStore, type SessionWindowSeconds } from "./store.js";

/** One cap: at most `limit` calls inside a fixed window of `seconds`. */
export interface SessionWindow {
  limit: number;
  seconds: SessionWindowSeconds;
}

/**
 * What a route declares for signed-in (session) callers. `name` keeps the route's buckets apart
 * from every other route's (routes that reach the same outside service share one name, so
 * they share one budget). `account` is counted per account, `user` per user inside the account.
 * Windows are checked shortest first, the user before the account where they are as long, and checking stops at the first refusal, so a refused
 * call never burns a longer window's budget, nor the account's for what one user was refused.
 */
export interface SessionLimit {
  name: string;
  account: readonly SessionWindow[];
  user?: readonly SessionWindow[];
  /** The words of the 429 when this rule refuses (fixed text; the argument is the seconds until the budget resets). Absent: the default words. */
  refusedMessage?: (retryAfterSeconds: number) => string;
}

/**
 * Every session write that has no rule of its own. A person clicking cannot reach it; a script
 * holding a session cookie can, and each call writes. Reads and streams have their own limits.
 */
export const DEFAULT_SESSION_WRITE_LIMIT: SessionLimit = {
  name: "write",
  account: [{ limit: 120, seconds: 60 }],
  user: [{ limit: 60, seconds: 60 }],
};

/** The rule a SESSION caller of a route is held to: its own, else the default for a write, else none (a plain read). */
export function sessionLimitFor(route: { method: string; sessionLimit?: SessionLimit }): SessionLimit | undefined {
  if (route.sessionLimit) return route.sessionLimit;
  return route.method === "GET" || route.method === "HEAD" ? undefined : DEFAULT_SESSION_WRITE_LIMIT;
}

export interface SessionSubject {
  accountId: string;
  userId: string;
}

/**
 * What a session call is charged to. A verification run (D#6) has its own buckets, account and user alike, so a check never spends
 * what the person it signs in as, or anyone else on the account, draws from.
 */
export function sessionCharge(subject: SessionSubject, verifyRunId: string | undefined, rule: SessionLimit): [SessionSubject, SessionLimit] {
  if (verifyRunId === undefined) return [{ accountId: subject.accountId, userId: subject.userId }, rule];
  return [{ accountId: subject.accountId, userId: verifyRunId }, { ...rule, name: `verify-${rule.name}` }];
}

/**
 * Charges the caller's account (and user) buckets for `rule`. Throws `RateLimitedError` with the
 * refusing bucket's seconds-to-reset once a bucket is over its cap. The counters are written in a
 * tenant transaction that commits before the throw, so a refused call still counts. A store
 * failure is never caught here: it propagates and the request fails (500) rather than being served
 * unlimited, the same fail-closed rule the token limits keep.
 */
export async function enforceSessionRateLimits(
  store: RateLimitStore,
  pool: Pool,
  subject: SessionSubject,
  rule: SessionLimit,
): Promise<void> {
  const refusedFor = await withTenant(pool, subject.accountId, subject.userId, async (client) => {
    const account = rule.account.map((window) => ({ key: `session:${subject.accountId}:${rule.name}:w${window.seconds}`, window }));
    const user = (rule.user ?? []).map((window) => ({ key: `session-user:${subject.accountId}:${subject.userId}:${rule.name}:w${window.seconds}`, window }));
    // The sort is stable, so between two windows of the same length the user is counted first: a call refused to one person never counts against everyone on the account.
    const checks: Array<{ key: string; window: SessionWindow }> = [...user, ...account].sort((a, b) => a.window.seconds - b.window.seconds);
    for (const { key, window } of checks) {
      const decision = await store.checkAndIncrement(key, window.limit, client, window.seconds);
      if (!decision.allowed) return decision.retryAfterSeconds;
    }
    return null;
  });
  if (refusedFor !== null) {
    throw rule.refusedMessage ? new RateLimitedError(refusedFor, rule.refusedMessage(refusedFor)) : new RateLimitedError(refusedFor);
  }
}

const TEN_PER_MINUTE: readonly SessionWindow[] = [{ limit: 10, seconds: 60 }];

/**
 * The rules routes name for themselves. A route that calls an outside service (a model provider,
 * GitHub, Stripe, a customer's webhook URL) or starts compute gets its own; the rest take
 * `DEFAULT_SESSION_WRITE_LIMIT`.
 */
export const SESSION_LIMITS = {
  /**
   * Opening an event stream (charged by the stream routes, not the dispatcher). Ten tabs loaded and reloaded twice in a minute, each with a run's output
   * and a live team view, is about 90 opens, so 120 a minute per user never meets a person; it stops a script that opens and closes without pause.
   * An open refused to one person counts for nobody else, so one person adds at most 120 to the account's 600.
   */
  eventStreamOpen: { name: "event-stream-open", account: [{ limit: 600, seconds: 60 }], user: [{ limit: 120, seconds: 60 }] },
  /** PH-3.13 H6b: disconnect-all removes every stored provider key of the account: 3 an hour per account (D#454 section 3). */
  /** PH-3.13 H6c: a deletion request starts a 14-day window and removes the keys: 5 an hour per account (D#454 section 3). */
  accountDelete: { name: "account-delete", account: [{ limit: 5, seconds: 3600 }] },
  accountDisconnectAll: { name: "account-disconnect-all", account: [{ limit: 3, seconds: 3600 }] },
  /** Visual QA live probe (labs): one real, billed gateway call on the account's own key. Three an hour per account, nothing finer. */
  visualQaProbe: { name: "visual-qa-probe", account: [{ limit: 3, seconds: 3600 }] },
  /** Desktop wallpapers (D#955): one real, billed gateway call on the account's own key. Ten an hour per account (every request counts, refused or not). */
  wallpaperGenerate: {
    name: "wallpaper-generate",
    account: [{ limit: 10, seconds: 3600 }],
    refusedMessage: (s: number) => `You have reached the wallpaper limit for now. Try again in ${Math.max(1, Math.ceil(s / 60))} minutes.`,
  },
  /** Saving or testing a model key calls the provider's key-check endpoint on every call: one per 10 s, 30 an hour, per account. */
  modelKeyPut: { name: "model-key-put", account: [{ limit: 1, seconds: 10 }, { limit: 30, seconds: 3600 }] },
  modelKeyTest: { name: "model-key-test", account: [{ limit: 1, seconds: 10 }, { limit: 30, seconds: 3600 }] },
  /** Connecting or replacing a Vercel token calls Vercel to check it each time: same budget as a model key. */
  vercelTokenPut: { name: "vercel-token-put", account: [{ limit: 1, seconds: 10 }, { limit: 30, seconds: 3600 }] },
  /** A quote opens the stored token and reads Hetzner twice; a dialog re-quotes when the size changes. */
  machineServerQuote: { name: "machine-server-quote", account: [{ limit: 20, seconds: 60 }, { limit: 300, seconds: 3600 }] },
  /** A create costs real money: one per 10 s and 20 an hour per account, however many keys. */
  machineServerCreate: { name: "machine-server-create", account: [{ limit: 1, seconds: 10 }, { limit: 20, seconds: 3600 }] },
  /** A delete calls Hetzner and revokes a runner: a few a minute is plenty for a person. */
  machineServerDelete: { name: "machine-server-delete", account: [{ limit: 5, seconds: 60 }, { limit: 60, seconds: 3600 }] },
  /** A reboot interrupts a running machine: a few a minute is plenty for a person. */
  machineServerReboot: { name: "machine-server-reboot", account: [{ limit: 3, seconds: 60 }, { limit: 30, seconds: 3600 }] },
  /** MC-6a1: a stop, its retry and its cancel start queued compute and move a billed machine; a few a minute is plenty for a person. */
  machineServerPark: { name: "machine-server-park", account: [{ limit: 5, seconds: 60 }, { limit: 60, seconds: 3600 }] },
  /** D#473 FA-03c: an owner's app writes (install, uninstall, delete) are rare, deliberate clicks; 30 a minute and 300 an hour per account only stops a loop. The bridge has its own per-install limits. */
  appOwner: { name: "app-owner", account: [{ limit: 30, seconds: 60 }, { limit: 300, seconds: 3600 }] },
  /** Keeping an orphan calls nothing outside; the limit only stops a loop. */
  machineServerAddressRetry: { name: "machine-server-address-retry", account: [{ limit: 10, seconds: 60 }, { limit: 30, seconds: 3600 }] },
  machineServerKeep: {name: "machine-server-keep", account: [{ limit: 10, seconds: 60 }, { limit: 120, seconds: 3600 }] },
  /** D#587: adding or deleting an SSH key opens the stored token and calls Hetzner once or twice; a few a minute is plenty for a person. */
  machineSshKeyWrite: { name: "machine-ssh-key-write", account: [{ limit: 5, seconds: 60 }, { limit: 60, seconds: 3600 }] },
  /** Listing keys opens the stored token and reads Hetzner: the dialog lists on open. */
  machineSshKeyRead: { name: "machine-ssh-key-read", account: [{ limit: 20, seconds: 60 }, { limit: 300, seconds: 3600 }] },
  /** Connecting a Hetzner token calls Hetzner three times (a read, a probe key made and deleted, a server list): same budget as a model key. */
  machineCredentialPut: { name: "machine-credential-put", account: [{ limit: 1, seconds: 10 }, { limit: 30, seconds: 3600 }] },
  /** D#893 G8: one preflight is three GitHub reads and a short-lived token for one repo; it runs on a click and on Check again, so a few a minute is plenty for a person. */
  repoPreflight: { name: "repo-preflight", account: [{ limit: 10, seconds: 60 }, { limit: 120, seconds: 3600 }] },
  /** Building a GitHub install link, and minting a repo-create link (which also has its own hour and day count). */
  githubInstallUrl: { name: "github-install-url", account: TEN_PER_MINUTE },
  githubCreateIntent: { name: "github-create-intent", account: TEN_PER_MINUTE },
  /** Resync lists every repository of the account's installations from GitHub: a few a minute is plenty for a person. */
  githubResync: { name: "github-resync", account: [{ limit: 3, seconds: 60 }, { limit: 30, seconds: 3600 }] },
  /**
   * PH-4.7-F3: the signals and accept routes are called for every question the interview shows (answer, skip, back, edit, resume), and almost all of those are served from the session cache,
   * so these are only a ceiling against a script: 60 a minute per user (the default write rate) and 1,200 an hour per account. What costs GitHub reads is `interviewSignalsRead` below.
   */
  interviewSignals: { name: "interview-signals", account: [{ limit: 1200, seconds: 3600 }], user: [{ limit: 60, seconds: 60 }] },
  interviewSignalsAccept: { name: "interview-signals-accept", account: [{ limit: 1200, seconds: 3600 }], user: [{ limit: 60, seconds: 60 }] },
  /**
   * PH-4.7-F3: charged once per cache MISS, where the read-only GitHub client is opened (up to 7 reads: languages, root listing, 4 manifests, README). A person needs one miss per
   * question set per minute, so 6 a minute per user is room for retries; 20 a minute and 200 an hour per account cap one account at about 1,400 reads an hour of a 5,000 an hour installation budget.
   */
  interviewSignalsRead: { name: "interview-signals-read", account: [{ limit: 20, seconds: 60 }, { limit: 200, seconds: 3600 }], user: [{ limit: 6, seconds: 60 }] },
  /**
   * PH-4.10ab (PH-4.9 F1): the session GETs that read GitHub on every call. Twin issues is one call per request, so it takes the interview-read shape: 6 a minute per user,
   * 20 a minute and 200 an hour per account (about 200 of the installation's 5,000 an hour). The install summary makes two, so the same shape. Receipts makes one read per revert pull
   * request listed and is a page a person leaves open, so it is looser: 30 a minute per user, 60 a minute and 600 an hour per account.
   */
  twinIssuesRead: { name: "twin-issues-read", account: [{ limit: 20, seconds: 60 }, { limit: 200, seconds: 3600 }], user: [{ limit: 6, seconds: 60 }] },
  setupInstallSummaryRead: { name: "setup-install-summary-read", account: [{ limit: 20, seconds: 60 }, { limit: 200, seconds: 3600 }], user: [{ limit: 6, seconds: 60 }] },
  workItemReceiptsRead: { name: "work-item-receipts-read", account: [{ limit: 60, seconds: 60 }, { limit: 600, seconds: 3600 }], user: [{ limit: 30, seconds: 60 }] },
  /**
   * PH-4.10ab (PH-4.9 F1): the setup and engine session POSTs that read GitHub or queue runner work before any single-flight check (survey start and retry, install merge and retry, engine
   * start and update). A person starts one a few times a day: 6 a minute per user, 20 a minute and 120 an hour per account. Every other runner or setup session write takes the default write limit.
   */
  setupHostWrite: { name: "setup-host-write", account: [{ limit: 20, seconds: 60 }, { limit: 120, seconds: 3600 }], user: [{ limit: 6, seconds: 60 }] },
  /** Every route that makes a Stripe portal, checkout or cancel call shares one budget. */
  stripe: { name: "stripe", account: TEN_PER_MINUTE },
  /** Sends a real HTTP request to the customer's webhook URL. */
  webhookTest: { name: "webhook-test", account: TEN_PER_MINUTE },
  /** Queues a new run (compute); a run is also allowed only one retry. */
  runRetry: { name: "run-retry", account: TEN_PER_MINUTE },
  /** Moving a running run asks GitHub for the repository's visibility and reserves spend; cancelling it is the same budget. */
  runHandoff: { name: "run-handoff", account: TEN_PER_MINUTE },
  /** The GitHub App install return and the repo-create return both call GitHub on each visit. */
  githubReturn: { name: "github-return", account: TEN_PER_MINUTE },
  /** Starting a plan import reads a repository through the code host (up to 400 requests): 20 an hour per account. The database holds the per-repository 6 an hour. */
  planImport: { name: "plan-import", account: [{ limit: 20, seconds: 3600 }] },
  /** The pairing routes ask GitHub about a public repo on each call (the install state, and for the picker up to 30 repos): 60 a minute per account. */
  pairingGithub: { name: "pairing-github", account: [{ limit: 60, seconds: 60 }] },
  /** The picker asks GitHub about up to 30 repos per call: 6 a minute per account. */
  pairingPicker: { name: "pairing-picker", account: [{ limit: 6, seconds: 60 }] },
  /** The runner project picker asks GitHub about every repo of the account (up to 8 at once) under the App JWT on each read: 6 a minute and 60 an hour per account. */
  runnerRepoPicker: { name: "runner-repo-picker", account: [{ limit: 6, seconds: 60 }, { limit: 60, seconds: 3600 }] },
  /** Saving or removing a context rule, and writing the context budget, may read the repository's tree from the code host to measure pins: 60 a minute per account. */
  contextRuleWrite: { name: "context-rule-write", account: [{ limit: 60, seconds: 60 }] },
  /** A signed-in browser's error report to `POST /api/rum`: 30 a minute per account (the report is a log line and one coalesced upsert). */
  rumClientError: { name: "rum-client-error", account: [{ limit: 30, seconds: 60 }] },
  /** Redeeming an invitation token: a guessing path, so capped per user as well as per account. */
  invitationAccept: { name: "invitation-accept", account: TEN_PER_MINUTE, user: TEN_PER_MINUTE },
  /** D#31 API-3a follow-up: the runs export streams up to 10,000 rows per call; a session cap of its own, like every other expensive read in this table. */
  runsExport: { name: "runs-export", account: [{ limit: 5, seconds: 60 }, { limit: 60, seconds: 3600 }] },
} as const satisfies Record<string, SessionLimit>;

/**
 * The limiter for a plain web route (outside the `/api/v1` dispatcher) that resolves its own session: counts against the
 * real Postgres store on `pool` (the app_user pool). Throws `RateLimitedError` when over the cap.
 */
export function pgSessionLimiter(pool: Pool, rule: SessionLimit): (subject: SessionSubject) => Promise<void> {
  return (subject) => enforceSessionRateLimits(new PgRateLimitStore(pool), pool, subject, rule);
}
