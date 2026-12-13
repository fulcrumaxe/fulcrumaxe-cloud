/**
 * D#845 ON-8d: what a project setup runs in its guest: three fixed commands, `bootstrap`, `coldstart`, `finalize`. The host's values go in as separate arguments after the script, never spliced into it.
 *  - Every command starts with one prelude: `HOME` and the engine's state directory below the stage directory, and a refusing `gh` first on PATH (it logs each call to `gh.log`; the guest has no GitHub to reach).
 *  - `coldstart` merges the host's answers with the engine's own repo scan into canonical JSON (a stable resume key), then runs the engine with `--status-fd 3 3>&1 1>&2`: status on stdout, engine output on stderr.
 *  - `finalize` runs the engine's generator, copies the plan files in and makes ONE commit with a fixed identity and the job's issue time as both dates, so a re-run gives the same commit id.
 * The engine and the plan files go in as flat files in the stage directory (a nested directory made by the guest's file transfer would belong to root).
 */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { CLAUDE_RUNTIME_PATHSPECS } from "./claudeRuntimePaths.js";
import type { RenderedFile } from "./render.js";
import { guestEnvOf } from "../vm/sandboxd/guestEnv.js";
import type { SdkSandbox } from "../vm/sandboxd/sdkSlice.js";
import { DEFAULT_GUEST_PATHS, runInGuest, type GuestPaths } from "../vm/workspace/guestWorkspace.js";

export class SetupGuestError extends Error {
  constructor(readonly code: "engine_too_large" | "plan_path" | "send_failed" | "unpack_failed") {
    super(code);
    this.name = "SetupGuestError";
  }
}

/**
 * FU-641: the engine's coldstart writes the guest's own `repo_path` and `state_dir` into `.autonomous-team/project.json`; committed, they name directories that exist only in a guest that is gone. Run just before the
 * install commit: a `repo_path` inside the guest's job root becomes `.` (the repository root, where the engine runs) and a `state_dir` there becomes `~/.<project_name>-state`, the engine's own default (its
 * `state-dir.sh` and `state_paths.py` expand the `~`; the runner's bridge does too). Any other value is the user's and stays. The file is rewritten only when a value changed, and one that is not a JSON object is left as it is with a warning on stderr (the bridge refuses it later with its own reason). Reads the workspace and stage directories as `$1` and `$2`.
 */
export const SANITIZE_PROJECT_PATHS = [
  "import json, os, sys",
  "w, s = sys.argv[1:3]",
  'p = w + "/.autonomous-team/project.json"',
  "if not os.path.isfile(p): sys.exit(0)",
  "try:",
  "    d = json.load(open(p))",
  "except Exception:",
  "    d = None",
  "if not isinstance(d, dict):",
  '    print("fx-setup: warning: .autonomous-team/project.json is not a JSON object; left unchanged", file=sys.stderr)',
  "    sys.exit(0)",
  "inside = lambda v: isinstance(v, str) and any(v == r or v.startswith(r + os.sep) for r in (w, s))",
  "n = dict(d)",
  'if inside(n.get("repo_path")): n["repo_path"] = "."',
  'if inside(n.get("state_dir")) and isinstance(n.get("project_name"), str) and n["project_name"]: n["state_dir"] = "~/." + n["project_name"] + "-state"',
  "# written only when a value changed, so a file that is already clean keeps the user's own formatting",
  'if n != d: open(p, "w").write(json.dumps(n, indent=2) + "\\n")',
].join("\n");
/** The shell lines that run `SANITIZE_PROJECT_PATHS` over the guest's workspace; the program goes in through a quoted here-document, never spliced. */
const SANITIZE_LINES = ["python3 -I - \"$W\" \"$S\" <<'FX_SANITIZE_EOF'", SANITIZE_PROJECT_PATHS, "FX_SANITIZE_EOF"];

/** After `git add -A`, puts Claude Code's runtime paths in the index back to the base commit's state: new or changed files go, a file the base already tracks stays as it is (see `claudeRuntimePaths.ts`). The pathspecs are fixed text, single-quoted. */
const DROP_CLAUDE_RUNTIME = `git reset -q "$BASE" -- ${CLAUDE_RUNTIME_PATHSPECS.map((spec) => `'${spec}'`).join(" ")}`;

