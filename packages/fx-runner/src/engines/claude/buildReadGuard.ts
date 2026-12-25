import { VERIFIER_GUARD_MAX_INPUT } from "@fulcrumaxe/runner-protocol";

/**
 * The file guard of the roles that build and review: the same kind of PreToolUse hook the verifier has, on Read, Glob, Grep, LS and the edit tools. Those tools run inside the CLI itself,
 * outside the shell sandbox, so the sandbox's denied folders do not bind them. The guard refuses a path, or a Glob pattern's fixed prefix, that ENDS (every link followed)
 * outside the roots: for reading, the work folder, the folders the sandbox block lets the job read (its settings' own list: temp, mirror, spill, toolchain, package store,
 * allowances) and the Nix store; for editing, the work folder only. A relative path is taken from the call's own `cwd` (the shell may have moved since the job started), which must
 * itself be inside the read roots. A link to a file is followed with the system's `readlink`; where a machine has none, it is refused. It refuses `..`, `~`, a backslash that does not
 * escape a bracket, brace or wildcard, and a pattern alternative that could name another root. It does not refuse `.env` or `.git` in the work folder: a build reads them. It fails
 * closed (exit 2) on input it cannot read.
 *
 * What a hook cannot close: the check comes before the tool's own open, so a shell that swaps a link between the two is not stopped. The shell sandbox is the boundary for the
 * shell; this guard is the second lock on the CLI's own rules for its file tools.
 *
 * POSIX sh; no single quote, so it is passed whole to `sh -c`. `$1` is the work folder, `$2` readlink, `$3` head (each may be empty), the rest are the other read roots.
 * An edit's input holds the file's new text, so only its first bytes are looked at (the CLI writes the path first) and the rest is read and thrown away.
 */
const EDIT_HEAD_BYTES = 16_384;

