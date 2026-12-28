/**
 * What is removed from a kept sandbox before a resumed round's agent is started (the Builder's fix round: the one sandbox that serves two commands of an
 * agent). The earlier round ran the repository's code as a user that may become root, so this is no wall: it keeps leftovers and simple tricks out, and
 * the same repository code runs again anyway. A fresh build does not come here: it deletes the sandbox.
 *
 * Removed: Claude Code's managed settings folder; `~/.claude` except the resumed conversation's file and the folder of the same name beside it;
 * `~/.claude.json`; the user's shell start files; `~/.gitconfig`, `~/.config/git`, the system git config and `~/.npmrc`; and in the checkout's `.git`
 * its hooks, `config.worktree`, `commondir`, a leftover `config.lock` and every setting the clone did not write. Unless git, run in the checkout, then
 * takes exactly its `.git` folder (not missing, rejected, a link or a pointer file), the script ends with an error. Never touched: the working tree, the
 * index, commits and branches, so nothing unpushed is lost.
 *
 * Not removed or checked: `/etc/profile`, `/etc/profile.d`, `/etc/bash.bashrc`, npm's global settings file and pnpm's, and the programs themselves
 * (git, node, sudo and the rest).
 */

/** The CLI's session ids; anything else is not looked for. */
export const RESUME_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

/** Arguments, in order: the checkout, the session id, the home, the managed settings folder, the system git config, how to become root (may be empty). */
export const RESUME_CLEAN_SCRIPT = [
  'w=$1; sid=$2; home=$3; managed=$4; sysconf=$5; as=$6',
  'PATH="/usr/sbin:/usr/bin:/sbin:/bin:$PATH"',
  "unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_CEILING_DIRECTORIES GIT_DISCOVERY_ACROSS_FILESYSTEM GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_EXEC_PATH",
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
  'drop() { $as rm -rf -- "$@" || exit 3; }',
  'drop "$managed" "$sysconf" "$home/.claude.json" "$home/.gitconfig" "$home/.config/git" "$home/.npmrc"',
  'drop "$home/.bashrc" "$home/.profile" "$home/.bash_profile" "$home/.bash_login" "$home/.bash_logout" "$home/.zshrc" "$home/.zshenv" "$home/.zprofile" "$home/.zlogin"',
  'c="$home/.claude"',
  'if [ -L "$c" ] || [ -L "$c/projects" ]; then drop "$c"; fi',
  'if [ -d "$c" ]; then',
  '  $as find "$c" -mindepth 1 -maxdepth 1 ! -name projects -exec rm -rf -- {} + || exit 3',
  '  if [ -d "$c/projects" ]; then',
  '    $as find "$c/projects" -mindepth 1 -maxdepth 1 ! -type d -delete || exit 3',
  // In every project folder, whatever its name: the conversation and its own folder (large tool results, sub-agents' transcripts) stay, links in it do not.
  '    $as find "$c/projects" -mindepth 2 -maxdepth 2 ! \\( -type f -name "$sid.jsonl" \\) ! \\( -type d -name "$sid" \\) -exec rm -rf -- {} + || exit 3',
  '    $as find "$c/projects" -mindepth 3 ! -type f ! -type d -delete || exit 3',
  "  fi",
  "fi",
  // Nothing is written through a link or a pointer file: what it points at is not ours to change.
  '[ ! -L "$w" ] && [ -d "$w/.git" ] && [ ! -L "$w/.git" ] || exit 5',
  // Before the config is read: a leftover lock would fail this and every later clean, and `commondir` would move git's settings and hooks elsewhere.
  'drop "$w/.git/config.lock" "$w/.git/config.worktree" "$w/.git/commondir"',
  'if [ -L "$w/.git/hooks" ]; then drop "$w/.git/hooks"; fi',
  'if [ -d "$w/.git/hooks" ]; then $as find "$w/.git/hooks" -mindepth 1 -maxdepth 1 ! -name "*.sample" -exec rm -rf -- {} + || exit 3; fi',
  'f="$w/.git/config"',
  'if [ -L "$f" ]; then drop "$f"; fi',
  '[ -f "$f" ] || exit 4',
  'keys=$(git config --file "$f" --name-only --list) || exit 4',
  'printf "%s\\n" "$keys" | sort -u | while IFS= read -r k; do',
  '  case "$k" in',
  "    core.repositoryformatversion|core.filemode|core.bare|core.logallrefupdates|core.symlinks|core.ignorecase|core.precomposeunicode) ;;",
  "    extensions.objectformat|extensions.refstorage|push.negotiate|maintenance.auto|gc.auto|user.name|user.email) ;;",
  "    remote.origin.fetch|remote.origin.tagopt|branch.*.merge) ;;",
  '    branch.*.remote) if [ "$(git config --file "$f" --get-all "$k")" != origin ]; then git config --file "$f" --unset-all "$k" || exit 4; fi ;;',
  '    remote.origin.url) if git config --file "$f" --get-all "$k" | grep -qvE "^https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$"; then git config --file "$f" --unset-all "$k" || exit 4; fi ;;',
  '    "") ;;',
  '    *) git config --file "$f" --unset-all "$k" || exit 4 ;;',
  "  esac",
  "done || exit $?",
  // The one general test: git, run in the checkout, must take exactly the folder just cleaned. Otherwise it may walk up to a repository the earlier round put
  // above the checkout, with its settings and hooks.
  '[ "$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null)" = "$(cd -P "$w" && pwd -P)/.git" ] || exit 5',
].join("\n");

/** The script's arguments in the sandbox image (`ENV HOME=/vercel`; its user has passwordless sudo). */
export function resumeCleanArgs(workdir: string, sessionId: string, home: string): string[] {
  return [workdir, sessionId, home, "/etc/claude-code", "/etc/gitconfig", "sudo -n"];
}
