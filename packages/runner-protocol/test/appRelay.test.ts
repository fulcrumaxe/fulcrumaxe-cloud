import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APP_BACKEND_TOKEN_AUDIENCE, APP_RELAY_ANSWER_MAX_REQUEST_BYTES, APP_RELAY_ANSWER_PATH, APP_RELAY_CLAIM_MAX, APP_RELAY_CLAIM_PATH, AppRelayAnswerRequest, AppRelayClaimReply } from "../src/index.js";

/** Forge FA-15: the relay's runner messages are closed. */
describe("app relay messages", () => {
  it("names the routes and the audience of a backend token", () => {
    const id = randomUUID();
    expect(APP_RELAY_CLAIM_PATH).toBe("/api/runner/app-relay/claim");
    expect(APP_RELAY_ANSWER_PATH(id)).toBe(`/api/runner/app-relay/calls/${id}/answer`);
    expect(APP_BACKEND_TOKEN_AUDIENCE(id.toUpperCase())).toBe(`fx-app-backend:${id}`);
  });
  it("takes an answer that is a status (with a type and a body) or one closed error word, and nothing else", () => {
    for (const ok of [{ status: 200 }, { status: 204, content_type: "text/plain", body_base64: "aGk=" }, { error: "backend_crashed" }, { error: "response_too_large" }]) expect(AppRelayAnswerRequest.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
    for (const bad of [{}, { status: 200, error: "backend_crashed" }, { error: "boom" }, { error: "backend_crashed", content_type: "x" }, { status: 99 }, { status: 600 }, { status: 200, headers: {} }, { status: 200, content_type: "x".repeat(201) }]) expect(AppRelayAnswerRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("bounds a claim reply to four calls and an answer request to 4 MiB of body", () => {
    const call = { call_id: randomUUID(), install_id: randomUUID(), generation: 1, method: "GET", path: "/x", body_base64: null, token: "t" };
    expect(AppRelayClaimReply.safeParse({ calls: Array.from({ length: APP_RELAY_CLAIM_MAX }, () => call) }).success).toBe(true);
    expect(AppRelayClaimReply.safeParse({ calls: Array.from({ length: APP_RELAY_CLAIM_MAX + 1 }, () => call) }).success).toBe(false);
    expect(AppRelayClaimReply.safeParse({ calls: [{ ...call, extra: 1 }] }).success).toBe(false);
    expect(AppRelayAnswerRequest.safeParse({ status: 200, body_base64: "A".repeat(Math.ceil((4 * 1024 * 1024) / 3) * 4 + 4) }).success).toBe(false);
    expect(APP_RELAY_ANSWER_MAX_REQUEST_BYTES).toBeGreaterThan(5_592_405);
  });
});
