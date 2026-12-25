# @fx/core

Tenancy and auth core: the account/membership model, GitHub sign-in and
sign-up, invitations, session cookies, and per-repo role-mode settings with
their own cost estimate. `package.json`'s `description` field describes it
this way too, and the code matches it.

Sources:
- `packages/core/package.json`
- `packages/core/src/tenancy/withTenant.ts`
- `packages/core/src/tenancy/withPlatformOps.ts`
- `packages/core/src/tenancy/authorize.ts`
- `packages/core/src/tenancy/membership.ts`
- `packages/core/src/tenancy/scopedAccess.ts`
- `packages/core/src/tenancy/errors.ts`
- `packages/core/src/auth/session.ts`
- `packages/core/src/auth/identity.ts`
- `packages/core/src/auth/invitations.ts`
- `packages/core/src/auth/provider.ts`
- `packages/core/src/auth/onAccountCreated.ts`
- `packages/core/src/role-settings/types.ts`
- `packages/core/src/role-settings/list.ts`
- `packages/core/src/role-settings/setMode.ts`
- `packages/core/src/role-settings/guardSettings.ts`
- `packages/core/src/role-settings/scheduler.ts`
- `packages/core/src/role-settings/auditLog.ts`
- `packages/core/src/role-settings/internal.ts`
- `packages/core/src/role-settings/errors.ts`
- `packages/core/src/role-settings/costModel.ts`
- `packages/core/src/tokens/service.ts`
- `packages/core/src/stats/read.ts`
- `packages/core/src/runs/read.ts`
- `packages/core/src/runs/refusal.ts`
- `packages/core/src/engine/read.ts`
- `packages/core/src/engine/panels.ts`
- `packages/core/src/engine/sessionFacts.ts`
- `packages/core/src/engine/stopFailed.ts`
- `packages/core/src/engine/plan.ts`
- `packages/core/src/memory/syncIntake.ts`
- `packages/core/src/pendingWork.ts`
- `packages/core/src/work-items/read.ts`
- `packages/core/test/globalSetup.ts`
- `packages/core/vitest.config.ts`
- `packages/core/test/pg/identity.test.ts`
- `apps/web/lib/shell/session-guard.ts`
- `packages/db/migrations/0606_derived_account_status.sql`

## What it does

Under `src/`:

- **`tenancy/`**: the `account_members` role model (owner/admin/member),
  the gates that enforce it, and a generic "fetch my account's own row or
  404" helper for route handlers.
- **`auth/`**: session cookie signing/verification, GitHub OAuth sign-in
  and sign-up, and account invitations.
- **`role-settings/`**: per-repo, per-role automation mode (`off` /
  `weekly` / `feature_critical` / `always`), its owner/admin-gated writes,
  a scheduler-facing read of whether a role may currently run, and a
  displayed monthly cost estimate for the chosen mode.
