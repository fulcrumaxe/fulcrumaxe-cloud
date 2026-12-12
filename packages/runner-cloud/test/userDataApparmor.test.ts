import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import pathMod from "node:path";
import { describe, expect, it } from "vitest";
import { BWRAP_APPARMOR_DIR, BWRAP_APPARMOR_LOADED, BWRAP_APPARMOR_PATH, BWRAP_APPARMOR_PROFILE, BWRAP_APPARMOR_STAGING_FILE, BWRAP_APPARMOR_UBUNTU_FILE, BWRAP_PROBE, renderUserData } from "../src/index.js";
import { RUNNER_UNIT, SERVER_PACKAGES } from "../src/userData.js";

interface WriteFile {
  path: string;
  content: string;
  permissions: string;
}
const BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const which = (tool: string): string => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const CP = which("cp");
// The step runs with only the stubs and the directories of the real tools it calls (grep, cmp, rm, cat, cp): a host where they are not in the usual system directories (NixOS, a CI image) behaves as it would in CI.
const TOOL_DIRS = [...new Set(["cp", "grep", "cmp", "rm", "cat"].map((t) => pathMod.dirname(which(t))))];
const SECRET = "fxrp_" + "AbCdEfGhIj".repeat(4);
const render = (consent = false): { script: string; files: WriteFile[] } => {
  const text = renderUserData({ origin: "https://cloud.example.test", credentialMode: "subscription", token: { secret: SECRET, ttlSeconds: 1800, repoCount: 0 }, ...(consent ? { bwrapCopyConsent: true } : {}) });
  const files = JSON.parse(text.slice("#cloud-config\n".length)).write_files as WriteFile[];
  return { script: files.find((f) => f.path === "/usr/local/sbin/fx-bootstrap")!.content, files };
};

