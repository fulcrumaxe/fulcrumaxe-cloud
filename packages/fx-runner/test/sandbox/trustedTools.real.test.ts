/**
 * D#587, the real contract for item 4: `systemd-run` is started behind the descriptor closer, so a descriptor the runner holds without close-on-exec (OpenSSL's fopen of the CA bundle; Node cannot make one itself) is not open in
 * systemd-run. The stand-in for systemd-run is a root-less shell script that lists the descriptors it was started with; the closer is the real python3 and the spawn is real. Skipped by name when no python3 is found.
 */
import { spawn } from "node:child_process";
import { chmodSync, closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findTool } from "../../src/daemon/nixShell.js";
import { scopedLaunch } from "../../src/sandbox/jobLimits.js";

const python3 = findTool("python3", ["/run/current-system/sw/bin", "/usr/bin", "/bin", process.env.PATH ?? ""].join(path.delimiter));
const scratch = mkdtempSync(path.join(tmpdir(), "d587-fds-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fake = path.join(scratch, "systemd-run");
// the shell holds its own script open on one descriptor and the substitution a pipe; those are left out of the list (the descriptors the rig leaks are a file's)
writeFileSync(fake, '#!/bin/sh\nfor f in /proc/$$/fd/*; do t=$(readlink "$f"); case "$t" in "$0"|/proc/*|pipe:*) ;; *) echo "${f##*/}" ;; esac; done\n');
chmodSync(fake, 0o755);

/** Runs a command with a dozen plain descriptors on top of the three pipes: what a leaked one looks like to the chain. */
function listed(command: string, args: readonly string[]): Promise<number[]> {
  const file = openSync(process.execPath, "r");
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { shell: false, stdio: ["ignore", "pipe", "ignore", ...Array.from({ length: 12 }, () => file)] });
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      closeSync(file);
      resolve(out.split("\n").filter((line) => /^\d+$/.test(line)).map(Number));
    });
  });
}

describe.skipIf(python3 === undefined)("D#587 systemd-run inherits only 0, 1 and 2", () => {
  it("the rig leaks without the closer, and the chain's systemd-run sees nothing above stdio", async () => {
    const bare = await listed(fake, []);
    expect(bare.filter((n) => n > 4).length, "the rig must leak without the closer, or the test proves nothing").toBeGreaterThan(5);
    const chain = scopedLaunch({ systemdRun: fake, env: "/usr/bin/env", python3: python3! }, "fxr-fds", undefined, "/bin/true", [], 2);
    expect(chain.command).toBe(python3);
    const seen = await listed(chain.command, chain.args);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((n) => n > 2)).toEqual([]);
  });
});
