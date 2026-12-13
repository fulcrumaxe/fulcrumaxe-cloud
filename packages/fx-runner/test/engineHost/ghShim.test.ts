import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findGh, ghShimScript, prepareGhShim } from "../../src/engineHost/ghShim.js";
import { tempDir } from "../helpers/tempTree.js";

/**
 * D#587 bug 98: the `gh` in front of an engine session's PATH. The real `gh` is faked here by a script that prints what it was given (its arguments and the `GH_TOKEN` it sees); the shim itself is the real one,
 * run by the real shell. What this cannot show: the real gh CLI using the token (see the PR's "Not run for real" list).
 */
const FAKE_GH = '#!/bin/sh\nprintf "args=%s token=%s" "$*" "${GH_TOKEN-unset}"\n';
const SENTINEL = "ghs_sentinel_shim_token_0123456789";

function setup() {
  const root = tempDir("fx-ghshim-");
  const realDir = path.join(root, "real");
  mkdirSync(realDir);
  writeFileSync(path.join(realDir, "gh"), FAKE_GH, { mode: 0o755 });
  chmodSync(path.join(realDir, "gh"), 0o755);
  const state = path.join(root, "state");
  mkdirSync(state, { mode: 0o700 });
  const tokenFile = path.join(root, "repo-token");
  const shim = prepareGhShim(state, `${path.join(root, "nowhere")}:${realDir}`);
  if (shim === undefined) throw new Error("no shim made");
  const run = (env: Record<string, string>, ...args: string[]): string => execFileSync(path.join(shim.shimDir, "gh"), args, { env: { PATH: process.env["PATH"] ?? "", ...env }, encoding: "utf8" });
  return { root, realDir, state, tokenFile, shim, run };
}

describe("the gh shim", () => {
  it("signs in with the token file's current content at every call and passes the arguments through", () => {
    const { tokenFile, run } = setup();
    writeFileSync(tokenFile, SENTINEL, { mode: 0o600 });
    expect(run({ FX_ENGINE_REPO_TOKEN_FILE: tokenFile }, "issue", "list", "--repo", "o/n")).toBe(`args=issue list --repo o/n token=${SENTINEL}`);
    writeFileSync(tokenFile, "ghs_sentinel_second_token", { mode: 0o600 });
    expect(run({ FX_ENGINE_REPO_TOKEN_FILE: tokenFile }, "api", "x")).toBe("args=api x token=ghs_sentinel_second_token");
  });

  it("leaves gh exactly as it was when the file is empty, missing, a link or not named", () => {
    const { root, tokenFile, run } = setup();
    writeFileSync(tokenFile, "", { mode: 0o600 });
    expect(run({ FX_ENGINE_REPO_TOKEN_FILE: tokenFile }, "x")).toBe("args=x token=unset");
    expect(run({ FX_ENGINE_REPO_TOKEN_FILE: path.join(root, "absent") }, "x")).toBe("args=x token=unset");
    expect(run({}, "x")).toBe("args=x token=unset");
    const link = path.join(root, "link");
    writeFileSync(path.join(root, "target"), SENTINEL);
    symlinkSync(path.join(root, "target"), link);
    expect(run({ FX_ENGINE_REPO_TOKEN_FILE: link }, "x")).toBe("args=x token=unset");
  });

  it("makes a 0700 directory and a 0700 file, replaces anything already at the names, and never finds itself as the real gh", () => {
    const { root, realDir, state, shim } = setup();
    expect(lstatSync(shim.shimDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.join(shim.shimDir, "gh")).mode & 0o777).toBe(0o700);
    expect(shim.realGh).toBe(path.join(realDir, "gh"));
    // the shim directory is on the PATH and holds an executable gh (the shim just made): the search must skip it and find the real one
    expect(findGh(`${shim.shimDir}:${realDir}`, shim.shimDir)).toBe(path.join(realDir, "gh"));
    // a second call with the shim directory already on the PATH still resolves the real gh, and a planted link is replaced, not followed
    rmSync(path.join(shim.shimDir, "gh"));
    symlinkSync(path.join(root, "decoy"), path.join(shim.shimDir, "gh"));
    const again = prepareGhShim(state, `${shim.shimDir}:${realDir}`);
    expect(again?.realGh).toBe(path.join(realDir, "gh"));
    expect(readdirSync(shim.shimDir)).toEqual(["gh"]);
    expect(lstatSync(path.join(shim.shimDir, "gh")).isFile()).toBe(true);
  });

  it("never writes the token to stderr or stdout beyond what the real gh itself prints, on success and when the real gh fails", () => {
    const { tokenFile, shim } = setup();
    writeFileSync(tokenFile, SENTINEL, { mode: 0o600 });
    const env = { PATH: process.env["PATH"] ?? "", FX_ENGINE_REPO_TOKEN_FILE: tokenFile };
    const ok = spawnSync(path.join(shim.shimDir, "gh"), ["x"], { env, encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stderr).toBe(""); // the stand-in gh prints the token on stdout only, to prove it saw it; the shim itself adds nothing to stderr
    // a real gh that fails and says nothing: the shim adds nothing to either stream and passes the exit code on
    const failing = setup();
    writeFileSync(path.join(failing.realDir, "gh"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    writeFileSync(failing.tokenFile, SENTINEL, { mode: 0o600 });
    const bad = spawnSync(path.join(failing.shim.shimDir, "gh"), ["x"], { env: { ...env, FX_ENGINE_REPO_TOKEN_FILE: failing.tokenFile }, encoding: "utf8" });
    expect(bad.status).toBe(7);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toBe("");
    // a token file that cannot be read (a directory) prints nothing either
    const unreadable = spawnSync(path.join(shim.shimDir, "gh"), ["x"], { env: { ...env, FX_ENGINE_REPO_TOKEN_FILE: path.dirname(tokenFile) }, encoding: "utf8" });
    expect(unreadable.stderr).toBe("");
  });

  it("is not made when no gh is on the PATH", () => {
    const root = tempDir("fx-ghshim-none-");
    mkdirSync(path.join(root, "empty"));
    expect(prepareGhShim(root, path.join(root, "empty"))).toBeUndefined();
    expect(findGh(undefined, root)).toBeUndefined();
    expect(findGh("relative/dir:", root)).toBeUndefined();
  });

  it("quotes the real gh's path and never holds a token", () => {
    const text = ghShimScript("/odd dir/it's/gh");
    expect(text).toContain(`exec '/odd dir/it'\\''s/gh' "$@"`);
    expect(text).not.toMatch(/ghs_|github_pat_/);
    expect(readFileSync(path.join(setup().shim.shimDir, "gh"), "utf8")).not.toContain(SENTINEL);
  });
});
