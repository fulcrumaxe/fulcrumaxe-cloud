// apps/workspace/e2e/pipeline-issue.spec.ts
//
// The "Create GitHub issue" button of a work item with none (pipeline-issue.js), in the Pipeline item pane. Routes are mocked as
// e2e/pipeline-priority.spec.ts mocks them, with GET and POST /work-items/{id}/github-issue added.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const V1 = join(SCRIPT_DIR, "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listWorkItems", "200-page.json");
const REPOS = fx("listRepos", "200-page.json");
const ACTIVITY = fx("getWorkItemActivity", "200-empty.json");
const TIMELINE = fx("getWorkItemTimeline", "200-ok.json");

const ID = LIST.data[0].id as string;
const WIN = `#windows-container .fulc-window[data-app-id="pipeline"]`;
const tid = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
const box = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const ISSUE = "Create GitHub issue";

type Answer = { status: number; json: unknown };
interface Mock {
  item: Record<string, unknown>;
  get: Answer;
  post: () => Answer;
  posted: unknown[];
  reads: number;
  activity: number;
  slowHistory: number;
}
const offered = (over: Record<string, unknown> = {}): Answer => ({ status: 200, json: { state: "offered", number: null, url: null, public: false, title: "Add a retry", body: "", ...over } });
const open = { state: "open", number: 12, url: "https://github.com/acme/widgets/issues/12", public: null, title: null, body: "" };
const refused = (status: number, code: string): Answer => ({ status, json: { error: { code, message: "server text that must never be shown", request_id: "req_1" } } });

async function setup(page: Page, tweak: (m: Mock) => void = () => {}) {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const mock: Mock = { item: { ...LIST.data[0], stage: "triaged", issue_number: null }, get: offered(), post: () => ({ status: 200, json: open }), posted: [], reads: 0, activity: 0, slowHistory: 0 };
  tweak(mock);
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((u) => u.pathname.startsWith("/api/v1/work-items") || u.pathname === "/api/v1/repos", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (p === "/api/v1/repos") return json(route, 200, REPOS);
    if (p === "/api/v1/work-items") return json(route, 200, url.searchParams.get("stage") === "needs_human" ? { data: [], next_cursor: null } : { data: [mock.item], next_cursor: null });
    if (p.endsWith("/github-issue")) {
      if (req.method() === "GET") {
        mock.reads += 1;
        return json(route, mock.get.status, mock.get.json);
      }
      mock.posted.push(JSON.parse(req.postData() || "{}"));
      const answer = mock.post();
      return json(route, answer.status, answer.json);
    }
    if (p.endsWith("/activity")) {
      mock.activity += 1;
      // Each read differs, as a live card's does.
      return json(route, 200, { ...ACTIVITY, read: mock.activity });
    }
    if (p.endsWith("/timeline")) {
      if (mock.slowHistory) await new Promise((r) => setTimeout(r, mock.slowHistory));
      return json(route, 200, TIMELINE);
    }
    return json(route, 200, mock.item);
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body: "event: idle\ndata: {}\n\n" }));
  await bootToDesktop(page);
  await page.evaluate(async () => (await import(new URL("core/cloud-live.js", document.baseURI).href)).default.start());
  await page.evaluate(() => (window as unknown as { FULCWM: Record<string, (id: string) => void> }).FULCWM.open("pipeline"));
  await expect(page.locator(WIN)).not.toHaveClass(/opening/);
  await page.locator(`${WIN} [data-testid="pl-card"][data-id="${ID}"]`).click();
  await expect(tid(page, "pl-live")).toBeVisible();
  return { errors, mock };
}

