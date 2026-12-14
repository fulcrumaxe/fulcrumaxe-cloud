/**
 * D#845 ON-18: the refresh loop of a session's repo-scoped GitHub token. The runner asks the cloud (`engineRepoToken`, signed, once per ask) and hands the answer to the guest through `put` (`token_put github`, the guest keeps it
 * in one 0600 tmpfs file); the first ask comes shortly after the start's `done` (the cloud answers only once the session's lease is live, and the lease starts at the machine's next report), and every success schedules the
 * next ask 45 minutes on, well inside the token's hour. A failed ask (any refusal, an error, a guest that did not take the token) is tried again a minute later; THREE IN A ROW end the session: `exhausted` stops it with the
 * closed reason `token_refresh_failed`, and the loop is over. A stop, a delete or a newer start of the same repository ends the loop first (`end`, `begin`), so a late answer is never put into a session that is gone.
 * The token passes through one buffer that is zeroed after the put; the string the HTTP reply made cannot be (the same limit every route that hands a credential on has, which the guest's own exit-on-stop answers).
 * ON-19b2: a reply that says `identity: "personal"` carries the App's token only as the cloud's "yes": it is revoked, never handed on, and the fine-grained token the person stored for THIS repository (`hostToken(repoGhId)`, `credentials set-github-pat`; never the broad token `gh` holds on this machine) goes through the same `put` instead. A token that is not fine-grained (`github_pat_`) is never put. It is never
 * revoked here (it is the person's own); it joins the redaction list like any handed-over token. Only that reply moves a session to the person's identity: a refusal (the project changed identity, the repository is public or unclear, the
 * session changed) puts nothing and counts as a failed ask. Before the person's token is put, `ownMatches` must confirm it belongs to the account the cloud last recorded (the cloud's `personal` answer was based on that account; a `gh auth switch`
 * on the machine, or a report that was late or failed, would otherwise hand over an account the cloud never compared): on a mismatch nothing is put, the ask fails and the identity is reported again. The token joins the redaction list BEFORE the
 * put, so the guest can never print it unredacted. A later `app` reply (the project went back to the App) puts the App's token over it and reports the identity again; the session is then STOPPED, not restarted (the runner has no restart of its own,
 * and the cloud starts only on a person's or system cause): the cloud is told through the same stop report as an exhausted refresh (`token_refresh_failed`, whose Team card offers Try again), and `exhausted` stops the session.
 * Nothing about a token, an error or the cloud's words is logged: the log line names the repository's id and the count.
 */
import type { RunnerClient } from "../daemon/client.js";

export const REPO_TOKEN_FIRST_MS = 15_000;
export const REPO_TOKEN_REFRESH_MS = 45 * 60_000;
export const REPO_TOKEN_RETRY_MS = 60_000;
/** D#587 bug 114: how long the loop waits between looks at "has the hello said the route exists", while it has not. */
export const REPO_TOKEN_HELLO_WAIT_MS = 5_000;
export const REPO_TOKEN_MAX_FAILURES = 3;
/** How long a handed-over token stays in the redaction list: its hour of life plus a margin, counted from the moment it was handed out. Kept by time, never by count, because the list is shared by every repo on a runner: a count would push a still-valid token of one session out by the refreshes of the others. */
export const REPO_TOKEN_REDACT_WINDOW_MS = 2 * 60 * 60_000;
/**
 * The most tokens the list ever holds, a safety valve for memory only. Time alone already bounds it: a loop asks at most once in 15 seconds, once in a minute while failing and once in 45 minutes otherwise, and a token leaves two hours after it
 * was handed out, so even hundreds of repositories on one runner stay far below this. Reaching it is not expected; if it ever happens the OLDEST go first (the ones closest to their end), never a newer one.
 */
export const REPO_TOKEN_REDACT_MAX = 4096;

export interface RepoTokenRefresher {
  /** Starts (or restarts) the loop of this repository's session; `put` hands one token to the guest. */
  begin(repoGhId: number, sessionId: string, put: (token: Buffer) => Promise<void>): void;
  /** Ends the loop of this repository, if any: a stop, a delete or a session that is over. */
  end(repoGhId: number): void;
  /** Every token this runner handed to a guest within `REPO_TOKEN_REDACT_WINDOW_MS` (whatever became of them), oldest first, for the redaction of what the guest's engine writes: a token's exact value is never sent on, even where its shape alone would not give it away. */
  redactValues(): readonly string[];
}

