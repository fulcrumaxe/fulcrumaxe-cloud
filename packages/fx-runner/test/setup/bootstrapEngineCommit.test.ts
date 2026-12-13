import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOOTSTRAP, BOOTSTRAP_MIGRATE, bootstrapArgs } from "../../src/setup/guestScripts.js";

/**
 * The pinned engine commit reaches the engine's bootstrap as `LOOP_BOOTSTRAP_ENGINE_COMMIT`: the real scripts run by `sh`, a stand-in engine `bootstrap.sh` that prints the variable.
 * It travels as an argument, only when it is 40 lowercase hex characters.
 */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(script: string, args: readonly string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "b51c-"));
  dirs.push(root);
  const W = path.join(root, "work");
  const S = path.join(root, "stage");
  const bin = path.join(root, "bin");
  for (const d of [W, bin, path.join(S, "engine", "loop-bootstrap")]) mkdirSync(d, { recursive: true });
  // a venv is made by writing a python3 of its own; the engine's requirements file is present (BOOTSTRAP installs it before the engine's bootstrap)
  writeFileSync(path.join(bin, "python3"), `#!/bin/sh\ncase "$*" in *"-m venv "*) for last; do :; done; mkdir -p "$last/bin"; printf '#!/bin/sh\\nexit 0\\n' >"$last/bin/python3"; chmod 755 "$last/bin/python3" ;; esac\nexit 0\n`);
  writeFileSync(path.join(S, "engine", "requirements.txt"), "x\n");
  chmodSync(path.join(bin, "python3"), 0o755);
  writeFileSync(path.join(S, "engine", "loop-bootstrap", "bootstrap.sh"), '#!/bin/sh\nif [ "${LOOP_BOOTSTRAP_ENGINE_COMMIT+set}" = set ]; then echo "commit=[$LOOP_BOOTSTRAP_ENGINE_COMMIT]"; else echo "commit=unset"; fi\n');
  const env = { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: W, env });
  return spawnSync("sh", ["-c", script, "fx-setup", W, S, ...args], { cwd: root, encoding: "utf8", env });
}

describe("bootstrapArgs", () => {
  it("adds the commit only when it is 40 lowercase hex characters", () => {
    expect(bootstrapArgs("b", "o/n", SHA)).toEqual(["b", "o/n", SHA]);
    expect(bootstrapArgs("b", "o/n")).toEqual(["b", "o/n"]);
    for (const bad of ["", SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, `${SHA.slice(1)}g`, `${SHA.slice(1)};`, `${SHA}\n`, "$(id)"]) expect(bootstrapArgs("b", "o/n", bad)).toEqual(["b", "o/n"]);
  });
});

describe.each([["BOOTSTRAP", BOOTSTRAP], ["BOOTSTRAP_MIGRATE", BOOTSTRAP_MIGRATE]])("%s and LOOP_BOOTSTRAP_ENGINE_COMMIT", (_name, script) => {
  it("passes a pinned commit into the engine's environment", () => {
    const r = run(script, bootstrapArgs("install", "acme/widgets", SHA));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`commit=[${SHA}]`);
  });
  it("leaves it unset when no commit is pinned", () => {
    const r = run(script, bootstrapArgs("install", "acme/widgets"));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("commit=unset");
  });
  it("refuses a malformed value even if one reaches the guest as an argument", () => {
    for (const bad of [SHA.toUpperCase(), SHA.slice(1), `${SHA.slice(1)}z`, "$(touch pwned)aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ""]) {
      const r = run(script, ["install", "acme/widgets", bad]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("commit=unset");
    }
  });
});
