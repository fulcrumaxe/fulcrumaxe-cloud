import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UNPARK_PATHS, renderUnparkUserData, unparkScript, type UnparkPaths } from "../src/machines/unparkBoot.js";

/** D#845 MC-6b2: the boot of a machine started from a parked snapshot, run for real in a throwaway tree with stand-in programs. Never the real claude, gh or fx-runner. */
const SENTINEL = `fxrp_${"Q".repeat(40)}`;
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const REAL = (name: string): string => {
  const r = spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.stdout.trim();
};

interface World {
  root: string;
  paths: UnparkPaths;
  bin: string;
  home: string;
  calls: string;
  stdinSeen: string;
  /** One line per runuser call: `runuser <user> -- <command...>`. A command that does not appear here did not run as the service account. */
  runusers: string;
}

function world(opts: { registration?: string | null } = {}): World {
  const root = mkdtempSync(path.join(tmpdir(), "fx-unpark-boot-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  mkdirSync(bin);
  mkdirSync(path.join(home, ".fx-runner"), { recursive: true });
  const paths: UnparkPaths = { tokenFile: path.join(root, "unpark-token"), stateDir: path.join(home, ".fx-runner"), fxRunner: path.join(bin, "fx-runner"), log: path.join(root, "unpark.log"), script: path.join(root, "fx-unpark") };
  const calls = path.join(root, "calls.txt");
  const stdinSeen = path.join(root, "stdin.txt");
  const runusers = path.join(root, "runusers.txt");
  for (const tool of ["bash", "cat", "head", "sed", "stat", "rm", "tr"]) symlinkSync(REAL(tool), path.join(bin, tool));
  const realId = REAL("id");
  const stubs: Record<string, string> = {
    // runuser -u fx -- cmd ...: run cmd as the current user.
    runuser: `#!${REAL("bash")}\necho "runuser $2 -- \${*:4}" >>${runusers}\nshift 3\nexec "$@"\n`,
    id: `#!${REAL("bash")}\nif [ "$*" = "-u fx" ]; then echo 4242; else exec ${realId} "$@"; fi\n`,
    systemctl: `#!${REAL("bash")}\necho "systemctl $*" >>${calls}\n`,
    env: `#!${REAL("bash")}\nwhile [[ "\${1:-}" == *=* ]]; do shift; done\nexec "$@"\n`,
    "fx-runner": `#!${REAL("bash")}\necho "fx-runner $*" >>${calls}\ncat >${stdinSeen}\n[ -z "\${FAKE_REGISTER_FAIL:-}" ] || { echo "refused" >&2; exit 1; }\n`,
  };
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(path.join(bin, name), text, { mode: 0o755 });
    chmodSync(path.join(bin, name), 0o755);
  }
  if (opts.registration !== null) {
    const reg = opts.registration ?? JSON.stringify({ version: 1, cloud_origin: "https://cloud.example.test", runner_id: "r1", account_id: "a1", credential_mode: "subscription", jkt: "j", registered_at: "t" }, null, 2);
    writeFileSync(path.join(paths.stateDir, "registration.json"), reg, { mode: 0o600 });
    writeFileSync(path.join(paths.stateDir, "runner-key.pem"), "old-key", { mode: 0o600 });
  }
  // What the snapshot carries and the boot must leave alone (P-20): a repo checkout, the engine's state and the Claude sign-in.
  for (const [rel, text] of [["work/repo/README", "checkout"], [".autonomous-state/state.json", "engine"], [".claude/.credentials.json", "signin"]] as const) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), text, { mode: 0o600 });
  }
  writeFileSync(paths.tokenFile, SENTINEL, { mode: 0o600 });
  return { root, paths, bin, home, calls, stdinSeen, runusers };
}

function boot(w: World, script = unparkScript(w.paths), env: Record<string, string> = {}): { status: number | null; log: string } {
  writeFileSync(w.paths.script, script, { mode: 0o700 });
  // A private PATH: the stand-ins and links only. The real claude, gh and git-credential helpers must not be reachable from it.
  for (const bad of ["claude", "gh", "git-credential-store", "git-credential-cache"]) expect(existsSync(path.join(w.bin, bad))).toBe(false);
  const r = spawnSync(path.join(w.bin, "bash"), [w.paths.script], { env: { PATH: w.bin, ...env }, encoding: "utf8" });
  const log = existsSync(w.paths.log) ? readFileSync(w.paths.log, "utf8") : "";
  return { status: r.status, log: log + r.stdout + r.stderr };
}

