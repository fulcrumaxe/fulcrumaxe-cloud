import { createHash } from "node:crypto";
import { existsSync, lstatSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_SYNC_PATH } from "@fulcrumaxe/runner-protocol";
import { kindOf, parseMemoryFile } from "../../src/memorySync/frontmatter.js";
import { INDEX_BEGIN, INDEX_END, applyDown, renderCard, writeAtomic } from "../../src/memorySync/down.js";
import { SYNC_COPY } from "../../src/memorySync/sync.js";
import { rig, sha, memoryFile, type Rig } from "./rig.js";

/**
 * D#601 memory sync, the way down, on a real temp directory and the strict fake cloud over real HTTP with real signatures. The cloud's own rules (which cards are approved, which ids are gone) are tested against
 * Postgres in packages/worker; here the fake answers the lists a test names. The clock is the test's own.
 */
let r: Rig;
beforeEach(async () => {
  r = await rig();
});
afterEach(() => r.close());

const FIVE_MIN = 5 * 60_000;
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
type Card = { id: string; version: number; kind: string; body: string; why: string | null };
const card = (id: string, over: Partial<Card> = {}): Card => ({ id, version: 1, kind: "convention", body: "Use tabs in the Makefile.", why: "makefiles need tabs", ...over });
const setDown = (memories: Card[], notApproved: string[] = []): void => {
  r.cloud.memorySync.down.memories = memories;
  r.cloud.memorySync.down.not_approved = notApproved;
};
/** A later restore: the clock passes the five minutes the last message asked for, then a setup or an update has just seeded and ended. */
const restore = async (): Promise<void> => {
  r.clock.jump(FIVE_MIN);
  await r.sync.baselineNow();
};
const read = (name: string): string => readFileSync(path.join(r.memoryDir, name), "utf8");
const names = (): string[] => readdirSync(r.memoryDir).sort();
const downCalls = (): number => r.cloud.memorySync.down.calls;
const NAME_A = "fx-convention-aaaaaaaa.md";
const NAME_B = "fx-fact-bbbbbbbb.md";

