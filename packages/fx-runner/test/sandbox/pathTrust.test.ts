/**
 * D#587 follow-up (CWE-426): the one helper that drops untrusted directories from a child's PATH (`withoutUntrustedPathDirs`), over a real scratch tree (real modes, real links; another user's ownership is injected by
 * `scratchTrust`, since a test cannot chown). Used by the GitHub and Claude sign-in children and by the standard-tier supervisor; each site has its own test that it calls this helper.
 */
import { chmodSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withoutUntrustedPathDirs } from "../../src/sandbox/userOwnedTools.js";
import { tempDir } from "../helpers/tempTree.js";
import { closedDir, scratchTrust } from "../helpers/userTrust.js";

const join = (...dirs: string[]): string => dirs.join(":");

describe("withoutUntrustedPathDirs", () => {
  it("a planted group-writable directory is removed, trusted directories stay, and the order is the original one", () => {
    const root = tempDir("fxpathtrust-");
    const a = closedDir(path.join(root, "a"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const b = closedDir(path.join(root, "b"));
    const c = closedDir(path.join(root, "c"));
    const env = { PATH: join(a, planted, b, c), HOME: "/h", TERM: "xterm" };
    expect(withoutUntrustedPathDirs(env, scratchTrust(root))).toEqual({ PATH: join(a, b, c), HOME: "/h", TERM: "xterm" });
    // the input is not changed
    expect(env.PATH).toBe(join(a, planted, b, c));
  });

  it("each reason drops a directory: other-write, another owner, a closed directory under a writable one, a link that sits in a writable directory, a missing directory, a relative entry and an empty entry", () => {
    const root = tempDir("fxpathtrust-");
    const good = closedDir(path.join(root, "good"));
    const world = closedDir(path.join(root, "world"));
    chmodSync(world, 0o757);
    const foreign = closedDir(path.join(root, "foreign"));
    const open = closedDir(path.join(root, "open"));
    const under = closedDir(path.join(open, "under"));
    chmodSync(open, 0o775);
    const links = closedDir(path.join(root, "links"));
    symlinkSync(good, path.join(links, "to-good"));
    chmodSync(links, 0o777);
    const path_ = join(good, world, foreign, under, path.join(links, "to-good"), path.join(root, "absent"), "relative/bin", "", good);
    const out = withoutUntrustedPathDirs({ PATH: path_ }, scratchTrust(root, { [foreign]: 4242 }));
    // the repeated good entry is kept once; the link that sits in a writable directory is dropped
    expect(out.PATH).toBe(good);
  });

  it("a directory that is the login's own and closed stays, and the login's private group may write it", () => {
    const root = tempDir("fxpathtrust-");
    const mine = closedDir(path.join(root, "mine"));
    expect(withoutUntrustedPathDirs({ PATH: mine }, scratchTrust(root)).PATH).toBe(mine);
  });

  it("an environment with no PATH is returned as it is; an all-untrusted PATH becomes empty, never the host's", () => {
    const root = tempDir("fxpathtrust-");
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o777);
    const bare = { HOME: "/h" };
    expect(withoutUntrustedPathDirs(bare, scratchTrust(root))).toBe(bare);
    expect(withoutUntrustedPathDirs({ PATH: planted }, scratchTrust(root)).PATH).toBe("");
  });

  it("the entry point supplies the rule's answers to the sign-in host (a host that leaves it out would keep every directory)", () => {
    const entry = readFileSync(path.join(__dirname, "..", "..", "bin", "fx-runner.mjs"), "utf8");
    expect(entry).toMatch(/ghRefusal:\s*\(\)\s*=>\s*ghTrustRefusal\(/);
    expect(entry).toMatch(/\n\s*trust:\s*realUserTrust\(\),/);
  });
});
