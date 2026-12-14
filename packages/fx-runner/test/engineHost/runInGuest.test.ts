import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { STDERR_KEEP } from "../../src/engineHost/inboxReader.js";
import { guestRuntime, loadInnerLaunch, runInGuest } from "../../scripts/engine-supervise-host.mjs";
import { tempDir } from "../helpers/tempTree.js";

/**
 * D#587 bug 98b: the engine's team-log poll and ask script run scripts the ENGINE can rewrite, so on the standard tier they must start through the same inner bubblewrap a host does (seccomp filter on fd 3, a process-id namespace),
 * never directly from the supervisor. The bubblewrap here is a stand-in script that records the argument vector it was given and the bytes on its fd 3; it proves the vector, the filter feed, the re-check of the program's bytes and the
 * timeout. What it cannot prove is the real filter's effect (a script run this way getting EPERM on a Unix socket): see the PR's "Not run for real" list.
 */
const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const FILTER = Buffer.from("fake-seccomp-filter-bytes");

function rig(bwBody: string) {
  const root = tempDir("fx-runingest-");
  const bw = path.join(root, "bwrap-standin");
  writeFileSync(bw, `#!/bin/sh\n${bwBody}\n`, { mode: 0o755 });
  chmodSync(bw, 0o755);
  const filterFile = path.join(root, "filter.bpf");
  writeFileSync(filterFile, FILTER);
  const inner = loadInnerLaunch({ bw, filter: filterFile, bwSha: sha(readFileSync(bw)), filterSha: sha(FILTER) });
  const record = path.join(root, "argv.txt");
  const fed = path.join(root, "fd3.bin");
  const spec = (over: Record<string, unknown> = {}) => ({ file: "poll-script", args: ["one", "two words"], cwd: root, env: { REC: record, FED: fed, PATH: process.env["PATH"] ?? "" }, timeoutMs: 10_000, ...over });
  return { root, bw, inner, record, fed, spec };
}
const RECORDING = 'printf "%s\\n" "$@" > "$REC"; cat <&3 > "$FED"';

describe("runInGuest on the standard tier (an inner level)", () => {
  it("starts the program through the inner bubblewrap with the host's argument vector and the filter on a fresh fd 3", async () => {
    const r = rig(RECORDING);
    expect(await runInGuest(r.spec(), r.inner)).toBe(true);
    const argv = readFileSync(r.record, "utf8").split("\n").slice(0, -1);
    expect(argv.slice(0, 5)).toEqual(["--seccomp", "3", "--die-with-parent", "--new-session", "--unshare-pid"]);
    expect(argv.slice(-3)).toEqual(["poll-script", "one", "two words"]);
    expect(argv[argv.length - 4]).toBe("--");
    expect(readFileSync(r.fed)).toEqual(FILTER);
  });

  it("the runtime's runProcess is that same route (no direct spawn when an inner level is given)", async () => {
    const r = rig(RECORDING);
    const rt = guestRuntime({ claudePath: "/unused", env: {}, inner: r.inner });
    expect(await (rt.runProcess as (s: unknown) => Promise<boolean>)(r.spec())).toBe(true);
    expect(existsSync(r.record)).toBe(true);
  });

  it("does not start anything when the bubblewrap's bytes changed since they were checked, and answers false", async () => {
    const r = rig(RECORDING);
    writeFileSync(r.bw, '#!/bin/sh\nprintf changed > "$REC"\n', { mode: 0o755 });
    expect(await runInGuest(r.spec(), r.inner)).toBe(false);
    expect(existsSync(r.record)).toBe(false);
  });

  it("answers false for a failing program, and kills one that runs past its timeout", async () => {
    const failing = rig("exit 3");
    expect(await runInGuest(failing.spec(), failing.inner)).toBe(false);
    const slow = rig("sleep 30");
    const began = Date.now();
    expect(await runInGuest(slow.spec({ timeoutMs: 300 }), slow.inner)).toBe(false);
    expect(Date.now() - began).toBeLessThan(10_000);
  });
});

describe("runInGuest's report of how a run ended (D#587 bug 118)", () => {
  type Report = { code: number | null; timedOut: boolean; stderr: string };
  const reports = (): { got: Report[]; report: (r: Report) => void } => {
    const got: Report[] = [];
    return { got, report: (r) => void got.push(r) };
  };

  it("through the inner level: the exit code and the error output of the program come back, once, and the output is bounded to its last STDERR_KEEP characters", async () => {
    const quiet = rig('echo "gh said no" >&2; exit 4');
    const a = reports();
    expect(await runInGuest(quiet.spec({ report: a.report }), quiet.inner)).toBe(false);
    expect(a.got).toEqual([{ code: 4, timedOut: false, stderr: "gh said no\n" }]);
    const loud = rig('i=0; while [ $i -lt 1234 ]; do echo "line-$i-padding-padding" >&2; i=$((i+1)); done; exit 0');
    const b = reports();
    expect(await runInGuest(loud.spec({ report: b.report }), loud.inner)).toBe(true);
    expect(b.got).toHaveLength(1);
    expect(b.got[0]?.code).toBe(0);
    expect(b.got[0]?.stderr).toHaveLength(STDERR_KEEP);
    expect(b.got[0]?.stderr.endsWith("line-1233-padding-padding\n")).toBe(true);
  });

  it("a run killed at its timeout reports timedOut with no exit code; one that cannot start reports no code", async () => {
    const slow = rig("sleep 30");
    const a = reports();
    expect(await runInGuest(slow.spec({ timeoutMs: 300, report: a.report }), slow.inner)).toBe(false);
    expect(a.got).toEqual([{ code: null, timedOut: true, stderr: "" }]);
    const none = reports();
    const dir = tempDir("fx-runingest-report-");
    expect(await runInGuest({ file: "no-such-program-fx", args: [], cwd: dir, env: { PATH: process.env["PATH"] ?? "" }, timeoutMs: 5000, report: none.report }, undefined)).toBe(false);
    expect(none.got).toHaveLength(1);
    expect(none.got[0]).toMatchObject({ code: null, timedOut: false });
  });

  it("without a report the error output is discarded as before, and a report that throws changes no answer", async () => {
    const r = rig('echo "x" >&2; exit 0');
    expect(await runInGuest(r.spec(), r.inner)).toBe(true);
    expect(await runInGuest(r.spec({ report: () => { throw new Error("boom"); } }), r.inner)).toBe(true);
  });
});

describe("runInGuest with no inner level (the microVM)", () => {
  it("starts the program directly and answers by its exit code", async () => {
    const dir = tempDir("fx-runingest-direct-");
    const base = { cwd: dir, env: { PATH: process.env["PATH"] ?? "" }, timeoutMs: 10_000 };
    expect(await runInGuest({ ...base, file: process.execPath, args: ["-e", "process.exit(0)"] }, undefined)).toBe(true);
    expect(await runInGuest({ ...base, file: process.execPath, args: ["-e", "process.exit(3)"] }, undefined)).toBe(false);
    expect(await runInGuest({ ...base, file: "no-such-program-fx", args: [] }, undefined)).toBe(false);
  });
});
