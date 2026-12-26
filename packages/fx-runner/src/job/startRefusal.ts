/** What a person is told when the agent is not started. Fixed words, closed codes and the engine's own sentences, which carry nothing from a job or a credential. */
export const WORKSPACE_REFUSED = "the working copy did not pass the check made before the agent starts in it";

/** `<turn> was not started: <why>` for an engine that refused to start it; undefined for any other failure. */
export function startRefusalLine(turn: string, error: unknown): string | undefined {
  try {
    // A path under anyone's home shows as `~`, as in the journal's other lines.
    return error instanceof Error && error.name === "EngineRefusal" ? `${turn} was not started: ${error.message.replace(/(?:\/home\/|\/Users\/)[^\s/\\"'`:]+/g, "~")}` : undefined;
  } catch {
    // fx-swallow-ok: an error whose getter throws is not an engine's refusal; this read must never break the job handler
    return undefined;
  }
}

/** What to do about a refused first turn. `resumedIn` is the working copy an earlier run left, when this run went back to it; its folder is named by that run's id. */
export function startAdvice(line: string, resumedIn: string | undefined): string {
  if (!line.includes(WORKSPACE_REFUSED)) return line;
  return resumedIn === undefined ? `${line}. Start the task again` : `${line}. To get a fresh copy, remove the folder ${resumedIn.split("/").pop()!} from the runner's workspaces folder and start the task again`;
}
