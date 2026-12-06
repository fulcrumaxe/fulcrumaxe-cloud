import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { APP_BACKEND_DESIRED_PATH, APP_BACKEND_FILE_PATH, APP_BACKEND_JOB_TOO_LARGE, AppBackendDesiredReply, AppBackendDesiredRequest, AppBackendFileRequest, ClaimIdleReply, HeartbeatReply, appBackendDesiredDigest } from "../src/index.js";

/** Forge FA-11b: the desired list, its digest, the file request, and the digest field on the claim and heartbeat replies. */
describe("app backend desired list and files", () => {
  const a = { install_id: randomUUID(), generation: 3 };
  const b = { install_id: randomUUID(), generation: 1 };
  it("names the routes", () => {
    expect(APP_BACKEND_DESIRED_PATH).toBe("/api/runner/app-backend/desired");
    expect(APP_BACKEND_FILE_PATH("j1")).toBe("/api/runner/app-backend/jobs/j1/file");
    expect(APP_BACKEND_JOB_TOO_LARGE).toMatch(/8 KiB/);
  });
  it("digests the list whatever its order, and moves on any change of an install or its generation", () => {
    const d = appBackendDesiredDigest([a, b]);
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(appBackendDesiredDigest([b, a])).toBe(d);
    expect(appBackendDesiredDigest([a, { ...b, generation: 2 }])).not.toBe(d);
    expect(appBackendDesiredDigest([a])).not.toBe(d);
    expect(appBackendDesiredDigest([])).not.toBe(d);
    expect(appBackendDesiredDigest([{ ...a, install_id: a.install_id.toUpperCase() }, b])).toBe(d);
  });
  it("holds the reply and the requests closed", () => {
    expect(AppBackendDesiredReply.safeParse({ digest: appBackendDesiredDigest([a]), installs: [a] }).success).toBe(true);
    for (const bad of [{ digest: "x", installs: [] }, { digest: appBackendDesiredDigest([]), installs: [{ ...a, extra: 1 }] }, { digest: appBackendDesiredDigest([]), installs: [{ ...a, generation: 0 }] }, { digest: appBackendDesiredDigest([]) }]) {
      expect(AppBackendDesiredReply.safeParse(bad).success).toBe(false);
    }
    expect(AppBackendDesiredRequest.safeParse({}).success).toBe(true);
    expect(AppBackendDesiredRequest.safeParse({ since: "x" }).success).toBe(false);
    expect(AppBackendFileRequest.safeParse({ path: "server-dist/main.js" }).success).toBe(true);
    for (const path of ["index.html", "server-dist/../x", "server-dist/-x", "/server-dist/x", "server-dist\\x"]) expect(AppBackendFileRequest.safeParse({ path }).success, path).toBe(false);
  });
  it("takes the digest on an idle claim and a heartbeat reply, and leaves both byte for byte what they were without it", () => {
    const digest = appBackendDesiredDigest([a]);
    expect(ClaimIdleReply.parse({ retry_after: 60, app_backend_digest: digest })).toEqual({ retry_after: 60, app_backend_digest: digest });
    expect(HeartbeatReply.parse({ continue: true, lease_expires_at: "2026-12-05T12:00:00Z", app_backend_digest: digest })).toMatchObject({ app_backend_digest: digest });
    expect(ClaimIdleReply.parse({ retry_after: 60 })).toEqual({ retry_after: 60 });
    expect(Object.keys(HeartbeatReply.parse({ continue: true, lease_expires_at: "2026-12-05T12:00:00Z" }))).toEqual(["continue", "lease_expires_at"]);
    expect(ClaimIdleReply.safeParse({ retry_after: 60, app_backend_digest: "short" }).success).toBe(false);
  });
});
