import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import pathMod from "node:path";
import { describe, expect, it } from "vitest";
import {
  BWRAP_COPY_DIR,
  BWRAP_COPY_PARENT_DIR,
  BWRAP_COPY_PATH,
  BWRAP_COPY_PROBE,
  BWRAP_COPY_PROFILE,
  BWRAP_COPY_PROFILE_PATH,
  BWRAP_COPY_PROFILE_STAGING_FILE,
  BWRAP_COPY_SOURCE,
  renderUserData,
} from "../src/userData.js";

interface WriteFile {
  path: string;
  content: string;
  permissions: string;
}
const BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const which = (tool: string): string => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const CP = which("cp");
const MKDIR = which("mkdir");
const TOOL_DIRS = [...new Set(["cp", "cmp", "rm", "cat", "mkdir"].map((t) => pathMod.dirname(which(t))))];
const SECRET = "fxrp_" + "AbCdEfGhIj".repeat(4);
const render = (consent: boolean | "absent" = true): { script: string; files: WriteFile[] } => {
  const text = renderUserData({ origin: "https://cloud.example.test", credentialMode: "subscription", token: { secret: SECRET, ttlSeconds: 1800, repoCount: 0 }, ...(consent === "absent" ? {} : { bwrapCopyConsent: consent }) });
  const files = JSON.parse(text.slice("#cloud-config\n".length)).write_files as WriteFile[];
  return { script: files.find((f) => f.path === "/usr/local/sbin/fx-bootstrap")!.content, files };
};
const stepLines = (script: string): string[] => {
  const lines = script.split("\n");
  return lines.slice(lines.findIndex((l) => l.startsWith("s_bwrapcopy_run()")), lines.findIndex((l) => l.startsWith("s_bwrapcopy()")) + 1);
};

