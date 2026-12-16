import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { inRunnerJob, nixStoreUnusable, ownGroupIsInit, rootOwnedFilesHidden, socketsRefusedHere, unixSocketsEperm, unixSocketsRefused } from "./needsHostSockets.js";
import { SANDBOX_NIXSTORE_TESTS, SANDBOX_NOROOT_FILES, SANDBOX_NOROOT_TESTS, SANDBOX_PIDNS_TESTS, SANDBOX_SOCKET_FILES, SANDBOX_SOCKET_TESTS } from "./sandboxSocketFiles.js";
import { tmpRoot } from "./tmpRoot.js";

describe("the test helpers for a runner job's sandbox", () => {
  it("a test that needs host sockets skips on the job-env marker FX_RUNNER_JOB=1, and on nothing else", () => {
    expect(inRunnerJob({ FX_RUNNER_JOB: "1" })).toBe(true);
    for (const env of [{}, { FX_RUNNER_JOB: "" }, { FX_RUNNER_JOB: "0" }, { FX_RUNNER_JOB_SIGNER_ID: "1" }]) expect(inRunnerJob(env)).toBe(false);
  });

  it("the Unix-socket suite skips only with a sandbox marker (check or agent job) and a socket that really cannot be made", () => {
    const refused = () => true;
    const allowed = () => false;
    for (const env of [{ FX_RUNNER_CHECK: "1" }, { FX_RUNNER_JOB: "1" }, { FX_RUNNER_CHECK: "1", FX_RUNNER_JOB: "1" }]) {
      expect(unixSocketsRefused(env, refused)).toBe(true);
      expect(unixSocketsRefused(env, allowed)).toBe(false);
    }
    for (const env of [{}, { FX_RUNNER_JOB: "0" }, { FX_RUNNER_CHECK: "" }]) expect(unixSocketsRefused(env, refused)).toBe(false);
    let probed = false;
    unixSocketsRefused({}, () => ((probed = true), true));
    expect(probed).toBe(false);
  });

  it("scratch directories go under the process's own temp directory when that is below /tmp, and under /tmp otherwise", () => {
    const saved = process.env.TMPDIR;
    try {
      process.env.TMPDIR = "/tmp/claude/";
      expect(tmpRoot()).toBe("/tmp/claude");
      process.env.TMPDIR = "/var/folders/ab/T";
      expect(tmpRoot()).toBe("/tmp");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it("every file in the sandbox-socket list exists, once, and the list is how the runner skips it", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    // a file can have tests in more than one per-test group (each group is a different reason), but never twice in one
    const perGroup = [SANDBOX_SOCKET_TESTS, SANDBOX_NOROOT_TESTS, SANDBOX_PIDNS_TESTS, SANDBOX_NIXSTORE_TESTS].flatMap((g) => Object.values(g).flat());
    expect(new Set(perGroup).size, "a listed test name is in one group only").toBe(perGroup.length);
    const whole = [...SANDBOX_SOCKET_FILES, ...SANDBOX_NOROOT_FILES];
    expect(new Set(whole).size, "a file is listed whole once").toBe(whole.length);
    expect(new Set(SANDBOX_SOCKET_FILES).size).toBe(SANDBOX_SOCKET_FILES.length);
    for (const file of SANDBOX_SOCKET_FILES) expect(SANDBOX_SOCKET_TESTS[file], `${file} is listed whole and by test`).toBeUndefined();
    for (const file of [...SANDBOX_SOCKET_FILES, ...Object.keys(SANDBOX_SOCKET_TESTS), ...SANDBOX_NOROOT_FILES, ...Object.keys(SANDBOX_NOROOT_TESTS), ...Object.keys(SANDBOX_PIDNS_TESTS), ...Object.keys(SANDBOX_NIXSTORE_TESTS)]) expect(existsSync(path.join(root, file)), file).toBe(true);
  });

  it("every test title in the sandbox lists still appears in its file, so a renamed or removed test cannot drop out of the skip list unseen", () => {
    // Static, so it runs on every host and not only where a probe is true. Each " > " segment (suite names and the test name) must match a string literal in the listed file or in a
    // file it imports from its own directory tree; a literal with a template part (`${x}`, `%s`) matches any text there.
    const root = path.resolve(import.meta.dirname, "../..");
    const literals = (source: string): RegExp[] =>
      [...source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])+)\1/g)]
        .map((m) => m[2] as string)
        .filter((text) => text.replace(/\$\{[^}]*\}|%[sdpj]/g, "").trim().length >= 8)
        .map((text) => new RegExp(`^${text.split(/(\$\{[^}]*\}|%[sdpj])/).map((part, k) => (k % 2 === 1 ? ".+" : part.replace(/\\(.)/g, "$1").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`));
    const sourcesOf = (file: string): string[] => {
      const text = readFileSync(path.join(root, file), "utf8");
      const imported = [...text.matchAll(/from "(\.[^"]+)\.js"/g)].map((m) => path.join(path.dirname(file), m[1] as string));
      return [text, ...imported.flatMap((base) => [".ts", ".tsx"].map((ext) => path.join(root, base + ext)).filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8")))];
    };
    const missing: string[] = [];
    for (const group of [SANDBOX_SOCKET_TESTS, SANDBOX_NOROOT_TESTS, SANDBOX_PIDNS_TESTS, SANDBOX_NIXSTORE_TESTS]) {
      for (const [file, names] of Object.entries(group)) {
        const patterns = sourcesOf(file).flatMap(literals);
        for (const name of names) for (const segment of name.split(" > ")) if (!patterns.some((re) => re.test(segment))) missing.push(`${file}: ${segment}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("the probe answers by a real listen: it says refused exactly where this process's own Unix listen gets EPERM", async () => {
    const own = await new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "EPERM"));
      server.listen(path.join(tmpRoot(), `fxp-own-${String(process.pid)}.sock`), () => server.close(() => resolve(false)));
    });
    expect(unixSocketsEperm()).toBe(own);
    // the gate also needs a marker, so a host without one never skips whatever the probe says
    if (!(process.env.FX_RUNNER_CHECK === "1" || inRunnerJob())) expect(socketsRefusedHere).toBe(false);
  });

  it("root-owned files count as hidden only with a sandbox marker and a host /etc that root does not own", () => {
    const notRoot = () => 65534;
    const root = () => 0;
    for (const env of [{ FX_RUNNER_CHECK: "1" }, { FX_RUNNER_JOB: "1" }]) {
      expect(rootOwnedFilesHidden(env, notRoot)).toBe(true);
      expect(rootOwnedFilesHidden(env, root)).toBe(false);
      expect(rootOwnedFilesHidden(env, () => { throw new Error("no such directory"); })).toBe(false);
    }
    let read = false;
    expect(rootOwnedFilesHidden({}, () => ((read = true), 65534))).toBe(false);
    expect(read).toBe(false);
  });

  it("a process in group 1 counts as init's only with a sandbox marker; the command name in the stat line may hold spaces and parentheses", () => {
    const inInit = () => "42 (node (a b)) S 1 1 1 0";
    const own = () => "42 (node) S 7 4242 4242 0";
    for (const env of [{ FX_RUNNER_CHECK: "1" }, { FX_RUNNER_JOB: "1" }]) {
      expect(ownGroupIsInit(env, inInit)).toBe(true);
      expect(ownGroupIsInit(env, own)).toBe(false);
      expect(ownGroupIsInit(env, () => { throw new Error("no stat"); })).toBe(false);
    }
    expect(ownGroupIsInit({}, inInit)).toBe(false);
  });

  it("the nix store counts as unusable only with a sandbox marker, nix present, and a failed evaluation that says Permission denied", () => {
    const denied = () => ({ status: 1, stderr: 'error: opening lock file "/nix/var/nix/db/big-lock": Permission denied' });
    for (const env of [{ FX_RUNNER_CHECK: "1" }, { FX_RUNNER_JOB: "1" }]) {
      expect(nixStoreUnusable(env, denied)).toBe(true);
      expect(nixStoreUnusable(env, () => ({ status: 0, stderr: "" }))).toBe(false);
      expect(nixStoreUnusable(env, () => ({ status: 1, stderr: "error: syntax error" }))).toBe(false);
      expect(nixStoreUnusable(env, () => ({ error: new Error("ENOENT"), status: null, stderr: "" }))).toBe(false);
    }
    let ran = false;
    expect(nixStoreUnusable({}, () => ((ran = true), { status: 1, stderr: "Permission denied" }))).toBe(false);
    expect(ran).toBe(false);
  });
});