const PRELUDE = [
  "set -eu",
  "umask 022",
  "W=$1; S=$2; E=$S/engine; shift 2",
  'export HOME="$S/home" COLDSTART_STATE_ROOT="$S/state" AUTONOMOUS_TEAM_STATE_DIR="$S/state" GIT_TERMINAL_PROMPT=0',
  'mkdir -p "$HOME" "$S/state" "$S/shim"',
  String.raw`printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"%s/gh.log"\necho "gh: not logged in" >&2\nexit 1\n' "$S" >"$S/shim/gh"`,
  'chmod 755 "$S/shim/gh"',
  'PATH="$S/shim:$PATH"; export PATH',
  // The engine's Python dependencies live in the setup's own virtual environment (made by `ENGINE_DEPS` in BOOTSTRAP); once it exists every later command (the engine's coldstart, finalize) finds its python3 first.
  'if [ -x "$S/venv/bin/python3" ]; then PATH="$S/venv/bin:$PATH"; export PATH; fi',
];

/** The engine commit the job pinned: a 40-character lowercase hex value, or nothing. Anything else is dropped, never passed on. */
const ENGINE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
/** The `BOOTSTRAP` / `BOOTSTRAP_MIGRATE` arguments: the branch, the repository and, only when `engineCommit` is a verified 40-hex value, the pinned engine commit as a third argument. */
export function bootstrapArgs(branch: string, repo: string, engineCommit?: string): string[] {
  return typeof engineCommit === "string" && ENGINE_COMMIT_PATTERN.test(engineCommit) ? [branch, repo, engineCommit] : [branch, repo];
}
/**
 * The optional third argument becomes `LOOP_BOOTSTRAP_ENGINE_COMMIT` for the engine's bootstrap (it records `engine_commit` when the unpacked engine has no `.git`). It is an argument, never spliced into the script, and the guest
 * checks its shape again; an engine release that does not know the variable ignores it.
 */
const ENGINE_COMMIT_LINES = [
  'if [ -n "${3:-}" ] && [ "${#3}" -eq 40 ]; then case "$3" in *[!0-9a-f]*) ;; *) LOOP_BOOTSTRAP_ENGINE_COMMIT=$3; export LOOP_BOOTSTRAP_ENGINE_COMMIT ;; esac; fi',
];

/**
 * The exit status `BOOTSTRAP` ends with when the guest's python3 has no `ensurepip` (what puts pip into the virtual environment the engine's deps step builds); reported as the reason `missing_ensurepip`.
 * Only this module is checked: on Ubuntu and Debian `import venv` works without python3-venv (it ships in the standard library package), and it is `ensurepip`, shipped in python3.X-venv, that goes missing.
 */
export const BOOTSTRAP_MISSING_ENSUREPIP_EXIT = 75;
/** Named before anything runs, so a server without `python3-venv` fails with the package to install instead of an anonymous `exit` from deep inside the engine's deps step. */
const PYTHON_MODULE_CHECK = [
  `python3 -I -c "import ensurepip" 2>/dev/null || { echo "fx-setup: python3 cannot create a virtual environment with pip (the ensurepip module is missing; install python3-venv)" >&2; exit ${String(BOOTSTRAP_MISSING_ENSUREPIP_EXIT)}; }`,
];

/**
 * The exit status `BOOTSTRAP` ends with when the engine's Python dependencies cannot be installed into the setup's virtual environment (no requirements file in the unpacked engine, the venv cannot be made, or `pip install`
 * fails); reported as the reason `engine_deps_failed`.
 * Why before the engine's bootstrap: its last step imports `fx_engine.server` with the python3 on PATH, and the engine installs its own dependencies only later (coldstart), so on a clean server the check could never pass.
 * The environment is below the setup's own directory (`$S/venv`, never the system's packages) and its `bin` goes first on PATH for this and every later command (see PRELUDE).
 * The engine's root `requirements.txt` is the list that covers what `fx_engine/server.py` imports (the template the engine installs into a project does not); `fx_engine/requirements.txt` is the same fallback the engine's own deps step uses.
 */
