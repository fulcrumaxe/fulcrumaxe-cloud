/**
 * D#587 bug 90: the python3 the engine's own scripts run under on the server.
 *
 * The engine's coldstart (`scripts/bootstrap-deps.sh`) builds `<checkout>/.venv` and installs the engine's packages there. The host's children (the Claude turn and the engine scripts it runs, the inbox reader, the team-log
 * poller and the ask script) look `python3` up by name, so without this they use the system's python3, which has none of those packages. The checkout's `.venv/bin` therefore goes first on their PATH.
 * It is put there only when the same user-owned rule that filters the rest of the path trusts it (CWE-426: a folder another account can write to is never searched), and only when it exists: a checkout with no `.venv`
 * changes nothing.
 */
import { filterPathDirs, type UserTrust } from "../sandbox/userOwnedTools.js";

/**
 * D#587 bug 99: the trust rule as the standard-tier supervisor must apply it. That supervisor runs in the outer bubblewrap, which has a user namespace of its own (`--unshare-user`) that maps only the login's uid, so every directory
 * root owns (`/`, `/home`, `/usr`) shows as the overflow uid there and fails the owner check: nothing under them could ever pass, a `.venv/bin` included. The runner, outside the sandbox where owners read true, judges the session root
 * with the same rule before it starts the supervisor and names it (`FX_ENGINE_TRUSTED_ROOT`, its real path). This trust takes the directories STRICTLY ABOVE that root as checked; the root itself and everything below it are still read
 * and judged here, where the login's own uid reads true. An overflow owner is never trusted in general: another account's directory shows as the same uid. `root` undefined or relative: the trust as given.
 */
export function trustBelowJudgedRoot(trust: UserTrust, root: string | undefined): UserTrust {
  // absolute and normal: every part after the leading slash a real name (no empty part, `.` or `..`), and not the file system root itself
  if (root === undefined || !root.startsWith("/") || root.slice(1).split("/").some((part) => part === "" || part === "." || part === "..")) return trust;
  // matched as written: the rule walks normalized parents, and a path in another shape is read as it is (fails closed)
  const above = (dir: string): boolean => dir !== root && (dir === "/" || root.startsWith(`${dir}/`));
  const io = trust.io;
  return { ...trust, io: { ...io, stat: (dir) => (above(dir) ? { uid: 0, mode: 0o040755 } : io.stat(dir)) } };
}

/** The directories to put in front of the host children's PATH for the engine checkout at `checkout`: its `.venv/bin` when that exists and passes the trust rule, otherwise none. */
export function engineVenvDirs(checkout: string | undefined, trust: UserTrust): string[] {
  if (checkout === undefined || !checkout.startsWith("/")) return [];
  const bin = `${checkout.replace(/\/+$/, "")}/.venv/bin`;
  // `filterPathDirs` drops an entry that does not exist or is not trusted, so what survives is exactly the trusted, present folder
  if (filterPathDirs({ PATH: bin }, trust).env.PATH !== bin) return [];
  // a `.venv/bin` (or a `.venv`) that is a link out of the checkout is not the checkout's own: its real path must lie inside the checkout's real path
  const real = trust.io.realPath(bin);
  const root = trust.io.realPath(checkout);
  return real !== undefined && root !== undefined && real.startsWith(`${root.replace(/\/+$/, "")}/`) ? [bin] : [];
}
