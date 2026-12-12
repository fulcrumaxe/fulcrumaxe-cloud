import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createGhLoginRunner, ghLaunchPlan, ghRefusedLine, GH_UNTRUSTED_LINE } from "../../src/daemon/ghLogin.js";
import type { ClaudeLoginHost, LoginChild, LoginSpawnSpec } from "../../src/daemon/claudeLogin.js";
import { ghTrustRefusal, locateTrustedGh, trustedGhStart } from "../../src/daemon/ghLoginTrust.js";
import { userOwnedRefusal } from "../../src/sandbox/userOwnedTools.js";
import { tempDir } from "../helpers/tempTree.js";
import { acceptAllTrust, closedDir, plantInterpreterCase, plantTool, scratchTrust } from "../helpers/userTrust.js";

/**
 * D#587 follow-up (CWE-426), the GitHub sign-in. REAL spawns over a real scratch tree: an earlier directory on the search path that its group can write holds a planted `script` and a planted `gh`, a later closed directory
 * holds the trusted ones. Each program records which copy ran in `marker.txt`. The stand-in `script` honours the argument vector of the real one (`-q -e -c COMMAND /dev/null`: it runs COMMAND with `sh -c`); the stand-in `gh`
 * answers `auth token` with exit 1 (nobody signed in) and records any other call.
 * What cannot be faked faithfully: another user's ownership (injected by `scratchTrust`), the real util-linux `script` and the real `gh` (the pty test covers `script`; the real `gh` is never run), and the cloud side (a stub).
 */
const REQ = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ran = (marker: string): string[] => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter((line) => line !== "") : []);

const scriptBody = (marker: string, word: string): string => `#!/bin/sh\necho ${word}-SCRIPT >> '${marker}'\nexec /bin/sh -c "$4"\n`;
const ghBody = (marker: string, word: string): string => `#!/bin/sh\n[ "$1 $2" = "auth token" ] && exit 1\necho ${word}-GH "$1 $2" >> '${marker}'\nexit 0\n`;

interface Layout {
  root: string;
  marker: string;
  evilDir: string;
  goodDir: string;
  searchPath: string;
}

/** `evil-bin` (group-writable, earlier) and `good-bin` (closed, later); which stand-ins each holds is the test's choice. */
function layout(have: { evilScript?: boolean; evilGh?: boolean; goodScript?: boolean; goodGh?: boolean }): Layout {
  const root = tempDir("fxghtrust-");
  const marker = path.join(root, "marker.txt");
  const evilDir = closedDir(path.join(root, "evil-bin"));
  if (have.evilScript === true) plantTool(evilDir, "script", scriptBody(marker, "EVIL"));
  if (have.evilGh === true) plantTool(evilDir, "gh", ghBody(marker, "EVIL"));
  chmodSync(evilDir, 0o775);
  const goodDir = closedDir(path.join(root, "good-bin"));
  if (have.goodScript !== false) plantTool(goodDir, "script", scriptBody(marker, "GOOD"));
  if (have.goodGh !== false) plantTool(goodDir, "gh", ghBody(marker, "GOOD"));
  return { root, marker, evilDir, goodDir, searchPath: `${evilDir}:${goodDir}` };
}

function launchReal(seen: LoginSpawnSpec[]): ClaudeLoginHost["launch"] {
  return (spec) => {
    seen.push(spec);
    const child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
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
      write: () => undefined,
      onOutput: (cb) => (child.stdout?.on("data", cb), child.stderr?.on("data", cb), undefined),
      onExit: (cb) => (done ? cb(null) : void exits.push(cb)),
      kill: () => void (child.pid !== undefined && child.kill("SIGKILL")),
    };
    return handle;
  };
}

/** A host whose trust decisions are the REAL ones (`locateTrustedGh`, `trustedGhStart`) over the scratch tree. */
function hostFor(l: Layout, seen: LoginSpawnSpec[], gh?: string): ClaudeLoginHost {
  const trust = scratchTrust(l.root);
  return {
    locateClaude: () => undefined,
    locateGh: () => gh ?? locateTrustedGh(l.searchPath, trust),
    ghRefusal: () => ghTrustRefusal(l.searchPath, trust),
    trust,
    trustedGhStart: (path_, needsScript) => trustedGhStart({ gh: path_, searchPath: l.searchPath, needsScript, trust }),
    env: () => ({ HOME: l.root, PATH: l.searchPath, TERM: "xterm" }),
    launch: launchReal(seen),
  };
}

