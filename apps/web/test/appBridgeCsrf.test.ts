import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@fx/core/src/auth/session";
import { middleware } from "../middleware";

/**
 * D#473 FA-05a, C1: the apps bridge endpoint is a cookie-authenticated POST, so the existing CSRF step is what keeps another site from driving it. Run through the real
 * middleware with the headers a browser sends (not a mocked request). The dispatcher itself is covered in packages/api/test/app-bridge.pg.test.ts.
 */
const PATH = "https://example.test/api/v1/app-installs/0b5c3f0e-4f6e-4d57-9a53-0d0f9a6a1c11/calls";

function bridgePost(headers: Record<string, string>): NextRequest {
  return new NextRequest(PATH, {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE_NAME}=x`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ op: "runs.list", args: {}, bundle_sha256: "0".repeat(64) }),
  });
}

describe("the apps bridge endpoint and the CSRF step", () => {
  it.each([
    ["cross-site", { "sec-fetch-site": "cross-site" }],
    ["same-site (another install's origin under the same registrable domain)", { "sec-fetch-site": "same-site" }],
    ["no Sec-Fetch-Site and no matching Origin", {}],
    ["a foreign Origin", { origin: "https://evil.example" }],
  ])("refuses a cookie POST that is %s", async (_name, headers) => {
    const res = await middleware(bridgePost(headers));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("csrf_rejected");
  });

  it("refuses a form-encoded body even from the same origin", async () => {
    const res = await middleware(bridgePost({ "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }));
    expect(res.status).toBe(403);
  });

  it("lets a same-origin JSON POST through to the route", async () => {
    const res = await middleware(bridgePost({ "sec-fetch-site": "same-origin" }));
    expect(res.status).not.toBe(403);
  });
});
