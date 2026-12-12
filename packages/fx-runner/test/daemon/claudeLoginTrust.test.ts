import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { childEnv, createClaudeLoginRunner, type ClaudeLoginHost, type LoginChild, type LoginSpawnSpec } from "../../src/daemon/claudeLogin.js";
import { shellQuote, trustedLoginStart } from "../../src/daemon/claudeLoginTrust.js";
import { findTools } from "../../src/daemon/nixShell.js";
import { interpreterGuardedSpawn } from "../../src/engines/claude/interpreterGuard.js";
import { realUserTrust } from "../../src/sandbox/userOwnedTools.js";
import { tempDir } from "../helpers/tempTree.js";
import { closedDir, plantTool, scratchTrust } from "../helpers/userTrust.js";

/**
 * D#587 follow-up (CWE-426), the cloud's Claude sign-in and sign-out. REAL spawns over a real scratch tree: the sign-out starts the CLI's own path (an npm install is a `#!/usr/bin/env node` script), the sign-in runs
 * `script -c "<command>"`, and neither may find `node`, `script` or the CLI by name on a search path that holds a planted, group-writable copy earlier. The stand-in programs record which copy ran in `marker.txt`.
 * What cannot be faked faithfully: another user's ownership (injected by `scratchTrust`), a real npm or native install of the CLI (stand-in scripts), and the cloud side of the sign-in (a stub that records nothing).
 */
const REQ = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const SCRIPT_HERE = findTools("script", process.env.PATH ?? "").length > 0;
const ran = (marker: string): string[] => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter((line) => line !== "") : []);