const sentinelsKept = (w: World): void => {
  expect(readFileSync(path.join(w.home, "work/repo/README"), "utf8")).toBe("checkout");
  expect(readFileSync(path.join(w.home, ".autonomous-state/state.json"), "utf8")).toBe("engine");
  expect(readFileSync(path.join(w.home, ".claude/.credentials.json"), "utf8")).toBe("signin");
};

// Origins with no slash in them: only the host class of the pattern can refuse these.
const BAD_ORIGINS = ["https://cloud.example.test'x", "https://user@cloud.example.test", "https://Cloud.Example.Test", "https://cloud.example.test:123456", "https://cloud.example.test:"];

describe("renderUnparkUserData", () => {
  it("carries the code once, in a 0600 root file, and a 0700 script that runs at boot", () => {
    const text = renderUnparkUserData(SENTINEL);
    expect(text.startsWith("#cloud-config\n")).toBe(true);
    expect(text.split(SENTINEL).length - 1).toBe(1);
    const cfg = JSON.parse(text.slice("#cloud-config\n".length)) as { write_files: Array<{ path: string; owner: string; permissions: string; content: string }>; runcmd: string[][] };
    const code = cfg.write_files.find((f) => f.path === UNPARK_PATHS.tokenFile)!;
    expect(code).toMatchObject({ owner: "root:root", permissions: "0600", content: SENTINEL });
    const script = cfg.write_files.find((f) => f.path === UNPARK_PATHS.script)!;
    expect(script).toMatchObject({ owner: "root:root", permissions: "0700" });
    expect(script.content).not.toContain(SENTINEL);
    expect(cfg.runcmd).toEqual([["passwd", "-l", "root"], [UNPARK_PATHS.script]]);
    expect(Buffer.byteLength(text)).toBeLessThan(32 * 1024);
  });
  it("refuses anything that is not a provisioning token", () => {
    expect(() => renderUnparkUserData("nope")).toThrow();
    expect(() => renderUnparkUserData(`fxrp_${"a".repeat(39)}\n`)).toThrow();
  });
});