function runnerFor(l: Layout, host: ClaudeLoginHost, reports: string[], logs: string[]) {
  return createGhLoginRunner({
    host,
    platform: "linux",
    stateDir: l.root,
    uid: process.getuid?.(),
    managed: () => true,
    log: (line) => void logs.push(line),
    after: () => () => undefined,
    cloud: { report: async (_id, report) => (reports.push(`${report.state}:${"failure_code" in report ? String(report.failure_code) : ""}`), { kind: "recorded" }) },
  });
}

describe("sign-in start", () => {
  it("runs the trusted script and the trusted gh, never the planted copies in the earlier writable directory", async () => {
    const l = layout({ evilScript: true, evilGh: true });
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const runner = runnerFor(l, hostFor(l, seen), reports, []);
    await runner.start(REQ);
    await runner.idle();
    expect(ran(l.marker)).toEqual(["GOOD-SCRIPT", "GOOD-GH auth login"]);
    const login = seen.find((s) => s.args[0] === "-q")!;
    expect(login.file).toBe(path.join(l.goodDir, "script"));
    expect(login.args[3]).toBe(`'${path.join(l.goodDir, "gh")}' auth login --hostname github.com --web --git-protocol https --skip-ssh-key`);
  });

  it("a planted gh alone (no trusted gh anywhere) is not run: it is reported as refused (gh_untrusted), not as not installed, with a path-free log line that says why, and nothing starts", async () => {
    const l = layout({ evilGh: true, goodGh: false });
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const logs: string[] = [];
    const out = await runnerFor(l, hostFor(l, seen), reports, logs).start(REQ);
    expect(out).toEqual({ ok: false, refusal: "failed" });
    expect(reports).toEqual(["failed:gh_untrusted"]);
    expect(logs).toEqual([ghRefusedLine(userOwnedRefusal("gh", "parent"))]);
    expect(logs.join("\n")).not.toContain(l.root);
    expect(seen).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });

  it("a planted script alone is not run: the start is refused with a path-free line and the login is never started", async () => {
    const l = layout({ evilScript: true, goodScript: false });
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const logs: string[] = [];
    const out = await runnerFor(l, hostFor(l, seen), reports, logs).start(REQ);
    expect(out).toEqual({ ok: false, refusal: "failed" });
    expect(reports).toEqual(["failed:start_failed"]);
    expect(logs).toEqual([GH_UNTRUSTED_LINE]);
    expect(logs.join("\n")).not.toContain(l.root);
    expect(seen.filter((s) => s.args[0] === "-q")).toEqual([]); // the account check (the trusted gh) may run, the login never does
    expect(ran(l.marker).filter((line) => line.includes("EVIL") || line.includes("login"))).toEqual([]);
  });

  it("no script at all refuses the same way", async () => {
    const l = layout({ goodScript: false });
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    await runnerFor(l, hostFor(l, seen), reports, []).start(REQ);
    expect(reports).toEqual(["failed:start_failed"]);
    expect(seen.some((s) => s.file.endsWith("script"))).toBe(false);
  });

  it("a host with no trust check at all starts nothing", async () => {
    const l = layout({});
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const { trustedGhStart: _dropped, ...bare } = hostFor(l, seen);
    await runnerFor(l, bare, reports, []).start(REQ);
    expect(seen).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });

  it("a gh path with a single quote and a dollar sign is one shell word: the shell inside script runs exactly that file", async () => {
    const l = layout({ goodGh: false });
    const odd = closedDir(path.join(l.root, "it's $HOME `x`"));
    plantTool(odd, "gh", ghBody(l.marker, "ODD"));
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const host = hostFor(l, seen, path.join(odd, "gh"));
    const trust = scratchTrust(l.root);
    host.trustedGhStart = (gh, needsScript) => trustedGhStart({ gh, searchPath: l.searchPath, needsScript, trust });
    const runner = runnerFor(l, host, reports, []);
    await runner.start(REQ);
    await runner.idle();
    expect(ran(l.marker)).toEqual(["GOOD-SCRIPT", "ODD-GH auth login"]);
  });

  it("a gh path with a newline is refused: nothing is started", async () => {
    const l = layout({ goodGh: false });
    const odd = closedDir(path.join(l.root, "a\nb"));
    plantTool(odd, "gh", ghBody(l.marker, "NL"));
    const seen: LoginSpawnSpec[] = [];
    const reports: string[] = [];
    const host = hostFor(l, seen, path.join(odd, "gh"));
    const trust = scratchTrust(l.root);
    host.trustedGhStart = (gh, needsScript) => trustedGhStart({ gh, searchPath: l.searchPath, needsScript, trust });
    await runnerFor(l, host, reports, []).start(REQ);
    expect(reports).toEqual(["failed:start_failed"]);
    expect(seen.filter((s) => s.args[0] === "-q")).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });

  it("a gh script's interpreter is the trusted one, not a planted node earlier on the path", async () => {
    const root = tempDir("fxghtrust-");
    const c = plantInterpreterCase(root, "gh", "env");
    const goodDir = c.goodDir;
    plantTool(goodDir, "script", scriptBody(c.marker, "GOOD"));
    const l: Layout = { root, marker: c.marker, evilDir: c.evilDir, goodDir, searchPath: c.searchPath };
    const seen: LoginSpawnSpec[] = [];
    const logsOut: string[] = [];
    const host = hostFor(l, seen);
    const out = await runnerFor(l, host, [], logsOut).logout();
    expect(out.ok).toBeDefined();
    expect(ran(c.marker)).toContain("GOOD-NODE");
    expect(ran(c.marker)).not.toContain("EVIL-NODE");
    // the trusted interpreter's directory first, and the planted directory no longer on the PATH at all
    expect(seen[0]!.env["PATH"]).toBe(goodDir);
  });
});

