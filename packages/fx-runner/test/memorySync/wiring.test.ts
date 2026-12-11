import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, MEM_SYNC_CAPABILITY, type HelloMessage } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient, type RunnerClient } from "../../src/daemon/client.js";
import { createSessionRegistry } from "../../src/engineSession/registry.js";
import { generateRunnerKey } from "../../src/keys.js";
import { CYCLE_MS } from "../../src/memorySync/sync.js";
import { startStrictRunnerCloud, type StrictRunnerCloud } from "../helpers/strictRunnerCloud.js";
import { memoryFile, rig, type Rig } from "./rig.js";

/** D#601 memory sync: the client's three answers, the hello fallback, the loop's pace and what wakes it. */
let cloud: StrictRunnerCloud;
let client: RunnerClient;
const hello: HelloMessage = { protocol_version: CURRENT_PROTOCOL_VERSION, binary_version: "1.0.0", model_auth_present: false, isolation: "host_sandbox", capabilities: [MEM_SYNC_CAPABILITY] };
beforeEach(async () => {
  cloud = await startStrictRunnerCloud();
  const key = generateRunnerKey();
  cloud.trust(key.publicJwk);
  client = createRunnerClient({ origin: cloud.origin, key, now: () => new Date(), fetchFn: fetch });
});
afterEach(() => cloud.close());

describe("the memory-sync client", () => {
  it("an old cloud refuses the capability on the hello and the runner drops it alone", async () => {
    cloud.memorySync.oldCloud = true;
    expect(await client.hello(hello)).toEqual({ kind: "ok", dropped: [MEM_SYNC_CAPABILITY] });
    expect(await client.memorySync({ files: [], unsynced: 0 })).toEqual({ kind: "refused", code: "capability_missing" });
  });

  it("reads a 200, a 429 with the cloud's seconds, and a refusal, and never throws", async () => {
    await client.hello(hello);
    expect(await client.memorySync({ files: [], unsynced: 2 })).toEqual({ kind: "sent", reply: { stored: 0, already_known: 0, refused: 0, files: [] } });
    cloud.memorySync.rateLimitNext = 123;
    expect(await client.memorySync({ files: [], unsynced: 2 })).toEqual({ kind: "rate_limited", retryAfter: 123 });
    await cloud.close();
    expect(await client.memorySync({ files: [], unsynced: 2 })).toMatchObject({ kind: "error", status: 0 });
  });

  it("refuses to send a message the strict schema rejects, before any request", async () => {
    await client.hello(hello);
    const before = cloud.seen.length;
    const bad = { files: [{ name: "../../etc/passwd.md", sha256: "0".repeat(64), kind: "fact", body: "x" }], unsynced: 0 };
    expect(await client.memorySync(bad as never)).toEqual({ kind: "error", status: 0, code: "invalid_message" });
    expect(cloud.seen.length).toBe(before);
  });
});

describe("the loop", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });
  afterEach(() => r.close());

  it("looks every five minutes, and a kick looks at once", async () => {
    const stop = new AbortController();
    const running = r.sync.run(stop.signal);
    // The first look (the engine's) is over, and the loop is asleep on the manual clock, before Claude writes and time moves: time moved while the loop was still awaiting the reply would pass a sleep not yet asked for.
    await waitFor(() => r.cloud.memorySync.calls === 1 && r.clock.slept.length === 1);
    r.write("a.md", memoryFile("a", "found by the timer"));
    // the first look was the engine's; time moves five minutes and the loop looks again
    await r.clock.advance(CYCLE_MS + 1_000, 1_000);
    await waitFor(() => r.cloud.memorySync.taken.length === 1 && r.clock.slept.length === 2); // asleep again, so the jump and the kick land between cycles
    r.clock.jump(CYCLE_MS);
    r.write("b.md", memoryFile("b", "found by a kick"));
    r.sync.kick();
    await waitFor(() => r.cloud.memorySync.taken.length === 2);
    stop.abort();
    await running;
    expect(r.clock.slept.every((ms) => ms === CYCLE_MS)).toBe(true);
  });

  it("a session that ends kicks the sync; a clear that removed nothing does not", () => {
    let kicks = 0;
    const registry = createSessionRegistry(() => kicks++);
    registry.register({ repo_gh_id: 5, job_id: "j1", engine_version: undefined, fresh: false, channel: {} as never });
    registry.clear(5, "other-job");
    registry.clear(6);
    expect(kicks).toBe(0);
    registry.clear(5, "j1");
    expect(kicks).toBe(1);
  });
});

async function waitFor(done: () => boolean): Promise<void> {
  // Polls for a condition, not a duration: the limit is generous so a loaded machine only slows the test, never fails it.
  for (let i = 0; i < 4000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}
