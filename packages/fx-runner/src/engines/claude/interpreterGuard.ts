import path from "node:path";
import { EngineRefusal } from "./refusal.js";
import { realUserTrust, trustedInterpreters, withFrontPathDirs, type UserTrust } from "../../sandbox/userOwnedTools.js";

/**
 * D#587 follow-up (CWE-426): a program started by an absolute path that is a script (an npm-installed `claude`, `#!/usr/bin/env node`) starts its interpreter by NAME, from the child's own search path, and an earlier directory that
 * others can write could hold a planted one. Every start through this wrapper reads the program's first line (`trustedInterpreters`): the interpreter is resolved with the user-owned rule and its directory goes first on the child's PATH;
 * one that cannot be trusted starts nothing and ends with one path-free sentence. A native program, a bare command name and a start with no PATH of its own pass through unchanged.
 */
export function interpreterGuardedSpawn<F extends (...args: never[]) => unknown>(inner: F, trust: () => UserTrust = realUserTrust): F {
  const guarded = (command: string, ...rest: unknown[]): unknown => {
    const last = rest.length - 1;
    const given = last >= 0 ? rest[last] : undefined;
    if (path.isAbsolute(command) && given !== null && typeof given === "object" && !Array.isArray(given)) {
      const options = given as { env?: Record<string, string | undefined> };
      const searchPath = options.env?.PATH;
      if (searchPath !== undefined) {
        const found = trustedInterpreters(path.basename(command), command, searchPath, trust());
        if (!found.ok) throw new EngineRefusal("claude_binary_missing", found.reason);
        if (found.frontDirs.length > 0) rest[last] = { ...options, env: withFrontPathDirs(options.env as Record<string, string>, found.frontDirs) };
      }
    }
    return (inner as unknown as (command: string, ...rest: unknown[]) => unknown)(command, ...rest);
  };
  return guarded as unknown as F;
}