describe("server bootstrap: sandbox prerequisites (D#587 PH-2.26)", () => {
  it("installs socat with the other packages", () => {
    expect(SERVER_PACKAGES).toContain("socat");
    // the engine's bootstrap-deps step builds a venv and pip-installs into it
    expect(SERVER_PACKAGES).toEqual(expect.arrayContaining(["python3-venv", "python3-pip"]));
    expect(render(true).script).toContain("apt-get install -y git python3 python3-venv python3-pip bubblewrap socat build-essential jq gh nodejs");
  });

  it("keeps the AppArmor profile equal to the runner's own preferred one, at the same path", async () => {
    // Loaded by a computed path so this package's typecheck does not pull fx-runner in (it does not depend on it); the vitest run resolves it.
    const fixPath = pathMod.join(__dirname, "..", "..", "fx-runner", "src", "sandbox", "sandboxFix.ts");
    const { APPARMOR_PROFILE_PATH, apparmorProfile } = (await import(/* @vite-ignore */ fixPath)) as { APPARMOR_PROFILE_PATH: string; apparmorProfile: (p: string | undefined) => string[] };
    expect(BWRAP_APPARMOR_PROFILE).toEqual(apparmorProfile("/usr/bin/bwrap"));
    expect(BWRAP_APPARMOR_PROFILE).toEqual(apparmorProfile(undefined));
    expect(BWRAP_APPARMOR_PATH).toBe(APPARMOR_PROFILE_PATH);
    const staged = render(true).files.find((f) => f.path === BWRAP_APPARMOR_STAGING_FILE)!;
    expect(staged.content).toBe(BWRAP_APPARMOR_PROFILE.join("\n") + "\n");
    expect(staged.permissions).toBe("0644");
  });

  it("runs in stage 04, gated on the sysctl and on need, and never lifts the restriction host-wide", () => {
    const { script } = render(true);
    const lines = script.split("\n");
    const body = lines.slice(lines.findIndex((l) => l.startsWith("s_apparmor_run()")), lines.findIndex((l) => l.startsWith("s_apparmor()")) + 1).join("\n");
    expect(body).toContain("kernel.apparmor_restrict_unprivileged_userns");
    expect(body).toContain(BWRAP_PROBE);
    expect(body).toContain(BWRAP_APPARMOR_UBUNTU_FILE);
    expect(body).toContain(`apparmor_parser -r ${BWRAP_APPARMOR_PATH}`);
    expect(lines.find((l) => l.startsWith("s_packages()"))).toMatch(/ && s_apparmor; \}$/);
    expect(script).not.toContain("sysctl -w");
  });

  interface Case {
    sysctl?: string;
    /** Exit codes of the probe, in call order; the last one repeats. */
    probes: number[];
    parserExit?: number;
    /** Files already in the profile directory: name -> content. */
    existing?: Record<string, string>;
    /** The kernel's list of loaded profiles, when it is readable. */
    loaded?: string;
    /** The customer's consent to relax the restriction; the older cases are all with it (the default here). */
    consent?: boolean;
  }
  // Runs the rendered step against stubs: sysctl answers as told, runuser is the probe, install copies, apparmor_parser records (and exits as told).
  const run = (c: Case): { status: number | null; out: string; parserCalls: string; installCalls: string; probeCalls: number; installed: boolean; stagedLeft: boolean; target: string | undefined } => {
    const dir = mkdtempSync(pathMod.join(tmpdir(), "fx-apparmor-"));
    try {
      const bin = pathMod.join(dir, "bin");
      const aa = pathMod.join(dir, "aa");
      mkdirSync(bin);
      mkdirSync(aa);
      for (const [name, content] of Object.entries(c.existing ?? {})) writeFileSync(pathMod.join(aa, name), content);
      const stub = (name: string, body: string): void => {
        writeFileSync(pathMod.join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(pathMod.join(bin, name), 0o755);
      };
      const log = pathMod.join(dir, "parser.log");
      const count = pathMod.join(dir, "probe.count");
      const target = pathMod.join(aa, "bwrap");
      const loadedFile = pathMod.join(dir, "loaded-profiles");
      if (c.loaded !== undefined) writeFileSync(loadedFile, c.loaded);
      const src = pathMod.join(dir, "staged");
      stub("sysctl", c.sysctl === "absent" ? "exit 1" : `echo ${c.sysctl ?? "1"}`);
      stub("apparmor_parser", `echo "$@" >>${log}; exit ${c.parserExit ?? 0}`);
      stub("install", `echo "$@" >>${pathMod.join(dir, "install.log")}; ${CP} "\$3" "\$4"`);
      const cases = c.probes.map((code, i) => `${i + 1}) exit ${code};;`).join(" ");
      stub("runuser", `n=$(cat ${count} 2>/dev/null || echo 0); n=$((n+1)); echo $n >${count}; case $n in ${cases} *) exit ${c.probes[c.probes.length - 1]};; esac`);
      writeFileSync(src, BWRAP_APPARMOR_PROFILE.join("\n") + "\n");
      const lines = render(c.consent ?? true).script.split("\n");
      const fn = lines
        .slice(lines.findIndex((l) => l.startsWith("s_apparmor_run()")), lines.findIndex((l) => l.startsWith("s_apparmor()")) + 1)
        .join("\n")
        .replaceAll(BWRAP_APPARMOR_LOADED, loadedFile)
        .replaceAll(BWRAP_APPARMOR_UBUNTU_FILE, pathMod.join(aa, "bwrap-userns-restrict"))
        .replaceAll(BWRAP_APPARMOR_PATH, target)
        .replaceAll(BWRAP_APPARMOR_DIR, aa)
        .replaceAll(BWRAP_APPARMOR_STAGING_FILE, src);
      const r = spawnSync(BASH, ["--norc", "--noprofile", "-c", `set -u\n${fn}\ns_apparmor`], { env: { PATH: [bin, ...TOOL_DIRS].join(":") }, encoding: "utf8" });
      return {
        status: r.status,
        out: r.stdout,
        parserCalls: existsSync(log) ? readFileSync(log, "utf8") : "",
        installCalls: existsSync(pathMod.join(dir, "install.log")) ? readFileSync(pathMod.join(dir, "install.log"), "utf8") : "",
        probeCalls: existsSync(count) ? Number(readFileSync(count, "utf8")) : 0,
        installed: existsSync(target),
        stagedLeft: existsSync(src),
        target: existsSync(target) ? readFileSync(target, "utf8") : undefined,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("does nothing, and does not even probe, when the kernel does not restrict user namespaces", () => {
    for (const sysctl of ["0", "absent"]) expect(run({ sysctl, probes: [1] })).toMatchObject({ status: 0, parserCalls: "", probeCalls: 0, installed: false, stagedLeft: false });
  });

  it("installs nothing and never calls the parser when bubblewrap already works", () => {
    expect(run({ probes: [0] })).toMatchObject({ status: 0, parserCalls: "", probeCalls: 1, installed: false, stagedLeft: false });
  });

  it("never replaces an existing bwrap profile: Ubuntu's own file, or any file that defines one, with a failing probe fails the stage naming it", () => {
    const ubuntu = run({ probes: [1], existing: { "bwrap-userns-restrict": "profile bwrap-userns-restrict {}\n" } });
    expect(ubuntu.status).not.toBe(0);
    expect(ubuntu.out).toContain("bwrap-userns-restrict");
    expect(ubuntu).toMatchObject({ parserCalls: "", installed: false, stagedLeft: false, probeCalls: 1 });
    const other = run({ probes: [1], existing: { "usr.bin.bwrap-vendor": "abi <abi/4.0>,\n  profile bwrap /usr/bin/bwrap {\n userns,\n}\n" } });
    expect(other.status).not.toBe(0);
    expect(other.out).toContain("usr.bin.bwrap-vendor");
    expect(other).toMatchObject({ parserCalls: "", installed: false, stagedLeft: false });
    // The other spellings of a definition, and a profile the kernel has loaded from somewhere else.
    for (const text of ['profile "bwrap" /usr/bin/bwrap {\n}\n', "profile bwrap{\n}\n"]) {
      const spelled = run({ probes: [1], existing: { vendor: text } });
      expect(spelled.status).not.toBe(0);
      expect(spelled).toMatchObject({ parserCalls: "", installed: false });
    }
    const loaded = run({ probes: [1], loaded: "unpriv_bwrap (enforce)\nbwrap (enforce)\n" });
    expect(loaded.status).not.toBe(0);
    expect(loaded).toMatchObject({ parserCalls: "", installed: false, stagedLeft: false });
    expect(run({ probes: [1, 0], loaded: "bwrapper (enforce)\nunpriv_bwrap (enforce)\n" })).toMatchObject({ status: 0, installed: true });
    // A file that merely mentions the word is not a bwrap profile.
    expect(run({ probes: [1, 0], existing: { other: "profile bwrapper {}\n" } })).toMatchObject({ status: 0, installed: true });
  });

  it("starts the runner service after installing it, with the argv fx-runner prints, and never reports done while it is not running", async () => {
    const svcPath = pathMod.join(__dirname, "..", "..", "fx-runner", "src", "commands", "service.ts");
    const svc = (await import(/* @vite-ignore */ svcPath)) as { SYSTEMD_UNIT_NAME: string; userServiceStartArgv: (h: { home?: string; platform: string; xdgConfigHome?: string }, uid: number | undefined) => string[][] };
    expect(RUNNER_UNIT).toBe(svc.SYSTEMD_UNIT_NAME);
    const lines = render(true).script.split("\n");
    const service = lines.find((l) => l.startsWith("s_service()"))!;
    const verify = lines.find((l) => l.startsWith("s_verify()"))!;
    const starts = svc.userServiceStartArgv({ home: "/home/fx", platform: "linux" }, 1000).map((argv) => argv.join(" "));
    expect(starts).toEqual(["systemctl --user daemon-reload", `systemctl --user enable --now ${RUNNER_UNIT}`]);
    const installAt = service.indexOf("service install");
    let from = installAt;
    for (const start of starts) {
      const at = service.indexOf(`XDG_RUNTIME_DIR=/run/user/$(id -u fx) ${start}`, from);
      expect(at).toBeGreaterThan(from);
      from = at;
    }
    expect(verify).toContain(`XDG_RUNTIME_DIR=/run/user/$(id -u fx) systemctl --user is-active --quiet ${RUNNER_UNIT}`);
  });

  it("s_verify fails with a named reason when gh is missing for the fx user", () => {
    const dir = mkdtempSync(pathMod.join(tmpdir(), "fx-ghv-"));
    try {
      const bin = pathMod.join(dir, "bin");
      mkdirSync(bin);
      const stub = (name: string, body: string): void => {
        writeFileSync(pathMod.join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(pathMod.join(bin, name), 0o755);
      };
      stub("passwd", 'echo "root L 2026-01-01 0 99999 7 -1"');
      stub("runuser", 'case "$*" in *"command -v gh"*) exit 1;; esac; [ "$1" = -l ] && exit 0; exit 1');
      stub("id", "echo 1000");
      const fn = render(true).script.split("\n").find((l) => l.startsWith("s_verify()"))!;
      const r = spawnSync(BASH, ["--norc", "--noprofile", "-c", `set -u -o pipefail\n${fn}\ns_verify`], { env: { PATH: [bin, ...TOOL_DIRS].join(":") }, encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain("verify failed: gh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("s_verify checks gh as the fx user", () => {
    const verify = render(true).script.split("\n").find((l) => l.startsWith("s_verify()"))!;
    expect(verify).toContain("runuser -l fx -c 'command -v gh >/dev/null'");
  });

  it("s_ssh and s_verify pass under set -o pipefail even when sshd prints a lot after the match (no SIGPIPE from an early-exiting grep)", () => {
    const dir = mkdtempSync(pathMod.join(tmpdir(), "fx-ssh-"));
    try {
      const bin = pathMod.join(dir, "bin");
      mkdirSync(bin);
      const stub = (name: string, body: string): void => {
        writeFileSync(pathMod.join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(pathMod.join(bin, name), 0o755);
      };
      for (const t of ["ssh-keygen", "systemctl", "install"]) stub(t, "exit 0");
      stub("passwd", 'case "$1" in -S) echo "root L 2026-01-01 0 99999 7 -1";; esac; exit 0');
      // The match comes first and a megabyte follows: a reader that quits at the first match leaves the writer to die of SIGPIPE.
      stub("sshd", 'echo "passwordauthentication no"; i=0; while [ $i -lt 20000 ]; do echo "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; i=$((i+1)); done');
      stub("runuser", '[ "$1" = -l ] && exit 0; exit 1');
      stub("id", "echo 1000");
      const lines = render(true).script.split("\n");
      const fns = ["s_ssh()", "s_verify()"].map((p) => lines.find((l) => l.startsWith(p))!).join("\n");
      for (let i = 0; i < 5; i++) {
        const r = spawnSync(BASH, ["--norc", "--noprofile", "-c", `set -u -o pipefail\n${fns}\ns_ssh && s_verify`], { env: { PATH: [bin, ...TOOL_DIRS].join(":") }, encoding: "utf8" });
        expect(r.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips the file at our own path only when it is exactly our profile; a different file there is someone else's and is never overwritten", () => {
    const theirs = "profile bwrap /usr/bin/bwrap flags=(complain) {\n}\n";
    const differing = run({ probes: [1, 0], existing: { bwrap: theirs } });
    expect(differing.status).not.toBe(0);
    expect(differing.out).toContain("bwrap");
    expect(differing).toMatchObject({ parserCalls: "", target: theirs, stagedLeft: false });
    expect(run({ probes: [1, 0], existing: { bwrap: BWRAP_APPARMOR_PROFILE.join("\n") + "\n" } })).toMatchObject({ status: 0 });
  });

  it("installs our profile, loads it and probes again; the stage passes when the probe then succeeds and the staged copy is removed", () => {
    const r = run({ probes: [1, 0] });
    expect(r).toMatchObject({ status: 0, installed: true, probeCalls: 2, stagedLeft: false });
    expect(r.parserCalls).toContain("-r");
  });

  it("fails the stage when the probe still fails after the load, or when the load fails", () => {
    expect(run({ probes: [1, 1] })).toMatchObject({ installed: true, probeCalls: 2, stagedLeft: false });
    expect(run({ probes: [1, 1] }).status).not.toBe(0);
    const bad = run({ probes: [1, 0], parserExit: 1 });
    expect(bad.status).not.toBe(0);
    expect(bad.probeCalls).toBe(1);
  });

  describe("without the customer's consent the stage is check-only (D#587)", () => {
    it("fails with the true cause when the kernel restricts user namespaces and bubblewrap cannot make one; nothing is installed, loaded or touched", () => {
      const r = run({ consent: false, probes: [1, 0] });
      expect(r.status).not.toBe(0);
      expect(r.out).toContain("cannot create a user namespace under this kernel's AppArmor restriction");
      expect(r.out).toContain("the customer did not allow changing it");
      expect(r).toMatchObject({ parserCalls: "", installCalls: "", installed: false, probeCalls: 1 });
      // An existing profile is left alone too, and the cause is still the true one.
      const other = run({ consent: false, probes: [1, 0], existing: { "bwrap-userns-restrict": "profile bwrap-userns-restrict {}\n" } });
      expect(other.status).not.toBe(0);
      expect(other.out).toContain("the customer did not allow changing it");
      expect(other).toMatchObject({ parserCalls: "", installCalls: "", installed: false });
    });

    it("passes when bubblewrap already works, or when the kernel does not restrict user namespaces", () => {
      expect(run({ consent: false, probes: [0] })).toMatchObject({ status: 0, parserCalls: "", installCalls: "", installed: false, probeCalls: 1 });
      for (const sysctl of ["0", "absent"]) expect(run({ consent: false, sysctl, probes: [1] })).toMatchObject({ status: 0, parserCalls: "", installCalls: "", probeCalls: 0 });
    });

    it("stages no profile file and carries no install or load command in the stage", () => {
      const { script, files } = render(false);
      expect(files.find((f) => f.path === BWRAP_APPARMOR_STAGING_FILE)).toBeUndefined();
      const lines = script.split("\n");
      const body = lines.slice(lines.findIndex((l) => l.startsWith("s_apparmor_run()")), lines.findIndex((l) => l.startsWith("s_apparmor()")) + 1).join("\n");
      expect(body).not.toMatch(/install|apparmor_parser|STAGING|apparmor\.d/);
      expect(body).toContain(BWRAP_PROBE);
      expect(lines.find((l) => l.startsWith("s_packages()"))).toMatch(/ && s_apparmor; \}$/);
    });
  });
});
