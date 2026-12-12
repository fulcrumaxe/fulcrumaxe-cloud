import { existsSync, readFileSync } from "node:fs";

/**
 * The records of a JSONL file that a child process may still be appending to. Only lines that end with a newline
 * are parsed: a writer whose line spans two write(2) calls (a 4096-byte boundary) leaves an unterminated tail for a
 * moment, and parsing it throws. The tail is picked up on the caller's next poll.
 */
export const completeJsonl = (text: string): Array<Record<string, unknown>> => {
  const end = text.lastIndexOf("\n");
  if (end < 0) return [];
  return text.slice(0, end).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
};

export const readCompleteJsonl = (file: string): Array<Record<string, unknown>> => (existsSync(file) ? completeJsonl(readFileSync(file, "utf8")) : []);
