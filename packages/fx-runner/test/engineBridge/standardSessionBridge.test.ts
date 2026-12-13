import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startEngineBridge, type EngineBridge, type EngineBridgeDeps } from "../../src/engineBridge/daemon.js";
import { createEventsUploader } from "../../src/engineBridge/upload.js";
import { MODEL_PLACEHOLDER } from "../../src/engineSession/modelRelay.js";
import { generateRunnerKey } from "../../src/keys.js";
import { engineLine, fakeGuest, hostEventLine, INSTANCE_E, INSTANCE_H } from "../helpers/fakeGuestStreams.js";
import { manualClock } from "../helpers/manualClock.js";
import { startFakeCommands, type FakeCommands } from "../helpers/strictEngineCommands.js";
import { startStrictEngineIngest, type StrictEngineIngest } from "../helpers/strictEngineIngest.js";
import { compactSession, sessionJob, sessionRig, SESSION_REPO } from "../engineSession/sessionRig.js";

/**
 * D#587 bug 97: a standard-tier (unit) engine session that the signed start job started must show up in the bridge, which then forwards its events. The runner's wiring handed the session registry to the microVM handlers
 * only, so a running standard session was never listed (`repos: []`) and nothing reached the cloud. Here the start goes through the same handlers a start job does (unit tier, with a channel), and the registry it filled is
 * the one the bridge reads.
 */
let root: string;
let ingest: StrictEngineIngest;
let cmds: FakeCommands;
let bridge: EngineBridge | undefined;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "fx-bug97-"));
  mkdirSync(path.join(root, "runner"), { mode: 0o700 });
  mkdirSync(path.join(root, "x"), { mode: 0o700 });
  ingest = await startStrictEngineIngest();
  cmds = await startFakeCommands();
});
afterEach(async () => {
  await bridge?.stop();
  await ingest.close();
  await cmds.close();
  rmSync(root, { recursive: true, force: true });
});

describe("a started standard-tier session is bridged", () => {
  it("lists the session the start job registered and uploads its engine and host streams", async () => {
    const guest = fakeGuest((h) => (h["op"] === "stop" ? { ok: true, survivors: 0, token_wiped: true, pid: 2_000_000_000 } : { ok: true }));
    const r = sessionRig();
    r.tier = "unit";
    r.channel = guest.far;
    r.standardRelay = { check: () => undefined, placeholder: () => Buffer.from(MODEL_PLACEHOLDER, "latin1") };
    await r.run(sessionJob("engine_session_start", { at_sha: r.repo.commit, resume: false, operate_epoch: 1, engine_version: "1.2.3" }));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@created");
    expect(r.sessions.list().map((e) => e.repo_gh_id)).toEqual([SESSION_REPO]);

    guest.append("engine", engineLine(0) + engineLine(1));
    guest.append("events", hostEventLine(0) + hostEventLine(1));
    const key = generateRunnerKey();
    ingest.trust(key.publicJwk);
    cmds.trust(key.publicJwk);
    const clock = manualClock(Date.now());
    ingest.now = () => clock.now();
    cmds.now = () => clock.now();
    cmds.allowedRepos = [{ repo_gh_id: SESSION_REPO, full_name: "acme/widgets" }];
    cmds.controls.set(SESSION_REPO, { halt_epoch: 0, halted: false, operate_enabled: true });
    const cloud = { origin: cmds.origin, key, now: () => clock.now(), fetchFn: fetch };
    const ports = {
      halt: { handleControl: async () => undefined, readHostHandle: () => undefined, readHaltState: () => undefined },
      ceiling: { create: () => ({ run: async () => undefined, controlsChanged: () => undefined, status: () => null }) },
    };
    bridge = startEngineBridge({
      runnerStateDir: path.join(root, "runner"),
      uid: process.getuid?.(),
      clock,
      runnerVersion: "0.1.1",
      cloud,
      keyring: cmds.keyring,
      runnerId: cmds.runnerId,
      send: createEventsUploader({ ...cloud, origin: ingest.origin }),
      wakeEpoch: () => null,
      accepted: () => true,
      xdgRuntimeDir: path.join(root, "x"),
      secrets: () => [],
      ports,
      sessions: r.sessions,
      log: () => undefined,
    } as EngineBridgeDeps);
    expect(bridge.status().repos.map((x) => x.repo_gh_id)).toEqual([SESSION_REPO]);
    for (let i = 0; i < 120 && !(ingest.seqsOf(INSTANCE_E).length === 2 && ingest.seqsOf(INSTANCE_H).length === 2); i++) {
      await clock.advance(2000, 2000);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const since = Date.now(); !(ingest.seqsOf(INSTANCE_E).length === 2 && ingest.seqsOf(INSTANCE_H).length === 2) && Date.now() - since < 15_000; ) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bridge.status().repos[0]).toMatchObject({ repo_gh_id: SESSION_REPO, run: "running", reason: null });
    expect(ingest.seqsOf(INSTANCE_E)).toHaveLength(2);
    expect(ingest.seqsOf(INSTANCE_H)).toHaveLength(2);
  });
});

describe("run.ts wiring", () => {
  it("hands the one session registry to the handlers of both tiers", () => {
    const run = readFileSync(path.join(__dirname, "..", "..", "src", "commands", "run.ts"), "utf8");
    const calls = run.match(/createEngineSessionHandlers\(\{[^\n]*\n?[\s\S]*?\.\.\.sessionCommon/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) expect(call).toContain("sessions: sessionRegistry");
  });
});
