import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realPathOrUndefined } from "../../src/sandbox/probeHost.js";

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("realPathOrUndefined resolves like the kernel", () => {
  it("a link target holding .. after a directory link goes up from the directory the link led to, not from the link's own parent", () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "fx-realpath-")));
    mkdirSync(path.join(dir, "a/b"), { recursive: true });
    writeFileSync(path.join(dir, "a/c"), "kernel");
    writeFileSync(path.join(dir, "c"), "lexical");
    symlinkSync("a/b", path.join(dir, "dirlink"));
    // kernel: dirlink is a/b, so dirlink/../c is a/c; a lexical walk would answer ./c
    symlinkSync("dirlink/../c", path.join(dir, "filelink"));
    expect(realPathOrUndefined(path.join(dir, "filelink"))).toBe(path.join(dir, "a/c"));
  });
  it("a path that does not resolve is absent", () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "fx-realpath-")));
    expect(realPathOrUndefined(path.join(dir, "missing"))).toBeUndefined();
  });
});
