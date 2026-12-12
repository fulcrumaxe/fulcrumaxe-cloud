/**
 * D#587 follow-up (CWE-426, untrusted search path) for the GitHub sign-in on a managed server. The sign-in used to start `script` by NAME and take `gh` from the first runnable copy on the search path, so a directory earlier on
 * the path that another user could write could hold a planted `script` or `gh`, and `gh` runs with the login's GitHub token. This module is what the entry point hands the runner (`ClaudeLoginHost.trustedGhStart` and
 * `locateGh`): both programs are judged by the user-owned rule of `userOwnedTools` (owned by the login user or root, no group or other write, on the file and every directory above it); an untrusted copy is skipped, a trusted copy
 * later on the path is used, and with none nothing starts. The runner then starts `script` by its absolute path and puts the absolute `gh` into the command as one quoted word, with only trusted directories in front of the PATH.
 */
import { findTools } from "./nixShell.js";
import { realUserTrust, resolveGuardedToolAmong, resolveUserOwnedToolAmong, trustedInterpreters, type UserTrust } from "../sandbox/userOwnedTools.js";

export type TrustedGhStart = { ok: true; script: string | undefined; frontDirs: string[] } | { ok: false };

/** The real file of the first copy of `gh` on `searchPath` that passes the user-owned rule (and whose interpreter, for a script, can be trusted); undefined when there is none. Never a refusal text: the caller asks `ghTrustRefusal` and reports `gh_untrusted` when a copy was found and refused, `gh_missing` otherwise. */
export function locateTrustedGh(searchPath: string, trust: UserTrust = realUserTrust()): string | undefined {
  const found = resolveGuardedToolAmong("gh", findTools("gh", searchPath), searchPath, trust);
  return found.ok ? found.real : undefined;
}

/**
 * Why no `gh` can be started from `searchPath`: undefined when a trusted copy exists or none exists at all (the CLI is simply not installed); otherwise the fixed, path-free sentence of the first refused copy (a `gh` was found
 * and refused). The caller reports `gh_untrusted` and logs it, so a refusal is never taken for a missing CLI.
 */
export function ghTrustRefusal(searchPath: string, trust: UserTrust = realUserTrust()): string | undefined {
  const found = resolveGuardedToolAmong("gh", findTools("gh", searchPath), searchPath, trust);
  return found.ok || found.missing ? undefined : found.reason;
}

/**
 * At the moment of a start: `gh` (the path the runner located) is judged again, its interpreter dirs are found for the front of the PATH, and, when `needsScript`, the first trusted absolute `script` on `searchPath` is chosen.
 * Anything that cannot be trusted is `{ ok: false }`: the runner starts nothing and reports a fixed word, never a path.
 */
export function trustedGhStart(input: { gh: string; searchPath: string; needsScript: boolean; trust?: UserTrust }): TrustedGhStart {
  const trust = input.trust ?? realUserTrust();
  const self = resolveUserOwnedToolAmong("gh", [input.gh], trust);
  if (!self.ok) return { ok: false };
  const interpreters = trustedInterpreters("gh", self.real, input.searchPath, trust);
  if (!interpreters.ok) return { ok: false };
  if (!input.needsScript) return { ok: true, script: undefined, frontDirs: interpreters.frontDirs };
  const script = resolveGuardedToolAmong("script", findTools("script", input.searchPath), input.searchPath, trust);
  if (!script.ok) return { ok: false };
  return { ok: true, script: script.tool, frontDirs: [...script.frontDirs, ...interpreters.frontDirs] };
}
