import { createHash } from "node:crypto";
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
  const paths: UnparkPaths = { tokenFile: path.join(root, "unpark-token"), stateDir: path.join(home, ".fx-runner"), fxRunner: path.join(bin, "fx-runner"), log: path.join(root, "unpark.log"), script: path.join(root, "fx-unpark"), bypassFile: path.join(root, "unpark-bypass") };
  const calls = path.join(root, "calls.txt");
  const stdinSeen = path.join(root, "stdin.txt");
  const runusers = path.join(root, "runusers.txt");
  for (const tool of ["bash", "cat", "head", "sed", "stat", "rm", "tr", "mktemp", "mv", "sh"]) symlinkSync(REAL(tool), path.join(bin, tool));
  const realId = REAL("id");
  const stubs: Record<string, string> = {
    // runuser -u fx -- cmd ...: run cmd as the current user.
    runuser: `#!${REAL("bash")}\necho "runuser $2 -- \${*:4}" >>${runusers}\nshift 3\nexec "$@"\n`,
    id: `#!${REAL("bash")}\nif [ "$*" = "-u fx" ]; then echo 4242; else exec ${realId} "$@"; fi\n`,
    systemctl: `#!${REAL("bash")}\necho "systemctl $*" >>${calls}\n`,
    env: `#!${REAL("bash")}\nwhile [[ "\${1:-}" == *=* ]]; do echo "env-set \${1%%=*} \${1#*=}" >>${calls}; shift; done\nexec "$@"\n`,
    "fx-runner": `#!${REAL("bash")}\necho "fx-runner $*" >>${calls}\n[ "\${1:-}" != register ] || cat >${stdinSeen}\n[ -z "\${FAKE_REGISTER_FAIL:-}" ] || { echo "refused" >&2; exit 1; }\n`,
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

const BYPASS = "Zq9Xw7Lm3Np5Rt1Vb8Kd2Hs6Jf4Gc0Ya";
describe("unpark user_data: protection bypass (staging only, D#587)", () => {
  const cfgOf = (text: string) => JSON.parse(text.slice("#cloud-config\n".length)) as { write_files: Array<{ path: string; owner: string; permissions: string; content: string }>; runcmd: string[][] };
  const TOKEN = `fxrp_${"AbCdEfGhIj".repeat(4)}`;

  it("absent: byte-for-byte what it was before the option existed", () => {
    const text = renderUnparkUserData(TOKEN);
    // Digest of the unchanged function's output on this input.
    expect(createHash("sha256").update(text).digest("hex")).toBe("5d7440eb4fbb0f6d6e45ed4e3e7c74d779d749763d1f5e040466c71ed68ab793");
    expect(Buffer.byteLength(text)).toBe(2579);
    expect(renderUnparkUserData(TOKEN, undefined)).toBe(text);
    expect(text).not.toMatch(/bypass/i);
  });

  it("set: a root-only file OUTSIDE the service account's home holds it, nothing else does, and no write_files entry is under /home/fx", () => {
    const text = renderUnparkUserData(SENTINEL, BYPASS);
    expect(text.split(BYPASS)).toHaveLength(2);
    const cfg = cfgOf(text);
    expect(cfg.write_files.find((f) => f.path === "/root/.fx-unpark-bypass")).toEqual({ path: "/root/.fx-unpark-bypass", owner: "root:root", permissions: "0600", content: BYPASS });
    expect(cfg.write_files.filter((f) => f.content.includes(BYPASS))).toHaveLength(1);
    // cloud-init writes as root and follows links: nothing it writes may sit where fx can plant one.
    expect(cfg.write_files.filter((f) => f.path.startsWith("/home/fx"))).toEqual([]);
    expect(JSON.stringify(cfg.runcmd)).not.toContain(BYPASS);
    expect(cfg.write_files.find((f) => f.path === UNPARK_PATHS.script)!.content).not.toContain(BYPASS);
  });

  it("refuses a malformed secret without naming it", () => {
    for (const bad of ["", "short", "has space in it 123456789", "q'uote0123456789ab"]) {
      let message = "";
      try { renderUnparkUserData(SENTINEL, bad); } catch (e) { message = String((e as Error).message); }
      expect(message).toMatch(/bypass secret is not in the expected form/);
      if (bad.length > 4) expect(message).not.toContain(bad);
    }
  });

  const withBypass = (w: World, mode = 0o600): void => writeFileSync(w.paths.bypassFile!, BYPASS, { mode });

  it("the boot script, run for real, installs the file as fx, registers and rewrites the service unit with its PATH, removes the root copy, and never prints, passes or logs the secret", () => {
    const w = world();
    withBypass(w);
    const target = path.join(w.paths.stateDir, "bypass");
    const r = boot(w, unparkScript(w.paths, true));
    expect(r.status, r.log).toBe(0);
    const calls = readFileSync(w.calls, "utf8");
    expect(calls).toContain(`env-set FX_RUNNER_PROTECTION_BYPASS_FILE ${target}`);
    expect(calls.indexOf("fx-runner register")).toBeGreaterThan(-1);
    // The unit is written again after the register, with the path, before the restart.
    expect(calls.indexOf("fx-runner service install")).toBeGreaterThan(calls.indexOf("fx-runner register"));
    expect(calls.indexOf("fx-runner service install")).toBeLessThan(calls.indexOf("restart fx-runner.service"));
    expect(calls.match(/env-set FX_RUNNER_PROTECTION_BYPASS_FILE/g)).toHaveLength(2);
    expect(lstatSync(target).isFile()).toBe(true);
    expect(lstatSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toBe(BYPASS);
    expect(existsSync(w.paths.bypassFile!)).toBe(false);
    expect(readFileSync(w.runusers, "utf8")).toContain("sh -c");
    for (const text of [calls, r.log, readFileSync(w.stdinSeen, "utf8"), readFileSync(w.runusers, "utf8")]) expect(text).not.toContain(BYPASS);
  });

  it("a link fx planted at the target is replaced by a plain 0600 file and its target is left unchanged", () => {
    const w = world();
    withBypass(w);
    const decoy = path.join(w.root, "decoy");
    writeFileSync(decoy, "root-file", { mode: 0o644 });
    const target = path.join(w.paths.stateDir, "bypass");
    symlinkSync(decoy, target);
    const r = boot(w, unparkScript(w.paths, true));
    expect(r.status, r.log).toBe(0);
    expect(readFileSync(decoy, "utf8")).toBe("root-file");
    expect(lstatSync(decoy).mode & 0o777).toBe(0o644);
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(lstatSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toBe(BYPASS);
  });

  it("refuses a root bypass file that is a link, missing, or readable by others, before registering anything", () => {
    for (const how of ["link", "missing", "mode"] as const) {
      const w = world();
      if (how === "link") { const real = path.join(w.root, "real"); writeFileSync(real, BYPASS, { mode: 0o600 }); symlinkSync(real, w.paths.bypassFile!); }
      if (how === "mode") withBypass(w, 0o644);
      const r = boot(w, unparkScript(w.paths, true));
      expect(r.status, how).toBe(1);
      expect(r.log, how).toMatch(/the bypass file|no bypass file/);
      expect(existsSync(w.calls) ? readFileSync(w.calls, "utf8") : "", how).not.toContain("fx-runner register");
      expect(existsSync(path.join(w.paths.stateDir, "bypass")), how).toBe(false);
    }
  });

  it("without the option the script sets nothing", () => {
    const w = world();
    const r = boot(w);
    expect(r.status).toBe(0);
    expect(readFileSync(w.calls, "utf8")).not.toContain("env-set FX_RUNNER_PROTECTION_BYPASS_FILE");
    expect(unparkScript(w.paths)).toBe(unparkScript(w.paths, false));
    expect(unparkScript(w.paths)).not.toMatch(/bypass/i);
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