test.describe("a GitHub issue for a work item with none (mocked API)", () => {
  test("the box says who will read it, nothing is posted until the press, and exactly what stands in the boxes is sent", async ({ page }) => {
    const { errors, mock } = await setup(page);
    await tid(page, "pl-issue-create").click();
    await expect(box(page, "pl-issue-visibility")).toHaveText("This repository is private: only people with access to it can read the issue.");
    await expect(box(page, "pl-issue-title-box")).toHaveValue("Add a retry");
    await box(page, "pl-issue-title-box").fill("Retry on timeout");
    await box(page, "pl-issue-body-box").fill("It can time out.\nRetry once.");
    expect(mock.posted).toEqual([]);
    await box(page, "pl-issue-confirm").click();
    await expect(tid(page, "pl-issue-link")).toHaveText("GitHub issue #12");
    await expect(tid(page, "pl-issue-link")).toHaveAttribute("href", "https://github.com/acme/widgets/issues/12");
    await expect(box(page, "pl-issue-dialog")).toHaveCount(0);
    await expect(tid(page, "pl-issue-create")).toHaveCount(0);
    expect(mock.posted).toEqual([{ title: "Retry on timeout", body: "It can time out.\nRetry once.", public: false }]);
    expect(errors).toEqual([]);
  });

  test("a public repository is said to be public, and Cancel posts nothing", async ({ page }) => {
    const { errors, mock } = await setup(page, (m) => (m.get = offered({ public: true })));
    await tid(page, "pl-issue-create").click();
    await expect(box(page, "pl-issue-visibility")).toHaveText("This repository is public: anyone on the internet can read this issue once it is created.");
    await box(page, "pl-issue-cancel").click();
    await expect(box(page, "pl-issue-dialog")).toHaveCount(0);
    expect(mock.posted).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("an unknown visibility or an empty title posts nothing", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.get = offered({ public: null })));
    await tid(page, "pl-issue-create").click();
    await expect(box(page, "pl-issue-confirm")).toHaveAttribute("aria-disabled", "true");
    // aria-disabled keeps the button focusable; a forced click is what a person's click on it does.
    await box(page, "pl-issue-confirm").click({ force: true });
    await box(page, "pl-issue-cancel").click();
    expect(mock.posted).toEqual([]);
  });

  test("a refusal is said in our own words, the text stays, and a slow answer is not pressed twice", async ({ page }) => {
    const { mock } = await setup(page);
    mock.post = () => refused(409, "github_refused");
    await tid(page, "pl-issue-create").click();
    await box(page, "pl-issue-body-box").fill("kept");
    await box(page, "pl-issue-confirm").click();
    await expect(box(page, "pl-issue-error")).toHaveText("GitHub refused to create the issue. Check that issues are turned on for the repository. The work item is unchanged.");
    await expect(box(page, "pl-issue-body-box")).toHaveValue("kept");
    mock.post = () => refused(502, "github_unavailable");
    mock.get = offered({ state: "posting" });
    await box(page, "pl-issue-confirm").click();
    await expect(box(page, "pl-issue-error")).toHaveText("GitHub did not answer. Nothing is posted twice: try again in a few minutes and the issue is looked for first.");
    await box(page, "pl-issue-cancel").click();
    await expect(tid(page, "pl-issue-waiting")).toBeVisible();
    expect(mock.posted).toHaveLength(2);
    await expect(page.getByText("server text that must never be shown")).toHaveCount(0);
  });

  test("the open box and what was typed in it stay while the card is read and drawn again", async ({ page }) => {
    test.setTimeout(90_000);
    // The history answers late, so the whole card is drawn again while the box is open.
    const { mock } = await setup(page, (m) => (m.slowHistory = 4000));
    await tid(page, "pl-issue-create").click();
    await box(page, "pl-issue-body-box").fill("half written");
    const before = mock.activity;
    await expect(tid(page, "pl-history")).toBeAttached();
    // Then two more reads of the activity, ten seconds apart.
    await expect.poll(() => mock.activity, { timeout: 45_000 }).toBeGreaterThanOrEqual(before + 2);
    await expect(box(page, "pl-issue-dialog")).toBeVisible();
    await expect(box(page, "pl-issue-body-box")).toHaveValue("half written");
    await expect(tid(page, "pl-issue-create")).toHaveCount(1);
    expect(mock.reads).toBe(1);
  });

  test("the box says what mentions do, and the Close box says an issue we opened stays open", async ({ page }) => {
    await setup(page, (m) => (m.item = { ...m.item, stage: "needs_human" }));
    await tid(page, "pl-issue-create").click();
    await expect(box(page, "pl-issue-mentions")).toContainText("@name or #number");
    await box(page, "pl-issue-confirm").click();
    await expect(tid(page, "pl-issue-link")).toBeVisible();
    await tid(page, "pl-op-close").click();
    await expect(box(page, "pl-op-dialog")).toContainText("The GitHub issue stays open.");
  });

  test("the Close box says nothing of an issue where we opened none", async ({ page }) => {
    await setup(page, (m) => (m.item = { ...m.item, stage: "needs_human" }));
    await expect(tid(page, "pl-issue-create")).toBeVisible();
    await tid(page, "pl-op-close").click();
    await expect(box(page, "pl-op-dialog")).toBeVisible();
    await expect(box(page, "pl-op-dialog")).not.toContainText("GitHub issue");
  });

  test("an item with its own issue is not asked about", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.item = { ...m.item, issue_number: 7 }));
    await expect(page.getByRole("button", { name: ISSUE })).toHaveCount(0);
    expect(mock.reads).toBe(0);
  });

  test("a planned part is not asked about", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.item = { ...m.item, parent_issue_number: null }));
    await expect(page.getByRole("button", { name: ISSUE })).toHaveCount(0);
    expect(mock.reads).toBe(0);
  });

  test("a read that failed is made again when the same card is opened again", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.get = refused(502, "github_unavailable")));
    await expect.poll(() => mock.reads).toBeGreaterThan(0);
    mock.get = offered();
    await tid(page, "pl-back").click();
    await page.locator(`${WIN} [data-testid="pl-card"][data-id="${ID}"]`).click();
    await expect(tid(page, "pl-issue-create")).toBeVisible();
  });

  test("a refused read shows no button", async ({ page }) => {
    const { mock } = await setup(page, (m) => (m.get = refused(403, "insufficient_role")));
    // A card that is opened again reads again, so this is not a count of one.
    await expect.poll(() => mock.reads).toBeGreaterThan(0);
    await expect(page.getByRole("button", { name: ISSUE })).toHaveCount(0);
  });
});
