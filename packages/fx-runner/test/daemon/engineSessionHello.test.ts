import { RUNNER_CAPABILITIES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { createRunnerClient } from "../../src/daemon/client.js";
import { generateRunnerKey } from "../../src/keys.js";
import { RUNNER_BUILD_CAPABILITIES, RUNNER_PROTOCOL_VERSION, RUNNER_VERSION } from "../../src/version.js";

/**
 * D#845 ON-13b2 (Ruling 128.2): the capability ladder. `repo_token_refresh_v1` (D#845 ON-18) is the newest capability of all: it is the LAST of the build list, `engine_session_v1` is right before it, and an older cloud (one that refuses a capability name it does not know) loses the newest first. `platform_fact_v1` (not in the build list: it is added by the host's facts) still goes first, then `repo_token_refresh_v1`, then `engine_session_v1`, then `engine_carry_v1`, `gh_login_v1`, `twin_v1` and the rest. Every position is checked by index, never from the end.
 * A runner only says it on a host that has the whole session stack; that part is decided in `commands/run.ts` and tested with the composed daemon in `test/commands/run.test.ts` (both the host that has it and the host that has not).
 */
const hello = (capabilities: typeof RUNNER_BUILD_CAPABILITIES) => ({ protocol_version: RUNNER_PROTOCOL_VERSION, binary_version: RUNNER_VERSION, model_auth_present: false, isolation: "host_sandbox" as const, capabilities: [...capabilities] });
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

describe("the capability ladder", () => {
  it("repo_token_refresh_v1 is the last of the build list, engine_session_v1 right before it, and the protocol knows every name in it", () => {
    expect(RUNNER_BUILD_CAPABILITIES.indexOf("repo_token_refresh_v1")).toBe(RUNNER_BUILD_CAPABILITIES.length - 1);
    expect(RUNNER_BUILD_CAPABILITIES.indexOf("engine_session_v1")).toBe(RUNNER_BUILD_CAPABILITIES.indexOf("repo_token_refresh_v1") - 1);
    expect(RUNNER_BUILD_CAPABILITIES.indexOf("engine_session_v1")).toBe(RUNNER_BUILD_CAPABILITIES.indexOf("gh_login_v1") + 1);
    expect(RUNNER_BUILD_CAPABILITIES.filter((c) => c === "repo_token_refresh_v1")).toHaveLength(1);
    expect(RUNNER_BUILD_CAPABILITIES.filter((c) => c === "engine_session_v1")).toHaveLength(1);
    for (const c of RUNNER_BUILD_CAPABILITIES) expect(RUNNER_CAPABILITIES as readonly string[], c).toContain(c);
  });

  it("a cloud that does not know repo_token_refresh_v1 costs one retry, which drops it alone and keeps engine_session_v1 and every other capability", async () => {
    const { fetchFn, sent } = cloudRefusing((caps) => caps.includes("repo_token_refresh_v1"));
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn });
    expect(await client.hello(hello(RUNNER_BUILD_CAPABILITIES))).toEqual({ kind: "ok", dropped: ["repo_token_refresh_v1"] });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(RUNNER_BUILD_CAPABILITIES.filter((c) => c !== "repo_token_refresh_v1"));
    expect(sent[1]).toContain("engine_session_v1");
  });

  it("a cloud that does not know engine_session_v1 costs two retries, which drop repo_token_refresh_v1 and then it, and keep project_setup_v1, survey_public_v1 and every other capability", async () => {
    const { fetchFn, sent } = cloudRefusing((caps) => caps.includes("engine_session_v1"));
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn });
    expect(await client.hello(hello(RUNNER_BUILD_CAPABILITIES))).toEqual({ kind: "ok", dropped: ["repo_token_refresh_v1", "engine_session_v1"] });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(RUNNER_BUILD_CAPABILITIES.filter((c) => c !== "engine_session_v1" && c !== "repo_token_refresh_v1"));
    expect(sent[2]).toContain("survey_public_v1");
    expect(sent[2]).toContain("project_setup_v1");
  });

  it("a cloud that knows none of the newest drops them newest first, one retry each: repo_token_refresh_v1, engine_session_v1, gh_login_v1, twin_v1, project_setup_v1, survey_public_v1", async () => {
    const { fetchFn, sent } = cloudRefusing((caps) => caps.includes("survey_public_v1"));
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn });
    expect(await client.hello(hello(RUNNER_BUILD_CAPABILITIES))).toEqual({ kind: "ok", dropped: ["repo_token_refresh_v1", "engine_session_v1", "gh_login_v1", "twin_v1", "project_setup_v1", "survey_public_v1"] });
    expect(sent).toHaveLength(7);
    expect(sent[1]).toEqual(RUNNER_BUILD_CAPABILITIES.filter((c) => c !== "repo_token_refresh_v1"));
    expect(sent[6]).toEqual(RUNNER_BUILD_CAPABILITIES.filter((c) => c !== "repo_token_refresh_v1" && c !== "engine_session_v1" && c !== "gh_login_v1" && c !== "twin_v1" && c !== "project_setup_v1" && c !== "survey_public_v1"));
  });

  it("with the platform fact and the carry on the hello, the drop order is platform_fact_v1, repo_token_refresh_v1, engine_session_v1, engine_carry_v1, gh_login_v1, twin_v1 (by position)", async () => {
    const { fetchFn, sent } = cloudRefusing((caps) => caps.includes("twin_v1"));
    const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn });
    const full = [...RUNNER_BUILD_CAPABILITIES, "platform_fact_v1", "engine_carry_v1"] as typeof RUNNER_BUILD_CAPABILITIES;
    const answer = await client.hello(hello(full));
    expect(answer).toEqual({ kind: "ok", dropped: ["platform_fact_v1", "repo_token_refresh_v1", "engine_session_v1", "engine_carry_v1", "gh_login_v1", "twin_v1"] });
    const dropped = (answer as { dropped: string[] }).dropped;
    expect(dropped.indexOf("platform_fact_v1")).toBe(0);
    expect(dropped.indexOf("repo_token_refresh_v1")).toBe(1);
    expect(dropped.indexOf("engine_session_v1")).toBe(2);
    expect(sent).toHaveLength(7);
  });
});
