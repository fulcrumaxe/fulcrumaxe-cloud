# fulcrumaxe cloud

The hosted, paid version of the fulcrumaxe process, run as a web product
instead of on your own machine. A work item moves through a fixed pipeline
whose driver is deterministic code, not a model (`packages/pipeline`,
`apps/web/workflows/`):

1. **Proposal.** Ideas arrive as proposals that a person approves
   (`packages/api/src/routes/proposals.ts`).
2. **Spec.** A panel of role agents writes the Spec for an approved item
   (`packages/pipeline/src/plan/`).
3. **Build.** The executor role builds it on the repository's branch, in a hosted
   sandbox (`packages/runner/src/vercelSandboxPort.ts`) or on the customer's own
   machine through the local runner (`packages/fx-runner`). Each repository has
   an execution mode (`packages/runner-cloud/src/executionMode.ts`).
4. **Reviews.** The required reviewers run for the item's tier, and a failing
   verdict starts a fix round (`packages/pipeline/src/review/`).
5. **CI and gate.** The review waits for CI on the exact head, then the merge
   gate decides whether to merge (`packages/pipeline/src/build/mergeGate.ts`). The
   cloud can post the `fx-gate1` status itself from a green full CI run
   (`packages/pipeline/src/review/gate1Attest.ts`).
6. **Merge queue.** Where GitHub's merge queue is on, the cloud keeps its own entries
   and a one-at-a-time merge slot per repository
   (`packages/pipeline/src/mergeQueue/`). The cloud's own pull requests may
   ask GitHub for the front of the queue, at most once per repository in a
   set window (`packages/pipeline/src/review/queueJump.ts`).
7. **Deploy and browser verify.** For a repository that switched it on, a
   post-merge stage deploys the merge commit, waits for the app to report it, and
   has a tester drive the app in a real browser against the item's journeys
   (`packages/worker/src/verifyStage.ts`, `packages/worker/src/verifyRun.ts`,
   `packages/fx-runner/src/verifyBrowser/`). A check waits, rather than fails,
   while the runner's saved sign-in has expired
   (`packages/core/src/verify/signIn.ts`).

