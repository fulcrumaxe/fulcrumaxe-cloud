/**
 * D#845 C-A2: take the engine's marked section out of a root file's text. The same rules as the engine's own `block_remove` (loop-bootstrap/root_files.py): the section
 * is the two marker lines and everything between them, a marker counts only when it is the whole line from column 0 (a CRLF ending is fine) outside a fenced code block, and
 * the one blank line the install put in front of the section goes with it. Everything else is kept byte for byte, line endings included. Lines are cut exactly as Python `str.splitlines` cuts them (\n, \r\n, \r, \v, \f, \x1c-\x1e, \x85, U+2028, U+2029), the marker test strips a trailing run of CR/LF, and a blank line is one Python `str.strip()` empties (its whitespace set, not JS `trim`).
 *
 * When the caller passes the text the install left, a section whose text differs from the installed one is `edited` and kept (the engine's uninstall does the same with `accept=`).
 *
 * It fails closed: zero marker lines is `absent`; more or fewer than one pair, an end before its start is `unclear`, and the caller leaves the file alone. The text read here is never logged or put in an error.
 */
export type SectionResult = { kind: "absent" } | { kind: "unclear" } | { kind: "edited" } | { kind: "removed"; text: string };

/** The markers the engine writes (bootstrap.sh), by file. */
export const ENGINE_SECTION_MARKERS: Readonly<Record<string, { start: string; end: string }>> = Object.freeze({
  "CLAUDE.md": { start: "<!-- LOOP_BOOTSTRAP_TEAM_LEAD_PROTOCOL_START -->", end: "<!-- LOOP_BOOTSTRAP_TEAM_LEAD_PROTOCOL_END -->" },
  ".gitignore": { start: "# >>> AUTONOMOUS_TEAM_BOOTSTRAP_GITIGNORE_START >>>", end: "# <<< AUTONOMOUS_TEAM_BOOTSTRAP_GITIGNORE_END <<<" },
});

/**
 * The marker pairs a layout 2 install writes, by file, in addition to the one above (an install of either layout leaves exactly one pair in the file). The CLAUDE.md pair is
 * `<!-- FULCRUMAXE:BEGIN v2 -->` and `<!-- FULCRUMAXE:END -->`; layout 2's `.gitignore` block keeps the legacy pair.
 */
export const ENGINE_SECTION_MARKERS_V2: Readonly<Record<string, { start: string; end: string }>> = Object.freeze({
  "CLAUDE.md": { start: "<!-- FULCRUMAXE:BEGIN v2 -->", end: "<!-- FULCRUMAXE:END -->" },
});

/**
 * `stripMarkedSection` for a root file of the engine, whichever layout's pair it holds. Both pairs in one file (an install that was moved and left the old block) is `unclear`: the
 * caller leaves the file alone, as it does for a doubled marker.
 */
export function stripEngineSection(path: string, text: string, installedText?: string | null): SectionResult {
  const pairs = [ENGINE_SECTION_MARKERS[path], ENGINE_SECTION_MARKERS_V2[path]].filter((p): p is { start: string; end: string } => p !== undefined);
  const found = pairs.map((p) => stripMarkedSection(text, p.start, p.end, installedText)).filter((r) => r.kind !== "absent");
  if (found.length > 1) return { kind: "unclear" };
  return found[0] ?? { kind: "absent" };
}

const LINE =/[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])|[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]+/g;
/** `str.splitlines(keepends=True)`. */
const splitLines = (text: string): string[] => text.match(LINE) ?? [];
/** Python's `str.isspace` set (it does not hold U+FEFF, and does hold \x1c-\x1f and \x85). */
const PY_BLANK = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;
export const isPyBlank = (s: string): boolean => PY_BLANK.test(s);

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const markerLines = (lines: readonly string[], marker: string): number[] => {
  const found: number[] = [];
  let fence: string | null = null;
  lines.forEach((line, i) => {
    const body = line.replace(/[\r\n]+$/, "");
    const m = FENCE.exec(body);
    if (m) {
      const tick = m[1]![0]!;
      fence = fence === null ? tick : fence === tick ? null : fence;
      return;
    }
    if (fence === null && body === marker) found.push(i);
  });
  return found;
};

type Located = { kind: "absent" } | { kind: "unclear" } | { kind: "found"; lines: string[]; s: number; e: number };
function locate(text: string, start: string, end: string): Located {
  const lines = splitLines(text);
  const s = markerLines(lines, start);
  const e = markerLines(lines, end);
  if (s.length === 0 && e.length === 0) return { kind: "absent" };
  if (s.length !== 1 || e.length !== 1 || s[0]! > e[0]!) return { kind: "unclear" };
  return { kind: "found", lines, s: s[0]!, e: e[0]! };
}

/** `installedText`: the same file as the install left it. When given, the section is taken out only if its text is byte-equal to the installed section. */
export function stripMarkedSection(text: string, start: string, end: string, installedText?: string | null): SectionResult {
  const at = locate(text, start, end);
  if (at.kind !== "found") return at;
  if (installedText !== undefined) {
    const was = installedText === null ? null : locate(installedText, start, end);
    if (was === null || was.kind !== "found" || was.lines.slice(was.s, was.e + 1).join("") !== at.lines.slice(at.s, at.e + 1).join("")) return { kind: "edited" };
  }
  let before = at.lines.slice(0, at.s);
  if (before.length > 0 && isPyBlank(before[before.length - 1]!)) before = before.slice(0, -1);
  return { kind: "removed", text: before.join("") + at.lines.slice(at.e + 1).join("") };
}
