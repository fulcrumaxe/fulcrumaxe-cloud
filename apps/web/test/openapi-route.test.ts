import { afterEach, describe, expect, it } from "vitest";
import { GET, dynamic } from "../app/api/v1/openapi.json/route.js";

const saved = { env: process.env.NODE_ENV, flag: process.env.FX_API_TOKENS_ENABLED };
const setEnv = (nodeEnv: string, flag?: string) => {
  (process.env as Record<string, string | undefined>).NODE_ENV = nodeEnv;
  if (flag === undefined) delete process.env.FX_API_TOKENS_ENABLED;
  else process.env.FX_API_TOKENS_ENABLED = flag;
};
afterEach(() => {
  (process.env as Record<string, string | undefined>).NODE_ENV = saved.env;
  if (saved.flag === undefined) delete process.env.FX_API_TOKENS_ENABLED;
  else process.env.FX_API_TOKENS_ENABLED = saved.flag;
});

const describe_ = async (): Promise<string> => ((await (await GET()).json()) as { info: { description: string } }).info.description;

describe("GET /api/v1/openapi.json opening sentence follows the token availability the mint route uses", () => {
  it("is read per request, not built once", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  it("production without the flag: tokens aren't available yet", async () => {
    setEnv("production");
    expect(await describe_()).toContain("API tokens aren't available yet.");
  });
  it("production with FX_API_TOKENS_ENABLED=1: no such sentence", async () => {
    setEnv("production", "1");
    const text = await describe_();
    expect(text).not.toContain("aren't available");
    expect(text).toContain("Create an API token");
  });
  it("keeps the cache header and the rest of the document", async () => {
    setEnv("production", "1");
    const res = await GET();
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(Object.keys(((await res.json()) as { paths: object }).paths).length).toBeGreaterThan(10);
  });
  it("lists only engine and plumbing operations while the catalogue defaults apply (no database here, production defaults)", async () => {
    setEnv("production", "1");
    const saved = { deploy: process.env.FX_DEPLOY_ENV, url: process.env.DATABASE_URL_APP_USER };
    delete process.env.FX_DEPLOY_ENV;
    delete process.env.DATABASE_URL_APP_USER;
    try {
      const paths = ((await (await GET()).json()) as { paths: Record<string, unknown> }).paths;
      expect(paths["/api/v1/account"]).toBeDefined();
      expect(paths["/api/v1/engine/repos"]).toBeDefined();
      expect(paths["/api/v1/work-items"]).toBeUndefined();
      expect(paths["/api/v1/memory"]).toBeUndefined();
      expect(paths["/api/v1/tokens"]).toBeUndefined();
    } finally {
      if (saved.deploy !== undefined) process.env.FX_DEPLOY_ENV = saved.deploy;
      if (saved.url !== undefined) process.env.DATABASE_URL_APP_USER = saved.url;
    }
  });
});