describe("what is written", () => {
  it("writes a card as fx-<kind>-<id8>.md with its frontmatter, at 0600, and a first restore needs no second look to be believed", async () => {
    setDown([card(A), card(B, { kind: "fact", body: "The build is in /build.", why: null })]);
    await r.sync.cycle();
    expect(names()).toEqual(["MEMORY.md", NAME_A, NAME_B].sort());
    const text = read(NAME_A);
    expect(text).toBe(`---\nname: "Use tabs in the Makefile."\ndescription: "makefiles need tabs"\ntype: feedback\nfx_kind: convention\nfx_memory_id: ${A}\nfx_version: 1\nfx_sha256: ${sha("Use tabs in the Makefile.")}\n---\n\nUse tabs in the Makefile.\n`);
    expect(statSync(path.join(r.memoryDir, NAME_A)).mode & 0o777).toBe(0o600);
    // no why: the description is the first line
    expect(read(NAME_B)).toContain('description: "The build is in /build."');
    expect(read(NAME_B)).toContain("type: project");
    // the files the cloud wrote are the cloud's: they are never sent back up, however many cycles pass
    for (let i = 0; i < 3; i++) {
      r.clock.jump(FIVE_MIN);
      await r.sync.cycle();
    }
    expect(r.cloud.memorySync.taken).toEqual([]);
    expect(readdirSync(r.memoryDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("a fresh server has no memory directory: it is made, each part a real directory, and the cards are written", async () => {
    const fresh = await rig({ mkdir: false });
    try {
      fresh.cloud.memorySync.down.memories = [card(A)];
      expect(await fresh.sync.cycle()).not.toBe("failed");
      expect(readFileSync(path.join(fresh.memoryDir, NAME_A), "utf8")).toContain(`fx_memory_id: ${A}`);
      expect(lstatSync(fresh.memoryDir).isDirectory()).toBe(true);
      expect(statSync(fresh.memoryDir).mode & 0o077).toBe(0);
    } finally {
      await fresh.close();
    }
  });

  it("a card that changed replaces its unchanged file; a new kind renames it; the index follows", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    setDown([card(A, { version: 2, body: "Use tabs, not spaces.", kind: "gotcha" })]);
    await restore();
    expect(names()).toEqual(["MEMORY.md", "fx-gotcha-aaaaaaaa.md"]);
    expect(read("fx-gotcha-aaaaaaaa.md")).toContain("fx_version: 2");
    expect(read("MEMORY.md")).toContain("(fx-gotcha-aaaaaaaa.md)");
    expect(read("MEMORY.md")).not.toContain(NAME_A);
    expect(r.cloud.memorySync.taken).toEqual([]);
  });

  it("a file that is the same as the cloud's is left as it is (not rewritten)", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    const before = statSync(path.join(r.memoryDir, NAME_A)).mtimeMs;
    await restore();
    expect(statSync(path.join(r.memoryDir, NAME_A)).mtimeMs).toBe(before);
  });

  it("a file removed on the machine comes back at the next restore (the directory is a cache)", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    unlinkSync(path.join(r.memoryDir, NAME_A));
    await restore();
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
  });
});

describe("a person's edit is never lost", () => {
  it("an edited file is not overwritten: the cloud's text sits beside it as .cloud.md, and the edit goes up as a proposal", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    const mine = read(NAME_A).replace("Use tabs in the Makefile.\n", "Use tabs in the Makefile, always.\n");
    writeFileSync(path.join(r.memoryDir, NAME_A), mine);
    setDown([card(A, { version: 2, body: "Use tabs everywhere." })]);
    await restore();
    expect(read(NAME_A)).toBe(mine);
    const beside = read("fx-convention-aaaaaaaa.cloud.md");
    expect(beside).toContain("Use tabs everywhere.");
    expect(beside).toContain("fx_version: 2");
    expect(r.said).toContain(SYNC_COPY.restored({ written: 1, unchanged: 0, conflicts: 1, blocked: 0, removed: 0, keptEdited: 0, invalid: 0, index: "ok" }));
    // the edit was sent (PR-B's scan sees a changed file that is no longer the cloud's copy); the .cloud.md is the cloud's own and is not
    r.clock.jump(FIVE_MIN);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => [t.name, t.body])).toEqual([[NAME_A, "Use tabs in the Makefile, always."]]);
    // and a third restore leaves both alone
    const stamp = statSync(path.join(r.memoryDir, "fx-convention-aaaaaaaa.cloud.md")).mtimeMs;
    await restore();
    expect(statSync(path.join(r.memoryDir, "fx-convention-aaaaaaaa.cloud.md")).mtimeMs).toBe(stamp);
    expect(read(NAME_A)).toBe(mine);
  });

  it("an edited conflict copy is left too", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    writeFileSync(path.join(r.memoryDir, NAME_A), read(NAME_A) + "\nmine\n");
    setDown([card(A, { version: 2, body: "Two." })]);
    await restore();
    const side = path.join(r.memoryDir, "fx-convention-aaaaaaaa.cloud.md");
    writeFileSync(side, readFileSync(side, "utf8") + "\nalso mine\n");
    setDown([card(A, { version: 3, body: "Three." })]);
    await restore();
    expect(readFileSync(side, "utf8")).toContain("also mine");
    expect(readFileSync(side, "utf8")).not.toContain("Three.");
  });
});

