import { artifactTurn, type ModelCallCtx } from "@fx/model-call";
import { ARTIFACT_EDIT_SKILL, ARTIFACT_EDIT_SKILL_VERSION, EDIT_CLOSE, EDIT_MID, EDIT_OPEN, editPrompt } from "./editSkill.js";
import { ARTIFACT_MAX_BYTES, validateArtifact, type ArtifactCheck, type ArtifactRefusal } from "./validate.js";

const MAX_REQUEST_CHARS = 2000;
const MAX_EDITS = 20;
/** Edits are small changes. If the search texts together cover more than this share of the saved page's bytes, the reply is a rewrite in disguise and is refused. */
const MAX_EDIT_SHARE = 0.5;
/** Edit blocks are short: the model is held to far fewer output tokens than a whole page, so a runaway answer is cut off rather than billed. */
const MAX_EDIT_OUTPUT_TOKENS = 16_000;
/** A reply longer than this is refused before anything reads it. */
export const MAX_EDIT_REPLY_CHARS = 96 * 1024;

export interface Edit {
  search: string;
  replace: string;
}
export type EditRefusal = "bad_request" | "no_edit" | "bad_edit" | "too_many_edits" | "empty_anchor" | "anchor_missing" | "anchor_ambiguous" | "anchors_overlap" | "edit_too_broad" | "no_change" | "not_canonical" | ArtifactRefusal;
type Usage = { inputTokens: number; outputTokens: number } | null;
type Refusal = { ok: false; code: EditRefusal; detail: string };
const refuse = (code: EditRefusal, detail: string): Refusal => ({ ok: false, code, detail });

const OPEN = EDIT_OPEN;
const MID = EDIT_MID;
const CLOSE = EDIT_CLOSE;

/**
 * Reads the model's edit blocks. Text outside a block is dropped. Lines are joined with the file's own line ending, so a CRLF file is matched as CRLF. Linear in the reply.
 * A reply with no block is `no_edit` (this is also what a whole-file reply gets); a block that is not closed, or has no divider, is `bad_edit`.
 */
export function parseEdits(reply: string, eol: string): { ok: true; edits: Edit[] } | Refusal {
  if (reply.length > MAX_EDIT_REPLY_CHARS) return refuse("too_large", "the model reply is too long to be a set of edits");
  const edits: Edit[] = [];
  let state: "out" | "search" | "replace" = "out";
  let search: string[] = [];
  let replace: string[] = [];
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (state === "out") {
      if (line === OPEN) {
        state = "search";
        search = [];
        replace = [];
      }
    } else if (state === "search") {
      if (line === MID) state = "replace";
      else if (line === OPEN || line === CLOSE) return refuse("bad_edit", "an edit block has no divider");
      else search.push(raw);
    } else if (line === CLOSE) {
      edits.push({ search: search.join(eol), replace: replace.join(eol) });
      state = "out";
      if (edits.length > MAX_EDITS) return refuse("too_many_edits", `more than ${MAX_EDITS} edits in one turn`);
    } else if (line === OPEN || line === MID) return refuse("bad_edit", "an edit block is not closed");
    else replace.push(raw);
  }
  if (state !== "out") return refuse("bad_edit", "the last edit block is not closed");
  if (edits.length === 0) return refuse("no_edit", "the model did not return edit blocks");
  return { ok: true, edits };
}

/**
 * Applies every edit to the ORIGINAL text, or none. Each search text must occur exactly once (a second occurrence anywhere, even overlapping the first, is ambiguous) and
 * blocks must not overlap. Everything outside the matched ranges is copied from the original, never re-emitted.
 */