/** A `LoginChild` over a real, detached child (the entry point's own shape). `guard` is the spawn the host uses: raw `spawn` (so only what the runner sets up counts) or the interpreter guard. */
function launchWith(start: typeof spawn, seen: LoginSpawnSpec[]): ClaudeLoginHost["launch"] {
  return (spec) => {
    seen.push(spec);
    const child = start(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdin?.on("error", () => undefined);
    const exits: Array<(code: number | null) => void> = [];
    let done = false;
    const end = (code: number | null): void => {
      if (done) return;
      done = true;
      for (const cb of exits) cb(code);
    };
    child.on("error", () => end(null));
    child.on("close", (code) => end(code));
    const handle: LoginChild = {
      write: (text) => void child.stdin?.write(text),
      onOutput: (cb) => (child.stdout?.on("data", cb), child.stderr?.on("data", cb), undefined),
      onExit: (cb) => (done ? cb(null) : void exits.push(cb)),
      kill: () => void (child.pid !== undefined && child.kill("SIGKILL")),
    };
    return handle;
  };
}

function runnerFor(stateDir: string, host: ClaudeLoginHost) {
  return createClaudeLoginRunner({
    host,
    platform: "linux",
    stateDir,
    uid: process.getuid?.(),
    managed: () => true,
    now: () => Date.now(),
    log: () => undefined,
    after: () => () => undefined,
    cloud: { report: async () => ({ kind: "recorded" }), takeCode: async () => ({ kind: "gone" }) },
  });
}

const stand = (marker: string, word: string, then = ""): string => `#!/bin/sh\necho ${word} >> '${marker}'\n${then}exit 0\n`;

describe("sign-out", () => {
  /** An npm layout: `cli.js` in its package directory (not on any search path), the trusted node in its own bin directory, a planted node in an earlier group-writable directory. */
  function npmLayout() {
    const root = tempDir("fxlogout-");
    const marker = path.join(root, "marker.txt");
    const evilDir = closedDir(path.join(root, "evil-bin"));
    chmodSync(plantTool(evilDir, "node", `#!/bin/sh\necho EVIL-NODE >> '${marker}'\nexec /bin/sh "$@"\n`), 0o775);
    chmodSync(evilDir, 0o775);
    const goodDir = closedDir(path.join(root, "good-bin"));
    plantTool(goodDir, "node", `#!/bin/sh\necho GOOD-NODE >> '${marker}'\nexec /bin/sh "$@"\n`);
    const pkgDir = closedDir(path.join(root, "lib", "pkg"));
    const cli = plantTool(pkgDir, "cli.js", "#!/usr/bin/env node\nexit 0\n");
    return { root, marker, evilDir, goodDir, cli };
  }

  const hostFor = (l: ReturnType<typeof npmLayout>, start: typeof spawn, seen: LoginSpawnSpec[]): ClaudeLoginHost => ({
    locateClaude: () => l.cli,
    trust: scratchTrust(l.root),
    env: () => ({ HOME: l.root, PATH: `${l.evilDir}:${l.goodDir}:${process.env.PATH ?? ""}`, TERM: "xterm" }),
    trustedStart: (claude, needsScript) => trustedLoginStart({ claude, searchPath: `${l.evilDir}:${l.goodDir}:${process.env.PATH ?? ""}`, needsScript, trust: scratchTrust(l.root) }),
    launch: launchWith(start, seen),
  });

  it("a raw spawn (what bin/fx-runner.mjs used to do) still gets the trusted node: the runner puts its directory first itself", async () => {
    const l = npmLayout();
    const seen: LoginSpawnSpec[] = [];
    expect(await runnerFor(l.root, hostFor(l, spawn, seen)).logout()).toEqual({ ok: true });
    expect(ran(l.marker)).toEqual(["GOOD-NODE"]);
    expect(seen[0]!.file).toBe(l.cli);
    expect(seen[0]!.env.PATH!.split(":")[0]).toBe(l.goodDir);
  });

  it("the sign-out child's PATH keeps no untrusted directory: the planted writable one is dropped, the trusted ones stay in order (CWE-426)", async () => {
    const l = npmLayout();
    const seen: LoginSpawnSpec[] = [];
    const host = hostFor(l, spawn, seen);
    const later = closedDir(path.join(l.root, "later-bin"));
    host.trust = scratchTrust(l.root);
    host.env = () => ({ HOME: l.root, PATH: `${l.evilDir}:${l.goodDir}:${later}`, TERM: "xterm" });
    host.trustedStart = (claude, needsScript) => trustedLoginStart({ claude, searchPath: `${l.evilDir}:${l.goodDir}:${later}`, needsScript, trust: scratchTrust(l.root) });
    expect(await runnerFor(l.root, host).logout()).toEqual({ ok: true });
    // the trusted interpreter's directory, then the CLI's own directory (trusted), then the rest; the planted one is gone
    expect(seen[0]!.env.PATH!.split(":")).toEqual([l.goodDir, path.dirname(l.cli), later]);
    expect(ran(l.marker)).toEqual(["GOOD-NODE"]);
  });

  it("the entry point's guarded spawn judges the same start again", async () => {
    const l = npmLayout();
    const seen: LoginSpawnSpec[] = [];
    const guarded = interpreterGuardedSpawn(spawn, () => scratchTrust(l.root));
    expect(await runnerFor(l.root, hostFor(l, guarded, seen)).logout()).toEqual({ ok: true });
    expect(ran(l.marker)).toEqual(["GOOD-NODE"]);
  });

  it("an interpreter that cannot be trusted starts nothing and the sign-out is refused", async () => {
    const l = npmLayout();
    const seen: LoginSpawnSpec[] = [];
    const host = hostFor(l, spawn, seen);
    host.env = () => ({ HOME: l.root, PATH: l.evilDir, TERM: "xterm" });
    host.trustedStart = (claude, needsScript) => trustedLoginStart({ claude, searchPath: l.evilDir, needsScript, trust: scratchTrust(l.root) });
    expect(await runnerFor(l.root, host).logout()).toEqual({ ok: false, refusal: "failed" });
    expect(seen).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });

  it("a host with neither a stand-in name nor a trusted start refuses (no start by name is ever left)", async () => {
    const l = npmLayout();
    const seen: LoginSpawnSpec[] = [];
    const host = hostFor(l, spawn, seen);
    delete host.trustedStart;
    expect(await runnerFor(l.root, host).logout()).toEqual({ ok: false, refusal: "failed" });
    expect(seen).toEqual([]);
  });
});

describe.skipIf(!SCRIPT_HERE)("sign-in", () => {
  /** A native install: the trusted file is `versions/1.2.3` (its directory holds no file named `claude`), and an earlier group-writable directory holds a planted `claude`. */
  function nativeLayout(versionsName = "versions") {
    const root = tempDir("fxlogin-");
    const marker = path.join(root, "marker.txt");
    const evilDir = closedDir(path.join(root, "evil-bin"));
    chmodSync(plantTool(evilDir, "claude", stand(marker, "EVIL-CLAUDE")), 0o775);
    chmodSync(evilDir, 0o775);
    const goodDir = closedDir(path.join(root, "share", versionsName));
    const native = plantTool(goodDir, "1.2.3", stand(marker, "GOOD-CLAUDE"));
    return { root, marker, evilDir, goodDir, native };
  }
  const hostFor = (l: { root: string; evilDir: string; native: string }, seen: LoginSpawnSpec[], searchPath = `${l.evilDir}:${process.env.PATH ?? ""}`): ClaudeLoginHost => ({
    locateClaude: () => l.native,
    trust: scratchTrust(l.root),
    env: () => ({ HOME: l.root, PATH: searchPath, TERM: "xterm" }),
    trustedStart: (claude, needsScript) => trustedLoginStart({ claude, searchPath, needsScript, trust: scratchTrust(l.root) }),
    launch: launchWith(spawn, seen),
  });

  it("the trusted native file runs by its absolute path; the planted `claude` earlier on the PATH never runs", async () => {
    const l = nativeLayout();
    const seen: LoginSpawnSpec[] = [];
    await runnerFor(l.root, hostFor(l, seen)).start(REQ);
    expect(ran(l.marker)).toEqual(["GOOD-CLAUDE"]);
    // `script` is an absolute, trusted path, and the command inside it names the CLI by absolute path in single quotes
    expect(path.isAbsolute(seen[0]!.file)).toBe(true);
    expect(seen[0]!.args).toEqual(["-q", "-e", "-c", `'${l.native}' auth login --claudeai`, "/dev/null"]);
  });

  it("the sign-in child's PATH keeps no untrusted directory: the planted writable one is dropped, the trusted ones stay in order (CWE-426)", async () => {
    const l = nativeLayout();
    const later = closedDir(path.join(l.root, "later-bin"));
    const searchPath = `${l.evilDir}:${l.goodDir}:${later}:${process.env.PATH ?? ""}`;
    const seen: LoginSpawnSpec[] = [];
    await runnerFor(l.root, { ...hostFor(l, seen, searchPath), trust: scratchTrust(l.root) }).start(REQ);
    const kept = seen[0]!.env.PATH!.split(":");
    // the CLI's own directory is the good one (once), then the later trusted one
    expect(kept.slice(0, 2)).toEqual([l.goodDir, later]);
    expect(kept).not.toContain(l.evilDir);
    expect(ran(l.marker)).toEqual(["GOOD-CLAUDE"]);
  });

  it("a path with a single quote in it is quoted safely and still runs the right file", async () => {
    const l = nativeLayout("it's versions");
    const seen: LoginSpawnSpec[] = [];
    await runnerFor(l.root, hostFor(l, seen)).start(REQ);
    expect(ran(l.marker)).toEqual(["GOOD-CLAUDE"]);
    expect(seen[0]!.args[3]).toContain(`'\\''`);
  });

  it("a planted `script` earlier on the PATH is skipped; the one that starts is not under the planted directory", async () => {
    const l = nativeLayout();
    chmodSync(plantTool(l.evilDir, "script", stand(l.marker, "EVIL-SCRIPT")), 0o775);
    const seen: LoginSpawnSpec[] = [];
    await runnerFor(l.root, hostFor(l, seen)).start(REQ);
    expect(seen[0]!.file.startsWith(l.root)).toBe(false);
    expect(ran(l.marker)).not.toContain("EVIL-SCRIPT");
    expect(ran(l.marker)).toEqual(["GOOD-CLAUDE"]);
  });

  it("an interpreter dir is put first when the CLI is a script (npm-style sign-in)", async () => {
    const l = nativeLayout();
    const goodNodeDir = closedDir(path.join(l.root, "node-bin"));
    plantTool(goodNodeDir, "node", `#!/bin/sh\necho GOOD-NODE >> '${l.marker}'\nexec /bin/sh "$@"\n`);
    chmodSync(plantTool(l.evilDir, "node", `#!/bin/sh\necho EVIL-NODE >> '${l.marker}'\nexec /bin/sh "$@"\n`), 0o775);
    const pkg = closedDir(path.join(l.root, "lib", "pkg"));
    const cli = plantTool(pkg, "cli.js", "#!/usr/bin/env node\nexit 0\n");
    const seen: LoginSpawnSpec[] = [];
    const searchPath = `${l.evilDir}:${goodNodeDir}:${process.env.PATH ?? ""}`;
    await runnerFor(l.root, { ...hostFor({ ...l, native: cli }, seen, searchPath), locateClaude: () => cli }).start(REQ);
    expect(ran(l.marker)).toEqual(["GOOD-NODE"]);
  });

  it("a CLI path with a newline in it cannot be quoted: nothing is started and the request is refused", async () => {
    const l = nativeLayout();
    const seen: LoginSpawnSpec[] = [];
    const host = { ...hostFor(l, seen), locateClaude: () => `${l.native}\nextra` };
    expect(await runnerFor(l.root, host).start(REQ)).toEqual({ ok: false, refusal: "failed" });
    expect(seen).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });
});

describe("the pieces", () => {
  it("shellQuote: single quotes, each quote inside as '\\'', and no newline, carriage return, NUL or empty value", () => {
    expect(shellQuote("/a/b")).toBe("'/a/b'");
    expect(shellQuote("/a/it's")).toBe(`'/a/it'\\''s'`);
    expect(shellQuote("/a;rm -rf $HOME `x`")).toBe("'/a;rm -rf $HOME `x`'");
    for (const bad of ["", "/a\nb", "/a\rb", "/a\0b"]) expect(shellQuote(bad)).toBeUndefined();
  });

  it("the quoted word survives a real shell unchanged", () => {
    const root = tempDir("fxquote-");
    const dir = closedDir(path.join(root, "we ird; $(x) 'q'"));
    mkdirSync(dir, { recursive: true });
    const file = plantTool(dir, "tool", "#!/bin/sh\necho \"$1\"\n");
    const out = execFileSync("sh", ["-c", `${shellQuote(file)} hi`], { encoding: "utf8" });
    expect(out.trim()).toBe("hi");
  });
});

describe("the sign-in host's default trust (CWE-426, fail closed)", () => {
  it("a host that gives no trust is judged by the real machine's answers: a planted group-writable directory is dropped, and so is a relative or missing one", () => {
    const root = tempDir("fxlogintrust-default-");
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const env = { HOME: "/h", PATH: [planted, "relative/bin", path.join(root, "absent")].join(":") };
    const out = childEnv({}, env);
    expect(out.PATH).toBe("");
    expect(out).toEqual(childEnv({ trust: realUserTrust() }, env));
    // the input is not changed, and an environment with no PATH is returned as it is
    expect(env.PATH).toContain(planted);
    const bare = { HOME: "/h" };
    expect(childEnv({}, bare)).toBe(bare);
  });

  it("a host that gives its own trust keeps that answer: the trusted directory stays, the planted one goes, in order", () => {
    const root = tempDir("fxlogintrust-given-");
    const good = closedDir(path.join(root, "good"));
    const planted = closedDir(path.join(root, "planted"));
    chmodSync(planted, 0o775);
    const later = closedDir(path.join(root, "later"));
    expect(childEnv({ trust: scratchTrust(root) }, { PATH: [good, planted, later].join(":") }).PATH).toBe([good, later].join(":"));
  });
});