- **`tokens/`** (`#152`, `#158`): `fxat_` bearer API tokens for the public
  API — minting (hashed at rest, shown once), listing, and revocation
  (self, everyone-in-account for owner/admin, or cascaded automatically
  when a token's creator is demoted or removed).
- **`stats/`** (`#167`), **`runs/`**, **`work-items/`** (`#138`): tenant-scoped
  reads backing the public API's stats/timeline and runs/work-items list
  and detail routes — each running inside `withTenant` so RLS does the
  tenant scoping, with no write surface of their own.
- **`engine/`** (#1003, #1004): the read side of the engine bridge, the
  facts a person's own engine reports about one repo. `panels.ts` reads a
  repo's agents, merge lanes, gate receipts, asks, event log and stats, with
  base64url cursors and a per-repo freshness envelope; liveness (`live`,
  `stale`, `runner_removed`, `never`) and agent state (`running`, `unknown`,
  `stopped`) are derived on read, never stored, and a runner counts as live
  when it was heard within `LIVE_WITHIN_S` (180 seconds). Each repo row
  carries its halt state, read from `engine_repo_controls`: `halted`,
  `halted_at`, `halted_by`, `halt_epoch`, and `halt_pending`, which is true while halted
  and the runner has not yet reported a `halt_applied` event at or above the
  current epoch (#1027). The row also carries `github_identity` (`app`, or `personal` when an owner or admin switched the project to act as them), read from `repo_github_identity` and `app` when there is no row (#1332), and `restart_pending`, true from a switch back to the app until the engine session that switch restarts has been started again (migration 1137). `halted_by` is `{ id, display_name }` for the member of the repo's own account who set the halt (the member's name, else their GitHub login, else the fixed label "A team member"), or null when not halted, for a halt from before migration 1038, or when that person has left the account (#1046). Each repo row also carries facts derived on read from the rows and never stored: `stop_failed` (the reason, the closed failure code and the time of a stop that did not finish while the engine's sandbox is still up; `null` otherwise, #1293), and `start_failed` (the closed failure code, the closed word that refines it and the time of the repo's newest session job when that job is an `engine_session_start` that failed or expired, `job_expired` for one the machine never took; a later start, stop or delete clears it, `startFailedOf` in `stopFailed.ts`), and `machine_name`, `setup`, `session` and `quota` (the placed machine's name, the setup's phase and state, the session's state and how it last started or stopped, and the day's event quota against the session and repo limits, #1307) (`packages/core/src/engine/sessionFacts.ts`, `packages/core/src/engine/stopFailed.ts`). A runner's liveness and the freshness envelope take
  the newer of its last upload and its last wake check, which the app injects
  through `engineSeen.reader`; the wake check counts only while the last upload
  is at most 420 seconds old (`WAKE_STAMP_MAX_DB_AGE_S`), and it can only make
  a runner look more recently heard, never less (#1036). `readAsks` returns two kinds of ask in one newest-first
  order: the team-log asks the engine reported, and decisions the cloud's
  dial answered `ask`, which carry a `decision_id` and a `decision_type` and
  count as cleared once an answer row exists (#1028). `read.ts` reads
  the engine's recorded usage and its API-equivalent dollar total. `plan.ts`
  returns a repo's newest complete plan snapshot (see below). These are
  information, never spend: no cap or envelope reads them. Each read runs on
  the caller's tenant client and answers `NotFoundError` for a repo that is
  not the account's or not ticked for the bridge.

Two more facts on each repo row come from the runner's own words, not from the engine
(`sessionFacts.ts`). `bridge` is the runner's newest word on bridging the repo (D#587 bug 78,
migration 1212): `{state: 'refused', reason, at, runner_name}` for a `bridge_refused` event, whose
reason is one of `no_manifest`, `unsafe_manifest`, `bad_version` or `unexpected` (anything else reads
as `unexpected`, never as text), or `{state: 'recovered', ...}`; it is null when the runner said
neither, and a refusal reads as null once any session of the repo has heartbeat after it, so no
state is stored. `runner_name` is the runner that said it, so the Team page can name the machine even
when the repo is not placed. A bridge session that has never heartbeat holds only such words, so
`panels.ts` leaves it out of liveness, the newest session and the runner's name: a refusal never makes
a repo look live. Second, a machine host's own words decide whether it runs when no sandbox is listed
(D#587 live bug 65, migration 1211): the newest of `host_started`, `host_stopped` and `host_resumed`
across the repo's sessions says stopped when it is `host_stopped` or `host_resumed` (a local resume
starts nothing; only `host_started` clears it), whatever the bridge's heartbeats say. Its stop reason
is shown in the Team page's words, except `operate_off` while operate is on again, which would be false
beside a switch that is on. `timeline.ts` knows both new bridge kinds (`reason` on the refusal).

The plan snapshot (`engine_plan_snapshots`, `engine_plan_chunks`, migration 1032, #1004)
holds one snapshot per repo. The engine sends it in chunks; `readEnginePlan`
shows only a snapshot whose chunks all arrived, newest by receipt time, and
reports a newer one that is still arriving as `newer_partial` instead of
hiding the older whole one. `age_s` is computed on read.

## Public surface

`package.json` declares no `main`/`exports` field (like `@fx/db`), so
`@fx/core` has no single import path either -- every consumer outside the
package deep-imports the specific file it needs, for example
`@fx/core/src/tenancy/authorize.js` (used by `packages/billing`) or
`@fx/core/src/auth/session.js` (used by `apps/web/middleware.ts`).

- `tenancy/withTenant.ts`: re-exports `@fx/db`'s `withTenant` unchanged
- `tenancy/withPlatformOps.ts`: `withPlatformOps(pool, fn)`
- `tenancy/authorize.ts`: `MembershipRole`, `requireOwnerOrAdmin(role)`, `requireOwner(role)`, `getMemberRole(pool, accountId, userId)`
- `tenancy/membership.ts`: `setMemberRole(pool, accountId, actorUserId, targetUserId, newRole)`, `removeMember(pool, accountId, actorUserId, targetUserId)`
- `tenancy/scopedAccess.ts`: `ScopedTable`, `assertActiveMembership(client, accountId, userId)`, `getTenantRowOrNotFound(pool, accountId, userId, table, id)`
- `tenancy/errors.ts`: `NotFoundError`, `ForbiddenError`, `AccountNotActiveError` (`#152`; thrown by `tokens/service.ts`'s `insertApiToken` when the minting account isn't active)
- `auth/sessionCookie.ts` (#1541): `SessionCookieRead`, `readSessionCookie(header)`, `hasSessionCookie(header)`, `sessionTokenFromCookieHeader(header)`. The one reader of the session cookie out of a raw `Cookie` header; pure string work, so it runs in the Edge middleware as well as in Node.
- `auth/session.ts`: `SESSION_COOKIE_NAME`, `SESSION_IDLE_SECONDS_DEFAULT`, `SESSION_ABSOLUTE_SECONDS_DEFAULT`, `SESSION_MAX_AGE_SECONDS`, `idleLimitSeconds(env?)`, `absoluteLimitSeconds(env?)`, `SessionCookieAttributes`, `sessionCookieAttributes(env?)`, `SessionPayload`, `VerifiedSession`, `SignSessionOptions`, `signSession(payload, env?, options?)`, `verifySession(token, env?, now?)`, `refreshSession(verified, env?, now?)`
- `auth/identity.ts`: `IdentityRecord`, `findOrCreateUserByGithub(pool, identity)`, `getUserEmail(pool, userId)`, `getUserProfile(pool, userId)`, `Membership`, `listMemberships(pool, userId)`, `createAccountForNewOwner(pool, ownerUserId)`, `SignedInSession`, `signUpOrSignIn(pool, identity)`, `bumpSessionEpoch(pool, userId)`, `currentSessionEpoch(pool, userId)`
- `auth/invitations.ts`: `InvalidInvitationError`, `generateInvitationToken()`, `hashInvitationToken(rawToken)`, `createInvitation(pool, accountId, actorUserId, invitee)`, `AcceptInvitationResult`, `acceptInvitation(pools, rawToken, invitee)`
- `auth/provider.ts`: `ExternalIdentity`, `AuthProvider`, `GitHubOAuthConfig` (now carries an optional `authorizeUrl`), `GITHUB_AUTHORIZE_URL`, `resolveGithubAuthorizeUrlOverride(env?)`, `githubOAuthConfigFromEnv(env?)`, `GitHubOAuthProvider`, `TestOnlyProvider`
- `auth/onAccountCreated.ts`: `AccountCreatedContext`, `AccountCreatedHook`, `onAccountCreated` (array)
- `role-settings/types.ts`: `Principal`, `RoleSettingsCtx`, `RoleSchedulerCtx`, `RoleCostLine`, `RoleSettingsEntry`, `RepoGuardSettings`
- `role-settings/list.ts`: `listRoleSettings(ctx, repoId)`
- `role-settings/setMode.ts`: `SetRoleModeInput`, `setRoleMode(ctx, input)`
- `role-settings/guardSettings.ts`: `getRepoGuardSettings(ctx, repoId)`, `SetRepoGuardSettingsInput`, `setRepoGuardSettings(ctx, input)`
- `role-settings/scheduler.ts`: `isRoleRunnable(ctx, accountId, repoId, role)`, `SkippedBudgetEntry`, `listSkippedForBudget(ctx, accountId)`
- `role-settings/auditLog.ts`: `writeRoleSettingsAuditLog(client, accountId, actor, action, payload)`
- `role-settings/internal.ts`: `getRepoSettingsOrNotFound(client, repoId)`, `assertRepoExists(client, repoId)`
- `role-settings/errors.ts`: re-exports `NotFoundError`/`ForbiddenError` from `tenancy/errors.ts`, plus `InvalidRoleSettingsInputError`
- `role-settings/costModel.ts`: `MEDIAN_COST_SEED_USD_PROVISIONAL`, `SeedTier`, `medianCostSeedUsd(defaultModel)`, `tierMonthlyWorkload(plan)`, `PlanTier`, `normalizePlanTier(rawPlan)`, `WEEKLY_RUNS_PER_MONTH`, `runsPerMonthSeed(mode, plan)`, `formatCostLine(monthlyUsd)`, `TOKEN_COVERAGE_CAVEAT`, `roundUsd(value)`
- `tokens/service.ts`: `Scope`, `MembershipRole`, `ROLE_RANK`, `assertScopesAllowedForRole(scopes, role)`, `expiresAtFromDays(days?)`, `InsertApiTokenParams`, `InsertedApiToken`, `insertApiToken(pool, params)`, `ApiTokenListRow`, `ListApiTokensInput`, `ListApiTokensResult`, `listApiTokens(pool, input)`, `RevokeReason`, `revokeToken(...)`, `revokeTokensForCreatorChange(client, accountId, targetUserId, reason)`, `revokeAllMine(pool, accountId, userId)`. `InsertApiTokenParams` also takes an optional `delegation: { repoId, clientId }` for the assistant's delegation token: `insertApiToken` checks the repo is visible to the account (another account's repo is not found), stores `delegated`, `repo_id` and `client_id`, clips the expiry to one hour from the database's clock, and returns the stored `expiresAt` (#687)
- `stats/read.ts`: `StatsReadCtx`, `GetStatsInput`, `GetStatsResult`, `getStats(ctx, input)`, `TimelineTransition`, `GetWorkItemTimelineResult`, `getWorkItemTimeline(ctx, workItemId)`
- `runs/read.ts`: `RunsReadCtx`, `RunDTO`, `getRun(ctx, id)`, `ListRunsInput`, `ListRunsResult`, `listRuns(ctx, input)`
- `engine/stopFailed.ts`: `startFailedOf(job, { heardAt })` derives the repo's `start_failed` from its newest start job. A start that failed before the engine was last heard from (a session heartbeat; a host started by hand writes no job) is stale news and is hidden, while one newer than the last word still shows (#1709). `engine/panels.ts` passes the repo's last heartbeat as `heardAt`.
- `engine/panels.ts`: `readEngineRepos`, `readAgents`, `readLanes`, `readGates`, `readAsks`, `readLog`, `readRepoStats`, `livenessOf`, `agentStateOf`, `LIVE_WITHIN_S`, `UNKNOWN_AFTER_S`
- `memory/syncIntake.ts` (D#601 memory sync): `ingestMemorySync(input)` turns the memory files a runner found on its machine (name, sha256, kind, body, why) into `proposed` cards through the same `ingestOne` the run intake uses, so the secret scan, the 1 KiB body, the duplicate check and the 20-pending cap are the intake's own. The scope is always `repo`, resolved from the cloud's own placement rows and never from the files; the author kind is `runner_agent`; provenance holds the file name and sha256, never text or a directory (and, from #1757, the id of the runner that sent it, taken from the verified signature as the `runnerId` the caller passes in, so the Memory queue can name the server); words a person rejected in the last 90 days (`MEMORY_SYNC_REJECTED_WINDOW_DAYS`) come back as `previously_rejected`. It returns one fixed word per file, never a byte of its text.
- `engine/read.ts`: `readEngineUsage`, `readEngineAgentStats`, `engineApiEquivalentUsd`
- `engine/plan.ts`: `readEnginePlan(client, repoId, accountId)`, `getEnginePlan(ctx, repoId)`, `EnginePlanView`
- `work-items/read.ts`: `WorkItemsReadCtx`, `WorkItemDTO`, `getWorkItem(ctx, id)`, `ListWorkItemsInput`, `ListWorkItemsResult`, `listWorkItems(ctx, input)`

## How it works

`tenancy/withTenant.ts` is a one-line re-export of `@fx/db`'s `withTenant`
rather than a reimplementation, kept as the one sanctioned way an
`app_user`-scoped query runs from inside this package. `withPlatformOps`
is the `platform_ops`-role sibling: it never sets `app.account_id`/
`app.user_id` (that role's RLS policies are all unconditional), but still
wraps `fn` in a transaction and always releases the connection. Every
caller must already be connected as `platform_ops`; the function itself
does not check the role, relying on the database's own grants.

`authorize.ts`'s `requireOwnerOrAdmin`/`requireOwner` are the shared gates
every owner/admin-only mutation in this package (and in `@fx/billing`, via
a deep import) calls rather than re-deriving the rule. `membership.ts`'s
`setMemberRole`/`removeMember` layer extra rules on top: granting or
revoking the owner role additionally requires the acting user to already
be an owner, and removing an account's last owner is refused -- both
checked after locking every `owner` row for the account with
`SELECT ... FOR UPDATE` so two concurrent demotes of two different owners
can't both observe the same stale owner count. Both functions also now
revoke, in the same transaction as the role change or removal, every
still-live API token the target created (`tokens/service.ts`'s
`revokeTokensForCreatorChange`, `#158`): `setMemberRole` revokes on any
decrease in `ROLE_RANK` (a promotion or same-rank change revokes
nothing), and `removeMember` revokes before its own `DELETE` so the
audit write's actor lookup still finds the acting user's own membership
row even on a self-removal. After the transaction commits, both also call `revokeRunnerWake` (`packages/core/src/pendingWork.ts`) with the runners the database trigger revoked, so their wake allow records are dropped; it never throws (#425). `scopedAccess.ts`'s
`getTenantRowOrNotFound` additionally re-checks that the caller is still
an active member of the account before returning a row, since a 30-day
session cookie cannot itself be revoked server-side if the caller was
removed from the account after it was issued.

`auth/sessionCookie.ts` is the only code that reads the session cookie from a request: the Next middleware, the session guard, the sign-out and RUM handlers and the `/api/v1` principal all pass it the raw Cookie header. It counts every piece of the header whose name (trimmed) is the session cookie's name. None is `absent`; one is `one` with its percent-decoded value (or `undecodable` for a malformed `%` escape); more than one is `ambiguous`, which every caller refuses with a 401 rather than choosing a copy. `hasSessionCookie` is true for anything but `absent`, which is what the CSRF rules mean by "a cookie was sent".

`auth/session.ts` signs and verifies a JWT-based session cookie
(`__Host-fx_session`) with an idle deadline and a separate absolute
deadline that no refresh can extend; `verifySession` never throws for a
bad cookie, only returns `null`. `refreshSession` re-signs the same
session with its idle deadline advanced; at HEAD it is called from
`apps/web/lib/shell/session-guard.ts`, whose own comment describes wiring
a successful session check into that refresh -- `session.ts`'s file-level
comment that nothing calls `refreshSession` yet is stale relative to that
caller.

`auth/identity.ts` finds-or-creates a `users` row from a GitHub identity,
generating the row's id in application code (rather than reading it back
via `INSERT ... RETURNING`, for the RLS-`RETURNING` reason `@fx/db`'s
`withTenant` documents) and always running under `withPlatformOps` since
identity lookups happen before an account context exists. `signUpOrSignIn`
signs an existing identity in against its first membership, or creates a
brand-new account (as sole owner) for a first-time identity, in the same
transaction as every `onAccountCreated` hook. `createAccountForNewOwner`'s
`INSERT` sets no `status` literal
(D#69, `packages/db/migrations/0606_derived_account_status.sql`): with no
`stripe_customer_id` yet, the
database's own `accounts_derive_status` trigger computes `unsubscribed`
for the new row regardless of the column's default, rather than this
package asserting a status value itself. `auth/onAccountCreated.ts`
exports that hook array as an empty array at HEAD -- `test/pg/identity.test.ts`
is the only thing that currently pushes a hook onto it, for its own test.

`auth/invitations.ts` stores only a hash of a single-use invitation token
(the raw token is generated and returned once, at creation); accepting one
checks the raw token, that it is unexpired and unaccepted, and that the
signed-in identity's own email matches the invitation's email, all before
inserting a membership row -- and, for an owner-role invitation, also
re-checks that whoever created it is still an owner of the account at
accept time, since an invitation can sit open long enough for that to have
changed.

`role-settings/list.ts`'s `listRoleSettings` returns one entry per role in
`@fx/roles`' manifest, each with its currently configured mode (or the
manifest default) and a cost line computed by `costModel.ts`: the median
cost per run comes from the tenant's own ledger once it has at least 10
runs for that role, and from a fixed per-model-tier seed value before
that. The plan used for the seed run counts is the account's effective plan: the plan on the record only while a hosted plan is paid for, otherwise the entry (starter) tier (`effectivePlan` from `@fx/plan-data`, #1484). The seed figures (median cost per run by model tier, each plan's
assumed monthly workload) are private plan data read through
`@fx/plan-data` on each call, and `MEDIAN_COST_SEED_USD_PROVISIONAL`
marks them as placeholders rather than a finished pricing cut.
`role-settings/setMode.ts`'s `setRoleMode` validates the requested mode
against the role's own allowed modes before opening a transaction, then
requires the caller to be owner/admin, writes `role_settings`, and records
an audit-log row through `role-settings/auditLog.ts`'s
`writeRoleSettingsAuditLog` -- which itself calls a database function
(`audit_write`) that derives the account and actor from the session's own
connection state rather than trusting its arguments, so those two
parameters exist only for call-site compatibility.
`role-settings/scheduler.ts`'s `isRoleRunnable` is the read-only half of
the scheduling contract role-settings can honestly claim: a role in `off`
mode is never runnable; anything past that (a weekly cadence, or
restricting to certain kinds of work) belongs to the scheduler component
itself, not to this package.

## Data it touches

See [`../data-model.md`](../data-model.md) for the full table list. This
package reads/writes `account_members`, `users`, `accounts`, `invitations`,
`role_settings`, `repos`, and `audit_log` (indirectly, via `audit_write`);
its cost-estimate code (`role-settings/costModel.ts`, `role-settings/list.ts`)
also reads `agent_runs` and `ledger` to compute a tenant's own median run
cost once enough runs exist. `tokens/service.ts` reads/writes `api_tokens`
(minting, listing, revocation) and reads `accounts.status` to refuse
minting for an inactive account; `stats/read.ts` reads
`v_kpi_work_items`/`v_kpi_runs`/`installations` and carries `n_person_change_requests`, so a person's request for changes stays out of the review-verdict KPIs (#432); `runs/read.ts` and
`work-items/read.ts` read `agent_runs` and `work_items` respectively. A run row now carries `work_item` (issue number and a cleaned title, or null when the run has none or row security hides the item), and `listRuns` takes a `role` filter next to `status` (#960). `getStats` returns `engine_api_equivalent_usd` next to `runner_api_equivalent_usd`, read from `engine_agent_usage` and kept out of every cost KPI (#1003). `engine/` reads `engine_bridge_repos`, `engine_sessions`, `engine_agents`, `engine_lanes`, `engine_gate_receipts`, `engine_asks`, `engine_events`, `engine_agent_usage` (migration 1027), `engine_repo_controls` (migration 1031) and `engine_decisions` with `engine_decision_answers` (migration 1030) and the plan snapshot tables (migration 1032). The run column list in `tenancy/scopedAccess.ts` also includes `runner_protocol_version`, recorded at claim time (#977). A run refused for spend carries a fixed `failure_reason` code, derived on read by `runs/refusal.ts` (#898). A run on a member's plan counts as claim-approved only when its `runner_run_on_member_plan` receipt has actor `policy`, so a Yes answered in Needs you is not mistaken for the claim's (#718). `WorkItemDTO` gains `parent_issue_number` for a planned PR child (the issue number of its parent, which a card needs to offer Approve, #839) and `context_pct`, the whole percent of the context window the item's newest running run has filled, shown only from the warning level and derived on every read from the run's figure row (#743). `WorkItemDTO` also gains `closed_at`, the ISO instant of the item's newest `closed` transition, derived per read and never stored, null for every other stage (#1004).

`setup-requests/` (D#598 P8a) reads and writes `setup_requests` (migration 0856): `kinds.ts` is the closed list of six step kinds, the
plain-text limits, the provider-link host list (github.com, vercel.com) and the fixed title templates; `store.ts` proposes, lists,
withdraws and marks done a request, keeps the derived public/private drift request in step with current state, and answers `setupHoldFor`
(whether a request holds a work item: open holds it, withdrawn holds it until a person's next advance, done releases it) and `setupPauseFor`
(that hold plus the open request behind it, which the work-item activity read carries so the Pipeline card shows its status sentence). A request has
no value field; text shaped like a credential is refused before the write.

The same folder carries the check (D#598 P8b). What resumes an item, and when:

- **A person's Mark done** (`markDone.ts`) closes the request and files one `advance_work_item` restart for its work item in the same
  transaction; the run action does the restarting and refuses to start a second run. The restart's idempotency key is built from the
  request id and the time that open generation was closed, so a second press, a retry or a restarted worker never starts a second run,
  and a request that was put back and closed again files a new one. A request with an automatic check is then checked at once, while a
  credential source is bound: if the check says "not yet" the request is open again (or folds into a newer open request for the same
  step), the item is held again, and the request reads "We checked and it isn't done yet: ..." with the check's reason. A provider that
  cannot be reached never puts a request back; the person's word stands.
- **The check sweep** (`checkSweep.ts`, the once-a-minute cron behind the pending-work marker; the cross-account list is migration 0874's
  `setup_request_list_due`) looks at open requests that name an automatic check and, when the check passes, closes the request as
  `check_passed` and files the same restart. It lists open requests only, which is why Mark done runs its own check.
- **No credential source is bound yet** (the customer's Vercel connection is a later row), so today nothing is checked and nothing
  resumes by itself: a request says "We can't check this one for you" and a person's Mark done is the way on.
- **The interval is a normal-case figure, not a guarantee.** The sweep runs only when the marker says there is work; if the marker is
  lost, the worst case is the platform's standard backstop interval.

`copy.ts` holds the sentences (one constant each, filled only from structured fields and a closed list of reason codes), and
`statusSentence` derives the line a request shows from its row on every read; the API returns it as `status_sentence`, with
`check_interval_seconds`. Migration 0877 adds the one stamp that sentence 4 needs (`repaused_at`).

## Security notes

See [`../security.md`](../security.md) for the tenant-isolation model this
package builds on. Notable gates implemented here: `tenancy/authorize.ts`'s
owner/admin requirement for role-affecting mutations, with an additional
owner-only requirement specifically for granting/revoking the owner role
itself (`tenancy/membership.ts`, `auth/invitations.ts`); a floor against
demoting or removing an account's last owner; and `auth/provider.ts`'s
`TestOnlyProvider`, which refuses to construct at all unless
`FX_ENABLE_TEST_AUTH=1` is set, and refuses unconditionally when
`NODE_ENV=production` or a `VERCEL_ENV` value is present, so a real
deployment cannot enable it by accident. `auth/provider.ts`'s
`resolveGithubAuthorizeUrlOverride` (`#114`) reuses that exact same
gating for a second, narrower purpose: substituting a local fake for
GitHub's own OAuth authorize URL in a local milestone run. It reads
`FX_GITHUB_AUTHORIZE_URL` only when `FX_ENABLE_TEST_AUTH=1`, and still
refuses when `NODE_ENV=production` or `VERCEL_ENV` is set, so
`GitHubOAuthProvider.getAuthorizationUrl` falls back to the real
`GITHUB_AUTHORIZE_URL` in any deployed environment even if the override
env var is left set by mistake.

## Tests

`packages/core/test/` splits into `unit/` (pure logic: authorization
gates, session signing/verification against an injectable clock, the
GitHub OAuth provider, the cost-estimate formulas, and a static scan that
nothing under `src/` calls a pool's `.query` directly outside the two
`withTenant`/`withPlatformOps` entry points) and `pg/` (identity, invitation,
membership, and role-settings flows against a real database). `pnpm test`
runs vitest with its own `globalSetup` (`test/globalSetup.ts`), which
provisions a shared ephemeral Postgres cluster the same way `@fx/db`'s does
(via the same `test/support/ephemeral-pg.ts` helper) and disables file
parallelism, since `test/pg/**` shares one database and two seeded tenant
accounts across files. The config also sets `minWorkers: 1`, so `vitest run --maxWorkers=N` works
alone (#1770).

## Known gaps

- `auth/onAccountCreated.ts` is an empty hook array at HEAD; nothing
  registers a real hook against it outside its own test.
- `auth/session.ts`'s own comment says nothing calls `refreshSession` yet;
  `apps/web/lib/shell/session-guard.ts` does call it at HEAD (see "How it
  works" above) -- the comment is stale relative to the code.
