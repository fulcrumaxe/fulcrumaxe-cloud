// apps/workspace/e2e/pipeline-verify.spec.ts
//
// D#749 V4b: the verify section of the Pipeline item card, with real clicks on mocked replies. The mock keeps the repository's verify settings in memory and
// answers GET and PUT /api/v1/repos/{id}/verify-settings the way the route does (strict: an empty or non-https base_url is refused with the route's own
// 422, switching on without an address is refused), and the activity read puts `verify` in only while the setting is on, as the server does. So turning the
// setting off through the route takes the section away on the next refresh and after a reload. The words are in test/pipeline-verify.test.mjs. Every test runs
// on desktop, phone and tablet.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop, stepToDesktop } from "./helpers/boot";
import { MAX_DIFF_FRACTION, isolatedShot, pixelDiff } from "./helpers/pixel";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listWorkItems", "200-page.json");
const REPOS = fx("listRepos", "200-page.json");
const TIMELINE = fx("getWorkItemTimeline", "200-ok.json");
const EMPTY = fx("getWorkItemActivity", "200-empty.json");
const SETTINGS_ON = fx("putRepoVerifySettings", "200-ok.json");
const SETTINGS_OFF = fx("putRepoVerifySettings", "200-turned_off.json");
const BASE_URL_INVALID = fx("putRepoVerifySettings", "422-verify_base_url_invalid.json");
const BASE_URL_REQUIRED = fx("putRepoVerifySettings", "422-verify_base_url_required.json");
const ITEM = LIST.data[0].id as string;
const REPO = LIST.data[0].repo_id as string;
const BUG = "6b1f6c1e-3f5a-4e0e-9a55-0a7b1c2d3e11";
const WIN = `#windows-container .fulc-window[data-app-id="pipeline"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const activityOf = (name: string) => fx("getWorkItemActivity", `200-verify-${name}.json`);

interface Mock {
  requests: string[];
  /** The repository's verify settings, as the route keeps them. */
  settings: { enabled: boolean; base_url: string | null };
  /** The activity answer with its `verify`; the mock leaves `verify` out while the setting is off, as the read does. */
  activity: Record<string, unknown>;
  puts: { body: unknown; status: number }[];
  /** The POSTs the card sent to the item's verify-again route (D#749); each one makes the check read waiting, as the server's new row does. */
  again: number;
}

async function mockApi(page: Page, activity: Record<string, unknown>): Promise<Mock> {
  const mock: Mock = { requests: [], settings: { enabled: true, base_url: "https://app.example.test" }, activity, puts: [], again: 0 };
  const send = (route: Route, status: number, json: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
  await page.route((u) => u.pathname.startsWith("/api/v1/") && u.pathname !== "/api/v1/events", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    mock.requests.push(`${req.method()} ${p}`);
    if (p === `/api/v1/repos/${REPO}/verify-settings`) {
      if (req.method() === "GET") return send(route, 200, { ...SETTINGS_ON, enabled: mock.settings.enabled, base_url: mock.settings.base_url });
      if (req.method() === "PUT") {
        // Strict like the route: a JSON object body; base_url, when sent, is a non-empty https origin; on needs an address.
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(req.postData() ?? "");
        } catch {
          mock.puts.push({ body: req.postData(), status: 422 });
          return send(route, 422, BASE_URL_INVALID);
        }
        const next = { ...mock.settings };
        if ("base_url" in body) {
          const v = body.base_url;
          if (typeof v !== "string" || v.trim() === "" || !/^https:\/\/[a-z0-9.-]+$/i.test(v)) {
            mock.puts.push({ body, status: 422 });
            return send(route, 422, BASE_URL_INVALID);
          }
          next.base_url = v;
        }
        if ("enabled" in body) next.enabled = body.enabled === true;
        if (next.enabled && next.base_url === null) {
          mock.puts.push({ body, status: 422 });
          return send(route, 422, BASE_URL_REQUIRED);
        }
        mock.settings = next;
        mock.puts.push({ body, status: 200 });
        return send(route, 200, next.enabled ? SETTINGS_ON : SETTINGS_OFF);
      }
    }
    if (p === "/api/v1/work-items") return send(route, 200, { data: [{ ...LIST.data[0], stage: "merged" }, { ...LIST.data[0], id: BUG, title: "Verify failed after PR #57: c2", stage: "triaged", issue_number: 43 }], next_cursor: null });
    if (p === `/api/v1/work-items/${ITEM}/verify-again` && req.method() === "POST") {
      // Strict like the route: no body, and a second press while the new check waits is refused.
      if (mock.again > 0 || req.postData()) return send(route, 409, { error: { code: "action_not_available", message: "x", request_id: "req_1" } });
      mock.again += 1;
      mock.activity = activityOf("waiting");
      return send(route, 202, { action_id: "11111111-1111-4111-8111-111111111111", state: "accepted" });
    }
    if (p === `/api/v1/work-items/${ITEM}/verify-attempts/1` && req.method() === "GET") {
      // The older attempt: it ended unverified, one journey blocked, none answered.
      const a = fx("getWorkItemVerifyAttempt", "200-failed.json");
      return send(route, 200, {
        ...a,
        attempt: 1,
        status: "unverified",
        reason: "journey_blocked",
        journeys: [{ ...a.journeys[0], id: "c1", status: "blocked", reason: "blocked", steps: [{ index: 1, label: "opened the sign-in page", result: "failed", reason: null, note: "a sign-in form is shown" }], steps_done: 1, reason: null, reported_fail: true, refused: ["POST /api/v1/work-items/{id}/approve"] }],
      });
    }
    if (p.endsWith("/timeline")) return send(route, 200, TIMELINE);
    if (p === `/api/v1/work-items/${ITEM}/activity`) {
      const { verify, ...rest } = mock.activity;
      return send(route, 200, mock.settings.enabled ? { ...rest, verify } : rest);
    }
    if (p === `/api/v1/work-items/${BUG}/activity`) return send(route, 200, { ...EMPTY, stage: "triaged" });
    if (p === "/api/v1/repos") return send(route, 200, REPOS);
    if (p === "/api/v1/runs") return send(route, 200, { data: [], next_cursor: null });
    return send(route, 404, { error: { code: "not_found", message: "x", request_id: "req_1" } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body: "event: idle\ndata: {}\n\n" }));
  return mock;
}

async function openPipeline(page: Page) {
  await page.evaluate(async () => (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start());
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("pipeline"));
  await expect(page.locator(WIN)).toBeVisible();
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
  await expect(tid(page, "pl-card").first()).toBeVisible();
}

async function press(page: Page, locator: ReturnType<Page["locator"]>) {
  if (test.info().project.name === "phone") await locator.tap();
  else await locator.click();
}

async function openItem(page: Page) {
  await press(page, page.locator(`${WIN} [data-testid="pl-card"][data-id="${ITEM}"]`));
  await expect(tid(page, "pl-live")).toBeVisible();
}

async function setup(page: Page, activity: Record<string, unknown>) {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const mock = await mockApi(page, activity);
  await bootToDesktop(page);
  await openPipeline(page);
  await openItem(page);
  return { mock, errors };
}

async function reload(page: Page) {
  await page.reload();
  await stepToDesktop(page);
  await openPipeline(page);
  await openItem(page);
}

/** The route, called from the page the way an admin's client would. */
const putSettings = (page: Page, body: unknown) =>
  page.evaluate(async ([path, text]) => {
    const r = await fetch(path as string, { method: "PUT", headers: { "content-type": "application/json" }, body: text as string });
    return { status: r.status, json: await r.json() };
  }, [`/api/v1/repos/${REPO}/verify-settings`, typeof body === "string" ? body : JSON.stringify(body)] as const);

test.describe("D#749 V4b: the verify section on the item card (mocked API)", () => {
  test("a verified row: sentence, method badge, counts, and the same after a reload", async ({ page }) => {
    const { errors } = await setup(page, activityOf("verified"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "verified");
    await expect(tid(page, "pl-verify-heading")).toHaveText("Check on the deployed app");
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    await expect(tid(page, "pl-verify-method")).toHaveText("Playwright on your runner");
    await expect(tid(page, "pl-verify-counts")).toHaveText("3 of 3 steps passed.");
    await expect(tid(page, "pl-verify-account")).toHaveText("Signed in as the account set for checking.");
    await expect(tid(page, "pl-verify-bug")).toHaveCount(0);
    await expect(tid(page, "pl-verify")).not.toContainText(/null|undefined|_|[0-9a-f]{8}-[0-9a-f]{4}/);
    await reload(page);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    await expect(tid(page, "pl-verify-method")).toHaveText("Playwright on your runner");
    expect(errors).toEqual([]);
  });

  test("a verified row whose account was never checked says nothing about the account, and the same after a reload", async ({ page }) => {
    const { errors } = await setup(page, activityOf("verified-no-account-check"));
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    await expect(tid(page, "pl-verify-method")).toHaveText("Chrome on your runner");
    await expect(tid(page, "pl-verify-account")).toHaveCount(0);
    await expect(tid(page, "pl-verify")).not.toContainText(/signed in|account/i);
    await reload(page);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    await expect(tid(page, "pl-verify-account")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a failed row links to its bug item; clicking opens that item's card, which has no verify section", async ({ page }) => {
    const { mock, errors } = await setup(page, activityOf("failed"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "failed");
    await expect(tid(page, "pl-verify-method")).toHaveText("Chrome on your runner");
    await expect(tid(page, "pl-verify-counts")).toHaveText("1 of 3 steps passed, 2 failed.");
    const bug = tid(page, "pl-verify-bug");
    await expect(bug).toHaveText("Open the bug item");
    await press(page, bug);
    await expect.poll(() => mock.requests.includes(`GET /api/v1/work-items/${BUG}/activity`)).toBe(true);
    await expect(tid(page, "pl-verify")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a failed row whose bug item could not be filed keeps its result and says the item is missing", async ({ page }) => {
    const activity = activityOf("failed") as { verify: Record<string, unknown> };
    const { errors } = await setup(page, { ...activity, verify: { ...activity.verify, bug_item_id: null } });
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "failed");
    await expect(tid(page, "pl-verify-counts")).toHaveText("1 of 3 steps passed, 2 failed.");
    await expect(tid(page, "pl-verify-bug")).toHaveCount(0);
    await expect(tid(page, "pl-verify-no-bug")).toHaveText("The bug item for this could not be filed.");
    expect(errors).toEqual([]);
  });

  test("D#749: each journey has a status chip and opens to its steps; a failed journey is open with the failing step, its note and the evidence", async ({ page }) => {
    const { errors } = await setup(page, activityOf("failed"));
    const rows = tid(page, "pl-verify-journey");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('[data-testid="pl-verify-journey-status"]')).toHaveText("Passed");
    await expect(rows.nth(0).locator('[data-testid="pl-verify-journey-title"]')).toHaveText("Criterion 1");
    await expect(rows.nth(1).locator('[data-testid="pl-verify-journey-status"]')).toHaveText("Failed");
    await expect(rows.nth(1).locator('[data-testid="pl-verify-journey-steps"]')).toHaveText("2 steps recorded");
    // The failed journey is open by default, the passed one is closed until the person opens it.
    await expect(rows.nth(1).locator('[data-testid="pl-verify-step"]')).toHaveCount(2);
    await expect(rows.nth(1).locator('[data-testid="pl-verify-step"]').nth(1)).toHaveAttribute("data-result", "failed");
    // A step the tester only recorded is not called passed; the failing one says Failed.
    await expect(rows.nth(1).locator('[data-testid="pl-verify-step"] .pl-verify-chip')).toHaveText(["Recorded", "Failed"]);
    await expect(rows.nth(1).locator('[data-testid="pl-verify-step-note"]')).toContainText("Could not save");
    await expect(rows.nth(1).locator('[data-testid="pl-verify-journey-evidence"]')).toHaveText("Page fact seen: yes. Undo checked: no. Reload checked: no.");
    await expect(rows.nth(0).locator('[data-testid="pl-verify-step"]').first()).not.toBeVisible();
    await press(page, rows.nth(0).locator("summary"));
    await expect(rows.nth(0).locator('[data-testid="pl-verify-step-label"]')).toHaveText("opened the settings page");
    await expect(tid(page, "pl-verify-attempt-times")).toContainText("Times are for the whole attempt.");
    expect(errors).toEqual([]);
  });

  test("D#6: a point the check did not reach reads Not checked with why, and a check in parts says how far it got", async ({ page }) => {
    const activity = structuredClone(activityOf("failed"));
    const attempt = activity.verify.attempt_detail;
    attempt.progress = { parts: 2, checked: 1, total: 2, commits_differ: false };
    attempt.journeys[0] = { ...attempt.journeys[0], status: "unproven", reason: null, not_checked: "time", steps: [], steps_done: 0 };
    const { errors } = await setup(page, activity);
    const first = tid(page, "pl-verify-journey").first();
    await expect(first.locator('[data-testid="pl-verify-journey-status"]')).toHaveText("Not checked");
    await expect(first.locator('[data-testid="pl-verify-journey-reason"]')).toHaveText("Not checked: the check ran out of time before this point.");
    await expect(first.locator('[data-testid="pl-verify-journey-evidence"]')).toHaveCount(0);
    await expect(tid(page, "pl-verify-progress")).toHaveText("Checked in 2 parts: 1 of 2 points.");
    expect(errors).toEqual([]);
  });

  test("D#749: the attempt selector lists every attempt, and an older one is read from its own route and drawn without losing the newest", async ({ page }) => {
    const { mock, errors } = await setup(page, activityOf("failed"));
    const pick = tid(page, "pl-verify-attempt-select");
    await expect(pick.locator("option")).toHaveCount(2);
    await expect(pick).toHaveValue("2");
    await pick.selectOption("1");
    await expect.poll(() => mock.requests.includes(`GET /api/v1/work-items/${ITEM}/verify-attempts/1`)).toBe(true);
    await expect(tid(page, "pl-verify-journey")).toHaveCount(1);
    await expect(tid(page, "pl-verify-journey-status")).toHaveText("Blocked");
    // The stopping step carries the blocked marker; the journey line speaks of the journey, not "this step", and no step reads Passed.
    // D#6 P5: the tester saw this one fail while something was refused: both are said, and no defect is claimed.
    await expect(tid(page, "pl-verify-journey-reason")).toContainText("The tester saw this journey fail, but it may follow from a step that was refused");
    await expect(tid(page, "pl-verify-step")).toHaveAttribute("data-result", "failed");
    await expect(tid(page, "pl-verify-step").locator(".pl-verify-chip")).toHaveText("Failed");
    await expect(tid(page, "pl-verify-step-reason")).toHaveCount(0);
    await expect(tid(page, "pl-verify-step-note")).toHaveText("a sign-in form is shown");
    // D#6 P5: text quoted from the page is labelled as such.
    await expect(tid(page, "pl-verify-step-note-lead")).toHaveText("What the page showed:");
    // D#6 P5: the journey names what the app refused while it was checked.
    await expect(tid(page, "pl-verify-journey-refused")).toHaveText("The app refused the check: POST /api/v1/work-items/{id}/approve.");
    await expect(page.locator(`${WIN} [data-testid="pl-verify-attempt"]`)).not.toContainText("Passed");
    await tid(page, "pl-verify-attempt-select").selectOption("2");
    await expect(tid(page, "pl-verify-journey")).toHaveCount(2);
    expect(errors).toEqual([]);
  });

  test("D#749: an attempt the server cannot give is said in words, and model text is shown as text, never as markup", async ({ page }) => {
    const hostile = activityOf("failed");
    hostile.verify.attempt_detail.journeys[1].steps[1].note = "<img src=x onerror=window.__pwned=1>";
    const { errors } = await setup(page, hostile);
    await page.route((u) => u.pathname === `/api/v1/work-items/${ITEM}/verify-attempts/1`, (route) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "not_found", message: "x", request_id: "req_1" } }) }));
    await expect(tid(page, "pl-verify-step-note")).toContainText("<img src=x");
    await expect(page.locator(`${WIN} img`)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await tid(page, "pl-verify-attempt-select").selectOption("1");
    await expect(tid(page, "pl-verify-attempt-error")).toHaveText("This attempt could not be read.");
    expect(errors).toEqual([]);
  });

  test("a row the account check rejected shows its journeys as not judged, with the reason in words and no evidence facts", async ({ page }) => {
    const { errors } = await setup(page, activityOf("unverified-wrong-account"));
    const rows = tid(page, "pl-verify-journey");
    await expect(rows).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      await expect(rows.nth(i).locator('[data-testid="pl-verify-journey-status"]')).toHaveText("Not judged");
      await expect(rows.nth(i).locator('[data-testid="pl-verify-journey-reason"]')).toContainText("Not judged: the account check failed.");
      await expect(rows.nth(i).locator('[data-testid="pl-verify-journey-evidence"]')).toHaveCount(0);
    }
    await expect(rows.nth(0).locator('[data-testid="pl-verify-step"] .pl-verify-chip')).toHaveText("Recorded");
    await expect(tid(page, "pl-verify-attempt")).not.toContainText("Passed");
    await expect(tid(page, "pl-verify-attempt")).not.toContainText(/_/);
    expect(errors).toEqual([]);
  });

  test("an unverified row says why in plain words, never the code", async ({ page }) => {
    const { errors } = await setup(page, activityOf("unverified-wrong-account"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "unverified");
    await expect(tid(page, "pl-verify-reason")).toHaveText("The browser was signed in as a different account than the one set for checking, so nothing it did counts.");
    await expect(tid(page, "pl-verify-counts")).toHaveCount(0);
    await expect(tid(page, "pl-verify-bug")).toHaveCount(0);
    await expect(tid(page, "pl-verify")).not.toContainText(/wrong_account|_/);
    expect(errors).toEqual([]);
  });

  test("Verify again: a finished check that could not be made offers the button inside the section; one press starts a new check, and the section reads waiting, also after a reload", async ({ page }) => {
    const { mock, errors } = await setup(page, activityOf("unverified-verify-again"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "unverified");
    const again = tid(page, "pl-verify-again");
    await expect(again).toHaveText("Verify again");
    await expect(tid(page, "pl-verify").locator('[data-testid="pl-verify-again"]')).toHaveCount(1);
    await expect(tid(page, "pl-verify-again-note")).toContainText("stays in the history");
    await press(page, again);
    await expect(tid(page, "pl-verify-again-say")).toHaveText("Started. The deployed app is being checked again, and this section shows the new result when it is done.");
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "waiting");
    await expect(tid(page, "pl-verify-status")).toHaveText("Waiting to start.");
    await expect(tid(page, "pl-verify-again")).toHaveCount(0);
    expect(mock.again).toBe(1);
    await reload(page);
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "waiting");
    await expect(tid(page, "pl-verify-again")).toHaveCount(0);
    expect(mock.again).toBe(1);
    expect(errors).toEqual([]);
  });

  test("a check that passed, or one the server does not offer Verify again for, has no button", async ({ page }) => {
    const { errors } = await setup(page, activityOf("verified"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "verified");
    await expect(tid(page, "pl-verify-again")).toHaveCount(0);
    await reload(page);
    await expect(tid(page, "pl-verify-again")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a row that has not started reads waiting to start, with no reason code and no badge", async ({ page }) => {
    const { errors } = await setup(page, activityOf("waiting"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "waiting");
    await expect(tid(page, "pl-verify-status")).toHaveText("Waiting to start.");
    await expect(tid(page, "pl-verify-reason")).toHaveCount(0);
    await expect(tid(page, "pl-verify-method")).toHaveCount(0);
    await expect(tid(page, "pl-verify")).not.toContainText(/pending|deploying|_/);
    expect(errors).toEqual([]);
  });

  test("bug 176: a row waiting for its turn, or for a sibling, says so in the server's sentence instead of a bare waiting", async ({ page }) => {
    const { mock, errors } = await setup(page, activityOf("waits-for-turn"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "waiting");
    await expect(tid(page, "pl-verify-status")).toHaveText("Waits for issue #4242's check to finish. This repository's checks run one at a time.");
    await expect(tid(page, "pl-verify")).not.toContainText("Waiting to start");
    await reload(page);
    await expect(tid(page, "pl-verify-status")).toContainText("Waits for issue #4242's check");
    mock.activity = activityOf("waits-for-sibling");
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify-status")).toHaveText(/^Checks once the "ui" pull request merges\.$/);
    expect(errors).toEqual([]);
  });

  test("bug 176: a child checked with its last sibling shows the shared verdict and the sentence saying so", async ({ page }) => {
    const { errors } = await setup(page, activityOf("with-sibling"));
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    await expect(tid(page, "pl-verify-together")).toHaveText("Checked together with #58, which merged last and included this merge.");
    await reload(page);
    await expect(tid(page, "pl-verify-together")).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("bug 176: with none of the three fields the section has no together line and reads as before", async ({ page }) => {
    await setup(page, activityOf("verified"));
    await expect(tid(page, "pl-verify-together")).toHaveCount(0);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
  });

  test("a row moves from waiting to running to verified on the next refreshes", async ({ page }) => {
    const { mock } = await setup(page, activityOf("waiting"));
    await expect(tid(page, "pl-verify-status")).toHaveText("Waiting to start.");
    mock.activity = activityOf("running");
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify-status")).toContainText("Being checked now.");
    await expect(tid(page, "pl-verify-method")).toHaveText("Playwright on your runner");
    mock.activity = activityOf("verified");
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
  });

  test("an item whose repository has verify off shows no section", async ({ page }) => {
    const { mock } = await setup(page, activityOf("verified"));
    await expect(tid(page, "pl-verify")).toHaveCount(1);
    mock.activity = EMPTY;
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify")).toHaveCount(0);
    await expect(tid(page, "pl-verify-heading")).toHaveCount(0);
  });

  test("undo: turning the setting off through the settings route takes the section away on refresh and after a reload; turning it on brings it back", async ({ page }) => {
    const { mock, errors } = await setup(page, activityOf("verified"));
    await expect(tid(page, "pl-verify")).toHaveCount(1);
    expect(await putSettings(page, { enabled: false })).toMatchObject({ status: 200, json: { enabled: false } });
    expect(mock.settings.enabled).toBe(false);
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify")).toHaveCount(0);
    await reload(page);
    await expect(tid(page, "pl-live")).toBeVisible();
    await expect(tid(page, "pl-verify")).toHaveCount(0);
    expect(await putSettings(page, { enabled: true })).toMatchObject({ status: 200, json: { enabled: true } });
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app.");
    expect(errors).toEqual([]);
  });

  test("the fixture server is strict: an empty, blank, plain-http or credentialed base_url is refused and the section stays", async ({ page }) => {
    const { mock } = await setup(page, activityOf("verified"));
    for (const bad of ["", "   ", "http://app.example.test", "https://user:pw@app.example.test", null]) {
      const r = await putSettings(page, { enabled: true, base_url: bad });
      expect(r.status, JSON.stringify(bad)).toBe(422);
      expect(r.json).toMatchObject({ error: { code: "verify_base_url_invalid" } });
    }
    expect((await putSettings(page, "not json")).status).toBe(422);
    expect(mock.settings).toEqual({ enabled: true, base_url: "https://app.example.test" });
    expect(mock.puts.every((p) => p.status === 422)).toBe(true);
    await page.clock.runFor(10_000);
    await expect(tid(page, "pl-verify")).toHaveCount(1);
    // Switching on with no address on file is refused too.
    mock.settings = { enabled: false, base_url: null };
    expect(await putSettings(page, { enabled: true })).toMatchObject({ status: 422, json: { error: { code: "verify_base_url_required" } } });
    expect(await putSettings(page, { enabled: true, base_url: "https://app.example.test" })).toMatchObject({ status: 200 });
  });

  test("fits without overflow at 375px", async ({ page }) => {
    await setup(page, activityOf("failed"));
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(tid(page, "pl-verify")).toBeVisible();
    const r = await tid(page, "pl-detail").evaluate((el) => {
      const right = el.getBoundingClientRect().right;
      return { s: el.scrollWidth, c: el.clientWidth, wide: [...el.querySelectorAll("*")].filter((n) => n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().right > right + 1).length };
    });
    expect(r.s).toBeLessThanOrEqual(r.c + 1);
    expect(r.wide).toBe(0);
    const box = await tid(page, "pl-verify-bug").boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    // D#749: the attempt selector and the journey rows are touch-sized and stay inside the card.
    expect((await tid(page, "pl-verify-attempt-select").boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await tid(page, "pl-verify-journey").first().locator("summary").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
});

// ── D#6: the points a person judges ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const SHA = "a".repeat(40);
const ROW = "7c2a1b3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";

/** A passed check with two points left to a person, and a mock of the two routes that keeps the answers the way the server does. */
async function setupPoints(page: Page) {
  const verified = activityOf("verified");
  const points = [2, 3].map((n) => ({ point: n, count: 1, text: n === 2 ? "The export opens in a spreadsheet" : "<img src=x onerror=window.__pwned=1>", answer: null as string | null, note: null as string | null, by: null as string | null, at: null as string | null }));
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  let replaced = false;
  const activity = () => {
    if (replaced) return activityOf("waiting");
    const broken = points.some((p) => p.answer === "broken");
    const verdict = broken ? "broken" : points.every((p) => p.answer === "works") ? "works" : "open";
    return {
      ...verified,
      verify: {
        ...verified.verify,
        status: broken ? "failed" : "verified",
        // One Spec point for the browser and two for a person; no standing journey.
        journeys: { total: 1, passed: 1, failed: 0, other: 0 },
        criteria: { browser: [1], checks: [], person: [2, 3] },
        left_for_person: 2,
        person_check: { row_id: ROW, merge_sha: SHA, verdict, judgeable: true, can_answer: true, points },
      },
    };
  };
  const { mock, errors } = await setup(page, activity());
  await page.route((u) => u.pathname.startsWith(`/api/v1/work-items/${ITEM}/verify-judgement`), async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
    sent.push({ path: new URL(route.request().url()).pathname, body });
    const send = (status: number, json: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
    if (replaced || body.verify_row_id !== ROW || body.merge_sha !== SHA) return send(409, { error: { code: "action_not_available", message: "x", request_id: "req_1" } });
    const point = points.find((p) => p.point === body.point);
    if (point) Object.assign(point, { answer: body.answer, note: body.note ?? null, by: "Ada", at: "2026-12-20T11:00:00.000Z" });
    mock.activity = activity();
    return send(200, point ? { work_item_id: ITEM, result: "saved" } : { work_item_id: ITEM, bug_item_id: BUG });
  });
  return { mock, errors, sent, replace: () => (replaced = true) };
}

test.describe("D#6: points a person judges on the item card (mocked API)", () => {
  const answer = (page: Page, point: number, name: "works" | "broken") => page.locator(`${WIN} [data-testid="pl-verify-point"][data-point="${point}"] [data-testid="pl-verify-${name}"]`);

  test("answering by keyboard with a note, then both works: the card says who checked how much", async ({ page }) => {
    const { errors, sent } = await setupPoints(page);
    await expect(tid(page, "pl-verify-status")).toContainText("Verified in part on the deployed app: 1 point checked, 2 left for a person.");
    await expect(page.locator(`${WIN} img`)).toHaveCount(0);
    await expect(answer(page, 2, "works")).toHaveAccessibleName("Works: Criterion 2");
    const note = page.getByRole("textbox", { name: "Note (optional): Criterion 2" });
    await note.fill("opened it in two programs");
    await answer(page, 2, "works").focus();
    await page.keyboard.press("Enter");
    await expect(tid(page, "pl-verify-person-say")).toHaveText("Saved.");
    await expect(answer(page, 2, "works")).toHaveAttribute("aria-pressed", "true");
    expect(sent[0]!.body).toEqual({ verify_row_id: ROW, merge_sha: SHA, point: 2, answer: "works", note: "opened it in two programs" });
    await press(page, answer(page, 3, "works"));
    await expect(tid(page, "pl-verify-status")).toContainText("Verified on the deployed app: the browser checked 1 point and a person 2.");
    await reload(page);
    await expect(tid(page, "pl-verify-status")).toContainText("a person 2.");
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test("doesn't work: the check reads failed, and the bug item is filed only by the press", async ({ page }) => {
    const { sent, errors } = await setupPoints(page);
    await press(page, answer(page, 2, "broken"));
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "failed");
    await expect(tid(page, "pl-verify-status")).toContainText("Failed: a person found that 1 point does not work.");
    await expect(tid(page, "pl-verify-no-bug")).toHaveCount(0);
    expect(sent.filter((s) => s.path.endsWith("-bug"))).toHaveLength(0);
    await press(page, tid(page, "pl-verify-file-bug"));
    await expect(tid(page, "pl-verify-person-say")).toHaveText("Filed.");
    expect(sent.filter((s) => s.path.endsWith("-bug")).map((s) => s.body)).toEqual([{ verify_row_id: ROW, merge_sha: SHA }]);
    expect(errors).toEqual([]);
  });

  test("a press on a check that has been replaced saves nothing, says so and shows the new check", async ({ page }) => {
    const { mock, replace, errors } = await setupPoints(page);
    replace();
    mock.activity = activityOf("waiting");
    await press(page, answer(page, 2, "works"));
    await expect(tid(page, "pl-verify-person-say")).toContainText("This check was replaced while you were looking at it, so your press was not saved.");
    await expect(tid(page, "pl-verify")).toHaveAttribute("data-status", "waiting");
    await expect(tid(page, "pl-verify-point")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the buttons and the note are touch-sized and stay inside a 375px card", async ({ page }) => {
    await setupPoints(page);
    await page.setViewportSize({ width: 375, height: 800 });
    const detail = await tid(page, "pl-detail").boundingBox();
    for (const target of [answer(page, 2, "works"), answer(page, 2, "broken"), page.locator(`${WIN} [data-testid="pl-verify-note"]`).first()]) {
      const box = await target.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x + box!.width).toBeLessThanOrEqual(detail!.x + detail!.width + 1);
    }
  });
});

// ── the pixel check: the method badge of the same row on two fresh pages, and a badge of another method as the negative control ─────────────────────────────
test.describe("D#749 V4b: pixel check of the method badge", () => {
  test("the same method draws the same badge on a fresh page; another method differs", async ({ page }, info) => {
    const shotOf = async (activity: Record<string, unknown>) => {
      const own = await page.context().newPage();
      try {
        await setup(own, activity);
        return await isolatedShot(own, tid(own, "pl-verify-method"));
      } finally {
        await own.close();
      }
    };
    const verified = activityOf("verified");
    const first = await shotOf(verified);
    const second = await shotOf(verified);
    const other = await shotOf({ ...verified, verify: { ...(verified.verify as object), method: "chrome_runner" } });
    const same = await pixelDiff(page, first, second);
    const control = await pixelDiff(page, other, second);
    const line = `${info.project.name} verify badge: same ${same.differing}/${same.total} px differ (sizes ${same.sizes.join("x")}); control ${control.differing}/${control.total} px differ`;
    console.log("PIXELDIFF " + line);
    info.annotations.push({ type: "pixel-diff", description: line });
    expect(same.sameSize).toBe(true);
    expect(same.differing / same.total).toBeLessThanOrEqual(MAX_DIFF_FRACTION);
    expect(control.differing).toBeGreaterThan(0);
    expect(control.differing).toBeGreaterThan(same.differing);
  });
});
