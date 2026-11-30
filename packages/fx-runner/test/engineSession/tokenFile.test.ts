import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoTokenResult } from "../../src/daemon/client.js";
import { REPO_TOKEN_FIRST_MS, REPO_TOKEN_MAX_FAILURES, REPO_TOKEN_RETRY_MS, createRepoTokenRefresher } from "../../src/engineSession/repoToken.js";
import { TokenFileRefused, writeTokenFile } from "../../src/engineSession/tokenFile.js";

/**
 * D#845 ON-18b: the standard tier's repository-token file writer, and the ON-18 loop driving it. Everything happens in directories of the test's own, made 0700 as the runner makes them; the token is a synthetic string.
 * `hooks` lets a test look at the file system at the moment of the rename, and fail it.
 */
const hooks = vi.hoisted(() => ({ atRename: undefined as undefined | ((from: string, to: string) => void), forcedSuffix: undefined as undefined | string }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, renameSync: (from: string, to: string) => (hooks.atRename?.(from, to), real.renameSync(from, to)) };
});
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomBytes: (n: number) => (hooks.forcedSuffix === undefined ? real.randomBytes(n) : Buffer.from(hooks.forcedSuffix, "hex")) };
});

const UID = process.getuid?.() as number;
const SECRET = "ghs_synthetic_token_for_the_file_writer_0123456789";
const roots: string[] = [];
let dir: string;
let file: string;

