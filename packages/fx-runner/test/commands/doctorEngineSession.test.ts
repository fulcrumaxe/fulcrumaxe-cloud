import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveRegistration } from "../../src/config.js";
import type { CommandContext } from "../../src/context.js";
import { doctorCommand, type DoctorHost } from "../../src/commands/doctor.js";
import { createClaudeKit } from "../../src/engines/claude/kit.js";
import { generateRunnerKey, saveRunnerKey } from "../../src/keys.js";
import { writeVmToken } from "../../src/credentials/vmToken.js";
import { setSetting } from "../../src/runnerSettings.js";
import type { ScopeSupport } from "../../src/sandbox/jobLimits.js";
import { makeFake, type Fake } from "../engines/claude/harness.js";
import { failing, fakeSandboxHost } from "../helpers/fakeSandboxHost.js";
import { testLaunch } from "../helpers/launch.js";
import { everyoneClosedTrust } from "../helpers/userTrust.js";

const SCOPES_OK: ScopeSupport = { ok: true, tools: { systemdRun: "/x/systemd-run", systemctl: "/x/systemctl", env: "/x/env", python3: "/x/python3" }, runtimeDir: "/run/user/1000" };
const HOST_PATH = process.env.PATH ?? "";
// A fake token, assembled from fragments so no token-shaped literal sits in the source.
const FAKE_TOKEN = ["sk-ant-", "oat01-", "DOCTORFAKE0123456789abcd"].join("");

// The state directory is created by this process, so the production ownership check sees its real uid (CI is not uid 1000).
const UID = process.getuid!();
let root: string;
let stateDir: string;
let fake: Fake;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fxr-doctorsess-"));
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
  saveRegistration(stateDir, { version: 1, cloud_origin: "https://cloud.example.test", runner_id: randomUUID(), account_id: randomUUID(), credential_mode: "subscription", jkt: key.jkt, registered_at: new Date().toISOString() } as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(fake.dir, { recursive: true, force: true });
});

async function doctor(extra: Partial<DoctorHost> = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const ctx: CommandContext = { stateDir, uid: UID, out: (l) => lines.push(l), err: (l) => lines.push(l), now: () => new Date(), fetchFn: (async () => new Response("", { status: 200 })) as typeof fetch };
  const host: DoctorHost = { platform: "linux", shellVars: [], engine: createClaudeKit(spawn, { launch: testLaunch(), trust: everyoneClosedTrust() }), home: root, sandbox: fakeSandboxHost(), scopeSupport: SCOPES_OK, closerSupport: { ok: true, python3: "python3" }, uid: UID, engineSupervise: true, ...extra };
  const code = await doctorCommand(ctx, host);
  return { code, out: lines.join("\n") };
}
const sessionLine = (out: string): string | undefined => out.split("\n").find((l) => l.includes("Engine session:"));

describe("doctor: the standard tier's engine session (D#587 bug 21 PR4)", () => {
  it("scope, supervisor and a stored token: PASS", async () => {
    writeVmToken(stateDir, UID, FAKE_TOKEN);
    expect(sessionLine((await doctor()).out)).toMatch(/^PASS .*lists a cloud engine session/);
  });

  it("no stored token: engine_session_unsupported names the token only, as an INFO line that never holds the token", async () => {
    const r = await doctor();
    const line = sessionLine(r.out) ?? "";
    expect(line).toMatch(/^INFO /);
    expect(line).toContain("engine_session_unsupported: this machine cannot hold a cloud engine session; missing token:");
    expect(line).toContain("fx-runner credentials set-vm-token");
    expect(line).not.toContain("missing scope");
    expect(r.out).not.toContain(FAKE_TOKEN);
  });

  it("the dev token variable counts only while the file is missing", async () => {
    expect(sessionLine((await doctor({ vmEnvToken: true })).out)).toMatch(/^PASS /);
  });

  it("the supervisor switched off: names the supervisor", async () => {
    writeVmToken(stateDir, UID, FAKE_TOKEN);
    const line = sessionLine((await doctor({ engineSupervise: false })).out) ?? "";
    expect(line).toContain("missing supervisor:");
    expect(line).toContain("FX_ENGINE_SUPERVISE is 0");
  });

  it("no scope support names the scope; with the other two missing all three are named in a fixed order", async () => {
    const noScope: ScopeSupport = { ok: false, reason: "no user manager" };
    writeVmToken(stateDir, UID, FAKE_TOKEN);
    expect(sessionLine((await doctor({ scopeSupport: noScope })).out)).toContain("missing scope:");
    rmSync(path.join(stateDir, "credentials"), { recursive: true, force: true });
    expect(sessionLine((await doctor({ scopeSupport: noScope, engineSupervise: false })).out)).toContain("missing scope, supervisor, token:");
  });

  it("not Linux, or set to the microVM engine, prints no such line", async () => {
    expect(sessionLine((await doctor({ platform: "darwin" })).out)).toBeUndefined();
    setSetting(stateDir, "sandbox_engine", "microvm");
    expect(sessionLine((await doctor()).out)).toBeUndefined();
  });

  it("a sandbox test that fails (AppArmor refusing bubblewrap) is a missing supervisor, the same answer the hello gives; restart is never asked for", async () => {
    writeVmToken(stateDir, UID, FAKE_TOKEN);
    const line = sessionLine((await doctor({ sandbox: fakeSandboxHost({ outcome: failing("bwrap: setting up uid map: Permission denied") }) })).out) ?? "";
    expect(line).toContain("missing supervisor:");
    expect(line).not.toMatch(/restart the runner/i);
    const none = sessionLine((await doctor()).out) ?? "";
    expect(none).toMatch(/^PASS /);
  });

  it("the token fix says no restart is needed", async () => {
    expect(sessionLine((await doctor()).out)).toContain("no restart is needed");
  });
});