export function applyEdits(html: string, edits: readonly Edit[]): { ok: true; html: string } | Refusal {
  const hits: { at: number; len: number; replace: string }[] = [];
  const enc = new TextEncoder();
  const limit = enc.encode(html).byteLength * MAX_EDIT_SHARE;
  let covered = 0;
  for (const [i, e] of edits.entries()) {
    if (e.search === "") return refuse("empty_anchor", `edit ${i + 1} has an empty search text`);
    const at = html.indexOf(e.search);
    if (at === -1) return refuse("anchor_missing", `edit ${i + 1}: its search text is not in the file`);
    if (html.indexOf(e.search, at + 1) !== -1) return refuse("anchor_ambiguous", `edit ${i + 1}: its search text appears more than once`);
    covered += enc.encode(e.search).byteLength;
    hits.push({ at, len: e.search.length, replace: e.replace });
  }
  if (covered > limit) return refuse("edit_too_broad", "the search text of the edits covers more than half of the page, which is a rewrite and not an edit");
  hits.sort((a, b) => a.at - b.at);
  let out = "";
  let from = 0;
  for (const h of hits) {
    if (h.at < from) return refuse("anchors_overlap", "two edits change the same text");
    out += html.slice(from, h.at) + h.replace;
    from = h.at + h.len;
  }
  return { ok: true, html: out + html.slice(from) };
}

export interface EditInput {
  /** What to change, in the user's words. */
  request: string;
  /** The current saved file, exactly as stored. */
  html: string;
  name: string;
  /** The manifest version label of the new version. */
  version: string;
  declaredHosts?: readonly string[];
}
export type EditResult = { kind: "ok"; check: Extract<ArtifactCheck, { ok: true }>; usage: Usage; skillVersion: string; edits: number } | { kind: "refused"; code: EditRefusal; detail: string; usage: Usage };

/**
 * Chat request to a changed bundle. One `artifactTurn` (the account's own gateway key, the training opt-out, no retry); the model returns anchored edits and this code applies
 * them to the saved bytes, then runs the same validation as a fresh build. Nothing is saved here. A refusal (anchor missing or ambiguous, bad result) keeps the last good version
 * because there is nothing to replace it with; a model failure throws the model-call error unchanged for the caller to explain.
 */
export async function editArtifact(ctx: ModelCallCtx, input: EditInput): Promise<EditResult> {
  const request = input.request.trim();
  if (request === "" || request.length > MAX_REQUEST_CHARS) return { kind: "refused", code: "bad_request", detail: `the request must be 1 to ${MAX_REQUEST_CHARS} characters`, usage: null };
  if (new TextEncoder().encode(input.html).byteLength > ARTIFACT_MAX_BYTES) return { kind: "refused", code: "too_large", detail: `the saved page is over ${ARTIFACT_MAX_BYTES} bytes`, usage: null };
  const turn = await artifactTurn(ctx, { role: "artifact-editor", system: ARTIFACT_EDIT_SKILL, user: editPrompt(input.html, request), maxOutputTokens: MAX_EDIT_OUTPUT_TOKENS, timeoutMs: 120_000 });
  const { usage } = turn;
  const fail = (r: Refusal): EditResult => ({ kind: "refused", code: r.code, detail: r.detail, usage });
  const parsed = parseEdits(turn.text, input.html.includes("\r\n") ? "\r\n" : "\n");
  if (!parsed.ok) return fail(parsed);
  const applied = applyEdits(input.html, parsed.edits);
  if (!applied.ok) return fail(applied);
  if (applied.html === input.html) return fail(refuse("no_change", "the edits leave the page as it was"));
  const check = validateArtifact(applied.html, input.name, { declaredHosts: input.declaredHosts ?? [], description: `Changed by chat (editor skill ${ARTIFACT_EDIT_SKILL_VERSION})`, version: input.version });
  if (!check.ok) return fail(check);
  // The validator trims the page; a base that was not already trimmed would move bytes outside the edit, so it is refused instead.
  if (check.html !== applied.html) return fail(refuse("not_canonical", "the saved page has spaces around it that the check would remove"));
  return { kind: "ok", check, usage, skillVersion: ARTIFACT_EDIT_SKILL_VERSION, edits: parsed.edits.length };
}
