/**
 * D#31 API-3a follow-up: the CSV writer the runs export uses. RFC 4180
 * quoting with `\r\n` line endings, plus CWE-1236 formula-injection
 * protection -- a leading apostrophe on any cell that would otherwise open
 * as a formula in a spreadsheet (`=`, `+`, `-`, `@`, a leading tab or `\r`).
 */

const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTING = /["\n\r,]/;

/** One CSV cell: formula-injection-escaped, then RFC 4180 quoted if its (possibly escaped) content needs it. */
export function csvCell(value: string): string {
  const escaped = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTING.test(escaped) ? `"${escaped.replace(/"/g, '""')}"` : escaped;
}

/** One CSV row: its cells joined with `,`, ending `\r\n`. */
export function csvLine(cells: readonly string[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}