Beside that pipeline, a person can run the autonomous team on their own machine
and watch or operate it from the workspace: the **engine bridge**. The runner
uploads closed facts about the engine to the cloud and pulls signed commands,
decisions and a halt marker come back, and the workspace's Team app and the
engine items in Needs you show and answer them. It is off until an owner or
admin turns it on, and what it shows is information, never spend
(`packages/fx-runner/src/engineBridge/`, `packages/api/src/routes/engine.ts`,
`apps/workspace/apps/team/`; see `docs/architecture.md`). When an engine stop did not finish, the Team app says so and an owner or admin can ask again (`POST /api/v1/engine/repos/{id}/retry-stop`, #1293, #1295), and an installed project whose engine is behind gets an update card with progress and a link to the pull request (#1304). It uploads the engine's
own events file and the engine host's, each with its own cursor. A person can also run the
engine's Team Lead on the machine as a supervised headless process (`fx-runner
engine-host start | stop | status | resume`), which gets scheduled messages and the
bridge's commands and keeps its session across restarts
(`packages/fx-runner/src/engineHost/`; see `docs/packages/runner.md`). The host runs on an explicit model (`claude-opus-5-5` unless `fx-runner config set engine-host.model` names another, #1711) under permission settings the runner owns (#1706), fast-forwards the engine's checkout before each launch (#1715), runs the engine's team-log poll itself so a `needs-boss` line reaches the Inbox as an ask (#1742), says which model each turn used from the growth of the CLI's `modelUsage` (#1734), and reports a local `engine-host resume` to the cloud (#1700). A machine with
no credential can be linked to an account by a code a signed-in owner or admin types at
`/link`. `fx-runner setup --cloud-url <url>` does it in one go: it runs the `doctor` checks and
prints any that failed (they never stop setup; a machine with no KVM registers on the standard
tier; on Ubuntu 24.04 or later, where AppArmor's profile for bubblewrap blocks the standard tier's nested sandbox, it also offers the runner's own bubblewrap copy through sudo, which `fx-runner sandbox-copy uninstall` removes), shows the code, waits for the approval, saves the registration, then installs and starts
the per-user service. It refuses at once, sending nothing, when the machine already holds a
registration, and on a machine with KVM and no VM helper it ends by pointing at `fx-runner
vm install` (`packages/fx-runner/src/commands/setup.ts`, `packages/fx-runner/src/deviceRegister.ts`,
`packages/runner-cloud/src/deviceFlow.ts`, `apps/web/app/link/page.tsx`).
The Team app's watch switch names the runner it means and lists the account's
runners with the command that connects one (`apps/workspace/apps/team/`). Better still, the
Team app has **Connect** and **Disconnect** buttons: one press asks a runner the account owns
to find the engine's checkout and turn the bridge on (or off) for that repo, and the screen
says in plain words what happened. When the runner's search for the checkout stopped early (it
has time and entry limits), the screen says so and asks for the folder instead of guessing
(`apps/workspace/apps/team/team-runners.js`, `packages/api/src/routes/engine-bridge-connect.ts`).
The command it shows is `fx-runner engine-bridge enable --repo <owner/name>` with the repo name
filled in: the runner finds the checkout and its state folder itself, and refuses, changing
nothing, when it finds none, several, or one in a scan that hit its limit
(`packages/fx-runner/src/engineBridge/discover.ts`). It reads the engine's version from
`engine/manifest.json`, or, in a project that has the engine installed, from
`.autonomous-team/engine-install.json`
(`packages/fx-runner/src/engineBridge/engineVersion.ts`). It trusts those files only when nobody but the user can write them, so the runner service and the commands that feed the engine run with umask 022 and git with `core.sharedRepository=umask`, and a file of the user's own that a umask of 002 left group-writable is mended when its group is that user's private group (#1767). A repo whose engine files it still refuses is reported to the cloud as one `bridge_refused` event with a closed reason, and the Team page names the machine and the reason instead of "Engine silent" (`packages/fx-runner/src/engineBridge/refusalReport.ts`, #1776).

The bridge has a **watch mode**. While nobody has the repo open in the Team app, the runner
sends one small status line in place of the three regular heartbeats and keeps the detailed
events on the machine; when someone opens it, the cloud tells the runner to watch (a watch is
never asked for more than ten minutes ahead, and the runner keeps it on for 15 more minutes after it ends)
and the held events go up
(`packages/fx-runner/src/engineBridge/watchState.ts`, `packages/fx-runner/src/engineBridge/detailSpool.ts`).
A session that runs in a managed server's microVM is bridged over its own channel instead of local files (`packages/fx-runner/src/engineBridge/channelTail.ts`, `channelInbox.ts`), and each engine repo row says whether its machine is online (the Machines list's own word) apart from how recently its engine reported.
The page asks for the view through `POST /api/v1/engine/repos/{id}/watch`: any member may, and the
route takes a lease for that person and browser under the plan's caps (people per repo and per
account, session length, idle time; they come from the plan data and a missing figure refuses with 503)
and sends the runner a `watch` command only when none already covers the view
(`packages/api/src/routes/engine-watch.ts`, `packages/db/migrations/1049_engine_watch_leases.sql`).

Running an engine is paid for by the **Engine plan**: a per-engine quantity item on the account's one
Stripe subscription, next to at most one hosted plan. An owner buys engines at checkout (an existing
subscription gets an item, never a second subscription) and changes the number with
`POST /api/v1/billing/engine-quantity` (1 to 100, never below the engines running); a raise is charged
before it applies. Only the signed webhook writes the paid quantity (`accounts.engine_quantity`) and whether a hosted
plan is paid (`accounts.hosted_plan_paid`), and hosted compute needs the second. Before an engine is placed the
cloud reads whether the plan covers one more, fresh each time: no plan or an ended one is 402 `plan_required`, every
engine in use is 402 `engine_quantity`, an account on hold is 402 `account_held`, and a plan that cannot be bought is
503 `engine_plan_unavailable`. The customer portal is pinned to a configuration that offers no plan or quantity change.
The plan is off until `STRIPE_PRICE_ID_ENGINE` and the plan data's engine price are both set
(`packages/billing/src/engineItems.ts`, `packages/billing/src/portalConfig.ts`,
`packages/core/src/onboarding/engineCoverage.ts`, `packages/api/src/engineCoverage.ts`).
The cloud can also open the pull request that takes the engine's files out of a project's repository again,
through the GitHub App and deleting only what the install added and nobody has changed since
(`packages/runner-cloud/src/engineRemovalPr.ts`); removing a project (`POST /api/runners/repos/{id}/remove`) calls it when the person asks for the pull request.

The protocol (version 30) also defines the signed jobs, commands and capabilities for
setting a project up on a person's own machine (`packages/runner-protocol/src/machineJobs.ts`).
The runner now takes one such job at a time and acts on `project_setup`, `engine_update` and the engine session jobs: it fetches the
engine and the approved plan, runs the engine's coldstart in a microVM or, on a machine
without one, in the OS sandbox, and reports each step (`packages/fx-runner/src/setup/`,
`packages/fx-runner/src/daemon/machineJobs.ts`) and then pushes the install commit itself with a
one-use credential (`packages/fx-runner/src/setup/setupPush.ts`). Before the install commit, the guest's own `repo_path` and `state_dir` in `.autonomous-team/project.json` are rewritten to `.` and `~/.<project_name>-state`, so the committed file names no directory that disappears with the guest (`packages/fx-runner/src/setup/guestScripts.ts`, #1634). The cloud
issues the job, serves the plan, opens and watches the install pull request or finishes a direct install,
and can retry a failed install (`packages/runner-cloud/src/setupJobs.ts`,
`packages/runner-cloud/src/setupInstallPr.ts`). Before it issues a job it reads the names of the files at the repository's root and in the docs, epics, team-state and command folders, and refuses the install (409 `layout_collision`, naming up to 50 paths; 503 `repo_tree_unknown` when the files could not be read) if it would overwrite one of the repository's own files; an engine update is not refused for the engine's own folders (`packages/runner-cloud/src/setupLayout.ts`). The runner's finalize step refuses the same overwrite as a backstop (failure reason `plan_path_exists`). A person's click merges the install pull request
(`packages/runner-cloud/src/setupInstallMerge.ts`, #1263); the cloud then makes the plan's first Discussions and
the team-log issue (`packages/runner-cloud/src/setupFinish.ts`, #1258; a pass that cannot finish logs why, and a failed setup carries the code for its cause, #1423) and signs the project's first engine session
(`packages/runner-cloud/src/engineSystemStarts.ts`, #1284). A later engine release reaches an installed project
through `engine_update` (`packages/runner-cloud/src/engineUpdate.ts`, #1284): the cloud then opens the update's pull request, a person merges it and the session restarts on the new version (`packages/runner-cloud/src/engineUpdatePr.ts`, #1301). The card's installed version is the one the machine's own engine last reported (#1712). An owner or admin can merge the update's pull request from the card with **Merge update** (`POST /api/v1/engine/repos/{id}/update/merge`; a head commit with no checks asks for a second click, **Merge anyway**, #1733). A merge issues the restart at once instead of waiting for the next tick (#1707), a start whose job expired unclaimed is issued again, at most three times (#1719), and an update whose merge the cloud never saw ends when the machine's engine reports the new version (#1743). An owner or admin can also switch on **Apply engine updates automatically** per project in the Team settings (off by default, #1735): a green check or a success status for the update's head commit then merges it through the same path as the button, with the same refusals, never a head with no checks, and only while the person who set it is still an owner or admin. A project that already has the engine can be set up again without a dead end (#1764): the plan step shows what would be replaced (our own unedited plan files, found by the ids the install record keeps) and what is refused (edited files, files that are not ours, files from an install too old to tell), and **Keep the existing engine** finishes the setup without an install job and without changing the repository (`GET /api/v1/setups/{id}/layout`, `POST /api/v1/setups/{id}/adopt-engine`). A failed survey can be tried again in place or replaced with **Write my own plan** (#1759). The update and install pull requests never carry Claude Code's own runtime files (#1737). An update job can also carry a signed `migrate_layout` flag that has the runner run the engine's bootstrap with `--migrate-layout`; the cloud issues it only to a runner that lists `engine_migrate_layout_v1` (`packages/runner-cloud/src/engineUpdate.ts`, #1654). An owner or admin starts the move with `POST /api/v1/engine/repos/{id}/migrate-layout`, and `GET /api/v1/engine/repos/{id}/layout` says whether the button should be offered (the layout read, and whether the placed machine lists the capability; an unknown layout never shows it); the Team app draws a "Move to the new layout" button for a project on layout 1 and the move opens one pull request for a person to merge. The install pull request is opened right after the runner's `push ok` report and the finish runs right after the merge, whether the webhook or the person's own merge click saw it first, with the reconcile tick as backstop (`apps/web/lib/onboardingHandoff.ts`, #1313, #1331). A finish pass that fails gives its claim back so the next pass retries at once. Turning operate on or off queues the start or stop, which the reconcile job drains (`packages/runner-cloud/src/engineOperateQueue.ts`, #1296). Private twins are on (`TWIN_ENABLED` is true): a public repository can have a private twin, and the runner takes its three jobs (seed, publish and sync) and lists the `twin_v1` capability for them (`packages/fx-runner/src/commands/run.ts`, `packages/fx-runner/src/version.ts`, `packages/core/src/repos/twins.ts`, #1300, #1306, #1311). A twin's parity checks and its due work run in the setup-request check tick, which a push to either repository wakes (#1320, #1322); the tick also marks any twin nobody has checked for six hours as due again, so a dropped push notice only delays it. A twin in two-repo mode syncs directly, as one ordinary commit on its default branch with no sync branch or pull request, and is never published (`packages/fx-runner/src/setup/twinSyncDirect.ts`, `packages/core/src/repos/twinSweep.ts`). The Repos app's twin card offers Merge for the publish pull request, Check again, the public repository's open issues with Bring into private repo, and a Private paths editor (#1297, #1323, #1325). For an existing project it first surveys the repository in a
read-only run on the placed machine (`packages/runner-cloud/src/surveyJobs.ts`); a public repository's survey
starts only with the person's consent and on a runner that lists `survey_public_v1`; the private side of a twin takes the same rules, because its files came from a public repository. The cloud does keep what
each machine last said about its free memory, free disk, running setups and whether it holds
model credentials, for placement and display only (`packages/runner-cloud/src/machineFacts.ts`).
Placement puts a project on
one machine (one engine per machine, held by a unique index), picks the best machine that is
live, signed in to Claude and has enough free memory and disk, and moves a project from one
machine to another in one transaction (`packages/runner-cloud/src/placement.ts`). Confirming a
project, public repositories included, is one transaction behind
`POST /api/runners/repos/{id}/place` (`packages/runner-cloud/src/projectConfirm.ts`). Carrying the
team's saved memory to the new machine is refused for now (`state_carry_unavailable`). The Machines app
(`apps/workspace/apps/runners/`) lists the account's machines and moves a project from one to another through
`GET /api/machines` and `POST /api/runners/repos/{id}/move` (`packages/runner-cloud/src/machines.ts`).

Every job the runner starts goes through a descriptor closer (a small fixed Python program that closes every inherited descriptor but the ones the caller passes on purpose), with or without a systemd scope, and python3 and the scope tools are used only when they are root-owned programs behind root-owned directories (a Nix store program only through the system's own links); a machine with no python3 that passes starts no job, and `fx-runner doctor` says so on a `Job start` line (`packages/fx-runner/src/sandbox/jobLimits.ts`, `serviceSandbox.ts`, #1748, #1753, #1771).

The local runner is also growing a second sandbox engine, Firecracker microVMs, that
does not need the customer's own sandbox tooling. A small root service, the VM helper
(`packages/fx-runner/vmhelper/`, Go), launches each VM under the jailer and can snapshot
and resume it; an unprivileged daemon, `fx-sandboxd` (`packages/fx-runner/src/vm/sandboxd/`),
keeps named sandboxes, snapshots and files, and every connection a guest makes goes
through a host-side egress proxy over vsock (`packages/fx-runner/src/vm/egress/`); the guest image carries two small
relays that carry its loopback ports to the proxy, and a host the job's policy lists with no rules is served as itself, with the
guest's own `authorization` header passed through so the agent CLI can sign its model call.
An adapter puts the hosted sandbox port's SDK slice on the daemon, with each sandbox's network
policy in force before anything runs in it (`packages/fx-runner/src/vm/sandboxd/sdkAdapter.ts`,
`policyPort.ts`). The VM helper's install plan, its unit text and a NixOS module
(`services.fx-vmhelper`, `nix/fx-vmhelper.nix`) are written, and nothing applies them yet
(`packages/fx-runner/src/vm/installPlan.ts`). What a VM boots from is the template the machine
has installed plus the signed release listing the runner verified, with no setting that skips
the check (`packages/fx-runner/src/vm/bootFacts.ts`). The root disk is released gzip-compressed, since a release asset must stay under 2 GiB, and the runner decompresses it while copying and checks the raw disk's digest against its name (`packages/fx-runner/src/vm/bundle.ts`, `packages/fx-runner/scripts/vm-manifest.mjs`). The pieces that move a job's work in and
out are built too: the working copy goes into the guest, the agent's commits come back out as a
bundle that the host checks and applies, and the approved check runs in a fresh VM the agent
never had (`packages/fx-runner/src/vm/workspace/`). A runner can be set to the microVM engine
(`sandbox_engine`), and then it claims nothing until its machine can start a VM.
`fx-runner run` now composes the whole stack and runs a job's VMs through one lifecycle
(`packages/fx-runner/src/vm/jobLifecycle.ts`, `src/daemon/vmJobDeps.ts`): it makes the agent's VM,
starts the agent CLI in it with the job's model token (sent over vsock to a memory-only
directory, never in the environment, and wiped, with the guest's confirmation, on every way a
job can end), reads the commits out, runs the check in a fresh VM, and deletes both. A job that
cannot finish that teardown ends with a closed `vm_*` code. Running a whole job through
`run` in a real VM is not yet proven end to end, so treat the engine as unfinished for real
work. The runner also says whether its machine has a usable KVM device, which the Onboarding
app's engine track uses to word the machine step. The cloud already takes a runner's sandbox
inventory and host limits, and an owner or admin can queue signed stop, delete and reap
commands for a runner's sandboxes (`packages/runner-cloud/src/sandboxCommands.ts`; see
`docs/packages/runner.md`).

The runner removes the workspaces of finished runs that nothing holds and that have not changed for 7 days, or 1 day when the disk is under 10% free, hourly by itself and on demand with `fx-runner prune` (`packages/fx-runner/src/job/workspacePrune.ts`, `packages/fx-runner/src/commands/prune.ts`, #1318).

The runner is installed with the script the cloud serves at `/install.sh`. The server verifies the signed release
metadata through the runner's own TUF client (`packages/release-verify`, shared with the runner's updater) and writes
the version, sizes and checksums into the script; if it cannot verify, the script prints one line and exits 1
(`apps/web/app/install.sh/route.ts`). The runner's own `update` reads the same signed metadata from the
`tuf-metadata` release of the public code repository and downloads from its release tags; a rollback to a kept version
is allowed only while the signed list still names it (`packages/fx-runner/src/update/updater.ts`).

A job the cloud hands a runner at protocol 29 or later carries a second signature that binds it to that one runner,
account, run and lease and lives a few minutes, and an engine session's guest holds only a placeholder for the Claude
credential: the runner attaches the real one on the host and the guest drops sudo at start
(`packages/runner-protocol/src/jobSignature.ts`, `packages/fx-runner/src/engineSession/modelRelay.ts`). A person who
runs a project as themselves stores a fine-grained, one-repository GitHub token on the machine with
`fx-runner credentials set-github-pat <owner/name>`. A machine that runs one project can be switched to another from the
Machines app without deleting the first one's plan (`packages/runner-cloud/src/projectSwitch.ts`).

The desktop can show wallpapers made from a typed description or a suggested one: the wallpaper dialog calls `POST /api/v1/account/wallpapers/generate`, which makes one call to the image model on the account's own AI Gateway key, saves the picture to the account's private library of 10, and the person previews, applies or undoes it. Which wallpaper is active is kept per browser, and a failure is shown as one fixed sentence chosen by its code (`packages/api/src/routes/wallpapers.ts`, `apps/workspace/shell/core/wallpaper-gen.js`, #1708, #1738, #1746). The picture is kept only when the gateway's own reply confirms zero data retention, which it puts on the reply message (`choices[0].message.provider_metadata.gateway`); a reply that does not is not kept, says so ("made but not kept") and is logged with the served provider and the names under `gateway`, never reply text (#1760, #1766).

It also hosts **workspace apps** (Forge): an owner installs an approved app from the Apps window, and it runs in a sandboxed frame whose calls go through the shell's bridge to `POST /api/v1/app-installs/{id}/calls`, including a model call on the account's own AI Gateway key and a relayed call to an app backend on the installer's machine
(`apps/workspace/apps/custom-apps/`, `packages/api/src/appBridge/`). The cloud half of the relay is built; the runner does not yet advertise app backends, so none runs
(`packages/fx-runner/src/daemon/appBackendAdvertise.ts`; see `docs/status.md`).

It also hosts the **site kit**, which turns a customer's repo into a
fact-verified project website (`packages/sitekit-claims`,
`packages/sitekit-template`, `packages/sitekit-checks`,
`packages/sitekit-publish-gates`), and a **partner layer** for resellers
(`packages/partners`).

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
  app-manifest/       workspace app manifest schema and bundle checks (the
                      content store and catalogue are in db)
  artifact-builder/   Forge artifacts: a chat request becomes a validated
                      single-file page saved as an app version, and a later turn
                      changes it by anchored edits (no route calls it yet)
  billing/            Stripe billing: webhook, account status/plan state, the
                      Engine plan's quantity item, the pinned portal
  cli/                the `fulcrumaxe` command line over the public API
  core/               tenancy + auth, work items and stages, corrections,
                      the assistant, verify rows and settings, the engine
                      bridge's read side
  db/                 Postgres schema, migrations, tenancy helpers
                      (withTenant), the row-level-security inventory
  decisions/          decision-type catalogue (including the engine's three
                      decisions), autonomy presets, decide()
  design/             shared visual tokens and components
  discussions/        the Discussions and work-item service
  env-build/ env-network/ env-orchestration/ env-presets/ env-spec/
                      the EnvSpec environment model: schema, presets,
                      Dockerfile build plan, network policy, ensure-env step
  features/           feature-exposure catalogue and emergency floor, and the
                      product surfaces (keys, defaults, the cached reader)
  fx-runner/          the local runner: job verification, role tools, the
                      Claude engine, the daemon, `setup`, the verify browser, the engine
                      bridge and the engine host
  gh-policy/          pure decision engine for the GitHub proxy
  github/             GitHub App webhook intake, event mapping, installation
                      tokens, merge-gate GraphQL documents
  hetzner/            typed, strict client for the Hetzner Cloud API (servers,
                      firewalls, SSH keys, pricing, snapshots and servers from an image,
                      the probe that checks a customer's token, and the fake that
                      staging serves); used by the API's machine routes and the web app
  interview/          project interview: sessions (rev-guarded writes), the turn
                      ledger and bounds, follow-up and gap-check turns, repo
                      signals, the PRD render and finish
  model-call/         server-side model calls over the account's own key
  model-connection/   bring-your-own-key connections: encryption, validation
  model-router/       Postgres-backed model routing, escalation, floors
  net-guard/          resolved-address SSRF classifier and checked DNS
  notify/             email for decision asks and engine events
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
                      the machine facts read model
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
tracked in `schema_migrations`.

Numbering blocks with files at HEAD:

| Block | Contents |
|---|---|
| `0001` | core tenancy schema |
| `0002`–`0011` | spend functions and security fixes, account-members grants and role gate, model-connection key-nonce grant, audit log made append-only, model routing |
| `0100` | site kit |
| `0200` | partner layer |
| `0400` | decision policy (dial history and receipts) |
| `0600`–`0627` | API core, session epoch and execution mode, work-item stages, API tokens, the Discussions/spec/work-item store, rate limiting, KPI views, the webhook outbox |
| `0628`–`0799` | role settings, run actions, the runner tables and leases, runner modes and consent, the sandbox reaper settings, EnvSpec, onboarding preview, plan import, repo pairing |
| `0800`–`1049` | decision asks and context rules, the plane push and merge queue sweeps, discovery analyses, the capacity queue, the assistant's conversations, memory proposals, the post-merge verify stage (`1003_verify_stage.sql` onward), the site kit's two routing roles (`1017_sitekit_role_routing.sql`), the `no_change` reason on run checks (`1018_run_checks_reason_no_change.sql`), the site kit's one-time preview (`1019_sitekit_preview.sql`), the runner's saved verify sign-in state (`1020_verify_sign_in_expiry.sql`), overlap facts on a blocked plane merge order (`1021_plane_merge_overlap_facts.sql`), a person's sign-off record for criteria a reviewer could not verify (`1022_criteria_verifications.sql`), the check names a merge round remembers (`1023_merge_conflict_round_expected_signals.sql`), the run's protocol version at claim time (`1025_runner_protocol_at_claim.sql`) and the engine bridge: audit actions (`1026`), the event store and read model (`1027_engine_bridge.sql`), commands (`1029`), decisions (`1030`), the halt marker (`1031`), the plan snapshot (`1032`), an index for the answers to one ask (`1033_engine_commands_ask_index.sql`) and the exact halt epoch on a command (`1034_engine_halt_stamp_exact.sql`); `1028` is not used. `1035_machine_tables.sql` adds the machine tables (a sealed Hetzner token, managed servers, project placements, sealed sign-in requests, daily usage), a sealed-credential reader and retention prunes. `1036_onboarding_tables.sql` adds the onboarding tables (the track an account chose, a repository's setup, the plan draft a person reviews, the published engine versions) and the table of pending device codes, and `1037_device_registration.sql` adds the functions that start, look up, approve, deny and poll a device code. `1038_engine_halt_by.sql` records who set an engine halt, and `1039_engine_notice_panels.sql` makes each engine change notice name the panels it touches and wakes open streams on it. `1040_runner_sandbox_inventory.sql` stores the sandbox list and host limits a runner reports, and `1041_sandbox_commands.sql` stores the signed stop, delete and reap commands queued for a runner's sandboxes. `1042_engine_bridge_connect.sql` adds the Connect and Disconnect commands and what a runner says it bridges, `1043_engine_watch.sql` the watch command, the slim status and the detail session, `1044_runner_sandbox_status_microvm_reasons.sql` the four reasons a microVM runner gives for not claiming, `1045_runner_host_load_model_auth.sql` a machine's last reported load and whether it holds model credentials, `1046_engine_ack_incomplete.sql` the flag that says a checkout search was cut short, `1047_runner_kvm_fact.sql` whether a machine said it has a usable KVM device (display only), `1048_engine_quantity.sql` the engine quantity an account pays for, whether it pays for a hosted plan and a flag for a quantity below the engines running, and `1049_engine_watch_leases.sql` who holds a live view of an engine and the right of any member to ask for one |
| `1050`–`1064` | the rented-server work and the machine jobs: the address a provisioning token is bound to (`1050`), the preflight codes a runner reports (`1051`), the heartbeat sandbox inventory (`1052`), the machine job claim path (`1053_machine_jobs.sql`), a create key on a managed server (`1054`), server lifecycle, orphans and delete (`1055`), who may issue `project_setup` (`1057`), the survey draft (`1059`), the index behind each Team panel's own time (`1061`), the machine-linked notice (`1062_machine_link_notice.sql`), the usage rollup into `machine_usage_daily` (`1063_machine_usage_rollup.sql`) and the staging fake provider's state (`1064_fake_provider_state.sql`); `1056`, `1058` and `1060` are not used |
| `1065`–`1068` | the interview sessions table and its definer role (`1065_interview_sessions.sql`), the session job report facts and the account's operate epoch (`1066_session_job_contract.sql`) and the engine session sandboxes view (`1068_engine_session_sandboxes.sql`); `1067` is not used |
| `1070`–`1100` | the Claude sign-in link, cloud side (`1070_machine_login.sql`), the setup's push (`1071_setup_push.sql`), the install pull request step and its watch (`1072_setup_install_pr.sql`, `1073_setup_install_watch.sql`), the orphan "kept" mark and the hourly IPv4 price on a managed server (`1074`, `1076`), system stops of engine sessions (`1077_engine_system_stops.sql`), the machine cleanups a removed or moved project leaves (`1082`, `1083`), the finish phase that makes the first Discussions (`1085_setup_finish.sql`), the read of an install's base commit for the merge (`1088`), the engine session lease (`1092_engine_session_lease.sql`), engine updates (`1093_engine_updates.sql`), a server row following a reconnected Hetzner token (`1095`), the public survey's capability and consent (`1096`, `1098`), private repo twins (`1097_repo_twins.sql`, `1099_twin_exclusion_connect.sql`) and the system first start of an engine session (`1100_engine_system_start.sql`); `1069`, `1075`, `1078`, `1079`, `1080`, `1081`, `1084`, `1086`, `1087`, `1089`, `1090`, `1091` and `1094` are not used |
| `1101`–`1122` | a private twin's paths and plan adoption (`1103_twin_paths_adopt_draft.sql`), the operate queue (`1105_engine_operate_queue.sql`), the twin's install files at the finish (`1107_setup_finish_twin_paths.sql`), the twin's seed, publish, sync, parity check and sync pull request (`1108_twin_seed.sql`, `1110_twin_publish.sql`, `1111_twin_sync.sql`, `1112_twin_parity.sql`, `1115_twin_sync_pr.sql`), the engine update's pull request and restart (`1109_engine_update_pr.sql`) and the wait a job is given while the cloud opens its pull request (`1114_machine_job_cloud_window.sql`), the twin sweep's lists, claims and visibility guard (`1116_twin_work.sql`), a twin's merge audit row and its issue imports (`1117_twin_merge_audit.sql`, `1118_twin_issue_import.sql`), the finish phase started by a person's merge (`1120_setup_install_merged.sql`), a project's GitHub identity (`1121_repo_github_identity.sql`) and the runner's reported platform (`1122_runner_facts_platform.sql`); `1101`, `1102`, `1104`, `1106`, `1113` and `1119` are not used |
| `1123`–`1164` | carrying an engine's state on a move (`1123_state_carry.sql`, `1124`, `1140`), the GitHub sign-in relay (`1125`) and the GitHub account a runner reports (`1134_runner_github_identity.sql`), the interview's turn ledger and settings (`1126`, `1128`, `1132`) and its link to a setup (`1127`, `1143`, `1144`), the engine version on a system start (`1130`), the runner's report that it stopped a session for a repository token it could not refresh (`1131_engine_repo_token_stop_report.sql`), parking and starting a managed server (`1133_machine_park.sql`, `1135`, `1136`, `1139`, `1141`, `1142`), the restart after a switch back to the app (`1137`), the engine count lock on starts (`1138`), the retry and failure codes of the setup finish (`1145`, `1146`) a draft that came from a public repository (`1147_draft_from_public.sql`), the limits on the "Retry finishing" click (`1148`), the audit actions of the money moves a member starts (`1149_billing_move_audit_actions.sql`), the column-scoped writes and account fences of the security sweep (`1150_column_scoped_writes.sql`, `1151_setup_install_fence.sql`, `1152_account_fences.sql`), the pin on a private twin's approved rule files (`1153_twin_rule_pin.sql`), the platform's on/off settings for product surfaces (`1154_surface_settings.sql`) the Inbox notice for engines running over the engines paid for (`1155_engines_over_paid_notice.sql`), what the operator console's Surfaces page may read (`1156_surfaces_console_reads.sql`) the eleventh surface key, `labs` (`1157_surface_key_labs.sql`) the setup step a rented server reports (`1158_machine_boot_report.sql`) the Visual QA probe's audit action (`1159_visual_qa_probe_audit.sql`), the GitHub proxy's read of a run's surface layers (`1160_gh_proxy_surface_states.sql`), the twelfth surface key, `engine_assistant` (`1161_surface_key_engine_assistant.sql`), the content store for workspace app bundles (`1162_app_blobs.sql`) the per-person engine email preferences and deliveries (`1163_engine_notify.sql`) and the catalogue tables and owner functions for workspace apps (`1164_app_catalog.sql`); `1129` is not used |
| `1165`–`1185` | the workspace apps work and the account's own controls: two more surface keys, `apps` and `app_market` (`1165`), the repository on the engine email reads (`1166`), the two-repo check of a private twin, off behind a flag (`1167`), the Inbox notice for Stripe turning tax off and a person's dismissing a notice (`1168`, `1169`), an app's backend jobs, the apps bridge's call record, the file host's resolver, the runner's reads and writes about a backend, publishing an app from a runner and removing a backend's tombstone (`1170`, `1171`, `1173`, `1174`, `1175`, `1177`, `1178`, `1180`), the audit actions and stamps of an account's data export and 14-day deletion window (`1172`, `1176`, `1179`), and the check on a version's file list (`1181`), the reservation behind an app's model-call limit (`1182`), the apps relay's call queue (`1183`), the runner capability for moving an engine to its new layout (`1184`) and the purge of an account whose deletion window has ended (`1185_account_purge.sql`) |
| `1188`–`1190` | the apps relay's runner side (`1188`) and, for a private twin in two-repo mode, the direct sync with no pull request (`1189_twin_sync_direct.sql`) and the periodic re-check of a twin nobody has checked for six hours (`1190_twin_parity_stale_list.sql`) |
| `1191`–`1202` | the account owner's limits on one app's model calls (`1191_app_model_limits.sql`), Sign in with Vercel as a second way to fill the account's one Vercel connection (`1192_vercel_connections_oauth.sql`), the leak detector on a two-repo twin's public repository (`1193_twin_leak_detector.sql`), the runner capability `engine_two_repo_v1` (`1194`), the narrow read the engine system start needs of a machine's capabilities (`1195_machine_runner_lists.sql`), `host_resumed` as a known engine event (`1197_engine_host_resumed.sql`), generated desktop wallpapers (`1200_account_wallpapers.sql`), the installed version of an engine update read from the machine (`1201_engine_update_installed_version.sql`) and the re-issue of an engine start that expired unclaimed (`1202_engine_start_reissue.sql`); `1196`, `1198` and `1199` are not used |
| `1205`–`1213` | a merged engine update ending when the machine's engine reports the new version (`1205_engine_update_completes.sql`), the per-project switch for applying engine updates automatically (`1206_engine_update_auto_apply.sql`), memory sync: what a machine says it has not saved, and the `mem_sync_v1` capability (`1207_memory_sync.sql`), keeping an existing engine at setup and its audit action (`1209_setup_adopted_existing.sql`, `1210_engine_adopted_audit.sql`), the index behind the machine host's own words on the Team page (`1211_engine_events_host_words.sql`) the runner's reasons for refusing a repo's engine (`1212_engine_bridge_refused.sql`) and the rest of memory sync: the server a card came from, the notices for files too large or gone, the cards whose file was deleted on the machine and the read limit (`1213_memory_sync_additions.sql`); `1203`, `1204` and `1208` are not used |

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
jobs are `pr-gates` (public pull requests only: what the body may cite and that
the diff adds no overlay path), `check` (runs `scripts/check.sh`, 90-minute
timeout, 175 in a merge-queue run while `ROLLUP_ENABLED` is `true`), `workspace-e2e` (pull requests and merge groups, three Playwright shards for each of the three viewport projects, with a `workspace-e2e-required` job that reports the required names once every shard passed) and `e2e-runner`.
Each job is skipped when the repository variable `CI_DISABLED` is `true`, and
`runs-on` is `ubuntu-latest` on a public repository.
On a hosted runner Nix is installed with `fallback = true`, so a throttled Actions cache
falls back to `cache.nixos.org` instead of failing the job.

A pull request run is scoped by `scripts/ci/affected.mjs`: `full`, `affected` or,
on the private repository, `overlay` (a package left out of the pnpm workspace by a
`!` entry is no node in its graph). The `ci:full` label forces a full run
(`.github/workflows/ci-full-label.yml` re-runs the latest run when the label is
added), and `scripts/ci/full-run-triggers.json` lists the paths that force one
and the extra test edges and repository-wide scans that select more packages.
A merge-queue run is scoped by the whole group (every commit back to the target
branch, with each pull request's labels): `workspace-e2e` is narrowed to it, `check` keeps
its full suite, and anything the script cannot establish answers `full`.
A dormant `Rollup` step in the merge-queue run (`scripts/ci/rollup-position.mjs`,
on only while the repository variable `ROLLUP_ENABLED` is `true`) lets an entry
with another entry on top of it wait instead of running the suites.
The workflow checks out with `persist-credentials: false` and a read-only
`contents` token, since `check.sh` runs `pnpm install` (arbitrary lockfile
lifecycle scripts). `.github/dependabot.yml` also exists.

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
- `apps/web/lib/onboardingHandoff.ts`
- `packages/runner-cloud/src/engineUpdatePr.ts`
- `packages/runner-cloud/src/engineOperateQueue.ts`
- `packages/fx-runner/src/job/workspacePrune.ts`
- `packages/fx-runner/src/commands/prune.ts`
- `packages/core/src/repos/twins.ts`
- `packages/db/migrations/README.md`
- `packages/db/migrations/1003_verify_stage.sql`
- `packages/db/migrations/1017_sitekit_role_routing.sql`
- `packages/db/migrations/1018_run_checks_reason_no_change.sql`
- `packages/db/migrations/1019_sitekit_preview.sql`
- `packages/db/migrations/1020_verify_sign_in_expiry.sql`
- `packages/db/migrations/1021_plane_merge_overlap_facts.sql`
- `packages/db/migrations/1022_criteria_verifications.sql`
- `packages/db/migrations/1023_merge_conflict_round_expected_signals.sql`
- `packages/db/migrations/1025_runner_protocol_at_claim.sql`
- `packages/db/migrations/1027_engine_bridge.sql`
- `packages/db/migrations/1029_engine_commands.sql`
- `packages/db/migrations/1030_engine_decisions.sql`
- `packages/db/migrations/1031_engine_halt.sql`
- `packages/db/migrations/1032_engine_plan.sql`
- `packages/db/migrations/1033_engine_commands_ask_index.sql`
- `packages/db/migrations/1034_engine_halt_stamp_exact.sql`
- `packages/db/migrations/1035_machine_tables.sql`
- `packages/db/migrations/1036_onboarding_tables.sql`
- `packages/db/migrations/1037_device_registration.sql`
- `packages/db/migrations/1038_engine_halt_by.sql`
- `packages/db/migrations/1039_engine_notice_panels.sql`
- `packages/db/migrations/1042_engine_bridge_connect.sql`
- `packages/db/migrations/1043_engine_watch.sql`
- `packages/db/migrations/1044_runner_sandbox_status_microvm_reasons.sql`
- `packages/db/migrations/1045_runner_host_load_model_auth.sql`
- `packages/db/migrations/1046_engine_ack_incomplete.sql`
- `packages/db/migrations/1048_engine_quantity.sql`
- `packages/db/migrations/1049_engine_watch_leases.sql`
- `packages/billing/src/engineItems.ts`
- `packages/release-verify/`
- `packages/api/src/routes/engine-watch.ts`
- `packages/fx-runner/src/engineBridge/`
- `packages/fx-runner/src/engineHost/`
- `packages/runner-cloud/src/deviceFlow.ts`
- `apps/web/app/link/page.tsx`
- `packages/api/src/routes/engine.ts`
- `apps/workspace/apps/team/`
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
