/**
 * `fx-runner sandbox-copy install | uninstall` (D#587): the same install `setup` offers on a host where AppArmor restricts nested sandboxes (also the way to refresh a stale copy), and its removal.
 * Both run root steps through sudo, ask once, and stop at the first failed step; see `setup/bwrapCopyApply.ts`.
 */
import { CliError } from "../cliError.js";
import type { CommandContext } from "../context.js";
import { installBwrapCopy, uninstallBwrapCopy, type BwrapCopyHost } from "../setup/bwrapCopyApply.js";

export const BWRAP_COPY_USAGE = "usage: fx-runner sandbox-copy install | uninstall";

export async function bwrapCopyCommand(verb: string | undefined, ctx: CommandContext, host: BwrapCopyHost | undefined): Promise<number> {
  if (verb !== "install" && verb !== "uninstall") throw new CliError(BWRAP_COPY_USAGE, 2);
  if (host === undefined) throw new CliError("sandbox-copy is only available on Linux, from the fx-runner program");
  const outcome = await (verb === "install" ? installBwrapCopy : uninstallBwrapCopy)(host, ctx.out);
  return ["installed", "removed", "already", "nothing"].includes(outcome) ? 0 : 1;
}