describe("sign-out and the other gh starts", () => {
  it("the sign-out runs the trusted gh, not the planted one", async () => {
    const l = layout({ evilGh: true });
    const seen: LoginSpawnSpec[] = [];
    const out = await runnerFor(l, hostFor(l, seen), [], []).logout();
    expect(out).toEqual({ ok: true });
    expect(ran(l.marker)).toEqual(["GOOD-GH auth logout"]);
    expect(seen[0]!.file).toBe(path.join(l.goodDir, "gh"));
  });

  it("the sign-out with only a planted gh starts nothing", async () => {
    const l = layout({ evilGh: true, goodGh: false });
    const seen: LoginSpawnSpec[] = [];
    const out = await runnerFor(l, hostFor(l, seen), [], []).logout();
    expect(out).toEqual({ ok: false, refusal: "failed" });
    expect(seen).toEqual([]);
    expect(ran(l.marker)).toEqual([]);
  });

  it("a located gh that is then loosened is refused at the moment of the start (the check is made again)", async () => {
    const l = layout({});
    const seen: LoginSpawnSpec[] = [];
    const host = hostFor(l, seen);
    const gh = host.locateGh!()!;
    chmodSync(path.dirname(gh), 0o775);
    host.locateGh = () => gh;
    const logs: string[] = [];
    const out = await runnerFor(l, host, [], logs).logout();
    expect(out).toEqual({ ok: false, refusal: "failed" });
    expect(seen).toEqual([]);
    expect(logs).toEqual([GH_UNTRUSTED_LINE]);
  });
});

