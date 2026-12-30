# Architecture

How the workspace projects depend on each other, how a request moves from a browser to Postgres, and how a work item moves from a Spec to a merged pull request.

Sources:
- `pnpm-workspace.yaml`
- `apps/web/package.json`
- `packages/release-verify/package.json`
- `apps/web/middleware.ts`
- `apps/web/lib/shell/csrf.ts`
- `packages/core/src/auth/session.ts`
- `packages/db/src/withTenant.ts`
- `packages/db/migrations/0001_core.sql`
- `packages/core/src/work-items/stages.ts`
- `packages/pipeline/src/build/stageMachine.ts`
- `packages/pipeline/src/build/mergeGate.ts`
- `packages/pipeline/src/build/authorTrust.ts`
- `packages/pipeline/src/review/mergeGateRun.ts`
- `packages/pipeline/src/review/gate1Attest.ts`
- `packages/pipeline/src/review/gate1Creator.ts`
- `packages/pipeline/src/review/gate1QueueEntry.ts`
- `packages/pipeline/src/review/queueJump.ts`
- `packages/pipeline/src/build/githubMergePort.ts`
- `packages/pipeline/src/build/checkRunSettle.ts`
- `packages/pipeline/src/mergeQueue/policy.ts`
- `packages/pipeline/src/mergeQueue/mergeLease.ts`
- `packages/pipeline/src/mergeQueue/tick.ts`
- `packages/runner-cloud/src/executionMode.ts`
- `packages/runner-cloud/src/localOnlyGithub.ts`
- `packages/runner/src/vercelSandboxPort.ts`
- `packages/runner/src/recordParser.ts`
- `packages/runner-protocol/src/envelope.ts`
- `packages/api/src/routes/assistant.ts`
- `packages/api/src/assistant/turn.ts`
- `packages/core/src/assistant/tools.ts`
- `packages/core/src/assistant/conversations.ts`
- `infra/sandbox-image/Dockerfile`
- `infra/sandbox-image/versions.lock.json`
- `packages/worker/src/verifyStage.ts`
- `packages/worker/src/verifyRun.ts`
- `packages/core/src/verify/rows.ts`
- `packages/core/src/verify/signIn.ts`
- `packages/core/src/verify/startApps.ts`
- `packages/fx-runner/src/vm/bootFacts.ts`
- `packages/fx-runner/src/daemon/appBackendAdvertise.ts`
- `packages/api/src/appBridge/relay.ts`
- `packages/fx-runner/src/vm/sandboxd/live.ts`
- `packages/fx-runner/src/vm/workspace/crossing.ts`
- `packages/fx-runner/src/vm/workspace/guestCheck.ts`
- `packages/fx-runner/vmhelper/README.md`
- `apps/web/app/api/v1/[...path]/route.ts`
- `packages/runner-cloud/src/executionMode.ts`
- `packages/fx-runner/bin/fx-runner.mjs`
- `packages/hetzner/src/fake.ts`
- `packages/fx-runner/src/commands/run.ts`
- `packages/api/src/sse/nudge.ts`
- `packages/worker/src/compositionRoot.ts`
- `packages/hetzner/package.json`
- `packages/hetzner/src/probe.ts`
- `packages/core/src/verify/settings.ts`
- `packages/core/src/verify/bugItem.ts`
- `.github/workflows/ci.yml`
- `scripts/ci/rollup-position.mjs`
- `scripts/ci/same-tree.mjs`
- `packages/fx-runner/src/daemon/workspacePruner.ts`

## The two planes

The product lives in two repositories that hold the same product tree:

- The **code plane** is this public repository. All product code, pull requests, reviews, gate labels and CI live here.
- The **discussion plane** is a private repository. It holds planning and the team's own tooling, plus a small overlay of paths that never leave it. Its product tree is a copy of this one's `main`, kept in step by a sync after each merge here.

A product change is therefore one pull request on the code plane. A change that touches only overlay paths is a pull request on the private plane. The `pr-gates` job in `.github/workflows/ci.yml` runs only on public pull requests: it checks what the pull request body may cite and that the diff adds no overlay path. On the private repository, a pull request that changes only overlay paths skips the product suite and runs a smaller check instead; its jobs still finish `success` under their real names, because the merge gate refuses a required check that concluded `skipped`. A merge-queue run does the same when its tree is byte-identical to a pull request head that already carries the cloud's `fx-gate1` success: the `Same tree` step (`scripts/ci/same-tree.mjs`) proves that, and anything it cannot prove, or a queue group of several pull requests, runs the full suite (#923). A dormant `Rollup` step (`scripts/ci/rollup-position.mjs`, active only while the repository variable `ROLLUP_ENABLED` is `true`) lets a queue entry that has another entry on top of it wait rather than run the suites, and ends it as a success only once its own pull request is merged (#939).

## Dependency direction

Every edge below is a real `dependencies` entry in the source project's `package.json`; test-only edges (`devDependencies`) are left out. `@fulcrumaxe/runner-protocol` is the message schema shared between the cloud and a customer-side runner. `@fulcrumaxe/release-verify` (#1174) holds the one TUF client and the one `install.sh` renderer; the runner uses it for its own updates and `apps/web` for `/install.sh`, so neither imports the other. `apps/gh-proxy` depends on `web`, the app, for its route handlers.