export const BOOTSTRAP_ENGINE_DEPS_EXIT = 76;
const ENGINE_DEPS = [
  `fx_deps_fail() { echo "fx-setup: engine_deps_failed: $1" >&2; exit ${String(BOOTSTRAP_ENGINE_DEPS_EXIT)}; }`,
  'REQ=""; for f in "$E/requirements.txt" "$E/fx_engine/requirements.txt"; do if [ -f "$f" ]; then REQ=$f; break; fi; done',
  '[ -n "$REQ" ] || fx_deps_fail "the engine has no requirements file"',
  'rm -rf "$S/venv"',
  'python3 -m venv "$S/venv" || fx_deps_fail "the virtual environment could not be made"',
  '"$S/venv/bin/python3" -m pip install --disable-pip-version-check --no-input -r "$REQ" || fx_deps_fail "pip install of the engine requirements failed"',
  'PATH="$S/venv/bin:$PATH"; export PATH',
];

/** args: branch, owner/name. */
export const BOOTSTRAP = [...PRELUDE, "BRANCH=$1; REPO=$2", ...ENGINE_COMMIT_LINES, ...PYTHON_MODULE_CHECK, ...ENGINE_DEPS, 'cd "$W"', 'git checkout -q -b "$BRANCH"', 'bash "$E/loop-bootstrap/bootstrap.sh" --repo "$REPO" --branch "$BRANCH" "$W"'].join("\n");
/** D#893 NS-C-B3: the same command with the engine's `--migrate-layout` (the move to the new layout), run only for a signed job that says `migrate_layout: true`. */
export const BOOTSTRAP_MIGRATE = [...PRELUDE, "BRANCH=$1; REPO=$2", ...ENGINE_COMMIT_LINES, ...PYTHON_MODULE_CHECK, ...ENGINE_DEPS, 'cd "$W"', 'git checkout -q -b "$BRANCH"', 'bash "$E/loop-bootstrap/bootstrap.sh" --repo "$REPO" --branch "$BRANCH" --migrate-layout "$W"'].join("\n");

/** The host's answers plus the engine's scan of the repo, as the answers file the engine reads. Prints the `--language` it settled on. */
const MERGE = [
  "import json, os, sys",
  "e, w, s, mode = sys.argv[1:5]",
  'a = json.load(open(s + "/host-answers.json"))',
  'manifest = json.load(open(e + "/scripts/coldstart-interview/questions.json"))',
  'choices = {q["id"]: q.get("choices") or [] for t in manifest["topics"] for q in t.get("questions", [])}',
  'if mode == "existing":',
  '    sig = json.load(open(s + "/signals.json"))',
  '    langs = sig.get("detected_languages") or []',
  '    lang = langs[0] if langs and langs[0] in ("python", "typescript", "javascript", "go", "rust") else "other"',
  '    pm = sig.get("package_manager")',
  '    fw = sig.get("framework_guess") or "none"',
  '    a["stack"] = {"primary_language": lang, "runtime_framework": fw, "package_manager": pm if pm in choices.get("package_manager", []) else "other", "test_framework": "pytest" if lang == "python" else "unknown", "has_frontend": "yes" if fw in ("next", "react", "vue", "svelte", "angular", "nuxt", "vite") else "no"}',
  'flows = w + "/.github/workflows"',
  'a.setdefault("deploy", {})["ci_provider"] = "github-actions" if os.path.isdir(flows) and os.listdir(flows) else "none"',
  'open(s + "/answers.json", "w").write(json.dumps(a, sort_keys=True, separators=(",", ":")))',
  'print({"typescript": "typescript", "javascript": "typescript", "python": "python", "rust": "rust"}.get(a["stack"]["primary_language"], "polyglot"))',
].join("\n");

