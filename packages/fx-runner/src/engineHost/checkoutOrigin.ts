/**
 * D#587 bug 113: an engine session's checkout (`work/`) is built by the runner from a start commit (`git init`, a shallow base, branch `fx-work`), so it has no `origin`: the engine cannot pull, fetch or push, and its
 * start-of-day reports a needs-boss. The session's supervisor (both tiers run this one module) therefore gives the checkout its remote before the engine host starts, at every start of the program (a kept session root is
 * reused across restarts, so an older checkout gets the same fix on its next start). What it writes, and only this, in the checkout's own `.git/config`:
 *  - `remote.origin.url` = `https://github.com/<owner>/<name>.git`, built here from the repository slug the RUNNER wrote into the session config (never from model input, and validated below), and `remote.origin.fetch` (git's default);
 *  - `branch.main.remote` / `branch.main.merge` (tracking `origin/main`; it is config only, no branch is created, switched or reset, so work in the checkout is untouched);
 *  - the credential helper for `github.com` only (URL-scoped keys for `https://github.com` and, for the microVM tier whose git rewrites that URL to the plain-http reverse relay, `http://github.com`). The helper reads the session's
 *    repository token file (`$FX_ENGINE_REPO_TOKEN_FILE`) at each call, so a rotated token is used on the next call; the token is never in the config, in a URL or in an argument. It answers only for `host=github.com`.
 * Then, in the background, the real history is fetched (`--unshallow` for the runner's shallow base) so `git pull` works. A failure of either step is a fixed log line, never a failed start.
 */
import { GIT_NO_MAINTENANCE } from "@fulcrumaxe/runner-protocol";

const SLUG = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

/** The repository's github.com HTTPS URL for an `owner/name` slug, or undefined when the slug is not a plain GitHub one (no path pieces, no `.`/`..`, no `.git` already on, no other characters). */
export function repoHttpsUrl(slug: unknown): string | undefined {
  if (typeof slug !== "string") return undefined;
  const found = slug.match(SLUG);
  if (found === null) return undefined;
  const name = found[2] as string;
  if (name === "." || name === ".." || name.endsWith(".git") || name.startsWith(".")) return undefined;
  return `https://github.com/${found[1] as string}/${name}.git`;
}

/**
 * The helper (a shell function git runs as `sh -c '<helper> get'`). It reads git's `key=value` lines, answers only for `get` and `host=github.com`, and reads the token file at each call; no file, no token or any
 * other host: no answer (git then has no credential and fails, never prompts: there is no terminal).
 */
export const CREDENTIAL_HELPER =
  '!f() { [ "$1" = get ] || exit 0; h=; while IFS== read -r k v; do [ "$k" = host ] && h=$v; done; [ "$h" = github.com ] || exit 0; ' +
  't=$(tr -d " \\t\\r\\n" <"${FX_ENGINE_REPO_TOKEN_FILE:-/nonexistent}" 2>/dev/null) || exit 0; [ -n "$t" ] || exit 0; ' +
  "printf 'username=x-access-token\\npassword=%s\\n' \"$t\"; }; f";

/** Scopes of the credential keys: github.com over https, and over the microVM's rewrite to plain http (`MICROVM_GIT_ENV`). */
export const CREDENTIAL_SCOPES: readonly string[] = Object.freeze(["https://github.com", "http://github.com"]);

/** Never run what the checkout's own config names (hooks, fsmonitor, an `ext::` transport): the checkout is the engine's, and the engine is the adversary here. Every git call of the two scripts goes through this function. */
const GIT_GUARD = "git() { command git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never \"$@\"; }";

/** Arguments: $1 = the URL, $2 = the helper, then the scopes. Idempotent: run again it changes nothing, and it leaves every other setting and ref alone. */
export const ORIGIN_SCRIPT = [
  "set -eu",
  GIT_GUARD,
  'URL=$1; HELPER=$2; shift 2',
  "D=$(git rev-parse --git-dir)",
  // the program is just starting: no git of this session is alive, so a lock a killed background fetch (or any killed git) left would only block the engine's first pull
  'rm -f "$D/shallow.lock" "$D/index.lock"',
  'if cur=$(git remote get-url origin 2>/dev/null); then [ "$cur" = "$URL" ] || git remote set-url origin "$URL"; else git remote add origin "$URL"; fi',
  'want=$(printf "\\n%s" "$HELPER")',
  'for scope in "$@"; do',
  '  have=$(git config --local --get-all "credential.$scope.helper" || true)',
  '  [ "$have" = "$want" ] && continue',
  '  if [ -n "$have" ]; then git config --local --unset-all "credential.$scope.helper"; fi',
  '  git config --local --add "credential.$scope.helper" ""',
  '  git config --local --add "credential.$scope.helper" "$HELPER"',
  "done",
  '[ "$(git config --local --get branch.main.remote || true)" = origin ] || git config --local branch.main.remote origin',
  '[ "$(git config --local --get branch.main.merge || true)" = refs/heads/main ] || git config --local branch.main.merge refs/heads/main',
].join("\n");

/**
 * The real history: everything the remote has (`--unshallow` first when the checkout is the runner's shallow one). No ref and no file of the checkout is moved by a fetch.
 * No automatic maintenance: it would go on rewriting `.git/shallow` and the packs in the background, under the engine's own first pull.
 */
export const FETCH_SCRIPT = ["set -eu", GIT_GUARD, 'D=$(git rev-parse --git-dir)', 'if [ -e "$D/shallow.lock" ] || [ -e "$D/index.lock" ]; then echo "fx-fetch: a git lock is held, history fetch skipped" >&2; exit 0; fi', `if [ "$(git rev-parse --is-shallow-repository)" = true ]; then git ${GIT_NO_MAINTENANCE} fetch --quiet --unshallow origin; else git ${GIT_NO_MAINTENANCE} fetch --quiet origin; fi`].join("\n");

/** The process specs' file and arguments (run with the checkout as the working directory). Every value reaches the script as an argument, never inside its text. */
export const originArgs = (url: string): { file: string; args: string[] } => ({ file: "sh", args: ["-c", ORIGIN_SCRIPT, "fx-origin", url, CREDENTIAL_HELPER, ...CREDENTIAL_SCOPES] });
export const fetchArgs = (): { file: string; args: string[] } => ({ file: "sh", args: ["-c", FETCH_SCRIPT, "fx-fetch"] });
