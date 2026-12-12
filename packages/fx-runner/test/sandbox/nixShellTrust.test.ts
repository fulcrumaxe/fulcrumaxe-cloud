/**
 * D#587 follow-up: the dev-shell view's `bwrap` comes only from a place root alone can change. `git` follows the same rule outside the Nix store and also accepts a store copy through the login's own profile links (behaviour pinned in `userOwnedTools.test.ts`); `nix` runs inside the view and keeps the plain path lookup.
 * Host facts are injected for made-up temp paths; the wiring test reads the source of `commands/run.ts`, because the daemon cannot be started here.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNixShell } from "../../src/daemon/nixShell.js";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { findTrustedBwrap, nixShellTools } from "../../src/sandbox/trustedBwrap.js";

type Facts = { uid: number; mode: number };
const ROOT_FILE: Facts = { uid: 0, mode: 0o100755 };
const made: string[] = [];
function toolDir(names: readonly string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxnixtrust-"));
  made.push(dir);
  for (const name of names) writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
  return dir;
}
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const ioWith = (stat: (t: string) => Facts | undefined) => trustIo({ testOnlyRealPath: (f) => f, testOnlySkipLinkWalk: true, stat: (t) => stat(t) ?? ROOT_FILE });
const good = toolDir(["bwrap", "nix", "git"]);
const bad = toolDir(["bwrap", "nix", "git"]);
const loginOwned = (t: string): Facts | undefined => (t === bad || t.startsWith(`${bad}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
const search = (...dirs: string[]) => dirs.join(path.delimiter);

describe("the dev-shell view's bwrap", () => {
  it("a login-owned copy earlier on the path is skipped; the trusted one later is used", () => {
    const tools = nixShellTools(search(bad, good), ioWith(loginOwned));
    expect(tools.bwrapBin).toBe(path.join(good, "bwrap"));
    expect(tools.refusal).toBeUndefined();
  });
  it("with no trusted copy there is no view program and one path-free sentence says why", () => {
    const tools = nixShellTools(search(bad), ioWith(loginOwned));
    expect(tools.bwrapBin).toBeUndefined();
    expect(tools.refusal).toBe("fx-runner: dev shells are off: bwrap is not owned by root: install the system package for it");
    expect(tools.refusal).not.toContain(bad);
  });
  it("no bwrap at all, or no nix to run in a view, is not a refusal (nothing was refused)", () => {
    const empty = toolDir([]);
    expect(nixShellTools(empty, ioWith(() => undefined)).refusal).toBeUndefined();
    const noNix = toolDir(["bwrap"]);
    expect(nixShellTools(noNix, ioWith((t) => (t.startsWith(noNix) ? { uid: 1000, mode: 0o100755 } : undefined))).refusal).toBeUndefined();
  });
  it("nix installed, bwrap absent: no refusal line, and the step skips the job with nix_view_unavailable, starting nothing", async () => {
    const nixOnly = toolDir(["nix", "git"]);
    const tools = nixShellTools(nixOnly, ioWith(() => undefined));
    expect(tools.nixBin).toBe(path.join(nixOnly, "nix"));
    expect(tools.bwrapBin).toBeUndefined();
    expect(tools.refusal).toBeUndefined();
    const started: string[] = [];
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "fxnixtrust-data-"));
    made.push(dataDir);
    const step = createNixShell({
      nixBin: tools.nixBin,
      bwrapBin: tools.bwrapBin,
      ...(tools.gitBin === undefined ? {} : { gitBin: tools.gitBin }),
      capture: async (command) => {
        started.push(command);
        return { code: 1, stdout: "", stderr: "" } as never;
      },
      dataDir,
      identity: async () => ({ user: "runner", groups: ["users"] }),
    });
    const lock = JSON.stringify({ version: 7, root: "root", nodes: { root: { inputs: { nixpkgs: "nixpkgs" } }, nixpkgs: { locked: { type: "github", narHash: "sha256-abc", rev: "1" } } } });
    expect(await step.prepare({ approved: true, sha: "a".repeat(40), source: { kind: "flake", mirrorDir: "/cache/mirrors/abc.git", lock } })).toEqual({ ok: false, skip: "nix_view_unavailable" });
    expect(started).toEqual([]);
  });
  it("nix keeps the plain lookup: it runs only inside the view", () => {
    const tools = nixShellTools(search(bad, good), ioWith(loginOwned));
    expect(tools.nixBin).toBe(path.join(bad, "nix"));
  });
  it("the NixOS system profile is accepted, and the same store program from anywhere else is not", () => {
    const profile = toolDir(["bwrap"]);
    const store = ["", "nix", "store"].join("/");
    const real = `${store}/abc-bubblewrap/bin/bwrap`;
    const stat = (t: string): Facts => (t === store ? { uid: 0, mode: 0o041775 } : t === real ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 });
    const mk = () => trustIo({ testOnlyRealPath: (t) => (path.basename(t) === "bwrap" ? real : t), testOnlySkipLinkWalk: true, stat, trustedStoreDirs: [profile], readHead: () => Buffer.from("#!/bi") });
    expect(findTrustedBwrap(profile, mk())).toEqual({ ok: true, bwrap: path.join(profile, "bwrap") });
    expect(findTrustedBwrap(bad, mk())).toMatchObject({ ok: false, missing: false, reason: expect.stringContaining("is in the Nix store") });
  });
  it("run.ts takes bwrap only through the trusted lookup (no plain lookup of bwrap is left)", () => {
    const source = readFileSync(path.join(__dirname, "../../src/commands/run.ts"), "utf8");
    expect(source).not.toMatch(/findTool\(\s*"bwrap"/);
    expect(source).toContain("nixShellTools(searchPath)");
    expect(source).toMatch(/appArmorBlocksUserns\(host\.sandbox, searchPath\)/);
    expect(source).toContain("createNixShell({ ...nixTools,");
    expect(source).toContain("ctx.out(nixTools.refusal)");
    expect(source).toContain("ctx.out(nixTools.gitRefusal)");
  });
});
