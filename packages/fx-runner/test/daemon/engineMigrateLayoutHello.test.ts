import { ENGINE_MIGRATE_LAYOUT_CAPABILITY, PROJECT_SETUP_CAPABILITY, RUNNER_CAPABILITIES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { createRunnerClient } from "../../src/daemon/client.js";
import { generateRunnerKey } from "../../src/keys.js";
import { RUNNER_BUILD_CAPABILITIES, RUNNER_PROTOCOL_VERSION, RUNNER_VERSION } from "../../src/version.js";

/**
 * D#893 NS-C-B3 (a): `engine_migrate_layout_v1` is advertised beside the build list (`commands/run.ts`, on a host that can run setup jobs, so it never goes without `project_setup_v1`) and is the FIRST capability dropped when the cloud
 * refuses the hello: a cloud that does not know it costs one retry, which loses that capability alone, so the runner is never sent a layout move it cannot run, and every other capability stays.
 */
const hello = (capabilities: string[]) => ({ protocol_version: RUNNER_PROTOCOL_VERSION, binary_version: RUNNER_VERSION, model_auth_present: false, isolation: "host_sandbox" as const, capabilities: capabilities as typeof RUNNER_BUILD_CAPABILITIES });
const cloudRefusing = (refuses: (caps: string[]) => boolean): { fetchFn: typeof fetch; sent: string[][] } => {
  const sent: string[][] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const caps = (JSON.parse(String(init.body)).capabilities ?? []) as string[];
    sent.push(caps);
    const refuse = refuses(caps);
    return new Response(JSON.stringify(refuse ? { error: { code: "invalid_message", message: "x" } } : {}), { status: refuse ? 400 : 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchFn, sent };
};

describe("engine_migrate_layout_v1 on the hello", () => {
  it("is a protocol name, is not in the build list (it is advertised only where setup jobs can run), and needs project_setup_v1", () => {
    expect(RUNNER_CAPABILITIES).toContain(ENGINE_MIGRATE_LAYOUT_CAPABILITY);
    expect(RUNNER_BUILD_CAPABILITIES as readonly string[]).not.toContain(ENGINE_MIGRATE_LAYOUT_CAPABILITY);
    expect(RUNNER_BUILD_CAPABILITIES as readonly string[]).toContain(PROJECT_SETUP_CAPABILITY);
  });

  it("a cloud that does not know it costs one retry, which drops it alone and keeps project_setup_v1 and every other capability", async () => {
    const { fetchFn, sent } = cloudRefusing((caps) => caps.includes(ENGINE_MIGRATE_LAYOUT_CAPABILITY));
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn });
    const full = [...RUNNER_BUILD_CAPABILITIES, ENGINE_MIGRATE_LAYOUT_CAPABILITY];
    expect(await client.hello(hello(full))).toEqual({ kind: "ok", dropped: [ENGINE_MIGRATE_LAYOUT_CAPABILITY] });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([...RUNNER_BUILD_CAPABILITIES]);
    expect(sent[1]).toContain(PROJECT_SETUP_CAPABILITY);
  });
});
