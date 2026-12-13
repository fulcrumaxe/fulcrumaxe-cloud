/**
 * D#587 bug 90: the python3 the engine's own scripts run under on the server.
 *
 * The engine's coldstart (`scripts/bootstrap-deps.sh`) builds `<checkout>/.venv` and installs the engine's packages there. The host's children (the Claude turn and the engine scripts it runs, the inbox reader, the team-log
 * poller and the ask script) look `python3` up by name, so without this they use the system's python3, which has none of those packages. The checkout's `.venv/bin` therefore goes first on their PATH.
 * It is put there only when the same user-owned rule that filters the rest of the path trusts it (CWE-426: a folder another account can write to is never searched), and only when it exists: a checkout with no `.venv`
 * changes nothing.
 */
import { filterPathDirs, type UserTrust } from "../sandbox/userOwnedTools.js";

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
