// D#6: what a visitor of a machines deployment reads before and beside the app: the page's title and icon, and the pages for when something goes wrong.
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/route";
import { githubCallbackHandler } from "../app/api/auth/github/callback/handler";
import { profileStep } from "../lib/shell/profile-step";

const NAME = "Fulcrumaxe Workspaces";
const browser = (path: string) => new NextRequest(`https://app.example.test${path}`, { headers: { accept: "text/html,application/xhtml+xml" } });
const program = (path: string) => new NextRequest(`https://app.example.test${path}`, { headers: { accept: "application/json" } });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the machines profile's name", () => {
  it("is the page's title and boot tag, with an icon, and no other product name in either", async () => {
    vi.stubEnv("FX_DEPLOY_PROFILE", "machines");
    const html = await GET().text();
    expect(html).toContain(`<title>${NAME}</title><link rel="icon" href="data:image/svg+xml,`);
    expect(html).toContain(`>${NAME}</span>`);
    expect(html).not.toContain(">fulcrumaxe cloud</span>");
    expect(html).not.toContain("<title>fulcrumaxe</title>");
  });

  it("leaves the whole product's page as it was", async () => {
    vi.stubEnv("FX_DEPLOY_PROFILE", "");
    const html = await GET().text();
    expect(html).toContain("<title>fulcrumaxe</title>");
    expect(html).not.toContain(NAME);
  });
});

describe("the machines profile's error pages", () => {
  it("gives a browser on a wrong address a page with the way back, and a program the same JSON as before", async () => {
    vi.stubEnv("FX_DEPLOY_PROFILE", "machines");
    const page = profileStep(browser("/runs/1"))!;
    expect(page.status).toBe(404);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    const body = await page.text();
    expect(body).toContain(NAME);
    expect(body).toContain('<a href="/">');
    expect(body).not.toMatch(/<script|runs/);
    for (const req of [program("/runs/1"), browser("/api/v1/engine")]) {
      expect(await profileStep(req)!.json()).toMatchObject({ error: { code: "surface_off" } });
    }
  });

  it("gives a browser whose sign-in did not go through a page, and keeps the JSON for the rest", async () => {
    const provider = {} as never;
    const pool = {} as never;
    vi.stubEnv("FX_DEPLOY_PROFILE", "machines");
    const page = await githubCallbackHandler(browser("/api/auth/github/callback?code=a&state=b"), provider, pool);
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("Signing in did not work.");
    expect(await (await githubCallbackHandler(program("/api/auth/github/callback"), provider, pool)).json()).toEqual({ error: "invalid_state" });
    vi.stubEnv("FX_DEPLOY_PROFILE", "");
    expect(await (await githubCallbackHandler(browser("/api/auth/github/callback"), provider, pool)).json()).toEqual({ error: "invalid_state" });
  });
});
