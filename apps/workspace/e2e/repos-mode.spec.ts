// apps/workspace/e2e/repos-mode.spec.ts
//
// D#6 R5b-2b-iii: the Repos app's mode picker on the built cloud dist, at the desktop, tablet and phone projects. Every call is answered by
// page.route(); the bodies are the ones runner-cloud's repoMode.ts and executionMode.ts really send (the 4xx bodies carry `error.code` and a
// message that must never be shown). The page carries the production CSP and Trusted Types. The state-by-state logic is in
// test/repos-mode.test.mjs; this file covers what needs the real DOM: the radiogroup and its labels, the disabled reason wired by
// aria-describedby, the typed-name gate on the real input, focus on the error, and that nothing overflows a phone.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { bootToDesktop } from "./helpers/boot";
import { COPY as REAL_COPY } from "../../../packages/runner-protocol/src/copy.ts";
import { HUMAN_MERGE_LINE } from "../apps/repos/repos-lock.js";

const V1 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1");
const readFixture = (...p: string[]) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const REPOS = readFixture("listRepos", "200-page.json");
const SETTINGS = readFixture("getRepoSettings", "200-ok.json");
const WEB = REPOS.data[0].id as string;
const NAME = "acme/widgets";
const HASH = "ab".repeat(32);
const NEW_HASH = "cd".repeat(32);
const SERVER_TEXT = "SERVER TEXT THAT MUST NEVER BE SHOWN";
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const APP = `#windows-container .fulc-window[data-app-id="repos"]`;
const tid = (page: Page, id: string) => page.locator(`${APP} [data-testid="${id}"]`);

const COPY = {
  title: "Where this repo's work runs",
  sandbox: "Sandbox",
  sandboxHelp: "The agent runs in our cloud sandbox.",
  localOnly: "Local-only",
  localOnlyHelp: "The agent runs on your machine. Reviews run on your machine.",
  cloudVerified: "Cloud-verified",
  cloudVerifiedHelp: "The agent runs on your machine. Each pull request is reviewed in our sandbox on the API key you connect.",
  keyRequired: "Cloud-verified review runs on an API key you connect.",
  keyRequiredWhy: "Cloud-verified is off until a model API key is connected.",
  typeName: "Type the repository's full name to confirm.",
  apply: "Change mode",
  cancel: "Cancel",
  saving: "Saving...",
  saved: "Saved. The mode changed.",
  leaveCancels: "Moving this repo to the sandbox cancels its queued runner runs. A run that is already running is not stopped.",
  leaveQueued: "Queued runner runs that this change cancels and that need starting again: {n}.",
  leaveSetsAside: "The allowances and check command you approved for this repo are set aside when it leaves your runner, so approve them again before any job carries them.",
  leaveAutoMergeOff: "This change turns off \"Merge after reviews on your machine\" for this repo.",
  mainAutoMergeStays: "This change does not turn off this repo's Auto-merge setting. It stays on, so a pull request that passes review can be merged automatically unless another rule holds it for a person. You can turn it off with the Auto-merge switch on this page.",
  needsReapproval: "This repo's approved allowances and check command are set aside. Approve them again in this repo's runner sandbox settings before any job carries them.",
  adminOnly: "Only owners and admins can change this.",
  saveFailed: "That change couldn't be saved. Try again.",
  nameMismatch: "That isn't the repository's name. Type it exactly, including capital letters.",
  copyChanged: "The wording changed, so it was reloaded. Read it and confirm again.",
  keyGone: "No usable model API key is connected any more, so cloud-verified stayed off.",
  publicRepo: "A public repository can't run on a runner.",
  visibilityUnknown: "The repository's visibility couldn't be read. Try again in a moment.",
};
const view = (over: Record<string, unknown> = {}) => ({
  repo_id: WEB, execution_mode: "sandbox", full_name: NAME, key_required: false, copy_sha256: HASH, can_change: true,
  pending_runner_runs: 0, allowances_in_force: false, allowances_set_aside: false, auto_merge: false, copy: COPY, ...over,
});

interface Mock {
  view: Record<string, unknown>;
  getStatus: number;
  posts: unknown[];
  postReply?: () => Promise<{ status: number; json: unknown }>;
  getGate?: Promise<void>;
}