beforeEach(() => {
  hooks.atRename = undefined;
  hooks.forcedSuffix = undefined;
  const root = mkdtempSync(path.join(tmpdir(), "fx-tokfile-"));
  roots.push(root);
  const parent = path.join(root, "fx-engine-session");
  dir = path.join(parent, "fx-engine-77");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  file = path.join(dir, "repo-token");
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const mode = (target: string): number => lstatSync(target).mode & 0o777;
const refused = (fn: () => void): void => expect(fn).toThrow(TokenFileRefused);

describe("the token file writer", () => {
  it("writes the bytes, mode 0600 whatever the umask, and leaves no temporary file", () => {
    const old = process.umask(0);
    try {
      writeTokenFile(file, Buffer.from(SECRET), UID);
    } finally {
      process.umask(old);
    }
    expect(readFileSync(file, "utf8")).toBe(SECRET);
    expect(mode(file)).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["repo-token"]);
  });

  it("an empty write makes an empty 0600 file (the wipe)", () => {
    writeTokenFile(file, Buffer.from(SECRET), UID);
    writeTokenFile(file, Buffer.alloc(0), UID);
    expect(readFileSync(file, "utf8")).toBe("");
    expect(mode(file)).toBe(0o600);
  });

  it("is atomic: until the rename the name holds the old bytes and the temporary file holds ALL the new ones, and a reader after it sees only the new", () => {
    writeTokenFile(file, Buffer.from("old-token"), UID);
    const next = SECRET.repeat(400); // far more than one pipe buffer
    const seen: Array<{ target: string; temp: string; tempMode: number }> = [];
    hooks.atRename = (from, to) => seen.push({ target: readFileSync(to, "utf8"), temp: readFileSync(from, "utf8"), tempMode: mode(from) });
    writeTokenFile(file, Buffer.from(next), UID);
    expect(seen).toEqual([{ target: "old-token", temp: next, tempMode: 0o600 }]);
    expect(readFileSync(file, "utf8")).toBe(next);
  });

  it("a write that fails at the rename keeps the old bytes and removes its temporary file", () => {
    writeTokenFile(file, Buffer.from("old-token"), UID);
    hooks.atRename = () => {
      throw new Error(`disk says ${SECRET}`);
    };
    let message = "";
    try {
      writeTokenFile(file, Buffer.from(SECRET), UID);
    } catch (error) {
      message = `${(error as Error).name} ${(error as Error).message}`;
    }
    expect(message).toBe("TokenFileRefused token_file_refused"); // no cause, no path, no content
    expect(readFileSync(file, "utf8")).toBe("old-token");
    expect(readdirSync(dir)).toEqual(["repo-token"]);
  });

  it("a symlink at the target is refused and what it points at is never written", () => {
    const outside = path.join(path.dirname(path.dirname(dir)), "victim");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, file);
    refused(() => writeTokenFile(file, Buffer.from(SECRET), UID));
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it("a symlink planted at the temporary name is refused (created with O_EXCL and O_NOFOLLOW, never followed) and its target is never written", () => {
    const outside = path.join(path.dirname(path.dirname(dir)), "victim");
    writeFileSync(outside, "untouched");
    hooks.forcedSuffix = "00112233445566ff";
    symlinkSync(outside, path.join(dir, ".repo-token.00112233445566ff"));
    refused(() => writeTokenFile(file, Buffer.from(SECRET), UID));
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(existsSync(file)).toBe(false);
    expect(lstatSync(path.join(dir, ".repo-token.00112233445566ff")).isSymbolicLink()).toBe(true); // not ours: left as found
  });

  it("a target that is a directory is refused", () => {
    mkdirSync(file);
    refused(() => writeTokenFile(file, Buffer.from(SECRET), UID));
  });

  it("a session directory that is a symlink is refused, and so is a parent that is one", () => {
    const real = path.join(path.dirname(path.dirname(dir)), "real");
    mkdirSync(real, { mode: 0o700 });
    const linked = path.join(path.dirname(dir), "fx-engine-78");
    symlinkSync(real, linked);
    refused(() => writeTokenFile(path.join(linked, "repo-token"), Buffer.from(SECRET), UID));
    expect(readdirSync(real)).toEqual([]);
    const parentLink = path.join(path.dirname(path.dirname(dir)), "linked-parent");
    symlinkSync(path.dirname(dir), parentLink);
    refused(() => writeTokenFile(path.join(parentLink, "fx-engine-77", "repo-token"), Buffer.from(SECRET), UID));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a directory that is not the runner's own, or is open to group or others, is refused", () => {
    refused(() => writeTokenFile(file, Buffer.from(SECRET), UID + 1));
    for (const target of [dir, path.dirname(dir)]) {
      const was = mode(target);
      for (const loose of [0o750, 0o705]) {
        chmodSync(target, loose);
        refused(() => writeTokenFile(file, Buffer.from(SECRET), UID));
      }
      chmodSync(target, was);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a directory that is not there is refused with the same word", () => {
    refused(() => writeTokenFile(path.join(dir, "gone", "repo-token"), Buffer.from(SECRET), UID));
  });
});

/** The ON-18 loop with this writer as its put: the same failure rules as the guest tier, and the token is on the redaction list from the moment it is handed out. */
describe("the refresh loop over the token file", () => {
  const answer: RepoTokenResult = { kind: "token", token: SECRET, expiresAt: "2026-11-27T20:00:00.000Z" };
  function loop() {
    const timers: Array<{ ms: number; fn: () => void; live: boolean }> = [];
    const lines: string[] = [];
    const exhausted: number[] = [];
    const refresher = createRepoTokenRefresher({
      client: { engineRepoToken: async () => answer, engineRepoTokenStop: async () => ({ kind: "reported" as const, result: "recorded" as const }) },
      after: (ms, fn) => {
        const timer = { ms, fn, live: true };
        timers.push(timer);
        return () => void (timer.live = false);
      },
      exhausted: (repo) => void exhausted.push(repo),
      log: (line) => void lines.push(line),
    });
    const fire = async (): Promise<void> => {
      const next = timers.filter((t) => t.live).at(-1);
      next?.fn();
      if (next !== undefined) next.live = false;
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { refresher, timers, lines, exhausted, fire };
  }

  it("a good ask lands in the file (0600) and the token is on the redaction list", async () => {
    const l = loop();
    l.refresher.begin(77, "session-1", async (token) => writeTokenFile(file, token, UID));
    expect(l.timers[0]?.ms).toBe(REPO_TOKEN_FIRST_MS);
    await l.fire();
    expect(readFileSync(file, "utf8")).toBe(SECRET);
    expect(mode(file)).toBe(0o600);
    expect(l.refresher.redactValues()).toContain(SECRET);
  });

  it("a file the writer refuses is a failed ask: a minute later, three in a row end the session with the loop over, and nothing logged names the token", async () => {
    const outside = path.join(path.dirname(path.dirname(dir)), "victim");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, file);
    const l = loop();
    l.refresher.begin(77, "session-1", async (token) => writeTokenFile(file, token, UID));
    await l.fire();
    expect(l.timers.at(-1)?.ms).toBe(REPO_TOKEN_RETRY_MS);
    for (let i = 1; i < REPO_TOKEN_MAX_FAILURES; i++) await l.fire();
    expect(l.exhausted).toEqual([77]);
    expect(l.timers.filter((t) => t.live)).toEqual([]);
    expect(l.lines.join("\n")).not.toContain(SECRET);
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(l.refresher.redactValues()).toContain(SECRET); // handed out and refused: still never sent on
  });
});
