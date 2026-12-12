# Docs

The full documentation map for this repo: what each page covers and where
to start.

Sources:
- `apps/`
- `packages/`
- `apps/workspace/apps/`
- `docs/agents/builder-guide.md`
- `docs/stats/README.md`
- `AGENTS.md`

## Overview

- [README](../README.md) — the pipeline from proposal to browser check in one page, repo layout, getting set up, commands, the database migration scheme, and CI.
- [Architecture](architecture.md) — the two repository planes, workspace project dependency graph, how a request moves from browser to Postgres, the pipeline (merge gate, merge queue, post-merge verify, the cloud's own `fx-gate1`, where an agent runs, the engine bridge, including a refused repo, an update that merges itself and a project that already has the engine, verdict envelopes) and the assistant.
- [Status](status.md) — what the pipeline does today (including the post-merge browser check, the Engine plan, the live view of an engine, each person's engine email switches, the workspace apps' Apps window, model call and relay, the account purge, the health check's named dependencies, the engine host's chained turns, the move of an engine to its new layout, how an engine update is merged (by hand or automatically), restarted and ended, setting up a project that already has the engine, a runner's reasons for refusing an engine, the descriptor closer every job starts through, desktop wallpapers (including "Surprise me"), memory sync with its restore request, Debian 13 for a rented server, how a blocked sandbox on Ubuntu is told and the runner's trusted copies of its start-up tools, and a private twin's direct sync), what is built but off until configured, which parts of the machine and microVM work are built but off until configured, and every workspace project with its test evidence.
- [Testing](testing.md) — what `scripts/check.sh` runs, how CI scopes a pull request (including the test edges and repository-wide scans that select extra packages), the repository-wide guard tests, e2e projects, and how test fakes stay as strict as the real services.
- [Decisions](decisions.md) — a log of specific technical decisions, why they were made, and where they still hold at HEAD.
- [Builder guide](agents/builder-guide.md) — the working checklist for anyone, human or agent, changing this repo: the check, the guard tests, migrations, database tests, fakes, UI work and the pull request. The root `AGENTS.md` points to it.
- [Stats and KPIs](stats/README.md) — the work-item stage model, the KPI views and the `@fx/stats` formula registry.

## Packages

- [`@fx/db`](packages/db.md) — Postgres schema, migrations, tenancy helpers.
- [`@fx/core`](packages/core.md) — tenancy and auth: sessions, sign-in, invitations, membership, role authorization.
- [`@fx/spend`](packages/spend.md) — reservation, metering and caps across three independent budgets.
- [`@fx/billing`](packages/billing.md) — Stripe billing: the hosted plans, the Engine plan's per-engine quantity item on the same subscription, the pinned customer portal, the check that a Stripe price equals the shown price, the audit trail of money moves, and the Inbox notice when running engines exceed the paid ones.
- [`@fx/partners`](packages/partners.md) — partner layer.
- [`@fx/decisions`](packages/decisions.md) — decision-type catalogue, presets, and the pure `decide()` resolver.
- [`@fx/runner`](packages/runner.md) — per-role sandbox orchestration and the `ExecutionTarget` seam; also the local runner's engine bridge (including how `engine-bridge enable` finds the engine's checkout and its state directory) and engine host (`fx-runner engine-host`), its platform support, the microVM engine (VM helper and its install plan, sandbox daemon and SDK adapter, egress proxy, the per-job VM lifecycle and the job's model token inside a VM), the engine host's model, permission settings and team-log poll, the claim journal and `doctor`'s checks, the descriptor closer and the root-only rule for the programs it runs through, the umask and group-write rules for the engine's files, the report of why a repo's engine was refused, the clone size watch, sandbox inventory and signed sandbox commands, the project setup job, in a microVM or in the OS sandbox, with its push and the install pull request, the engine update job, the project survey run, the Claude sign-in link on a machine, the engine session jobs on both tiers, the cloud's own stops of them and the lease that ends a session the cloud no longer covers, the Servers tab's actions and Hetzner wording, how the runner is installed and updated from signed release metadata, how it prunes the workspaces of finished runs, and how a persistent app backend is launched and when a runner may offer one.
- [`@fx/runtime`](packages/runtime.md) — model/runtime adapters.
- [`@fx/model-router`](packages/model-router.md) — data-driven model routing, escalation, floors.
- [`@fx/model-connection`](packages/model-connection.md) — customer bring-your-own-key model connections, the sealed Hetzner token, the sealed GitHub and Claude sign-in codes and the sealed chunks of an engine's state carried on a move.
- [`@fx/roles`](packages/roles.md) — the ported role cards and the manifest that binds them.
- [`@fx/gh-policy`](packages/gh-policy.md) — pure decision engine for the GitHub proxy.
- [`@fx/app-manifest`](packages/app-manifest.md) — workspace app manifest, bundle checks, the content store's interface and the file-path check that answers `invalid_files` (the store and the catalogue behind it are in `@fx/db`).
- [`@fx/trust`](packages/trust.md) — untrusted-text provenance gate.
- [`@fx/test-guard`](packages/test-guard.md) — vitest setup that fails any test reaching a model API.
- [`@fx/sitekit-claims`](packages/sitekit-claims.md) — claim schema and the render-refuses-unverified gate.
- [`@fx/sitekit-template`](packages/sitekit-template.md) — the fixed site template.
- [`@fx/sitekit-checks`](packages/sitekit-checks.md) — deterministic mechanical checks over rendered output.
- [`@fx/hetzner`](packages/hetzner.md) — typed Hetzner Cloud API client (servers, snapshots, images) the provider-neutral machine seam, the probe that checks a customer's token, and the fake of the API that staging serves; the API's machine routes use the client to quote, create and delete a server, and answer `server_outcome_unknown` when a create may have landed without an answer, and what happens to a server afterwards (follow-up, the orphan sweep, reboot, keep and delete-orphan, and delete with its project) and how its cost is worked out for Budget & billing.
- [`@fx/design`](packages/design.md) — the shared visual token/component layer.

## Apps

- [`apps/web`](apps/web.md) — the Next.js App Router console, including the `/link` page where a person approves a machine, the Machines routes (including a machine's switch to another project), the install pull request, plan layout and keeping an existing engine, plan draft, survey, engine update (including its merge and automatic-merge routes), the runner's memory-sync route and the restore request, the create-repo callback, engine stop retry and private twin routes (including approving a changed rule file), the session rate limits, the product surfaces an account has (which the shell, the runner routes, the assistant, handoff and plan-import routes, the GitHub proxy's sandbox path and the scheduled sweeps follow), the one strict session-cookie parser, the route a rented server's boot script reports its setup step to, the apps routes (publish from a runner, the file host for an install, an app's backend jobs and the runner's reads), the account data export and deletion routes, the wallpaper routes, and the `/install.sh` route for the runner.
- [`apps/workspace`](apps/workspace.md) — the imported fulcrumaxe workspace UI, filtered to a cloud build profile; its first-party apps (onboarding, with its engine track and the retry of a failed install, Machines with its SSH keys, a rented server's setup step and one project per machine, Model Key with its labs probe, pipeline, with its Inbox account notices, needs-you, team, with its failed-stop row, engine update card (with Merge update and the automatic-merge switch), next-step card (including the runner's reason for refusing an engine), Engine Console (asks, command bar, Why table) and the deep link an engine email carries, runs and others) are under `apps/workspace/apps/`; the shell's apps bridge, the account deletion banner and the build's dynamic-import following are on the same page.
- [`apps/live-e2e`](apps/live-e2e.md) — live end-to-end packs: manifest, selection, targets and the `plan` command.

## Cross-cutting

- [Data model](data-model.md) — the tenant schema across all migrations, up to `1212`.
- [Security](security.md) — the tenancy, auth and RLS model, the engine bridge's trust rules (including checkout discovery and the recent sign-in a halt clear needs), the device-code link flow, the Engine plan's billing and coverage rules, the live-view lease, the `/install.sh` route, and the VM helper, microVM policy and egress, the job token's handling inside a microVM, signed sandbox commands, the OS-sandbox guest for a project setup, the claim-time binding of a job to its runner, the host's record of which engine-session disks started under the sudo drop, the model credential that stays on the host in an engine session, billing's Checkout and price rules, the twin publish rules and the account fences in the database, the allow-list sandbox a persistent app backend would run in, the descriptor closer and the root-only rule for the programs a job starts through, the one group-write fault the runner mends, the automatic engine-update merge's gates, keeping an existing engine, memory files from a machine and the restore job, the runner's rule that its start-up tools come from copies nobody else can change, socket paths that are never cut, and the staging fake's gate.
- [Operations](operations.md) — running and operating this repo, including the CI jobs and the dormant merge-queue rollup switch.
- Operator runbooks (hosted Postgres, billing, staging) are not part of this public tree.