/** args: the merge program, project name, mode (existing or new), repo visibility. */
export const COLDSTART = [
  ...PRELUDE,
  "PROGRAM=$1; NAME=$2; MODE=$3; VIS=$4",
  'cd "$W"',
  'bash "$E/scripts/coldstart-interview/repo-signals.sh" --repo-path "$W" >"$S/signals.json"',
  'LANGUAGE=$(python3 -I -c "$PROGRAM" "$E" "$W" "$S" "$MODE")',
  'bash "$E/scripts/coldstart.sh" --path "$W" --name "$NAME" --language "$LANGUAGE" --mode "$MODE" --non-interactive --answers-file "$S/answers.json" --repo-visibility "$VIS" --status-fd 3 3>&1 1>&2',
].join("\n");

/** D#845 C-A1: the exit status `FINALIZE` ends with when a plan file's path already holds different content; the runner reports it as the reason `plan_path_exists`. */
export const FINALIZE_PLAN_PATH_EXISTS_EXIT = 73;

/**
 * Bug 7: the plan files the install wrote are recorded in the install marker (`.autonomous-team/engine-install.json`) under `plan_files`: repo path to `git:<blob id>` of the exact bytes written. It holds only a path and an id, never content.
 * `PLAN_FILES_READ` prints the marker's recorded entries as `path<TAB>id` lines (argument: the marker's copy in the stage directory), by the SAME strict grammar as the cloud's `parsePlanFiles`: one bad entry, a wrong type or too many
 * prints nothing, which is an OLD MARKER (no recorded ids; never a pass). A marker that is not JSON is the same.
 */
export const PLAN_FILES_READ = [
  "import json, re, sys",
  "try:",
  "    d = json.load(open(sys.argv[1]))",
  "except Exception:",
  "    sys.exit(0)",
  'raw = d.get("plan_files") if isinstance(d, dict) else None',
  "if not isinstance(raw, dict) or len(raw) > 300:",
  "    sys.exit(0)",
  'ok = lambda k, v: isinstance(k, str) and isinstance(v, str) and re.fullmatch(r"docs/PRD\\.md|epics/[A-Za-z0-9._-]{1,150}", k) and re.fullmatch(r"git:[0-9a-f]{40}", v)',
  "if not all(ok(k, v) for k, v in raw.items()):",
  "    sys.exit(0)",
  'print("".join(k + "\\t" + v + "\\n" for k, v in sorted(raw.items())), end="")',
].join("\n");

/**
 * Writes the plan files' ids into the workspace's marker, in the install commit. Arguments: the workspace, the recorded entries the base commit's marker held (`path<TAB>id` lines), the entries just written (same shape).
 * Entries the base recorded for a file that is still there are kept; the new ones replace them. Only a marker that is a plain file holding a JSON object is written (a link or another shape is left alone with a warning on stderr); the
 * file is rewritten only when `plan_files` changed.
 */
export const PLAN_FILES_WRITE = [
  "import json, os, stat, sys",
  "w, old, new = sys.argv[1:4]",
  'p = w + "/.autonomous-team/engine-install.json"',
  "rd = lambda f: dict(l.rstrip(chr(10)).split(chr(9), 1) for l in open(f) if chr(9) in l)",
  "if not os.path.lexists(p):",
  "    sys.exit(0)",
  "try:",
  "    st = os.lstat(p)",
  "    d = json.load(open(p)) if stat.S_ISREG(st.st_mode) else None",
  "except Exception:",
  "    d = None",
  "if not isinstance(d, dict):",
  '    print("fx-setup: warning: .autonomous-team/engine-install.json is not a JSON object; plan files not recorded", file=sys.stderr)',
  "    sys.exit(0)",
  "got = {k: v for k, v in rd(old).items() if os.path.isfile(w + chr(47) + k)}",
  "got.update(rd(new))",
  'if d.get("plan_files") != got:',
  '    d["plan_files"] = got',
  '    open(p, "w").write(json.dumps(d, indent=2) + chr(10))',
].join("\n");

/**
 * An engine update's commit keeps the plan files' ids: the engine's own bootstrap refreshes the marker and may not know `plan_files`. Arguments: the workspace and the base commit's marker (a copy in the stage directory). When the base
 * recorded ids and the workspace's marker (a plain JSON object) has none, they are put back. Nothing else in the marker is touched.
 */
