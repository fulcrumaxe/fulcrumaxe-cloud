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

const NAME = "Fulcrumaxe Workspaces";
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
    return route.fulfill({ response: res, json: { ...(await res.json()), is_admin: true, workspace_access: "open", deploy_profile: "machines", storage_ns: "e2e-account" } });
  });
  // `servers_new: false`: what a server would be built from is not set, so none is offered.
  await answer("/api/entitlements/me", { default: "allow", entitlements: {}, surfaces: { machines: true, engine: false, pipeline: false }, engine_new: false, engine_app: false, servers_new: false });
  await answer("/api/v1/account", fx("getAccount", "200-ok.json"));
  await answer("/api/v1/account/notices", { notices: [] });
  await answer("/api/v1/machine-credentials/hetzner", fx("getHetznerCredential", "200-connected.json"));
  await answer("/api/v1/machine-ssh-keys", fx("listHetznerSshKeys", "200-list.json"));
  await answer("/api/v1/machine-servers", { servers: servers() });
  await answer("/api/v1/machine-licences", { for_sale: { personal: false, business: false }, data: [{ id: "77777777-7777-4777-8777-777777777771", kind: "personal", people: 1, servers: 1, servers_used: 1, granted_at: "2027-01-01T00:00:00Z", expires_at: null, taken_back: false }] });
  return seen;
}

