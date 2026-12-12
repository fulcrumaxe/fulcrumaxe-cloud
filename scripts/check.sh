#!/usr/bin/env bash
# Runs pass/fail checks 1 and 3 from the H01 monorepo-scaffold spec:
#   1. pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm --filter web build
#   3. pnpm test:guard (the guard's own deliberate-violation fixture)
# Exits non-zero on the first failure.
#
# Two modes, same script for CI and for a developer:
#   full      (default; nothing set) every step, exactly as before.
#   affected  FX_CHECK_AFFECTED="packages/a,apps/web" (workspace package directories, comma-separated;
#             `none` = a change that touches no package). Lint, typecheck and tests run for those
#             packages only; the web build and its trace and path checks run only when apps/web is in the
#             list, the sitekit browser tier only when packages/sitekit-checks is, the Postgres migration
#             shape test only when packages/db is. The cheap global guards always run. CI sets this from
#             scripts/ci/affected.mjs on pull requests; a push to main never sets it.
# An empty or unset FX_CHECK_AFFECTED means full: a variable that failed to populate must widen, not narrow.
#
# Parts (CI runs the suite as several jobs; a developer leaves this unset):
#   FX_CHECK_PART unset    everything, as above.
#   FX_CHECK_PART=static   everything except the vitest suite (no `==> pnpm test` header at all), plus the check that
#                          the vitest shards cover the suite exactly (scripts/ci/vitest-shard-union.mjs).
#   FX_CHECK_PART=tests    the install and the vitest suite only, as one shard: FX_CHECK_SHARD=i/n is required and the
#                          step header is `==> pnpm test (shard i/n)`. Nothing else runs and nothing else is printed
#                          as skipped. The two parts together run exactly what an unset FX_CHECK_PART runs.
# Both parts honour FX_CHECK_AFFECTED the same way. A misspelt part, or a shard without the tests part, is an error.
#
# FX_CHECK_DRY_RUN=1 prints each step's header and the command it would run without running it (used by
# scripts/ci/ci-workflow.test.mjs to pin the step headers).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Vitest worker cap: validate FX_VITEST_MAX_WORKERS first, so a bad value stops in well under a second
# instead of after install, lint and typecheck. Only a positive integer with no leading zero (so not 0, 00
# or 03), at most 1024. The digit classes are spelled out and the bound check runs only after the match, in
# arithmetic that fails closed: a bash [0-9] range can match non-ASCII digits (such as ², ¹² or ٣) in a UTF-8
# locale, and a numeric test that errors must never read as "in bounds". An empty value counts as unset.
vitest_workers="${FX_VITEST_MAX_WORKERS:-}"
if [ -z "$vitest_workers" ] && [ "${RUNNER_ENVIRONMENT:-}" = "self-hosted" ]; then
  vitest_workers=3