| Project | Depends on |
|---|---|
| `apps/gh-proxy` | `@fx/db`, `@fx/github`, `@fx/net-guard`, `@fx/runner`, `web` |
| `apps/live-e2e` | `@fulcrumaxe/runner-protocol` |
| `apps/ops` | `@fx/db`, `@fx/features`, `@fx/telemetry` |
| `apps/web` | `@fulcrumaxe/release-verify`, `@fulcrumaxe/runner-protocol`, `@fx/api`, `@fx/billing`, `@fx/core`, `@fx/db`, `@fx/design`, `@fx/features`, `@fx/gh-policy`, `@fx/github`, `@fx/hetzner`, `@fx/model-connection`, `@fx/net-guard`, `@fx/partners`, `@fx/pipeline`, `@fx/plan-data`, `@fx/reconcile`, `@fx/runner`, `@fx/runner-cloud`, `@fx/scaleway`, `@fx/spend`, `@fx/telemetry`, `@fx/webhooks`, `@fx/worker` |
| `packages/api` | `@fulcrumaxe/runner-protocol`, `@fx/billing`, `@fx/core`, `@fx/db`, `@fx/decisions`, `@fx/discussions`, `@fx/features`, `@fx/hetzner`, `@fx/interview`, `@fx/model-call`, `@fx/model-connection`, `@fx/model-router`, `@fx/pipeline`, `@fx/plan-data`, `@fx/receipts`, `@fx/runner-cloud`, `@fx/scaleway`, `@fx/sitekit-pipeline`, `@fx/sitekit-publish-gates`, `@fx/spend`, `@fx/telemetry`, `@fx/webhooks` |
| `packages/app-manifest` | `@fx/app-connections` |
| `packages/artifact-builder` | `@fx/app-manifest`, `@fx/db`, `@fx/model-call` |
| `packages/billing` | `@fx/core`, `@fx/spend`, `@fx/telemetry` |
| `packages/core` | `@fulcrumaxe/runner-protocol`, `@fx/db`, `@fx/decisions`, `@fx/features`, `@fx/plan-data`, `@fx/roles`, `@fx/runtime`, `@fx/stats`, `@fx/trust` |
| `packages/db` | `@fx/app-manifest`, `@fx/decisions`, `@fx/telemetry` |
| `packages/discussions` | `@fx/core`, `@fx/plan-data`, `@fx/runtime` |
| `packages/env-build` | `@fx/env-presets`, `@fx/env-spec` |
| `packages/env-network` | `@fx/env-spec` |
| `packages/env-orchestration` | `@fx/env-build`, `@fx/env-network`, `@fx/env-presets`, `@fx/env-spec` |
| `packages/env-presets` | `@fx/env-spec` |
| `packages/features` | `@fx/db` |
| `packages/fx-runner` | `@fulcrumaxe/release-verify`, `@fulcrumaxe/runner-protocol` |
| `packages/gh-policy` | `@fulcrumaxe/runner-protocol` |
| `packages/github` | `@fulcrumaxe/runner-protocol`, `@fx/app-manifest`, `@fx/core`, `@fx/db`, `@fx/features`, `@fx/gh-policy`, `@fx/net-guard`, `@fx/runner`, `@fx/telemetry`, `@fx/trust` |
| `packages/hetzner` | `@fx/net-guard` |
| `packages/interview` | `@fx/core`, `@fx/db`, `@fx/trust` |
| `packages/model-call` | `@fx/model-connection`, `@fx/runtime` |
| `packages/model-connection` | `@fx/core`, `@fx/db`, `@fx/telemetry` |
| `packages/model-router` | `@fx/db`, `@fx/roles`, `@fx/runtime`, `@fx/spend` |
| `packages/notify` | `@fx/db`, `@fx/net-guard` |
| `packages/partners` | `@fx/design` |
| `packages/pipeline` | `@fulcrumaxe/runner-protocol`, `@fx/core`, `@fx/discussions`, `@fx/runner`, `@fx/spend`, `@fx/telemetry`, `@fx/trust` |
| `packages/receipts` | `@fx/core`, `@fx/db`, `@fx/decisions`, `@fx/github`, `@fx/spend` |
| `packages/reconcile` | `@fx/db` |
| `packages/release-verify` | `@fx/net-guard` |
| `packages/runner` | `@fulcrumaxe/runner-protocol`, `@fx/core`, `@fx/features`, `@fx/net-guard`, `@fx/runtime`, `@fx/spend`, `@fx/telemetry` |
| `packages/runner-cloud` | `@fulcrumaxe/runner-protocol`, `@fx/core`, `@fx/db`, `@fx/decisions`, `@fx/gh-policy`, `@fx/model-connection`, `@fx/plan-data`, `@fx/runner`, `@fx/telemetry` |
| `packages/runtime` | `@fulcrumaxe/runner-protocol` |
| `packages/scaleway` | `@fx/hetzner`, `@fx/net-guard` |
| `packages/sitekit-checks` | `@fulcrumaxe/runner-protocol` |
| `packages/sitekit-pipeline` | `@fx/sitekit-claims`, `@fx/trust` |
| `packages/sitekit-publish-gates` | `@fulcrumaxe/runner-protocol`, `@fx/sitekit-checks`, `@fx/sitekit-claims`, `@fx/sitekit-template` |
| `packages/sitekit-template` | `@fx/design`, `@fx/sitekit-claims` |
| `packages/spend` | `@fx/core`, `@fx/features`, `@fx/plan-data` |
| `packages/telemetry` | `@fx/runtime` |
| `packages/visual-qa` | `@fx/model-call`, `@fx/model-connection`, `@fx/net-guard` |
| `packages/webhooks` | `@fx/core`, `@fx/db`, `@fx/model-connection`, `@fx/net-guard`, `@fx/telemetry` |
| `packages/worker` | `@fulcrumaxe/runner-protocol`, `@fx/app-manifest`, `@fx/core`, `@fx/db`, `@fx/decisions`, `@fx/features`, `@fx/github`, `@fx/model-connection`, `@fx/model-router`, `@fx/net-guard`, `@fx/notify`, `@fx/receipts`, `@fx/roles`, `@fx/runner`, `@fx/spend`, `@fx/telemetry`, `@fx/trust` |

