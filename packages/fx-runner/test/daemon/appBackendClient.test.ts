import { describe, expect, it } from "vitest";
import { APP_BACKEND_STATE_PATH } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient } from "../../src/daemon/client.js";
import { generateRunnerKey } from "../../src/keys.js";
import { signedAppJob } from "../helpers/machineJobFixture.js";

/** Forge FA-11c: the client's two app backend calls, strict on what it sends and on what it believes. */
function clientAnswering(status: number, body: unknown) {
  const seen: Array<{ url: string; body: string }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), body: String(init.body ?? "") });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { client: createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn }), seen };
}
const errorBody = (code: string): unknown => ({ error: { code, message: "x" } });
const INSTALL = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";

describe("machineJobClaim", () => {
  it("hands an app backend job over as such; an extra field on the reply is an invalid reply", async () => {
    const signed = signedAppJob();
    expect(await clientAnswering(200, { signed_job: signed }).client.machineJobClaim()).toEqual({ kind: "app_job", signedJob: signed });
    expect(await clientAnswering(200, { signed_job: signed, extra: 1 }).client.machineJobClaim()).toMatchObject({ kind: "error", code: "invalid_reply" });
  });
});

describe("appBackendState", () => {
  it("sends the closed report to the install's own path", async () => {
    const ok = clientAnswering(200, { recorded: true });
    expect(await ok.client.appBackendState(INSTALL, { state: "failed", code: "unsupported" })).toEqual({ kind: "recorded" });
    expect(ok.seen[0]!.url).toBe(`https://cloud.example.test${APP_BACKEND_STATE_PATH(INSTALL)}`);
    expect(JSON.parse(ok.seen[0]!.body)).toEqual({ state: "failed", code: "unsupported" });
  });
  it("takes a 404 as nothing to retry, and any other refusal as a call error", async () => {
    expect(await clientAnswering(404, errorBody("not_found")).client.appBackendState(INSTALL, { state: "stopped", code: "none" })).toEqual({ kind: "recorded" });
    expect(await clientAnswering(500, errorBody("x")).client.appBackendState(INSTALL, { state: "stopped", code: "none" })).toMatchObject({ kind: "error", status: 500 });
    expect(await clientAnswering(200, { recorded: false }).client.appBackendState(INSTALL, { state: "stopped", code: "none" })).toMatchObject({ kind: "error", code: "invalid_reply" });
  });
  it("never sends a report outside the closed enums or for an install id that is not a UUID", async () => {
    const never = clientAnswering(200, { recorded: true });
    expect(await never.client.appBackendState(INSTALL, { state: "failed", code: "boom", log: "x" } as never)).toMatchObject({ kind: "error", code: "invalid_message" });
    expect(await never.client.appBackendState("../x", { state: "stopped", code: "none" })).toMatchObject({ kind: "error", code: "invalid_message" });
    expect(never.seen).toEqual([]);
  });
});
