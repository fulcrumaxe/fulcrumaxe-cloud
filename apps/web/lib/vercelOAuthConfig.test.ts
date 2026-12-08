import { describe, expect, it } from "vitest";
import { vercelOAuthClientFromEnv } from "./vercelOAuthConfig";

describe("vercelOAuthClientFromEnv", () => {
  const full = { FX_VERCEL_OAUTH_CLIENT_ID: "oac_1", FX_VERCEL_OAUTH_CLIENT_SECRET: "sec", FX_APP_ORIGIN: "https://app.example.test" };

  it("builds the one exact callback address from FX_APP_ORIGIN", () => {
    expect(vercelOAuthClientFromEnv(full)).toEqual({ clientId: "oac_1", clientSecret: "sec", redirectUri: "https://app.example.test/api/vercel-connection/callback" });
  });

  it.each(["FX_VERCEL_OAUTH_CLIENT_ID", "FX_VERCEL_OAUTH_CLIENT_SECRET", "FX_APP_ORIGIN"])("is not set up without %s, or with it blank", (name) => {
    expect(vercelOAuthClientFromEnv({ ...full, [name]: undefined })).toBeNull();
    expect(vercelOAuthClientFromEnv({ ...full, [name]: "  " })).toBeNull();
  });

  it.each(["https://app.example.test/", "http://app.example.test", "not a url", "https://app.example.test/path"])("refuses an origin that is not a bare https origin: %s", (origin) => {
    expect(vercelOAuthClientFromEnv({ ...full, FX_APP_ORIGIN: origin })).toBeNull();
  });
});
