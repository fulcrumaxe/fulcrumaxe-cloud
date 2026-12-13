import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOOTSTRAP, BOOTSTRAP_MISSING_ENSUREPIP_EXIT } from "../../src/setup/guestScripts.js";

/**
 * The real BOOTSTRAP script, run by `sh` with a stand-in `python3` first on the path: a guest whose python3 lacks the `ensurepip` module (an Ubuntu server without python3-venv) ends with a
 * named exit status before the engine's own bootstrap is ever started.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(missing: "ensurepip" | "none") {
  const root = mkdtempSync(path.join(tmpdir(), "fx-bootpy-"));
  dirs.push(root);
  const W = path.join(root, "work");
  const S = path.join(root, "stage");
  const bin = path.join(root, "bin");
  for (const d of [W, bin, path.join(S, "engine", "loop-bootstrap")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(bin, "python3"), `#!/bin/sh\ncase "$*" in *"import ${missing}"*) exit 1 ;; *"-m venv "*) for last; do :; done; mkdir -p "$last/bin"; printf '#!/bin/sh\\nexit 0\\n' >"$last/bin/python3"; chmod 755 "$last/bin/python3" ;; esac\nexit 0\n`);
  chmodSync(path.join(bin, "python3"), 0o755);
  writeFileSync(path.join(S, "engine", "requirements.txt"), "x\n");
  writeFileSync(path.join(S, "engine", "loop-bootstrap", "bootstrap.sh"), "#!/bin/sh\necho engine-ran >&2\nexit 0\n");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: W, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  git("init", "-q", "-b", "main");
  return spawnSync("sh", ["-c", BOOTSTRAP, "fx-setup", W, S, "install", "acme/widgets"], { cwd: root, encoding: "utf8", env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
}

describe("BOOTSTRAP and the python modules the engine's deps step needs", () => {
  it("without ensurepip (venv itself importable) it ends BOOTSTRAP_MISSING_ENSUREPIP_EXIT, names python3-venv, and never starts the engine", () => {
    const r = run("ensurepip");
    expect(r.status).toBe(BOOTSTRAP_MISSING_ENSUREPIP_EXIT);
    expect(r.stderr).toContain("python3-venv");
    expect(r.stderr).not.toContain("engine-ran");
  });
  it("with ensurepip present the engine's bootstrap runs", () => {
    const r = run("none");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("engine-ran");
  });
});