describe("unpark boot script", () => {
  it("registers with the code on standard input, drops the old registration, keeps the snapshot's state and deletes the code", () => {
    const w = world();
    const r = boot(w);
    expect(r.status).toBe(0);
    const calls = readFileSync(w.calls, "utf8");
    expect(calls).toContain("fx-runner register --code-stdin --credential-mode subscription --cloud-url https://cloud.example.test");
    expect(calls).not.toContain(SENTINEL);
    expect(readFileSync(w.stdinSeen, "utf8")).toBe(SENTINEL);
    expect(existsSync(path.join(w.paths.stateDir, "registration.json"))).toBe(false);
    expect(existsSync(path.join(w.paths.stateDir, "runner-key.pem"))).toBe(false);
    expect(calls).toContain("systemctl start user@4242.service");
    expect(calls.indexOf("stop fx-runner.service")).toBeLessThan(calls.indexOf("fx-runner register"));
    expect(calls.indexOf("fx-runner register")).toBeLessThan(calls.indexOf("restart fx-runner.service"));
    expect(existsSync(w.paths.tokenFile)).toBe(false);
    expect(r.log).not.toContain(SENTINEL);
    sentinelsKept(w);
  });

  it("runs the registration read, the state-file removal and the register as the service account", () => {
    const w = world();
    expect(boot(w).status).toBe(0);
    const lines = readFileSync(w.runusers, "utf8").split("\n").filter(Boolean);
    const state = w.paths.stateDir;
    expect(lines).toContain(`runuser fx -- head -c 4096 -- ${state}/registration.json`);
    expect(lines).toContain(`runuser fx -- rm -f -- ${state}/registration.json ${state}/runner-key.pem ${state}/register.lock`);
    expect(lines).toContain(`runuser fx -- ${w.paths.fxRunner} register --code-stdin --credential-mode subscription --cloud-url https://cloud.example.test`);
    // Every runuser call names the service account, never another user.
    for (const l of lines) expect(l.startsWith("runuser fx -- ")).toBe(true);
  });

  it("removes a link planted as a state file without touching what it points at", () => {
    const w = world();
    const outside = path.join(w.root, "outside");
    mkdirSync(outside);
    const regDecoy = path.join(outside, "reg-decoy");
    const keyDecoy = path.join(outside, "key-decoy");
    const regText = readFileSync(path.join(w.paths.stateDir, "registration.json"), "utf8");
    writeFileSync(regDecoy, regText, { mode: 0o600 });
    writeFileSync(keyDecoy, "decoy-key", { mode: 0o600 });
    rmSync(path.join(w.paths.stateDir, "registration.json"));
    rmSync(path.join(w.paths.stateDir, "runner-key.pem"));
    symlinkSync(regDecoy, path.join(w.paths.stateDir, "registration.json"));
    symlinkSync(keyDecoy, path.join(w.paths.stateDir, "runner-key.pem"));
    expect(boot(w).status).toBe(0);
    for (const f of ["registration.json", "runner-key.pem"]) expect(() => lstatSync(path.join(w.paths.stateDir, f))).toThrow();
    expect(readFileSync(regDecoy, "utf8")).toBe(regText);
    expect(readFileSync(keyDecoy, "utf8")).toBe("decoy-key");
    expect(existsSync(w.paths.tokenFile)).toBe(false);
    sentinelsKept(w);
  });

  it("keeps everything else in the directory a linked state directory points at", () => {
    const w = world();
    const target = path.join(w.root, "outside-state");
    renameSync(w.paths.stateDir, target);
    symlinkSync(target, w.paths.stateDir);
    writeFileSync(path.join(target, "other.txt"), "keep", { mode: 0o600 });
    expect(boot(w).status).toBe(0);
    expect(readFileSync(path.join(target, "other.txt"), "utf8")).toBe("keep");
    expect(readFileSync(w.stdinSeen, "utf8")).toBe(SENTINEL);
    expect(existsSync(w.paths.tokenFile)).toBe(false);
    sentinelsKept(w);
  });

  it("deletes the code and keeps it out of every log when register fails", () => {
    const w = world();
    const r = boot(w, undefined, { FAKE_REGISTER_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(existsSync(w.paths.tokenFile)).toBe(false);
    expect(r.log).not.toContain(SENTINEL);
    expect(readFileSync(w.calls, "utf8")).not.toContain("restart fx-runner.service");
    sentinelsKept(w);
  });

  it("never follows a link at the code path", () => {
    const w = world();
    const decoy = path.join(w.root, "decoy");
    writeFileSync(decoy, SENTINEL, { mode: 0o600 });
    rmSync(w.paths.tokenFile);
    symlinkSync(decoy, w.paths.tokenFile);
    const r = boot(w);
    expect(r.status).not.toBe(0);
    expect(r.log).toContain("is a link");
    expect(existsSync(w.calls) ? readFileSync(w.calls, "utf8") : "").not.toContain("register");
    expect(readFileSync(decoy, "utf8")).toBe(SENTINEL);
    expect(existsSync(path.join(w.paths.stateDir, "registration.json"))).toBe(true);
    expect(r.log).not.toContain(SENTINEL);
  });

  it("refuses a code file that others can read, a missing one, and a registration that names no usable cloud", () => {
    const loose = world();
    chmodSync(loose.paths.tokenFile, 0o644);
    expect(boot(loose).status).not.toBe(0);
    expect(existsSync(loose.calls) ? readFileSync(loose.calls, "utf8") : "").not.toContain("register");

    const missing = world();
    rmSync(missing.paths.tokenFile);
    expect(boot(missing).status).not.toBe(0);

    for (const reg of [null, "{not json", JSON.stringify({ cloud_origin: "http://cloud.example.test", credential_mode: "subscription" }), JSON.stringify({ cloud_origin: "https://cloud.example.test", credential_mode: "root" }), JSON.stringify({ cloud_origin: "https://cloud.example.test/x'; id; '", credential_mode: "api_key" }), ...BAD_ORIGINS.map((o) => JSON.stringify({ cloud_origin: o, credential_mode: "subscription" })), "a".repeat(64 * 1024)]) {
      const w = world({ registration: reg });
      const r = boot(w);
      expect(r.status).not.toBe(0);
      expect(existsSync(w.calls) ? readFileSync(w.calls, "utf8") : "").not.toContain("fx-runner register");
      expect(existsSync(w.paths.tokenFile)).toBe(false);
      expect(r.log).not.toContain(SENTINEL);
      sentinelsKept(w);
    }
  });
});