describe("what is removed", () => {
  it("removes only the unchanged files this runner wrote, for ids that are no longer approved", async () => {
    setDown([card(A), card(B, { kind: "fact", body: "Beta." })]);
    await r.sync.cycle();
    // a person's own note, a look-alike without our frontmatter, a look-alike whose id does not match its name, and a file of a purged id
    r.write("notes.md", memoryFile("notes", "mine"));
    r.write("fx-fact-cccccccc.md", memoryFile("fake", "no cloud id"));
    r.write("fx-fact-dddddddd.md", memoryFile("fake", "wrong id", "project", `fx_memory_id: ${C}\nfx_sha256: ${sha("wrong id")}\n`));
    r.write("fx-fact-eeeeeeee.md", memoryFile("purged", "p", "project", `fx_memory_id: eeeeeeee-5555-4555-8555-555555555555\nfx_sha256: ${sha("p")}\n`));
    // B was edited by a person
    writeFileSync(path.join(r.memoryDir, NAME_B), read(NAME_B) + "\nmine\n");
    setDown([], [A, B, C, "dddddddd-4444-4444-8444-444444444444"]);
    await restore();
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(false);
    expect(names()).toEqual(["MEMORY.md", "fx-fact-cccccccc.md", "fx-fact-dddddddd.md", "fx-fact-eeeeeeee.md", NAME_B, "notes.md"].sort());
    expect(read(NAME_B)).toContain("mine");
    // the index no longer lists the removed file and still lists the kept one
    expect(read("MEMORY.md")).not.toContain(NAME_A);
    expect(read("MEMORY.md")).toContain(NAME_B);
  });

  it("an approved card wins if its id is also listed as gone, and a file is never removed through a link", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    setDown([card(A)], [A]);
    await restore();
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
    const outside = path.join(r.home, "outside.md");
    writeFileSync(outside, read(NAME_A));
    unlinkSync(path.join(r.memoryDir, NAME_A));
    symlinkSync(outside, path.join(r.memoryDir, NAME_A));
    setDown([], [A]);
    await restore();
    expect(readFileSync(outside, "utf8")).toContain(A);
    expect(lstatSync(path.join(r.memoryDir, NAME_A)).isSymbolicLink()).toBe(true);
  });
});

describe("what is refused", () => {
  it("a symbolic link planted at the target name is not followed, not replaced, and the file it points at is unchanged", async () => {
    const outside = path.join(r.home, "outside.txt");
    writeFileSync(outside, "SECRET-OF-SOMEONE-ELSE");
    symlinkSync(outside, path.join(r.memoryDir, NAME_A));
    setDown([card(A), card(B, { kind: "fact", body: "Beta." })]);
    await r.sync.cycle();
    expect(readFileSync(outside, "utf8")).toBe("SECRET-OF-SOMEONE-ELSE");
    expect(lstatSync(path.join(r.memoryDir, NAME_A)).isSymbolicLink()).toBe(true);
    // the other card is written, the blocked one is counted
    expect(read(NAME_B)).toContain(B);
    expect(r.said.some((l) => l.includes("1 not written because the name was taken"))).toBe(true);
  });

  it("a hard link planted at the target name is not written through, and its other name is unchanged", async () => {
    const outside = path.join(r.home, "outside.txt");
    writeFileSync(outside, "OTHER-NAME");
    linkSync(outside, path.join(r.memoryDir, NAME_A));
    setDown([card(A)]);
    await r.sync.cycle();
    expect(readFileSync(outside, "utf8")).toBe("OTHER-NAME");
    expect(read(NAME_A)).toBe("OTHER-NAME");
  });

  it("a file of ours that is a hard link is not removed or replaced", async () => {
    setDown([card(A)]);
    await r.sync.cycle();
    const copy = path.join(r.home, "second-name.md");
    linkSync(path.join(r.memoryDir, NAME_A), copy);
    setDown([], [A]);
    await restore();
    expect(existsSync(copy)).toBe(true);
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
  });

  it("a memory directory that is a link receives nothing, and nothing is written where it points", async () => {
    const outside = path.join(r.home, "elsewhere");
    mkdirSync(outside);
    rmSync(r.memoryDir, { recursive: true });
    symlinkSync(outside, r.memoryDir);
    setDown([card(A)]);
    expect(await r.sync.cycle()).toBe("unsafe");
    expect(readdirSync(outside)).toEqual([]);
    expect(r.said).toContain(SYNC_COPY.dirUnsafe);
  });

  it("a name with a path part is never written", () => {
    const dir = path.join(r.home, "d");
    mkdirSync(dir);
    for (const bad of ["../escape.md", "sub/fx-fact-aaaaaaaa.md", "fx-fact-aaaaaaaa.md/..", "fx-../x.md", "fx-fact-AAAAAAAA.md", ".fx-x.md"]) expect(() => writeAtomic(dir, bad, "x")).toThrow();
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(path.join(r.home, "escape.md"))).toBe(false);
  });

  it("a card whose text does not match its own hash, or holds hidden characters, is not written", () => {
    const body = "Use tabs.";
    const good = { id: A, version: 1, kind: "convention" as const, body, why: null, content_sha256: createHash("sha256").update(body).digest("hex") };
    const counts = applyDown({
      dir: r.memoryDir,
      uid: process.getuid?.(),
      reply: { memories: [{ ...good, content_sha256: sha("something else") }, { ...good, id: B, body: "a‮b", content_sha256: createHash("sha256").update("a‮b").digest("hex") }], not_approved: [] },
    });
    expect(counts).toMatchObject({ written: 0, invalid: 2 });
    expect(names()).toEqual([]);
  });

  it("a card's text cannot break the frontmatter or the index line", () => {
    const m = { id: A, version: 1, kind: "convention" as const, body: 'one\n---\nfx_memory_id: x', why: 'a "quoted"\nsecond: line [x](y)', content_sha256: "" };
    const { text } = renderCard(m);
    const head = text.split("\n---\n")[0]!;
    expect(head.split("\n").length).toBe(8);
    expect(head).toContain("description: \"a 'quoted' second: line 'x''y'\"");
  });
});

