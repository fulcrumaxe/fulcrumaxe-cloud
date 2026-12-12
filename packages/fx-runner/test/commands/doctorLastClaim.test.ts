import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveRegistration } from "../../src/config.js";
import type { CommandContext } from "../../src/context.js";
import { doctorCommand, type DoctorHost } from "../../src/commands/doctor.js";
import { createClaimJournal } from "../../src/daemon/claimJournal.js";
import { createClaudeKit } from "../../src/engines/claude/kit.js";
import { generateRunnerKey, saveRunnerKey } from "../../src/keys.js";
import type { ScopeSupport } from "../../src/sandbox/jobLimits.js";
import { makeFake, type Fake } from "../engines/claude/harness.js";
import { fakeSandboxHost } from "../helpers/fakeSandboxHost.js";
import { testLaunch } from "../helpers/launch.js";
import { everyoneClosedTrust } from "../helpers/userTrust.js";

/** D#587 live E2E bug 20: the doctor's "Last wake" and "Last claim" lines over a record the claim journal wrote. */
const SCOPES_OK: ScopeSupport = { ok: true, tools: { systemdRun: "/x/systemd-run", systemctl: "/x/systemctl", env: "/x/env", python3: "/x/python3" }, runtimeDir: "/run/user/1000" };
const HOST_PATH = process.env.PATH ?? "";
const uid = process.getuid?.();

let root: string;
let stateDir: string;
let fake: Fake;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fxr-lastclaim-doctor-"));
  stateDir = path.join(root, "state");
  const toolbin = path.join(root, "toolbin");
  mkdirSync(toolbin);
  fake = makeFake();
  symlinkSync(fake.binary, path.join(toolbin, "claude"));
  for (const name of ["bwrap", "socat"]) {
    writeFileSync(path.join(toolbin, name), "#!/bin/sh\n");
    chmodSync(path.join(toolbin, name), 0o755);
  }
  vi.stubEnv("PATH", `${toolbin}:${HOST_PATH}`);
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) vi.stubEnv(name, "");
  const key = generateRunnerKey();
  saveRunnerKey(stateDir, key);
  saveRegistration(stateDir, { version: 1, cloud_origin: "https://cloud.example.test", runner_id: randomUUID(), account_id: randomUUID(), credential_mode: "subscription", jkt: key.jkt, registered_at: new Date().toISOString() });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(fake.dir, { recursive: true, force: true });
});

async function doctor(): Promise<string[]> {
  const lines: string[] = [];
  const now = new Date("2026-12-09T12:00:00.000Z");
  const fetchFn = (async () => new Response("", { status: 200, headers: { date: now.toUTCString() } })) as unknown as typeof fetch;
  const ctx: CommandContext = { stateDir, uid, out: (l) => lines.push(l), err: (l) => lines.push(l), now: () => now, fetchFn };
  const host: DoctorHost = {
    platform: "linux",
    shellVars: [],
    engine: createClaudeKit(spawn, { launch: testLaunch(), trust: everyoneClosedTrust() }),
    home: root,
    uid: 1000,
    userName: "alex",
    sandbox: fakeSandboxHost({ outcome: { code: 0, stdout: "Linger=yes\n", stderr: "", timedOut: false } }),
    scopeSupport: SCOPES_OK, closerSupport: { ok: true, python3: "/usr/bin/python3" },
  };
  await doctorCommand(ctx, host);
  return lines.filter((l) => /^INFO\s+Last (wake|claim):/.test(l));
}

describe("doctor: last wake and last claim", () => {
  it("says none recorded before the runner has claimed", async () => {
    expect(await doctor()).toEqual(["INFO  Last wake:         none recorded", "INFO  Last claim:        none recorded"]);
  });

  it("prints the record the claim loop kept: the wake source, the result and the time", async () => {
    const j = createClaimJournal({ stateDir, uid, now: () => Date.parse("2026-12-09T11:58:00.000Z"), say: () => undefined });
    j.note({ event: "wake_claim", reason: "epoch" });
    j.note({ event: "claimed", runId: "run-7", jobKind: "builder/build" });
    expect(await doctor()).toEqual(["INFO  Last wake:         epoch at 2026-12-09T11:58:00.000Z", "INFO  Last claim:        claimed builder/build run-7 at 2026-12-09T11:58:00.000Z"]);
  });

  it("prints a refusal with its code", async () => {
    const j = createClaimJournal({ stateDir, uid, now: () => Date.parse("2026-12-09T11:58:00.000Z"), say: () => undefined });
    j.note({ event: "refused", runId: "run-8", reason: "class_full" });
    expect((await doctor())[1]).toBe("INFO  Last claim:        refused class_full run-8 at 2026-12-09T11:58:00.000Z");
  });
});
