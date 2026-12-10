/**
 * Bug 28's safety net. The Team Lead is told (`prompts.ts`) to raise a question for the boss through the engine's own ask path: a team-log line that says `needs-boss`, posted with
 * `scripts/rotate-team-log.sh comment`, which the host's own team-log poll (`teamLogPoller.ts`, run after each turn and every 90 s) hands to the engine's poll script, and that script turns into the `ask_raised` event the cloud shows in the Inbox. A turn that still ends with such a question
 * only in its reply text, and posted no such line, gets one generic ask from the host through the same script.
 *
 * Nothing of the reply is kept except one bounded excerpt, cut to a plain-text alphabet (no brackets, angle brackets, backticks or control characters) and then passed through
 * `cleanNote`, the same rules an owner's note goes through before it reaches the Team Lead.
 */
import { redactText } from "@fulcrumaxe/runner-protocol";
import { cleanNote } from "./prompts.js";

/** The words a Team Lead uses for a question that waits on the boss. */
export const NEEDS_BOSS = /needs[-_ ]?boss/i;
/**
 * A question for the boss is a line that STARTS with the marker (after an optional bullet, or the engine's own `[HH:MM] team-lead:` lead) and is followed by `:` or `-`.
 * A status mention ("0 needs-boss items open", "still pending") is not one.
 */
const MARKER_LINE = /^[ \t]*(?:[-*•][ \t]+)?(?:\[\d{1,2}:\d{2}\][ \t]*team-lead[ \t]*:[ \t]*)?needs[-_ ]?boss[ \t]*[:-]/im;
/** The longest excerpt put into the team-log line. */
export const EXCERPT_MAX = 200;
/** What an excerpt may hold; every other character becomes a space. */
const PLAIN = /[^A-Za-z0-9 .,;:'"()%+*=/_#?!-]/g;
const URLISH = /\b[a-z][a-z0-9+.-]*:\/\/\S+|\bwww\.\S+/gi;
const FALLBACK = "(the reply could not be quoted)";

/**
 * A bounded, sanitized excerpt of the reply from the line of its first question-shaped needs-boss marker, or undefined when there is none. Order matters: secrets are redacted
 * and links removed from the raw text BEFORE the character filter, so a token or an address is never half-cut into something no rule recognises.
 */
export function needsBossExcerpt(text: string): string | undefined {
  const m = text.match(MARKER_LINE);
  if (m === null) return undefined;
  const at = m.index ?? 0;
  const plain = redactText(text.slice(at, at + EXCERPT_MAX * 10), [])
    .replace(URLISH, "(link removed)")
    .replace(PLAIN, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, EXCERPT_MAX)
    .trim();
  return (plain === "" ? undefined : cleanNote(plain)) ?? FALLBACK;
}

/** The team-log line the host posts. It carries the word the engine's poll looks for, and its sender is the Team Lead's, as the engine's own lines are. */
export function askLine(hhmm: string, excerpt: string): string {
  return `[${hhmm}] team-lead: needs-boss (raised by the host: the Team Lead's turn ended with a question for the boss and no ask). It said: ${excerpt}`;
}

/** True only for an actual post of a needs-boss team-log comment: the engine's script with its `comment` subcommand, or `gh issue comment`, with the marker inside that command. Reading the log does not count. */
export function postsAsk(command: string): boolean {
  return /rotate-team-log\.sh['"]?\s+comment\b[\s\S]*needs[-_ ]?boss/i.test(command) || /\bgh\s+issue\s+comment\b[\s\S]*needs[-_ ]?boss/i.test(command);
}