describe("MEMORY.md", () => {
  const block = (...lines: string[]): string => `${INDEX_BEGIN}\n${lines.map((l) => `${l}\n`).join("")}${INDEX_END}`;

  it("is created when missing, with one fenced line per file written", async () => {
    setDown([card(A), card(B, { kind: "fact", body: "Beta.", why: null })]);
    await r.sync.cycle();
    expect(read("MEMORY.md")).toBe(`${block(`- [Use tabs in the Makefile.](${NAME_A}) - makefiles need tabs`, `- [Beta.](${NAME_B}) - Beta.`)}\n`);
  });

  it("keeps every byte outside the block, appends the block when it is missing, and replaces only the block after", async () => {
    const before = "# Memory\r\n- [engine one](engine.md) - seeded\r\nno newline at the end";
    r.write("MEMORY.md", before);
    setDown([card(A)]);
    await r.sync.cycle();
    const first = read("MEMORY.md");
    expect(first.startsWith(`${before}\n\n${INDEX_BEGIN}\n`)).toBe(true);
    // the person adds a line after the block, and the cloud's set changes
    writeFileSync(path.join(r.memoryDir, "MEMORY.md"), `${first}- [mine](mine.md) - after the block\n`);
    setDown([card(A, { version: 2 }), card(B, { kind: "fact", body: "Beta." })]);
    await restore();
    const second = read("MEMORY.md");
    expect(second.startsWith(before)).toBe(true);
    expect(second.endsWith("- [mine](mine.md) - after the block\n")).toBe(true);
    expect(second).toContain(NAME_B);
    expect(second.split(INDEX_BEGIN).length).toBe(2);
  });

  it("leaves the whole file alone when its block is damaged, and says so", async () => {
    const damaged = `# Memory\n${INDEX_BEGIN}\n- [x](x.md)\n(no end)\n`;
    r.write("MEMORY.md", damaged);
    setDown([card(A)]);
    await r.sync.cycle();
    expect(read("MEMORY.md")).toBe(damaged);
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
    expect(r.said).toContain(SYNC_COPY.indexDamaged);
  });

  it("is not written through a link; the files are still written", async () => {
    const outside = path.join(r.home, "index-target.md");
    writeFileSync(outside, "KEEP");
    symlinkSync(outside, path.join(r.memoryDir, "MEMORY.md"));
    setDown([card(A)]);
    await r.sync.cycle();
    expect(readFileSync(outside, "utf8")).toBe("KEEP");
    expect(lstatSync(path.join(r.memoryDir, "MEMORY.md")).isSymbolicLink()).toBe(true);
    expect(r.said).toContain(SYNC_COPY.indexRefused);
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
  });

  it("is not created when nothing was written and it does not exist", async () => {
    setDown([]);
    await r.sync.cycle();
    expect(names()).toEqual([]);
  });
});

