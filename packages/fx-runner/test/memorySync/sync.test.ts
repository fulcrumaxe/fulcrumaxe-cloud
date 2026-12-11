import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_SYNC_PATH } from "@fulcrumaxe/runner-protocol";
import { BACKOFF_MINUTES, PENDING_FULL_HOLD_MS, STATUS_REFRESH_MS, SYNC_COPY } from "../../src/memorySync/sync.js";
import { loadLedger } from "../../src/memorySync/ledger.js";
import { memoryFile, rig, sha, type Rig } from "./rig.js";

/**
 * D#601 memory sync, the way up, against the strict fake cloud over real HTTP with real signatures, and a real temp directory for the memory files. The clock is the test's own, so no test waits for time to pass.
 * What the real cloud decides (secret scan, duplicates, the 20-card cap, the five-minute limit) is tested against Postgres in packages/runner-cloud and packages/worker; here the fake answers what a test names.
 */
let r: Rig;
beforeEach(async () => {
  r = await rig();
});
afterEach(() => r.close());

const FIVE_MIN = 5 * 60_000;
const posted = (): number => r.cloud.seen.filter((s) => s.path === MEMORY_SYNC_PATH).length;
const fileSent = (name: string): boolean => r.cloud.memorySync.taken.some((t) => t.name === name);
/** The first look records the directory as the engine's; this makes it so before the test writes what Claude would. */
const firstLook = async (): Promise<void> => {
  expect(await r.sync.cycle()).not.toBe("failed");
  r.clock.jump(FIVE_MIN);
};