export interface RepoTokenRefresherDeps {
  client: Pick<RunnerClient, "engineRepoToken" | "engineRepoTokenStop">;
  after: (ms: number, fn: () => void) => () => void;
  /** Three failed asks in a row, after the cloud was told (`engineRepoTokenStop`, best effort): the caller stops the session with `token_refresh_failed`. */
  exhausted: (repoGhId: number) => void;
  log: (line: string) => void;
  /** True while the latest answered hello accepted `repo_token_refresh_v1`. Left out, the loop always runs. Without it no loop starts, so a cloud that does not know the route never has a session stopped for it. */
  enabled?: () => boolean;
  /** Revokes one token at GitHub with the token itself; it never throws a cause. Left out, nothing is revoked and a token lapses at its hour. */
  revoke?: (token: string) => Promise<boolean>;
  /** ON-19b2: the token `gh` holds on this machine, or undefined when there is none. Left out, a `personal` reply is a failed ask and nothing is put. */
  hostToken?: (repoGhId: number) => Promise<string | undefined | null>;
  /** ON-19b2: whether the token `hostToken` read belongs to the account the cloud last recorded (one `GET /user` with it). Left out or false, the person's token is never put and the ask fails. */
  ownMatches?: (token: string) => Promise<boolean>;
  /** ON-19b2: tells the cloud who is signed in here; started at a session's start, on a mismatch and on a switch back to the App. Never throws a cause. The first personal ask waits for the start's report to settle. */
  reportIdentity?: () => Promise<unknown>;
  /** The clock of the redaction window, in milliseconds. Left out, a monotonic clock, so a step of the wall clock never ages a live token out of the list early. */
  now?: () => number;
}

