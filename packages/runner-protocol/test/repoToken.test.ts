import { describe, expect, it } from "vitest";
import { CODE_PUSH_TOKEN_PATH, CodePushTokenMessage, CodePushTokenReply, REPO_TOKEN_PATH, REPO_TOKEN_STOP_PATH, RepoTokenMessage, RepoTokenReply, RepoTokenStopMessage, RepoTokenStopReply, SetupPushTokenReply } from "../src/machineJobs.js";
import { ENGINE_TWO_REPO_CAPABILITY, REPO_TOKEN_REFRESH_CAPABILITY, RUNNER_CAPABILITIES } from "../src/job.js";

const ID = "11111111-1111-4111-8111-111111111111";

/** D#845 ON-18: the repo-token route's strict message and reply. */
describe("the repo token messages", () => {
  it("the path is the engine route, and the capability that gates it is a known one", () => {
    expect(REPO_TOKEN_PATH).toBe("/api/runner/engine/repo-token");
    expect(RUNNER_CAPABILITIES).toContain(REPO_TOKEN_REFRESH_CAPABILITY);
  });
  it("the message is exactly a repository id and a session id: an extra key, a missing key, a bad id or a bad uuid is refused", () => {
    expect(RepoTokenMessage.safeParse({ repo_gh_id: 12, session_id: ID }).success).toBe(true);
    for (const bad of [{ repo_gh_id: 12 }, { session_id: ID }, { repo_gh_id: 12, session_id: ID, owner: "x" }, { repo_gh_id: 0, session_id: ID }, { repo_gh_id: -1, session_id: ID }, { repo_gh_id: 1.5, session_id: ID }, { repo_gh_id: 2 ** 60, session_id: ID }, { repo_gh_id: "12", session_id: ID }, { repo_gh_id: 12, session_id: "abc" }, { repo_gh_id: 12, session_id: null }, {}]) {
      expect(RepoTokenMessage.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it("the reply is a token and an expiry, nothing else, and is the setup push's shape", () => {
    expect(RepoTokenReply).not.toBe(SetupPushTokenReply);
    // no `identity` reads as the app's (an older cloud, or an app project); the field is closed to app and personal
    expect(RepoTokenReply.parse({ token: "ghs_x", expires_at: "2026-11-27T20:00:00.000Z" }).identity).toBe("app");
    for (const identity of ["app", "personal"]) expect(RepoTokenReply.parse({ token: "ghs_x", expires_at: "2026-11-27T20:00:00.000Z", identity }).identity).toBe(identity);
    for (const identity of ["team", "", null, 1]) expect(RepoTokenReply.safeParse({ token: "ghs_x", expires_at: "2026-11-27T20:00:00.000Z", identity }).success, String(identity)).toBe(false);
    // the setup push's reply is untouched and still refuses the field (an older runner parses the repo token reply the same way)
    expect(SetupPushTokenReply.safeParse({ token: "ghs_x", expires_at: "2026-11-27T20:00:00.000Z", identity: "personal" }).success).toBe(false);
    for (const bad of [{ token: "", expires_at: "2026-11-27T20:00:00.000Z" }, { token: "t".repeat(513), expires_at: "2026-11-27T20:00:00.000Z" }, { token: "t", expires_at: "tomorrow" }, { token: "t", expires_at: "2026-11-27T20:00:00.000Z", permissions: {} }, { token: "t" }]) {
      expect(RepoTokenReply.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("the repo token stop report messages", () => {
  it("is its own path, takes the token route's strict message, and answers recorded or already, nothing else", () => {
    expect(REPO_TOKEN_STOP_PATH).toBe("/api/runner/engine/repo-token-stop");
    expect(REPO_TOKEN_STOP_PATH).not.toBe(REPO_TOKEN_PATH);
    expect(RepoTokenStopMessage).toBe(RepoTokenMessage);
    for (const result of ["recorded", "already"]) expect(RepoTokenStopReply.safeParse({ result }).success).toBe(true);
    for (const bad of [{ result: "done" }, { result: "recorded", extra: 1 }, {}, { result: null }, "recorded"]) expect(RepoTokenStopReply.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

/** D#845 TR-3: the optional `code` of the repo-token reply, the code push token route's messages, and the capability that gates both. */
describe("the two-repo code token messages", () => {
  const AT = "2026-11-27T20:00:00.000Z";
  it("`code` is optional and strict: absent reads as the old shape, present is a token and an expiry and nothing else", () => {
    const old = RepoTokenReply.parse({ token: "ghs_x", expires_at: AT });
    expect(old).not.toHaveProperty("code");
    const both = RepoTokenReply.parse({ token: "ghs_x", expires_at: AT, code: { token: "ghs_y", expires_at: AT } });
    expect(both.code).toEqual({ token: "ghs_y", expires_at: AT });
    for (const bad of [{ token: "", expires_at: AT }, { token: "t".repeat(513), expires_at: AT }, { token: "t", expires_at: "tomorrow" }, { token: "t", expires_at: AT, permissions: {} }, { token: "t" }, {}]) {
      expect(RepoTokenReply.safeParse({ token: "ghs_x", expires_at: AT, code: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(RepoTokenReply.safeParse({ token: "ghs_x", expires_at: AT, code: null }).success).toBe(false);
  });
  it("the capability is a known one, the push token route is its own path, and its message is the repo-token route's (it cannot name a repository)", () => {
    expect(ENGINE_TWO_REPO_CAPABILITY).toBe("engine_two_repo_v1");
    expect(RUNNER_CAPABILITIES).toContain(ENGINE_TWO_REPO_CAPABILITY);
    expect(CODE_PUSH_TOKEN_PATH).toBe("/api/runner/engine/code-push-token");
    expect(CODE_PUSH_TOKEN_PATH).not.toBe(REPO_TOKEN_PATH);
    expect(CodePushTokenMessage).toBe(RepoTokenMessage);
    expect(CodePushTokenMessage.safeParse({ repo_gh_id: 12, session_id: "11111111-1111-4111-8111-111111111111", repo: "evil/other" }).success).toBe(false);
  });
  it("the push token reply is a token and an expiry, nothing else", () => {
    expect(CodePushTokenReply.safeParse({ token: "ghs_x", expires_at: AT }).success).toBe(true);
    for (const bad of [{ token: "ghs_x", expires_at: AT, identity: "app" }, { token: "ghs_x" }, { token: "", expires_at: AT }, { token: "ghs_x", expires_at: AT, code: {} }]) expect(CodePushTokenReply.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
