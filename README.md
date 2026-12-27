# fulcrumaxe cloud

The hosted, paid version of the fulcrumaxe process, run as a web product
instead of on your own machine. A work item moves through a fixed pipeline
whose driver is deterministic code, not a model (`packages/pipeline`,
`apps/web/workflows/`):

1. **Proposal.** Ideas arrive as proposals that a person approves
   (`packages/api/src/routes/proposals.ts`).
2. **Spec.** A panel of role agents writes the Spec for an approved item
   (`packages/pipeline/src/plan/`). A large one is split into pieces that each
   get their own branch.
3. **Build.** The executor role builds it, in a hosted sandbox
   (`packages/runner/src/vercelSandboxPort.ts`) or on the customer's own
   machine through the local runner (`packages/fx-runner`).
4. **Reviews.** The required reviewers run for the item's tier, and a failing
   verdict starts a fix round (`packages/pipeline/src/review/`).
5. **CI and gate.** The review waits for CI on the exact head, then the merge
   gate decides whether to merge (`packages/pipeline/src/build/mergeGate.ts`). The
   cloud can post the `fx-gate1` status itself from a green full CI run
   (`packages/pipeline/src/review/gate1Attest.ts`), for listed repositories only.
6. **Merge queue.** Where GitHub's merge queue is on, the cloud keeps its own entries
   and a one-at-a-time merge slot per repository
   (`packages/pipeline/src/mergeQueue/`).
7. **Deploy and browser verify.** Off by default. For a repository that switched
   it on, a post-merge stage deploys the merge commit, waits for the app to report
   it, and has a tester drive the app in a real browser against the item's
   journeys (`packages/worker/src/verifyStage.ts`, `packages/fx-runner/src/verifyBrowser/`).

A production deployment does not show all of this until it is switched on. Each
product area is a surface (`packages/features/src/surfaces.ts`). With
`FX_DEPLOY_ENV` unset or `production` and no stored settings, only the `engine`
and `apps` surfaces are on: the pipeline, assistant, memory, site kit, partners,
Vercel, developer API, hosted plans and the rest are off, and staff switch them
on in the operator console. `staging` and `dev` turn every surface on. See
[operations](docs/operations.md).

## Where agents run

Each repository has an execution mode
(`packages/runner-cloud/src/executionMode.ts`): `sandbox` (a hosted Vercel
sandbox), `runner_local` ("Local only": the customer's machine, and the cloud
never receives the repository's contents) or `runner_verified` (the customer's
machine, with reviews in a sandbox).