describe("what is sent", () => {
  it("maps a file to a card: kind from type, why from the description, the body after the frontmatter, the sha of the bytes", async () => {
    await firstLook();
    const text = memoryFile("tabs", "Use tabs in the Makefile.", "feedback");
    r.write("feedback_tabs.md", text);
    expect(await r.sync.cycle()).toBe("sent");
    expect(r.cloud.memorySync.taken).toEqual([{ name: "feedback_tabs.md", sha256: sha(text), kind: "convention", body: "Use tabs in the Makefile.", why: "about tabs" }]);
    // the project, the account and the directory are nowhere in the message
    expect(r.sentBodies().join("\n")).not.toContain(r.home);
  });

  it("an explicit fx_kind wins, user is a preference, anything else is a fact", async () => {
    await firstLook();
    r.write("a.md", memoryFile("a", "one", "user"));
    r.write("b.md", memoryFile("b", "two", "weird"));
    r.write("c.md", memoryFile("c", "three", "project", "fx_kind: gotcha\n"));
    await r.sync.cycle();
    expect(Object.fromEntries(r.cloud.memorySync.taken.map((t) => [t.name, t.kind]))).toEqual({ "a.md": "preference", "b.md": "fact", "c.md": "gotcha" });
  });

  it("a 1.5 KiB body is never sent, is counted too_large in the journal and in the unsaved count, and no text reaches the log", async () => {
    await firstLook();
    r.write("big.md", memoryFile("big", "LONGTEXT-".repeat(170)));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toEqual([]);
    expect(posted()).toBe(2); // the first look reported, then this status message with no files
    expect(r.cloud.memorySync.unsynced).toBe(1);
    expect(r.said).toContain(SYNC_COPY.tooLarge(1));
    expect(r.said.join("\n")).not.toContain("LONGTEXT");
  });

  it("a file past the read cap is too_large without being read", async () => {
    await firstLook();
    r.write("huge.md", memoryFile("huge", "x".repeat(40_000)));
    await r.sync.cycle();
    expect(loadLedger(r.stateDir, 7).ledger.files["huge.md"]).toMatchObject({ state: "too_large", sha: null });
  });

  it("a file the engine seeded that is past the read cap is the engine's, not unsaved", async () => {
    r.write("seedhuge.md", memoryFile("seedhuge", "x".repeat(40_000)));
    await r.sync.cycle();
    expect(loadLedger(r.stateDir, 7).ledger.files["seedhuge.md"]).toMatchObject({ state: "baseline", sha: null });
    r.clock.jump(FIVE_MIN);
    await r.sync.cycle();
    expect(r.cloud.memorySync.unsynced).toBe(0);
  });

  it("a ledger name like __proto__ is an ordinary key and changes no prototype", () => {
    mkdirSync(r.stateDir, { recursive: true, mode: 0o700 });
    const entry = { sha: null, state: "pending", size: 1, mtimeMs: 1 };
    writeFileSync(path.join(r.stateDir, "memory-sync.json"), JSON.stringify({ v: 1, repo_gh_id: 7, initialised: true, baseline: [], files: JSON.parse(`{"__proto__":${JSON.stringify(entry)}}`) }), { mode: 0o600 });
    const { ledger } = loadLedger(r.stateDir, 7);
    expect(Object.getPrototypeOf(ledger.files)).toBe(null);
    expect(Object.keys(ledger.files)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).state).toBeUndefined();
  });

  it("skips MEMORY.md, non-md files, bad names and files without frontmatter, and counts them", async () => {
    await firstLook();
    r.write("MEMORY.md", "- [x](x.md) index\n");
    r.write("notes.txt", "plain");
    r.write("no_front.md", "no frontmatter here");
    r.write("bad name.md", memoryFile("bad", "spaces in the name"));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toEqual([]);
    expect(r.said).toContain(SYNC_COPY.skipped(3)); // notes.txt, bad name, no_front (the index is not a skip)
  });

  it("files byte-equal to the first look are the engine's: never sent", async () => {
    r.write("seed.md", memoryFile("seed", "from the engine"));
    await r.sync.cycle();
    r.clock.jump(FIVE_MIN);
    r.write("mine.md", memoryFile("mine", "from Claude"));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["mine.md"]);
  });

  it("baselineNow records files a setup seeded later, and keeps a file Claude already wrote as Claude's", async () => {
    await firstLook();
    r.write("claude.md", memoryFile("claude", "kept"));
    r.accepted.value = false;
    await r.sync.cycle();
    r.write("seeded.md", memoryFile("seeded", "engine lesson"));
    await r.sync.baselineNow();
    r.accepted.value = true;
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["claude.md"]);
  });

  it("a file the cloud wrote and nobody edited is not sent back; an edited one is sent", async () => {
    await firstLook();
    const body = "From the cloud.";
    r.write("fx-fact-1234abcd.md", memoryFile("c", body, "project", `fx_memory_id: 5b2f2d6e-0000-4000-8000-000000000001\nfx_version: 1\nfx_sha256: ${sha(body)}\n`));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toEqual([]);
    r.clock.jump(FIVE_MIN);
    r.write("fx-fact-1234abcd.md", memoryFile("c", "Edited on the server.", "project", `fx_memory_id: 5b2f2d6e-0000-4000-8000-000000000001\nfx_version: 1\nfx_sha256: ${sha(body)}\n`));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.body)).toEqual(["Edited on the server."]);
  });

  it("sends at most 20 files a message and the rest on the next one, oldest first", async () => {
    await firstLook();
    for (let i = 0; i < 23; i++) r.write(`m${String(i).padStart(2, "0")}.md`, memoryFile(`m${i}`, `memory number ${i}`));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toHaveLength(20);
    expect(r.cloud.memorySync.unsynced).toBe(3);
    r.clock.jump(FIVE_MIN);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toHaveLength(23);
    expect(new Set(r.cloud.memorySync.taken.map((t) => t.name)).size).toBe(23);
  });
});

