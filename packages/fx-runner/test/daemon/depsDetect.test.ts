import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectDeps, MAX_SEARCH_DEPTH } from "../../src/daemon/depsDetect.js";

/** The runner's detect step gives the answers the cloud sandbox's does, over a real folder. */
let root: string;
let ws: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fx-detect-"));
  ws = path.join(root, "ws");
  mkdirSync(ws);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (name: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
  writeFileSync(path.join(ws, name), text);
};
const link = (name: string, text = "x\n"): void => {
  writeFileSync(path.join(root, "outside"), text);
  symlinkSync(path.join(root, "outside"), path.join(ws, name));
};
const cause = (code: string) => ({ kind: "cause", cause: code });

describe("detectDeps", () => {
  it.each(["pnpm-lock.yaml", "package-lock.json"])("a %s with text is a lockfile, whatever else is there", async (name) => {
    put(name);
    put("yarn.lock");
    expect(await detectDeps(ws)).toEqual({ kind: "lockfile" });
  });

  it("a lockfile over the size limit can never be installed", async () => {
    put("pnpm-lock.yaml");
    truncateSync(path.join(ws, "pnpm-lock.yaml"), 20 * 1024 * 1024 + 1);
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_oversized"));
  });

  it("a linked lockfile is not used, and an empty one is a missing one", async () => {
    link("package-lock.json");
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_linked"));
    rmSync(path.join(ws, "package-lock.json"));
    put("package-lock.json", "");
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_missing"));
  });

  it.each([["yarn.lock", "deps_yarn"], ["bun.lock", "deps_bun"], ["bun.lockb", "deps_bun"], ["npm-shrinkwrap.json", "deps_shrinkwrap"]])("%s alone is %s", async (name, code) => {
    put(name);
    expect(await detectDeps(ws)).toEqual(cause(code));
  });

  it("a lockfile only in a subfolder; one under node_modules or .git does not count", async () => {
    put("node_modules/a/package-lock.json");
    put(".git/yarn.lock");
    expect(await detectDeps(ws)).toEqual({ kind: "none" });
    put("web/pnpm-lock.yaml");
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_subfolder"));
  });

  it("nothing to install: no package.json, or ones that declare nothing (a BOM and empty lists included)", async () => {
    put("main.py");
    expect(await detectDeps(ws)).toEqual({ kind: "none" });
    put("package.json", '\uFEFF{"name":"a","dependencies":{},"workspaces":[]}');
    put("node_modules/b/package.json", '{"dependencies":{"x":"1"}}');
    expect(await detectDeps(ws)).toEqual({ kind: "none" });
  });

  it.each(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaces"])("a package.json that declares %s and no lockfile: the lockfile is missing", async (key) => {
    put("sub/package.json", JSON.stringify({ [key]: { x: "1" } }));
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_missing"));
  });

  it("a pnpm workspace file and no lockfile: missing", async () => {
    put("pnpm-workspace.yaml");
    expect(await detectDeps(ws)).toEqual(cause("deps_lockfile_missing"));
  });

  it("a search that cannot finish never says there is nothing: a linked, broken or oversized package.json, or a tree too deep", async () => {
    link("package.json", "{}");
    expect(await detectDeps(ws)).toEqual(cause("deps_project_unchecked"));
    rmSync(path.join(ws, "package.json"));
    put("package.json", "{");
    expect(await detectDeps(ws)).toEqual(cause("deps_project_unchecked"));
    put("package.json", `{"a":"${"x".repeat(1024 * 1024)}"}`);
    expect(await detectDeps(ws)).toEqual(cause("deps_project_unchecked"));
    rmSync(path.join(ws, "package.json"));
    put(`${"d/".repeat(MAX_SEARCH_DEPTH + 1)}f`);
    expect(await detectDeps(ws)).toEqual(cause("deps_project_unchecked"));
  });

  it("a folder link is not followed", async () => {
    mkdirSync(path.join(root, "other"));
    writeFileSync(path.join(root, "other", "package.json"), '{"dependencies":{"x":"1"}}');
    writeFileSync(path.join(root, "other", "yarn.lock"), "x");
    symlinkSync(path.join(root, "other"), path.join(ws, "linked"));
    expect(await detectDeps(ws)).toEqual({ kind: "none" });
  });

  it("a workspace that cannot be listed gets no answer", async () => {
    expect(await detectDeps(path.join(root, "absent"))).toBeUndefined();
  });
});