async function setup(page: Page, opts: { view?: Record<string, unknown>; getStatus?: number; admin?: boolean; getGate?: Promise<void>; mainAutoMerge?: boolean; locked?: boolean } = {}) {
  const appErrors: string[] = [];
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && appErrors.push(m.text()));
  page.on("pageerror", (e) => appErrors.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP ${e.violatedDirective}`)));
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  const mock: Mock = { view: opts.view ?? view(), getStatus: opts.getStatus ?? 200, posts: [], getGate: opts.getGate };
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/cloud/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), is_admin: opts.admin ?? true } });
  });
  let settings = { ...SETTINGS, auto_merge: opts.mainAutoMerge ?? false, ...(opts.locked ? { human_merge_only: true } : {}) };
  await page.route("**/api/v1/repos**", (route) => {
    const u = new URL(route.request().url());
    if (!u.pathname.endsWith("/settings")) return json(route, 200, REPOS);
    if (route.request().method() === "PATCH") settings = { ...settings, ...JSON.parse(route.request().postData() ?? "{}") };
    return json(route, 200, settings);
  });
  await page.route("**/api/runners/repos/*/execution-mode", async (route) => {
    const req = route.request();
    expect(new URL(req.url()).pathname).toBe(`/api/runners/repos/${WEB}/execution-mode`);
    if (req.method() === "GET") {
      if (mock.getGate) await mock.getGate;
      return mock.getStatus === 200 ? json(route, 200, mock.view) : json(route, mock.getStatus, { error: { code: "internal", message: SERVER_TEXT } });
    }
    mock.posts.push(JSON.parse(req.postData() ?? "{}"));
    const r = mock.postReply ? await mock.postReply() : { status: 200, json: { execution_mode: (JSON.parse(req.postData() ?? "{}") as { mode: string }).mode, changed: true, cancelled_runs: 0 } };
    return json(route, r.status, r.json);
  });
  await bootToDesktop(page);
  await page.locator('.dock-icon[data-app-id="repos"]').click();
  await expect(page.locator(APP)).toBeVisible();
  await tid(page, "repos-open").first().click();
  return { mock, appErrors };
}

const refusal = (status: number, code: string) => ({ status, json: { error: { code, message: SERVER_TEXT } } });
const pick = async (page: Page, mode: string) => tid(page, `repos-mode-${mode}`).check();

test.describe("D#6 R5b-2b-iii: repo mode picker (mocked API)", () => {
  test("the three modes are radios in a labelled radiogroup, with the current one checked and the copy's words", async ({ page }) => {
    const { appErrors } = await setup(page, { view: view({ execution_mode: "runner_local" }) });
    await expect(tid(page, "repos-mode-group")).toHaveAttribute("role", "radiogroup");
    await expect(page.locator(`${APP} [role=radiogroup][aria-label="${COPY.title}"]`)).toHaveCount(1);
    await expect(page.getByRole("radio", { name: new RegExp(COPY.sandbox) })).toBeVisible();
    await expect(tid(page, "repos-mode-sandbox")).not.toBeChecked();
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    await expect(tid(page, "repos-mode-runner_verified")).not.toBeChecked();
    await expect(tid(page, "repos-mode")).toContainText(COPY.sandboxHelp);
    await expect(tid(page, "repos-mode")).toContainText(COPY.localOnlyHelp);
    await expect(tid(page, "repos-mode-confirm")).toHaveCount(0);
    expect(appErrors).toEqual([]);
  });

  test("a local-only repo that is public now shows as blocked, with the copy sentence", async ({ page }) => {
    const { appErrors } = await setup(page, { view: view({ execution_mode: "runner_local", runner_blocked: "public_repo" }) });
    await expect(tid(page, "repos-mode-blocked")).toHaveText(COPY.publicRepo);
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    expect(appErrors).toEqual([]);
  });

  test("a local-only repo with nothing blocking it has no blocked sentence", async ({ page }) => {
    const { appErrors } = await setup(page, { view: view({ execution_mode: "runner_local", runner_blocked: null }) });
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    await expect(tid(page, "repos-mode-blocked")).toHaveCount(0);
    expect(appErrors).toEqual([]);
  });

  test("local-only: picking it opens the question; apply waits for the exact name; the POST has the mode and the name and no hash", async ({ page }) => {
    const { mock, appErrors } = await setup(page);
    await pick(page, "runner_local");
    await expect(tid(page, "repos-mode-confirm")).toBeVisible();
    await expect(tid(page, "repos-mode-apply")).toBeDisabled();
    for (const wrong of ["acme/widget", "Acme/widgets", "acme/widgets "]) {
      await tid(page, "repos-mode-name").fill(wrong);
      await expect(tid(page, "repos-mode-apply")).toBeDisabled();
    }
    await tid(page, "repos-mode-name").fill(NAME);
    await expect(tid(page, "repos-mode-apply")).toBeEnabled();
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-saved")).toHaveText(COPY.saved);
    expect(mock.posts).toEqual([{ mode: "runner_local", confirm_repo: NAME }]);
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    await expect(tid(page, "repos-mode-confirm")).toHaveCount(0);
    expect(appErrors).toEqual([]);
  });

  test("cloud-verified: the wording is shown, the name gate holds, and the POST carries the hash the server gave", async ({ page }) => {
    const { mock, appErrors } = await setup(page);
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-wording")).toHaveText(COPY.cloudVerifiedHelp);
    await expect(tid(page, "repos-mode-apply")).toBeDisabled();
    await tid(page, "repos-mode-name").fill(NAME.toUpperCase());
    await expect(tid(page, "repos-mode-apply")).toBeDisabled();
    await tid(page, "repos-mode-apply").click({ force: true });
    expect(mock.posts).toEqual([]); // a press on the off button sends nothing
    await tid(page, "repos-mode-name").fill(NAME);
    await expect(tid(page, "repos-mode-apply")).toBeEnabled();
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-saved")).toHaveText(COPY.saved);
    expect(mock.posts).toEqual([{ mode: "runner_verified", confirm_repo: NAME, copy_sha256: HASH }]);
    await expect(tid(page, "repos-mode-runner_verified")).toBeChecked();
    expect(appErrors).toEqual([]);
  });

  test("keyRequired: cloud-verified is off, its reason is wired to the radio by aria-describedby, and it cannot be picked", async ({ page }) => {
    const { mock, appErrors } = await setup(page, { view: view({ key_required: true }) });
    const radio = tid(page, "repos-mode-runner_verified");
    await expect(radio).toBeDisabled();
    await expect(tid(page, "repos-mode-sandbox")).toBeEnabled();
    await expect(tid(page, "repos-mode-runner_local")).toBeEnabled();
    const reasonId = await radio.getAttribute("aria-describedby");
    expect(reasonId).toBeTruthy();
    await expect(page.locator(`${APP} [id="${reasonId}"]`)).toHaveText(`${COPY.keyRequired} ${COPY.keyRequiredWhy}`);
    await radio.click({ force: true });
    await expect(tid(page, "repos-mode-confirm")).toHaveCount(0);
    expect(mock.posts).toEqual([]);
    expect(appErrors).toEqual([]);
  });

  test("leaving cloud-verified for the sandbox says the queued runs are cancelled; leaving it for local-only does not", async ({ page }) => {
    const { mock } = await setup(page, { view: view({ execution_mode: "runner_verified", key_required: true }) });
    await expect(tid(page, "repos-mode-runner_verified")).toBeChecked();
    await pick(page, "runner_local");
    await expect(tid(page, "repos-mode-effects")).toHaveCount(0);
    await pick(page, "sandbox");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveCancels, COPY.leaveQueued.replace("{n}", "0")]);
    await tid(page, "repos-mode-name").fill(NAME);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-saved")).toHaveText(COPY.saved);
    expect(mock.posts).toEqual([{ mode: "sandbox", confirm_repo: NAME }]);
  });

  // D#767 criterion 5: leaving a runner mode for the sandbox with a pending run, an allowance in force and auto-merge on.
  test("leaving local-only for the sandbox with a pending run, an approved allowance and auto-merge on shows all four effect sentences, in order", async ({ page }) => {
    await setup(page, { view: view({ execution_mode: "runner_local", pending_runner_runs: 1, allowances_in_force: true, auto_merge: true }) });
    await pick(page, "sandbox");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveCancels, COPY.leaveQueued.replace("{n}", "1"), COPY.leaveSetsAside, COPY.leaveAutoMergeOff]);
  });

  // D#767 criterion 6: moving from the sandbox onto a runner mode with the repo's allowances set aside.
  test("from the sandbox with allowances set aside, choosing local-only (and, separately, cloud-verified) shows only the re-approval sentence", async ({ page }) => {
    await setup(page, { view: view({ execution_mode: "sandbox", allowances_set_aside: true }) });
    await pick(page, "runner_local");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.needsReapproval]);
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.needsReapproval]);
  });

  test("from the sandbox with allowances not set aside, choosing a runner mode shows no effect sentence", async ({ page }) => {
    await setup(page, { view: view({ execution_mode: "sandbox", allowances_set_aside: false }) });
    await pick(page, "runner_local");
    await expect(tid(page, "repos-mode-effects")).toHaveCount(0);
  });

  // D#767 criterion 7 (amended): between the two runner modes, with auto-merge off, neither direction shows an effect sentence.
  test("local-only to cloud-verified with auto-merge off shows no effect sentences, even with a pending run and allowances set aside", async ({ page }) => {
    await setup(page, { view: view({ execution_mode: "runner_local", allowances_set_aside: true, pending_runner_runs: 5 }) });
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-effects")).toHaveCount(0);
  });

  // Amended: the server turns auto-merge off on any move that leaves local-only, so cloud-verified says so too.
  test("local-only with auto-merge on, picking cloud-verified shows only the auto-merge sentence", async ({ page }) => {
    await setup(page, { view: view({ execution_mode: "runner_local", auto_merge: true, pending_runner_runs: 5 }) });
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveAutoMergeOff]);
  });

  test("with the repo's own Auto-merge on, both moves off local-only say it stays on, and the open confirm step follows the switch", async ({ page }) => {
    const { appErrors } = await setup(page, { view: view({ execution_mode: "runner_local", auto_merge: true }), mainAutoMerge: true });
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveAutoMergeOff, COPY.mainAutoMergeStays]);
    await pick(page, "sandbox");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveCancels, COPY.leaveQueued.replace("{n}", "0"), COPY.leaveAutoMergeOff, COPY.mainAutoMergeStays]);
    await tid(page, "repos-auto-merge").click();
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveCancels, COPY.leaveQueued.replace("{n}", "0"), COPY.leaveAutoMergeOff]);
    expect(appErrors).toEqual([]);
  });

  test("on a repo locked to human merges with Auto-merge still on, neither move off local-only says it can merge", async ({ page }) => {
    const { appErrors } = await setup(page, { view: view({ execution_mode: "runner_local", auto_merge: true }), mainAutoMerge: true, locked: true });
    await expect(tid(page, "repos-human-merge-only")).toBeVisible();
    await expect(tid(page, "repos-auto-merge")).toBeChecked();
    await pick(page, "sandbox");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveCancels, COPY.leaveQueued.replace("{n}", "0"), COPY.leaveAutoMergeOff]);
    await pick(page, "runner_verified");
    await expect(tid(page, "repos-mode-effect")).toHaveText([COPY.leaveAutoMergeOff]);
    expect(appErrors).toEqual([]);
  });

  // The real mode description promises automatic merging, which the placeholder copy above does not.
  for (const locked of [true, false]) {
    for (const from of ["runner_local", "sandbox"]) {
      test(`the cloud-verified step from ${from}, with the real description, on ${locked ? "a locked repo says beside it that a person merges" : "an unlocked repo adds nothing"}`, async ({ page }) => {
        const real = { ...COPY, cloudVerifiedHelp: REAL_COPY.cloudVerified };
        const { appErrors } = await setup(page, { view: view({ execution_mode: from, copy: real }), locked });
        await pick(page, "runner_verified");
        expect(REAL_COPY.cloudVerified).toContain("can merge automatically");
        await expect(tid(page, "repos-mode-wording")).toHaveText(REAL_COPY.cloudVerified);
        await expect(tid(page, "repos-mode-locked")).toHaveText(locked ? [HUMAN_MERGE_LINE] : []);
        // The other target's step prints no such description, so it gets no lock sentence.
        await pick(page, from === "sandbox" ? "runner_local" : "sandbox");
        await expect(tid(page, "repos-mode-confirm")).toBeVisible();
        await expect(tid(page, "repos-mode-wording")).toHaveCount(0);
        await expect(tid(page, "repos-mode-locked")).toHaveCount(0);
        expect(appErrors).toEqual([]);
      });
    }
  }

  test("while saving the button reads Saving and everything is off; a 500 shows the app's own sentence, focus lands on it, and the choice is kept", async ({ page }) => {
    const { mock, appErrors } = await setup(page);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    mock.postReply = async () => { await gate; return refusal(500, "internal"); };
    await pick(page, "runner_local");
    await tid(page, "repos-mode-name").fill(NAME);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-apply")).toHaveText(COPY.saving);
    await expect(tid(page, "repos-mode-apply")).toBeDisabled();
    await expect(tid(page, "repos-mode-sandbox")).toBeDisabled();
    await expect(tid(page, "repos-mode-name")).toBeDisabled();
    release();
    await expect(tid(page, "repos-mode-error")).toHaveText(COPY.saveFailed);
    await expect(tid(page, "repos-mode-error")).toBeFocused();
    await expect(page.locator(APP)).not.toContainText(SERVER_TEXT);
    await expect(tid(page, "repos-mode-confirm")).toBeVisible();
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    expect(appErrors).toEqual([]);
  });

  test("a server 409 copy_changed shows the wording sentence with focus on it, re-reads, and the next confirm carries the new hash", async ({ page }) => {
    const { mock } = await setup(page);
    mock.postReply = async () => {
      mock.view = view({ copy_sha256: NEW_HASH });
      mock.postReply = undefined;
      return refusal(409, "copy_changed");
    };
    await pick(page, "runner_verified");
    await tid(page, "repos-mode-name").fill(NAME);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-error")).toHaveText(COPY.copyChanged);
    await expect(tid(page, "repos-mode-error")).toBeFocused();
    await expect(page.locator(APP)).not.toContainText(SERVER_TEXT);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-saved")).toHaveText(COPY.saved);
    expect(mock.posts).toEqual([
      { mode: "runner_verified", confirm_repo: NAME, copy_sha256: HASH },
      { mode: "runner_verified", confirm_repo: NAME, copy_sha256: NEW_HASH },
    ]);
  });

  test("a server 409 api_key_required shows the key sentence and turns cloud-verified off after the re-read", async ({ page }) => {
    const { mock } = await setup(page);
    mock.postReply = async () => {
      mock.view = view({ key_required: true });
      return refusal(409, "api_key_required");
    };
    await pick(page, "runner_verified");
    await tid(page, "repos-mode-name").fill(NAME);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-error")).toHaveText(COPY.keyGone);
    await expect(tid(page, "repos-mode-error")).toBeFocused();
    await expect(tid(page, "repos-mode-runner_verified")).toBeDisabled();
  });

  test("a 400 name mismatch from the server is its own sentence; a 403 turns the picker read-only", async ({ page }) => {
    const { mock } = await setup(page);
    mock.postReply = async () => refusal(400, "confirmation_mismatch");
    await pick(page, "runner_local");
    await tid(page, "repos-mode-name").fill(NAME);
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-error")).toHaveText(COPY.nameMismatch);
    mock.postReply = async () => refusal(403, "forbidden");
    await tid(page, "repos-mode-apply").click();
    await expect(tid(page, "repos-mode-error")).toHaveText(COPY.adminOnly);
    await expect(tid(page, "repos-mode-sandbox")).toBeDisabled();
    await expect(tid(page, "repos-mode-admin-only")).toHaveText(COPY.adminOnly);
  });

  test("a member sees the mode but every option is off and the admin-only line is wired to the radios", async ({ page }) => {
    const { mock } = await setup(page, { view: view({ can_change: false, execution_mode: "runner_local" }), admin: false });
    for (const m of ["sandbox", "runner_local", "runner_verified"]) await expect(tid(page, `repos-mode-${m}`)).toBeDisabled();
    await expect(tid(page, "repos-mode-runner_local")).toBeChecked();
    const id = await tid(page, "repos-mode-sandbox").getAttribute("aria-describedby");
    await expect(page.locator(`${APP} [id="${id}"]`)).toHaveText(COPY.adminOnly);
    expect(mock.posts).toEqual([]);
  });

  test("loading is shown while the read is out, and a failed read shows a sentence of the app's own, never the server's text", async ({ page }) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    await setup(page, { getStatus: 500, getGate: gate });
    await expect(tid(page, "repos-mode-loading")).toBeVisible();
    release();
    await expect(tid(page, "repos-mode-load-error")).toBeVisible();
    await expect(page.locator(APP)).not.toContainText(SERVER_TEXT);
    await expect(tid(page, "repos-mode-sandbox")).toHaveCount(0);
  });

  test("the picker fits the window: nothing scrolls sideways at this viewport", async ({ page }) => {
    await setup(page);
    await pick(page, "runner_verified");
    await tid(page, "repos-mode-name").fill(NAME);
    const over = await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      const box = el.closest(".repos-app") as HTMLElement;
      return { picker: el.scrollWidth - el.clientWidth, app: box.scrollWidth - box.clientWidth };
    }, `${APP} [data-testid="repos-mode"]`);
    expect(over.picker).toBeLessThanOrEqual(0);
    expect(over.app).toBeLessThanOrEqual(0);
  });
});