export function createRepoTokenRefresher(deps: RepoTokenRefresherDeps): RepoTokenRefresher {
  const loops = new Map<number, { cancel: () => void; held?: string; personal?: boolean; reported?: Promise<void> }>();
  const now = deps.now ?? (() => performance.now());
  let recent: { token: string; at: number }[] = [];
  const prune = (): void => {
    const cutoff = now() - REPO_TOKEN_REDACT_WINDOW_MS;
    recent = recent.filter((r) => r.at > cutoff);
  };
  const remember = (token: string): void => {
    prune();
    recent = recent.filter((r) => r.token !== token); // the same text twice is one entry, with the later time
    recent.push({ token, at: now() });
    if (recent.length > REPO_TOKEN_REDACT_MAX) recent = recent.slice(recent.length - REPO_TOKEN_REDACT_MAX);
  };
  /** Best effort and never waited for: a token that cannot be revoked lapses at its hour. Only a fixed code is logged. */
  const revoke = (token: string | undefined): void => {
    if (token === undefined || deps.revoke === undefined) return;
    const failed = (): void => deps.log("fx-runner: a repository token could not be revoked (repo_token_revoke_failed)");
    deps.revoke(token).then((done) => done || failed(), failed); // the code is the whole record; nothing of the cause is kept
  };
  const tell = (): Promise<void> => Promise.resolve(deps.reportIdentity?.()).then(() => undefined, () => undefined); // fx-swallow-ok: a report that threw changes nothing here; the cloud keeps what it had
  const end = (repoGhId: number): void => {
    const loop = loops.get(repoGhId);
    loop?.cancel();
    loops.delete(repoGhId);
    revoke(loop?.held); // the session is over (a stop, a delete or a restart of the loop): its current token goes
    if (loop !== undefined) delete loop.held;
  };
  return {
    end,
    redactValues: () => (prune(), recent.map((r) => r.token)),
    begin(repoGhId, sessionId, put) {
      end(repoGhId);
      const loop: { cancel: () => void; held?: string; personal?: boolean; reported?: Promise<void> } = { cancel: () => undefined };
      loops.set(repoGhId, loop);
      const live = (): boolean => loops.get(repoGhId) === loop;
      const schedule = (ms: number, failures: number): void => {
        loop.cancel = deps.after(ms, () => void attempt(failures));
      };
      let waitingSaid = false;
      async function attempt(failures: number): Promise<void> {
        if (!live()) return;
        // D#587 bug 114: a session that starts before the cloud's hello answer is in (a restarted runner) used to drop its loop here for good, so its tick never had a token. The loop now stays and asks again
        // every few seconds, with no strike (nothing was asked), until the hello says the route exists.
        if (deps.enabled !== undefined && !deps.enabled()) {
          if (!waitingSaid) {
            waitingSaid = true;
            deps.log(`fx-runner: repository ${repoGhId} has no token yet: the cloud has not said it hands out repository tokens (repo_token_waiting_for_hello); asking again every few seconds`);
          }
          return schedule(REPO_TOKEN_HELLO_WAIT_MS, failures);
        }
        let ok = false;
        let switchedBack = false;
        try {
          const got = await deps.client.engineRepoToken(repoGhId, sessionId);
          // a 404 that does not carry the route's own `not_found` is a cloud that has no such route (an older one): no strike, no stop, the loop just ends and the session keeps running
          if (got.kind === "refused" && got.status === 404 && got.code !== "not_found") {
            if (live()) {
              end(repoGhId);
              deps.log(`fx-runner: the cloud has no repository token route (repo_token_route_missing); repository ${repoGhId} keeps its session without a token refresh`);
            }
            return;
          }
          if (got.kind === "token") remember(got.token); // before it goes anywhere: from here on the engine's own lines are checked for its exact value
          if (got.kind === "token" && !live()) revoke(got.token); // asked before a stop, answered after it: it is not kept
          if (got.kind === "token" && got.identity === "personal" && live()) {
            // the cloud allowed the person's identity: the App's token it minted goes unused, and the machine's own `gh` token is what the guest gets, through the same put
            revoke(got.token);
            await loop.reported; // the start's report settles first, so the check below compares against what the cloud actually recorded
            const read = await deps.hostToken?.(repoGhId).catch(() => undefined); // fx-swallow-ok: no token is read as none, which fails this ask
            const own = typeof read === "string" && read.startsWith("github_pat_") ? read : undefined; // only the person's fine-grained, one-repository token is ever handed over; any other shape is as good as none
            if (own === undefined && read !== null && deps.hostToken !== undefined && live()) deps.log(`fx-runner: repository ${repoGhId} acts as the person, but no fine-grained GitHub token is stored for it (github_pat_missing); run: fx-runner credentials set-github-pat <owner/name>`);
            const same = own !== undefined && (await deps.ownMatches?.(own).catch(() => false)) === true; // fx-swallow-ok: a check that threw is "not the same account"
            if (own !== undefined && !same && live()) await tell(); // another account than the recorded one: nothing is put, and the cloud's own binding check runs on the new report
            if (own !== undefined && same && live()) {
              remember(own); // before the put: from the first byte the guest holds it, its exact value is redacted
              const buffer = Buffer.from(own, "latin1");
              try {
                await put(buffer);
                ok = true;
                const previous = loop.held; // an App token the guest held before is replaced
                delete loop.held; // the person's own token is never a thing this loop revokes
                loop.personal = true;
                revoke(previous);
              } finally {
                buffer.fill(0);
              }
            }
          } else if (got.kind === "token" && live()) {
            const buffer = Buffer.from(got.token, "latin1");
            try {
              try {
                await put(buffer);
              } catch (error) {
                revoke(got.token); // minted and never delivered: it is not kept
                throw error;
              }
              ok = true;
              // the new token is in the guest: the one it replaces goes
              const previous = loop.held;
              loop.held = got.token;
              revoke(previous);
              if (loop.personal === true) {
                loop.personal = false;
                await tell();
                switchedBack = true;
              }
            } finally {
              buffer.fill(0);
            }
          }
        } catch {
          // fx-swallow-ok: a failed ask is counted below, as one failure; nothing of its cause is kept or logged
          ok = false;
        }
        if (!live()) return;
        if (ok && !switchedBack) return schedule(REPO_TOKEN_REFRESH_MS, 0);
        if (switchedBack || failures + 1 >= REPO_TOKEN_MAX_FAILURES) {
          end(repoGhId);
          deps.log(switchedBack ? `fx-runner: repository ${repoGhId} went back to the App's identity; stopping its session (token_refresh_failed)` : `fx-runner: the repository token of repository ${repoGhId} could not be refreshed ${REPO_TOKEN_MAX_FAILURES} times in a row; stopping its session (token_refresh_failed)`);
          // the cloud is told first, so its Team card can say why; a report that cannot be made never keeps the session from stopping
          const report = await deps.client.engineRepoTokenStop(repoGhId, sessionId).then((r) => r.kind === "reported", () => false);
          if (!report) deps.log(`fx-runner: the cloud could not be told why repository ${repoGhId} stopped (repo_token_stop_unreported)`);
          deps.exhausted(repoGhId);
          return;
        }
        schedule(REPO_TOKEN_RETRY_MS, failures + 1);
      }
      schedule(REPO_TOKEN_FIRST_MS, 0);
      loop.reported = tell();
    },
  };
}
