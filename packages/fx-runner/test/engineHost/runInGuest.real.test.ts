import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadInnerLaunch, runInGuest } from "../../scripts/engine-supervise-host.mjs";
import { unixSocketFilter } from "../../src/sandbox/checkSeccomp.js";
import { tempDir } from "../helpers/tempTree.js";

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/**
 * D#587 bug 98b: the review's regression test. `runInGuest` (the engine's poll and ask scripts) must start through the real inner bubblewrap with the real seccomp filter. This needs ONE bubblewrap level, which hosted Ubuntu
 * allows (its AppArmor profile blocks only a bubblewrap inside a bubblewrap), so the gate is its own: a bubblewrap that runs a trivial command. Without one the test skips, and under `FX_REQUIRE_REAL_BWRAP=1` (the local gate) it fails instead.
 * `FX_RUN_IN_GUEST_NO_BWRAP=1` (a test of this gate) makes the bubblewrap count as missing.
 */
const BWRAP = process.env["FX_RUN_IN_GUEST_NO_BWRAP"] === "1" ? undefined : ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const usable = BWRAP !== undefined && spawnSync(BWRAP, ["--dev-bind", "/", "/", "--", "true"], { stdio: "ignore", timeout: 20_000 }).status === 0;
const required = process.env["FX_REQUIRE_REAL_BWRAP"] === "1";

describe("runInGuest with the real inner bubblewrap and filter", () => {
  it.skipIf(!usable && !required)("a script run through it gets EPERM on an AF_UNIX connect; control: the same script run directly can connect", async () => {
    expect(usable, "a usable bubblewrap is required here (FX_REQUIRE_REAL_BWRAP=1)").toBe(true);
    const root = tempDir("fx-rig-real-");
    const filterFile = path.join(root, "filter.bpf");
    const filter = unixSocketFilter() as Buffer;
    writeFileSync(filterFile, filter);
    const inner = loadInnerLaunch({ bw: BWRAP as string, filter: filterFile, bwSha: sha(readFileSync(BWRAP as string)), filterSha: sha(filter) });
    // a listening unix socket the probe tries to reach (stands in for channel.sock)
    const sockPath = path.join(root, "chan.sock");
    const server = net.createServer((s) => s.end());
    try {
      await new Promise<void>((r) => server.listen(sockPath, () => r()));
      const out = path.join(root, "out.txt");
      const script = `import socket,errno,sys
try:
    s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); r="connected"
except OSError as e:
    r=errno.errorcode.get(e.errno,str(e.errno))
open(sys.argv[2],"w").write(r)`;
      const spec = { file: "python3", args: ["-c", script, sockPath, out], cwd: root, env: { PATH: process.env["PATH"] ?? "" }, timeoutMs: 20_000 };
      await runInGuest(spec, inner);
      const filtered = readFileSync(out, "utf8");
      await runInGuest(spec, undefined);
      const direct = readFileSync(out, "utf8");
      expect({ filtered, direct }).toEqual({ filtered: "EPERM", direct: "connected" });
    } finally {
      server.close();
    }
  }, 60_000);
});
