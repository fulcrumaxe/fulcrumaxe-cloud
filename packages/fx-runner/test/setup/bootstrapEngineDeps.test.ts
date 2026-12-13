import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOOTSTRAP, BOOTSTRAP_ENGINE_DEPS_EXIT, BOOTSTRAP_MIGRATE, COLDSTART, FINALIZE } from "../../src/setup/guestScripts.js";

/**
 * D#587 bug 90 (a clean server never passed "Install the engine"): the real BOOTSTRAP / BOOTSTRAP_MIGRATE / COLDSTART / FINALIZE scripts, run by `sh` with a stand-in `python3`. The stand-in makes a
 * virtual environment whose own `python3` records each `pip install`, so the test sees the order (deps before the engine's bootstrap), the file installed, and the PATH the engine's scripts run with. No network.
 * Not covered here (it cannot be faked faithfully): a real `python3 -m venv`, a real pip, and the engine's real scripts; those are the live run's.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Setup {
  root: string;
  W: string;
  S: string;
  log: string;
}

const STAND_IN = `#!/bin/sh
# the system python3: a venv is made by writing a python3 of its own that logs pip installs
case "$*" in
  *"-m venv "*)
    [ -z "$FX_TEST_VENV_FAILS" ] || exit 1
    for last; do :; done
    mkdir -p "$last/bin"
    printf '#!/bin/sh\\ncase "$*" in *"-m pip install"*) echo "pip $*" >>"$FX_TEST_LOG"; [ -z "$FX_TEST_PIP_FAILS" ] || exit 1 ;; esac\\nexit 0\\n' >"$last/bin/python3"
    chmod 755 "$last/bin/python3"
    exit 0 ;;
esac
exit 0
`;

function setup(files: Record<string, string>): Setup {
  const root = mkdtempSync(path.join(tmpdir(), "fx-bootdeps-"));
  dirs.push(root);
  const W = path.join(root, "work");
  const S = path.join(root, "stage");
  const bin = path.join(root, "bin");
  for (const d of [W, bin, path.join(S, "engine", "loop-bootstrap"), path.join(S, "engine", "scripts")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(bin, "python3"), STAND_IN);
  chmodSync(path.join(bin, "python3"), 0o755);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(S, "engine", name)), { recursive: true });
    writeFileSync(path.join(S, "engine", name), text);
  }
  const log = path.join(root, "events.log");
  writeFileSync(log, "");
  // the engine's bootstrap records whether the deps were installed when it started and which python3 it would call
  writeFileSync(path.join(S, "engine", "loop-bootstrap", "bootstrap.sh"), `#!/bin/sh\necho "engine-bootstrap pip-before=$(grep -c '^pip ' "$FX_TEST_LOG") python3=$(command -v python3)" >>"$FX_TEST_LOG"\nexit 0\n`);
  const git = (...a: string[]) => spawnSync("git", a, { cwd: W, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  git("init", "-q", "-b", "main");
  return { root, W, S, log };
}

function run(s: Setup, script: string, args: readonly string[], extra: Record<string, string> = {}) {
  return spawnSync("sh", ["-c", script, "fx-setup", s.W, s.S, ...args], {
    cwd: s.root,
    encoding: "utf8",
    env: { PATH: `${path.join(s.root, "bin")}:${process.env["PATH"] ?? ""}`, HOME: s.root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", FX_TEST_LOG: s.log, ...extra },
  });
}

const events = (s: Setup): string[] => readFileSync(s.log, "utf8").split("\n").filter((l) => l !== "");

describe("BOOTSTRAP installs the engine's Python dependencies before the engine's own bootstrap", () => {
  for (const [name, script] of [["BOOTSTRAP", BOOTSTRAP], ["BOOTSTRAP_MIGRATE", BOOTSTRAP_MIGRATE]] as const) {
    it(`${name}: pip installs the engine's root requirements into the setup's own venv first, and the engine's bootstrap finds that venv's python3 first on PATH`, () => {
      const s = setup({ "requirements.txt": "sqlalchemy\n" });
      const r = run(s, script, ["install", "acme/widgets"]);
      expect(r.status, r.stderr).toBe(0);
      const e = events(s);
      expect(e).toHaveLength(2);
      expect(e[0]).toBe(`pip -m pip install --disable-pip-version-check --no-input -r ${path.join(s.S, "engine", "requirements.txt")}`);
      expect(e[1]).toBe(`engine-bootstrap pip-before=1 python3=${path.join(s.S, "venv", "bin", "python3")}`);
      expect(existsSync(path.join(s.S, "venv", "bin", "python3"))).toBe(true);
    });
  }

  it("falls back to fx_engine/requirements.txt when the engine has no root file", () => {
    const s = setup({ "fx_engine/requirements.txt": "x\n" });
    const r = run(s, BOOTSTRAP, ["install", "acme/widgets"]);
    expect(r.status, r.stderr).toBe(0);
    expect(events(s)[0]).toContain(path.join(s.S, "engine", "fx_engine", "requirements.txt"));
  });

  it("a pip that fails ends BOOTSTRAP_ENGINE_DEPS_EXIT with its own sentence, and the engine's bootstrap never starts", () => {
    const s = setup({ "requirements.txt": "x\n" });
    const r = run(s, BOOTSTRAP, ["install", "acme/widgets"], { FX_TEST_PIP_FAILS: "1" });
    expect(r.status).toBe(BOOTSTRAP_ENGINE_DEPS_EXIT);
    expect(r.stderr).toContain("engine_deps_failed: pip install of the engine requirements failed");
    expect(events(s).some((l) => l.startsWith("engine-bootstrap"))).toBe(false);
  });

  it("a venv that cannot be made ends BOOTSTRAP_ENGINE_DEPS_EXIT and never starts pip or the engine", () => {
    const s = setup({ "requirements.txt": "x\n" });
    const r = run(s, BOOTSTRAP, ["install", "acme/widgets"], { FX_TEST_VENV_FAILS: "1" });
    expect(r.status).toBe(BOOTSTRAP_ENGINE_DEPS_EXIT);
    expect(r.stderr).toContain("engine_deps_failed: the virtual environment could not be made");
    expect(events(s)).toEqual([]);
  });

  it("an engine with no requirements file ends BOOTSTRAP_ENGINE_DEPS_EXIT instead of going on to an import check that cannot pass", () => {
    const s = setup({});
    const r = run(s, BOOTSTRAP, ["install", "acme/widgets"]);
    expect(r.status).toBe(BOOTSTRAP_ENGINE_DEPS_EXIT);
    expect(r.stderr).toContain("engine_deps_failed: the engine has no requirements file");
    expect(events(s)).toEqual([]);
  });

  it("the exit status is its own: it differs from success and from the missing-ensurepip status", () => {
    expect(BOOTSTRAP_ENGINE_DEPS_EXIT).not.toBe(0);
    expect(BOOTSTRAP_ENGINE_DEPS_EXIT).not.toBe(75);
  });
});

describe("COLDSTART and FINALIZE see the same venv python3 first", () => {
  // each script's first command that runs python3 is stood in by a marker program; only the PATH it sees matters
  for (const [name, script, args] of [["COLDSTART", COLDSTART, ["prog", "proj", "new", "private"]], ["FINALIZE", FINALIZE, ["0.4.9", "0 +0000", "HEAD"]]] as const) {
    it(`${name}: python3 on PATH is the setup's venv python3 once BOOTSTRAP made it, and the refusing gh shim is still first`, () => {
      const s = setup({ "requirements.txt": "x\n" });
      expect(run(s, BOOTSTRAP, ["install", "acme/widgets"]).status).toBe(0);
      const probe = `printf '%s\\n%s\\n' "$(command -v python3)" "$(command -v gh)" >"$FX_TEST_PROBE"; exit 0`;
      // swap the first real command after the prelude for the probe: the prelude is everything up to its PATH lines
      const prelude = script.split("\n").slice(0, script.split("\n").findIndex((l) => l.startsWith("if [ -x \"$S/venv/bin/python3\" ]")) + 1).join("\n");
      const out = path.join(s.root, "probe.txt");
      const r = run(s, `${prelude}\n${probe}`, args, { FX_TEST_PROBE: out });
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(out, "utf8").split("\n").slice(0, 2)).toEqual([path.join(s.S, "venv", "bin", "python3"), path.join(s.S, "shim", "gh")]);
    });
  }

  it("with no venv (a command run before any BOOTSTRAP) the PATH is left as it was", () => {
    const s = setup({});
    const probe = `printf '%s\\n' "$(command -v python3)" >"$FX_TEST_PROBE"`;
    const lines = COLDSTART.split("\n");
    const prelude = lines.slice(0, lines.findIndex((l) => l.startsWith("if [ -x \"$S/venv/bin/python3\" ]")) + 1).join("\n");
    const out = path.join(s.root, "probe.txt");
    const r = run(s, `${prelude}\n${probe}`, ["prog", "proj", "new", "private"], { FX_TEST_PROBE: out });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8").trim()).toBe(path.join(s.root, "bin", "python3"));
  });
});
