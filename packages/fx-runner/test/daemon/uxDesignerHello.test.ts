import { describe, expect, it } from "vitest";
import { HelloMessage, RUNNER_CAPABILITIES, RUNNER_CAPABILITY_FOR_ROLE, UX_DESIGNER_CAPABILITY, type HelloMessage as Hello } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient } from "../../src/daemon/client.js";
import { generateRunnerKey } from "../../src/keys.js";
import { RUNNER_BUILD_CAPABILITIES, RUNNER_PROTOCOL_VERSION, RUNNER_VERSION } from "../../src/version.js";

// Bug 135: `ux_designer_v1` gates the `ux-designer` panel seat. A cloud older than the value refuses a hello that lists it; the runner says hello again without it, keeps everything else, and so is never offered the role.
const base: Hello = { protocol_version: RUNNER_PROTOCOL_VERSION, binary_version: RUNNER_VERSION, model_auth_present: false, isolation: "host_sandbox" };

function cloud(unknown: string[]) {
  const sent: string[][] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const caps = (JSON.parse(String(init.body)).capabilities ?? []) as string[];
    sent.push(caps);
    const refuse = caps.some((c) => unknown.includes(c));
    return new Response(JSON.stringify(refuse ? { error: { code: "invalid_message", message: "x" } } : {}), { status: refuse ? 400 : 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { client: createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn }), sent };
}

describe("ux_designer_v1 on the hello", () => {
  it("is a protocol capability that gates the ux-designer role, and a hello that lists it is a valid one", () => {
    expect(RUNNER_CAPABILITIES).toContain(UX_DESIGNER_CAPABILITY);
    expect(RUNNER_CAPABILITY_FOR_ROLE["ux-designer"]).toBe(UX_DESIGNER_CAPABILITY);
    expect(HelloMessage.safeParse({ ...base, capabilities: [...RUNNER_BUILD_CAPABILITIES, UX_DESIGNER_CAPABILITY] }).success).toBe(true);
  });

  it("a cloud that does not know it costs one retry that drops it alone and keeps every other capability", async () => {
    const { client, sent } = cloud([UX_DESIGNER_CAPABILITY]);
    const answer = await client.hello({ ...base, capabilities: [...RUNNER_BUILD_CAPABILITIES, UX_DESIGNER_CAPABILITY] });
    expect(answer).toEqual({ kind: "ok", dropped: [UX_DESIGNER_CAPABILITY] });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(UX_DESIGNER_CAPABILITY);
    expect(sent[1]).toEqual([...RUNNER_BUILD_CAPABILITIES]);
  });

  it("a cloud that knows it keeps it: one hello, nothing dropped", async () => {
    const { client, sent } = cloud([]);
    expect(await client.hello({ ...base, capabilities: [...RUNNER_BUILD_CAPABILITIES, UX_DESIGNER_CAPABILITY] })).toEqual({ kind: "ok" });
    expect(sent).toHaveLength(1);
  });
});
