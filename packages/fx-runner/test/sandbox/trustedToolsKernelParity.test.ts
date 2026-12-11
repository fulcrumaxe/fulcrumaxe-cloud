import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realServiceProbeDeps } from "../../src/daemon/appBackendHost.js";
import type { GitCaptured } from "../../src/daemon/git.js";
import { findLaunchTools } from "../../src/sandbox/jobLimits.js";
import { probeServiceLimits } from "../../src/sandbox/serviceProbe.js";

/**
 * A tool that is a link whose target holds a parent segment after a directory link. The kernel goes up out of the directory the link led to; a lexical resolver goes up out of the link's own place.
 * Every path here is a real one, resolved by the real file system; only the owner and mode answers are made up (the test cannot be root), so a directory under `open` reads as login-owned and world-writable.
 */
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const capture = async (): Promise<GitCaptured> => ({ code: 0, stdout: "", timedOut: false });
let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** bin holds the real tools and `env -> evlink/../t/env`, with `evlink` a directory link into `open/x`. The kernel's file is `open/t/env`; the lexical one is `bin/t/env`. */
function tree(): { bin: string; open: string } {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "fx-parity-")));
  const bin = path.join(root, "bin");
  const open = path.join(root, "open");
  mkdirSync(path.join(bin, "t"), { recursive: true });
  mkdirSync(path.join(open, "x"), { recursive: true });
  mkdirSync(path.join(open, "t"));
  writeFileSync(path.join(bin, "t", "env"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(open, "t", "env"), "#!/bin/sh\n", { mode: 0o755 });
  for (const name of ["systemd-run", "systemctl"]) writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "python3"), ELF, { mode: 0o755 });
  symlinkSync(path.join(open, "x"), path.join(bin, "evlink"));
  symlinkSync("evlink/../t/env", path.join(bin, "env"));
  return { bin, open };
}

/** The real type of a path, with the owner and mode a test can only make up: root's and closed, except under `open`, where a login owns it and anyone may write. */
const statFor = (open: string | undefined) => (target: string) => {
  let isDir: boolean;
  try {
    isDir = statSync(target).isDirectory();
  } catch {
    // fx-swallow-ok: no such path, no answer
    return undefined;
  }
  const loose = open !== undefined && (target === open || target.startsWith(open + path.sep));
  return { uid: loose ? 1000 : 0, mode: (isDir ? 0o040000 : 0o100000) | (loose ? 0o777 : 0o755) };
};

/** Both production shapes: the job path (nothing injected for resolution) and the service path (`realServiceProbeDeps`, which supplies its own resolver). */
function shapes(bin: string, stat: ReturnType<typeof statFor>) {
  const job = { platform: "linux" as const, uid: 1000, searchPath: bin, fallbackDirs: [] as string[], isDir: () => true, readText: () => "cpu io memory pids\n", stat, capture };
  const service = { ...realServiceProbeDeps({ homedir: "/nonexistent-home", env: { PATH: bin }, platform: "linux", uid: 1000, capture }), fallbackDirs: [] as string[], stat };
  return { job, service };
}

describe("the trust judgement and the kernel reach the same file", () => {
  it("refuses a tool whose link target goes up out of a directory link into writable space, on the job path and through realServiceProbeDeps", () => {
    const { bin, open } = tree();
    const { job, service } = shapes(bin, statFor(open));
    expect(findLaunchTools(job)).toBeUndefined();
    expect(findLaunchTools(service)).toBeUndefined();
  });
  it("the service probe refuses it before anything runs", async () => {
    const { bin, open } = tree();
    const { service } = shapes(bin, statFor(open));
    const probe = await probeServiceLimits(service);
    expect(probe.ok).toBe(false);
  });
  it("accepts the same chain when every directory it passes through is closed, on both paths", () => {
    const { bin } = tree();
    const { job, service } = shapes(bin, statFor(undefined));
    const onJob = findLaunchTools(job);
    const onService = findLaunchTools(service);
    expect(onJob).toBeDefined();
    expect(onService).toBeDefined();
    expect(onService?.env).toBe(onJob?.env);
    // the file the kernel runs is the one that was judged
    expect(realpathSync.native(onService!.env)).toBe(path.join(root!, "open", "t", "env"));
  });
});
