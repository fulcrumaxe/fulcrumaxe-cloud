// apps/workspace/e2e/model-key-labs-probe.spec.ts
//
// Visual QA live probe: the "Run live probe" button of the Model Key app, against the built cloud dist served by fixture-server.mjs, with every API call
// mocked (no gateway call, no real key). The button exists only for an owner or admin of an account whose labs surface is on, with an AI Gateway key
// connected. The suite runs under the desktop, phone and tablet projects.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OK = JSON.parse(readFileSync(join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1", "getModelConnection", "200-ok.json"), "utf8"));

const MK = `#windows-container .fulc-window[data-app-id="model-key"]`;
const tid = (page: Page, id: string) => page.locator(`${MK} [data-testid="${id}"]`);
const META = { gateway: { routing: { finalProvider: "deepinfra", attempts: [{ provider: "deepinfra", success: true }] } } };

interface Opts {
  admin?: boolean;
  labs?: boolean;
  provider?: string;
  probe?: { status: number; json: unknown; headers?: Record<string, string> };
}

async function setup(page: Page, o: Opts = {}) {
  const probeCalls: { method: string; body: string | null }[] = [];
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: !!o.admin } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route("**/api/entitlements/me", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ entitlements: {}, default: "allow", surfaces: { labs: o.labs !== false } }) }),
  );
  await page.route("**/api/v1/model-connection**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...OK, provider: o.provider ?? "ai_gateway" }) }));
  await page.route("**/api/v1/labs/visual-qa/probe", async (route) => {
    const req = route.request();
    probeCalls.push({ method: req.method(), body: req.postData() });
    const p = o.probe ?? { status: 200, json: { status: 200, provider_metadata: META, usage: { input_tokens: 120, output_tokens: 9 } } };
    await route.fulfill({ status: p.status, contentType: "application/json", headers: p.headers ?? {}, body: JSON.stringify(p.json) });
  });
  await bootToDesktop(page);
  await page.locator('.dock-icon[data-app-id="model-key"]').click();
  await expect(page.locator(MK)).toBeVisible();
  await expect(page.locator(MK)).not.toHaveClass(/opening/);
  return probeCalls;
}

test.describe("Model Key app: Visual QA live probe (mocked API)", () => {
  test("an admin with a gateway key and labs on runs the probe by a click and sees the answer as text", async ({ page }) => {
    const calls = await setup(page, { admin: true });
    await expect(tid(page, "mk-labs")).toBeVisible();
    await tid(page, "mk-probe").click();
    await expect(tid(page, "mk-probe-result")).toContainText("Status: 200");
    await expect(tid(page, "mk-probe-result")).toContainText("Usage: 120 in, 9 out");
    await expect(tid(page, "mk-probe-result")).toContainText("finalProvider");
    await expect(tid(page, "mk-probe-result")).toContainText("deepinfra");
    expect(calls).toEqual([{ method: "POST", body: null }]);
    // The button stays inside the window at every width.
    const box = await tid(page, "mk-probe").boundingBox();
    const win = await page.locator(MK).boundingBox();
    expect(box && win && box.x >= win.x - 1 && box.x + box.width <= win.x + win.width + 1).toBe(true);
  });

  test("a refusal shows the gateway's own words and the status, as text", async ({ page }) => {
    await setup(page, { admin: true, probe: { status: 200, json: { status: 400, provider_metadata: null, usage: null, refusal_message: "No provider matches <img src=x onerror=alert(1)>" } } });
    await tid(page, "mk-probe").click();
    await expect(tid(page, "mk-probe-result")).toContainText("Status: 400");
    await expect(tid(page, "mk-probe-result")).toContainText("Gateway message: No provider matches <img src=x onerror=alert(1)>");
    await expect(page.locator(`${MK} img`)).toHaveCount(0);
  });

  test("each refusal of the route shows its own plain sentence, never raw JSON", async ({ page }) => {
    await setup(page, { admin: true, probe: { status: 429, json: { error: { code: "rate_limited", message: "slow down", request_id: "r1" } }, headers: { "Retry-After": "120" } } });
    await tid(page, "mk-probe").click();
    await expect(tid(page, "mk-probe-result")).toContainText("limited to three runs an hour");
    await expect(tid(page, "mk-probe-result")).not.toContainText("rate_limited");
  });

  test("no key of the right kind: no button", async ({ page }) => {
    await setup(page, { admin: true, provider: "anthropic" });
    await expect(tid(page, "mk-facts")).toBeVisible();
    await expect(tid(page, "mk-labs")).toHaveCount(0);
  });

  test("labs off: no button, and a member never sees it", async ({ page }) => {
    await setup(page, { admin: true, labs: false });
    await expect(tid(page, "mk-facts")).toBeVisible();
    await expect(tid(page, "mk-labs")).toHaveCount(0);
  });

  test("a member does not see the button even with labs on", async ({ page }) => {
    await setup(page, { admin: false });
    await expect(tid(page, "mk-facts")).toBeVisible();
    await expect(tid(page, "mk-labs")).toHaveCount(0);
  });
});
