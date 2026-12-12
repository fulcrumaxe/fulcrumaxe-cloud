/**
 * D#587 follow-up to the app-backend probe: the two places outside the scope tools that start `bwrap` found it by a plain look along the path (the dev-shell view in `commands/run.ts`, the AppArmor probe in `setup/usernsDetect.ts`).
 * Both now take it only from a place nobody but root can change (`resolveTrustedToolAmong`: owner, mode, every directory above it, native real path, and the NixOS system profile's own links), the rule the scope tools and `serviceProbe.ts` follow.
 * `git` follows the same rule for a copy outside the Nix store: the view binds the directory the found `git` sits in (read-only) and puts it on the view's PATH, so a copy planted in a place a login can write would bring its whole directory into the view.
 * A git whose real file is in the Nix store adds no bind (the store is already bound read-only), so it is also accepted through the login's own profile links (`/etc/profiles/per-user/<login>/bin`, `~/.nix-profile`, home-manager, a dev shell's store path),
 * under the user-owned rule: every link directory on the way is owned by root or the login and not writable by its group or others. A non-store git owned by the login is still refused.
 * `nix` is only ever started INSIDE the view bwrap builds (an allowlisted file system, a cleared environment), so a copy planted for it has less reach than the user already has; it keeps the plain path lookup.
 */
import { findNix, findTools } from "../daemon/nixShell.js";
import { trustIo } from "./jobLimits.js";
import { resolveTrustedToolAmong, type CloserPythonIo } from "./serviceSandbox.js";
import { realUserTrust, resolveUserOwnedToolAmong, type UserTrust } from "./userOwnedTools.js";

export type TrustedBwrap = { ok: true; bwrap: string } | { ok: false; missing: boolean; reason: string };

/** The first `bwrap` on the search path that passes the trust rule. `reason` is one fixed sentence naming the tool and the check, never a path. */
export function findTrustedBwrap(searchPath: string, io: CloserPythonIo = trustIo({})): TrustedBwrap {
  const found = resolveTrustedToolAmong("bwrap", findTools("bwrap", searchPath), io);
  return found.ok ? { ok: true, bwrap: found.tool } : found;
}

const STORE_PREFIX = ["", "nix", "store", ""].join("/");

/** The login facts the user-owned rule needs besides the file system's answers (the uid that may own a profile link, the login's private group). Tests pass their own. */
export type LoginFacts = Pick<UserTrust, "uid" | "privateGid">;

/**
 * The first `git` on the search path that passes the root-only rule of `bwrap` (a root-owned program, or one reached through the NixOS system profile), or else a copy whose real file is in the Nix store and that was reached through the login's own links
 * (`resolveUserOwnedToolAmong`: owned by root or the login, not changeable by group or others, on every link directory too). A non-store copy owned by the login never passes. `reason` is one fixed sentence naming the tool and the check, never a path.
 */
export function findTrustedGit(searchPath: string, io: CloserPythonIo = trustIo({}), login: LoginFacts = realUserTrust()): { ok: true; git: string } | { ok: false; missing: boolean; reason: string } {
  const candidates = findTools("git", searchPath);
  const found = resolveTrustedToolAmong("git", candidates, io);
  if (found.ok) return { ok: true, git: found.tool };
  const storeCopies = candidates.filter((candidate) => io.realPath(candidate)?.startsWith(STORE_PREFIX) === true);
  const viaProfile = resolveUserOwnedToolAmong("git", storeCopies, { io, uid: login.uid, privateGid: login.privateGid });
  return viaProfile.ok ? { ok: true, git: viaProfile.tool } : found;
}

export interface NixShellTools {
  nixBin: string | undefined;
  bwrapBin: string | undefined;
  gitBin?: string;
  /** Set when a `bwrap` exists but none is trusted: the one sentence the daemon prints. With no `bwrap` at all, or no `nix` to run in the view, it stays unset (nothing was refused). */
  refusal?: string;
  /** Set when a `git` exists but none is trusted: the one sentence the daemon prints. The view then has no `git` and the mirror fetch fails closed. With no `git` at all, no `nix`, or no usable `bwrap` (dev shells cannot run anyway) it stays unset. */
  gitRefusal?: string;
}

/** The programs of the dev-shell step. Without a trusted `bwrap` the step has no view and skips every job with `nix_view_unavailable`: there is no unsandboxed run. */
export function nixShellTools(searchPath: string, io: CloserPythonIo = trustIo({}), login: LoginFacts = realUserTrust()): NixShellTools {
  const nixBin = findNix(searchPath);
  const bwrap = findTrustedBwrap(searchPath, io);
  const trustedGit = findTrustedGit(searchPath, io, login);
  const gitBin = trustedGit.ok ? trustedGit.git : undefined;
  const gitRefusal = trustedGit.ok || trustedGit.missing || nixBin === undefined || !bwrap.ok ? undefined : `fx-runner: dev shells run without git: ${trustedGit.reason}`;
  const refusal = bwrap.ok || bwrap.missing || nixBin === undefined ? undefined : `fx-runner: dev shells are off: ${bwrap.reason}`;
  return { nixBin, bwrapBin: bwrap.ok ? bwrap.bwrap : undefined, ...(gitBin === undefined ? {} : { gitBin }), ...(refusal === undefined ? {} : { refusal }), ...(gitRefusal === undefined ? {} : { gitRefusal }) };
}
