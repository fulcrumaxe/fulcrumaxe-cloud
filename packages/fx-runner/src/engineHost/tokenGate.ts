import { lstatSync } from "node:fs";

/**
 * D#587 bugs 107 and 114: a tick whose turn runs `gh` needs the repository token in the session's token file. The first tick of a session is sent before the runner's first `token_put github`
 * (the refresh loop asks 15 s after the start's `done`, and the cloud answers only once the session's lease is live), so that turn ran with an empty file and its engine reported "no GitHub login".
 * The gate holds a tick back (`ready()` is false, the ticker asks again at its next 5 s poll) while the file is missing or empty, for at most `TOKEN_WAIT_MS` per stretch without a token; after that the
 * tick goes anyway (a session with no token ever, such as a cloud that has no route for it, must still run) and ONE line says so. A token that is there but has not been replaced for longer than
 * `TOKEN_STALE_MS` (the refresh runs every 45 minutes and a token lives an hour) is said once as well, and the tick goes: whether GitHub still accepts it is not known here. Only sizes and times are read;
 * the file's content never is. Nothing about the token is logged.
 */
export const TOKEN_WAIT_MS = 90_000;
export const TOKEN_STALE_MS = 55 * 60_000;

export interface TokenGate {
  /** True when the tick may go now. Never throws. */
  ready(): boolean;
}

export interface TokenGateOptions {
  /** The session's token file (`FX_ENGINE_REPO_TOKEN_FILE`); left out, the session has none and every tick goes. */
  file: string | undefined;
  now: () => number;
  /** How long a tick waits; left out, `TOKEN_WAIT_MS`. */
  waitMs?: number;
  log: (line: string) => void;
  /** Size and modification time of the file, or undefined when it is not there; the real one never follows a link. */
  stat?: ((file: string) => { size: number; mtimeMs: number } | undefined) | undefined;
}

const realStat = (file: string): { size: number; mtimeMs: number } | undefined => {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    return info === undefined || !info.isFile() ? undefined : { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    // fx-swallow-ok: a file that cannot be examined is the same as no token; the gate's own bounded wait and its one line say so
    return undefined;
  }
};

export function createTokenGate(options: TokenGateOptions): TokenGate {
  const stat = options.stat ?? realStat;
  const waitMs = options.waitMs ?? TOKEN_WAIT_MS;
  let waitSince: number | undefined;
  let gaveUpSaid = false;
  let staleSaid = false;
  const say = (line: string): void => {
    try {
      options.log(line);
    } catch {
      // fx-swallow-ok: a log that cannot be written must not stop the host
    }
  };
  return {
    ready() {
      const file = options.file;
      if (file === undefined) return true;
      const at = options.now();
      const found = stat(file);
      if (found !== undefined && found.size > 0) {
        waitSince = undefined;
        gaveUpSaid = false;
        if (at - found.mtimeMs > TOKEN_STALE_MS) {
          if (!staleSaid) {
            staleSaid = true;
            say("the session's repository token has not been replaced for over 55 minutes; the refresh may be failing (repo_token_stale)");
          }
        } else staleSaid = false;
        return true;
      }
      waitSince ??= at;
      if (at - waitSince < waitMs) return false;
      if (!gaveUpSaid) {
        gaveUpSaid = true;
        say(`a tick starts with no repository token: none arrived in ${Math.round(waitMs / 1000)} s, so gh has no login in this turn (repo_token_missing_at_tick)`);
      }
      return true;
    },
  };
}