export const PLAN_FILES_KEEP = [
  "import json, os, stat, sys",
  "w, base = sys.argv[1:3]",
  'p = w + "/.autonomous-team/engine-install.json"',
  "try:",
  "    b = json.load(open(base)).get(" + '"plan_files"' + ")",
  "    st = os.lstat(p)",
  "    d = json.load(open(p)) if stat.S_ISREG(st.st_mode) else None",
  "except Exception:",
  "    sys.exit(0)",
  'if isinstance(b, dict) and b and isinstance(d, dict) and not d.get("plan_files"):',
  '    d["plan_files"] = b',
  '    open(p, "w").write(json.dumps(d, indent=2) + chr(10))',
].join("\n");

/**
 * The cloud App's bot, written into the engine's config next to what the generator wrote: `bot_account` (the bot's login as GraphQL names it) and `bot_account_id` (its immutable node id). The engine's intake gate trusts an App
 * author by that node id and nothing else, so a project whose Discussions the cloud files has them trusted only once both are there. Arguments: the config path, the login, the node id. Both are held to the shapes
 * GitHub gives them (the plan's schema checked them on the host; the guest checks again), the config is read and written as a plain file (never through a link), and a clash ends the script nonzero.
 */
const BOT_CONFIG = [
  "import json, os, re, stat, sys",
  "p, login, node = sys.argv[1:4]",
  'ok = re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})", login) and re.fullmatch(r"BOT_[A-Za-z0-9_-]{4,64}", node)',
  "if not ok:",
  "    sys.exit(74)",
  "try:",
  "    fd = os.open(p, os.O_RDWR | os.O_NOFOLLOW)",
  "except OSError:",
  "    sys.exit(74)",
  'f = os.fdopen(fd, "r+")',
  "if not stat.S_ISREG(os.fstat(fd).st_mode):",
  "    sys.exit(74)",
  "c = json.load(f)",
  'c["bot_account"] = login',
  'c["bot_account_id"] = node',
  "f.seek(0)",
  "f.truncate()",
  "json.dump(c, f, indent=2, sort_keys=True)",
  'f.write("\\n")',
  "f.close()",
].join("\n");

