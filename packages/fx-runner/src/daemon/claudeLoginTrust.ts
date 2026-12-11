/**
 * D#587 follow-up (CWE-426) for the cloud's Claude sign-in and sign-out. Both used to find their programs by NAME on the child's search path: the sign-in ran `script -c "claude auth login"` (so `script`, then `claude`, were looked
 * up again, and a native install's trusted copy sits in a directory with no file named `claude`), and the sign-out started the CLI's path with no word about the interpreter of an npm-installed script. This module is what the entry
 * point hands the runner (`ClaudeLoginHost.trustedStart`): the trusted interpreter's directories for the front of the child's PATH (`trustedInterpreters`, the rule every other host start uses) and, for the sign-in, the
 * absolute path of `script` under the same user-owned rule (a copy that others can change earlier on the path is skipped).
 */
import { findTools } from "./nixShell.js";
import { realUserTrust, resolveGuardedToolAmong, trustedInterpreters, type UserTrust } from "../sandbox/userOwnedTools.js";

export type TrustedLoginStart = { ok: true; script: string | undefined; frontDirs: string[] } | { ok: false };

/** The interpreter dirs for `claude` and, when `needsScript`, the trusted absolute `script`; anything that cannot be trusted is `{ ok: false }` (the runner reports one fixed word, never a path). */
export function trustedLoginStart(input: { claude: string; searchPath: string; needsScript: boolean; trust?: UserTrust }): TrustedLoginStart {
  const trust = input.trust ?? realUserTrust();
  const interpreters = trustedInterpreters("claude", input.claude, input.searchPath, trust);
  if (!interpreters.ok) return { ok: false };
  if (!input.needsScript) return { ok: true, script: undefined, frontDirs: interpreters.frontDirs };
  const script = resolveGuardedToolAmong("script", findTools("script", input.searchPath), input.searchPath, trust);
  if (!script.ok) return { ok: false };
  return { ok: true, script: script.tool, frontDirs: [...script.frontDirs, ...interpreters.frontDirs] };
}

/** `value` as one POSIX shell word: single quotes, each `'` inside written as `'\''`. A newline or NUL cannot be quoted safely for every shell's `-c`, so such a path is refused (undefined). */
export function shellQuote(value: string): string | undefined {
  if (value === "" || /[\n\r\0]/.test(value)) return undefined;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