Leaves with no internal runtime dependency: `apps/live-sink`, `apps/workspace`, `packages/api-client`, `packages/app-connections`, `packages/cli`, `packages/decisions`, `packages/design`, `packages/env-spec`, `packages/net-guard`, `packages/plan-data`, `packages/roles`, `packages/runner-protocol`, `packages/sitekit-claims`, `packages/stats`, `packages/test-guard`, `packages/trust`. This table is the `dependencies` entries of each `package.json`.

`packages/hetzner` (`@fx/hetzner`, #1030) is a typed, strict client for the Hetzner Cloud API: locations, server types, pricing, servers, firewalls, SSH keys and actions, with bounded timeouts and retries, rate-limit headers honoured and an idempotent server create (`packages/hetzner/src/client.ts`). Its host is resolved through `@fx/net-guard`, and its token is scrubbed from every error. `packages/api` and `apps/web` depend on it. `packages/api` uses `createHetznerCredentialProbe` to check a customer's token before it is stored (`packages/hetzner/src/probe.ts`, #1057), and `packages/api/src/machines/servers.ts` and `lifecycle.ts` quote, create, follow and delete a server with the person's own token (#1177, #1182); `apps/web` serves the staging fake (below). Its tests run against a strict local fake over real TLS. A second fake, `packages/hetzner/src/fake.ts`, is served by the web app at `/api/_fake/hetzner` only when `FX_MACHINE_PROVIDER_FAKE=1` on a deployment whose `FX_DEPLOY_KIND` is `staging`, so staging can run the whole client path with no real account (the fake answers prices with 16 decimals, as Hetzner does) (`apps/web/app/api/%5Ffake/hetzner/[...path]/handler.ts`, #1196). A server the cloud rents is created from the image `debian-13` (`SERVER_IMAGE`, #1805; it was `ubuntu-26.04`), and the fake's snapshots say Debian too. `packages/test-guard` is wired into every project through `vitest.workspace.ts`'s `setupFiles` (a test-runtime path reference, not a `package.json` dependency). `packages/doc-templates` is a private package left out of the workspace in `pnpm-workspace.yaml`, so the public lockfile carries no importer for it.

## Request flow

For a request that reaches a tenant table:

1. A browser request hits `apps/web`. `apps/web/middleware.ts` runs an ordered list of steps before any route handler sees the request: it classifies CSRF risk from which credentials are present (`csrfStep`, in `apps/web/lib/shell/csrf.ts` — a cookie-only mutation is rejected unless `Sec-Fetch-Site: same-origin` or a matching `Origin` is present), reads the session cookie with the one strict parser in `@fx/core` (`auth/sessionCookie.ts`, shared with the API dispatcher; a Cookie header that names the session cookie twice is refused) and verifies it (`@fx/core`'s `verifySession`) and exposes the decoded identity to the route as request headers, and rewrites shell session paths.
2. A route handler under `apps/web/app/api/**` calls into a package. The `/api/v1/*` routes all go through one dispatcher in `@fx/api` (a few route files, such as the assistant's, only raise the function duration); `@fx/core` does auth, session and work-item reads, `@fx/billing` the Stripe webhook, `@fx/db` tenant-scoped reads and writes.
3. Any tenant-scoped query goes through `packages/db/src/withTenant`, which opens a transaction and runs `SET LOCAL app.account_id` (and, where a caller passes one, `app.user_id` and `app.token_id` for a request authenticated by an API token rather than a session cookie) via a parameterized `set_config` call, then resets all three on the way out — never a plain `SET`, so a value can't leak onto a connection the pool hands out next.
4. Postgres evaluates each tenant table's row-level-security policy against that session-local `app.account_id`. `packages/db/migrations/0001_core.sql` defines these policies and enables `FORCE ROW LEVEL SECURITY` on every tenant table, so even the migration owner role can't bypass them. Newer tables follow the same pattern; where a write must be more than a tenant member may do, it goes through a `SECURITY DEFINER` function instead of a table grant (see [the data model](data-model.md#rls-conventions)).

`middleware.ts` runs on the Edge runtime, which has no Postgres connection, so its session check is a cryptographic/expiry check only — it can't see a revoked ("sign out everywhere") session. A Node-runtime route handler that needs revocation-aware identity goes through `apps/web/lib/shell/session-guard.ts`'s `resolveActiveSession` instead, which does reach the database.

## Pipeline

A work item moves through the stages in `packages/core/src/work-items/stages.ts`: `triaged`, `discussing`, `spec_ready`, `in_progress`, `pr_opened`, `changes_requested`, `review_passed`, `needs_human`, then one of the terminal stages `merged`, `closed_unmerged` or `closed`. The driver is deterministic code: a workflow in `apps/web/workflows/` advances an item and `packages/pipeline` holds the steps. No model decides whether an item moves on.

1. **Build.** At `spec_ready` the executor role runs (`packages/pipeline/src/build/stageMachine.ts`). A Spec that plans several pull requests becomes child items, each built on its own branch and stacked on its one open dependency. On a repository whose code lives on both planes, the build publishes a public pull request and keeps the private one as a paired copy. The public pull request's title comes from the item's title, so for an item made from a proposal the proposal's title can become public.
2. **Review.** At `pr_opened` the required reviewers run for the item's tier (`requiredReviewers.ts`). Their verdicts come back as envelopes (below) and are recorded as labels and driver events. A failing verdict starts a fix round, bounded by the repository's settings.
3. **CI wait.** The review round waits for the pull request's CI on the exact head it reviewed (`packages/pipeline/src/review/ciWait.ts`) and says why it is still waiting. On a repository listed in `FX_GATE1_ATTEST_REPOS` the cloud also posts the `fx-gate1` status itself, see the next section.
4. **Merge gate.** `runMergeGate` (`packages/pipeline/src/build/mergeGate.ts`, `review/mergeGateRun.ts`) is the only place the product merges; a repo-wide test (`packages/pipeline/test/build/mergeCallSites.test.ts`) fails if any other file can call the merge. It returns either a merge or a list of fixed stop reasons. It checks the reviewers' verdicts on the current head, CI, mergeability, whether the pull request's author is one the platform merges for, ordered files (so a numbered file can't merge out of order), and the repository's merge dial. A merge by policy leaves a receipt. When the settings and the merge dial would allow an automatic merge and only the repository's visibility (not clearly private) holds it, the stop reason is `public_repo_clamp` and not `auto_merge_not_allowed`; the merge is held either way, and the Pipeline app words it as a hold for a person instead of an auto-merge (`packages/pipeline/src/build/mergeGate.ts`, `packages/pipeline/src/review/mergeGateRun.ts`, #1303). Two details: green CI on the head covers an acceptance tester whose latest run succeeded with the verdict `unverifiable`, provided the repository has CI of its own and not only the cloud's review status (#909); and a repository whose own CI is still running does not also get `repo_ci_missing`, which only a person could fix (#833). Every reader of check runs treats a run that has both a conclusion and a completion time as finished, whatever its `status` still says (`packages/pipeline/src/build/checkRunSettle.ts`, #821). The gate's recorded answer after a go order is keyed per merge order, not per head, so a second order on the same head leaves a fact of its own (`packages/pipeline/src/review/mergeGateRun.ts`, #979).
   A person holds the app's merge by putting the label `do-not-merge` or `wip` on the pull request (GitHub lets triage access and above do that). A label can only hold; it never releases anything. The gate reads it with the pull request and again right before it merges or enqueues, answers `label_hold`, and is asked again when the label comes off, with no new review. For an item with a private and a public pull request, a label on either one holds. An answer from GitHub that does not list the labels is refused, not read as none. A label hold is asked about again only when a hold label comes off or a check run of the repository finishes (for a check, at most one look every few minutes), never on a commit status (the gate posts one itself), and a held run writes no status that is already on the commit. If GitHub's delivery of the removal is lost, a person presses Check the merge; in the app's queue the sweep's hourly backstop looks. In the app's own queue a held entry keeps its place and the entries behind it go on. A label set after the pull request is already in GitHub's merge queue or on auto-merge makes the app take its own entry, or its own auto-merge, back; it goes in again once the label is off. A plan write-back pull request reads the labels right before the app merges it; the merge of an engine update's pull request does not read them. **The limits:** the take-back can come too late, or GitHub can refuse it, for example when the merge is already under way; the card then says the label does not hold it and it may still merge. Only what the app itself armed is taken back: what a person queued or armed stays.
5. **Merge queue.** Where GitHub's merge queue is on, the gate puts the pull request in the queue instead of merging directly. `packages/pipeline/src/mergeQueue/` keeps one row per entry (`merge_queue_entries`), holds at most one merge in flight per repository through a database-enforced slot with a lease (300 s, renewed by every step), refreshes a head that fell behind, waits for CI, and starts a conflict, renumber or delta-review round (an agent run) when needed, releasing the slot while that run works. A per-repository lease (`mergeLease.ts`, `repo_merge_leases`) keeps a direct merge and the queue's slot from running at once on one repository. When the cloud's own gate enqueues a pull request it may ask GitHub for the front of the queue (`packages/pipeline/src/review/queueJump.ts`, #944): only in a repository listed in `FX_GATE1_ATTEST_REPOS`, only while `FX_QUEUE_JUMP` is unset, empty or `on` (any other value, `off` included, turns the jump off), and at most once per repository in `FX_QUEUE_JUMP_MIN_MINUTES` (default 50) because a jump makes GitHub rebuild the entries already running. A jump GitHub refuses is retried once as a plain enqueue (`packages/pipeline/src/build/githubMergePort.ts`), so the pull request only loses its place. A team's own pull request never passes through this code.
6. **Post-merge verify.** Off by default for a repository (`packages/core/src/verify/settings.ts`: `enabled` is false until an owner or admin turns it on). Where it is on, a third pass of the claim verifier's 15-minute tick (`packages/worker/src/verifyStage.ts`) picks up items that the product merged after verification was switched on, within a 24-hour lookback, and opens a verify row for each (`packages/core/src/verify/rows.ts`). The row moves one way: `pending`, `deploying`, `running`, then `verified`, `failed` or `unverified`; the one exception is a running check parked for a new sign-in (below). For one repository it works one row at a time:
   - It places one deploy order for the merge commit, which a runner on the repository's own machine claims, then polls the app's `/api/health` for up to 15 minutes until the reported commit is the merge commit or a genuine sync commit that descends from it. A failed deploy ends the row `unverified: deploy_failed`; an app that never answers ends it `deployment_unreachable`, one that answers with another commit `commit_not_deployed`.
   - Once the commit qualifies (`packages/worker/src/verifyRun.ts`), it starts one `deploy-verifier` job on a runner, with the checkout pinned to the merge commit. A repository that does not run work on a runner ends `unverified: no_browser`. A repository whose daily verify budget is used up holds the row at `deploying` until the next tick.
   - Before a job starts, the stage reads what the account's runners last said about their saved verify sign-in (`packages/core/src/verify/signIn.ts`, #947). When every runner that has said anything reports it `expired` or `missing`, the row is held with the reason `needs_sign_in` instead of starting, since the job would only come back without an account. A runner that never reported (an older build) does not hold a row. If the app turns out not to know the sign-in while the check runs, the row goes back from `running` to `pending` with the same hold and starts again once a runner reports a good sign-in newer than the hold. A row waits at most 24 hours and is parked at most three times before it ends `unverified: sign_in_expired` (`packages/core/src/verify/rows.ts`, `packages/worker/src/verifyRun.ts`).
   - A criterion may carry a `[start: <app id>]` marker naming the first-party app a browser journey opens first. Only ids on a closed list (`packages/core/src/verify/startApps.ts`, #957) are kept, so spec text cannot name a page or a URL. The list now includes the Team app (`team`, #999). The Runners app is now called Machines (#1180); its id is still `runners`. The list also includes the Account app (`account`, #1590) and the Apps window (`custom-apps`, #1643).
   - The tester answers with a JSON envelope of journeys (the Spec's criteria plus the repository's standing journeys), each `pass`, `fail` or `blocked`. The pipeline parses it strictly and decides; a `pass` without a step and an undo check is refused as a hollow pass and the row ends `unverified`, and so is one without a reload, unless the journey is marked view only (a filter, sort or reading, which resets on reload by design) (`isEvidencedPass` in `packages/core/src/verify/rows.ts`, #982).
   - A `failed` row files one bug item, keyed on the row and its first failing journey (`packages/core/src/verify/bugItem.ts`). A row that could not check anything files none. The streak of consecutive `verified` rows is derived from the finished rows: a pass counts, a `failed` or `unverified` row resets it.

### The cloud's own `fx-gate1`

`fx-gate1` is a commit status on a public pull request's head that the repository's ruleset requires. For a cloud item:

- The cloud posts it itself, from a green full-scope run of the public CI on that exact head (`gate1Attest.ts`). It reads only GitHub's own records: which app ran each of the five CI contexts (GitHub Actions only), their start times against the time of the last `ci:full` label event, and the changed paths. A change that touches CI files is refused.
- It posts it for the head of the pull request and also for each merge-queue entry commit (`gate1QueueEntry.ts`): the entry gets success only when its five contexts are green on the entry commit and every pull request ahead of it in the group already carries the cloud's own `fx-gate1` success. When a pull request leaves the queue, merged or dequeued, the entries still queued on that base branch are listed again and re-checked (`listQueueEntryCandidates`, #917).
- An item that was already in flight when the setting went on is attested at the merge gate and at the queue entry too, not only in the review round.
- The merge gate counts `fx-gate1` only when the cloud's App posted it (`gate1Creator.ts` reads who posted it). A status from a person, a token or another app is not counted, and the gate stops with `gate1_status_foreign`.

It is off unless the repository is listed in `FX_GATE1_ATTEST_REPOS` (see [operations](operations.md#settings-an-operator-sets)).

### Where an agent runs

A repository has an execution mode (`repos.execution_mode`, `packages/runner-cloud/src/executionMode.ts`):

- `sandbox`: the cloud runs the agent in a hosted Vercel sandbox (`packages/runner/src/vercelSandboxPort.ts`). Every sandbox is created from one pinned image and with its network policy; a create without a policy is refused before any SDK call.
- `runner_local`: the agent runs on the customer's machine under `packages/fx-runner`. The cloud never receives the repository's contents: every GitHub call the cloud makes about such a repository passes an allowlist of a few fixed calls (`packages/runner-cloud/src/localOnlyGithub.ts`), and the runner checks content and merges the public pull request itself after the cloud's go. A private twin's sync pull request adds two rows used only on the install path: one label (`fx-twin-sync`, made with the setup labels) put on the pull request, and a read of the verified sync commit's changes against its parent (`packages/runner-cloud/src/localOnlyGithub.ts`, #1316). The setup's layout check adds one more row, `A36`, on the same install client: before a setup job is issued the cloud reads the names and kinds of what is at the repository root and in `docs`, `epics`, `.autonomous-team` and `.claude/commands` on the default branch (plus the object id of each file in `docs`, to tell the plan's own PRD from another file). No file content, commit or author is read, and a read that fails is a refusal, never an empty answer (`packages/runner-cloud/src/localOnlyGithub.ts`, `packages/runner-cloud/src/setupLayout.ts`). The one pull request the cloud builds itself for such a repository is the one that takes the engine's files out again (#1193): through the GitHub App it creates one branch (`fx/engine-remove-<version>`), one commit of deletions and one pull request, reading only paths, modes and blob ids. It deletes a file only when the merged install pull request added it and nobody has changed it since; every other file stays and is listed in the pull request's body (`packages/runner-cloud/src/engineRemovalPr.ts`, a separate narrowed allowlist in `localOnlyGithub.ts`). The engine update has its own client, built with `engineUpdate` only, that holds two more rows and nothing else: `A38` reads one file of the customer's repository, the engine's install record at `.autonomous-team/engine-install.json` on the default branch (its size, whether it was cut and its text; a record over `ENGINE_INSTALL_RECORD_MAX_BYTES` reads as unknown), and `A39` sets the title and body of the update's own pull request, only to the fixed texts in `ENGINE_UPDATE_PR_BODIES` (`packages/runner-cloud/src/localOnlyGithub.ts`, #1654); `A40` reads the update's own pull request before the Team card's "Merge update" (state, branch names, head commit, GitHub's mergeable answer and merge state, the head commit's checks rollup and the repository's allowed merge methods; no file, comment or author), and the merge itself is `A10` on a client pinned to that one pull request, head commit and method (D#587, `packages/runner-cloud/src/engineUpdateMerge.ts`).
- `runner_verified`: the agent runs on the customer's machine and the cloud verifies the result.

On the machine the job runs in an OS sandbox today (Linux and WSL2 are supported and macOS is a preview that does not run repository setup code; WSL2 starts only when its live safety probes pass). A claimed job also carries a second, short-lived signature that binds it to the one runner, account, run and lease that claimed it (`job_claim_v1`, `packages/runner-protocol/src/jobSignature.ts`, `packages/worker/src/compositionRoot.ts`): a runner at protocol 29 or later refuses a job without a valid binding (`job_binding_invalid`) and the cloud sends older runners the unbound shape. The runner starts the programs that build that sandbox, and the ones that start before it, only from copies nobody but root (or, for a user's own package manager or interpreter, the login user) can change: `bwrap` and `socat` for a job's shell sandbox, reached through links in a directory the runner makes and puts at the front of the agent's search path (`packages/fx-runner/src/sandbox/toolShims.ts`, #1790; the person's take-over session gets the same directory, #1796), `bwrap` for the dev-shell view and the AppArmor probe (`sandbox/trustedBwrap.ts`, #1785), `tmux` (#1790), and the interpreter, `script` and `gh` behind the Claude and GitHub sign-ins (`daemon/claudeLoginTrust.ts`, `daemon/ghLoginTrust.ts`, #1798). With no trusted copy nothing starts and the one sentence names the tool, never a path. Every Unix socket the runner listens on or connects to goes through `unixSocketPath.ts`, which reaches a path longer than the kernel's limit (108 bytes on Linux) through its directory instead of letting Node cut it (#1791).

On Ubuntu 24.04 and later the standard tier's second sandbox level is refused by the distribution's AppArmor profile for bubblewrap. `fx-runner doctor` runs the nested test and warns, a start or setup that hits it fails with the closed word `apparmor_bwrap_profile` (#1789, #1803), `fx-runner setup` offers the runner's own root-owned bubblewrap copy with a profile for it, and `fx-runner sandbox-copy install` and `uninstall` apply or remove it with sudo (#1797). A server the cloud rents runs Debian 13, which has no such restriction, so it needs neither (#1805); a boot-script option installs the copy only with the customer's consent, and nothing in the product sets it yet (#1801).

A second engine, Firecracker microVMs, is wired into `run` but a whole job through it in a real VM is not yet proven. Its pieces:

- **The helper** (`packages/fx-runner/vmhelper/`, Go): a root service that starts each VM through the pinned jailer, in its own cgroup and under its own uid. It does only the privileged work.
- **sandboxd** (`packages/fx-runner/src/vm/sandboxd/`): an unprivileged daemon that refuses to run as root. It names sandboxes, runs commands in them, applies the network policy and asks the helper for anything privileged. `live.ts` puts the daemon, the SDK adapter and the microVM sandbox port together, and returns nothing unless every part is there.
- **Boot facts** (`packages/fx-runner/src/vm/bootFacts.ts`): what a VM may boot from. They come from the template the machine installed and the signed release listing, and nothing else; a missing, expired or unlisted image refuses with a closed code and no VM starts. A root disk may be listed compressed (a name ending `.gz`), and no other kind may (#1651).
- **The workspace crossing** (`packages/fx-runner/src/vm/workspace/crossing.ts`): the repository is built on the host from the runner's own mirror and sent into the guest before the agent starts, and what the run committed comes back as a bundle for the host to check and apply. A resumed session is refused (`workspace_missing`) unless the guest's copy still matches the commit that was sent.
- **The fresh-VM check** (`packages/fx-runner/src/vm/workspace/guestCheck.ts`): the approved check runs in a new VM the agent never had, and the host reads the exit code and decides. The agent has sudo in its own VM, so its verdict would not be trusted. Before it makes the VM the host refuses network rules a microVM never applies (an injected header, the GitHub proxy), so the check ends closed as `sandbox_refused`; a stop signal is honoured at every step, including inside the workspace transfer and unpack (the half-sent files are removed, best effort); and a VM the daemon may have made before its create call failed is deleted at once rather than left to its timer (#1612, #1616).

`run` composes this stack (`packages/fx-runner/src/vm/sandboxd/live.ts`, `packages/fx-runner/src/commands/run.ts`), and the entry point (`packages/fx-runner/bin/fx-runner.mjs`, through `packages/fx-runner/src/vm/liveParts.ts`) supplies every part: the boot facts over the signed release listing and the installed manifest, the template, the guest agent runtime and the model token's reader. `run` wires the job handler's VM side over it (`packages/fx-runner/src/daemon/vmJobDeps.ts`): the working-copy crossing, the archive, the bundle apply, the fresh-VM check and the lifecycle that makes, stops and deletes each job's VMs. The entry point also sets the process umask to 022 for `run`, `engine-host`, `engine-bridge` and the engine supervisor, so engine files written by what they start are never group-writable, and gives the engine host the scope and descriptor-closer programs it starts through (`findLaunchTools`; the host is refused without them). A build that lacks any one part stays unwired: a runner set to the `microvm` engine claims nothing (`microvm_build_unwired`) and never falls back to the OS sandbox. Each VM is bound with its run's own usage and relay sinks (the ones the OS-sandbox path passes its engine), so a guest's usage events and near-limit warnings reach the usage gate and the cloud's priced usage; the claim loop stops at the VM cap on the lifecycle's own registry; and before the first claim `run` ends the VMs the helper still holds from an earlier process, holding claiming while any cannot be ended (`vm_reap_pending`). A runner on an API key claims nothing in this mode (`microvm_api_key_unsupported`). A real-VM run of a whole job through `run` is not yet proven (the next row), and the startup reap covers only what the helper lists at start.

One orchestrator, `runVmJob` (`packages/fx-runner/src/vm/jobLifecycle.ts`), owns every VM of a job: it makes the agent's VM and, later, a fresh one for the check, enforces the VM cap, and deletes both on every way out. The agent step is the ordinary job code over the VM it made (the production VM factory is `packages/fx-runner/src/vm/sandboxd/vmPort.ts`), and the guest runs the agent CLI itself (`packages/fx-runner/src/vm/sandboxd/guestRuntime.ts`). The job's model token is not in the VM's environment when it boots: it goes over vsock into a memory-only directory after the VM is up and reaches exactly one program, the agent CLI, started as the ordinary user in its own cgroup (`packages/fx-runner/src/vm/sandboxd/jobToken.ts`). Before the VM is stopped, snapshotted or its commits are read out, the runner removes the file, kills every process in the token's cgroups and waits for the guest to confirm that none is left; a wipe the guest does not confirm ends the job `vm_teardown_incomplete` and the VM is deleted instead of snapshotted. The other closed job-end codes are `vm_admission_refused`, `vm_boot_failed`, `vm_egress_unavailable`, `vm_token_delivery_failed` and `vm_workspace_failed`, none with free text. The runner reports its sandboxes and host limits on its claim, and an owner or admin can queue a signed stop, delete or reap command for them: the cloud signs it in the worker's composition root and hands it over on the claim reply (`packages/runner-cloud/src/sandboxCommands.ts`, `packages/worker/src/compositionRoot.ts`, migrations 1040 and 1041). A runner set to `microvm` that cannot start a VM names one of four reasons (no KVM, helper missing, not ready or out of date; migration 1044). Both are for routing and display; no security decision reads the runner's list.

The runner's own signed updates and `/install.sh` read the release metadata from the `tuf-metadata` release and the downloads from the release tags of the public code repository, addresses compiled into the build (`packages/release-verify/`, `packages/fx-runner/src/update/updater.ts`, #1470).

**Memory sync.** A runner that lists `mem_sync_v1` sends the memory files Claude Code wrote on its machine to `POST /api/runner/memory-sync`, where each becomes a proposed card in the Memory queue that a person must approve (`packages/runner-cloud/src/memorySync.ts`, `packages/core/src/memory/syncIntake.ts`); the runner's own side is `packages/fx-runner/src/memorySync/` (#1754). Its `GET` hands the approved memories back and the runner writes them into its memory directory (#1755); both directions are limited to one call in five minutes per runner (#1757). The "Restore memories" button, `POST /api/v1/memory/repos/{id}/restore`, issues the machine job `memory_restore` (no arguments; the runner then reads the memories from the signed `GET`) through the same issuer, signer and wake as the other machine jobs, and only to a runner whose hello lists `mem_restore_v1`, which no runner build lists yet (`packages/runner-cloud/src/memoryRestore.ts`). The Memory queue names the server a card came from by the runner id the verified signature put in its provenance.

Reviews follow the same split. A review run on a hosted sandbox counts at the merge gate; a run on the customer's runner counts only when local review is on for the repository and the runner is trusted for that role (`runner_not_trusted_*` stop reasons otherwise).

### Code from a stopped product line

The tree also holds code for running the fulcrumaxe engine on a customer's own machine or server and managing it from the workspace: the engine bridge, host and sessions in `packages/fx-runner/src/` (`engineBridge/`, `engineHost/`, `engineSession/`, `setup/`), their cloud side in `packages/runner-cloud/` and the `engine*` routes of `packages/api/`, the Team app, and the machine and onboarding tables. That product line is stopped, so this page does not describe how it works. It is separate from the pipeline above, which does not need it. The trust rules that still apply to the code are in [the security model](security.md#engine-bridge).

### The review sandbox image

Hosted agents and their checks run in the image built from `infra/sandbox-image/`. Besides the pinned agent CLIs it carries the Postgres 18 server binaries (`initdb`, `pg_ctl`, `postgres`, so the Postgres-backed test projects can start a throwaway cluster) and a Playwright Chromium, because a running sandbox has no network to download either. The image is pinned by digest in `infra/sandbox-image/versions.lock.json`.

### Verdict envelopes

Every reviewer ends its final message with an `AGENT_OUTPUT` block holding a JSON verdict. `packages/runner-protocol/src/envelope.ts` parses it, and the rules matter because text a reviewer reads can quote a planted block:

- The last block wins. A malformed last block gives no verdict; an earlier block is never a fallback.
- A block's body may not contain another opening marker, and input over 256 KB is refused.
- On a hosted sandbox, when the final turn of a run has no envelope because the agent spoke again after giving its verdict (a background task finished), the envelope of the last main-thread message that carried a marker is used (`packages/runner/src/vercelSandboxPort.ts`), but only if that message ends with the block (`endsWithEnvelopeBlock` in `packages/runner-protocol/src/envelope.ts`), so a block quoted mid-message never counts (#834). Subagent lines never feed it, a checkpoint verdict never counts, and a later marker that does not parse clears it.
- The sandbox port reads the agent's output from a record file written by a recorder script that wraps the CLI, read back in slices and checked against the command's own echo at exit (`packages/runner/src/recordParser.ts`, #840, #844, #852).

## The assistant

`POST /api/v1/assistant/messages` (`packages/api/src/routes/assistant.ts`) is a per-repository chat for a person. It answers from the person's own model key and can only read or propose.

- **Session only.** No API token of any kind is accepted.
- **Closed tool registry.** The model sees seven tools (`packages/core/src/assistant/tools.ts`): the reads `get_item`, `get_spec`, `get_run_activity`, `get_verdicts`, `get_plan` and `list_corrections`, and the one write, `draft_correction`, which for a `spec_amend` may also name up to 10 plain file paths in `add_files` to add to the Spec's file list (#978). A tool name outside the list is dropped and never run. Tools run in-process under the caller's own principal, and an item of another repository answers "not found".
- **Proposal only.** `draft_correction` writes a `proposed` correction with origin `agent`; a person still has to accept it. The assistant can't accept, reject, merge, cancel or change anything.
- **RLS.** The tools read through the same tenant-scoped reads as the rest of the app. A conversation row is visible to its creator and to an owner or admin of the account, and only while the account is active.
- **Cost cap per conversation.** The cap is fixed when the conversation starts (`assistant_conversations.cap_micro_usd`). Each model call, a tool round included, is admitted at its worst case first and settled at its real cost; a call that would pass the cap is refused with the `budget_reached` state. A model the platform can't price gives `unpriced` and makes no call.
- **No message storage.** The client sends the turns so far each time. The tables hold only money and ids; no message text, correction text or repository text lands in them.
- **Streaming.** With `Accept: text/event-stream` the answer arrives as `conversation`, `text`, `tool` and `done` events; closing the request stops the turn and settles what was used.

The same file issues the assistant's delegation token (one hour at most, one repository, scopes `read` and `corrections:write`) and the device-link flow that hands it to a customer's runner.