export const BUILD_READ_GUARD_SCRIPT = `LC_ALL=C; export LC_ALL
unset CDPATH
exec 3>&2 2>/dev/null
deny() { echo "fx-read-guard: outside what this job may use: its work folder, the folders its settings name and its tools (edits: the work folder only)" >&3; exit 2; }
W=$1; RL=$2; H=$3
[ -n "$W" ] || deny
shift 3
set -- "$W" "$@"
q=\\"
if [ -n "$H" ]; then
  j=$("$H" -c ${EDIT_HEAD_BYTES}); "$H" -c 1000000000 >/dev/null
else
  j=; while IFS= read -r l || [ -n "$l" ]; do j="$j$l"; [ \${#j} -le ${VERIFIER_GUARD_MAX_INPUT} ] || deny; done
fi
case $j in *"$q"tool_input"$q":{*) ;; *) deny ;; esac
h=\${j%%"$q"tool_input"$q":\\{*}
n=; for x in Read Glob Grep LS Edit MultiEdit Write NotebookEdit; do case $j in *"$q"tool_name"$q":"$q$x$q"*) n=$x; break ;; esac; done
[ -n "$n" ] || deny
edit=; case $n in Edit|MultiEdit|Write|NotebookEdit) edit=1 ;; *) [ \${#j} -le ${VERIFIER_GUARD_MAX_INPUT} ] || deny ;; esac
C=; case $h in *"$q"cwd"$q":"$q"*) C=\${h#*"$q"cwd"$q":"$q"}; C=\${C%%"$q"*} ;; esac
t=\${j#*"$q"tool_input"$q":\\{}; t=\${t%%\\},"$q"tool_use_id"$q"*}
# The CLI saves a long command output beside this session's transcript and hands the agent the start of it: the rest may be read. This session's folder only, and never to write.
T=; case $h in *"$q"transcript_path"$q":"$q"*) T=\${h#*"$q"transcript_path"$q":"$q"}; T=\${T%%"$q"*} ;; esac
case $T in *"\\\\"*|*/../*) ;; /*.jsonl) [ -n "$edit" ] || set -- "$@" "\${T%.jsonl}/tool-results" ;; esac
case $n in Glob) k="path pattern" ;; Grep) k="path glob" ;; LS) k="path" ;; NotebookEdit) k="notebook_path" ;; *) k="file_path" ;; esac
bs="\\\\\\\\"
fp=; p=; g=
for f in $k; do
  case $t in *"$q$f$q":*) ;; *) continue ;; esac
  v=\${t#*"$q$f$q":}
  case $v in "$q"*) ;; *) deny ;; esac
  v=\${v#"$q"}; v=\${v%%"$q"*}
  case $f in pattern|glob)
    for c in "[" "]" "{" "}" "(" ")" "*" "?"; do
      while :; do case $v in *"$bs$c"*) v=\${v%%"$bs$c"*}$c\${v#*"$bs$c"} ;; *) break ;; esac; done
    done
    case $v in *"{/"*|*,/*|*"{.."*|*,..*|*"{~"*|*,~*|*"{,"*|*,\\}*|*"(/"*|*"|/"*|*"[/"*|*"[.]"*|*".{."*|*"{.,"*|*,.\\}*) deny ;; esac ;;
  esac
  case $v in "~"*|*"\\\\"*|..|../*|*/..|*/../*) deny ;; esac
  case $f in path) p=$v ;; pattern) g=$v ;; glob) ;; *) fp=$v ;; esac
done
# Ends inside one of the roots given after the path, or the call is refused. The path is absolute.
in_tree() {
  x=$1; shift
  while [ ! -e "$x" ] && [ ! -L "$x" ]; do x=\${x%/*}; [ -n "$x" ] || x=/; done
  if [ ! -d "$x" ]; then
    if [ -L "$x" ]; then
      [ -n "$RL" ] || deny
      x=$("$RL" -f -- "$x") || deny
      case $x in /*) ;; *) deny ;; esac
    fi
    [ -d "$x" ] || { x=\${x%/*}; [ -n "$x" ] || x=/; }
  fi
  r=$(cd -P -- "$x" && pwd -P) || deny
  for root in "$@"; do
    R=$(cd -P -- "$root" && pwd -P) || continue
    case $r in "$R"|"$R"/*) return 0 ;; esac
  done
  deny
}
# Sets a to the absolute form of a path: as given, or under the call's own folder, which must be inside the read roots.
absolute() {
  w=$1; shift
  case $w in /*) a=$w; return 0 ;; esac
  case $C in /*) ;; *) deny ;; esac
  case $C in *"\\\\"*|*/..|*/../*) deny ;; esac
  [ -d "$C" ] || deny
  in_tree "$C" "$@"
  if [ -n "$w" ]; then a=$C/$w; else a=$C; fi
}
if [ -n "$edit" ]; then
  [ -n "$fp" ] || deny
  absolute "$fp" "$@"; in_tree "$a" "$W"
  exit 0
fi
case $n in
  Read) [ -n "$fp" ] || deny; absolute "$fp" "$@"; in_tree "$a" "$@" ;;
  Grep|LS) absolute "$p" "$@"; in_tree "$a" "$@" ;;
  Glob)
    absolute "$p" "$@"; base=$a; in_tree "$base" "$@"
    b=\${g%%[*?[\\{]*}
    if [ "$b" != "$g" ]; then case $b in */*) b=\${b%/*}; [ -n "$b" ] || b=/ ;; *) b= ;; esac; fi
    if [ -n "$b" ]; then case $b in /*) in_tree "$b" "$@" ;; *) in_tree "$base/$b" "$@" ;; esac; fi ;;
esac
exit 0
`;

const quoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** The two system tools the script uses, by absolute path; empty when the machine has none (the caller looks them up: `guardTools` in settingsFile.ts). */
export interface GuardTools {
  readonly readlink: string;
  readonly head: string;
}

/**
 * The hook entry for one work folder and the other places it may read. Absolute roots only; the file system root is never one. The edit tools are matched only where `head` was
 * found: without it an edit's input cannot be looked at, and they stay as the CLI's own rules leave them.
 */
export function buildReadGuardHook(workspace: string, roots: readonly string[], tools: GuardTools): { matcher: string; hooks: Array<{ type: "command"; command: string; timeout: number; onFailure: "block" }> } {
  const others = [...new Set(roots)].filter((root) => root !== workspace && root.startsWith("/") && root !== "/" && !/[\0\n]/.test(root));
  const { head, readlink } = tools;
  const args = [workspace, readlink, head, ...others].map(quoted).join(" ");
  return {
    matcher: head === "" ? "Read|Glob|Grep|LS" : "Read|Glob|Grep|LS|Edit|MultiEdit|Write|NotebookEdit",
    hooks: [{ type: "command", command: `/bin/sh -c ${quoted(BUILD_READ_GUARD_SCRIPT)} fx-read-guard ${args}`, timeout: 5, onFailure: "block" }],
  };
}