/** args: engine version, the commit time (the job's `issued_at`), the base commit the install commit sits on, then (both or neither) the App bot's login and node id for the engine's config. */
export const FINALIZE = [
  ...PRELUDE,
  "V=$1; WHEN=$2; BASE=$3; BOT_LOGIN=${4:-}; BOT_ID=${5:-}",
  'ANS=$(find "$S/state" -type f -name answers.json -path "*/coldstart/*")',
  '[ -n "$ANS" ] && [ "$(printf \'%s\\n\' "$ANS" | wc -l)" -eq 1 ]',
  "# D#845 C-A1: a plan file path that already holds different content (or is not a plain file) in the BASE commit is never overwritten: the backstop of the cloud's own layout check. Identical content is left as it is.",
  "# The engine's own folder `.autonomous-team/` is exempt from the CONTENT comparison only, as it is in the cloud's check (`setupLayout.ts`); it and its plan files must still be a folder and plain files, never a link `cp` would write through. The engine owns it, a repository that already has an install (the update the cloud accepts) holds its roadmap there, and the approved plan's roadmap replaces it in the one install commit.",
  "# The first clash is named on stderr as `fx-setup: plan_path_exists: <path>` (the host reads it for the failure detail; it is a repo path, never file content).",
  "CLASH=0",
  'clash() { if [ "$CLASH" -eq 0 ]; then printf "fx-setup: plan_path_exists: %s\\n" "$1" >&2; fi; CLASH=1; }',
  // an `.autonomous-team`, `docs` or `epics` that is not a folder in the base (a file, or a link that would send `cp` somewhere else) is a clash
  `for d in .autonomous-team docs epics; do m=$(git -C "$W" ls-tree "$BASE" -- "$d" | cut -c1-6); if [ -n "$m" ] && [ "$m" != 040000 ]; then clash "$d"; fi; done`,
  // the marker's recorded ids (the cloud's shared rule, `planPathClass.ts`): MARK is whether the BASE commit holds the marker as a file; REC holds its `plan_files` entries
  'MARK=0; REC="$S/recorded.tsv"; : >"$REC"',
  `mt=$(git -C "$W" ls-tree "$BASE" -- .autonomous-team/engine-install.json | cut -c1-6); if [ "$mt" = 100644 ] || [ "$mt" = 100755 ]; then MARK=1; git -C "$W" show "$BASE:.autonomous-team/engine-install.json" >"$S/base-install.json" && python3 -I -c '${PLAN_FILES_READ}' "$S/base-install.json" >"$REC" || : >"$REC"; fi`,
  "# one rule per plan path, equal to the cloud's `classifyPlanPath`: absent, same (the base blob id equals the new file's) and ours_unchanged (the marker records the base blob id) pass; ours_edited, no_hash, a path with no marker and a non-file clash",
  `while IFS="$(printf '\\t')" read -r i p; do t=$(git -C "$W" ls-tree "$BASE" -- "$p" | cut -c1-6); if [ -n "$t" ]; then if [ "$t" != 100644 ] && [ "$t" != 100755 ]; then clash "$p"; else case "$p" in .autonomous-team/*) ;; *) cur=$(git -C "$W" rev-parse "$BASE:$p"); new=$(git -C "$W" hash-object --no-filters -- "$S/plan-$i"); if [ "$cur" != "$new" ]; then rec=$(awk -F '\\t' -v p="$p" '$1 == p { print $2 }' "$REC"); if [ "$MARK" -ne 1 ] || [ "$rec" != "git:$cur" ]; then clash "$p"; fi; fi ;; esac; fi; fi; done <"$S/plan.lst"`,
  `[ "$CLASH" -eq 0 ] || exit ${String(FINALIZE_PLAN_PATH_EXISTS_EXIT)}`,
  'python3 -I "$E/scripts/coldstart-interview/generate.py" --answers "$ANS" --out "$W/.autonomous-team"',
  `if [ -n "$BOT_LOGIN$BOT_ID" ]; then python3 -I -c '${BOT_CONFIG}' "$W/.autonomous-team/config.json" "$BOT_LOGIN" "$BOT_ID"; fi`,
  `while IFS="$(printf '\\t')" read -r i p; do mkdir -p "$W/$(dirname -- "$p")"; cp -- "$S/plan-$i" "$W/$p"; done <"$S/plan.lst"`,
  // the ids of the plan files just written (not the engine's own `.autonomous-team/` files), in the install commit with them
  ': >"$S/written.tsv"',
  `while IFS="$(printf '\\t')" read -r i p; do case "$p" in .autonomous-team/*) ;; *) printf '%s\\t%s\\n' "$p" "git:$(git -C "$W" hash-object --no-filters -- "$W/$p")" >>"$S/written.tsv" ;; esac; done <"$S/plan.lst"`,
  `python3 -I -c '${PLAN_FILES_WRITE}' "$W" "$REC" "$S/written.tsv"`,
  'cd "$W"',
  "# whatever commits the engine or the guest made are folded away: the one install commit sits directly on the base and holds the final tree",
  'git reset --soft "$BASE"',
  ...SANITIZE_LINES,
  "git add -A",
  DROP_CLAUDE_RUNTIME,
  'GIT_AUTHOR_NAME=fulcrumaxe GIT_AUTHOR_EMAIL=runner@localhost GIT_COMMITTER_NAME=fulcrumaxe GIT_COMMITTER_EMAIL=runner@localhost GIT_AUTHOR_DATE="$WHEN" GIT_COMMITTER_DATE="$WHEN" git -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -q --no-verify -m "Install the fulcrumaxe engine $V"',
].join("\n");

/** args: engine version, the commit time (the job's `issued_at`), the base commit. An engine update's one commit: the engine's own bootstrap changed the tree and nothing is generated. */
export const UPDATE_COMMIT = [
  ...PRELUDE,
  "V=$1; WHEN=$2; BASE=$3",
  'cd "$W"',
  'git reset --soft "$BASE"',
  // the engine's bootstrap refreshed the marker: the plan files' ids the base recorded are put back if it dropped them
  'if git cat-file -e "$BASE:.autonomous-team/engine-install.json" 2>/dev/null; then git show "$BASE:.autonomous-team/engine-install.json" >"$S/base-install.json"; ' + `python3 -I -c '${PLAN_FILES_KEEP}' "$W" "$S/base-install.json"; fi`,
  ...SANITIZE_LINES,
  "git add -A",
  DROP_CLAUDE_RUNTIME,
  'GIT_AUTHOR_NAME=fulcrumaxe GIT_AUTHOR_EMAIL=runner@localhost GIT_COMMITTER_NAME=fulcrumaxe GIT_COMMITTER_EMAIL=runner@localhost GIT_AUTHOR_DATE="$WHEN" GIT_COMMITTER_DATE="$WHEN" git -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -q --no-verify -m "Update the fulcrumaxe engine to $V"',
].join("\n");

