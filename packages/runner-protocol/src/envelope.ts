import type { NormalizedEvent } from "./agentRuntime.js";

/**
 * Extracts the `<!-- AGENT_OUTPUT --> ```json {...}``` <!-- /AGENT_OUTPUT -->`
 * block every role card asks agents to end their final message with. Pure
 * string/JSON parsing, no I/O — used by the local runner to populate
 * `NormalizedEvent.agentOutput` on the final result event.
 *
 * D#2 H14c-ENV-1/2: the LAST block wins, not the first. An agent's final
 * message can quote earlier text (a diff, a log, a PR body) that contains a
 * planted `{"verdict":"pass"}` block; the agent's own envelope is always the
 * final thing it writes. If the last block is malformed the result is
 * `undefined` — an earlier block is never a fallback, or a planted pass
 * would win the moment the real block failed to parse.
 *
 * The body between the markers may not itself contain an opening marker, so
 * an unterminated earlier block cannot swallow the real one that follows.
 */
/** Longer input is refused (`undefined`, which the gate reads as no verdict). */
export const MAX_ENVELOPE_INPUT_BYTES = 256 * 1024;

const MARKER = /<!--\s*AGENT_OUTPUT\s*-->/g;
const OPENER = /<!--\s*AGENT_OUTPUT\s*-->\s*```json\s*/g;
const CLOSER = /```\s*<!--\s*\/AGENT_OUTPUT\s*-->/g;

const starts = (re: RegExp, text: string): { at: number; end: number }[] =>
  Array.from(text.matchAll(re), (m) => ({ at: m.index, end: m.index + m[0].length }));

/**
 * The body of the last block, found in one linear pass: each opener pairs
 * with the first closer after it, unless another opening marker comes first
 * (a regex with a lazy body and a negative lookahead per character was cubic
 * on repeated whitespace).
 */
function lastBody(text: string): string | undefined {
  return lastBlock(text)?.body;
}

/** The last complete block: its body and where its own closing marker ends. */
function lastBlock(text: string): { body: string; end: number } | undefined {
  const markers = starts(MARKER, text);
  const closers = starts(CLOSER, text);
  let m = 0;
  let c = 0;
  let last: { body: string; end: number } | undefined;
  for (const { end: bodyStart } of starts(OPENER, text)) {
    while (m < markers.length && markers[m]!.at < bodyStart) m++;
    while (c < closers.length && closers[c]!.at < bodyStart) c++;
    const closer = closers[c];
    if (!closer) break;
    if (m < markers.length && markers[m]!.at < closer.at) continue;
    last = { body: text.slice(bodyStart, closer.at).trim(), end: closer.end };
  }
  return last;
}

export function extractAgentOutputEnvelope(text: string): Record<string, unknown> | undefined {
  // UTF-16 units never exceed UTF-8 bytes, so a longer string is over the cap.
  if (text.length > MAX_ENVELOPE_INPUT_BYTES || new TextEncoder().encode(text).length > MAX_ENVELOPE_INPUT_BYTES) return undefined;
  const body = lastBody(text);
  if (body === undefined) return undefined;
  try {
    const parsed = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    // fx-swallow-ok: a body that is not JSON is "no envelope"; the caller rejects it
    return undefined;
  }
}

/**
 * True when the text ends with a complete block: the last closing marker is the last non-whitespace text. The sandbox port adopts a block from an EARLIER
 * message as the run's envelope (when the final message has none, the shape a background command's trailing turn leaves) only for such a message, so a
 * block that was merely quoted in the middle of a message, with prose after it, is never taken for the agent's answer.
 */
export function endsWithEnvelopeBlock(text: string): boolean {
  // The closing marker that counts is the LAST COMPLETE block's own: a bare closing marker typed after prose does not make an earlier quoted block "the end".
  const block = lastBlock(text);
  return block !== undefined && text.slice(block.end).trim() === "";
}

/** True when the text writes an opening marker at all, whether or not a usable block follows it. */
export function writesBlockMarker(text: string | undefined): boolean {
  return (text ?? "").search(MARKER) !== -1;
}

/** The only verdicts that let the work go on, and so the only ones a later word can take back. */
const LETS_WORK_GO_ON: ReadonlySet<string> = new Set(["pass", "done"]);
const wordOf = (answer: Record<string, unknown> | undefined): string => (typeof answer?.verdict === "string" ? answer.verdict.trim().toLowerCase() : "");
const holdsBack = (answer: Record<string, unknown> | undefined): boolean => answer !== undefined && !LETS_WORK_GO_ON.has(wordOf(answer));

/*
 * What becomes of the agent's own answer (a block that ended a message of its own) when something comes after it. Verdicts are compared trimmed and
 * in lower case. "Other" is every verdict but pass and done, and an answer with none.
 *
 *   what comes later                                              | own pass / done             | own other
 *   --------------------------------------------------------------+-----------------------------+----------------------------
 *   a message with no marker                                      | stays                       | stays
 *   a message that ends with a block                              | the new block               | the new block
 *   a message with a marker that does not end it in a block       | withdrawn (no answer)       | stays
 *   a result that ends with a block                               | that result's answer        | that result's answer
 *   ... and a later result with no block                          | withdrawn if words differ   | the own answer again
 *   a result whose block does not end it (quoted, or words after) | that result's answer        | the own answer, not that one
 *   a result with no block                                        | stays                       | stays
 *
 * Only `answerStands` and `answerOfResult` decide this, on both runners.
 */
export function answerStands(answer: Record<string, unknown> | undefined, later: { message: string | undefined } | { result: Record<string, unknown> | undefined }): boolean {
  if ("result" in later) return holdsBack(answer) || later.result === undefined || wordOf(later.result) === wordOf(answer);
  return !writesBlockMarker(later.message) || (holdsBack(answer) && !endsWithEnvelopeBlock(later.message!));
}

/** The answer of a result line: the block read from its text, unless that block does not end the text and the agent's own answer holds the work back. */
export function answerOfResult(own: Record<string, unknown> | undefined, text: string | undefined, found: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return found !== undefined && holdsBack(own) && !endsWithEnvelopeBlock(text ?? "") ? own : found;
}

/**
 * One more turn can follow a run's answer: a background command ends, the CLI wakes the agent, and it writes a second `result` with no block. Such a
 * result keeps the answer of the result before it; everything else on it is its own. A later result stays as it is when it has its own answer, when it
 * writes a marker at all (a broken or cut-off block: the last marker wins, or nothing), or when it is not a success.
 */
export function withEarlierAnswer(earlier: Pick<NormalizedEvent, "type" | "agentOutput"> | undefined, later: NormalizedEvent, subtype: unknown): NormalizedEvent {
  const ended = later.type !== "result" || (subtype !== undefined && subtype !== "success");
  if (ended || later.agentOutput !== undefined || writesBlockMarker(later.text)) return later;
  return earlier?.type === "result" && earlier.agentOutput !== undefined ? { ...later, agentOutput: earlier.agentOutput } : later;
}
