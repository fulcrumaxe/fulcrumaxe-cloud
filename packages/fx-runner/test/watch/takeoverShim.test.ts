/**
 * D#587 (CWE-426), the take-over path: the person's resumed session runs the job's own sandbox settings, and the CLI starts `bwrap` and `socat` by name from its PATH, so the take-over environment gets the runner's own
 * link directory at the FRONT of its PATH, the same as a job's. These tests run the real `takeoverPaneCommand`, take the environment the engine would build from what it was given (`cleanEnv` over the passed options), and
 * resolve the tools by name the way the CLI does. A copy planted earlier on the host PATH must lose; a link directory that cannot be made safely, or a tool with no root-owned copy, means no session.
 */
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveRegistration } from "../../src/config.js";
import type { CommandContext } from "../../src/context.js";
import { takeoverPaneCommand } from "../../src/commands/watchPane.js";
import { cleanEnv, type CleanEnvOptions, type CredentialMode } from "../../src/job/cleanEnv.js";
import { shimDirOf } from "../../src/sandbox/toolShims.js";
import { writeEntry } from "../../src/watch/layout.js";
import { watchTestHost } from "./takeoverShimHost.js";

const RUN = "3f6c1a52-8d0e-4b7a-9c14-0a5e6d2b7f38";
let root: string;
let stateDir: string;
let planted: string;
let trusted: string;

function toolDir(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  for (const tool of ["bwrap", "socat"]) {
    writeFileSync(path.join(dir, tool), "#!/bin/sh\n");
    chmodSync(path.join(dir, tool), 0o755);
  }
  return dir;
}
function firstOnPath(name: string, pathValue: string): string | undefined {
  for (const dir of pathValue.split(":")) {
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return path.join(dir, name);
    } catch {
      // not here
    }
  }
  return undefined;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "fxr-tk-"));
  stateDir = path.join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  planted = toolDir("planted");
  trusted = toolDir("trusted");
  saveRegistration(stateDir, { version: 1, cloud_origin: "https://cloud.example.test", runner_id: randomUUID(), account_id: randomUUID(), credential_mode: "subscription", jkt: "k".repeat(43), registered_at: new Date().toISOString() });
  writeEntry(stateDir, { run_id: RUN, role: "executor", repo: "acme/app", started: "2026-10-08T10:00:00.000Z", taken_over: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type Taken = { envOptions: CleanEnvOptions; credentials: CredentialMode };
function takeOver(pathValue: string, plantedDirs: readonly string[]): { taken: Taken[]; run: () => Promise<number> } {
  vi.stubEnv("PATH", pathValue);
  const taken: Taken[] = [];
  const host = watchTestHost(plantedDirs, (input) => taken.push(input as unknown as Taken));
  const ctx: CommandContext = { stateDir, out: () => undefined, err: () => undefined, now: () => new Date(), fetchFn: fetch };
  return { taken, run: () => takeoverPaneCommand(new Map([["run", RUN]]), ctx, host) };
}

describe("the take-over environment resolves bwrap and socat to the trusted copies", () => {
  it("with a planted copy early on the PATH and the trusted one later, the first bwrap and socat in the take-over environment are the runner's links to the trusted copies", async () => {
    const t = takeOver([planted, trusted, "/usr/bin"].join(":"), [planted]);
    expect(await t.run()).toBe(0);
    expect(t.taken).toHaveLength(1);
    const env = cleanEnv(t.taken[0]!.credentials, t.taken[0]!.envOptions);
    for (const name of ["bwrap", "socat"]) {
      const first = firstOnPath(name, env["PATH"]!);
      expect(first, name).toBe(path.join(shimDirOf(stateDir), name));
      expect(realpathSync(first!), name).toBe(path.join(trusted, name));
    }
  });

  it("control: with no link directory in front the planted copy is what a by-name lookup finds in the same PATH", async () => {
    const t = takeOver([planted, trusted, "/usr/bin"].join(":"), [planted]);
    await t.run();
    const { frontPathDirs: _dropped, ...without } = t.taken[0]!.envOptions;
    expect(firstOnPath("bwrap", cleanEnv(t.taken[0]!.credentials, without)["PATH"]!)).toBe(path.join(planted, "bwrap"));
  });

  it("a state directory the runner cannot make a safe link directory in refuses the take-over with the path-free sentence, and starts nothing", async () => {
    chmodSync(stateDir, 0o770);
    const t = takeOver([planted, trusted, "/usr/bin"].join(":"), [planted]);
    await expect(t.run()).rejects.toThrow(/^the job sandbox is off: the runner's own tool directory could not be made safely; the take-over is not started$/);
    expect(t.taken).toEqual([]);
  });

  it("a sandbox tool that has only a login-owned copy refuses the take-over, and starts nothing", async () => {
    const t = takeOver(planted, [planted]);
    await expect(t.run()).rejects.toThrow(/the job sandbox is off: .*; the take-over is not started$/);
    expect(t.taken).toEqual([]);
  });
});
