/**
 * D#601 memory sync: reads one memory file the way Claude Code writes it (a `---` block of `key: value` lines, then the text) and maps it to the fields of a sync file. The file's text is untrusted: only a
 * closed set of keys is read, a value is a plain line, and nothing here ever puts file text in a log line or a path.
 */
import { MEMORY_PROPOSAL_BODY_MAX_BYTES, MEMORY_PROPOSAL_KINDS, MEMORY_SYNC_WHY_MAX_BYTES } from "@fulcrumaxe/runner-protocol";

export type SyncKind = (typeof MEMORY_PROPOSAL_KINDS)[number];
export interface ParsedMemory {
  meta: Readonly<Record<string, string>>;
  body: string;
}

const KEYS = new Set(["name", "description", "type", "fx_kind", "fx_memory_id", "fx_version", "fx_sha256"]);
const FENCE = /^---[ \t]*$/;
/** Claude Code's memory types, and the kind each becomes. Anything else is a `fact`. */
const KIND_OF_TYPE: Readonly<Record<string, SyncKind>> = { feedback: "convention", user: "preference", project: "fact", reference: "fact" };

const unquote = (value: string): string => {
  const v = value.trim();
  return v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v;
};

/** The frontmatter and the body after it (trimmed), or undefined when the file has no closed frontmatter block. */
export function parseMemoryFile(text: string): ParsedMemory | undefined {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0] === undefined || !FENCE.test(lines[0])) return undefined;
  const close = lines.findIndex((line, i) => i > 0 && FENCE.test(line));
  if (close < 0) return undefined;
  const meta: Record<string, string> = {};
  for (const line of lines.slice(1, close)) {
    const m = line.match(/^([a-z_0-9]+):[ \t]*(.*)$/);
    if (m?.[1] !== undefined && KEYS.has(m[1])) meta[m[1]] = unquote(m[2] ?? "");
  }
  return { meta, body: lines.slice(close + 1).join("\n").trim() };
}

export function kindOf(meta: Readonly<Record<string, string>>): SyncKind {
  const explicit = meta.fx_kind;
  if (explicit !== undefined && (MEMORY_PROPOSAL_KINDS as readonly string[]).includes(explicit)) return explicit as SyncKind;
  return KIND_OF_TYPE[meta.type ?? ""] ?? "fact";
}

/** The description cut to the reason's limit on a character boundary, or undefined when it is empty. */
export function whyOf(meta: Readonly<Record<string, string>>): string | undefined {
  let out = "";
  let bytes = 0;
  for (const ch of (meta.description ?? "").trim()) {
    bytes += new TextEncoder().encode(ch).length;
    if (bytes > MEMORY_SYNC_WHY_MAX_BYTES) break;
    out += ch;
  }
  return out === "" ? undefined : out;
}

export const bodyBytes = (body: string): number => new TextEncoder().encode(body).length;
export const BODY_MAX_BYTES: number = MEMORY_PROPOSAL_BODY_MAX_BYTES;