fi
if [ -n "$vitest_workers" ]; then
  if [[ "$vitest_workers" =~ ^[123456789][0123456789]{0,3}$ ]] && (( 10#$vitest_workers <= 1024 )) 2>/dev/null; then
    :
  else
    echo "FAILED FX_VITEST_MAX_WORKERS must be a positive integer, got '$vitest_workers'" >&2
    exit 1
  fi
fi


mode=full
pkgs=()

part="${FX_CHECK_PART:-all}"
shard=""
case "$part" in
  all | static)
    if [ -n "${FX_CHECK_SHARD:-}" ]; then
      echo "check.sh: FX_CHECK_SHARD is set but FX_CHECK_PART is not 'tests'" >&2
      exit 2
    fi
    ;;
  tests)
    shard="${FX_CHECK_SHARD:-}"
    if ! [[ "$shard" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
      echo "check.sh: FX_CHECK_PART=tests needs FX_CHECK_SHARD=i/n with 1 <= i <= n, got '${shard}'" >&2
      exit 2
    fi
    ;;
  *)
    echo "check.sh: FX_CHECK_PART must be unset, 'static' or 'tests', got '${part}'" >&2
    exit 2
    ;;
esac
if [ -n "${FX_CHECK_AFFECTED:-}" ]; then
  mode=affected
  if [ "$FX_CHECK_AFFECTED" != "none" ]; then
    IFS=, read -r -a pkgs <<< "$FX_CHECK_AFFECTED"
  fi
fi

# has_pkg DIR: is DIR in the affected list? (always true in full mode)
has_pkg() {
  [ "$mode" = full ] && return 0
  local p
  for p in ${pkgs[@]+"${pkgs[@]}"}; do
    [ "$p" = "$1" ] && return 0
  done
  return 1
}

# run CMD...: runs it, or only shows it under FX_CHECK_DRY_RUN.
run() {
  if [ -n "${FX_CHECK_DRY_RUN:-}" ]; then
    echo "(dry run) $*"
  else
    "$@"
  fi
}

# skipped HEADER WHY: the header of a step that this affected run does not need.
skipped() {
  echo "==> $1 -- skipped, $2"
}

# static_part: does this run include the steps other than the vitest suite?
static_part() { [ "$part" != tests ]; }

if [ "$mode" = affected ]; then
  echo "check.sh: affected mode, ${#pkgs[@]} package(s): ${FX_CHECK_AFFECTED}"
fi
if [ "$part" != all ]; then
  echo "check.sh: part ${part}${shard:+, shard $shard}"
fi

echo "==> pnpm install"
run pnpm install --frozen-lockfile

if [ "$part" = static ]; then
  echo "==> vitest shard coverage"
  run node scripts/ci/vitest-shard-union.mjs
fi

if static_part; then

echo "==> declared cross-package imports"
run node --test scripts/ci/declared-imports.test.mjs

if [ "$mode" = full ]; then
  echo "==> pnpm lint"
  run pnpm lint
elif [ "${#pkgs[@]}" -gt 0 ] || [ -n "${FX_CHECK_LINT_PATHS:-}" ]; then
  # FX_CHECK_LINT_PATHS (comma-separated, set by scripts/ci/affected.mjs): paths outside every package that
  # the change touched, e.g. scripts/ci when a standalone CI test changed.
  lint_paths=(${pkgs[@]+"${pkgs[@]}"})
  if [ -n "${FX_CHECK_LINT_PATHS:-}" ]; then
    IFS=, read -r -a extra_lint <<< "$FX_CHECK_LINT_PATHS"
    lint_paths+=("${extra_lint[@]}")
  fi
  echo "==> pnpm lint (affected packages)"
  run pnpm exec eslint "${lint_paths[@]}"
else
  skipped "pnpm lint" "no affected package"
fi

if [ "$mode" = full ]; then
  echo "==> pnpm typecheck"
  run pnpm typecheck
elif [ "${#pkgs[@]}" -gt 0 ]; then
  echo "==> pnpm typecheck (affected packages)"
  filters=()
  for p in "${pkgs[@]}"; do filters+=(--filter "./$p"); done
  run pnpm "${filters[@]}" --if-present run typecheck
else
  skipped "pnpm typecheck" "no affected package"
fi

echo "==> scripts/check-globalsetup-env.sh"
run bash scripts/check-globalsetup-env.sh

echo "==> scripts/check-agent-run-columns.sh"
run bash scripts/check-agent-run-columns.sh
fi # static_part

# Vitest worker cap (memory). The self-hosted runner's cgroup has memory.high = 4.5 GB and vitest's default
# (one worker per core) went past it, which froze the job. FX_VITEST_MAX_WORKERS sets the cap; unset on a
# self-hosted runner (GitHub sets RUNNER_ENVIRONMENT=self-hosted) it defaults to 3; hosted runners and local
# runs keep vitest's default. both flags are passed (global, reaching every project pool); the configs also set minWorkers: 1, so --maxWorkers=N alone works too.
# The value is validated at the top of this script (vitest_workers); here it only becomes flags.
vitest_cap=()
if [ -n "$vitest_workers" ]; then
  vitest_cap=(--minWorkers="$vitest_workers" --maxWorkers="$vitest_workers")
  echo "==> vitest workers: $vitest_workers (FX_VITEST_MAX_WORKERS or self-hosted default)"
fi

if [ "$part" = static ]; then
  : # the vitest suite runs in the tests part, one shard per job; nothing is printed for it here
elif [ "$mode" = full ] && [ "$part" = tests ]; then
  echo "==> pnpm test (shard $shard)"
  run env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN FX_FORBID_MODEL_CALLS=1 pnpm exec vitest run ${vitest_cap[@]+"${vitest_cap[@]}"} --shard="$shard"
elif [ "$mode" = full ]; then
  echo "==> pnpm test"
  run env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN FX_FORBID_MODEL_CALLS=1 pnpm test ${vitest_cap[@]+"${vitest_cap[@]}"}
elif [ "${#pkgs[@]}" -gt 0 ] && [ -z "${FX_CHECK_DRY_RUN:-}" ]; then
  echo "==> pnpm test (affected projects${shard:+, shard $shard})"
  # The vitest project names for those directories, as vitest itself reports them.
  project_names="$(node scripts/ci/vitest-projects.mjs "${pkgs[@]}")"
  project_args=()
  while IFS= read -r name; do
    [ -n "$name" ] && project_args+=(--project "$name")
  done <<< "$project_names"
  if [ "${#project_args[@]}" -gt 0 ]; then
    if [ -n "$shard" ]; then project_args+=(--shard="$shard"); fi
    env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN FX_FORBID_MODEL_CALLS=1 pnpm exec vitest run ${vitest_cap[@]+"${vitest_cap[@]}"} "${project_args[@]}"
  else
    echo "no vitest project under the affected packages"
  fi
elif [ "${#pkgs[@]}" -gt 0 ]; then
  echo "==> pnpm test (affected projects${shard:+, shard $shard})"
  run env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN FX_FORBID_MODEL_CALLS=1 pnpm exec vitest run ${vitest_cap[@]+"${vitest_cap[@]}"} --project NAMES${shard:+ --shard=$shard}
else
  skipped "pnpm test" "no affected package"
fi

if [ "$part" = tests ]; then
  echo "check.sh: all checks passed"
  exit 0
fi

# fx-vmhelper is Go, standard library only (D#587 C7); GOTOOLCHAIN=local keeps go from fetching another toolchain.
if has_pkg packages/fx-runner; then
  echo "==> fx-vmhelper go vet and go test"
  run env GOTOOLCHAIN=local bash -c 'cd packages/fx-runner/vmhelper && go vet ./... && go test -count=1 ./...'
else
  skipped "fx-vmhelper go vet and go test" "packages/fx-runner not affected"
fi

echo "==> sitekit-checks browser tier"
if [ -n "${FX_BROWSER_TIER:-}" ] && [ "${FX_BROWSER_TIER:-}" != "skip" ]; then
  echo "FAILED browser tier: FX_BROWSER_TIER must be unset or 'skip'" >&2
  exit 1
elif [ "${FX_BROWSER_TIER:-}" = "skip" ] && [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then
  echo "FAILED browser tier: FX_BROWSER_TIER=skip is not allowed on pull_request runs" >&2
  exit 1
elif ! has_pkg packages/sitekit-checks; then
  echo "SKIPPED browser tier: packages/sitekit-checks is not affected"
elif [ "${FX_BROWSER_TIER:-}" = "skip" ]; then
  echo "SKIPPED browser tier: FX_BROWSER_TIER=skip (self-hosted runner cannot start the Chromium sandbox; the tier runs on pull_request)"
elif [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  run pnpm --filter @fx/sitekit-checks test:browser
elif [ -n "${CI:-}" ]; then
  echo "FAILED browser tier: PLAYWRIGHT_BROWSERS_PATH unset under CI (run inside nix develop)" >&2
  exit 1
else
  echo "SKIPPED browser tier: PLAYWRIGHT_BROWSERS_PATH unset"
fi

if has_pkg packages/db; then
  echo "==> packages/db neon-shape migrations"
  run bash packages/db/scripts/test-neon-shape.sh
else
  skipped "packages/db neon-shape migrations" "packages/db not affected"
fi

echo "==> packages/db migration order"
run bash packages/db/scripts/check-migration-order.sh

if has_pkg apps/web; then
  echo "==> pnpm --filter web build"
  run pnpm --filter web build

  echo "==> apps/web next-server trace check"
  run node apps/web/scripts/check-next-trace.mjs

  echo "==> apps/web baked build-path check"
  run node apps/web/scripts/check-baked-paths.mjs
else
  skipped "pnpm --filter web build" "apps/web not affected"
  skipped "apps/web next-server trace check" "apps/web not affected"
  skipped "apps/web baked build-path check" "apps/web not affected"
fi

echo "==> pnpm test:guard"
run pnpm test:guard

echo "check.sh: all checks passed"
