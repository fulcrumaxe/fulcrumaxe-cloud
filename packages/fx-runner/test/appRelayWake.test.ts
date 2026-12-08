import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, type AppRelayClaimedCall, type HelloMessage } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient, type RunnerClient } from "../src/daemon/client.js";
import { createRelayForwarder, relayWakeCheck } from "../src/daemon/appRelayForwarder.js";
import { WakeTracker } from "../src/daemon/wake.js";
import { generateRunnerKey } from "../src/keys.js";
import { RUNNER_BUILD_CAPABILITIES } from "../src/version.js";
import { startStrictRunnerCloud, type StrictRunnerCloud } from "./helpers/strictRunnerCloud.js";

/**
 * Forge FA-15: the forwarder hears the cloud's wake route by itself. A real wake client against the strict fake cloud and a real `WakeTracker`
 * holding the grant, while nothing else asks the wake route (the main claim loop holding a job never does): a call queued at the cloud is claimed
 * within 2 seconds, and an idle account makes no claim.
 */
let cloud: StrictRunnerCloud;
let client: RunnerClient;
beforeEach(async () => {
  cloud = await startStrictRunnerCloud();
  const key = generateRunnerKey();
  cloud.trust(key.publicJwk);
  client = createRunnerClient({ origin: cloud.origin, key, now: () => new Date(), fetchFn: fetch });
});
afterEach(() => cloud.close());

const hello: HelloMessage = { protocol_version: CURRENT_PROTOCOL_VERSION, binary_version: "1.0.0", model_auth_present: false, isolation: "host_sandbox", capabilities: RUNNER_BUILD_CAPABILITIES.filter((c) => c !== "survey_v1" && c !== "survey_public_v1" && c !== "project_setup_v1" && c !== "twin_v1" && c !== "gh_login_v1" && c !== "engine_session_v1" && c !== "repo_token_refresh_v1") };

describe("the relay forwarder with a real wake client", () => {
  it("claims a queued call within 2 s of the account's wake epoch moving, and claims nothing while the epoch is still", async () => {
    cloud.wake.enabled = true;
    cloud.wake.epoch = 100;
    const reply = await client.hello(hello);
    if (reply.kind !== "ok" || reply.wake === undefined) throw new Error("the fake cloud sent no wake grant");
    const tracker = new WakeTracker(reply.wake); // the main loop never calls onWake here: it is holding a job
    const stop = new AbortController();
    const claimedAt: number[] = [];
    const queuedCall = (): AppRelayClaimedCall => ({ call_id: randomUUID(), install_id: randomUUID(), generation: 1, method: "GET", path: "/x", body_base64: null, token: "t" });
    let pending = false;
    const f = createRelayForwarder({
      stateDir: "/nonexistent-state",
      client: {
        appRelayClaim: async () => (claimedAt.push(Date.now()), { kind: "calls" as const, calls: pending ? ((pending = false), [queuedCall()]) : [] }),
        appRelayAnswer: async () => ({ kind: "recorded" as const }),
      },
      servable: () => new Map([["11111111-1111-4111-8111-111111111111", 1]]),
      request: async () => ({ kind: "error" as const, reason: "unreachable" as const }),
      now: () => Date.now(),
      wait: (ms, signal) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true }); }),
      say: () => undefined,
      signal: stop.signal,
      wakeCheck: relayWakeCheck(client, () => tracker.mode()),
    });
    const running = f.run();
    await new Promise((r) => setTimeout(r, 2300)); // the first claim (an install just started) and then a quiet stretch
    expect(claimedAt).toHaveLength(1);
    // The cloud queues a call and marks the account's work: the epoch moves.
    pending = true;
    const queuedAt = Date.now();
    cloud.wake.epoch = 101;
    const deadline = queuedAt + 2000;
    while (claimedAt.length < 2 && Date.now() < deadline + 500) await new Promise((r) => setTimeout(r, 25));
    stop.abort();
    await running;
    expect(claimedAt.length).toBeGreaterThanOrEqual(2);
    expect(claimedAt[1]! - queuedAt).toBeLessThanOrEqual(2000);
    // The wake route was asked by the forwarder itself (the fake counts those checks).
    expect(cloud.seen.filter((s) => s.path === "/api/runner/wake").length).toBeGreaterThanOrEqual(2);
  }, 15_000);
});
