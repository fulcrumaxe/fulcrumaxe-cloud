#!/usr/bin/env bash
# Runs the rehearsal beside this script against the product code of any git ref, in a throwaway copy.
#   bash <path to>/test/rehearsal/against.sh <ref> [vitest arguments, e.g. -t "five items"]
# Run it from inside a checkout that has the ref. Needs the packages already in the pnpm store (installs offline).
set -euo pipefail
ref=${1:?usage: against.sh <git ref> [vitest arguments]}
shift
here=$(cd "$(dirname "$0")" && pwd)
top=$(git rev-parse --show-toplevel)
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
git -C "$top" archive "$ref" | tar -x -C "$copy"
rm -rf "$copy/apps/web/test/rehearsal"
cp -r "$here" "$copy/apps/web/test/rehearsal"
cp "$here/../../vitest.rehearsal.config.ts" "$copy/apps/web/"
cp "$here/../../../../packages/worker/test/support/rehearsalRunner.ts" "$copy/packages/worker/test/support/"
git -C "$copy" init -q
echo "rehearsal against $ref ($(git -C "$top" rev-parse --short "$ref"))"
(cd "$copy" && pnpm install --offline --frozen-lockfile >"$copy/install.log" 2>&1) || { tail -20 "$copy/install.log"; exit 1; }
cd "$copy/apps/web"
CI=true GITHUB_ACTIONS=true FX_FORBID_MODEL_CALLS=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=true SSH_ASKPASS= pnpm exec vitest run -c vitest.rehearsal.config.ts "$@" </dev/null
