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
- [Architecture](architecture.md) — the two repository planes, the workspace project dependency graph, how a request moves from browser to Postgres, the pipeline (merge gate, merge queue, post-merge verify, the cloud's own `fx-gate1`), where an agent runs, verdict envelopes and the assistant.
- [Status](status.md) — what the pipeline does today, what is built but off until configured, what is not proven, and every workspace project with its test count.
- [Testing](testing.md) — what `scripts/check.sh` runs, how CI scopes a pull request (including the test edges and repository-wide scans that select extra packages), the repository-wide guard tests, e2e projects, and how test fakes stay as strict as the real services.
- [Decisions](decisions.md) — a log of specific technical decisions, why they were made, and where they still hold at HEAD.
- [Builder guide](agents/builder-guide.md) — the working checklist for anyone, human or agent, changing this repo: the check, the guard tests, migrations, database tests, fakes, UI work and the pull request. The root `AGENTS.md` points to it.
- [Stats and KPIs](stats/README.md) — the work-item stage model, the KPI views and the `@fx/stats` formula registry.

## Packages

- [`@fx/db`](packages/db.md) — Postgres schema, migrations, tenancy helpers.
- [`@fx/core`](packages/core.md) — tenancy and auth: sessions, sign-in, invitations, membership, role authorization.
- [`@fx/spend`](packages/spend.md) — reservation, metering and caps across three independent budgets.
- [`@fx/billing`](packages/billing.md) — Stripe billing: the hosted plans, the pinned customer portal, the check that a Stripe price equals the shown price, and the audit trail of money moves.
- [`@fx/partners`](packages/partners.md) — partner layer.
- [`@fx/decisions`](packages/decisions.md) — decision-type catalogue, presets, and the pure `decide()` resolver.
- [`@fx/runner`](packages/runner.md) — per-role sandbox orchestration and the `ExecutionTarget` seam; also the local runner: platforms, sandbox, microVM engine, install and update, verify browser and app backends.
- [`@fx/runtime`](packages/runtime.md) — model/runtime adapters.
- [`@fx/model-router`](packages/model-router.md) — data-driven model routing, escalation, floors.
- [`@fx/model-connection`](packages/model-connection.md) — customer bring-your-own-key model connections and the other sealed credentials.
- [`@fx/roles`](packages/roles.md) — the ported role cards and the manifest that binds them.
- [`@fx/gh-policy`](packages/gh-policy.md) — pure decision engine for the GitHub proxy.
- [`@fx/app-manifest`](packages/app-manifest.md) — workspace app manifest and bundle checks (the store and the catalogue are in `@fx/db`).
- [`@fx/trust`](packages/trust.md) — untrusted-text provenance gate.
- [`@fx/test-guard`](packages/test-guard.md) — vitest setup that fails any test reaching a model API.
- [`@fx/sitekit-claims`](packages/sitekit-claims.md) — claim schema and the render-refuses-unverified gate.
- [`@fx/sitekit-template`](packages/sitekit-template.md) — the fixed site template.
- [`@fx/sitekit-checks`](packages/sitekit-checks.md) — deterministic mechanical checks over rendered output.
- [`@fx/hetzner`](packages/hetzner.md) — typed Hetzner Cloud API client, the machine provider seam and the staging fake.
- [`@fx/design`](packages/design.md) — the shared visual token/component layer.

## Apps

- [`apps/web`](apps/web.md) — the Next.js App Router console and API host: routes, crons, rate limits and product surfaces.
- [`apps/workspace`](apps/workspace.md) — the imported fulcrumaxe workspace UI, filtered to a cloud build profile, and its first-party apps.
- [`apps/live-e2e`](apps/live-e2e.md) — live end-to-end packs: manifest, selection, targets and the `plan` command.

## Cross-cutting

- [Data model](data-model.md) — the tenant schema across the migrations.
- [Security](security.md) — the tenancy, auth and RLS model, the trust and merge-gate rules, the sandbox and runner boundaries, billing rules and what is not enforced yet.
- [Operations](operations.md) — running and operating this repo: CI, the settings an operator sets and product surfaces.
- Operator runbooks (hosted Postgres, billing, staging) are not part of this public tree.