const answer = (page: Page, path: string, json: unknown) => page.route((u) => u.pathname === path, (route) => route.fulfill({ json }));
const app = (page: Page) =>page.locator('#windows-container .fulc-window[data-app-id="runners"]');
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
    await expect(app(page).getByTestId("runners-licence")).toHaveText("Personal licence: 1 of 1 server in use.");
    await expect(app(page).getByTestId("runners-srv-closed")).toHaveText("New servers can't be made here yet: the Workspaces download isn't set up.");

    // Nothing on a card leads to a runner, a sign-in on the server, a project or stop and start.
    for (const id of ["runners-srv-stop", "runners-srv-start", "runners-srv-signout", "runners-srv-gh-signout", "runners-srv-place", "runners-srv-switch", "runners-srv-remove", "runners-srv-move", "runners-srv-projects", "runners-signin", "runners-gh", "runners-srv-create"]) {
      await expect(app(page).getByTestId(id), id).toHaveCount(0);
    }
    await expect(app(page).getByTestId("runners-server-status").nth(1)).toHaveText("Ready");
    await expect(app(page).getByTestId("runners-srv-reboot")).toHaveCount(2);
    await expect(app(page).getByTestId("runners-srv-delete")).toHaveCount(2);
    // What a person can read on the desktop names neither the other product nor the engine.
    await expect(page.locator("body")).not.toContainText(/fulcrumaxe cloud|\bforge\b|\bengine\b/i, { useInnerText: true });

    expect(allowed(seen.calls), "calls this deployment refuses").toEqual([]);
  });

  test("a licence that is for sale is bought on Stripe's page, and the way back says what happens next", async ({ page }) => {
    const seen = await serve(page);
    await answer(page, "/api/v1/machine-licences", { for_sale: { personal: true, business: false }, data: [] });
    await answer(page, "/api/v1/machine-licences/checkout", { url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    await page.route("https://checkout.stripe.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>stand-in checkout</title>" }));
    await page.goto("/");
    await waitForDesktop(page);
    await expect(app(page).getByTestId("runners-buy-business")).toHaveCount(0);
    await app(page).getByTestId("runners-buy-personal").click();
    await expect(page).toHaveTitle("stand-in checkout");

    await page.goto("/?licence=done");
    await waitForDesktop(page);
    await expect(app(page).getByTestId("runners-licences-returned")).toContainText("We're waiting for the payment to be confirmed");
    expect(new URL(page.url()).search).toBe("");
    expect(allowed(seen.calls), "calls this deployment refuses").toEqual([]);
  });

  test("a licence with a free place gives a licence text for a server of your own", async ({ page }) => {
    const seen = await serve(page);
    const licence = "77777777-7777-4777-8777-777777777771";
    const number = "11111111-2222-4333-8444-555555555555";
    let signed = false;
    await page.route((u) => u.pathname === "/api/v1/machine-licences", (route) => route.fulfill({ json: { for_sale: { personal: false, business: false }, own_server: true, own_server_ask: true, data: [{ id: licence, kind: "personal", people: 1, servers: 1, servers_used: signed ? 1 : 0, granted_at: "2027-01-01T00:00:00Z", expires_at: null, taken_back: false, installations: signed ? [{ installation: number, text: "signed-licence-text", added_at: "2027-01-02T00:00:00Z" }] : [] }] } }));
    await page.route((u) => u.pathname === `/api/v1/machine-licences/${licence}/installations`, (route) => {
      signed = true;
      return route.fulfill({ json: { installation: number, text: "signed-licence-text" } });
    });
    await page.goto("/");
    await waitForDesktop(page);
    await app(page).getByTestId("runners-own-open").click();
    await app(page).getByTestId("runners-own-number").fill(number);
    await app(page).getByTestId("runners-own-ask").click();
    await expect(app(page).getByTestId("runners-own-text")).toHaveValue("signed-licence-text");
    await expect(app(page).getByTestId("runners-licence")).toHaveText("Personal licence: 1 of 1 server in use.");
    await expect(app(page).getByTestId("runners-own-open")).toHaveCount(0);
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

  test("a public address is greyed out with its reason until it is offered, then chosen first with what it means", async ({ page }) => {
    for (const offered of [false, true]) {
      await serve(page);
      await page.route((u) => u.pathname === "/api/entitlements/me", (route) => route.fulfill({ json: { default: "allow", entitlements: {}, surfaces: { machines: true, engine: false, pipeline: false }, engine_new: false, engine_app: false, servers_new: true, servers_public: offered } }));
      await answer(page, "/api/v1/machine-servers/catalog", fx("getHetznerCatalog", "200-fsn1.json"));
      await answer(page, "/api/v1/machine-servers/quote", fx("quoteHetznerServer", "200-cx32-fsn1.json"));
      await page.goto("/");
      await waitForDesktop(page);
      await app(page).getByTestId("runners-srv-create").click();
      // The dialog is not inside the app's window.
      const form = page.getByTestId("runners-ws-form");
      const key = page.getByTestId("runners-ws-key");
      const tunnel = page.getByTestId("runners-ws-net-tunnel");
      const risk = form.getByText("Cloudflare and whoever holds our Cloudflare account");
      if (offered) {
        await expect(tunnel).toBeChecked();
        await expect(risk).toBeVisible();
        await expect(key).toHaveCount(0);
        await page.getByTestId("runners-ws-net-tailscale").check();
        await expect(key).toBeVisible();
        await expect(risk).toHaveCount(0);
      } else {
        await expect(tunnel).toBeDisabled();
        await expect(form).toContainText("A public address isn't available here yet.");
        await expect(key).toBeVisible();
      }
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("a server we cannot reach offers a second choice that names it and its number and never says it is deleted", async ({ page }) => {
    await serve(page);
    const one = { ...(servers()[0] as Record<string, unknown>), runner_id: null, placed_projects: [], name: "lost-one", hetzner_number: "4711" };
    let listed = [one];
    await page.route((u) => u.pathname === "/api/v1/machine-servers", (route) => route.fulfill({ json: { servers: listed } }));
    const asked: string[] = [];
    await page.route((u) => u.pathname === "/api/v1/machine-servers/" + one["id"], (route) => {
      const url = new URL(route.request().url());
      asked.push(route.request().method() + " " + url.search);
      if (url.searchParams.get("remove_anyway") !== "true") return route.fulfill({ status: 409, json: { error: { code: "server_not_in_token_project", message: "no" } } });
      listed = [];
      return route.fulfill({ json: { id: one["id"], status: "removed", already_deleted: false } });
    });
    await page.goto("/");
    await waitForDesktop(page);
    await expect(app(page).getByTestId("runners-srv-remove-anyway")).toHaveCount(0);
    await app(page).getByTestId("runners-srv-delete").click();
    await page.getByTestId("runners-del-name").fill("lost-one");
    await page.getByTestId("runners-confirm-yes").click();
    await expect(page.getByTestId("runners-confirm-error")).toBeVisible();
    await page.getByTestId("runners-confirm-cancel").click();

    await app(page).getByTestId("runners-srv-remove-anyway").click();
    const words = page.getByTestId("runners-remove-anyway-words");
    await expect(words).toContainText("We could not reach this server at Hetzner. It may still be running and cost money there.");
    await expect(words).toContainText("lost-one, and its number, 4711");
    await page.getByTestId("runners-del-name").fill("lost-one");
    await page.getByTestId("runners-confirm-yes").click();
    await expect(app(page).getByTestId("runners-removed-note")).toHaveText("Removed here. lost-one (number 4711) may still be running at Hetzner and cost money. Delete it in the Hetzner Console.");
    await expect(app(page).getByTestId("runners-server")).toHaveCount(0);
    expect(asked).toEqual(["DELETE ", "DELETE ?remove_anyway=true"]);
  });

  test("a row stuck at deleting, and one Hetzner has refused for a day, can be removed here", async ({ page }) => {
    await serve(page);
    const base = { ...(servers()[0] as Record<string, unknown>), runner_id: null, placed_projects: [] };
    const listed = [
      { ...base, id: "11111111-1111-4111-8111-111111111111", name: "stuck-one", status: "deleting", status_at: new Date(Date.now() - 45 * 60000).toISOString() },
      { ...base, id: "22222222-2222-4222-8222-222222222222", name: "busy-one", status: "failed", failure_code: "hetzner_locked" },
      { ...base, id: "33333333-3333-4333-8333-333333333333", name: "refused-one", status: "failed", failure_code: "hetzner_locked", remove_offered: true },
    ];
    await page.route((u) => u.pathname === "/api/v1/machine-servers", (route) => route.fulfill({ json: { servers: listed } }));
    await page.goto("/");
    await waitForDesktop(page);
    const card = (name: string) => app(page).getByTestId("runners-server").filter({ hasText: name });
    await expect(card("busy-one").getByTestId("runners-srv-remove-anyway")).toHaveCount(0);
    await card("refused-one").getByTestId("runners-srv-remove-anyway").click();
    await expect(page.getByTestId("runners-remove-anyway-words")).toContainText("Hetzner refused to delete this server more than a day ago.");
    await page.getByTestId("runners-confirm-cancel").click();
    await card("stuck-one").getByTestId("runners-srv-remove-anyway").click();
    await expect(page.getByTestId("runners-remove-anyway-words")).toContainText("Deleting this server has not finished.");
  });

  test("the sign-in page carries the deployment's own name", async ({ page }) => {
    await serve(page, false);
    await page.goto("/");
    await expect(page.locator("#cloud-login-screen h1")).toHaveText(NAME);
  });
});