describe("pacing and the journal", () => {
  it("asks once at start and again only after a setup or update has seeded: plain cycles never ask", async () => {
    await r.sync.cycle();
    expect(downCalls()).toBe(1);
    for (let i = 0; i < 3; i++) {
      r.clock.jump(FIVE_MIN);
      await r.sync.cycle();
    }
    expect(downCalls()).toBe(1);
    await r.sync.baselineNow();
    expect(downCalls()).toBe(2);
    await restore();
    expect(downCalls()).toBe(3);
  });

  it("a failed GET waits on the same ladder as a failed send, and the restore stays due", async () => {
    r.cloud.memorySync.down.failNext = 503;
    setDown([card(A)]);
    expect(await r.sync.cycle()).toBe("waiting");
    expect(r.said).toContain(SYNC_COPY.downFailed(5));
    expect(names()).toEqual([]);
    expect(downCalls()).toBe(1);
    r.clock.jump(FIVE_MIN - 1000);
    await r.sync.cycle();
    expect(downCalls()).toBe(1);
    r.clock.jump(2000);
    await r.sync.cycle();
    expect(downCalls()).toBe(2);
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(true);
  });

  it("a cloud that refuses the capability is asked again later, and says one fixed line", async () => {
    const other = await rig({ hello: false });
    try {
      other.cloud.memorySync.down.memories = [card(A)];
      await other.sync.cycle();
      expect(other.said).toContain(SYNC_COPY.capabilityMissing);
      expect(readdirSync(other.memoryDir)).toEqual([]);
    } finally {
      await other.close();
    }
  });

  it("says counts and never a byte of a card or a path", async () => {
    setDown([card(A, { body: "TOPSECRETWORDS in a card", why: "WHYWORDS" })]);
    await r.sync.cycle();
    await restore();
    const said = r.said.join("\n");
    expect(said).not.toMatch(/TOPSECRETWORDS|WHYWORDS/);
    expect(said).not.toContain(r.home);
    expect(r.cloud.seen.filter((s) => s.path === MEMORY_SYNC_PATH).map((s) => JSON.stringify(s.body)).join("")).not.toContain("TOPSECRETWORDS");
  });
});

