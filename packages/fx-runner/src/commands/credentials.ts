/**
 * `fx-runner credentials set-api-key | clear-api-key | status` (D#6 R5b-3). The key is read from standard input only and never taken as an argument; it is
 * stored by `src/credentials.ts`. Nothing printed here holds the key: `status` says only "stored" or "not stored".
 */
import { CliError } from "../cliError.js";
import { loadRegistration } from "../config.js";
import type { CommandContext } from "../context.js";
import { ApiKeyError, clearApiKey, readApiKey, writeApiKey } from "../credentials.js";

import { GITHUB_PAT_ADVICE, clearGithubPat, createGithubPatPort, githubPatStatus, parseRepoName, storeGithubPat } from "../credentials/githubPat.js";
import { VM_TOKEN_USAGE, clearVmToken, vmTokenStatus, writeVmToken } from "../credentials/vmToken.js";

export const GITHUB_PAT_USAGE = "set-github-pat takes the repository as owner/name and never a token on the command line; it reads the token from a hidden prompt or from standard input";
export const CREDENTIALS_USAGE =
  "credentials takes one of set-api-key, clear-api-key, status, set-vm-token, clear-vm-token, vm-token-status, set-github-pat <owner/name>, clear-github-pat <repository id> or github-pat-status, and never a key or token as an argument (it is read from standard input)";

export async function credentialsCommand(words: readonly string[], ctx: CommandContext, readSecret: (() => Promise<string>) | undefined, readVmSecret?: () => Promise<string>, readGithubSecret?: () => Promise<string>): Promise<number> {
  if (words[0] === "set-github-pat") {
    // exactly one word after it, the repository's name: a second word could be a token typed in the wrong place, and a bad name is refused without repeating it
    if (readGithubSecret === undefined) throw new CliError("set-github-pat is only available from the fx-runner program");
    if (words.length !== 2) throw new CliError(GITHUB_PAT_USAGE, 2);
    const name = parseRepoName(words[1]!);
    const stored = await storeGithubPat(ctx.stateDir, ctx.uid, await readGithubSecret(), name, createGithubPatPort(ctx.fetchFn));
    ctx.out(`GitHub token stored for repository ${stored.repoGhId}${stored.expires === undefined ? "" : `; it expires ${stored.expires}`}. It applies from the next session that acts as you; renew it before it expires. ${GITHUB_PAT_ADVICE}`);
    return 0;
  }
  if (words[0] === "clear-github-pat") {
    if (words.length !== 2 || !/^[1-9][0-9]{0,15}$/.test(words[1]!)) throw new CliError("clear-github-pat takes the repository's numeric id, as github-pat-status prints it", 2);
    ctx.out(clearGithubPat(ctx.stateDir, ctx.uid, Number(words[1])) ? "GitHub token removed. Delete it at github.com/settings/personal-access-tokens too." : "No GitHub token was stored for that repository.");
    return 0;
  }
  if (words.length === 1 && words[0] === "github-pat-status") {
    const rows = githubPatStatus(ctx.stateDir);
    ctx.out(rows.length === 0 ? "none" : rows.map((r) => `repository ${r.repoGhId}: present, set ${r.ageDays} days ago`).join("\n"));
    return 0;
  }
  // A word after set-vm-token could be a token typed in the wrong place: refuse with fixed text that repeats nothing, and store nothing.
  if (words[0] === "set-vm-token" && words.length > 1) throw new CliError(VM_TOKEN_USAGE, 2);
  const sub = words.length === 1 ? words[0] : undefined;
  if (sub === "set-vm-token") {
    if (readVmSecret === undefined) throw new CliError("set-vm-token is only available from the fx-runner program");
    writeVmToken(ctx.stateDir, ctx.uid, await readVmSecret());
    ctx.out("VM token stored. It applies from the next job. It is not revoked by removing it: revoke it in your Claude account if it may have been exposed.");
    return 0;
  }
  if (sub === "clear-vm-token") {
    ctx.out(clearVmToken(ctx.stateDir, ctx.uid) ? "VM token removed. Revoke it in your Claude account if it may have been exposed." : "No VM token was stored.");
    return 0;
  }
  if (sub === "vm-token-status") {
    const status = vmTokenStatus(ctx.stateDir, ctx.uid);
    ctx.out(status.state === "present" ? `present (${status.source}, set ${status.ageDays} days ago)` : status.state);
    return 0;
  }
  if (sub === "set-api-key") {
    if (readSecret === undefined) throw new CliError("set-api-key is only available from the fx-runner program");
    writeApiKey(ctx.stateDir, ctx.uid, await readSecret());
    ctx.out("API key stored.");
    try {
      if (loadRegistration(ctx.stateDir)?.credential_mode === "subscription") ctx.out("This runner is registered in subscription mode, so the key is not used.");
    } catch {
      // fx-swallow-ok: a damaged registration is for status and doctor to report; the key is stored either way
    }
    return 0;
  }
  if (sub === "clear-api-key") {
    ctx.out(clearApiKey(ctx.stateDir, ctx.uid) ? "API key removed." : "No API key was stored.");
    return 0;
  }
  if (sub === "status") {
    try {
      readApiKey(ctx.stateDir, ctx.uid);
      ctx.out("stored");
    } catch (error) {
      if (!(error instanceof ApiKeyError) || error.code !== "api_key_not_configured") throw error;
      ctx.out("not stored");
    }
    return 0;
  }
  throw new CliError(CREDENTIALS_USAGE, 2);
}
