import { describe, expect, it } from "vitest";
import { AppPublishReply } from "@fulcrumaxe/runner-protocol";
import { APP_PENDING_REVIEW_PATH, pendingUrlFor } from "../src/index.js";

const APP = "11111111-2222-4333-8444-555555555555";
const VERSION = "66666666-7777-4888-8999-000000000000";

/**
 * FE-07a: the review link `app-publish` answers with. The path is ONE constant: the Apps window (`custom-apps`) of the open Apps PR (#1647) is where an owner reviews a pending version, and
 * the link is checked on staging once that and FA-16 have merged. These tests pin its shape so a change to it is deliberate.
 */
describe("pending_url", () => {
  it("is the configured origin, the review path and the app and version ids as a query", () => {
    expect(APP_PENDING_REVIEW_PATH).toBe("/#/custom-apps");
    expect(pendingUrlFor("https://app.example.test", APP, VERSION)).toBe(`https://app.example.test/#/custom-apps?app=${APP}&version=${VERSION}`);
  });

  it("takes a trailing slash on the configured origin in stride, and refuses an origin that carries a path or query", () => {
    expect(pendingUrlFor("https://app.example.test/", APP, VERSION)).toBe(`https://app.example.test/#/custom-apps?app=${APP}&version=${VERSION}`);
    expect(() => pendingUrlFor("https://app.example.test/evil?x=1", APP, VERSION)).toThrow();
  });

  it("is refused (503 not_configured) when the origin is not configured", () => {
    expect(() => pendingUrlFor(undefined, APP, VERSION)).toThrow();
    expect(() => pendingUrlFor("not a url", APP, VERSION)).toThrow();
  });

  it("is part of the protocol reply, which refuses a reply without it", () => {
    const reply = { status: "pending", app_id: APP, version_id: VERSION, version_hash: "d".repeat(64), created: true, marketplace_submitted: false, pending_url: pendingUrlFor("https://app.example.test", APP, VERSION) };
    expect(AppPublishReply.safeParse(reply).success).toBe(true);
    const { pending_url: _drop, ...without } = reply;
    expect(AppPublishReply.safeParse(without).success).toBe(false);
    expect(AppPublishReply.safeParse({ ...reply, pending_url: "not a url" }).success).toBe(false);
  });
});