describe("review fixes: side copy, crash leftovers, kind, re-checks", () => {
  const uid = process.getuid?.();
  const mkCard = (over: Partial<Card> = {}) => {
    const c = card(A, over);
    return { ...c, kind: c.kind as "convention", content_sha256: sha(c.body) };
  };
  const down = (memories: ReturnType<typeof mkCard>[], notApproved: string[] = []) => applyDown({ dir: r.memoryDir, uid, reply: { memories, not_approved: notApproved } });
  const SIDE = "fx-convention-aaaaaaaa.cloud.md";
  const editPrimary = (): void => writeFileSync(path.join(r.memoryDir, NAME_A), read(NAME_A) + "PERSON EDIT\n");

  it.each([
    ["a file with no frontmatter", "my own notes, no frontmatter\n"],
    ["a file with frontmatter but no cloud id", "---\nname: x\n---\n\nperson wrote this by hand\n"],
    ["a file with a cloud id of another memory", memoryFile("x", "other", "project", `fx_memory_id: ${B}\nfx_sha256: ${sha("other")}\n`)],
  ])("%s at the .cloud.md name is never replaced: the cloud text is not written and the count is blocked", (_label, text) => {
    down([mkCard()]);
    editPrimary();
    writeFileSync(path.join(r.memoryDir, SIDE), text, { mode: 0o600 });
    const counts = down([mkCard({ version: 2, body: "Use tabs always." })]);
    expect(read(SIDE)).toBe(text);
    expect(counts).toMatchObject({ blocked: 1, conflicts: 0, written: 0 });
    expect(readdirSync(r.memoryDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("a symbolic link at the .cloud.md name is not followed", () => {
    down([mkCard()]);
    editPrimary();
    const outside = path.join(r.home, "outside-side.md");
    writeFileSync(outside, "OUT\n");
    symlinkSync(outside, path.join(r.memoryDir, SIDE));
    expect(down([mkCard({ version: 2, body: "Two." })]).blocked).toBe(1);
    expect(readFileSync(outside, "utf8")).toBe("OUT\n");
  });

  it("our own unedited conflict copy is refreshed in place when the cloud changes again", () => {
    down([mkCard()]);
    editPrimary();
    down([mkCard({ version: 2, body: "Two." })]);
    expect(read(SIDE)).toContain("Two.");
    expect(down([mkCard({ version: 3, body: "Three." })])).toMatchObject({ blocked: 0, conflicts: 1 });
    expect(read(SIDE)).toContain("Three.");
  });

  it("a crash between link and unlink (target at two names, an orphan temp) is cleaned at the next restore", () => {
    const m = mkCard();
    const tmp = path.join(r.memoryDir, ".fx-0123456789abcdef.tmp");
    writeFileSync(tmp, renderCard(m).text, { mode: 0o600 });
    linkSync(tmp, path.join(r.memoryDir, NAME_A));
    expect(lstatSync(path.join(r.memoryDir, NAME_A)).nlink).toBe(2);
    // look-alikes that are not exactly our temp names are not touched
    writeFileSync(path.join(r.memoryDir, ".fx-0123456789abcde.tmp"), "keep");
    writeFileSync(path.join(r.memoryDir, ".fx-0123456789ABCDEF.tmp"), "keep");
    const outside = path.join(r.home, "outside-tmp");
    writeFileSync(outside, "OUT");
    symlinkSync(outside, path.join(r.memoryDir, ".fx-fedcba9876543210.tmp"));
    const counts = down([mkCard({ version: 2, body: "New text." })]);
    expect(existsSync(tmp)).toBe(false);
    expect(lstatSync(path.join(r.memoryDir, NAME_A)).nlink).toBe(1);
    expect(counts).toMatchObject({ written: 1, blocked: 0 });
    expect(read(NAME_A)).toContain("New text.");
    expect(readFileSync(path.join(r.memoryDir, ".fx-0123456789abcde.tmp"), "utf8")).toBe("keep");
    expect(readFileSync(path.join(r.memoryDir, ".fx-0123456789ABCDEF.tmp"), "utf8")).toBe("keep");
    expect(lstatSync(path.join(r.memoryDir, ".fx-fedcba9876543210.tmp")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("OUT");
    // and the card can be removed again
    expect(down([], [A]).removed).toBe(1);
    expect(existsSync(path.join(r.memoryDir, NAME_A))).toBe(false);
  });

  it("every kind round-trips through the file: kindOf reads back what was written, so an edited card goes up as its own kind", async () => {
    for (const kind of ["convention", "gotcha", "preference", "fact", "decision", "command"] as const) {
      const { text } = renderCard({ id: A, version: 1, kind, body: "Body.", why: null, content_sha256: sha("Body.") });
      expect(kindOf(parseMemoryFile(text)!.meta)).toBe(kind);
    }
    setDown([card(A, { kind: "gotcha" })]);
    await r.sync.cycle();
    const name = "fx-gotcha-aaaaaaaa.md";
    writeFileSync(path.join(r.memoryDir, name), read(name).replace("Use tabs in the Makefile.\n", "Use tabs, always.\n"));
    r.clock.jump(FIVE_MIN);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => [t.name, t.kind])).toEqual([[name, "gotcha"]]);
  });

  it("a file that is swapped for a person's note between the first look and the replace is not replaced", () => {
    down([mkCard()]);
    // the target is no longer our unedited card by the time of the write: the re-check refuses it, and nothing is lost
    writeFileSync(path.join(r.memoryDir, NAME_A), "---\nname: mine\n---\n\nhand written\n");
    expect(() => writeAtomic(r.memoryDir, NAME_A, "x", 0o600, { uid, allow: (t) => t.includes(`fx_memory_id: ${A}`) })).toThrow();
    expect(read(NAME_A)).toContain("hand written");
    expect(readdirSync(r.memoryDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
