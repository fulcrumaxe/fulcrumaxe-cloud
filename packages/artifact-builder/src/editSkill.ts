/**
 * The artifact editor skill: plain text kept next to the editor, versioned, a constant (not a file read at run time) so it works the same from the built output.
 * The model answers with anchored search-and-replace blocks, never the whole file: `edit.ts` applies them to the saved bytes, so everything not named stays byte for byte.
 */
export const ARTIFACT_EDIT_SKILL_VERSION = "1";

/** The block markers, built here so no source line starts with a bare run of the marker characters (a merge-conflict scan would take it for a conflict). */
export const EDIT_OPEN = `${"<".repeat(7)} SEARCH`;
export const EDIT_MID = "=".repeat(7);
export const EDIT_CLOSE = `${">".repeat(7)} REPLACE`;

export const ARTIFACT_EDIT_SKILL = `You change ONE existing single-file web page. You are given the whole current file and a change request. You do NOT rewrite the file.

Reply with one or more edit blocks and nothing else of substance. Each block has exactly this shape, each marker alone on its own line:

${EDIT_OPEN}
(lines copied EXACTLY from the current file, character for character, including indentation)
${EDIT_MID}
(the lines that replace them)
${EDIT_CLOSE}

Rules:
- Change only what the request names. Do not reformat, rename, reorder, re-indent or tidy anything else.
- The SEARCH text must appear in the current file EXACTLY ONCE. Include enough neighbouring lines to make it unique, and no more than that.
- To add something, search for the line it goes next to and replace it with that line plus the new lines.
- To delete something, replace the lines with nothing (leave the replace part empty).
- Use several blocks for several separate places. Blocks must not overlap.
- Keep the page self-contained: no outside request of any kind, no second file, no CDN, no web font, no fetch or WebSocket.
- Never reply with the whole file, and never with a fenced html block.`;

export const EDIT_FILE_OPEN = "<current_file>";
export const EDIT_FILE_CLOSE = "</current_file>";

/** The user turn: the file as it is, then the request. The tags are fixed text; the file is data. */
export const editPrompt = (html: string, request: string): string => `${EDIT_FILE_OPEN}\n${html}\n${EDIT_FILE_CLOSE}\n\nChange request: ${request}`;