The local runner is installed with the script the cloud serves at `/install.sh`,
which only renders after the server has verified the signed release metadata
(`packages/release-verify`, `apps/web/app/install.sh/route.ts`). A machine is
linked to an account by a code that a signed-in owner or admin types at `/link`
(`fx-runner setup --cloud-url <url>`). Jobs run in an OS sandbox on Linux and
WSL2; macOS is a preview and does not run repository setup code; native Windows
and WSL1 are refused. A second engine, Firecracker microVMs, is wired into the
runner but a whole job in a real VM is not yet proven, so treat it as unfinished.
See [the runner page](docs/packages/runner.md) and
[the runner's README](packages/fx-runner/README.md).

## Also here

- **The assistant**, a per-repository chat that can read and propose corrections
  but cannot merge or approve.
- **Private twins**: a private copy of a public repository that syncs both ways.
- **Workspace apps**: an owner installs an approved app from the Apps window and it
  runs in a sandboxed frame on its own origin (`apps/workspace/apps/custom-apps/`,
  `packages/api/src/appBridge/`). Persistent app backends are built on the cloud
  side, but no runner offers them yet
  (`packages/fx-runner/src/daemon/appBackendAdvertise.ts`).
- **The site kit**, which turns a customer's repository into a fact-verified
  project website (`packages/sitekit-claims`, `packages/sitekit-template`,
  `packages/sitekit-checks`, `packages/sitekit-publish-gates`).
- **A partner layer** for resellers (`packages/partners`).

The tree also holds code for running the fulcrumaxe engine on a customer's own
machine or server and managing it from the workspace. That product line is
stopped; these docs do not describe it as a feature. See
[status](docs/status.md#code-from-a-stopped-product-line).

This is the public code plane: all product code, pull requests, reviews and CI
live here. The team's planning and its own tooling live in a private repository
whose product tree is a copy of this one (`docs/architecture.md`).

See `docs/index.md` for the full docs map, `docs/architecture.md` for how a
request and a work item move through the system, `docs/status.md` for what each
project does today, `docs/testing.md` for the check and the guard tests,
`docs/data-model.md` for the schema, `docs/security.md` for the tenancy and auth
model, and `docs/operations.md` for running and operating this. A change here is
easiest to start from `docs/agents/builder-guide.md` (also pointed to by
`AGENTS.md`).

## Repo layout

A pnpm workspace monorepo (`pnpm-workspace.yaml`: `apps/*`, `packages/*`).

```
apps/
  web/                Next.js App Router console and API host: sign-in, the
                      shell, /api/v1/*, the Stripe and GitHub webhooks, cron
                      routes, /install.sh, the pipeline workflows;
                      routes and crons of a product area that is off answer
                      `404 surface_off` or skip their tick; one strict
                      parser reads the session cookie
  workspace/          the fulcrumaxe workspace UI, imported from fulcrumaxe-os
                      via a secure importer and filtered to a cloud profile;
                      its first-party apps (pipeline, needs-you, team, runs,
                      repos, roles, ...) are under apps/workspace/apps/
  gh-proxy/           proxy-only deployable for the GitHub proxy
  ops/                operator console, including the Surfaces page where staff
                      switch product areas per environment and per account
  live-e2e/           live end-to-end packs run against a deployed environment
  live-sink/          webhook sink the live suite reads deliveries back from
packages/
  api/                public API v1: registry, catch-all dispatch, errors,
                      pagination, OpenAPI 3.1 generation, idempotency
  api-client/         typed client generated from the OpenAPI document
  app-connections/    the catalogue of outside services an app may connect to
  app-manifest/       workspace app manifest schema and bundle checks (the
                      content store and catalogue are in db)
  artifact-builder/   a chat request becomes a validated single-file page saved
                      as an app version (no route calls it yet)
  billing/            Stripe billing: webhook, account status/plan state,
                      checkout and the pinned portal
  cli/                the `fulcrumaxe` command line over the public API
  core/               tenancy + auth, work items and stages, corrections,
                      the assistant, verify rows and settings
  db/                 Postgres schema, migrations, tenancy helpers
                      (withTenant), the row-level-security inventory
  decisions/          decision-type catalogue, autonomy presets, decide()
  design/             shared visual tokens and components
  discussions/        the Discussions and work-item service
  env-build/ env-network/ env-orchestration/ env-presets/ env-spec/
                      the EnvSpec environment model: schema, presets,
                      Dockerfile build plan, network policy, ensure-env step
  features/           feature-exposure catalogue and emergency floor, and the
                      product surfaces (keys, defaults, the cached reader)
  fx-runner/          the local runner: job verification, role tools, the
                      Claude adapter, the daemon, `setup` and the verify browser
  gh-policy/          pure decision engine for the GitHub proxy
  github/             GitHub App webhook intake, event mapping, installation
                      tokens, merge-gate GraphQL documents
  hetzner/            typed, strict client for the Hetzner Cloud API, used by
                      the API's machine routes
  interview/          project interview: sessions (rev-guarded writes), the turn
                      ledger and bounds, follow-up and gap-check turns, repo
                      signals, the PRD render and finish
  model-call/         server-side model calls over the account's own key
  model-connection/   bring-your-own-key connections: encryption, validation
  model-router/       Postgres-backed model routing, escalation, floors
  net-guard/          resolved-address SSRF classifier and checked DNS
  notify/             email for decision asks and other events
  partners/           partner layer: host resolution, context, signup
  pipeline/           stage machine, reviews, merge gate, merge queue,
                      discovery, plan write-back, verify rules
  plan-data/          loads and validates plan and cap data, fails closed
  receipts/           decision receipts in a pull request body, reversals
  reconcile/          reconciler framework: leased jobs, circuit breaker
  release-verify/     the one TUF verifier of the runner's signed releases and
                      the one renderer of install.sh, shared by the runner's
                      updater and the web app's /install.sh route
  roles/              the role cards, the manifest that binds them, tools
  runner/             hosted-sandbox orchestration: network policy, run
                      status and resume, funding
  runner-cloud/       the cloud side of the local runner: registration,
                      the device-code link flow, claims, events, the merge order,
                      the machine read model
  runner-protocol/    wire protocol between the cloud and a runner
  runtime/            model/runtime adapters: local, production, fake
  scaleway/           typed, strict client for Scaleway Elastic Metal and IAM SSH keys,
                      its MachineProvider, the read-only credential probe and a gated
                      fake (not wired into the API yet)
  sitekit-checks/ sitekit-claims/ sitekit-pipeline/ sitekit-publish-gates/
  sitekit-template/   the site kit; sitekit-pipeline holds its workflows
                      around the model (extract, verify, preview)
  spend/              reservation, metering and caps across the budgets
  stats/              pure KPI formula registry, no I/O
  telemetry/          redacting logger and the error-code allowlist
  test-guard/         vitest setup that fails any test reaching a model API
  trust/              untrusted-text provenance gate
  visual-qa/          Visual QA experiment core: URL policy, text fence, tools
                      and the bounded look-act-look loop; the product calls
                      it only through the labs live probe
  webhooks/           outbound webhook sweep: fan-out, retries, auto-disable
  worker/             the pipeline worker's composition root: pools, ports,
                      advance, sweeps, run actions
```

The published site-kit output is **plain static HTML, CSS and JS with no client
framework**. Next.js is for `apps/web`, the console, not for the artifact
site-kit publishes on a customer's domain.

## Getting set up

Requirements: Node 24, pnpm, and Postgres binaries (`initdb`, `pg_ctl`) on PATH
for the database tests, and Go for the VM helper's tests. `flake.nix`'s dev shell
provides `nodejs_24`, `pnpm`, `postgresql` and `go`, plus the Playwright browsers
`apps/workspace`'s e2e test needs:

```bash
nix develop
pnpm install
```

## Commands

```bash
pnpm lint                    # eslint .
pnpm typecheck                # pnpm -r --if-present run typecheck
pnpm test                      # vitest run, whole workspace
pnpm test:guard                 # the model-call guard's own violation fixture
pnpm test:e2e-runner             # the @fx/worker runner end-to-end test
pnpm --filter web build            # apps/web production build
pnpm --filter @fx/db test           # database tests only, against a throwaway cluster

bash scripts/check.sh        # the gate; stops at the first failure
```

On a self-hosted CI runner `check.sh` caps vitest at 3 workers, since the runner's memory limit froze the job at one worker per core (#1747). `FX_VITEST_MAX_WORKERS=<n>` sets the cap anywhere (a positive integer with no leading zero, at most 1024, checked before install so a bad value stops the script at once); unset elsewhere, vitest keeps its default.

`scripts/check.sh` runs `pnpm install --frozen-lockfile`, the declared-imports
test, lint, typecheck, `scripts/check-globalsetup-env.sh` (guards against a
package's `globalSetup.ts` writing shared `process.env` state or picking a port
with `Math.random()`), `scripts/check-agent-run-columns.sh`, `pnpm test` (with
`FX_FORBID_MODEL_CALLS=1` and the model API keys unset), `go vet` and `go test`
for the VM helper in `packages/fx-runner/vmhelper` (when `packages/fx-runner` is
part of the run), the site-kit browser tier, `packages/db/scripts/test-neon-shape.sh` (proves the migration chain
applies under a Neon-shaped non-superuser owner),
`packages/db/scripts/check-migration-order.sh`, the `apps/web` build with its
trace and baked-path checks, then `pnpm test:guard`.

With `FX_CHECK_AFFECTED` set to a comma-separated list of package directories,
`scripts/check.sh` lints, typechecks and tests only those packages and runs the
web build, the browser tier and the migration shape test only when their package
is listed. CI sets it on pull requests from `scripts/ci/affected.mjs`; a push to
`main` runs everything. `docs/testing.md` has the details.

## Testing

**Zero model tokens.** No test run may reach a model endpoint or spawn a `claude`
subprocess. `packages/test-guard` enforces it: every project in
`vitest.workspace.ts` gets its `src/setup.ts` wired in as a `setupFiles`
entry, and it throws when `FX_FORBID_MODEL_CALLS=1` is set and a test fetches
`ai-gateway.vercel.sh` or `api.anthropic.com`, or spawns a `claude` binary.
`pnpm test:guard` runs a fixture that deliberately violates the guard and
asserts the violation throws.

**Database tests provision their own Postgres.** `packages/db`'s vitest
`globalSetup` runs `initdb`, starts a cluster on a random port, applies the
migrations, and tears it all down. Nothing points at a shared database and no
environment variables are needed.

## Database

Migrations live in `packages/db/migrations/`, applied by
`packages/db/src/migrate.ts` in filename order, each in its own transaction,
tracked in `schema_migrations`. Numbers are grouped loosely in blocks: `0001`
to `0011` core tenancy, spend and model routing, `0100` the site kit, `0200`
partners, `0400` decision policy, `0600` onward the API, the work-item store,
runners, the pipeline and everything added since. Not every number is used.
[The data model](docs/data-model.md) describes the schema and the migrations
behind it.

**Ordering rule:** every migration file a pull request adds has to sort after
every file already on its base, and no two files share a four-digit prefix.
`packages/db/scripts/check-migration-order.sh` enforces it (it is a step in
`scripts/check.sh`), and `packages/db/migrations/README.md` explains the rule and
what to do when two pull requests race for one number: the second to merge
renumbers. `packages/db/migrations/0605_execution_mode.sql`'s header shows the
rule at work: the file was renamed twice, from `0007` and then `0603`, because
`0604_session_epoch.sql` merged first.

Migrations that landed out of strict numeric order relative to when they were
first written are exercised by `HISTORICAL_LATE_MIGRATIONS` in
`packages/db/scripts/test-neon-shape.sh`, which applies the rest of the chain
first and then applies those one at a time, the way a live database would
receive them.

`0001_core.sql`'s header comments are worth reading before you add a table.
They explain the conventions and, more usefully, why each exists:

- Row-level security **enabled and forced** on every tenant table. Without
  `FORCE`, the table owner bypasses the policies — and the owner is the role
  migrations run as.
- The active-account check called through a **hoisted scalar subquery**, never per
  row. The per-row form measured 60 ms and 40,189 buffer hits against 2.4 ms and
  206 on the same 20,001 rows, and the cost scales with the tenant's own row
  count.
- **Composite foreign keys carrying `account_id`**, so a tenant cannot attach a
  row to another tenant's parent.
- **Never a blanket `GRANT UPDATE`** — grant specific columns.
- Tests assert **specific SQLSTATEs**, not "some error".

Migrations run under a non-superuser, Neon-shaped owner role;
`packages/db/scripts/test-neon-shape.sh` asserts the attributes it needs.

## Conventions

- **A new feature gets a new file.** Hub files are touched only to register or
  import it.
- **Keep SQL thin.** Schema, constraints and triggers in migrations; logic in
  TypeScript.
- Money is `numeric`, never a float.
- Evidence tables — the ledger, audit logs, attestations — are append-only. A row
  a customer was billed for, signed, or attested to is never rewritten. Schema
  changes there roll forward, and old shapes are read forward rather than
  backfilled.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main`, on every pull request
(opened, synchronize, reopened) and on merge-queue checks (`merge_group`). Its
jobs are:

- `pr-gates` (public pull requests only): what the body may cite, and that the
  diff adds no overlay path. `.github/workflows/pr-gates-edited.yml` runs it
  again when only the title or body changed.
- `check-static` and four `check-tests` shards: `scripts/check.sh` split into the
  vitest suite and everything else. The required `check` job passes only when
  all five did.
- `workspace-e2e`: three Playwright shards for each of the three viewports, with
  `workspace-e2e-required` reporting the required names.
- `e2e-runner`: the worker's runner end-to-end test.

Each job is skipped when the repository variable `CI_DISABLED` is `true`, and
`runs-on` is `ubuntu-latest` on a public repository. A pull request run is scoped
by `scripts/ci/affected.mjs`; a push to `main` runs everything. The `ci:full`
label forces a full run. [The operations page](docs/operations.md) has the rest.

Sources:
- `apps/`
- `packages/`
- `flake.nix`
- `pnpm-workspace.yaml`
- `package.json`
- `scripts/check.sh`
- `scripts/check-globalsetup-env.sh`
- `.github/workflows/ci.yml`
- `.github/dependabot.yml`
- `packages/db/migrations/`
- `packages/db/src/migrate.ts`
- `packages/db/scripts/test-neon-shape.sh`
- `packages/db/migrations/0001_core.sql`
- `packages/db/migrations/0605_execution_mode.sql`
- `packages/test-guard/src/setup.ts`
- `vitest.workspace.ts`
- `scripts/check-agent-run-columns.sh`
- `scripts/ci/affected.mjs`
- `scripts/ci/full-run-triggers.json`
- `.github/workflows/ci-full-label.yml`
- `packages/db/scripts/check-migration-order.sh`
- `packages/fx-runner/src/job/workspacePrune.ts`
- `packages/fx-runner/src/commands/prune.ts`
- `packages/core/src/repos/twins.ts`
- `packages/db/migrations/README.md`
- `packages/release-verify/`
- `packages/runner-cloud/src/deviceFlow.ts`
- `apps/web/app/link/page.tsx`
- `packages/hetzner/package.json`
- `scripts/ci/rollup-position.mjs`
- `packages/pipeline/src/review/queueJump.ts`
- `packages/core/src/verify/signIn.ts`
- `packages/sitekit-pipeline/package.json`
- `packages/pipeline/`
- `packages/api/src/routes/proposals.ts`
- `packages/runner-cloud/src/executionMode.ts`
- `packages/runner/src/vercelSandboxPort.ts`
- `packages/fx-runner/`
- `packages/pipeline/src/build/mergeGate.ts`
- `packages/pipeline/src/review/gate1Attest.ts`
- `packages/pipeline/src/mergeQueue/`
- `packages/worker/src/verifyStage.ts`
- `packages/worker/src/verifyRun.ts`
- `packages/fx-runner/src/verifyBrowser/`
- `apps/workspace/apps/`
- `AGENTS.md`
- `docs/agents/builder-guide.md`

## Licence and contributing

This repository is source-visible and proprietary. Copyright (c) 2026 Formal Hosting LLC. All
rights reserved. Reading and forking it on github.com is allowed only as far as GitHub's Terms of
Service allow; nothing else is given. See `LICENSE` and `NOTICE`; third-party components are in
`THIRD-PARTY-NOTICES`.

Outside contributions are not accepted until a contributor licence agreement is in place. See
`CONTRIBUTING.md`.