describe("what is never sent twice", () => {
  it("an unchanged file is sent once across three cycles", async () => {
    await firstLook();
    r.write("once.md", memoryFile("once", "only once"));
    for (let i = 0; i < 3; i++) {
      await r.sync.cycle();
      r.clock.jump(FIVE_MIN);
    }
    expect(r.cloud.memorySync.taken).toHaveLength(1);
  });

  it("the same words under a new name are not sent again; changed words are", async () => {
    await firstLook();
    const text = memoryFile("same", "same words");
    r.write("one.md", text);
    await r.sync.cycle();
    r.clock.jump(FIVE_MIN);
    r.write("two.md", text);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["one.md"]);
    r.clock.jump(FIVE_MIN);
    r.write("one.md", memoryFile("same", "new words"));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.body)).toEqual(["same words", "new words"]);
  });

  it("duplicate and previously_rejected are settled: no resend loop, no error line", async () => {
    await firstLook();
    r.cloud.memorySync.results = { "dup.md": "duplicate", "rej.md": "previously_rejected" };
    r.write("dup.md", memoryFile("dup", "known"));
    r.write("rej.md", memoryFile("rej", "rejected before"));
    await r.sync.cycle();
    for (let i = 0; i < 3; i++) {
      r.clock.jump(FIVE_MIN);
      await r.sync.cycle();
    }
    // the first message carried both; later cycles carried none (only status messages, if any)
    const withFiles = r.cloud.seen.filter((s) => s.path === MEMORY_SYNC_PATH && (s.body as { files: unknown[] }).files.length > 0);
    expect(withFiles).toHaveLength(1);
    expect(loadLedger(r.stateDir, 7).ledger.files["rej.md"]?.state).toBe("previously_rejected");
    expect(r.said.some((l) => l.includes("secret") || l.includes("failed"))).toBe(false);
  });

  it("a secret refusal is recorded once, named by file name only, counted unsaved, and a changed file is a new attempt", async () => {
    await firstLook();
    r.cloud.memorySync.results = { "key.md": "secret_detected" };
    r.write("key.md", memoryFile("key", "SECRET-WORDS-HERE"));
    await r.sync.cycle();
    expect(r.said).toContain(SYNC_COPY.refusedSecret("key.md"));
    expect(r.said.join("\n")).not.toContain("SECRET-WORDS");
    r.clock.jump(FIVE_MIN);
    await r.sync.cycle();
    expect(r.cloud.memorySync.unsynced).toBe(1); // still not saved: the sheet must say so
    expect(r.cloud.seen.filter((s) => s.path === MEMORY_SYNC_PATH && (s.body as { files: unknown[] }).files.length > 0)).toHaveLength(1);
    r.cloud.memorySync.results = {};
    r.clock.jump(FIVE_MIN);
    r.write("key.md", memoryFile("key", "cleaned words"));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.body)).toEqual(["cleaned words"]);
  });

  it("a deleted file reports deleted_locally in the ledger and the journal, and sends nothing about it", async () => {
    await firstLook();
    r.write("gone.md", memoryFile("gone", "short lived"));
    await r.sync.cycle();
    r.clock.jump(FIVE_MIN);
    rmSync(path.join(r.memoryDir, "gone.md"));
    await r.sync.cycle();
    expect(loadLedger(r.stateDir, 7).ledger.files["gone.md"]?.state).toBe("deleted_locally");
    expect(r.said).toContain(SYNC_COPY.deletedLocally(1));
    expect(r.cloud.memorySync.taken).toHaveLength(1);
    // it comes back (the cloud's own restore, or the person): same words, not sent again
    r.clock.jump(FIVE_MIN);
    r.write("gone.md", memoryFile("gone", "short lived"));
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toHaveLength(1);
  });
});

