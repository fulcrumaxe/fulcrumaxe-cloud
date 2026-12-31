// The shell of a machines-only deployment (`FX_DEPLOY_PROFILE=machines`): the server's answers are mocked, the built shell is real.
// Only Machines and the account exist, Machines shows only its Servers tab, and every call the page makes is one that deployment answers.

import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForDesktop } from "./helpers/boot";
import { machinesAllowsRequest } from "../../../packages/features/src/machinesProfile";

const V1 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (op: string, name: string) => JSON.parse(readFileSync(join(V1, op, name), "utf8")) as Record<string, unknown>;

const NAME = "Fulcrumaxe Machines";
const RUNNER = "44444444-4444-4444-8444-444444444441";

/** A server as a full deployment would offer the most controls for: signed out of Claude, able to sign in to GitHub, with a project on it. */
function servers(): unknown[] {
  const base = (fx("listHetznerServers", "200-list.json").servers as Array<Record<string, unknown>>)[0]!;
  const full = { ...base, runner_id: RUNNER, boot: null, gh_login: true, engine_token_login: true, claude_signed_in: false, placed_projects: [{ repo_id: "99999999-9999-4999-8999-999999999991", name: "acme/web" }] };
  return [
    { ...full, id: "5d1e7a32-9b64-4c0f-8e21-3a7c6b9d0f42", name: "ready-one", status: "ready" },
    { ...full, id: "6d1e7a32-9b64-4c0f-8e21-3a7c6b9d0f43", name: "signed-out", status: "needs_claude_login" },
  ];
}

interface Seen {
  calls: string[];
}

async function serve(page: Page, signedIn = true): Promise<Seen> {
  const seen: Seen = { calls: [] };
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) seen.calls.push(r.method() + " " + u.pathname);
  });
  const answer = (path: string, json: unknown, status = 200) => page.route((u) => u.pathname === path, (route) => route.fulfill({ status, json }));
  await page.route("**/api/v1/events", () => new Promise<void>(() => {}));
  await answer("/api/branding", { product_name: NAME, os_name: NAME, system_tag: NAME, page_title: NAME, copyright: "© fulcrumaxe", welcome_message: `Welcome to ${NAME}.`, only_app: "machines" });
  await page.route("**/api/cloud/auth/me", async (route) => {
    if (!signedIn) return route.fulfill({ status: 401, body: "" });
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...(await res.json()), is_admin: true, workspace_access: "open", deploy_profile: "machines" } });
  });
  await answer("/api/entitlements/me", { default: "allow", entitlements: {}, surfaces: { machines: true, engine: false, pipeline: false }, engine_new: false, engine_app: false });
  await answer("/api/v1/account", fx("getAccount", "200-ok.json"));
  await answer("/api/v1/account/notices", { notices: [] });
  await answer("/api/v1/machine-credentials/hetzner", fx("getHetznerCredential", "200-connected.json"));
  await answer("/api/v1/machine-ssh-keys", fx("listHetznerSshKeys", "200-list.json"));
  await answer("/api/v1/machine-servers", { servers: servers() });
  return seen;
}

const app = (page: Page) => page.locator('#windows-container .fulc-window[data-app-id="runners"]');
const ids = (page: Page) => page.evaluate(() => (window as unknown as { FULCApps: { ids(): string[] } }).FULCApps.ids().sort());
const allowed = (calls: string[]) => calls.filter((c) => { const [method, path] = c.split(" "); return !machinesAllowsRequest(method!, path!); });

test.describe("machines-only deployment", () => {
  test("only Machines and the account exist, and Machines opens with its Servers tab alone", async ({ page }) => {
    const seen = await serve(page);
    await page.goto("/");
    await waitForDesktop(page);

    expect(await ids(page)).toEqual(["account", "runners"]);
    await expect(app(page)).toBeVisible();
    await expect(page).toHaveTitle(NAME);
    await expect(app(page).getByRole("tab")).toHaveText(["Servers"]);
    await expect(app(page).getByTestId("runners-server")).toHaveCount(2);
    await expect(app(page).getByTestId("runners-srv-closed")).toHaveText("New servers are not offered here yet. What you already have keeps working.");

    // Nothing on a card leads to a runner, a sign-in on the server, a project or stop and start.
    for (const id of ["runners-srv-stop", "runners-srv-start", "runners-srv-signout", "runners-srv-gh-signout", "runners-srv-place", "runners-srv-switch", "runners-srv-remove", "runners-srv-move", "runners-srv-projects", "runners-signin", "runners-gh", "runners-srv-create"]) {
      await expect(app(page).getByTestId(id), id).toHaveCount(0);
    }
    await expect(app(page).getByTestId("runners-server-status").nth(1)).toHaveText("Ready");
    await expect(app(page).getByTestId("runners-srv-reboot")).toHaveCount(2);
    await expect(app(page).getByTestId("runners-srv-delete")).toHaveCount(2);
    await expect(page.locator("body")).not.toContainText("fulcrumaxe cloud");

    expect(allowed(seen.calls), "calls this deployment refuses").toEqual([]);
  });

  test("the launcher, the menus and a deep link offer nothing else; the account window opens", async ({ page }) => {
    const seen = await serve(page);
    await page.goto("/#/team/console?repo=99999999-9999-4999-8999-999999999991");
    await waitForDesktop(page);

    await page.keyboard.press("Control+k");
    await expect(page.locator("#command-palette")).toBeVisible();
    await expect(page.locator(".command-palette-item")).toHaveText([/^signout/]);
    await page.keyboard.press("Escape");

    await page.locator("#taskbar-user").click();
    await expect(page.locator("#taskbar-user-menu")).toBeVisible();
    await expect(page.locator("#taskbar-wallpapers")).toHaveCount(0);
    await expect(page.locator("#taskbar-signout")).toBeVisible();
    await page.keyboard.press("Escape");

    for (const other of ["team", "themes", "repos", "pipeline", "onboarding", "terminal"]) {
      await page.evaluate((id) => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open(id), other);
      await expect(page.locator(`.fulc-window[data-app-id="${other}"]`), other).toHaveCount(0);
    }
    await page.evaluate(() => (window as unknown as { FULCWM: { open(id: string): void } }).FULCWM.open("account"));
    await expect(page.locator('#windows-container .fulc-window[data-app-id="account"]').getByTestId("ac-delete-button")).toBeAttached();

    expect(allowed(seen.calls), "calls this deployment refuses").toEqual([]);
  });

  test("the sign-in page carries the deployment's own name", async ({ page }) => {
    await serve(page, false);
    await page.goto("/");
    await expect(page.locator("#cloud-login-screen h1")).toHaveText(NAME);
  });
});