const UNPACK_ENGINE = ["set -eu", "umask 022", "S=$2; SHA=$3; E=$S/engine", 'rm -rf "$E"; mkdir -p "$E"', 'base64 -d "$S/engine.b64" >"$S/engine.tgz"', 'rm -f "$S/engine.b64"', '[ "$(sha256sum "$S/engine.tgz" | cut -d" " -f1)" = "$SHA" ]', 'tar -xzf "$S/engine.tgz" -C "$E" --strip-components=1 --no-same-owner --no-same-permissions', 'rm -f "$S/engine.tgz"'].join("\n");

/** The largest engine archive (compressed) one guest file frame carries once it is base64. */
const MAX_ENGINE_GZ_BYTES = 96 * 1024 * 1024;
const PLAN_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** `engineTar`: the engine's decompressed tar, already hashed and read entry by entry on the host. `answers`: topic to question to value (`hostAnswers`). */
export interface SetupInputs { engineTar: Buffer; answers: unknown; files: readonly RenderedFile[] }

/** Puts the verified engine, the host's answers and the rendered plan files into the guest's stage directory. The stage directory exists (the workspace went in first). */
export async function sendSetupInputs(guest: SdkSandbox, input: SetupInputs, paths: GuestPaths = DEFAULT_GUEST_PATHS): Promise<void> {
  const gz = gzipSync(input.engineTar);
  if (gz.length > MAX_ENGINE_GZ_BYTES) throw new SetupGuestError("engine_too_large");
  if (input.files.some((file) => !PLAN_PATH.test(file.path) || file.path.split("/").includes(".."))) throw new SetupGuestError("plan_path");
  const at = (name: string): string => `${paths.stage}/${name}`;
  try {
    await guest.writeFiles([
      { path: at("engine.b64"), content: gz.toString("base64"), mode: 0o644 },
      { path: at("host-answers.json"), content: JSON.stringify(input.answers), mode: 0o644 },
      { path: at("plan.lst"), content: input.files.map((file, i) => `${String(i)}\t${file.path}\n`).join(""), mode: 0o644 },
      ...input.files.map((file, i) => ({ path: at(`plan-${String(i)}`), content: file.content, mode: 0o644 })),
    ]);
  } catch {
    // fx-swallow-ok: replaced by the closed code; the daemon's error text could hold a path
    throw new SetupGuestError("send_failed");
  }
  const sha = createHash("sha256").update(gz).digest("hex");
  const ran = await runInGuest(guest, { cmd: "sh", args: ["-c", UNPACK_ENGINE, "fx-engine", paths.workspace, paths.stage, sha] }, 10 * 60_000).catch(() => undefined); // fx-swallow-ok: an unreachable guest is the closed code just below
  if (ran?.exitCode !== 0) throw new SetupGuestError("unpack_failed");
}

export interface SetupCommand { script: string; args: readonly string[]; limitMs: number; onText?: (stream: "stdout" | "stderr", text: string) => void | "stop"; signal?: AbortSignal }
export const MERGE_PROGRAM = MERGE;

/** Runs one of the three commands in the guest under the guest's clean environment. */
export function runSetupCommand(guest: SdkSandbox, command: SetupCommand, paths: GuestPaths = DEFAULT_GUEST_PATHS): ReturnType<typeof runInGuest> {
  return runInGuest(guest, { cmd: "sh", args: ["-c", command.script, "fx-setup", paths.workspace, paths.stage, ...command.args], env: guestEnvOf({}) }, command.limitMs, 4 * 1024, command.onText, command.signal);
}
