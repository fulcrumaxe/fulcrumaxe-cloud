import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import pathMod from "node:path";
import { describe, expect, it } from "vitest";
import { renderUserData } from "../src/index.js";
import { BWRAP_NESTED_PROBE, BWRAP_PROBE, SERVER_PACKAGES, USERNS_CLONE_FILE, USERNS_MAX_FILE } from "../src/userData.js";

const BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const which = (tool: string): string => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const TOOL_DIRS = [...new Set(["cat"].map((t) => pathMod.dirname(which(t))))];
const SECRET = "fxrp_" + "AbCdEfGhIj".repeat(4);
const text = (): string => renderUserData({ origin: "https://cloud.example.test", credentialMode: "subscription", token: { secret: SECRET, ttlSeconds: 1800, repoCount: 0 } });
const script = (): string => {
  const files = JSON.parse(text().slice("#cloud-config\n".length)).write_files as { path: string; content: string }[];
  return files.find((f) => f.path === "/usr/local/sbin/fx-bootstrap")!.content;
};

describe("server bootstrap on Debian 13 (D#587: no Ubuntu-only package or path)", () => {
  it("names no Ubuntu-only package, repository tool or path", () => {
    const t = text().toLowerCase();
    for (const word of ["ubuntu", "snap", "lsb_release", "add-apt-repository", "apt-add-repository", "ubuntu-advantage", "update-manager", "landscape"]) expect(t, word).not.toContain(word);
    // every apt source is an explicit signed-by entry for a repository that serves Debian: GitHub's and NodeSource's (nodistro), never a PPA or a distribution codename
    expect(t).not.toMatch(/\bppa\b|launchpad/);
    expect(t).not.toMatch(/noble|jammy|plucky|questing/);
  });

  it("installs only packages that exist in Debian 13, and the ones Debian's image may lack", () => {
    // rsync and dbus-user-session are not guaranteed by Debian's cloud image (Ubuntu's has them)
    expect(SERVER_PACKAGES).toContain("rsync");
    expect(script()).toContain("apt-get install -y unattended-upgrades dbus-user-session");
    expect(script()).toContain("apt-get install -y iptables curl ca-certificates gnupg");
    // the AppArmor tools are reached only inside the two AppArmor stages, which return before them when the restriction sysctl is not 1 (Debian)
    const lines = script().split("\n");
    for (const l of lines) if (l.includes("apparmor_parser")) expect(l).toMatch(/^\s+install /);
  });

  // Runs the rendered s_userns against stubs: the two procfs files are temp files (absent when the case says so), runuser is the bubblewrap probe.
  const run = (c: { clone?: string; max?: string; probe: number; inner?: number }): { status: number | null; out: string } => {
    const dir = mkdtempSync(pathMod.join(tmpdir(), "fx-userns-"));
    try {
      const bin = pathMod.join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(pathMod.join(bin, "runuser"), `#!/bin/sh\ncase "$*" in *--die-with-parent*) exit ${c.inner ?? 0};; esac\nexit ${c.probe}\n`);
      chmodSync(pathMod.join(bin, "runuser"), 0o755);
      const clone = pathMod.join(dir, "clone");
      const max = pathMod.join(dir, "max");
      if (c.clone !== undefined) writeFileSync(clone, `${c.clone}\n`);
      if (c.max !== undefined) writeFileSync(max, `${c.max}\n`);
      const lines = script().split("\n");
      const at = lines.findIndex((l) => l.startsWith("s_userns()"));
      const fn = lines.slice(at, at + lines.slice(at).findIndex((l) => l === "}") + 1).join("\n").replaceAll(USERNS_CLONE_FILE, clone).replaceAll(USERNS_MAX_FILE, max);
      expect(fn).toContain(BWRAP_PROBE);
      expect(fn).toContain(BWRAP_NESTED_PROBE);
      const r = spawnSync(BASH, ["--norc", "--noprofile", "-c", `set -u\n${fn}\ns_userns`], { env: { PATH: [bin, ...TOOL_DIRS].join(":") }, encoding: "utf8" });
      return { status: r.status, out: r.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("runs the probe after the AppArmor stages, in the packages stage", () => {
    expect(script().split("\n").find((l) => l.startsWith("s_packages()"))).toMatch(/ && s_apparmor && s_userns; \}$/);
  });

  it("passes when user namespaces are on (Debian's default, or the clone sysctl absent) and bubblewrap works", () => {
    expect(run({ clone: "1", max: "31000", probe: 0 }).status).toBe(0);
    expect(run({ probe: 0 }).status).toBe(0);
  });

  it("fails closed, naming the cause, when kernel.unprivileged_userns_clone is 0", () => {
    const r = run({ clone: "0", max: "31000", probe: 0 });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("kernel.unprivileged_userns_clone is 0");
  });

  it("fails closed when user.max_user_namespaces is 0", () => {
    const r = run({ clone: "1", max: "0", probe: 0 });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("user.max_user_namespaces is 0");
  });

  it("fails closed when bubblewrap cannot make a user namespace as fx", () => {
    const r = run({ clone: "1", max: "31000", probe: 1 });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("cannot create a user namespace as the fx user");
  });

  it("fails closed, with its own message, when the nested level fails but the first works", () => {
    const r = run({ clone: "1", max: "31000", probe: 0, inner: 1 });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("second sandbox level inside the first");
    expect(r.out).not.toContain("cannot create a user namespace as the fx user");
  });

  it("restates the runner's own nested test argv for the system bubblewrap exactly (fx-runner's setup/bwrapCopy.ts)", async () => {
    // Loaded by a computed path so this package's typecheck does not pull fx-runner in; the vitest run resolves it.
    const src = pathMod.join(__dirname, "..", "..", "fx-runner", "src", "setup", "bwrapCopy.ts");
    const copy = (await import(/* @vite-ignore */ src)) as { nestedProbeArgv: (bwrap: string) => string[] };
    expect(BWRAP_NESTED_PROBE).toBe(`runuser -u fx -- ${copy.nestedProbeArgv("bwrap").join(" ")} >/dev/null 2>&1`);
  });
});