describe("server bootstrap: the runner's bubblewrap copy (D#587 item 4)", () => {
  it("restates the runner's own copy path, mode, profile text and nested probe exactly (one source of truth: fx-runner's bwrapCopy.ts)", async () => {
    // Loaded by a computed path so this package's typecheck does not pull fx-runner in (it does not depend on it); the vitest run resolves it.
    const src = pathMod.join(__dirname, "..", "..", "fx-runner", "src", "setup", "bwrapCopy.ts");
    const copy = (await import(/* @vite-ignore */ src)) as {
      COPY_PARENT_DIR: string;
      COPY_DIR: string;
      COPY_PATH: string;
      COPY_MODE: number;
      COPY_PROFILE_PATH: string;
      renderCopyProfile: () => string;
      copyProbeArgv: () => string[];
    };
    expect(BWRAP_COPY_PARENT_DIR).toBe(copy.COPY_PARENT_DIR);
    expect(BWRAP_COPY_DIR).toBe(copy.COPY_DIR);
    expect(BWRAP_COPY_PATH).toBe(copy.COPY_PATH);
    expect(BWRAP_COPY_PROFILE_PATH).toBe(copy.COPY_PROFILE_PATH);
    expect(`${BWRAP_COPY_PROFILE.join("\n")}\n`).toBe(copy.renderCopyProfile());
    expect(BWRAP_COPY_PROBE).toBe(`runuser -u fx -- ${copy.copyProbeArgv().join(" ")} >/dev/null 2>&1`);
    const script = stepLines(render().script).join("\n");
    // The mode the script gives the copy is the mode the runner checks for.
    expect(copy.COPY_MODE.toString(8)).toBe("755");
    expect(script).toContain(`install -m 0755 -o root -g root ${BWRAP_COPY_SOURCE} ${copy.COPY_PATH}`);
    expect(script).toContain(`install -m 0644 -o root -g root ${BWRAP_COPY_PROFILE_STAGING_FILE} ${copy.COPY_PROFILE_PATH}`);
  });

  it("is off by default: without the customer's consent there is no copy step, no staged profile and no change to the package stage", () => {
    for (const consent of ["absent" as const, false]) {
      const { script, files } = render(consent);
      expect(files.some((f) => f.path === BWRAP_COPY_PROFILE_STAGING_FILE)).toBe(false);
      expect(script).not.toContain("s_bwrapcopy");
      expect(script).not.toContain("fx-runner-bwrap");
      expect(script).not.toContain(BWRAP_COPY_PATH);
      expect(script.split("\n").find((l) => l.startsWith("s_packages()"))).toMatch(/ && s_apparmor && s_userns; \}$/);
    }
    expect(render("absent")).toEqual(render(false));
  });

  it("stages the profile as a root-only-writable file and runs the step in stage 04 before the legacy profile step", () => {
    const { script, files } = render();
    const staged = files.find((f) => f.path === BWRAP_COPY_PROFILE_STAGING_FILE)!;
    expect(staged).toMatchObject({ permissions: "0644", content: `${BWRAP_COPY_PROFILE.join("\n")}\n` });
    expect(script.split("\n").find((l) => l.startsWith("s_packages()"))).toMatch(/ && s_bwrapcopy && s_apparmor && s_userns; \}$/);
    expect(script).not.toContain("sysctl -w");
  });

  it("matches the recorded template", () => {
    expect(stepLines(render().script).join("\n")).toMatchInlineSnapshot(`
      "s_bwrapcopy_run() {
        [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || return 0
        [ -f /root/.fx-bwrap-copy-profile ] || { echo "the staged profile /root/.fx-bwrap-copy-profile is missing (it is removed after a run); there is nothing to install or compare"; return 1; }
        [ -f /usr/bin/bwrap ] && [ ! -L /usr/bin/bwrap ] || { echo "no regular /usr/bin/bwrap to copy"; return 1; }
        if [ -e /etc/apparmor.d/fx-runner-bwrap ] || [ -L /etc/apparmor.d/fx-runner-bwrap ]; then
          cmp -s /etc/apparmor.d/fx-runner-bwrap /root/.fx-bwrap-copy-profile || { echo "/etc/apparmor.d/fx-runner-bwrap already exists with other content; not replacing it"; return 1; }
        fi
        install -d -m 0755 -o root -g root /usr/local/libexec /usr/local/libexec/fx-runner || return 1
        install -m 0755 -o root -g root /usr/bin/bwrap /usr/local/libexec/fx-runner/bwrap || return 1
        install -m 0644 -o root -g root /root/.fx-bwrap-copy-profile /etc/apparmor.d/fx-runner-bwrap && apparmor_parser -r /etc/apparmor.d/fx-runner-bwrap || return 1
        runuser -u fx -- /usr/local/libexec/fx-runner/bwrap --unshare-user --dev-bind / / --proc /proc -- /usr/local/libexec/fx-runner/bwrap --die-with-parent --new-session --unshare-pid --dev-bind / / --proc /proc -- true >/dev/null 2>&1 || { echo "the runner's bubblewrap copy cannot create nested user namespaces after loading /etc/apparmor.d/fx-runner-bwrap"; return 1; }
      }
      s_bwrapcopy() { s_bwrapcopy_run; rc=$?; rm -f /root/.fx-bwrap-copy-profile; return $rc; }"
    `);
  });

  interface Case {
    sysctl?: string;
    probeExit?: number;
    parserExit?: number;
    noSource?: boolean;
    /** A manual re-run: the staged profile is already gone. */
    noStaged?: boolean;
    /** Existing content of the profile file, when there is one. */
    existingProfile?: string;
  }
  // Runs the rendered step against stubs and a scratch tree: the paths are swapped for scratch ones, install does what it is told on the last two arguments and records every call.
  const run = (c: Case, twice = false): { status: number | null; out: string; installs: string[]; parserCalls: number; copy: string | undefined; profile: string | undefined; stagedLeft: boolean } => {
    const dir = mkdtempSync(pathMod.join(tmpdir(), "fx-bc-"));
    try {
      const bin = pathMod.join(dir, "bin");
      mkdirSync(bin);
      const stub = (name: string, body: string): void => {
        writeFileSync(pathMod.join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(pathMod.join(bin, name), 0o755);
      };
      const at = (p: string): string => pathMod.join(dir, p);
      const paths = { parent: at("libexec"), dir: at("libexec/fx-runner"), copy: at("libexec/fx-runner/bwrap"), source: at("usr-bin-bwrap"), profile: at("fx-runner-bwrap.profile"), staged: at("staged") };
      if (!c.noSource) writeFileSync(paths.source, "#!/bin/sh\nbwrap-binary\n");
      if (!c.noStaged) writeFileSync(paths.staged, `${BWRAP_COPY_PROFILE.join("\n")}\n`);
      if (c.existingProfile !== undefined) writeFileSync(paths.profile, c.existingProfile);
      const log = at("install.log");
      const parserLog = at("parser.log");
      stub("sysctl", c.sysctl === "absent" ? "exit 1" : `echo ${c.sysctl ?? "1"}`);
      stub("apparmor_parser", `echo "$@" >>${parserLog}; exit ${c.parserExit ?? 0}`);
      stub("runuser", `exit ${c.probeExit ?? 0}`);
      stub("install", `echo "$@" >>${log}; if [ "$1" = -d ]; then shift 7; ${MKDIR} -p "$@"; else dst=; for a in "$@"; do src=$dst; dst=$a; done; ${CP} "$src" "$dst"; fi`);
      const fn = stepLines(render().script)
        .join("\n")
        .replaceAll(BWRAP_COPY_PROFILE_STAGING_FILE, paths.staged)
        .replaceAll(BWRAP_COPY_PROFILE_PATH, paths.profile)
        .replaceAll(BWRAP_COPY_PARENT_DIR + " " + BWRAP_COPY_DIR, `${paths.parent} ${paths.dir}`)
        .replaceAll(BWRAP_COPY_PATH, paths.copy)
        .replaceAll(BWRAP_COPY_SOURCE, paths.source);
      // The nested probe is the stub's answer; the stub does not look at its arguments.
      const r = spawnSync(BASH, ["--norc", "--noprofile", "-c", `set -u\n${fn}\n${twice ? "s_bwrapcopy_run; " : ""}s_bwrapcopy`], { env: { PATH: [bin, ...TOOL_DIRS].join(":") }, encoding: "utf8" });
      return {
        status: r.status,
        out: r.stdout,
        installs: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [],
        parserCalls: existsSync(parserLog) ? readFileSync(parserLog, "utf8").split("\n").filter(Boolean).length : 0,
        copy: existsSync(paths.copy) ? readFileSync(paths.copy, "utf8") : undefined,
        profile: existsSync(paths.profile) ? readFileSync(paths.profile, "utf8") : undefined,
        stagedLeft: existsSync(paths.staged),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("does nothing on a host whose kernel does not restrict user namespaces, and still removes the staged profile", () => {
    for (const sysctl of ["0", "absent"]) expect(run({ sysctl })).toMatchObject({ status: 0, installs: [], parserCalls: 0, copy: undefined, profile: undefined, stagedLeft: false });
  });

  it("copies the distribution's bubblewrap, writes the profile, loads it and probes the copy", () => {
    const r = run({});
    expect(r).toMatchObject({ status: 0, parserCalls: 1, copy: "#!/bin/sh\nbwrap-binary\n", profile: `${BWRAP_COPY_PROFILE.join("\n")}\n`, stagedLeft: false });
    expect(r.installs.some((l) => l.startsWith("-m 0755 -o root -g root "))).toBe(true);
    // Every install names root as owner and group, and no mode has a set-user-id or a write bit for others.
    for (const l of r.installs) expect(l).toMatch(/-o root -g root/);
    expect(r.installs.join("\n")).not.toMatch(/-m [4267]/);
  });

  it("is idempotent: a second run leaves the same copy and the same profile", () => {
    const once = run({});
    const twice = run({}, true);
    expect(twice).toMatchObject({ status: 0, copy: once.copy, profile: once.profile, stagedLeft: false });
  });

  it("accepts a profile file that already holds exactly our text, and never writes over any other content", () => {
    expect(run({ existingProfile: `${BWRAP_COPY_PROFILE.join("\n")}\n` })).toMatchObject({ status: 0, parserCalls: 1 });
    const other = run({ existingProfile: "profile fx-runner-bwrap /usr/bin/bwrap {\n}\n" });
    expect(other.status).not.toBe(0);
    expect(other.out).toContain("already exists with other content");
    expect(other).toMatchObject({ parserCalls: 0, profile: "profile fx-runner-bwrap /usr/bin/bwrap {\n}\n", copy: undefined, stagedLeft: false });
  });

  it("a manual re-run after the staged profile was removed fails with an accurate reason and changes nothing, whatever the profile file holds", () => {
    for (const existingProfile of [undefined, `${BWRAP_COPY_PROFILE.join("\n")}\n`, "other\n"]) {
      const r = run({ noStaged: true, ...(existingProfile === undefined ? {} : { existingProfile }) });
      expect(r.status).not.toBe(0);
      expect(r.out).toContain("staged profile");
      expect(r.out).toContain("is missing");
      expect(r.out).not.toContain("other content");
      expect(r).toMatchObject({ parserCalls: 0, installs: [], copy: undefined, profile: existingProfile });
    }
  });

  it("fails the stage, with a named reason, when there is no bubblewrap to copy, the load fails, or the copy cannot nest", () => {
    const none = run({ noSource: true });
    expect(none.status).not.toBe(0);
    expect(none.out).toContain("no regular");
    expect(run({ parserExit: 1 }).status).not.toBe(0);
    const probe = run({ probeExit: 1 });
    expect(probe.status).not.toBe(0);
    expect(probe.out).toContain("cannot create nested user namespaces");
    expect(probe.stagedLeft).toBe(false);
  });
});
