/**
 * D#587 follow-up to the app-backend probe: the two places outside the scope tools that start `bwrap` found it by a plain look along the path (the dev-shell view in `commands/run.ts`, the AppArmor probe in `setup/usernsDetect.ts`).
 * Both now take it only from a place nobody but root can change (`resolveTrustedToolAmong`: owner, mode, every directory above it, native real path, and the NixOS system profile's own links), the rule the scope tools and `serviceProbe.ts` follow.
 * Why bwrap and not the other tools of the dev-shell step: bwrap is the one program the runner starts outside any sandbox, as the runner user, on a path a login or a job may have written to. `nix` and `git` are only ever
 * started INSIDE the view bwrap builds (an allowlisted file system, a cleared environment), so a copy planted for them has less reach than the user already has; they keep the plain path lookup.
 */
import { findNix, findTool, findTools } from "../daemon/nixShell.js";
import { trustIo } from "./jobLimits.js";
import { resolveTrustedToolAmong, type CloserPythonIo } from "./serviceSandbox.js";

export type TrustedBwrap = { ok: true; bwrap: string } | { ok: false; missing: boolean; reason: string };

/** The first `bwrap` on the search path that passes the trust rule. `reason` is one fixed sentence naming the tool and the check, never a path. */
export function findTrustedBwrap(searchPath: string, io: CloserPythonIo = trustIo({})): TrustedBwrap {
  const found = resolveTrustedToolAmong("bwrap", findTools("bwrap", searchPath), io);
  return found.ok ? { ok: true, bwrap: found.tool } : found;
}

export interface NixShellTools {
  nixBin: string | undefined;
  bwrapBin: string | undefined;
  gitBin?: string;
  /** Set when a `bwrap` exists but none is trusted: the one sentence the daemon prints. With no `bwrap` at all, or no `nix` to run in the view, it stays unset (nothing was refused). */
  refusal?: string;
}

/** The programs of the dev-shell step. Without a trusted `bwrap` the step has no view and skips every job with `nix_view_unavailable`: there is no unsandboxed run. */
export function nixShellTools(searchPath: string, io: CloserPythonIo = trustIo({})): NixShellTools {
  const nixBin = findNix(searchPath);
  const bwrap = findTrustedBwrap(searchPath, io);
  const gitBin = findTool("git", searchPath);
  const refusal = bwrap.ok || bwrap.missing || nixBin === undefined ? undefined : `fx-runner: dev shells are off: ${bwrap.reason}`;
  return { nixBin, bwrapBin: bwrap.ok ? bwrap.bwrap : undefined, ...(gitBin === undefined ? {} : { gitBin }), ...(refusal === undefined ? {} : { refusal }) };
}
