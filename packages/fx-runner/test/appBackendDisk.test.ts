import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DISK_POLL_MS, diskUsage, mountDeviceText, unlinkedUsage } from "../src/daemon/appBackendMonitors.js";
import { isHealthyReply, probeHealth } from "../src/daemon/appBackendSpawn.js";
import { selfUnmappingElf } from "./helpers/diskElf.js";
import { randomBytes } from "node:crypto";

/** Forge FA-13e: the disk accounting the walk cannot do (unlinked open files, FU-637), the race-free walk (CWE-367), and the app-level health probe (FU-638). */
const MIB = 1024 * 1024;
/** The per-file cap handed to the unlinked pass (what a mapped file the runner cannot size counts as). */
const CAP = 8 * MIB;
const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxdisk-"));
  dirs.push(dir);
  return dir;
};
const filled = (file: string, mib: number): number => {
  const fd = openSync(file, "w");
  for (let i = 0; i < mib; i++) writeSync(fd, Buffer.alloc(MIB, 7));
  return fd;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the disk poll interval", () => {
  it("is 10 seconds", () => expect(DISK_POLL_MS).toBe(10_000));
});

describe("files that are open but no longer linked (FU-637)", () => {
  it("counts the blocks of an unlinked file this process holds, once however many descriptors name it, and not a linked one", async () => {
    const data = scratch();
    const keep = filled(path.join(data, "linked"), 1);
    const hidden = filled(path.join(data, "hidden"), 3);
    const twin = openSync(path.join(data, "hidden"), "r");
    unlinkSync(path.join(data, "hidden"));
    try {
      const seen = await unlinkedUsage([process.pid], data, CAP);
      expect(seen.blind).toBe(false);
      expect(seen.bytes).toBeGreaterThanOrEqual(3 * MIB);
      expect(seen.bytes).toBeLessThan(4 * MIB);
      expect((await diskUsage(data)).bytes).toBeLessThan(2 * MIB);
    } finally {
      for (const fd of [keep, hidden, twin]) closeSync(fd);
    }
    expect((await unlinkedUsage([process.pid], data, CAP)).bytes).toBeLessThan(MIB);
  });
  it("leaves out an unlinked file on another device, a process that is gone, and a data directory that is gone", async () => {
    const data = scratch();
    expect(await unlinkedUsage([2_147_483_000], data, CAP)).toEqual({ bytes: 0, blind: false });
    expect(await unlinkedUsage([process.pid], path.join(data, "missing"), CAP)).toEqual({ bytes: 0, blind: false });
    // /dev/shm is a different device from the data directory's when that is on a disk; skip the comparison where they share one.
    const shm = "/dev/shm";
    if (existsSync(shm) && statSync(shm).dev !== statSync(data).dev) {
      const file = path.join(shm, `fxdisk-${process.pid}-${Date.now()}`);
      const fd = filled(file, 2);
      unlinkSync(file);
      try {
        expect((await unlinkedUsage([process.pid], data, CAP)).bytes).toBeLessThan(MIB);
      } finally {
        closeSync(fd);
      }
    }
  });
});

