import type { PlaneRefusalEntry } from "@fx/core/src/repos/planePushRecord.js";
import { sanitize } from "@fx/trust";

/** Whether the one automatic fix round after a scan refusal is due (core, so the card words the same answer). */
export { readScanFixDue, readScanRefused } from "@fx/core/src/repos/scanFixDue.js";

/** The most characters of location lines one prompt carries (before the fence). */
export const SCAN_NOTE_LIST_MAX = 16_000;

/**
 * One line, safe to join with the others: the fence's sanitiser drops everything after an unclosed comment opener, so no entry may hold a bracket. Normalised first, because a
 * fullwidth bracket becomes a plain one.
 */
const line = (r: PlaneRefusalEntry): string => `${r.place}: ${r.rule_key}`.normalize("NFKC").replace(/[<>]/g, "_");

/** What the fix round is told: fixed words, then one `place: rule key` line per refusal, fenced as data. No other field of an entry, and never matched text. */
export function scanRefusalNote(refusals: readonly PlaneRefusalEntry[]): string {
  const listed: string[] = [];
  let size = 0;
  for (const text of refusals.map(line)) {
    if (size + text.length + 1 > SCAN_NOTE_LIST_MAX) break;
    listed.push(text);
    size += text.length + 1;
  }
  const omitted = refusals.length - listed.length;
  return [
    "PUBLISH REFUSAL LIST:",
    "The public publish was refused by the platform's scan. Each line below is a location, then the name of the rule that matched there. Remove or replace what matched at every location and keep only a neutral placeholder. A rule name that is a key path of the private plan data means a private plan figure was written there: take it out, and do not write it anywhere else.",
    sanitize(listed.join("\n")),
    ...(omitted > 0 ? [`(${omitted} more refused locations are not listed here.)`] : []),
  ].join("\n");
}