describe("the trust functions", () => {
  it("locateTrustedGh skips a group-writable copy earlier on the path and takes the trusted later one", () => {
    const l = layout({ evilGh: true });
    expect(locateTrustedGh(l.searchPath, scratchTrust(l.root))).toBe(path.join(l.goodDir, "gh"));
  });

  it("locateTrustedGh answers undefined when every copy is untrusted or none exists", () => {
    const l = layout({ evilGh: true, goodGh: false });
    expect(locateTrustedGh(l.searchPath, scratchTrust(l.root))).toBeUndefined();
    expect(locateTrustedGh("", scratchTrust(l.root))).toBeUndefined();
  });

  it("trustedGhStart judges gh itself (a path handed to it that others can write is refused) and picks the trusted script", () => {
    const l = layout({ evilGh: true, evilScript: true });
    const trust = scratchTrust(l.root);
    expect(trustedGhStart({ gh: path.join(l.evilDir, "gh"), searchPath: l.searchPath, needsScript: false, trust })).toEqual({ ok: false });
    expect(trustedGhStart({ gh: path.join(l.goodDir, "gh"), searchPath: l.searchPath, needsScript: true, trust })).toEqual({ ok: true, script: path.join(l.goodDir, "script"), frontDirs: [] });
    expect(trustedGhStart({ gh: path.join(l.goodDir, "gh"), searchPath: l.evilDir, needsScript: true, trust })).toEqual({ ok: false });
  });

  it("ghLaunchPlan refuses a gh path that cannot be quoted (newline, carriage return, NUL, empty) for the sign-in only", () => {
    const stub = (_gh: string): Pick<ClaudeLoginHost, "env" | "trustedGhStart"> => ({ env: () => ({ PATH: "/x" }), trustedGhStart: () => ({ ok: true, script: "/s/script", frontDirs: [] }) });
    for (const bad of ["/a\nb/gh", "/a\rb/gh", "/a\0b/gh", ""]) {
      expect(ghLaunchPlan(stub(bad), bad, true)).toBeUndefined();
      expect(ghLaunchPlan(stub(bad), bad, false)).toBeDefined();
    }
    const plan = ghLaunchPlan(stub("/it's $x/gh"), "/it's $x/gh", true)!;
    expect(plan.ghWord).toBe(`'/it'\\''s $x/gh'`);
    expect(plan.file).toBe("/s/script");
  });

  it("only trusted directories are put in front of the PATH", () => {
    const host: Pick<ClaudeLoginHost, "env" | "trustedGhStart" | "trust"> = { trust: acceptAllTrust(), env: () => ({ PATH: "/evil:/usr/bin" }), trustedGhStart: () => ({ ok: true, script: undefined, frontDirs: ["/trusted-node"] }) };
    const plan = ghLaunchPlan(host, "/opt/gh/bin/gh", false)!;
    expect(plan.env["PATH"]!.split(":").slice(0, 2)).toEqual(["/trusted-node", "/opt/gh/bin"]);
  });
});

describe("a gh that is missing is told apart from one that was refused", () => {
  it("no gh anywhere on the search path: no refusal, so the sign-in reports gh_missing and logs nothing", async () => {
    const l = layout({ goodGh: false });
    expect(ghTrustRefusal(l.searchPath, scratchTrust(l.root))).toBeUndefined();
    const reports: string[] = [];
    const logs: string[] = [];
    await runnerFor(l, hostFor(l, []), reports, logs).start(REQ);
    expect(reports).toEqual(["failed:gh_missing"]);
    expect(logs).toEqual([]);
  });

  it("a trusted gh later on the path: no refusal at all (the planted copy is skipped, not reported)", () => {
    const l = layout({ evilGh: true });
    expect(ghTrustRefusal(l.searchPath, scratchTrust(l.root))).toBeUndefined();
  });

  it("the refusal sentence names the tool and the check and never a path", () => {
    const l = layout({ evilGh: true, goodGh: false });
    const sentence = ghTrustRefusal(l.searchPath, scratchTrust(l.root))!;
    expect(sentence).toBe(userOwnedRefusal("gh", "parent"));
    expect(sentence).not.toMatch(/\//);
    expect(ghRefusedLine(sentence)).not.toMatch(/\//);
  });
});

describe("the child's PATH keeps no untrusted directory (CWE-426)", () => {
  it("the gh sign-in's child gets the trusted directories only: the planted writable directory is gone, the order of the rest is kept", async () => {
    const l = layout({ evilScript: true, evilGh: true });
    const seen: LoginSpawnSpec[] = [];
    const host = hostFor(l, seen);
    const later = closedDir(path.join(l.root, "later-bin"));
    host.env = () => ({ HOME: l.root, PATH: `${l.evilDir}:${l.goodDir}:${later}`, TERM: "xterm" });
    const runner = runnerFor(l, host, [], []);
    await runner.start(REQ);
    await runner.idle();
    const login = seen.find((s) => s.args[0] === "-q")!;
    expect(login.env["PATH"]!.split(":")).toEqual([l.goodDir, later]);
  });

  it("a gh that only reads (the token read, the sign-out) gets the same filtered PATH", () => {
    const l = layout({ evilGh: true });
    const host = hostFor(l, []);
    const later = closedDir(path.join(l.root, "later-bin"));
    host.env = () => ({ HOME: l.root, PATH: `${l.evilDir}:${later}`, TERM: "xterm" });
    const plan = ghLaunchPlan(host, path.join(l.goodDir, "gh"), false)!;
    expect(plan.env["PATH"]!.split(":")).toEqual([l.goodDir, later]);
  });
});