describe("the walk reads each directory through the descriptor it opened (CWE-367)", () => {
  it("never counts blocks outside the data directory when a directory is swapped for a link between the check and the open", async () => {
    const root = scratch();
    const data = path.join(root, "data");
    const outside = path.join(root, "fake-runner-state");
    mkdirSync(path.join(data, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret"), Buffer.alloc(2 * MIB, 1));
    writeFileSync(path.join(data, "sub", "small"), "x");
    let swaps = 0;
    const seen = await diskUsage(data, undefined, {
      beforeOpen: (shown) => {
        if (shown !== path.join(data, "sub")) return;
        swaps++;
        renameSync(shown, `${shown}.moved`);
        symlinkSync(outside, shown);
      },
    });
    expect(swaps).toBe(1);
    expect(seen.bytes).toBeLessThan(MIB);
    // The scan runs frozen, so a directory that was swapped is not a race: it is a tree that cannot be counted, which is over the limit.
    expect(seen.capped).toBe(true);
  });
  it("never counts blocks outside the data directory when the swap lands after the open and before the read", async () => {
    const root = scratch();
    const data = path.join(root, "data");
    const outside = path.join(root, "fake-runner-state");
    mkdirSync(path.join(data, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret"), Buffer.alloc(2 * MIB, 1));
    writeFileSync(path.join(data, "sub", "small"), "x");
    let swaps = 0;
    const seen = await diskUsage(data, undefined, {
      afterOpen: (shown) => {
        if (shown !== path.join(data, "sub")) return;
        swaps++;
        renameSync(shown, `${shown}.moved`);
        symlinkSync(outside, shown);
      },
    });
    expect(swaps).toBe(1);
    expect(seen.bytes).toBeLessThan(MIB);
    expect(seen.entries).toBe(2);
  });
  it("also holds when the swap puts a different real directory there, and when a directory is replaced by a file", async () => {
    const root = scratch();
    const data = path.join(root, "data");
    const other = path.join(root, "other");
    mkdirSync(path.join(data, "a"), { recursive: true });
    mkdirSync(path.join(data, "b"));
    mkdirSync(other);
    writeFileSync(path.join(other, "big"), Buffer.alloc(2 * MIB, 1));
    const seen = await diskUsage(data, undefined, {
      beforeOpen: (shown) => {
        if (shown === path.join(data, "a")) {
          renameSync(shown, `${shown}.moved`);
          renameSync(other, shown);
        }
        if (shown === path.join(data, "b")) {
          rmSync(shown, { recursive: true });
          writeFileSync(shown, "not a directory");
        }
      },
    });
    expect(seen.bytes).toBeLessThan(MIB);
  });
  it("still counts every real file of a nested tree, and stops at a tree deeper than it will hold open", async () => {
    const data = scratch();
    mkdirSync(path.join(data, "x", "y"), { recursive: true });
    writeFileSync(path.join(data, "x", "y", "f"), Buffer.alloc(MIB, 1));
    writeFileSync(path.join(data, "g"), Buffer.alloc(MIB, 1));
    const seen = await diskUsage(data);
    expect(seen.bytes).toBeGreaterThanOrEqual(2 * MIB);
    expect(seen.entries).toBe(4);
    const deep = path.join(data, ...Array.from({ length: 1100 }, () => "d"));
    mkdirSync(deep, { recursive: true });
    expect((await diskUsage(data)).capped).toBe(true);
    rmSync(path.join(data, "d"), { recursive: true });
    mkdirSync(path.join(data, ...Array.from({ length: 900 }, () => "d")), { recursive: true });
    const chain = await diskUsage(data);
    expect(chain.capped).toBe(false);
    expect(chain.entries).toBe(904);
  });
});

describe("a tree the walk cannot read counts as over the limit (the security recheck)", () => {
  const notRoot = process.getuid?.() !== 0;
  const three = (dir: string): void => {
    for (let i = 0; i < 3; i++) writeFileSync(path.join(dir, `f${i}`), Buffer.alloc(3 * MIB, 5));
  };
  const unlock = (...dirs: string[]): void => dirs.forEach((d) => chmodSync(d, 0o700));
  it.skipIf(!notRoot).each([["000"], ["400"], ["100"]])("a directory the app chmods to %s holding 9 MiB is capped, not skipped", async (mode) => {
    const data = scratch();
    const hidden = path.join(data, "h");
    mkdirSync(hidden);
    three(hidden);
    expect((await diskUsage(data)).bytes).toBeGreaterThanOrEqual(9 * MIB);
    chmodSync(hidden, parseInt(mode, 8));
    try {
      expect((await diskUsage(data)).capped).toBe(true);
    } finally {
      unlock(hidden);
    }
    expect((await diskUsage(data)).capped).toBe(false);
  });
  it.skipIf(!notRoot)("the data directory itself chmodded to 000 is capped", async () => {
    const data = scratch();
    three(data);
    chmodSync(data, 0);
    try {
      expect((await diskUsage(data)).capped).toBe(true);
    } finally {
      unlock(data);
    }
  });
  it.skipIf(!notRoot)("a directory that cannot be searched (mode 600) under a readable one is capped", async () => {
    const data = scratch();
    mkdirSync(path.join(data, "h", "inner"), { recursive: true });
    three(path.join(data, "h", "inner"));
    chmodSync(path.join(data, "h"), 0o600);
    try {
      expect((await diskUsage(data)).capped).toBe(true);
    } finally {
      unlock(path.join(data, "h"));
    }
  });
  it("a name that is not there is the one refusal that adds nothing: a missing data directory, and a directory removed after it was listed", async () => {
    const data = scratch();
    expect(await diskUsage(path.join(data, "missing"))).toEqual({ bytes: 0, entries: 0, capped: false });
    mkdirSync(path.join(data, "gone"));
    const seen = await diskUsage(data, undefined, { beforeOpen: (shown) => (shown === path.join(data, "gone") ? rmSync(shown, { recursive: true }) : undefined) });
    expect(seen.capped).toBe(false);
  });
});

describe("the data directory's device comes from the mount table", () => {
  const table = [
    "22 1 8:1 / / rw - ext4 /dev/sda1 rw",
    "30 22 0:25 / /data rw - btrfs /dev/sdb rw,subvolid=5",
    "31 30 0:26 /sub /data/with\\040space rw - btrfs /dev/sdb rw,subvolid=257",
    "32 22 259:3 / /datastore rw - xfs /dev/nvme0n1p3 rw",
  ].join("\n");
  it("takes the line with the longest mount point that covers the directory, at a path boundary, and prints it the way maps does", () => {
    expect(mountDeviceText(table, "/home/me")).toBe("08:01");
    expect(mountDeviceText(table, "/data")).toBe("00:19");
    expect(mountDeviceText(table, "/data/app/1/data")).toBe("00:19");
    expect(mountDeviceText(table, "/data/with space/x")).toBe("00:1a");
    expect(mountDeviceText(table, "/datastore/x")).toBe("103:03");
    expect(mountDeviceText(table, "/dat")).toBe("08:01");
  });
  it("takes the last of two mounts on one mount point (the one in force), and has no answer without a covering line", () => {
    expect(mountDeviceText("1 0 8:1 / /x rw - ext4 a rw\n2 1 8:2 / /x rw - ext4 b rw", "/x/y")).toBe("08:02");
    expect(mountDeviceText("1 0 8:1 / /x rw - ext4 a rw", "/y")).toBeUndefined();
    expect(mountDeviceText("", "/y")).toBeUndefined();
  });
  it("is blind, not clear, when the table does not name the data directory", async () => {
    const data = scratch();
    expect(await unlinkedUsage([process.pid], data, CAP, { mountinfo: "1 0 8:1 / /elsewhere rw - ext4 a rw" })).toEqual({ bytes: 0, blind: true });
  });
});

describe("files the descriptor tables do not show: a mapping with no descriptor, and a deleted executable", () => {
  const python = spawnSync("python3", ["--version"]).status === 0;
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });
  const MAPPER_PY = [
    "import os, sys, ctypes, time",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "libc.mmap.restype = ctypes.c_void_p",
    "libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long]",
    "p = sys.argv[1] + '/mapped'",
    "fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)",
    "os.unlink(p)",
    "os.ftruncate(fd, 1 << 20)",
    "libc.mmap(None, 1 << 20, 1, 1, fd, 0)",
    "os.close(fd)",
    "print('ready', flush=True)",
    "time.sleep(120)",
  ].join("\n");
  const ready = (child: ChildProcess): Promise<void> => new Promise((resolve, reject) => {
    child.stdout?.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", () => reject(new Error("the child ended before it was ready")));
  });
  /** The `major:minor` text (decimal) of the device `maps` prints for the child's deleted mapping. */
  const mapsDevice = (pid: number): { hex: string; decimal: string } => {
    const line = readFileSync(`/proc/${pid}/maps`, "utf8").split("\n").find((l) => l.endsWith("(deleted)") && l.includes("mapped")) as string;
    const hex = line.split(/\s+/)[3] as string;
    const [major, minor] = hex.split(":").map((part) => parseInt(part, 16)) as [number, number];
    return { hex, decimal: `${major}:${minor}` };
  };
  it.skipIf(!python)("counts a deleted file that is only mapped (no descriptor holds it) at the per-file cap, when the mount table names the device maps prints, and not when it names another", async () => {
    const data = scratch();
    const child = spawn("python3", ["-I", "-c", MAPPER_PY, data], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    await ready(child);
    const pid = child.pid as number;
    const device = mapsDevice(pid);
    const mountAs = (decimal: string): string => `1 0 ${decimal} / ${realpathSync(data)} rw - ext4 x rw`;
    expect(await unlinkedUsage([pid], data, CAP, { mountinfo: mountAs(device.decimal) })).toEqual({ bytes: CAP, blind: false });
    expect(await unlinkedUsage([pid], data, CAP, { mountinfo: mountAs("7:7") })).toEqual({ bytes: 0, blind: false });
  });
  it.skipIf(os.arch() !== "x64")("counts the blocks of a deleted file that is only a running process's executable (it unmapped its own image: no table and no maps line names the file)", async () => {
    const data = scratch();
    const copy = path.join(data, "prog");
    writeFileSync(copy, selfUnmappingElf(2 * MIB, randomBytes), { mode: 0o755 });
    const child = spawn(copy, [], { stdio: "ignore" });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 500));
    unlinkSync(copy);
    expect(readFileSync(`/proc/${child.pid}/maps`, "utf8")).not.toContain("prog");
    const seen = await unlinkedUsage([child.pid as number], data, CAP);
    expect(seen.blind).toBe(false);
    expect(seen.bytes).toBeGreaterThanOrEqual(2 * MIB);
    expect(seen.bytes).toBeLessThan(3 * MIB);
  });
  it("counts nothing for a process whose executable is a linked file, or that is gone", async () => {
    const data = scratch();
    expect(await unlinkedUsage([process.pid], data, CAP)).toEqual({ bytes: 0, blind: false });
    expect(await unlinkedUsage([2_147_483_000], data, CAP)).toEqual({ bytes: 0, blind: false });
  });
});

// On a btrfs mount (the burst box mounts a loop file; FX_BTRFS_DATA_ROOT names a directory on it the runner's user may write) a subvolume has its own st_dev and maps prints the superblock's.
const BTRFS_ROOT = process.env["FX_BTRFS_DATA_ROOT"];
describe.skipIf(BTRFS_ROOT === undefined)("on btrfs", () => {
  const onBtrfs = (): string => {
    const dir = mkdtempSync(path.join(BTRFS_ROOT as string, "u-"));
    dirs.push(dir);
    return dir;
  };
  const subvolume = (where: string): void => void execFileSync("btrfs", ["subvolume", "create", where], { stdio: "ignore" });
  it("walks into a subvolume (its own device): 9 MiB inside it is counted, and so is a directory below that", async () => {
    const data = onBtrfs();
    subvolume(path.join(data, "sv"));
    expect(statSync(path.join(data, "sv")).dev).not.toBe(statSync(data).dev);
    mkdirSync(path.join(data, "sv", "below"));
    for (let i = 0; i < 3; i++) writeFileSync(path.join(data, "sv", "below", `f${i}`), Buffer.alloc(3 * MIB, 5));
    const seen = await diskUsage(data);
    expect(seen.bytes).toBeGreaterThanOrEqual(9 * MIB);
    expect(seen.capped).toBe(false);
  });
  it("counts an unlinked file held open inside a subvolume (a different st_dev from the data directory's)", async () => {
    const data = onBtrfs();
    subvolume(path.join(data, "sv2"));
    const fd = filled(path.join(data, "sv2", "hidden"), 3);
    unlinkSync(path.join(data, "sv2", "hidden"));
    try {
      const seen = await unlinkedUsage([process.pid], data, CAP);
      expect(seen.blind).toBe(false);
      expect(seen.bytes).toBeGreaterThanOrEqual(3 * MIB);
      expect(seen.bytes).toBeLessThan(4 * MIB);
    } finally {
      closeSync(fd);
    }
  });
  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)("matches a mapping on the superblock's device from the mount table, though stat says another", async () => {
    const data = onBtrfs();
    subvolume(path.join(data, "sv"));
    const child = spawn("python3", ["-I", "-c", ["import os, sys, ctypes, time", "libc = ctypes.CDLL(None, use_errno=True)", "libc.mmap.restype = ctypes.c_void_p", "libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long]", "p = sys.argv[1] + '/sv/mapped'", "fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)", "os.unlink(p)", "os.ftruncate(fd, 1 << 20)", "libc.mmap(None, 1 << 20, 1, 1, fd, 0)", "os.close(fd)", "print('ready', flush=True)", "time.sleep(120)"].join("\n"), data], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve, reject) => (child.stdout?.once("data", () => resolve()), child.once("error", reject)));
      expect((await unlinkedUsage([child.pid as number], data, CAP)).bytes).toBe(CAP);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("the health reply (FU-638)", () => {
  it("accepts only a complete HTTP/1.x status line in the 2xx range", () => {
    for (const ok of ["HTTP/1.1 200 OK\r\nx: y\r\n\r\n", "HTTP/1.0 204 No Content\r\n", "HTTP/1.1 299\r\n"]) expect(isHealthyReply(ok), ok).toBe(true);
    for (const bad of ["pong\n", "", "HTTP/1.1 200 OK", "HTTP/1.1 301 Moved\r\n", "HTTP/1.1 404 Not Found\r\n", "HTTP/1.1 500 x\r\n", "HTTP/2 200\r\n", "HTTP/1.1 2000 x\r\n", "xHTTP/1.1 200 OK\r\n", " HTTP/1.1 200 OK\r\n"]) expect(isHealthyReply(bad), bad).toBe(false);
  });

  const serve = async (reply: ((request: string, write: (text: string) => void, end: () => void) => void) | undefined): Promise<{ socket: string; requests: string[]; close(): void }> => {
    const dir = scratch();
    const socket = path.join(dir, "s.sock");
    const requests: string[] = [];
    const server = createServer((conn) => {
      conn.on("error", () => undefined);
      let seen = "";
      conn.on("data", (chunk) => {
        seen += chunk.toString("latin1");
        if (seen.includes("\r\n\r\n") && reply !== undefined) {
          requests.push(seen);
          reply(seen, (text) => conn.write(text), () => conn.end());
          seen = "";
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return { socket, requests, close: () => void server.close() };
  };

  it("asks for the health path with no credential and takes a 2xx as healthy", async () => {
    const app = await serve((_r, write, end) => (write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"), end()));
    try {
      expect(await probeHealth(app.socket, path.dirname(app.socket))).toBe(true);
      expect(app.requests[0]).toMatch(/^GET \/\.well-known\/fx-health HTTP\/1\.1\r\n/);
      expect(app.requests[0]?.toLowerCase()).not.toContain("authorization");
    } finally {
      app.close();
    }
  });
  it("is not healthy for a non-2xx answer, a reply that is not HTTP, or an app that closes without answering", async () => {
    for (const text of ["HTTP/1.1 503 Service Unavailable\r\n\r\n", "pong\n", "HTTP/1.1 404 Not Found\r\n\r\n"]) {
      const app = await serve((_r, write, end) => (write(text), end()));
      try {
        expect(await probeHealth(app.socket, path.dirname(app.socket)), text).toBe(false);
      } finally {
        app.close();
      }
    }
    const silent = await serve((_r, _w, end) => end());
    try {
      expect(await probeHealth(silent.socket, path.dirname(silent.socket))).toBe(false);
    } finally {
      silent.close();
    }
  });
  it("is not healthy for a socket that accepts the connection and never answers, and gives up at the timeout", async () => {
    const app = await serve(undefined);
    try {
      const began = Date.now();
      expect(await probeHealth(app.socket, path.dirname(app.socket), 300)).toBe(false);
      expect(Date.now() - began).toBeLessThan(3_000);
    } finally {
      app.close();
    }
  });
  it("reads at most 4 KiB of a reply that never ends its first line", async () => {
    const app = await serve((_r, write) => write("x".repeat(64 * 1024)));
    try {
      expect(await probeHealth(app.socket, path.dirname(app.socket), 2_000)).toBe(false);
    } finally {
      app.close();
    }
  });
  it("is not healthy for a path nothing listens on", async () => {
    const empty = scratch();
    expect(await probeHealth(path.join(empty, "none.sock"), empty)).toBe(false);
  });
});
