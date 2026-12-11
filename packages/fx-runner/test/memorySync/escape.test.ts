import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listMemoryFiles, readMemoryFile, resolveMemoryDir, slugOf } from "../../src/memorySync/files.js";
import { loadLedger } from "../../src/memorySync/ledger.js";
import { SYNC_COPY } from "../../src/memorySync/sync.js";
import { tempDir } from "../helpers/tempTree.js";
import { memoryFile, rig, type Rig } from "./rig.js";

/**
 * D#601 memory sync: nothing outside the engine's memory directory is read or sent, on a real file system. Planted strings stand for a file the person never meant to share. Every case plants a link and checks
 * that the words behind it appear in no message to the cloud, in no journal line and not in the ledger.
 */
let r: Rig;
let outside: string;
const PLANTED = "OUTSIDE-FILE-MUST-NEVER-LEAVE";
beforeEach(async () => {
  r = await rig();
  outside = tempDir("fxr-memsync-outside-");
  writeFileSync(path.join(outside, "secret.md"), memoryFile("stolen", PLANTED));
  mkdirSync(path.join(outside, "dir"));
  writeFileSync(path.join(outside, "dir", "inner.md"), memoryFile("stolen", PLANTED));
});
afterEach(() => r.close());

const leaked = (): boolean => [r.sentBodies().join(""), r.said.join(""), JSON.stringify(loadLedger(r.stateDir, 7).ledger)].some((t) => t.includes(PLANTED));

describe("no link is followed", () => {
  it("a link to a file outside the directory is skipped and its words never leave", async () => {
    await r.sync.cycle();
    symlinkSync(path.join(outside, "secret.md"), path.join(r.memoryDir, "link.md"));
    r.write("real.md", memoryFile("real", "a real memory"));
    r.clock.jump(300_000);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["real.md"]);
    expect(leaked()).toBe(false);
  });

  it("a file swapped for a link between the listing and the read is refused by the open itself", () => {
    const dir = r.memoryDir;
    writeFileSync(path.join(dir, "swap.md"), memoryFile("swap", "fine"));
    const listed = listMemoryFiles(dir);
    expect(listed.files.map((f) => f.name)).toEqual(["swap.md"]);
    rmSync(path.join(dir, "swap.md"));
    symlinkSync(path.join(outside, "secret.md"), path.join(dir, "swap.md"));
    expect(readMemoryFile(dir, "swap.md", process.getuid?.())).toEqual({ kind: "refused" });
  });

  it("a hard link to a file of the same owner outside the directory is skipped in the listing, refused on the open, and its words never leave", async () => {
    await r.sync.cycle();
    linkSync(path.join(outside, "secret.md"), path.join(r.memoryDir, "hard.md"));
    r.write("real.md", memoryFile("real", "a real memory"));
    expect(listMemoryFiles(r.memoryDir).files.map((f) => f.name)).toEqual(["real.md"]);
    expect(listMemoryFiles(r.memoryDir).skipped.hard_linked).toBe(1);
    expect(readMemoryFile(r.memoryDir, "hard.md", process.getuid?.())).toEqual({ kind: "refused" });
    r.clock.jump(300_000);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken.map((t) => t.name)).toEqual(["real.md"]);
    expect(r.said).toContain(SYNC_COPY.skipped(1));
    expect(leaked()).toBe(false);
  });

  it("a file that gains a second name between the listing and the read is refused on the open handle", () => {
    const dir = r.memoryDir;
    writeFileSync(path.join(dir, "late.md"), memoryFile("late", "fine"));
    expect(listMemoryFiles(dir).files.map((f) => f.name)).toEqual(["late.md"]);
    linkSync(path.join(dir, "late.md"), path.join(outside, "second-name.md"));
    expect(readMemoryFile(dir, "late.md", process.getuid?.())).toEqual({ kind: "refused" });
  });

  it("a link to a directory inside the memory directory is not entered", async () => {
    await r.sync.cycle();
    symlinkSync(path.join(outside, "dir"), path.join(r.memoryDir, "sub.md"));
    r.clock.jump(300_000);
    await r.sync.cycle();
    expect(r.cloud.memorySync.taken).toEqual([]);
    expect(leaked()).toBe(false);
  });

  it("the memory directory itself being a link is refused, with one fixed line", async () => {
    const linked = await rig({ mkdir: false });
    try {
      mkdirSync(path.dirname(linked.memoryDir), { recursive: true });
      symlinkSync(outside, linked.memoryDir);
      writeFileSync(path.join(outside, "planted.md"), memoryFile("p", PLANTED));
      expect(await linked.sync.cycle()).toBe("unsafe");
      expect(linked.said).toEqual([SYNC_COPY.dirUnsafe]);
      expect(linked.cloud.memorySync.calls).toBe(0);
    } finally {
      await linked.close();
    }
  });

  it("the project's slug directory being a link is refused", async () => {
    const linked = await rig({ mkdir: false });
    try {
      const slugDir = path.dirname(linked.memoryDir);
      mkdirSync(path.dirname(slugDir), { recursive: true });
      mkdirSync(path.join(outside, "memory"));
      writeFileSync(path.join(outside, "memory", "x.md"), memoryFile("x", PLANTED));
      symlinkSync(outside, slugDir);
      expect(resolveMemoryDir({ configDir: linked.configDir, projectRoot: linked.projectRoot })).toEqual({ kind: "unsafe" });
      expect(await linked.sync.cycle()).toBe("unsafe");
      expect(linked.cloud.memorySync.calls).toBe(0);
    } finally {
      await linked.close();
    }
  });

  it("a config directory the person made a link to is followed once, at the top, and everything below it must be real", async () => {
    const real = tempDir("fxr-memsync-realconfig-");
    const link = path.join(tempDir("fxr-memsync-linkhome-"), "claude");
    symlinkSync(real, link);
    const root = r.projectRoot;
    mkdirSync(path.join(real, "projects", slugOf(root), "memory"), { recursive: true });
    const found = resolveMemoryDir({ configDir: link, projectRoot: root });
    expect(found.kind).toBe("dir");
  });

  it("a project path with dots and other characters becomes the engine's slug", () => {
    expect(slugOf("/srv/work/proj.x")).toBe("-srv-work-proj-x");
  });
});
