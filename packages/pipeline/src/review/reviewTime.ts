/**
 * What a reviewer is told about its time, placed before the output block (which stays last). A review has at most two runs: the first may end at its time warning with a
 * checkpoint and a note; the second, and any run that replaces a lost one, ends with a verdict.
 */

const OUTPUT_BLOCK_OPENER = "End your final message with this block, and nothing after it:";

export function firstRunTimeLines(minutes: number): string {
  return [
    `TIME: you have about ${minutes} minutes for this review, and you are warned when about a fifth of it is left. Do the most important checks first, and keep a list of what you found wrong as you go.`,
    'At the warning, finish with your verdict if you can. If real checks are still open, do not start another one: end at once with verdict "checkpoint", a short `summary`, and the lists `findings` (everything found wrong so far), `open` (checks not done) and `checked` (checks done). You are then continued once, from that note. A checkpoint is not a verdict.',
  ].join("\n");
}

export function lastRunTimeLines(role: string, minutes: number, hasNote: boolean): string {
  const open =
    role === "acceptance-tester" || role === "code-reviewer"
      ? `answer "unverifiable" and list each open check in \`unverifiable\` as {${role === "acceptance-tester" ? '"number":<criterion number>,' : ""}"criterion":"<what>","reason":"not checked: <why>"}`
      : 'answer "fail" with a `summary` that starts "not checked:" and names each open check';
  return [
    `TIME: this is the last run of this review, and you have about ${minutes} minutes. This replaces anything said above about "checkpoint": end with a verdict, also when the warning asks for a checkpoint.`,
    `If checks are still open and you found nothing wrong, that is not a pass: ${open}. Anything you found wrong is "needs-fix", also when other checks are open.`,
    ...(hasNote ? ["Check what the first run's note leaves open; do not repeat what it checked. Answer every open point by its name, in `answered`: [{\"id\":\"O1\",\"checked\":true,\"result\":\"<what you checked and saw>\"}]. `checked` is true only if you did check that point; while one point has no such answer the review counts as not finished and a person takes it, whatever your verdict says. Each finding in the note counts unless you refute it by its name with a reason, in `refuted`: [{\"id\":\"F1\",\"reason\":\"<why it is not a defect>\"}]."] : []),
    ...(hasNote && role === "debater" ? ["As the debater, answer each finding of the note too: refute it by name (also when it is true but not severe), or show it in a `proven` entry that carries its name as \"id\": \"F1\". One with neither means the review counts as not finished."] : []),
  ].join("\n");
}

/** The prompt with the lines before its output block, or at its end when it has none. */
export function withReviewTime(prompt: string, lines: string): string {
  const at = prompt.lastIndexOf(OUTPUT_BLOCK_OPENER);
  return at > 0 ? `${prompt.slice(0, at)}${lines}\n${prompt.slice(at)}` : `${prompt}\n\n${lines}`;
}
