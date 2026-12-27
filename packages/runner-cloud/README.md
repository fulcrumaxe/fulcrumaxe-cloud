# @fx/runner-cloud

The cloud side of the local runner (D#6). Private; the public wire protocol is `@fulcrumaxe/runner-protocol`. R2a puts
runner identity here: registration codes, register, request verification, `hello` and revocation. (There is no key rotation route: nothing used it, and it let a leaked key renew itself forever. A runner whose key is old or lost registers again. The `runner_rotate_key` function stays in the database, unreachable from any route.) The routes
are thin adapters in `apps/web/app/api/runner/*` (signed by a runner) and `apps/web/app/api/runners/*` (signed-in members).

`/api/runner/*` routes are authenticated by the runner's signature alone (no cookie or token is read), and a runner signature means nothing on any other route.

## Request verification (`verifyRunnerRequest`)

1. A body over 256 KiB is 413, before any signature work or lookup.
2. The signed URL is the configured origin (`FX_APP_ORIGIN`) plus the route's own constant path. The Host header,
   `x-forwarded-*` and the request URL are never read. No usable origin: 503 `not_configured`.
3. The signature covers `@method`, `@target-uri` and `content-digest` (RFC 9530), with `created`, `nonce` and `keyid` (the
   RFC 7638 thumbprint). The key is looked up on every request, with no cache: a revoked runner is refused on its next one.
4. Ed25519 is verified strictly. Node's verifier (OpenSSL) accepts forged signatures under a public key of small order, for
   about one message in four, so a key that is not a canonical, on-curve point of full order is refused at registration, at
   rotation and again at lookup (`strictEd25519.ts`).
5. A key more than 90 days old (from its last rotation) is 401 `reregister_required`.
6. The tenant is the runner's own row; nothing in the body or headers names an account.
7. Request budgets (`rateBudget.ts`, the database's `rate_limit_windows`, so every instance shares the count): the route edge first counts each client address
   (1000 a minute, in `apps/web/lib/runnerRoutes.ts`), before the body is read or any key is looked up; after the signature a runner may make 600 requests a minute
   across all routes (`RUNNER_REQUESTS_PER_MINUTE`, 429 `rate_limited` with `retry_after`, counted before the nonce is stored). The repository token route has its own
   12 an hour per runner and repository in the same store.
8. Product surface (D#893): a route that belongs to a cloud-only surface (`deps.routeSurface`, set by `withSurface` in `apps/web/lib/runnerRoutes.ts`) asks `deps.surfaceOn` for the
   runner's own account right after the key lookup, before the request budget and the nonce are written, and answers 404 `surface_off` when the surface is off or no reader is
   configured. The three report routes (plane-push, plane-merge, deploy-order) are finish paths and are not gated. The shared claim route is never refused: it passes `pipelineRuns` to the worker, which then offers only engine kinds of run (a survey), and it sends no merge or deploy order signal.

Only then does the verifier return a `VerifiedRunner`. `withRunnerSession` accepts nothing else and is the only code that
sets `app.runner_id` (for one transaction), which 0712's `runner_rotate_key` and `runner_self_revoke` require. A test scans
the repository to keep it that way.

## Replay model

- **Skew window.** `created` must be within 60 seconds of the cloud's clock, either side.
- **Nonce.** For endpoints that are not idempotent (claim in R2b) each `(runner, nonce)` is kept for
  `NONCE_RETENTION_SECONDS` (180: twice the skew bound plus a minute, derived from it in `http.ts`) and a second use is 409
  `nonce_reused`; the next once-only request deletes older rows. A signature verifies from `created - 60` to `created + 60`,
  so a request can be replayed for up to 121 seconds after it was first seen; the retention must outlast that, and the
  database refuses a value under 180. A request that fails verification stores nothing. Hello, revoke, heartbeat and event writes store no
  nonce: they are idempotent by state, by `(run_id, seq)` or by lease generation.
- **Register.** No runner row exists yet for a nonce to belong to. The code is single use (`runner_register` marks it used
  in the insert's transaction) and the key is unique, so a replay is 409 `key_registered`. The 201 reply is the protocol's `RegisterResponse`: the runner id, the account and the credential mode, the last two read
  from the stored row (never from the request), so the runner can check that the mode it was told to use is the mode the cloud will treat it as.
- **Lease fence.** Heartbeat, events and done carry `(run_id, lease_generation)`, compared inside the write transaction, so
  a stale lease's replay is refused (R2b builds and tests it).
- **Runner-side `job_id` dedupe.** The signed job has no audience, runner binding or lifetime cap, as the Spec's field list
  has it, so a job is valid for any runner holding the cloud's pinned key until `expires_at`. The runner therefore refuses a
  `job_id` it already ran (R4a and R4b build and test it).

## Database access

This package never holds the `platform_ops` login (a test scans the source). `app_user` stays SELECT-only on `runners`
(0711); every write goes through a definer owned by `platform_ops` and executable by `app_user` alone:

- 0712 (identity): `runner_register`, `runner_rotate_key`, `runner_revoke`, `runner_self_revoke`, which take the account
  from the tenant session and, for rotate and self-revoke, the runner from `app.runner_id`.
- 0724 (the lookups and writes that used to run as `platform_ops`): `runner_lookup_by_jkt` and `runner_jkt_registered`
  (key to runner, before any tenant is known), `runner_code_account` (code hash to account), `runner_nonce_record` (prune
  and insert), `runner_registration_code_create` (owner or admin from the session) and `runner_hello_record` (the runner
  from `app.runner_id`). Each refuses a `platform_ops` login, and a trigger on the three tables refuses a direct
  `platform_ops` statement. Statements nested in another trigger (the demotion revoke, an account cascade) still run.

## Fleet controls (D#605 FL-8)

Session routes under `/api/runners/:id/`, each a decision by a signed-in person (their user id goes to `withTenant`; a runner signature is 401):
`pause`, `drain`, `resume`, `rename` (`{name}`), `labels` (`{labels}`), `rank` (`{rank}`), `repos` (`{repo_ids}`) and `remove`. The database
decides who may do what: `runner_settings_apply` (0783, audit rows added in 0790) for the first six, `runner_repos_set` (0790) for repos
(owner or admin may set any set of the account's repos, the registrant may only narrow) and the existing `runner_revoke` for remove, which sets
`runners.revoked_at` (the column the claim, heartbeat, events and the proxy for repository access read) and then fails the live leases (F10).
Answers: 403 not allowed, 404 no such runner, 400 a body or value refused, and 409 `runner_revoked` for any route on a removed runner (the
database raises 55000; a removed registrant's own calls are 403, as a non-member). A drain keeps running work running and the claim answers
idle; once nothing is running the list reads the runner as `paused`. Every action writes one audit row in the same transaction.

## After a revoke, and operations

Every revoke (self, member, revoke-all, and a demotion or removal of the registrant) fails the runner's live leases through
the worker's `failRunnerLeases` after the revoking transaction commits. If the worker cannot, the revoke stands and the
response is 503 `leases_not_failed` with `revoked: true`; a session revoke can be repeated to finish the job. A Vercel WAF
rate limit on `/api/runner/*` is meant as the outer layer: 1200 requests per 60 seconds per IP, action 429 (above the in-app 1000 and well above what real runners send). It is a manual operator step and is NOT live yet.

`POST /api/runner/register` is the one runner route with no known runner to key a limit on, so the route also limits it
per client address (10 a minute, IPv6 by its /64, the Postgres `rate_limit_check` bucket `anon:runner-register:<ip>`) before
the body is read. A limiter failure is a 500, never an unlimited registration. The WAF rule above is the outer layer.

A route that calls `setMemberRole` or `removeMember` (packages/core `tenancy/membership.ts`) must pass
`failRunnerLeases`, because a demotion or removal revokes the member's runners in its own transaction and only the worker
can then fail their leases. `apps/web/test/runner-routes.test.ts` fails if a caller does not name it. Say so in that
route's brief.

## Queue time and the opt-in (R2b)

A run for a `runner_local` repo waits in `pending` until a runner claims it. The runner sweeper (`apps/web/app/api/cron/
runner-sweeper`, every 5 minutes behind the shared pending-work gate: a tick with no due marker and no backstop makes no database connection)
moves a run still waiting at its job's `expires_at` (72 hours after dispatch) to `timed_out` with the reason `queue_ttl`,
through the worker's `sweepRunnerQueue` and the compare-and-set status writer. A run that ends this way is requeued with
the existing `retry_run`, on the same model. `RunnerTarget.dispatch` marks the sweep due at the earliest thing due for the run, the 15 minute notice below; the tick that connects re-derives the rest.

Auto-merge on a runner repo's local reviews is off until an owner or admin turns it on for that repo
(`repo_local_review_optin_set`, migration 0733). Turning it on needs the repo to be on a runner, and a repo cannot leave
the runner mode while it is on: the route that changes a repo's mode (the next child) turns the opt-in off first, in the
same transaction. The merge gate reads it through `createPgLocalReviewOptIn`.

## Limits, the runner list and approvals (R2b)

- **Limits.** The runner tier's figures are plan data (`runnerPlan` in the plan data, read with `runnerLimitsFor()` from
  `@fx/spend`), never constants in code. The plan data may predate the tier; a reader then gets "unavailable" and the caller
  refuses. `runner_register` (0757) enforces the number the caller passes (`deps.maxRunners`, for an account whose
  `accounts.plan` is `runner`), under the account's advisory lock; any other account has no limit. `RunnerTarget.admit`
  reads the day's cap through its `limits` port.
- **The list.** `GET /api/runners` (session, any member) returns each runner's id, credential mode, who registered it,
  binary version, last-seen time and one derived state: `revoked`, `outdated` (protocol below the supported floor), `paused` or `draining` (a person set it in
  `runner_settings`; the claim answers it idle with `retry_after` 300, so it is shown before the online test and never reads `offline`;
  `state_note` says "Resumes within 5 min"), `offline` (not live by the one liveness rule, `runnerIsLive` / `runnerLiveSql` in `@fx/runner`:
  nothing heard for `RUNNER_ONLINE_SECONDS` = 120 s, or, for a runner that listed `wake_v1` while the wake key is configured,
  for `RUNNER_WAKE_LIVENESS_SECONDS` = 35 min, counting its cached wake checks; the covering test of a waiting run, the handoff's
  covering test, the waiting notice and the claim's routing and account ceiling all use the same rule), `busy` (holds a running run whose lease has not run out) or `online_idle`, in that
  order of precedence. A runner revoked by its registrant leaving reads `state_note` "Revoked: registrant left". A paused or draining
  runner does not cover a waiting run in the read model. It selects
  no key, thumbprint, repo list or nonce. `getRunWaitReason(runId)` derives why a run waits (`waiting_for_runner`,
  `waiting_for_approval`, `runner_not_responding`, `runner_lost_retrying`, `timed_out_waiting`, `paused_usage_limit`) from the rows. Nothing is stored.
  `waiting_for_runner` means no live runner for the run's repo: live, and the repo in the runner's own `allowed_repo_ids` (an
  empty list takes no repo, as in the claim).
  `runner_not_responding` means a covering wake runner is there but has left work claimable for 90 s or more unanswered; the fleet screen's
  "Not responding" for work reads the same SQL rule (`runnerIgnoringWorkSql`), so the two cannot disagree.
  A follow-up run waits for a reason only when its parent is a failed runner run whose last move to failed recorded
  `runner_lost` or `usage_limit`; for a usage limit it is paused until its own `claimable_after`, then it waits like any run.
- **Approvals.** `POST /api/runners/runs/:id/approve` lets the registrant of a live subscription runner approve a teammate's
  pending run (`agent_run_approve`, 0757). Anyone else gets 403. `approved_by` is write-once. The approve definer and the
  execution-mode audit definer are owned by the NOLOGIN role `runner_approval_definer` (column grants and row policies of its
  own, EXECUTE for `app_user` alone); migration 0757 gives `platform_ops` nothing, and a test diffs its privileges.
  A first approval also needs the approver's own live subscription runner to list the run's repo (409 `runner_not_for_repo`
  otherwise, nothing written), because `approved_by` is write-once and an approval by someone whose runner can never take the
  run would strand it.
- **Following the autonomy dial (D#6 R2b-4a).** A run no longer needs a click for each step. The decision `runner_run_on_member_plan`
  (D#7, class 2) is set per repo: `ask` keeps the click, `announce` and `act` let the claim approve the run for the runner's
  registrant at claim time, and with no dial row the default is `announce`. That needs the registrant's own standing consent on
  that runner (`POST /api/runners/:id/plan-consent`, `{ granted }`, only the registrant, an append-only record,
  `runner_plan_consents`, off for every new or re-registered runner). `GET`/`PUT /api/runners/repos/:id/plan-approval-dial` read
  and write the dial (the write is owner or admin, a new attributed version). `GET /api/runners/approvals` lists the runs that
  read `waiting_for_approval`, with who can approve them. The claim and the read model both ask `runner_plan_auto_approvable`
  (0767), so they cannot disagree; the claim's write is `agent_run_runner_auto_approve`, in its own transaction, with an audit row
  and a decision receipt. The two roles that own these definers, `runner_consent_definer` and `runner_auto_approve_definer`, hold
  column grants only; `platform_ops` gains nothing.

## Sandbox allowances (R7a)

- A repo's job can carry extra sandbox allowances: read or write paths, plain hosts and the loopback bind a test database needs. They are
  per repo, signed into the job as `sandbox_allowances` (present only when the approved set has entries, so every other job's canonical JSON
  and signature are unchanged), and floor-checked by the runner. The floor is one constant in `runner-protocol`; the route, the job issuer and
  the runner all use it.
- The cloud never reads the file from the repository. An owner or admin uploads the reviewed `.fulcrumaxe/runner-sandbox.json` in repo
  settings and `PUT /api/runners/repos/:id/sandbox-allowances` takes `{ set, confirm_repo? }`. A set with entries needs the repository's full
  name typed back (400 `confirmation_mismatch`) and a repo on a runner (409); an empty set is the safe direction and needs neither. A set
  that crosses the floor is 400 `sandbox_allowance_refused`, naming the closed reason and the entry. `GET` shows any member the approved
  set, its hash, whether it is in use and whether the caller may change it.
- The approved check (R-CHK-1, 0887): the set may also carry `check: { argv, dev_shell, timeout_s }`, the one command a runner is told to run after
  the agent. It is part of the set, so it is hashed (`allowanceSetSha256` covers it; a set without one hashes as before), versioned and set aside with
  it, and `check: null` or no check removes it as a new version. Vector of 1 to 16 printable ASCII strings of at most 256 characters, a cap of 60 to
  10800 seconds (`MAX_CHECK_TIMEOUT_S`, apart from the 1800 second command cap). Approving one needs the repository's name typed back, as entries do. It is
  signed into the job as `check` only while the approval is in force, and such a job is gated at protocol 8 (`CHECK_JOB_MIN_PROTOCOL`): an older runner is
  never offered it, the claim definer and the `job_signed` guard both refuse, and the run reads `runner_too_old_for_check`. `GET` also answers
  `suggested_check` for an owner or admin: the `check` of the declared file at the default branch tip, read through the read-only plan client and parsed
  with the same schema. It only pre-fills a form; nothing from the branch is ever run, and an agent that edits the file changes nothing that runs.
- The Spec's file scope (SCOPE-IN-JOB): a build or check-fix job carries `scope`, the patterns of the run's own pinned Spec version (`acceptance_files`, brace groups
  expanded, at most 1024 entries of 512 characters), read from our rows when the job is issued and signed with it. Reviews and read-only roles carry none, and
  neither does a run whose pinned Spec has no list the parser reads. Such a job is gated at protocol 15 (`SCOPE_JOB_MIN_PROTOCOL`): an older runner is never offered
  it and the run reads `waiting_for_runner_update` naming 15. A runner that finds a changed file outside the list skips the
  check, still pushes the branch, and reports the check with the reason `out_of_scope` and a count in its summary, never a path. `done` reads that as a hint only: it skips the
  early `check_failed` return and runs the commit and scope-list tests as always (`no_commit`, `scope_unknown` stand), then ends the run `check_failed` with no pull request opened (opening one
  to read its files and closing it again would move the item through the webhook). The stored check carries `out_of_scope`, the branch is recorded for the fix round, and one log line
  `runner.done.scope_hint` is left. A file really outside the list is thus met by the check-fix round, not by a `scope_violation` record.
- The deploy verifier's browser method (D#749 V3c): its job carries `browser_method` (`chrome_runner` or `playwright_runner`), signed with it. Such a job is gated at protocol 16 (`BROWSER_METHOD_JOB_MIN_PROTOCOL`): a runner below it is never offered one, whatever browser capability it advertises (its strict parse would refuse the key and fail its whole claim), and the run reads `waiting_for_runner_update` naming 16. No other job carries the key, so every other job keeps its floor.
- `repo_runner_sandbox_allowances` is append-only (0770): one row per approval, newest wins, each with the set's sha256 and one audit row.
  Leaving `runner_local` sets the approved set aside in the same transaction (kept on record, ignored), so a repo that comes back is approved
  again first. Ruling: Chromium's `--no-sandbox` for test browsers is not an allowance kind in R7a or R7b; the self-build run (R7e) records it as a
  test-runner setting, and adding a kind later is a reviewed protocol change. `runner_allowance_definer` owns the one writer; `platform_ops` gains nothing.

## Execution mode, auto-merge and the waiting notices (R2b)

- `POST /api/runners/repos/:id/execution-mode` (owner or admin; a member gets 403) takes one of three strict bodies. A mode
  change (`sandbox`, `runner_local` or `runner_verified`) and turning auto-merge on both need the
  repository's full name typed back, compared exactly on the server (400 `confirmation_mismatch`, nothing written). Turning
  it on also needs the sha256 of the Local auto-merge wording this server ships (409 `copy_changed`). Turning it off needs
  neither. Moving a repo onto `runner_verified` (cloud-verified review, D#6 R5b-2b-ii) takes `{ mode, confirm_repo, copy_sha256 }`:
  the hash of the cloud-verified wording (409 `copy_changed`, after the name) and a usable connected model key, read in the
  gate's order (409 `api_key_required` when there is none or only a broken one). Leaving to `sandbox` cancels the queued runner
  runs; moving between `runner_local` and `runner_verified` cancels none. Migration 0774 widens the two approval definers
  (`agent_run_approve`, `agent_run_runner_auto_approve`) and their row policies to both runner modes. A public repo, or one whose visibility cannot be read, is never put on a runner (409). Leaving `runner_local`
  turns the opt-in off in the same transaction; the audit rows come from definers (`repo_local_review_optin_set`,
  `repo_execution_mode_switch_audit`), since the web tier cannot write the audit log.
- Leaving `runner_local` also cancels every pending runner run of the repo in that same transaction (correction C24 section 2):
  queued runs, runs with no job yet and follow-ups waiting on `claimable_after`, `pending -> cancelled` with the failure reason
  `execution_mode_changed` (`COPY.executionModeChanged` is what a person reads). Running runs are untouched, and switching back
  restores nothing. The reply carries `cancelled_runs` (0 when none, and on every other body) and the audit row records the same
  number. The web tier cannot write a run's status, so the definer `repo_cancel_pending_runner_runs` (0759, owned by
  `runner_mode_switch_definer`, in the shape of the other two roles above) moves the runs through the compare-and-set writer and
  answers their ids; the events are written here, in the same transaction, by the code every status change uses. A queue sweep
  tick cancels, with the same reason and whatever its age, a pending runner run whose repo is no longer `runner_local` (a dispatch
  that read the old mode and inserted just after the switch), and the notice sweep skips such a run.
- `GET /api/runners/repos/:id/execution-mode` (D#767) answers three more facts so the confirm step can say what a mode change
  does before Apply, none of which change what the `POST` does: `pending_runner_runs` (the repo's queued runner runs, `status =
  'pending'` and `runtime = 'runner'`, that a move off a runner mode would cancel), `allowances_in_force` and
  `allowances_set_aside` (derived from the repo's newest `repo_runner_sandbox_allowances` row by the same rule
  `sandboxAllowances.ts`'s `view` uses: in force when not set aside and the row has an entry or a check, set aside from its own
  column, both false with no row). The picker shows them with five more `COPY` strings (`modeLeaveQueued`, `modeLeaveSetsAside`,
  `modeLeaveAutoMergeOff`, `modeMainAutoMergeStays`, `modeNeedsReapproval`): leaving a runner mode for the sandbox lists the cancel sentence, the queued
  count, the set-aside sentence while an allowance is in force and the local-review opt-in-off sentence while it is on; coming from the
  sandbox onto a runner mode shows the re-approval sentence while the repo's allowances are set aside. Moving from local-only to
  cloud-verified shows only the auto-merge sentences; cloud-verified to local-only shows none. A mode change never writes the
  repo's own Auto-merge setting, so both moves that leave local-only, and any move to the sandbox, also say it stays on when it is
  on (the app's loaded repo settings give the value). A repository the operator locked to human merges gets no such sentence,
  even if its setting still reads on from before the lock, because nothing there merges automatically. Its cloud-verified confirm step also says a person
  merges every pull request, beside the mode description that says reviewed ones can merge.
- The sweeper also sends two notices per waiting run, once each, as `run_events` rows: `runner.waiting` at the first tick at
  or after 15 minutes from dispatch when no runner is online for the run's repo (a runner counts when it is not revoked, was
  live by the shared rule (120 s, or the wake window for a wake runner while the wake key is configured), and has the repo in its own `allowed_repo_ids`; an empty list takes no repo, as in the claim), and
  `runner.ttl_reminder` at the first tick at or after 48 hours. The wait reason in the read model uses the same test. The row
  is also the marker that it was sent. The tick reads the runs that still owe a notice, soonest due first
  (`agent_run_list_runner_runs_owing_notice`, owned by the NOLOGIN role `runner_notice_lister`), so runs that have both
  notices cannot hide newer ones. The cron keeps the earliest due time of the notices and the queue time as its marker.

## Facts on `hello` and the name on `register` (D#605 FL-2)

- `hello` may carry `facts` (os, arch, memory bucket, cpu count, sandbox engine: closed enums and bounded integers). They are written by
  `runner_facts_record` (0783), which names the runner from `app.runner_id`, in the same transaction as the hello. `register` may carry
  `name` (1 to 64 printable characters), written by `runner_name_initial` (0789), which accepts only a runner this very transaction created and
  never overwrites a name. Both fields are optional and both replies are unchanged, so an older runner keeps working; a runner that sends them to a
  cloud that predates them is refused as an unknown key, which is why the cloud deploys first.
- Neither value is read by request verification, the git ticket route or the job signer (a test follows their import graphs).

## Provisioning tokens (D#605 FL-6)

A machine with no browser registers with a token an owner or admin minted in the workspace, through the same `POST /api/runner/register` as a one-time code. The prefix picks the kind of secret: `fxrr_` is the code of `registrationCodes.ts`, `fxrp_` is a provisioning token (`provisioningTokens.ts`). Both are 40 random characters of 62, and only the SHA-256 of either is stored.

| Route (session, owner or admin) | What it does |
|---|---|
| `POST /api/runners/provisioning-tokens` | Mints one. Body: `credential_mode`, optional `allowed_repo_ids`, `labels`, `name`, `ttl_seconds` (60 to 86400, default 3600). The 201 reply carries the secret once and is `no-store`. At most 5 unused tokens per account, else 409 `token_limit`. |
| `GET /api/runners/provisioning-tokens` | Lists the unused, unexpired tokens whose minter is still an owner or admin. Never the secret or its hash. |
| `DELETE /api/runners/provisioning-tokens/:id` | Revokes an unused token at once. A used, revoked, unknown or other account's token is 404. A used token cannot be revoked: remove the runner. |

Redemption is `runner_provisioning_register` (0786), one definer: the token row is taken `FOR UPDATE`, and it must be unused, unrevoked and unexpired; its minter must still be an owner or admin (their membership row is locked until commit, as 0732 does for codes); every bound repo must still be the account's; then the plan limit, the runner row, its name and labels, `used_at`, the first client address and one audit row. Every way of failing answers the same 401 `invalid_code`. `used_at` is write-once in the database (a trigger), so single use does not rest on this package. Minting, revoking and registering each write an audit row; none carries the secret or its hash.

The first client address comes from the same headers the register route's rate limit reads (`clientIp` on the request). It is for display only: the runner list shows it, with who minted the token, to an owner or admin, and `null` to a member. A header that is not an address is recorded as unknown.

The secret leaves the cloud in the mint reply and nowhere else: not in a URL, a log line, an audit row or any later reply. The `fxrp_` shape is also in the redaction patterns of `@fulcrumaxe/runner-protocol`.

## Public pushes of a paired repository (D#598 P1f-2)

Three signed routes serve a run-end hook that publishes an executor's change to the repository's paired PUBLIC repo. All are verified like the ticket route: the signature with a single-use nonce, the strict message, the lease fence without extending the lease, then facts from our own rows only.

- `POST /api/runner/plane-push-token` gives the run the one restricted token it may push with. The repo, the branch and the base are the `plane_pushes` row's; nothing the runner sends names them. One grant per run and lease generation: the attempt row is written before the mint, so a second request answers 409 `already_issued` and mints nothing. The token is minted anew (never from a cache), is not stored, and is revoked by the hook. If the hook dies first it lapses within the hour (the accepted residual). 403 `not_paired`, 409 `pairing_changed` (the digest stamped at build start no longer matches, or the pairing is gone), 409 `attempts_exhausted` (three push attempts used), 409 `app_not_installed`, 502 `token_scope_mismatch`, 503 `public_unavailable`.
- `POST /api/runner/plane-push-pairing` (P1f-2b) gives the hook the repository's pairing as it is now: `{ code_repo, overlay_globs, identifier_rules_path, plan_data_rules_path, pairing_digest }`, `cache-control: no-store`, and only while the live row's digest equals the one stamped at build start (otherwise 409 `pairing_changed` with no pairing in the body; 403 `not_paired` for a run with no record). It is read-only: it mints nothing, writes nothing, asks GitHub nothing and has no use-once rule, because the hook calls it twice (load, then a re-check after its scan; a use-once token reply read twice would make the second compare vacuous). The reply schema recomputes the digest from its own fields and refuses a mismatch (a consistency check on the bytes, not authentication).
- The token reply also carries `pr: { title, body }` (built by `buildPlanePushText` in `@fx/core` from the item row and the run id, never from agent output) and `identity: { name, email }` (the `FX_PLANE_PUSH_IDENTITY_NAME` and `FX_PLANE_PUSH_IDENTITY_EMAIL` settings, read on every request). A missing or malformed setting answers 503 `not_configured` before the grant, so no attempt is spent and GitHub is not asked.
- `POST /api/runner/plane-push-report` records what the hook did. A report is a hint: for `pushed`, `pr_opened` and `pr_failed` the hosted side asks GitHub with its own token (the branch head, its single parent, that parent in public main's history, and for a pull request its head ref, repository, base and address) before it records anything; a mismatch records `refused` with `report_mismatch` and stores nothing from the report. A `pushed`, `pr_failed` or `pr_opened` report must echo `pairing_digest` (400 without it); a digest that differs from the stamp records `refused` / `report_mismatch` without asking GitHub. The live pairing is not re-read on a report, so a pairing edited after the build started can still record its `pairing_changed` refusal, and a report with the stamped digest records whatever was edited since. GitHub can lag a push made seconds earlier, so the two reads that confirm something exists (the branch head and its parents, the pull request) are repeated up to three more times (waits of 0.5, 1.5 and 3 seconds) before they count as a mismatch; the checks themselves are the same on every try. A refusal writes one log line `runner.plane_push_report_mismatch` naming the failing check from a closed list (`pairing_digest`, `no_grant`, `branch_differs`, `update_state`, `head_unconfirmed`, `pr_unconfirmed`, `pr_address`) and the phase and run, never a sha, branch or number; the stored word stays `report_mismatch`. A first publish's report that ended as `head_unconfirmed` or `pr_unconfirmed` also keeps its head, tip and that check on its own attempt (migration 1012; the runner-side checks store nothing). The same run can send the same report again: the worker counts the evaluation first (at most three per attempt, waiting 5 s after the attempt ended, then 30 s and 120 s after the previous evaluation, and only while the attempt is the newest of its record and the record still holds the `report_mismatch` refusal), the route then reads GitHub about the STORED head and tip (one branch read and, for `pr_opened`, one pull request read, no retries; a report naming another head, tip, branch or digest reads nothing), and the recording repeats the same binding in its own condition. Anything GitHub does not confirm changes nothing. A refusal that cannot be re-checked is final: a person decides what to do with the item.

The package holds no clone or push code and runs no process; `test/planePushNoGit.test.ts` follows the import graph to keep it so. The GitHub side is `RunnerCloudDeps.planePush` (apps/web builds it from `@fx/github`); the database side is five optional methods on the lease ops. While either is missing the routes answer 503 `not_configured`. The identity reader is `RunnerCloudDeps.planePushIdentity`; two new settings (listed in the settings manifest).

Bounded work per attempt: a `pushed`, `pr_failed` or `pr_opened` report on an attempt that has already finished answers 200 without any GitHub call, and a repeated `pushed` is free once one was verified, so a push costs at most two verified reports. A token that was minted but could not be handed out (the settle failed or matched no row) is revoked before the 5xx. Refusal codes off the fixed list (`PLANE_PUSH_REPORT_CODES`, kept equal to the push route's by a worker test) are stored as `push_failed`; a 64-character sha gets the fixed refusal `bad_input`. The verification reads still use the `plane_push` token (contents and pull requests write): no existing mint purpose gives a fresh, revocable, one-repository read token, and a new purpose would be a new scope.

## Memory proposals from a runner (D#601 MEM-6)

`POST /api/runner/memory-proposals` takes in the memory proposals a person said yes to, at their own terminal, after a run of their runner ended (`memoryProposalsRun`). It is signed like every runner route (RFC 9421, single-use nonce) and the message is strict: the run id and one to three proposals of `scope` (`item`, `repo` or `role`), `kind`, `body` and `body_sha256`. The route recomputes the sha256 of each body and answers 400 `invalid_message` on any difference, before the worker is asked. The worker (`ingestRunnerMemoryProposals`) believes the run only when its own row belongs to this runner and account (403 `run_not_yours`), has ended `succeeded` or `failed` (409 `run_not_finished`), and the runner's latest hello listed `mem_proposal_v1` (403 `capability_missing`). Then the same intake as any proposal runs (secret scan against the live tokens, the size cap, the duplicate and pending-cap checks, three per run) with the author kind `runner_agent`; nothing is approved. The repository, work item and role come from our rows. The reply is counts only, `{ status, stored, refused }`. The stored envelope of a runner run is still never ingested (`ingestRunMemoryProposals` skips every runner run).

## Engine events (engine bridge EB-4)

This belongs to a stopped product line; the route is still served.

`POST /api/runner/engine/events` (`ingestEngineEvents.ts`) takes in what a person's own engine reports about itself: closed facts only (ids, enums, counts, timestamps), never prose or a dollar figure. It is signed like every runner route (RFC 9421, single-use nonce, 256 KiB body cap) and the message is parsed by the runner-protocol schema (`parseEngineEventsMessage`) and nothing else: the strict envelope, each event's own strict kind, the free-text and money key scan at any depth, the same instance id on every line, strictly increasing `seq`, 1 to 100 events. A bad message is one fixed 400 (`invalid_message`, or `seq_order` when only the order is wrong); nothing of it is echoed.

The account and runner come from the verified key. The definer `engine_events_ingest` (migration 1027) does the rest in one transaction and refuses, in this order, with nothing written: a runner that is revoked or whose account is not active (401); 403 `engine_bridge_off` (the account's watch switch); 403 `engine_repo_not_enabled` (the repo is not ticked, is not `runner_local`, or is not one of this runner's repos); 409 `engine_instance_other_runner`; 400 (a body outside the closed shape, which the database re-checks as a backstop that is never stricter than the schema); 409 `seq_not_increasing` with `last_accepted_seq` (a first seq at or below the last stored one); 429 `engine_event_quota` with `retry_after_s` to the next UTC midnight.

- **Sessions.** One session per (repo, engine instance). The runner's own `bridge_heartbeat` and `bridge_dropped` facts go in a separate bridge session (a batch is all bridge events or none, and a session keeps the kind it was made with), so they never share the engine's seq space. A repo's freshness (`readEngineRepoFreshness`) merges every session of the repo, engine and bridge.
- **Gaps.** A hole in the seq numbers is accepted, kept in `engine_session_gaps` for good (ordering is strict, so it is never filled), and counted on the session.
- **Quotas.** At most 5000 events a session and 20000 events a (account, repo) per UTC day, both counted across the whole day. The repo cap is taken before a session is made, so opening sessions cannot multiply the per-session cap; deleting the engine data does not reset it. What would pass either cap is not stored.
- **Change notice.** The definer writes one `engine.changed` row (`{repo_id, session_id, last_seq, panels}`: ids and the names of the panels the batch touched, from the closed set agents, lanes, gates, asks, log, plan, stats, usage, status) per batch that stored something, in the batch's own transaction. It is insert-only and there is no throttle or merge: two batches are two rows. A kind no panel reader reads names `status`; an unknown kind names every panel. The notice wakes the account's open streams at once (it is in the migration 0652 nudge trigger).
- **Tokens.** An agent's or tick's token totals are stored raw. The cloud prices them afterwards with its own price tables (`priceUsageTotals`, through the `engineUsage` port) in the same transaction; nothing the engine sends is read as a dollar amount.

## Merge orders (D#6 PUBLIC-MERGE PR2b)

A paired item whose private repository runs in `runner_local` mode has its PUBLIC pull request merged by the customer's own runner, never by the cloud: the cloud's client for the code repository has no merge call (the local-only fence is built without A10 for it) and it reads paths and states only. The merge gate places an order (`plane_merge_orders`) at its single merge call site; three signed routes carry it. All are verified like the push routes (signature with a single-use nonce, strict message, the order's lease fence without extending the lease, then facts from our own rows only; every sha, digest and id a message repeats is compared with the order's row and a difference is 409 `order_mismatch`, never used).

- `POST /api/runner/plane-merge-claim` hands the oldest order this runner may take (eligibility is computed in SQL at claim time: registered by a current owner or admin, in scope, not paused or draining, listing `plane_merge_v1`), leased ten minutes, at most three attempts, with the bound facts and ONE read credential (code repository only, `contents: read`) per (order, lease generation). The ordinary claim reply carries `merge_order: true` for a runner an order waits for (one EXISTS in the claim's own transaction; no poll, no cron).
- `POST /api/runner/plane-merge-verify` takes the runner's content verdict for both shas. The runner's trust is read again, the WHOLE gate runs again from fresh reads (reviewer rows, CI, protection, opt-in, lock on both repositories, stamp, takeover, expected head), its security trigger and tier from the attested paths, `same: false` adding `public_head_not_reviewed`, and no `fulcrumaxe/review` status is posted or trusted. Only when nothing blocks does the gate's merge call authorize the order (grant written first), mint the ONE write credential (code repository only, `contents` and `pull_requests` write) and hand it over. 200 `{go: true, token, expires_at, sha}`, `{go: false, reasons}` (order blocked), `{go: false, head_moved}` (order superseded); 409 `already_issued` for a second verify; 403 `runner_not_trusted`.
- `POST /api/runner/plane-merge-report` is a hint. The cloud reads the pull request itself through the fenced client and records `merged` only when `merged_at` is set AND the head is the order's expected head; a runner that says merged when GitHub does not is `runner_report_mismatch`; a moved head is `head_moved`. GitHub unreachable: nothing recorded, 503 with `retry_after`. A late report for an order that is already over (expired, superseded, failed) from the runner that held it is read from GitHub first, and a merge at the expected head is recorded from that answer.

The cloud keeps no copy of either credential. One that cannot be handed over is revoked before the error leaves and the order ends `failed`; the runner revokes what it was given. An order is open for 60 minutes (`runner_merge_timeout`); the workflow reads it every 30 seconds while it is open and nowhere else.

## The wake check (D#6 RUNNER-WAKE R3b)

`GET /api/runner/wake` (`wake.ts`) lets a runner that holds a wake grant ask "is there work for my account" without a database connection. Its
deps (`WakeDeps`) hold no pool, and apps/web builds them without `runnerDeps()`.

- **Request.** `Accept: application/json` (anything else, including none or `*/*`, is 406), an empty body, the token in
  `Authorization: Bearer`, and the usual RFC 9421 signature. The token is checked first (MAC, expiry, and an expiry no longer than a fresh
  token's), then the signature against the public key the token carries (`verifyKeyBoundRequest`: key id must be the token's `jkt`, the
  created time inside the skew window). A token without a signature, or signed by any other key, is 401. The nonce is not recorded, as for
  `hello` and `heartbeat`: a replay inside the skew window gets the answer the runner already had.
- **The allow record decides (fail closed).** `wake-ok:rid:<rid>` in the pending-work store holds a digest of the runner's current key and account.
  A hello or claim that granted writes it (`allowRunnerWake`, after the database verified the runner); its TTL is one hour, never past the key's
  90-day age limit, and every granted claim (at least once per 30-minute slot) rewrites it. The wake check answers only when it exists and matches
  the token's `jkt` and `acct`. No record (never written, its TTL, an eviction, a write the client dropped, another region) is 503
  `wake_unavailable`: the runner makes its ordinary claim and the database decides. A record for another key or account is 401.
- **Revocation.** One helper, `revokeRunnerWake` (core `pendingWork.ts`), awaited after the commit, deletes the allow records (keyed on the runner
  id, never on the token text). Callers: a member's revoke, a runner's own revoke, remove, revoke-all (per runner, so a runner registered later
  still works), the membership trigger paths (`setMemberRole`, `removeMember`), rotate (the next claim with the new key writes a new record) and
  account close (every runner of the account, read in the close transaction). The deletes run again 5 s later, for a claim that verified before
  the commit and writes the record after it. There are no deny keys: in the same cache they could only fail open. The Runtime Cache client
  swallows its own errors, so a dropped delete can go unnoticed; the record then ends with its one-hour TTL, and in that time the revoked runner
  learns only whether its account has work. Every claim is still refused by the database.
- **Single region.** Runtime Cache is regional. The app sets no `regions`, so every function runs in one region and finds the record its claims
  wrote. With several regions a wake check in another region misses it and answers 503 (fail closed, the runner claims), so the check stays safe
  but stops saving claims; the keys would then move to a shared store.
- **Reply.** Exactly `{epoch, due_at}` (`WakeReply` in runner-protocol): ms times, `epoch` 0 when none is stored. The account comes only from
  the verified token. A verified call refreshes `seen:<rid>` in the wake namespace through `runnerSeenWriter` (`wakeSeen.ts`): one per process,
  it remembers its own last writes, so it never reads the cache and writes at most once a minute per runner per instance.
- **Configuration.** No `FX_RUNNER_WAKE_KEY` is 503 `not_configured` (as with the other runner routes' missing settings; no grant can exist that this
  cloud could check). Errors go to stdout only: the usual reporter writes `error_events`.
- **Safety claim.** An idle claim answered with a grant ("nothing queued") carries `retry_after` up to just after the next 30-minute slot boundary,
  plus a stable per-runner offset of up to 300 s (`wakeSafetyRetryAfterSeconds`). Queued-but-blocked answers, pauses and runners without a grant
  keep their answers.
- **Not rate limited here.** The existing runner limits are database rows. An unauthenticated call costs one HMAC; a signed one a signature check and
  one parallel round of three cache reads (the allow record, the account's epoch and due time) and a write a minute. The WAF rule on
  `/api/runner/*` is the outer layer.
