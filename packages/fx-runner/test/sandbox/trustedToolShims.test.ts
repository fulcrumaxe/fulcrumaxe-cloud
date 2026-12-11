/**
 * D#587 (CWE-426), the by-name lookup: Claude Code's shell sandbox starts `bwrap` and `socat` by name from the agent's PATH. These tests build the REAL agent environment (`cleanEnv`) with a copy a login planted early on the
 * host PATH and a trusted copy later, resolve both tools by name over the final PATH the way the CLI does, and assert that the runner's own link directory comes first and leads to the trusted copy; the start-up probe is
 * given that same environment. The link directory's hardening uses real temp directories and no-follow file calls.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { bashSandboxUnusable } from "../../src/engines/claude/bashSandboxProbe.js";
import { cleanEnv } from "../../src/job/cleanEnv.js";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { SHIM_REFUSAL, prepareToolShims, shimDirOf, shimTarget } from "../../src/sandbox/toolShims.js";

type Facts = { uid: number; mode: number };
const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}
function toolDir(): string {
  const dir = tempDir("fxshimtools-");
  for (const name of ["bwrap", "socat"]) {
    writeFileSync(path.join(dir, name), "#!/bin/sh\n");
    chmodSync(path.join(dir, name), 0o755);
  }
  return dir;
}
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
afterEach(() => vi.unstubAllEnvs());

/** What a by-name lookup over `pathValue` finds first, as `execvp` does (the first executable file). */
function firstOnPath(name: string, pathValue: string): string | undefined {
  for (const dir of pathValue.split(":")) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

const planted = toolDir();
const trusted = toolDir();
const loginOwned = (t: string): Facts | undefined => (t === planted || t.startsWith(`${planted}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
const io = trustIo({ testOnlyRealPath: (f) => f, testOnlySkipLinkWalk: true, stat: (t) => loginOwned(t) ?? { uid: 0, mode: t === trusted || t === planted ? 0o040755 : 0o100755 } });
const HOST_PATH = [planted, "/usr/local/sbin", trusted, "/usr/bin"].join(":");

function agentEnv(stateDir: string): { env: Record<string, string>; shim: string } {
  const made = prepareToolShims(stateDir, { bwrap: path.join(trusted, "bwrap"), socat: path.join(trusted, "socat") });
  if (!made.ok) throw new Error("shim not made");
  vi.stubEnv("PATH", HOST_PATH);
  return { env: cleanEnv({ mode: "subscription" }, { extraPathDirs: [trusted], frontPathDirs: [made.dir] }), shim: made.dir };
}

describe("the agent's final PATH reaches the trusted copies by name", () => {
  it("with a planted copy early on the host PATH and the trusted one later, the first bwrap and socat on the agent's PATH are the runner's links to the trusted copies", () => {
    const state = tempDir("fxshimstate-");
    const { env, shim } = agentEnv(state);
    for (const name of ["bwrap", "socat"]) {
      const first = firstOnPath(name, env["PATH"]!);
      expect(first, name).toBe(path.join(shim, name));
      expect(realpathSync(first!), name).toBe(path.join(trusted, name));
    }
    // only the runner's directory moved: every other host entry keeps its place, so the user's toolchain order is unchanged
    expect(env["PATH"]!.split(":").slice(1, 1 + HOST_PATH.split(":").length)).toEqual(HOST_PATH.split(":"));
  });

  it("without the runner's directory in front the planted copy is what a by-name lookup finds (the hole this closes)", () => {
    vi.stubEnv("PATH", HOST_PATH);
    const env = cleanEnv({ mode: "subscription" }, { extraPathDirs: [trusted] });
    expect(firstOnPath("bwrap", env["PATH"]!)).toBe(path.join(planted, "bwrap"));
  });

  it("a relative front entry is refused", () => {
    expect(() => cleanEnv({ mode: "subscription" }, { frontPathDirs: ["relative/dir"] })).toThrow(/frontPathDirs must be absolute/);
  });
});

describe("the start-up probe judges the copy that environment resolves to", () => {
  const settings = { permissions: { deny: [] as string[] } };
  const scratch = path.join(os.tmpdir(), "fxshim-probe-scratch");
  it("with the runner's directory in front it runs the trusted copy; the same environment without it ends the run and starts nothing", async () => {
    const state = tempDir("fxshimstate-");
    const { env, shim } = agentEnv(state);
    const ran: string[] = [];
    const run = async (file: string) => (ran.push(file), { code: 0 });
    expect(await bashSandboxUnusable(settings, "/ws", env, scratch, run, io, [shim])).toBe(false);
    expect(ran).toEqual([path.join(trusted, "bwrap")]);
    ran.length = 0;
    vi.stubEnv("PATH", HOST_PATH);
    const bare = cleanEnv({ mode: "subscription" }, { extraPathDirs: [trusted] });
    expect(await bashSandboxUnusable(settings, "/ws", bare, scratch, run, io, [])).toBe(true);
    expect(ran).toEqual([]);
  });
  it("a link directory that is not closed (or whose link is gone) is not believed: the run ends", async () => {
    const state = tempDir("fxshimstate-");
    const { env, shim } = agentEnv(state);
    chmodSync(shim, 0o755);
    expect(await bashSandboxUnusable(settings, "/ws", env, scratch, async () => ({ code: 0 }), io, [shim])).toBe(true);
  });
});

describe("the runner's link directory", () => {
  const tools = { bwrap: path.join(trusted, "bwrap"), socat: path.join(trusted, "socat") };
  const mode = (p: string) => lstatSync(p).mode & 0o7777;

  it("is 0700, owned by the runner, and holds exactly the two links to the trusted copies", () => {
    const state = tempDir("fxshimstate-");
    const made = prepareToolShims(state, tools);
    expect(made).toEqual({ ok: true, dir: shimDirOf(state) });
    expect(mode(shimDirOf(state))).toBe(0o700);
    expect(readdirSync(shimDirOf(state)).sort()).toEqual(["bwrap", "socat"]);
    expect(readlinkSync(path.join(shimDirOf(state), "bwrap"))).toBe(tools.bwrap);
    expect(shimTarget(shimDirOf(state), "socat")).toBe(tools.socat);
  });

  it("a symlink left at the directory's path is replaced, never followed: the decoy it pointed at is untouched", () => {
    const state = tempDir("fxshimstate-");
    const decoy = tempDir("fxshimdecoy-");
    writeFileSync(path.join(decoy, "bwrap"), "planted");
    symlinkSync(decoy, shimDirOf(state));
    expect(prepareToolShims(state, tools).ok).toBe(true);
    expect(lstatSync(shimDirOf(state)).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(decoy, "bwrap"), "utf8")).toBe("planted");
    expect(readdirSync(decoy)).toEqual(["bwrap"]);
    expect(readlinkSync(path.join(shimDirOf(state), "bwrap"))).toBe(tools.bwrap);
  });

  it("a hostile directory (open to others, holding a planted bwrap, a stray file and a nested directory) is replaced by a closed one with only the two links", () => {
    const state = tempDir("fxshimstate-");
    const dir = shimDirOf(state);
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    writeFileSync(path.join(dir, "bwrap"), "planted");
    writeFileSync(path.join(dir, "stray"), "x");
    mkdirSync(path.join(dir, "socat"));
    expect(shimTarget(dir, "bwrap")).toBeUndefined();
    expect(prepareToolShims(state, tools).ok).toBe(true);
    expect(mode(dir)).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual(["bwrap", "socat"]);
    expect(readlinkSync(path.join(dir, "socat"))).toBe(tools.socat);
  });

  it("a good directory with a stale or planted entry inside is repaired in place", () => {
    const state = tempDir("fxshimstate-");
    expect(prepareToolShims(state, tools).ok).toBe(true);
    const dir = shimDirOf(state);
    rmSync(path.join(dir, "bwrap"));
    writeFileSync(path.join(dir, "bwrap"), "planted");
    writeFileSync(path.join(dir, "extra"), "x");
    expect(prepareToolShims(state, tools).ok).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["bwrap", "socat"]);
    expect(readlinkSync(path.join(dir, "bwrap"))).toBe(tools.bwrap);
  });

  it("a directory that cannot be vouched for as the runner's is the closed refusal with a fixed, path-free sentence; so is a relative target", () => {
    const state = tempDir("fxshimstate-");
    // the directory comes out owned by this user, but the caller expects another owner
    const other = (process.getuid?.() ?? 0) + 1;
    expect(prepareToolShims(state, tools, other)).toEqual({ ok: false, reason: SHIM_REFUSAL });
    expect(SHIM_REFUSAL).not.toContain(state);
    expect(prepareToolShims(state, { bwrap: "bwrap", socat: tools.socat })).toEqual({ ok: false, reason: SHIM_REFUSAL });
    // a state directory other users can write cannot vouch for anything under it
    const open = tempDir("fxshimstate-");
    chmodSync(open, 0o777);
    expect(prepareToolShims(open, tools)).toEqual({ ok: false, reason: SHIM_REFUSAL });
    expect(existsSync(state)).toBe(true);
  });

  it("shimTarget believes only a link inside a closed directory of the runner's", () => {
    const state = tempDir("fxshimstate-");
    expect(prepareToolShims(state, tools).ok).toBe(true);
    const dir = shimDirOf(state);
    expect(shimTarget(dir, "bwrap")).toBe(tools.bwrap);
    expect(shimTarget(dir, "bwrap", (process.getuid?.() ?? 0) + 1)).toBeUndefined();
    rmSync(path.join(dir, "bwrap"));
    writeFileSync(path.join(dir, "bwrap"), "not a link");
    expect(shimTarget(dir, "bwrap")).toBeUndefined();
  });
});

describe("wiring", () => {
  const src = (file: string) => readFileSync(path.join(__dirname, "../../src", file), "utf8");
  it("the daemon puts the link directory in front for every environment it builds, refreshes it with each probe and keeps the gate closed when it cannot be made", () => {
    const run = src("commands/run.ts");
    expect(run).toContain("frontPathDirs: frontDirs");
    expect(run).toContain("sandboxShimDirs(host, searchPath, stateDir)");
    expect(run).toMatch(/shim\.refusal !== undefined\) return \{ ok: false, reason: "probe_failed_other"/);
    expect(src("engines/claude/engine.ts")).toContain("shimDirs: config.envOptions?.frontPathDirs");
    expect(src("job/cleanEnv.ts")).toMatch(/\[\.\.\.front, \.\.\.entries\.filter/);
  });
});
