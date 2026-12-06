// apps/workspace/e2e/journey-onboarding-j5.spec.ts
//
// D#845 ON-17a3: journey J5, halt and operate on a session VM (D#842 O8 on the microVM path). The Team app's own controls: Halt, then the halt applied (seconds, at most 30), a Resume that is
// refused while halted, Clear halt, and Start engine, after which the engine is live again. The operate journey's fake cloud (helpers/journey.ts) answers the halt and command routes as O8 does;
// this spec adds only what a session VM changes: the engine's session is stopped by the halt (and stays stopped until Start engine), the timeline records `halt_applied` with its `method`
// and `survivors`, and the start route. Those two numbers are the runner's report: a dry run reads the fake's (`fixture`), a live run reads the cloud's own timeline (`api`).
// Live: JOURNEY_REPO (as the Team picker names it) and JOURNEY_CONFIRM_REPO (the same, typed again: a halt is not undone by itself).
import { test, expect, type Page } from "@playwright/test";
import { waitForDesktop } from "./helpers/boot";
import { FakeCloud } from "./helpers/journey";
import { LIVE, WAIT, api, gate, ledger, openApp } from "./helpers/onboarding-journey";

const J = "J5";
const WIN = `#windows-container .fulc-window[data-app-id="team"]`;
const repoName = LIVE ? process.env.JOURNEY_REPO ?? "" : "acme-labs/widgets";
const t = (page: Page, id: string) => page.locator(`${WIN} [data-testid="${id}"]`);
/** The fake's session state: running until the halt lands, stopped (reason `halt`) until Start engine. The cloud's own answers carry the same fields. */
class SessionCloud extends FakeCloud {
  session = "running";
  started = 0;
  stoppedAt = new Date().toISOString();
  events: Array<{ seq: number; ts: string; kind: string; detail: Record<string, unknown> }> = [];
  /** Called from the repos read: a landed halt stops the session once, with the runner's report of how (a microVM session is stopped with the VM, nothing left running). */
  settle(): void {
    if (this.repo.halted && !this.repo.halt_pending && this.session === "running") {
      this.session = "stopped";
      this.stoppedAt = new Date().toISOString();
      this.events.unshift({ seq: 10, ts: this.stoppedAt, kind: "halt_applied", detail: { halt_epoch: 1, method: "vm_stop", survivors: 0 } });
    }
  }
  async layer(page: Page): Promise<void> {
    await this.install(page);
    const send = (route: import("@playwright/test").Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    await page.route((u) => /^\/api\/v1\/engine\/repos(\/|$)/.test(u.pathname), (route) => {
      const p = new URL(route.request().url()).pathname;
      const post = route.request().method() === "POST";
      if (!post && p === "/api/v1/engine/repos") {
        this.settle();
        return send(route, 200, this.F.envelope([{ ...this.repo, session: { state: this.session, last_start_mode: this.started ? "resumed" : null, last_start_at: this.started ? new Date().toISOString() : null, stopped_reason: this.session === "stopped" ? "halt" : null, state_at: this.session === "stopped" ? this.stoppedAt : null } }]));
      }
      if (!post && p.endsWith("/timeline")) { this.settle(); return send(route, 200, { ...this.F.envelope(this.events.map((e) => ({ session_id: this.repo.session_id, ...e }))), withheld_events: 0 }); }
      if (post && p.endsWith("/start")) {
        if (this.repo.halted) return send(route, 409, { error: { code: "halted", message: "server text that must never be shown", request_id: "r" } });
        this.session = "running";
        this.started++;
        this.events.unshift({ seq: 11, ts: new Date().toISOString(), kind: "host_started", detail: { reason: "start" } });
        return send(route, 200, { job_id: "j0000000-0000-4000-8000-000000000002", kind: "engine_session_start", operate_epoch: 1, already_issued: false });
      }
      return route.fallback();
    });
  }
}
const fake = new SessionCloud();

/** The Team window on the journey's repo, after a boot or a reload (the saved windows come back about 200 ms after the desktop, so a press waits for them). */
async function team(page: Page) {
  await openApp(page, "team");
  await expect(t(page, "tm-loading")).toHaveCount(0);
  if (LIVE) await t(page, "tm-repo").selectOption({ label: repoName });
  await expect(t(page, "tm-operate")).toBeVisible();
}
async function reload(page: Page) {
  await page.reload();
  await waitForDesktop(page);
  await team(page);
}
/** The events the cloud's timeline route gives for the repo (the page allows only `halt_applied`'s epoch, method and survivors through): read after a reload, from the API. */
async function haltEvent(page: Page) {
  const repos = (await api(page, "GET", "/api/v1/engine/repos")).body.items as Array<{ repo_id: string; full_name: string }>;
  const repo = repos.find((r) => r.full_name === repoName);
  expect(repo, `the engine repos list has no ${repoName}`).toBeTruthy();
  const tl = await api(page, "GET", `/api/v1/engine/repos/${repo!.repo_id}/timeline?limit=100`);
  expect(tl.status).toBe(200);
  return (tl.body.items as Array<{ kind: string; detail: { method: string; survivors: number } }>).find((e) => e.kind === "halt_applied")?.detail;
}

test.beforeAll(async ({}, info) => {
  gate(String(info.project.use.baseURL ?? ""));
  if (LIVE && (repoName === "" || process.env.JOURNEY_CONFIRM_REPO !== repoName)) throw new Error("a live J5 halts the engine: set JOURNEY_REPO and the same name in JOURNEY_CONFIRM_REPO");
});
test.beforeEach(async ({ page }) => {
  if (!LIVE) await fake.layer(page);
  await page.goto("/");
  await waitForDesktop(page);
});
test.afterAll(() => fake.dispose());

test("J5 halt a session VM, see it applied, Resume is refused, clear, Start engine, and it is live again", async ({ page }) => {
  await team(page);
  await expect(t(page, "tm-chip")).toHaveText("Engine connection: Live");
  await expect(t(page, "tm-next-start")).toHaveCount(0);
  // Halt, through the confirm step. The chip says Halting until the machine confirms it stopped the engine; the seconds are what the person waits.
  await t(page, "tm-halt-btn").click();
  await expect(t(page, "tm-halt-confirm-text")).toContainText("now and kills its agents.");
  const from = Date.now();
  await t(page, "tm-halt-yes").click();
  await expect(t(page, "tm-halt-chip")).toHaveText("Halting…");
  await expect(t(page, "tm-halt-chip")).toHaveText(/^Halted/, { timeout: WAIT });
  const seconds = Math.round((Date.now() - from) / 100) / 10;
  expect(seconds).toBeLessThanOrEqual(30);
  ledger(J, "halt_applied_s", seconds);
  // The timeline's own record, read from the API after a reload: how the session was stopped, and what survived.
  await reload(page);
  await expect(t(page, "tm-halt-chip")).toHaveText(/^Halted/);
  const halt = await haltEvent(page);
  expect(halt?.method).toBe("vm_stop");
  expect(halt?.survivors).toBe(0);
  ledger(J, "halt_applied_method", halt!.method, LIVE ? "api" : "fixture");
  ledger(J, "halt_applied_survivors", halt!.survivors, LIVE ? "api" : "fixture");
  // A command is refused while halted: Resume is locked with its reason and sends nothing, and the engine's own start is refused by the cloud.
  const sent = fake.posts.length;
  await expect(t(page, "tm-op-resume")).toHaveAttribute("aria-disabled", "true");
  await expect(t(page, "tm-op-why")).toHaveText("The engine is halted.");
  await t(page, "tm-op-resume").click({ force: true });
  if (!LIVE) expect(fake.posts.length).toBe(sent);
  ledger(J, "resume_refused_while_halted", 1);
  // Clear the halt. The engine is not started again by it: the next-step card offers Start engine.
  await t(page, "tm-clear-btn").click();
  await t(page, "tm-halt-yes").click();
  await expect(t(page, "tm-halt-chip")).toHaveText("", { timeout: WAIT });
  await reload(page);
  await expect(t(page, "tm-halt-chip")).toHaveText("");
  await expect(t(page, "tm-op-resume")).toHaveAttribute("aria-disabled", "false");
  await expect(t(page, "tm-chip")).not.toHaveText("Engine connection: Live");
  await expect(t(page, "tm-next-start")).toHaveText("Start engine");
  ledger(J, "halt_cleared_after_reload", 1);
  // Start engine, with the page's own button; after a reload the chip reads Live and the card is gone.
  await t(page, "tm-next-start").click();
  await expect(t(page, "tm-next-start")).toHaveCount(0, { timeout: WAIT });
  await reload(page);
  await expect(t(page, "tm-chip")).toHaveText("Engine connection: Live", { timeout: WAIT });
  await expect(t(page, "tm-next-start")).toHaveCount(0);
  ledger(J, "live_again_after_start", 1);
  if (!LIVE) expect(fake.started).toBe(1);
});
