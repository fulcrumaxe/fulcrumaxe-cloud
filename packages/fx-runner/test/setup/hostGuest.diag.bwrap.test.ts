import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unixSocketFilter } from "../../src/sandbox/checkSeccomp.js";
import { checkCanLaunch } from "../helpers/bwrapProbe.js";

/**
 * D#587 diagnostic. The standard tier's guest is a bubblewrap inside a bubblewrap. On the hosted Ubuntu runner it exits 1 with nothing on stdout and stderr; this prints, for each layer on its own, the exit status and
 * what bubblewrap said, so the failing layer is named. It asserts only that the single outer layer works.
 */
const BWRAP = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"].find((candidate) => existsSync(candidate));
const usable = BWRAP !== undefined && checkCanLaunch(BWRAP);
const OUTER = ["--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
const quote = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

describe.skipIf(!usable)("D#587 diagnostic: which layer of the standard tier's nested bubblewrap fails here", () => {
  it("prints each layer's status and bubblewrap's own words", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fxdiag-"));
    const filter = unixSocketFilter();
    const filterFile = path.join(dir, "f.bpf");
    if (filter !== undefined) writeFileSync(filterFile, filter);
    const bw = BWRAP as string;
    const inner = (extra: string[]): string[] => [bw, "--die-with-parent", ...extra, "--dev-bind", "/", "/", "--", "true"];
    const cases: Record<string, { argv: string[]; feed: boolean }> = {
      "outer only": { argv: [bw, ...OUTER, "--", "true"], feed: false },
      "outer, inner plain": { argv: [bw, ...OUTER, "--", ...inner([])], feed: false },
      "outer, inner --unshare-pid": { argv: [bw, ...OUTER, "--", ...inner(["--unshare-pid"])], feed: false },
      "outer, inner --unshare-pid --proc": { argv: [bw, ...OUTER, "--", ...inner(["--unshare-pid", "--proc", "/proc"])], feed: false },
      "outer, inner --seccomp": { argv: [bw, ...OUTER, "--", ...inner(["--seccomp", "3"])], feed: true },
      "outer, inner --seccomp --unshare-pid --proc": { argv: [bw, ...OUTER, "--", ...inner(["--seccomp", "3", "--unshare-pid", "--proc", "/proc"])], feed: true },
    };
    const lines: string[] = [];
    let outerOnly: number | null = null;
    for (const [name, { argv, feed }] of Object.entries(cases)) {
      const command = `${argv.map(quote).join(" ")}${feed ? ` 3<${quote(filterFile)}` : ""}`;
      const out = spawnSync("sh", ["-c", command], { encoding: "utf8", timeout: 20_000 });
      if (name === "outer only") outerOnly = out.status;
      lines.push(`[diag] ${name}: status=${String(out.status)} stdout=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr)}`);
    }
    const facts = [
      ["sysctl apparmor_restrict_unprivileged_userns", "sysctl -n kernel.apparmor_restrict_unprivileged_userns"],
      ["sysctl userns_clone", "sysctl -n kernel.unprivileged_userns_clone"],
      ["max_user_namespaces", "cat /proc/sys/user/max_user_namespaces"],
      ["bwrap version", `${quote(bw)} --version`],
      ["bwrap mode", `ls -l ${quote(bw)}`],
      ["uname", "uname -r"],
      ["apparmor profile of this process", "cat /proc/self/attr/current"],
      ["mounts under /proc", "grep ' /proc' /proc/self/mountinfo | head -20"],
      ["no_new_privs", "grep NoNewPrivs /proc/self/status"],
      ["Seccomp", "grep Seccomp /proc/self/status"],
      ["runtime dir", `ls -ld /run/user/$(id -u) 2>&1; echo XDG=$XDG_RUNTIME_DIR`],
      ["apparmor profiles naming bwrap or userns", "grep -i -E 'bwrap|userns' /sys/kernel/security/apparmor/profiles 2>&1"],
      ["label of a process inside the outer sandbox", `${quote(bw)} ${OUTER.map(quote).join(" ")} -- cat /proc/self/attr/current 2>&1`],
      ["apparmor lines in the kernel log", "sudo -n dmesg 2>&1 | grep -i apparmor | tail -12"],
      ["PATH", "echo $PATH"],
    ];
    for (const [name, command] of facts) {
      const out = spawnSync("sh", ["-c", command as string], { encoding: "utf8", timeout: 10_000 });
      lines.push(`[diag] ${name as string}: ${JSON.stringify(out.stdout)} ${out.stderr === "" ? "" : `stderr=${JSON.stringify(out.stderr)}`}`);
    }
    rmSync(dir, { recursive: true, force: true });
    process.stderr.write(`${lines.join("\n")}\n`);
    expect(outerOnly).toBe(0);
  });
});
