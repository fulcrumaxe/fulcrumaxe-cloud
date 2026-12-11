import { describe, expect, it } from "vitest";
import {
  HelloMessage,
  MAX_MEMORY_SYNC_FILES,
  MEM_SYNC_CAPABILITY,
  MEMORY_SYNC_PATH,
  MemorySyncDownReply,
  MemorySyncMessage,
  MemorySyncReply,
  RUNNER_CAPABILITIES,
} from "../src/index.js";

const SHA = "c".repeat(64);
const file = (name = "feedback_tests.md", over: Record<string, unknown> = {}) => ({ name, sha256: SHA, kind: "convention", body: "run the tests with pnpm", ...over });
const message = (files: unknown[] = [file()], unsynced = 1) => ({ files, unsynced });
const ID = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";

/** D#601 memory sync: the shape of the one message that carries memory files off a machine, and of its two answers. */
describe("the memory-sync messages", () => {
  it("is the capability mem_sync_v1 on one signed route, and the capability is on the hello's closed list", () => {
    expect(MEM_SYNC_CAPABILITY).toBe("mem_sync_v1");
    expect(MEMORY_SYNC_PATH).toBe("/api/runner/memory-sync");
    expect(RUNNER_CAPABILITIES).toContain(MEM_SYNC_CAPABILITY);
    const hello = { protocol_version: 1, binary_version: "0.1.0", model_auth_present: true, isolation: "host_sandbox" };
    expect(HelloMessage.safeParse({ ...hello, capabilities: [MEM_SYNC_CAPABILITY] }).success).toBe(true);
    expect(HelloMessage.safeParse({ ...hello, capabilities: ["mem_sync_v2"] }).success).toBe(false);
  });

  it("takes up to 20 files of name, hash, kind, body and an optional reason, and the unsaved count, and nothing else", () => {
    expect(MemorySyncMessage.safeParse(message()).success).toBe(true);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { why: "a lesson" })])).success).toBe(true);
    expect(MemorySyncMessage.safeParse(message([], 0)).success).toBe(true);
    expect(MAX_MEMORY_SYNC_FILES).toBe(20);
    expect(MemorySyncMessage.safeParse(message(Array.from({ length: 20 }, (_, i) => file(`f${i}.md`)))).success).toBe(true);
    expect(MemorySyncMessage.safeParse(message(Array.from({ length: 21 }, (_, i) => file(`f${i}.md`)))).success).toBe(false);
    for (const extra of [{ scope: "repo" }, { scope: "account" }, { repo_id: ID }, { account_id: ID }, { role: "executor" }, { path: "/home/a" }, { fx_memory_id: ID }]) {
      expect(MemorySyncMessage.safeParse(message([file("a.md", extra)])).success, JSON.stringify(extra)).toBe(false);
    }
    expect(MemorySyncMessage.safeParse({ ...message(), account_id: ID }).success).toBe(false);
  });

  it("refuses a name with a directory, a dot-dot, a wrong extension or no leading letter, a repeated name, a bad hash and a bad kind", () => {
    for (const name of ["../a.md", "dir/a.md", "a\\b.md", ".hidden.md", "a.txt", "a.md.sh", "MEMORY", `${"x".repeat(130)}.md`, ""]) {
      expect(MemorySyncMessage.safeParse(message([file(name)])).success, name).toBe(false);
    }
    expect(MemorySyncMessage.safeParse(message([file("a.md"), file("a.md")])).success).toBe(false);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { sha256: "xyz" })])).success).toBe(false);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { kind: "feedback" })])).success).toBe(false);
  });

  it("refuses a body over 1 KiB (never cut), an empty one, hidden or control characters, and a reason over 256 bytes; a count out of range", () => {
    expect(MemorySyncMessage.safeParse(message([file("a.md", { body: "x".repeat(1024) })])).success).toBe(true);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { body: "x".repeat(1025) })])).success).toBe(false);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { body: "é".repeat(513) })])).success).toBe(false);
    for (const body of ["", "one\u0007two", "one‮two", "one​two"]) expect(MemorySyncMessage.safeParse(message([file("a.md", { body })])).success, JSON.stringify(body)).toBe(false);
    expect(MemorySyncMessage.safeParse(message([file("a.md", { why: "y".repeat(257) })])).success).toBe(false);
    for (const n of [-1, 1.5, 100_001]) expect(MemorySyncMessage.safeParse(message([], n)).success, String(n)).toBe(false);
  });

  it("answers per file with a fixed word and the new card's id, counts only otherwise, and no other key", () => {
    const reply = { stored: 1, already_known: 1, refused: 1, files: [{ name: "a.md", result: "stored", id: ID }, { name: "b.md", result: "duplicate" }, { name: "c.md", result: "secret_detected" }] };
    expect(MemorySyncReply.safeParse(reply).success).toBe(true);
    expect(MemorySyncReply.safeParse({ ...reply, files: [{ name: "a.md", result: "stored", body: "text" }] }).success).toBe(false);
    expect(MemorySyncReply.safeParse({ ...reply, files: [{ name: "a.md", result: "because the text said so" }] }).success).toBe(false);
    for (const result of ["stored", "duplicate", "previously_rejected", "secret_detected", "pending_full", "invalid_message", "invalid_proposal", "scope_unresolved"]) {
      expect(MemorySyncReply.safeParse({ stored: 0, already_known: 0, refused: 0, files: [{ name: "a.md", result }] }).success, result).toBe(true);
    }
  });

  it("answers the way down with approved memories and the ids that are no longer approved, nothing else", () => {
    const down = { memories: [{ id: ID, version: 2, kind: "fact", body: "text", why: null, content_sha256: SHA }], not_approved: [ID] };
    expect(MemorySyncDownReply.safeParse(down).success).toBe(true);
    expect(MemorySyncDownReply.safeParse({ memories: [], not_approved: [] }).success).toBe(true);
    expect(MemorySyncDownReply.safeParse({ ...down, scope_ref: "x" }).success).toBe(false);
    expect(MemorySyncDownReply.safeParse({ memories: [{ ...down.memories[0], scope: "account" }], not_approved: [] }).success).toBe(false);
    expect(MemorySyncDownReply.safeParse({ memories: [{ ...down.memories[0], body: "x".repeat(1025) }], not_approved: [] }).success).toBe(false);
  });
});
