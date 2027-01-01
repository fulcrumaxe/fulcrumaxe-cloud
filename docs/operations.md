# Operations

How to get a working dev environment, what CI runs and where, and the settings an operator has to know about. What `scripts/check.sh` runs is on [the testing page](testing.md#the-check). See [the security model](security.md) for the guarantees these checks protect.

Sources:
- `flake.nix`
- `scripts/check.sh`
- `scripts/check-globalsetup-env.sh`
- `.github/workflows/ci.yml`
- `.github/dependabot.yml`
- `packages/db/test/globalSetup.ts`
- `packages/db/scripts/check-migration-order.sh`
- `scripts/ci/affected.mjs`
- `scripts/ci/same-tree.mjs`
- `scripts/ci/rollup-position.mjs`
- `apps/web/env-manifest.ts`
- `packages/github/src/handledEventNames.js`
- `infra/sandbox-image/versions.lock.json`
- `packages/runner/src/sandboxRuntime.ts`
- `package.json`

## Dev shell

`flake.nix` defines the one dev environment every developer, CI job and worktree uses (`nix develop`). Its `devShells.${system}.default` provides Node 24, `pnpm`, PostgreSQL (`initdb`/`pg_ctl` for the throwaway test clusters `packages/db` provisions), `git`, `jq`, `procps` (so `ps` is on the minimal `PATH` of the NixOS CI runner, #985), `go` (for the VM helper in `packages/fx-runner/vmhelper`, which is Go with the standard library only; it is in the shared package list, so the CI shell has it too, #986), `sqlite`, `duckdb`, and a pinned Python 3.12 closure (`pythonEnv`) covering `requirements.txt` for the autonomous-team backend tooling. It also vendors Playwright's Chromium browser binaries through the Nix binary cache (`playwrightBrowsers`) rather than letting `@playwright/test` download them over the network at install time, and sets `LD_LIBRARY_PATH` so compiled Python wheels (`duckdb`, etc.) link correctly on NixOS. No Python virtualenv is built on shell entry — `scripts/check.sh` never touches Python, so that cost would be paid on every CI job for no benefit there; a developer who needs the Python-side team tooling runs `scripts/setup-deps.sh --venv` separately.

The lean `ci` shell (`nix develop .#ci`, which the workflow uses; D#507) takes the shared package list and adds only what CI's tests need: Python 3 with PyYAML, `actionlint`, `dash`, `shellcheck`, `curl`, `gawk`, `diffutils`, `perl` and `socat`. `socat` is there because the runner's real-host tests skip with "socat is not on PATH here" without it; about 85 of them never ran in public CI before it was added (#1789).

## Local setup

`nix develop` opens the dev shell described above; `bash scripts/check.sh` from inside it runs the same checks CI runs (below).

## `scripts/check.sh`

The same script runs on a workstation, in CI and as the platform's own check step. It has a full mode and an affected mode (`FX_CHECK_AFFECTED`), and stops at the first failure. The steps, the mode rules and the repository-wide guards are on [the testing page](testing.md#the-check). The test step runs with the model credentials unset and `FX_FORBID_MODEL_CALLS=1` (see [the zero-model-token test rule](security.md#the-zero-model-token-test-rule)).

On a self-hosted CI runner the test step runs vitest with 3 workers, because the runner's memory limit was reached at one worker per core (#1747); `FX_VITEST_MAX_WORKERS` sets another number anywhere (a positive integer with no leading zero, at most 1024; anything else stops the script before install, lint and typecheck), and with it unset elsewhere vitest keeps its default.

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, on pull requests (opened, synchronize, reopened) and on `merge_group` for GitHub's merge queue. Its jobs:

- `pr-gates` (public pull requests only): the PR link policy and the publish denylist.
- `check-static`, `check-tests (<n>/4)` and `check`: `scripts/check.sh` under `nix develop .#ci`, split into everything but the vitest suite and four vitest shards ([the testing page](testing.md#the-check)); the required `check` passes only when all five did. The run uses the scope `scripts/ci/affected.mjs` chose for the pull request. A push to `main` and a merge-queue run are always full for these jobs (a queue run's scope is computed from the whole group and narrows only `workspace-e2e`, #1048), with one exception: a merge-queue run for a single pull request whose tree is byte-identical to a head that already carries the cloud's `fx-gate1` success skips the test steps (`scripts/ci/same-tree.mjs`, #923). The timeout of `check-static` and of each shard is 90 minutes, because a full-scope run in the queue has passed 60 (#915); it is 175 minutes in a merge-queue run while the repository variable `ROLLUP_ENABLED` is `true` (#939).
  - Private repository only: a pull request that changes only overlay paths gets the `overlay` scope, which runs `scripts/ci/overlay-checks.sh` and not the product suites. A vitest file that only tests an overlay script counts as overlay-only (#1260).
  - Shard 1 of the tests, on a GitHub-hosted runner only, then runs the engine session's standard-tier tests (`packages/fx-runner/test/engineSession/*.real.test.ts`) once more with Ubuntu's AppArmor profile for bubblewrap unloaded, and fails if one of them is skipped. One of them runs the engine's own team-log poll, from the public engine repository checked out at the commit named in that step. In the shards they skip, because that profile refuses the second sandbox level. This shows the tier works where the profile is out of the way, not that it works on a stock Ubuntu.
- `workspace-e2e`: Playwright for `apps/workspace`, once per viewport project (`desktop`, `phone`, `tablet`), each split into three shards (`workspace-e2e-shard (<project> <n>/3)`, 60-minute timeout, #1226). The `workspace-e2e-required` job reports the required `workspace-e2e (<project>)` names and passes only when all shards succeeded. It is skipped on a private pull request that changes only overlay paths (#894) and, like `check`, in a queue run whose tree was already proven. In a queue run its specs are scoped by the whole group's range back to the target branch, not by one pull request (#1048).
- `e2e-runner`: `pnpm test:e2e-runner`.

Merge-queue rollups (#939, dormant): a `Rollup` step in `check-static`, `check-tests`, `e2e-runner` and `workspace-e2e` runs only in a `merge_group` run and only while the repository variable `ROLLUP_ENABLED` is `true`. It runs `scripts/ci/rollup-position.mjs`, which lets an entry that has another entry on top of it in the queue wait instead of running the suites, and ends that entry as a success only once its own pull request is merged; an entry that becomes the last one, hits the wait cap, or meets any doubt or API error runs in full. It waits only when the live merge-queue rule on the branch groups by `HEADGREEN` and gives a check response timeout of at least 150 minutes (#959); otherwise it runs in full at once. While `ROLLUP_ENABLED` is `true`, the merge-queue timeouts of `workspace-e2e` and `e2e-runner` grow from 40 and 30 to 125 and 115 minutes; with the variable unset the step does not run and the timeouts keep their old values (`.github/workflows/ci.yml`). The script's own tests run with the other CI script tests (`scripts/ci/rollup-position.test.mjs`).

Runners: a public repository runs on GitHub-hosted `ubuntu-latest`; the private repository runs on a self-hosted runner (the `CI_RUNS_ON` repository variable can name another). Node, pnpm and PostgreSQL come from the same `flake.nix` dev shell a developer uses, so CI has no separate image. On a hosted runner Nix is installed with `fallback = true`, so a throttled Actions cache falls back to `cache.nixos.org` instead of failing the job, and the Nix store cache action skips the FlakeHub login the project has no account for (#1093). Every job has a timeout. A repository variable `CI_DISABLED=true` skips the jobs, and `CI_FORCE_FULL=true` forces every pull request run to full scope.

Forcing a full run on one pull request: add the `ci:full` label. `.github/workflows/ci-full-label.yml` re-runs the latest CI run for the head, and the scope step reads the label from the API (not from the event payload, which a re-run replays stale). While the label is on, a push runs full too.

Permissions and credentials: the top-level token is `contents: read`. The jobs that read labels or the pull request body add `pull-requests: read`; nothing in the workflow can write to the repository. Checkouts pass `persist-credentials: false`, so no job leaves a token in `.git/config`. `check-static` fetches two commits of history (`fetch-depth: 2`) so `check-migration-order.sh` can resolve `HEAD^1`, and `MIGRATION_ORDER_BASE: HEAD^1` points that script and `test-neon-shape.sh`'s parity check at the base each run actually merges onto. `FX_FORBID_MODEL_CALLS: "1"` is set at the workflow level.

## Before updating a runner

The engine session's microVM tests (`packages/fx-runner/test/vm/engineSession.real.test.ts`) need KVM and `fx-vmhelper`, which the pull request runners do not have. Run them on a machine that has the helper installed, from a checkout of the revision the runner is about to get, as a user in the `fx-vmhelper` group and not as root:

```bash
cd packages/fx-runner && env FX_VM_HELPER_SOCKET=/run/fx-vmhelper/helper.sock FX_VM_TEMPLATE=fx-agent \
  FX_VM_KERNEL=/opt/fx-vmhelper/templates/fx-agent/kernel FX_VM_ROOTFS=/opt/fx-vmhelper/templates/fx-agent/rootfs \
  FX_VM_AGENT="$PWD/../../infra/microvm-image/guest/agent.py" FX_VM_PUBLIC_NET=1 \
  pnpm exec vitest run test/vm/engineSession.real
```

Every test must pass. A run that reports them as skipped has checked nothing: a variable is missing or the user is root.

## Rolling the cloud back under newer runners

The cloud is deployed before runners that speak a newer protocol, and rolled back after them: put the runners back first, then the cloud. An older cloud refuses a newer runner at `hello`, and a runner already connected would have its reports refused, because the older strict schema does not know their new fields. A check-only job (capability `check_only_v1`, refusal detail `head_moved`) is new in this way: it is offered only to a runner that lists the capability, and the runner leaves the capability out for a cloud that refuses it. A job already offered has to finish or expire before the cloud is rolled back.

## Dependabot

`.github/dependabot.yml` configures one `package-ecosystem: "github-actions"` update stream, on the repo root, checked weekly. It does not configure an `npm`/`pnpm` ecosystem entry, so Dependabot does not open update PRs for JavaScript/TypeScript dependencies — only for the versions pinned in `.github/workflows/*.yml`.

## Settings an operator sets

The full list, with what happens when one is missing, is `apps/web/env-manifest.ts`. The ones that change what the pipeline does:

- `FX_QUEUE_JUMP` and `FX_QUEUE_JUMP_MIN_MINUTES`: the jump to the front of GitHub's merge queue for the cloud's own pull requests. On unless `FX_QUEUE_JUMP=off`, and only in a repository listed in `FX_GATE1_ATTEST_REPOS` (a customer's queue is never reordered). GitHub rebuilds every entry already in progress behind a jump, so at most one jump per repository is asked for in `FX_QUEUE_JUMP_MIN_MINUTES` (default 50). If GitHub refuses the jump the pull request is queued at the back and the refusal is reported (`merge_queue_jump_refused`); each enqueue fact records `queue_jump`, `jump_refused` or `jump_throttled`.
- `FX_REVIEW_STRUCTURED_OUTPUT`: whether a reviewer in the sandbox is also asked for its verdict as structured output (`--json-schema`). OFF unless the value is exactly `on`; off reads the final block alone. The local runner has its own switch in its own environment, `FX_RUNNER_REVIEW_SCHEMA=on`. It is off because it is not proven yet that a run with a limited tool list still gets the CLI's answer tool, or that the CLI accepts the schema. Switched on, a pass needs the structured answer: a pass (or a "could not check" with a readable list and no defect) written only in the final block is no verdict; a needs-fix or fail block, or one that names a defect, still stands, also beside an answer that cannot be used. Whether a run was asked is saved when it starts: turning the switch off does not change how a running review is read. In the first real run look at the `review.structured_answer` log event (the runner writes `structured_answer` in the run log): `tool_listed` (is the answer tool listed at the start), `calls` (was it called), and `how`: `at_once`, `after_retry`, `not_answered` (the tool was there and the reviewer did not use it), `null_answer` (the result line carried `null` for the answer, counted as not answered), `answer_tool_missing` (the run never had the tool) or `unusable` (an answer too large or not an object). `review.verdicts_differ` says the two answers disagreed. No event carries any of the review's text.
- `FX_GATE1_ATTEST_REPOS`: comma-separated `owner/name` code repositories where the cloud posts `fx-gate1` itself (see [the architecture](architecture.md#the-clouds-own-fx-gate1)). Unset, the cloud never posts it, and a paired item whose public pull request lacks only `fx-gate1` waits and then ends at Needs a person. Only a listed repository is ever labelled or attested, so a customer repository is never touched. A malformed value stops the worker at start with an error.
- `FX_HUMAN_MERGE_ONLY_REPO_IDS`: GitHub ids of repositories that only a person may merge. A malformed value locks every repository to human merges (fail closed).
- `FX_OPERATOR_SUBSCRIPTION`, `FX_OPERATOR_ACCOUNT_IDS`: the operator's own Claude subscription for allow-listed accounts; removing the first turns the feature off (see [the security model](security.md#the-operator-subscription-exception)).

- `FX_INTERVIEW_MANIFESTS_FILE`: the path of the JSON bundle of interview templates that the deploy writes. It must name a regular file (not a symlink or a pipe) of at most 4 MiB. Unset or unusable, interview start and finish answer `interview_unconfigured` and the app says the interview is not set up; the rest of the app works. Read at request time, never baked into the build.
- `FX_GATEWAY_HEALTH_URL`: optional, the address `/api/health` asks to see whether the model gateway can be reached (an unauthenticated request; the result is the `model_gateway_reachable` entry in the `dependencies` list, and it checks reachability only). Unset, it asks `https://ai-gateway.vercel.sh/v1/models`, and on a local deployment it asks nothing. Pointing it at a dead address rehearses the gateway failing: health then answers 503 (`apps/web/env-manifest.ts`, `apps/web/lib/dependencyHealth.ts`, #1656).
- `FX_MACHINE_KEK_V1`: the key that seals a person's Hetzner token. Unset, Hetzner machines are off and `/api/health` lists `machine_kek_unset`.
- `FX_MACHINE_PROVIDER_FAKE`: only the exact value `1`, and only when `FX_DEPLOY_KIND` is `staging`, opens `/api/_fake/hetzner` and lets the Hetzner client point at it (#1196). Set anywhere else, `/api/health` reports `fake_provider_in_production` (see [the Hetzner package](packages/hetzner.md#the-staging-fake)).
- `STRIPE_RECONCILE_KEY`: a restricted Stripe key, required in production; elsewhere unset means the reconcile job records `not_configured` and `/api/health` lists `stripe_reconcile_unset`. It never falls back to `STRIPE_SECRET_KEY` (#1210).
- `FX_RENTED_SERVER_PROTECTION_BYPASS`: staging only, optional, a secret. A separate, revocable Vercel Protection Bypass for Automation secret that a rented server's setup carries so it can fetch the install script and register behind Vercel Authentication. Unset, no bypass is rendered. Set on a deployment whose `FX_DEPLOY_KIND` is not `staging`, it is never used and `/api/health` (operator detail) names `rented_server_bypass_outside_staging` (#1472, see [the Hetzner package](packages/hetzner.md)).
- `FX_DEVICE_CODE_KEY`: the secret (at least 32 characters; a shorter value counts as missing) that the short code a person types to link a machine is hashed with. No deploy kind requires it. Unset, `POST /api/runner/device/start` and the lookup, approve and deny routes answer 503 `not_configured` and store nothing, so no machine can be linked by a typed code. Changing it ends every code still waiting, which last 10 minutes (`apps/web/env-manifest.ts`; the trust rules are in [the security model](security.md#the-device-code-flow)).
- `FX_DEVICE_FLOW_GLOBAL_PER_HOUR`: the most device codes that may be started in an hour across all addresses; 1,000 when unset or not a positive whole number. One address may start 10 an hour whatever this says.
- `STRIPE_PRICE_ID_STARTER`, `STRIPE_PRICE_ID_TEAM`, `STRIPE_PRICE_ID_SCALE`: the Stripe prices of the three hosted plans (comma-separated lists; the first is sold). Staging requires them. Production requires them only while the `hosted_plans` surface is on by default for `FX_DEPLOY_ENV`, which it is not in production, so a production build may leave them unset (`requiredWhenSurface` in the manifest; the build check consults only the catalogue default, since stored environment rows are not visible to a build). With them unset, checkout of a hosted plan answers `hosted_plan_unavailable`; a value that is set but not a Stripe price id still stops the server starting (#1518).
- `STRIPE_PRICE_ID_ENGINE`: the Stripe price of one engine in per-engine billing (a comma-separated list like the hosted-plan prices; the first is the one Checkout sells). Unset, per-engine billing is not offered: checkout and quantity changes answer `invalid_plan`, `/api/health` lists `engine_price_unset` for an authenticated caller and the server still starts. The plan data must carry the engine plan's price as well, or health lists `engine_plan_unconfigured`. A blank value, or an id also listed under a hosted plan or a site-kit product, fails the start.
- `STRIPE_PRICE_ID_MACHINE_PERSONAL`, `STRIPE_PRICE_ID_MACHINE_BUSINESS`, `MACHINE_LICENCE_BUSINESS_PEOPLE`: what a licence for a new machine server is sold as: a one-time Stripe price for each kind (the first of a comma-separated list is sold) and the number of people a business licence includes. A kind is for sale only with its price, and for business the number, and also `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `APP_ORIGIN`; anything missing, checkout answers `billing_not_configured` and no session is made. The webhook endpoint must be sent `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.updated` and `charge.dispute.closed`: without the first two a payment makes no licence until the regular check finds it, and without the last four a refunded or disputed licence is not taken back. The reconcile job `machine_checkout_check` asks Stripe about sessions that have not ended, every 15 minutes.
- A licence payment that made no licence (the account is closed, or the payment was reversed first) is a row in `machine_payment_problems`, ids only, until a person sets its `resolved_at`. So is a checkout whose state could not be learned for 24 hours, by failed reads or by reads that leave it open (`unreadable`): it closes itself once the state is known, and you are told that too; until then that account cannot buy unless the row is resolved (a bank payment known to be on its way blocks regardless), so check the session in the Stripe dashboard first, and give the licence with the operator script if it was paid. **Before you resolve one,** open the session in the Stripe dashboard: resolve only if it shows expired, or unpaid with no payment processing. If it is paid, give the licence with the operator script or refund it; if a payment is processing, leave the row. A resolved case that is unchanged is only told again once a day, for 180 days after you resolved it, and blocks nothing (to stop it sooner, set the checkout's `ended_as`); a purged account's session still unsettled after 180 days is told once more (`given_up`) and its record deleted; if the session later reads as paid or being paid you are told (`read_after_all`), and a payment on its way blocks again. A key refused for 24 hours is one case for the whole app (`key_refused`). The one-request-at-a-time lock of a purchase lasts two minutes. A refused key and a failing read are timed apart (a day each), and a good read ends both. A payment after its account was purged (`account_closed`; `machine_purged_sessions` keeps session and account id for this) or for a licence price with no record at all (`unknown_session`, no account, amount and currency) is listed too. A paid checkout that the check or a new press finds without its events is held against the charge first: refunded in full or disputed, it makes no licence, so the Stripe key also needs to read disputes. With the `FX_STALL_ALERT_*` settings the operator is told of each once on the ops alert issue; without them nothing is sent, and the rows wait.
- `STRIPE_PORTAL_CONFIGURATION_ID`: optional pin for the customer-portal configuration every portal session uses. Unset, the app finds or creates its own, which offers the payment method, invoices and cancellation but no plan or quantity change (those go through the app's own routes, which take payment first). A pinned configuration that is inactive or allows item changes is refused, and then no portal opens.
- `FX_DEPLOY_COMMIT`: the commit a deployment made from the command line is running. `/api/health` reports the platform's git commit, which such a deployment does not have, so without this the post-merge verify stage cannot tell what is deployed and ends its row `unverified` with `commit_not_deployed`. The deploy command stamps it (`vercel deploy --env FX_DEPLOY_COMMIT=<commit>`).
- `FX_VERIFY_OWN_HOSTS`: extra custom hostnames of this project that may receive the Deployment Protection bypass header on the verify health read and the sweep kicks. Besides these, only the hosts Vercel names (`VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`) count. Without a match a protected app reads as unreachable. `VERCEL_AUTOMATION_BYPASS_SECRET` is provided by Vercel when Protection Bypass for Automation is on.
- `FX_READER_SLICE_MS`: how long one slice of a hosted run's log may be read (10,000 to 600,000 ms). On a Vercel deployment a run's log is read by its follower in slices of at most 300,000 ms when this is unset; elsewhere, unset, the process that started the run reads it. `0` turns slicing off, on Vercel too. Setting it to `0` while runs are being read in slices stops and fails those runs after about 15 minutes without a save, and only Retry works on them, so change it only when no sandbox runs are active.

The GitHub App has to be subscribed to the `check_run`, `check_suite` and `status` events as well as the issue and pull request ones: they wake the merge queue and the gate to look again when CI finishes, and map to no work item change. The events the cloud handles are listed in `packages/github/src/handledEventNames.js`; an App created before those three were added needs them added by hand in its settings.

The sandbox image is pinned by digest, `image.repository@image.digest` in `infra/sandbox-image/versions.lock.json`; `packages/runner/src/sandboxRuntime.ts` reads it and refuses to start with an empty or malformed digest. Changing the image (it now carries Postgres 18 server binaries and a Playwright Chromium for the review sandbox) means publishing it and recording the new digest in that file.

## Turning product areas on and off

With `FX_DEPLOY_ENV` unset or `production` and no stored state, only the `engine` and `apps` surfaces are on, so a production deployment starts with the pipeline and the other product areas off, answering `404 surface_off` (the list of surfaces and what each gate covers is on [the apps/web page](apps/web.md#product-surfaces)). `FX_DEPLOY_ENV=staging` or `dev` turns every surface on. The environment flag is the coarse switch and needs a redeploy; the routine way to open one area at a time needs no deploy.

1. A member of staff signs in to the operator console (`apps/ops`, a WebAuthn sign-in) and opens the Surfaces page.
2. They switch a surface on or off for the whole environment, or for one account looked up by its id. Every change needs a written reason of 1 to 1000 characters, and every change, including clearing a setting, is written to the staff audit log. The `engine` surface cannot be changed.
3. The server reads the stored state through `getSurfaces`, which caches it for 30 seconds per warm instance, so a change reaches every instance within about that long. The shell reads it again on its next entitlements fetch (it refetches when the window regains focus), so a person may need to refocus or reload the tab.

Things to know when using it:

- Turning a surface off stops new starts only. Work already in flight settles, because the settle paths are never gated.
- A failed read of the stored state never opens anything: the answer falls back to the defaults for the deploy environment, which in production is `engine` and `apps` only.
- An environment setting is the default for every account; an account setting overrides it for that account alone. A cron that starts work for one surface skips its tick while the surface is off at the environment level and no account has it on.
- The three hosted plan prices (`STRIPE_PRICE_ID_STARTER`, `_TEAM`, `_SCALE`) are required in production only while `hosted_plans` is on by default, so a production deployment with hosted plans off does not need them.
- The product name the workspace shows follows the environment: while any surface is off it reads a different name from the one used once all are on (`packages/design/src/brand.ts`).
- The operator-console page and its audit view are described in the operator runbooks, which are not part of this public tree.

Checking the gates: `apps/web/test/surfaceProbe.test.ts` sends the API operations and walks the web route allowlist, expecting `404 surface_off` for cloud-only routes under the production defaults. It runs against fakes, not a live environment.

## The database tests' self-provisioned cluster

`packages/db/test/globalSetup.ts` runs once per vitest process, before any test file in that project. Unless `DATABASE_URL_TEST` (and its `_APP_USER`/`_PLATFORM_OPS`/`_PARTNER_USER` counterparts) are set, it provisions a throwaway ephemeral Postgres cluster, applies the full migration chain to it, and tears it down afterward — so `pnpm test` needs no pre-existing database. The provisioned connection info is handed to the project's own test workers through vitest's `provide()`/`inject()` mechanism rather than a `process.env` write in `globalSetup` itself, which is exactly the pattern `scripts/check-globalsetup-env.sh` (above) exists to keep from regressing.

## Hosted Postgres

Applying this same migration chain to a real hosted Postgres (Neon) connection, which is never a superuser, has its own owner-shape and privilege-bracket requirements. The operator runbooks that cover it are not part of this public tree.

## Out of scope for these docs

This repository also carries tooling that supports how the project is developed (engine scripts, hooks, templates and team state). None of that is part of the product these docs cover, so it is left out here. `scripts/ci/check-pages.py` and `scripts/run-pr-tests.sh` are part of that tooling: the pages check is one of the per-pull-request review suites, not a step `scripts/check.sh` runs.