describe("pacing and the cloud's answers", () => {
  it("sends at most one message in five minutes of its own accord", async () => {
    await firstLook();
    r.write("a.md", memoryFile("a", "first"));
    expect(await r.sync.cycle()).toBe("sent");
    r.write("b.md", memoryFile("b", "second"));
    expect(await r.sync.cycle()).toBe("waiting");
    expect(posted()).toBe(2);
    r.clock.jump(FIVE_MIN);
    expect(await r.sync.cycle()).toBe("sent");
  });

  it("a 429 waits exactly the seconds the cloud named, keeps the files pending and sends them after", async () => {
    await firstLook();
    r.write("a.md", memoryFile("a", "waits"));
    r.cloud.memorySync.rateLimitNext = 900;
    expect(await r.sync.cycle()).toBe("rate_limited");
    expect(r.said).toContain(SYNC_COPY.rateLimited(15));
    r.clock.jump(899_000);
    expect(await r.sync.cycle()).toBe("waiting");
    r.clock.jump(1_000);
    expect(await r.sync.cycle()).toBe("sent");
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["a.md"]);
  });

  it("the wait is kept in the ledger, so a restart does not forget it", async () => {
    await firstLook();
    r.write("a.md", memoryFile("a", "waits"));
    r.cloud.memorySync.rateLimitNext = 600;
    await r.sync.cycle();
    const calls = r.cloud.memorySync.calls;
    expect(loadLedger(r.stateDir, 7).ledger.not_before).toBeGreaterThan(r.clock.now().getTime());
    expect(await r.sync.cycle()).toBe("waiting");
    expect(r.cloud.memorySync.calls).toBe(calls);
  });

  it("pending_full holds files back for an hour but a status message may still go", async () => {
    await firstLook();
    r.cloud.memorySync.results = { "a.md": "pending_full" };
    r.write("a.md", memoryFile("a", "queue is full"));
    await r.sync.cycle();
    expect(r.said).toContain(SYNC_COPY.pendingFull);
    r.cloud.memorySync.results = {};
    r.clock.jump(STATUS_REFRESH_MS);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toEqual([]); // held: that message carried no file
    r.clock.jump(PENDING_FULL_HOLD_MS);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["a.md"]);
  });

  it("a failed or refused send backs off 5, 10, 20, 60 minutes and says one fixed line", async () => {
    await firstLook();
    r.write("a.md", memoryFile("a", "x"));
    await r.cloud.close();
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = r.clock.now().getTime();
      expect(await r.sync.cycle()).toBe("failed");
      waits.push((loadLedger(r.stateDir, 7).ledger.not_before - before) / 60_000);
      r.clock.jump(60 * 60_000);
    }
    expect(waits).toEqual([...BACKOFF_MINUTES, 60]);
    expect(r.said).toContain(SYNC_COPY.sendFailed(5));
  });

  it("a cloud that did not list the capability refuses with 403 and the runner waits, saying one fixed line", async () => {
    const other = await rig({ hello: false });
    try {
      await other.sync.cycle();
      other.clock.jump(FIVE_MIN);
      other.write("a.md", memoryFile("a", "x"));
      expect(await other.sync.cycle()).toBe("refused");
      expect(other.said).toContain(SYNC_COPY.capabilityMissing);
      expect(other.cloud.memorySync.taken).toEqual([]);
    } finally {
      await other.close();
    }
  });

  it("sends nothing while the hello has not kept mem_sync_v1", async () => {
    await firstLook();
    r.accepted.value = false;
    r.write("a.md", memoryFile("a", "x"));
    expect(await r.sync.cycle()).toBe("not_accepted");
    expect(posted()).toBe(1);
  });

  it("reports the unsaved count when it changes and at least every ten minutes", async () => {
    await firstLook();
    const before = posted();
    expect(await r.sync.cycle()).toBe("quiet");
    r.clock.jump(STATUS_REFRESH_MS);
    expect(await r.sync.cycle()).toBe("sent");
    expect(posted()).toBe(before + 1);
    expect(r.cloud.memorySync.unsynced).toBe(0);
  });
});

describe("where it looks", () => {
  it("looks at nothing without exactly one project, and says why in a fixed line", async () => {
    r.bridge.repos = [];
    expect(await r.sync.cycle()).toBe("no_project");
    expect(r.said).toContain(SYNC_COPY.noProject);
    r.bridge.repos = [{ repo_gh_id: 1, full_name: "o/a", state_dir: "/s1", repo_root: r.projectRoot }, { repo_gh_id: 2, full_name: "o/b", state_dir: "/s2", repo_root: r.projectRoot }];
    expect(await r.sync.cycle()).toBe("no_project");
    expect(r.said).toContain(SYNC_COPY.ambiguousProject);
    r.bridge.ok = false;
    expect(await r.sync.cycle()).toBe("no_project");
    expect(r.said).toContain(SYNC_COPY.bridgeUnreadable);
  });

  it("a memory directory that is not there yet is quiet, and what appears later is Claude's", async () => {
    const late = await rig({ mkdir: false });
    try {
      expect(await late.sync.cycle()).toBe("absent");
      expect(late.said).toEqual([]);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(late.memoryDir, { recursive: true });
      late.write("first.md", memoryFile("first", "the first memory"));
      late.clock.jump(FIVE_MIN);
      await late.sync.cycle();
      expect(late.cloud.memorySync.taken.map((t) => t.name)).toEqual(["first.md"]);
    } finally {
      await late.close();
    }
  });

  it("a damaged ledger is said once and started again", async () => {
    await firstLook();
    writeFileSync(path.join(r.stateDir, "memory-sync.json"), "{not json", { mode: 0o600 });
    chmodSync(path.join(r.stateDir, "memory-sync.json"), 0o600);
    await r.sync.cycle();
    expect(r.said).toContain(SYNC_COPY.ledgerReset);
  });

  it("the ledger holds names, hashes and fixed words, never the text", async () => {
    await firstLook();
    r.write("t.md", memoryFile("t", "LEDGER-MUST-NOT-HOLD-THIS"));
    await r.sync.cycle();
    expect(readFileSync(path.join(r.stateDir, "memory-sync.json"), "utf8")).not.toContain("LEDGER-MUST-NOT-HOLD-THIS");
  });
});
