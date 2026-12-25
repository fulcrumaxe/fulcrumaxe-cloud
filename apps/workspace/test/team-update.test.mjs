// apps/workspace/test/team-update.test.mjs
//
// The Team app's engine update card (ON-15d). The cloud sends one fact per repo, `engine_update: {behind, update} | null`; every sentence, the progress step, the pull
// request link and the button are chosen here by those closed values. Pinned: every phase, every sub-step, every failure code (and that no code the runner protocol can
// send is left without words), who gets the button, the request, every answer and refusal, and a click on the real button (the page itself is driven on the built output
// in e2e/team.spec.ts).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPOS_URL, SETTINGS_URL, createTeam, createTeamApi, describe as describeState, layoutUrl, migrateLayoutUrl, readRepos, updateMergeUrl, updateUrl } from "../apps/team/team-model.js";
import { NO_OP, UPDATE_WORDS, describeEngineUpdate, mergeKey, readEngineUpdate, readLayoutOffer, readMergeOffer, updateFailure, updateNodes } from "../apps/team/team-operate.js";
import { REPO_A, makeFixtures } from "./fixtures/team/fixtures.mjs";

const NOW = Date.parse("2026-11-16T15:00:00.000Z");
const F = makeFixtures(NOW);
const POST = "POST " + updateUrl(REPO_A);
const e = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });
const flush = () => new Promise((r) => setTimeout(r, 0));
const strings = (v) => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);

const upd = (over = {}) => ({ from_version: "1.4.0", to_version: "1.5.0", phase: "push", sub_step: "engine_fetch", state: "started", failure_code: null, pr: null, ...over });
const card = (over = {}) => ({ behind: null, update: upd(), ...over });
const BEHIND = { from: "1.4.0", to: "1.5.0" };

/** A Team whose repo list carries `engine_update`; `answer` is what the update route says (a function or an Error is used as in the other fakes). */
async function carded(engineUpdate, { canEdit = true, operate = true, layout, moveAnswer, mergeRead, mergeAnswer, listReads, answer = { update_id: "u1", job_id: "j1", attempt: 1, from_version: "1.4.0", to_version: "1.5.0", branch: "fx/engine-update-1.5.0" } } = {}) {
  const log = [];
  const routes = {
    ["GET " + SETTINGS_URL]: F.settings({ can_edit: canEdit, operate_enabled: operate }),
    ["GET " + REPOS_URL]: F.list([F.repo({ operate_enabled: operate, engine_update: engineUpdate })]),
    [POST]: answer,
    ...(layout === undefined ? {} : { ["GET " + layoutUrl(REPO_A)]: layout }),
    ...(moveAnswer === undefined ? {} : { ["POST " + migrateLayoutUrl(REPO_A)]: moveAnswer }),
    ...(mergeRead === undefined ? {} : { ["GET " + updateMergeUrl(REPO_A)]: mergeRead }),
    ...(mergeAnswer === undefined ? {} : { ["POST " + updateMergeUrl(REPO_A)]: mergeAnswer }),
  };
  const call = vi.fn(async (method, path, body) => {
    log.push([method, path, body]);
    // `listReads` counts the reads of the repo list; past the cap the read fails, so a refresh loop ends in a wrong count instead of exhausting a worker's memory
    if (listReads && method === "GET" && path === REPOS_URL && ++listReads.n > 5) throw e(500, "runaway");
    const r = routes[method + " " + path];
    if (r === undefined) {
      if (path.includes("/agents") || path.includes("/lanes") || path.includes("/gates") || path.includes("/log") || path.includes("/stats") || path.includes("/usage")) return F.envelope([]);
      if (path.endsWith("/plan")) return null;
      if (path.includes("/commands")) return F.commands([]);
      if (path.includes("/decision-settings")) return F.dials();
      throw e(404, "not_found");
    }
    if (r instanceof Error) throw r;
    return r;
  });
  const t = createTeam({ client: createTeamApi(call), setTimer: () => 1, clearTimer: () => {}, setRepeat: () => 1, clearRepeat: () => {}, now: () => NOW });
  await t.load();
  log.length = 0;
  t.view = () => describeState(t.state, NOW);
  return { t, log, call, routes };
}
const view = async (eu, o) => (await carded(eu, o)).t.view().updateCard;

describe("the engine_update fact", () => {
  it("when only setup's value is known, the card says it was recorded at setup and does not present it as the installed version", async () => {
    const v = await view({ behind: { ...BEHIND, from_source: "setup" }, update: null });
    expect(v).toMatchObject({ title: "Update available (v1.5.0; recorded at setup: v1.4.0)", button: true });
    expect(readEngineUpdate({ behind: { ...BEHIND, from_source: "setup" }, update: null }).behind).toEqual({ ...BEHIND, recorded: true });
    // a version the machine reported reads as before
    expect((await view({ behind: { ...BEHIND, from_source: "session" }, update: null })).title).toBe("Update available (v1.4.0 → v1.5.0)");
    expect(readEngineUpdate({ behind: { ...BEHIND, from_source: "session" }, update: null }).behind).toEqual(BEHIND);
  });
  it("is read as the closed shape; anything else is nothing to show", () => {
    expect(readEngineUpdate(null)).toBeNull();
    expect(readEngineUpdate(undefined)).toBeNull();
    expect(readEngineUpdate("x")).toBeNull();
    expect(readEngineUpdate([])).toBeNull();
    expect(readEngineUpdate({ behind: null, update: null })).toBeNull();
    expect(readEngineUpdate({ behind: BEHIND, update: null })).toEqual({ behind: BEHIND, update: null, onHostStart: false });
    expect(readEngineUpdate({ behind: { from: "1.4", to: "1.5.0" }, update: null })).toBeNull(); // not MAJOR.MINOR.PATCH
    expect(readEngineUpdate({ behind: { from: "1.4.0", to: "<b>1.5.0</b>" }, update: null })).toBeNull();
    expect(readEngineUpdate(card({ update: upd({ phase: "reboot" }) }))).toBeNull();
    expect(readEngineUpdate(card({ update: upd({ state: "wat" }) }))).toBeNull();
    expect(readEngineUpdate(card({ update: upd({ phase: "done" }) }))).toBeNull(); // a finished update is nothing to show
    expect(readEngineUpdate(card({ update: upd({ pr: -3 }) })).update.pr).toBe(0);
    expect(readEngineUpdate(card({ update: upd({ pr: 2.5 }) })).update.pr).toBe(0);
    expect(readEngineUpdate(card({ update: upd({ failure_code: "Not A Code", sub_step: "../x" }) })).update).toMatchObject({ code: "", sub: "" });
    expect(readRepos([{ repo_id: REPO_A, full_name: "a/b" }])[0].engineUpdate).toBeNull();
  });
  it("a repo with no installed project, or nothing behind and nothing under way, draws no card", async () => {
    expect(await view(null)).toBeNull();
    expect(await view({ behind: null, update: null })).toBeNull();
  });
});

describe("update available", () => {
  it("says the two versions, offers Update, and draws no progress", async () => {
    const v = await view({ behind: BEHIND, update: null });
    expect(v).toMatchObject({ id: REPO_A, title: "Update available (v1.4.0 → v1.5.0)", detail: "", step: null, link: null, button: true, canStart: true, label: "Update", forbidden: "", said: "" });
    expect(UPDATE_WORDS.available("1.4.0", "1.5.0")).toBe("Update available (v1.4.0 → v1.5.0)");
  });
  it("once the merged update is applied the server sends the next release with no update: the card offers it, with no merged text and the button live (bug 57b)", async () => {
    const v = await view({ behind: { from: "0.4.5", to: "0.4.6", from_source: "session" }, update: null, applies_on_host_start: false });
    expect(v).toMatchObject({ title: "Update available (v0.4.5 → v0.4.6)", detail: "", button: true, canStart: true, label: "Update" });
    expect(v.title + v.detail).not.toMatch(/merged|under way/i);
  });
  it("a member sees the same card with the button disabled and the line that says why", async () => {
    expect(await view({ behind: BEHIND, update: null }, { canEdit: false })).toMatchObject({ button: true, canStart: false, forbidden: "Only an owner or admin can update the engine." });
  });
});

describe("progress: every phase and sub-step", () => {
  const SUBS = { engine_fetch: "fetching the new version", sandbox_boot: "starting a sandbox", workspace_in: "copying the project in", bootstrap: "applying the update", bundle_out: "collecting the changes", push: "sending the changes to GitHub" };
  for (const [sub, words] of Object.entries(SUBS)) {
    it(`push, ${sub}`, async () => {
      for (const state of ["started", "ok", "skipped"]) {
        const v = await view(card({ update: upd({ sub_step: sub, state }) }));
        expect(v).toMatchObject({ title: "Updating the engine (v1.4.0 → v1.5.0)", detail: "Step 1 of 4: Preparing the update (" + words + ").", step: { n: 1, of: 4 }, button: false, link: null });
      }
    });
  }
  it("push with no sub-step, or one the app does not know, says the step alone", async () => {
    for (const sub of [null, "pr_open", "brand_new"]) expect((await view(card({ update: upd({ sub_step: sub }) }))).detail).toBe("Step 1 of 4: Preparing the update.");
  });
  it("pr: Opening the pull request, with no link until it has a number", async () => {
    const v = await view(card({ update: upd({ phase: "pr", sub_step: "push", state: "ok" }) }));
    expect(v).toMatchObject({ detail: "Step 2 of 4: Opening the pull request.", step: { n: 2, of: 4 }, link: null });
  });
  it("await_merge: waits for a person, with the pull request linked", async () => {
    const v = await view(card({ update: upd({ phase: "await_merge", sub_step: "pr_open", state: "ok", pr: 41 }) }));
    expect(v).toMatchObject({ detail: "Step 3 of 4: Waiting for someone to merge the pull request.", step: { n: 3, of: 4 }, link: { href: "https://github.com/" + F.repo().full_name + "/pull/41", text: "Pull request #41" } });
  });
  it("restart: Restarting when Operate is on; says it waits when Operate is off", async () => {
    const eu = card({ update: upd({ phase: "restart", sub_step: "pr_merged", state: "ok", pr: 41 }) });
    expect(await view(eu, { operate: true })).toMatchObject({ detail: "Merged. Restarting the engine on v1.5.0.", step: { n: 4, of: 4 }, link: { text: "Pull request #41" } });
    expect(await view(eu, { operate: false })).toMatchObject({ detail: "Merged. The engine restarts on v1.5.0 when Operate is next on." });
  });
  it("restart on a machine whose runner cannot start an engine session: says it applies when the engine host next starts, whether or not Operate is on", async () => {
    const eu = card({ update: upd({ phase: "restart", sub_step: "pr_merged", state: "ok", pr: 41 }), applies_on_host_start: true });
    const want = "Merged. v1.5.0 applies the next time the engine host starts on this machine, once fx-runner is up to date and the repo copy there has no conflicting local changes. If it is running, restart the engine host there to apply it now.";
    expect(await view(eu, { operate: true })).toMatchObject({ detail: want, step: { n: 4, of: 4 } });
    expect(await view(eu, { operate: false })).toMatchObject({ detail: want });
    expect(want).not.toMatch(/Restarting the engine on/);
    expect(readEngineUpdate(card({ applies_on_host_start: "true" })).onHostStart).toBe(false); // only the boolean true counts
    expect(await view(card({ update: upd({ phase: "restart" }), applies_on_host_start: false }), { operate: true })).toMatchObject({ detail: "Merged. Restarting the engine on v1.5.0." });
  });
  it("while one is under way there is no Update button, for an owner or a member, and no why line", async () => {
    for (const canEdit of [true, false]) expect(await view(card(), { canEdit })).toMatchObject({ button: false, forbidden: "" });
  });
  it("what is said to the page is the progress line, and only when there is one", async () => {
    expect((await view(card())).said).toBe("Step 1 of 4: Preparing the update (fetching the new version).");
    expect((await view({ behind: BEHIND, update: null })).said).toBe("");
  });
});

describe("failure: every code", () => {
  const WHY = {
    engine_fetch_failed: "the new version couldn't be downloaded", engine_checksum: "the download didn't match its checksum", engine_archive_refused: "the download wasn't accepted",
    bootstrap_failed: "the update step failed on the machine", bundle_refused: "the changes from the machine weren't accepted", push_failed: "the changes couldn't be sent to GitHub",
    direct_raced: "the update branch changed while it ran", vm_admission_refused: "the machine had no room for a sandbox", vm_boot_failed: "the sandbox didn't start",
    vm_egress_unavailable: "the sandbox couldn't reach the network", vm_token_delivery_failed: "the sandbox couldn't be given access", vm_workspace_failed: "the project couldn't be copied into the sandbox",
    vm_teardown_incomplete: "the sandbox didn't shut down cleanly", job_expired: "the machine didn't pick up the update in time", job_silent: "the machine went quiet", job_overran: "the update took too long",
    engine_unsupported: "this machine can't run that version", kind_unsupported: "this machine can't run updates yet", pr_open_failed: "GitHub didn't open the pull request",
    pr_scope_refused: "the update touched files it shouldn't have", update_head_changed: "the update branch changed after it was pushed", pr_closed: "the pull request was closed without merging",
    pr_not_opened: "the pull request was never opened", engine_migrate_unsupported: "this version of the engine can't move a project to the new layout yet",
  };
  const failed = (code, over = {}) => card({ behind: BEHIND, update: upd({ phase: "failed", state: "failed", failure_code: code, ...over }) });
  it("every code has its own sentence, Try again, and no progress step", async () => {
    for (const [code, why] of Object.entries(WHY)) {
      expect(await view(failed(code)), code).toMatchObject({ title: "Update available (v1.4.0 → v1.5.0)", detail: "The update to v1.5.0 didn't finish (" + why + ").", step: null, button: true, label: "Try again", canStart: true });
    }
  });
  it("the table is exactly the app's words, and every code the runner protocol can send an update with has words or is named here as one an update never reports", () => {
    expect(UPDATE_WORDS.why).toEqual(WHY);
    const src = readFileSync(new URL("../../../packages/runner-protocol/src/machineJobs.ts", import.meta.url), "utf8");
    const list = (name) => [...(src.match(new RegExp("export const " + name + " = \\[([\\s\\S]*?)\\] as const")) || ["", ""])[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    const protocol = [...list("SETUP_FAILURE_CODES"), ...list("SETUP_VM_JOB_CODES")];
    expect(protocol.length).toBeGreaterThan(20);
    const NEVER_FOR_AN_UPDATE = ["too_large", "link", "export_failed", "plan_fetch_failed", "plan_checksum", "plan_invalid", "setup_status_refused", "finalize_failed", "install_head_changed", "labels_failed", "twin_head_moved", "private_tip_moved", "sync_unsafe_path", "conflict", "twin_too_large", "twin_not_empty", "twin_fetch_failed", "app_not_installed", "bad_input", "base_diverged", "base_not_ancestor", "base_not_on_default", "base_not_on_parent", "base_unavailable", "branch_exists", "merge_in_change", "no_changes", "pairing_changed", "pairing_self", "pr_failed", "private_path_change", "private_read_failed", "public_branch_moved", "public_tip_moved", "public_unavailable", "republish_base_missing", "republish_pairing_off", "republish_pr_closed", "republish_pr_merged", "rule_files_not_private", "scan_identity_mismatch", "scan_refused", "token_scope_mismatch", "unsafe_git_config", "token_refresh_failed", "layout_collision", "repo_tree_unknown"];
    for (const code of protocol) expect(Object.hasOwn(WHY, code) || NEVER_FOR_AN_UPDATE.includes(code), code).toBe(true);
  });
  it("a code the app does not know, or none, says the update didn't finish and nothing more", async () => {
    for (const code of [null, "parked", "brand_new", "Not-a-code"]) expect((await view(failed(code))).detail, String(code)).toBe("The update to v1.5.0 didn't finish.");
  });
  it("a failure reported by a step (state failed) is a failure whatever the phase says", async () => {
    expect(await view(failed("push_failed", { phase: "push" }))).toMatchObject({ detail: expect.stringContaining("couldn't be sent to GitHub"), step: null });
  });
  it("a failed update that has a pull request links it (a closed one)", async () => {
    expect((await view(failed("pr_closed", { pr: 41 }))).link).toEqual({ href: "https://github.com/" + F.repo().full_name + "/pull/41", text: "Pull request #41" });
  });
  it("a failure with nothing behind is titled as a failure and has no button", async () => {
    expect(await view({ behind: null, update: upd({ phase: "failed", state: "failed", failure_code: "job_silent" }) })).toMatchObject({ title: "Engine update failed (v1.4.0 → v1.5.0)", button: false });
  });
  it("a member sees the failure, and Try again disabled with the line that says why", async () => {
    expect(await view(failed("job_silent"), { canEdit: false })).toMatchObject({ button: true, canStart: false, label: "Try again", forbidden: "Only an owner or admin can update the engine." });
  });
});

describe("the link", () => {
  it("is built from the repo's own name and a whole number, and never from a name that is not owner/name", () => {
    const st = (name) => [{ settings: { canEdit: true }, op: {} }, { id: REPO_A, name, operate: true, engineUpdate: readEngineUpdate(card({ update: upd({ phase: "await_merge", pr: 7 }) })) }];
    expect(describeEngineUpdate(...st("acme/widgets")).link.href).toBe("https://github.com/acme/widgets/pull/7");
    for (const bad of ["acme", "a/b/c", "acme/wid gets", "acme/<x>", "../x/y", ""]) expect(describeEngineUpdate(...st(bad)).link, bad).toBeNull();
  });
});

describe("no string of the card holds null, undefined or NaN, whatever the fact says", () => {
  it("across every phase, state and an unknown value", async () => {
    for (const phase of ["push", "pr", "await_merge", "restart", "failed"]) for (const state of ["started", "ok", "failed", "skipped"]) for (const pr of [null, 12]) {
      const v = await view(card({ behind: BEHIND, update: upd({ phase, state, pr, failure_code: state === "failed" ? "nope" : null }) }));
      for (const s of strings(v)) expect(s, phase + state).not.toMatch(/\bnull\b|undefined|NaN/);
    }
  });
});

describe("Update: the request and what is said after it", () => {
  it("one POST to the repo's update route with no body, then the list is read again", async () => {
    expect(updateUrl(REPO_A)).toBe("/api/v1/engine/repos/" + REPO_A + "/update");
    const { t, log } = await carded({ behind: BEHIND, update: null });
    expect(await t.operate.startUpdate()).toBe(true);
    expect(log[0]).toEqual(["POST", "/api/v1/engine/repos/" + REPO_A + "/update", undefined]);
    expect(log.filter(([m]) => m === "POST")).toHaveLength(1);
    expect(log.some(([m, p]) => m === "GET" && p === REPOS_URL)).toBe(true);
    expect(t.view().updateCard.note).toBe("Started the update to v1.5.0.");
  });
  it("a start with an answer the app cannot read still says it started", async () => {
    const { t } = await carded({ behind: BEHIND, update: null }, { answer: { to_version: "<b>x</b>" } });
    await t.operate.startUpdate();
    expect(t.view().updateCard.note).toBe("Started the update.");
  });
  it("says each refusal in its own words, never the server's, and reads the list again after a 404 or a 409", async () => {
    const cases = [
      [e(403, "forbidden"), "Only an owner or admin can update the engine."],
      [e(404, "not_found"), "That project isn't installed any more."],
      [e(409, "not_behind"), "The engine is already up to date."],
      [e(409, "update_live"), "An update is already under way."],
      [e(409, "setup_not_placed"), "This project isn't on a machine."],
      [e(409, "setup_changed"), "A new version came out while we got ready. Try again."],
      [e(409, "something_new"), "That didn't send. Try again."],
      [e(503, "not_configured"), "Updating isn't available right now. Try again later."],
      [e(503, "forbidden"), "That didn't send. Try again."],
      [e(401, "unauthorized"), "Your session has ended. Sign in again."],
      [e(500, "server_error"), "That didn't send. Try again."],
      [Object.assign(new Error("network"), { status: 0 }), "That didn't send. Try again."],
    ];
    for (const [err, sentence] of cases) {
      const { t, log } = await carded({ behind: BEHIND, update: null }, { answer: err });
      expect(await t.operate.startUpdate(), sentence).toBe(false);
      expect(t.view().updateCard.note).toBe(sentence);
      expect(t.view().updateCard.note).not.toContain("server text");
      expect(t.state.op.updateBusy).toBe(false);
      expect(log.filter(([m, p]) => m === "GET" && p === REPOS_URL).length > 0, String(err.status) + err.code).toBe(err.status === 404 || err.status === 409);
    }
    expect(updateFailure(undefined)).toBe("That didn't send. Try again.");
  });
  it("shows Starting the update… while the call is out and ignores a second press", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const r = await carded({ behind: BEHIND, update: null });
    r.call.mockImplementation(async (method, path) => { if (method === "POST") { await gate; return { to_version: "1.5.0" }; } return path === REPOS_URL ? F.list([F.repo({ operate_enabled: true, engine_update: { behind: BEHIND, update: null } })]) : path === SETTINGS_URL ? F.settings({ operate_enabled: true }) : F.envelope([]); });
    const first = r.t.operate.startUpdate();
    expect(r.t.view().updateCard).toMatchObject({ label: "Starting the update…", busy: true });
    expect(await r.t.operate.startUpdate()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(r.call.mock.calls.filter(([m]) => m === "POST")).toHaveLength(1);
    expect(r.t.view().updateCard).toMatchObject({ label: "Update", busy: false });
  });
  it("nothing is sent for a member, a card with no offer, or an update already under way", async () => {
    const m = await carded({ behind: BEHIND, update: null }, { canEdit: false });
    expect(await m.t.operate.startUpdate()).toBe(false);
    const live = await carded(card());
    expect(await live.t.operate.startUpdate()).toBe(false);
    const none = await carded(null);
    expect(await none.t.operate.startUpdate()).toBe(false);
    expect([m.log, live.log, none.log]).toEqual([[], [], []]);
  });
  it("the note belongs to the repo it was made on", async () => {
    const r = await carded({ behind: BEHIND, update: null });
    await r.t.operate.startUpdate();
    r.t.state.op.updateRepo = "another-repo";
    expect(r.t.view().updateCard.note).toBe("");
  });
});

// ── a click on the real button ─────────────────────────────────────────────────────────────────────────────────────────────
class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (nodes, id) => nodes.filter(Boolean).flatMap((n) => findAll(n, (x) => x.getAttribute("data-testid") === id));

describe("a click on Update", () => {
  beforeEach(() => {
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("calls start() with no argument, and one click is one POST through the real controller", async () => {
    const r = await carded({ behind: BEHIND, update: null });
    const start = vi.fn(() => r.t.operate.startUpdate());
    const nodes = updateNodes(r.t.view().updateCard, () => start());
    expect(byId(nodes, "tm-update-title")[0].textContent).toBe("Update available (v1.4.0 → v1.5.0)");
    const [btn] = byId(nodes, "tm-update-start");
    expect(btn.textContent).toBe("Update");
    expect(btn.attrs.disabled).toBeUndefined(); // an owner's button is not set disabled
    expect(btn.attrs["aria-disabled"]).toBe("false");
    btn.on.click({ type: "click", target: btn, isTrusted: true }); // the browser hands the handler an event; it must not reach the controller
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]).toEqual([]);
    expect(r.log.filter(([m]) => m === "POST")).toEqual([["POST", "/api/v1/engine/repos/" + REPO_A + "/update", undefined]]);
    expect(r.t.view().updateCard.note).toBe("Started the update to v1.5.0.");
  });
  it("a member's button is aria-disabled (never disabled) beside its line, and a click that reaches it makes no call", async () => {
    const r = await carded({ behind: BEHIND, update: null }, { canEdit: false });
    const nodes = updateNodes(r.t.view().updateCard, () => r.t.operate.startUpdate());
    const [btn] = byId(nodes, "tm-update-start");
    expect(btn.attrs["aria-disabled"]).toBe("true");
    expect(btn.attrs.disabled).toBeUndefined();
    expect(btn.getAttribute("aria-describedby")).toBe("tm-update-why");
    expect(byId(nodes, "tm-update-why")[0].textContent).toBe("Only an owner or admin can update the engine.");
    btn.on.click({ type: "click" });
    await flush();
    expect(r.log).toEqual([]);
  });
  it("while a call is out the button reads Starting the update… and a click does nothing", async () => {
    const v = describeEngineUpdate({ settings: { canEdit: true }, op: { updateBusy: true } }, { id: REPO_A, name: "a/b", operate: true, engineUpdate: readEngineUpdate({ behind: BEHIND, update: null }) });
    const start = vi.fn();
    const btn = byId(updateNodes(v, start), "tm-update-start")[0];
    expect(btn.textContent).toBe("Starting the update…");
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    btn.on.click();
    expect(start).not.toHaveBeenCalled();
  });
  it("an update under way draws its progress and a new-tab pull request link, and no button", async () => {
    const r = await carded(card({ update: upd({ phase: "await_merge", sub_step: "pr_open", state: "ok", pr: 41 }) }));
    const nodes = updateNodes(r.t.view().updateCard, () => {});
    expect(byId(nodes, "tm-update-text")[0].textContent).toBe("Step 3 of 4: Waiting for someone to merge the pull request.");
    expect(byId(nodes, "tm-update-start")).toHaveLength(0);
    const [a] = byId(nodes, "tm-update-pr");
    expect(a.attrs).toMatchObject({ target: "_blank", rel: "noopener noreferrer", href: "https://github.com/" + F.repo().full_name + "/pull/41" });
    expect(a.textContent).toBe("Pull request #41 (opens in a new tab)");
  });
  it("a failure draws its sentence and Try again", async () => {
    const r = await carded({ behind: BEHIND, update: upd({ phase: "failed", state: "failed", failure_code: "job_silent" }) });
    const nodes = updateNodes(r.t.view().updateCard, () => r.t.operate.startUpdate());
    expect(byId(nodes, "tm-update-text")[0].textContent).toBe("The update to v1.5.0 didn't finish (the machine went quiet).");
    expect(byId(nodes, "tm-update-start")[0].textContent).toBe("Try again");
  });
});

// ── the move to the new layout (D#893 NS-C-B3 b) ───────────────────────────────────────────────────────────────────────────────
const MOVED = { update_id: "u1", job_id: "j1", attempt: 1, from_version: "1.4.0", to_version: "1.5.0", branch: "fx/engine-update-1.5.0" };
const ONE = { layout: 1, capable: true };
const moveCard = async (layout, eu = { behind: BEHIND, update: null }, o = {}) => {
  const r = await carded(eu, { layout, moveAnswer: MOVED, ...o });
  return { ...r, card: () => r.t.view().updateCard };
};

describe("the layout read", () => {
  it("is the closed shape: layout 1 or 2 and a capable flag; anything else is unknown and not capable", () => {
    expect(readLayoutOffer({ layout: 1, capable: true })).toEqual({ layout: 1, capable: true });
    expect(readLayoutOffer({ layout: 2, capable: true })).toEqual({ layout: 2, capable: true });
    expect(readLayoutOffer({ layout: null, capable: false })).toEqual({ layout: null, capable: false });
    for (const bad of [null, undefined, "1", [], { layout: "1", capable: "yes" }, { layout: 3 }, { layout: 0, capable: 1 }]) expect(readLayoutOffer(bad), JSON.stringify(bad)).toEqual({ layout: null, capable: false });
    expect(updateUrl(REPO_A).replace("/update", "/layout")).toBe(layoutUrl(REPO_A));
    expect(migrateLayoutUrl(REPO_A)).toBe("/api/v1/engine/repos/" + REPO_A + "/migrate-layout");
  });
});

describe("Move to the new layout: who is shown the button", () => {
  it("layout 1 on a capable machine, behind: the button is drawn beside Update, enabled, with no reason", async () => {
    const r = await moveCard(ONE);
    expect(r.card()).toMatchObject({ button: true, move: { label: "Move to the new layout", disabled: false, why: "" } });
    expect(r.log.length).toBe(0);
  });
  it("layout 2, unknown (null), a machine that cannot run it, or a failed read: no button", async () => {
    for (const layout of [{ layout: 2, capable: true }, { layout: null, capable: true }, { layout: 1, capable: false }, { layout: null, capable: false }, "garbage", e(503, "not_configured")]) {
      const r = await moveCard(layout);
      expect(r.card().move, JSON.stringify(layout)).toBeNull();
      expect(r.card()).toMatchObject({ button: true }); // the plain Update is still there
    }
  });
  it("a member sees no move button and the layout is not even asked for", async () => {
    const r = await moveCard(ONE, { behind: BEHIND, update: null }, { canEdit: false });
    expect(r.card().move).toBeNull();
    expect(r.call.mock.calls.filter(([m, p]) => m === "GET" && p === layoutUrl(REPO_A))).toHaveLength(0);
  });
  it("nothing on offer and nothing under way: no card, so no button (an install already on the newest release is not offered the move)", async () => {
    const r = await moveCard(ONE, null);
    expect(r.card()).toBeNull();
  });
  it("an update under way keeps the button, disabled, with the reason beside it; a failed one still behind is enabled again", async () => {
    const live = await moveCard(ONE, card());
    expect(live.card()).toMatchObject({ button: false, move: { disabled: true, why: "An update is already under way." } });
    const failedStill = await moveCard(ONE, { behind: BEHIND, update: upd({ phase: "failed", state: "failed", failure_code: "engine_migrate_unsupported" }) });
    expect(failedStill.card()).toMatchObject({ move: { disabled: false, why: "" }, detail: "The update to v1.5.0 didn't finish (this version of the engine can't move a project to the new layout yet)." });
  });
  it("the layout is read once per release on offer, not on every refresh", async () => {
    const r = await moveCard(ONE);
    await r.t.refresh();
    await r.t.refresh();
    expect(r.call.mock.calls.filter(([m, p]) => m === "GET" && p === layoutUrl(REPO_A))).toHaveLength(1);
  });
});

describe("Move to the new layout: the request and what is said after it", () => {
  it("one POST to the repo's migrate-layout route with no body, then the list is read again; the note says a pull request will open and that a person merges it", async () => {
    const r = await moveCard(ONE);
    expect(await r.t.operate.startMove()).toBe(true);
    const posts = r.log.filter(([m]) => m === "POST");
    expect(posts).toEqual([["POST", "/api/v1/engine/repos/" + REPO_A + "/migrate-layout", undefined]]);
    expect(r.log.some(([m, p]) => m === "GET" && p === REPOS_URL)).toBe(true);
    expect(r.card().note).toBe("Started moving the engine to the new layout (v1.5.0). A pull request will open for you to review and merge.");
  });
  it("nothing is sent for layout 2, unknown, a machine that cannot, a member, a card with no offer, or an update already under way", async () => {
    const logs = [];
    for (const [layout, eu, o] of [[{ layout: 2, capable: true }], [{ layout: null, capable: true }], [{ layout: 1, capable: false }], [ONE, { behind: BEHIND, update: null }, { canEdit: false }], [ONE, null], [ONE, card()]]) {
      const r = await moveCard(layout, eu === undefined ? { behind: BEHIND, update: null } : eu, o);
      expect(await r.t.operate.startMove()).toBe(false);
      logs.push(r.log.filter(([m]) => m === "POST"));
    }
    expect(logs).toEqual([[], [], [], [], [], []]);
  });
  it("says each refusal in its own words, never the server's, and drops the layout after a refusal that says it is wrong", async () => {
    const cases = [
      [e(409, "capability_missing"), "This machine can't move the engine to the new layout yet. Update fx-runner on it first."],
      [e(409, "layout_unknown"), "We couldn't tell which layout this project uses, so the move isn't available."],
      [e(409, "layout_current"), "This project is already on the new layout."],
      [e(409, "update_live"), "An update is already under way."],
      [e(409, "not_behind"), "The engine is already up to date."],
      [e(503, "not_configured"), "Updating isn't available right now. Try again later."],
      [e(403, "forbidden"), "Only an owner or admin can update the engine."],
      [e(401, "unauthorized"), "Your session has ended. Sign in again."],
      [e(500, "boom"), "That didn't send. Try again."],
    ];
    for (const [err, words] of cases) {
      const r = await moveCard(ONE, undefined, { moveAnswer: err });
      expect(await r.t.operate.startMove(), err.code).toBe(false);
      expect(r.card().note, err.code).toBe(words);
      expect(strings(r.card()).join(" ")).not.toContain("server text");
    }
  });
  it("shows Starting the move… while the call is out and ignores a second press", async () => {
    const r = await moveCard(ONE);
    let release;
    r.routes["POST " + migrateLayoutUrl(REPO_A)] = new Promise((res) => { release = () => res(MOVED); });
    const first = r.t.operate.startMove();
    await flush();
    expect(r.card().move).toMatchObject({ label: "Starting the move…", disabled: true });
    expect(r.card().busy).toBe(true); // the plain Update is held too
    expect(await r.t.operate.startMove()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(r.log.filter(([m]) => m === "POST")).toHaveLength(1);
  });
});

describe("a click on Move to the new layout", () => {
  beforeEach(() => {
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("calls move() with no argument, and one click is one POST of the migrate route through the real controller", async () => {
    const r = await moveCard(ONE);
    const move = vi.fn(() => r.t.operate.startMove());
    const nodes = updateNodes(r.t.view().updateCard, () => {}, () => move());
    const [btn] = byId(nodes, "tm-move-layout");
    expect(btn.textContent).toBe("Move to the new layout");
    expect(btn.attrs.disabled).toBeUndefined();
    expect(btn.attrs["aria-disabled"]).toBe("false");
    btn.on.click({ type: "click", target: btn, isTrusted: true });
    await flush();
    expect(move).toHaveBeenCalledTimes(1);
    expect(move.mock.calls[0]).toEqual([]);
    expect(r.log.filter(([m]) => m === "POST")).toEqual([["POST", migrateLayoutUrl(REPO_A), undefined]]);
  });
  it("while an update is live the button is aria-disabled (never disabled), points at its reason, and a click makes no call", async () => {
    const r = await moveCard(ONE, card());
    const move = vi.fn(() => r.t.operate.startMove());
    const nodes = updateNodes(r.t.view().updateCard, () => {}, () => move());
    const [btn] = byId(nodes, "tm-move-layout");
    expect(btn.attrs["aria-disabled"]).toBe("true");
    expect(btn.attrs.disabled).toBeUndefined();
    expect(btn.getAttribute("aria-describedby")).toBe("tm-move-why");
    expect(byId(nodes, "tm-move-why")[0].textContent).toBe("An update is already under way.");
    btn.on.click({ type: "click" });
    await flush();
    expect(move).not.toHaveBeenCalled();
    expect(r.log.filter(([m]) => m === "POST")).toEqual([]);
  });
  it("after the click the opened pull request is linked from the card, new tab, and no button offers to merge it before the update reaches step 3", async () => {
    const r = await moveCard(ONE, card({ update: upd({ phase: "await_merge", sub_step: "pr_open", state: "ok", pr: 52 }) }));
    const nodes = updateNodes(r.t.view().updateCard, () => {}, () => {});
    const [a] = byId(nodes, "tm-update-pr");
    expect(a.attrs).toMatchObject({ target: "_blank", rel: "noopener noreferrer", href: "https://github.com/" + F.repo().full_name + "/pull/52" });
    expect(byId(nodes, "tm-update-text")[0].textContent).toBe("Step 3 of 4: Waiting for someone to merge the pull request.");
    expect(nodes.filter(Boolean).flatMap((n) => findAll(n, (x) => /merge now|auto-?merge/i.test(x.textContent && x.tag === "button" ? x.textContent : "")))).toEqual([]);
  });
});

// ── Merge update (D#587): the button of step 3 ───────────────────────────────────────────────────────────────────────────────────
const WAITING = card({ behind: null, update: upd({ phase: "await_merge", sub_step: "pr_open", state: "ok", pr: 52 }) });
const CAN = { pr: 52, can_merge: true, reason: null };
const MERGED = { pr: 52, merged: true, already: false };
const mergeCard = async (mergeRead = CAN, o = {}) => {
  const r = await carded(WAITING, { mergeRead, mergeAnswer: MERGED, ...o });
  return { ...r, card: () => r.t.view().updateCard };
};
const gets = (r) => r.log.filter(([m, p]) => m === "GET" && p === updateMergeUrl(REPO_A));
const posts = (r) => r.log.filter(([m, p]) => m === "POST" && p === updateMergeUrl(REPO_A));

describe("the merge read", () => {
  it("is the closed shape: can be merged now, or the reason from the closed list; anything else cannot be merged and says unknown", () => {
    expect(readMergeOffer(CAN)).toEqual({ can: true, reason: "" });
    for (const reason of Object.keys(UPDATE_WORDS.mergeWhy).filter((k) => k !== "unknown")) expect(readMergeOffer({ pr: 52, can_merge: false, reason }), reason).toEqual({ can: false, reason });
    for (const bad of [null, undefined, "yes", [], {}, { can_merge: "true" }, { can_merge: true, reason: "blocked" }, { can_merge: true }, { can_merge: false, reason: "<b>x</b>" }, { can_merge: false, reason: "toString" }, { can_merge: false }]) {
      expect(readMergeOffer(bad), JSON.stringify(bad)).toEqual({ can: false, reason: "unknown" });
    }
    expect(updateMergeUrl(REPO_A)).toBe(updateUrl(REPO_A) + "/merge");
  });
  it("an update the automatic path will not merge stays mergeable by the button, with the reason beside it", async () => {
    const held = { ...CAN, auto_held: true };
    expect(readMergeOffer(held)).toEqual({ can: true, reason: "", autoHeld: true });
    expect((await mergeCard(held)).card().merge).toEqual({ label: UPDATE_WORDS.merge, disabled: false, why: UPDATE_WORDS.autoHeld });
    expect((await mergeCard()).card().merge).toEqual({ label: UPDATE_WORDS.merge, disabled: false, why: "" });
  });
  it("bug 79: an answer that says the cloud moved the update on itself is read as advanced, whatever else it carries", () => {
    expect(readMergeOffer({ pr: 52, can_merge: false, reason: "merged", advanced: "merged" })).toEqual({ can: false, reason: "merged", advanced: true });
    expect(readMergeOffer({ pr: 52, can_merge: false, reason: "pr_changed", advanced: "closed" })).toEqual({ can: false, reason: "merged", advanced: true });
    for (const bad of ["yes", true, "toString", null]) expect(readMergeOffer({ pr: 52, can_merge: false, reason: "blocked", advanced: bad }), String(bad)).toEqual({ can: false, reason: "blocked" });
  });
  it("is asked for only while the update waits at step 3 with a pull request", () => {
    const repo = (eu) => ({ id: REPO_A, engineUpdate: readEngineUpdate(eu) });
    expect(mergeKey(repo(WAITING))).toBe(REPO_A + "|52");
    for (const eu of [card({ update: upd({ phase: "await_merge", pr: null }) }), card(), card({ update: upd({ phase: "pr", pr: 52 }) }), card({ update: upd({ phase: "restart", pr: 52 }) }), card({ update: upd({ phase: "await_merge", pr: 52, state: "failed" }) }), card({ update: upd({ phase: "failed", pr: 52 }) }), { behind: BEHIND, update: null }]) {
      expect(mergeKey(repo(eu)), JSON.stringify(eu)).toBe("");
    }
  });
});

describe("Merge update: what the card shows", () => {
  it("an owner or admin, when the cloud says it can be merged: the button is enabled with no reason, beside the pull request link, and the step still says it is waiting", async () => {
    const r = await mergeCard();
    expect(gets(r)).toHaveLength(0); // the load that made the card (its log is cleared) already asked
    await r.t.operate.read(REPO_A, () => false);
    expect(gets(r)).toHaveLength(1); // and every read while the update waits asks again: the checks finish, GitHub finishes working it out
    expect(r.card()).toMatchObject({ merge: { label: "Merge update", disabled: false, why: "" }, link: { text: "Pull request #52" }, detail: "Step 3 of 4: Waiting for someone to merge the pull request." });
  });

  it("bug 79: when the read found the update merged (its webhook was lost) the card drops the offer and reads the list again", async () => {
    const r = await mergeCard({ pr: 52, can_merge: false, reason: "merged", advanced: "merged" });
    await r.t.operate.read(REPO_A, () => false);
    await flush();
    expect(r.t.state.op.mergeOffer).toBeNull();
  });

  it("bug 79: the list is read again exactly once for an advanced answer, even when it still shows the update waiting (no refresh loop)", async () => {
    const listReads = { n: 0 };
    // the load reads the list once; its merge read answers "advanced", which asks for one refresh; the refreshed list still shows the update waiting, so the same answer comes again and must not refresh again
    const r = await mergeCard({ pr: 52, can_merge: false, reason: "merged", advanced: "merged" }, { listReads });
    for (let i = 0; i < 10; i++) await flush();
    expect(listReads.n).toBe(2);
    expect(r.t.view().updateCard.detail).toBe("Step 3 of 4: Waiting for someone to merge the pull request.");
  });

  it("before the first answer it says it is checking, disabled; an answer for another pull request is not this one's; a read that fails says it could not check", async () => {
    const repo = { id: REPO_A, name: "acme/widgets", operate: true, engineUpdate: readEngineUpdate(WAITING) };
    const st = (mergeOffer) => ({ settings: { canEdit: true }, op: { ...NO_OP, mergeOffer } });
    expect(describeEngineUpdate(st(null), repo).merge).toEqual({ label: "Merge update", disabled: true, why: "Checking whether the pull request can be merged…" });
    expect(describeEngineUpdate(st({ key: REPO_A + "|51", can: true, reason: "" }), repo).merge).toEqual({ label: "Merge update", disabled: true, why: "Checking whether the pull request can be merged…" });
    expect(describeEngineUpdate(st({ key: REPO_A + "|52", can: true, reason: "" }), repo).merge).toEqual({ label: "Merge update", disabled: false, why: "" });
    const f = await mergeCard(e(503, "github_unavailable"));
    await f.t.operate.read(REPO_A, () => false);
    expect(f.card().merge).toEqual({ label: "Merge update", disabled: true, why: UPDATE_WORDS.mergeWhy.unknown });
  });

  it.each(Object.keys(UPDATE_WORDS.mergeWhy).filter((k) => k !== "unknown" && k !== "no_checks"))("the reason %s is shown in its words, with the button disabled", async (reason) => {
    const r = await mergeCard({ pr: 52, can_merge: false, reason });
    await r.t.operate.read(REPO_A, () => false);
    expect(r.card().merge).toEqual({ label: "Merge update", disabled: true, why: UPDATE_WORDS.mergeWhy[reason] });
    expect(UPDATE_WORDS.mergeWhy[reason]).not.toMatch(/null|undefined|NaN/);
  });

  it("no_checks: the warning is beside the button; the first click only asks (nothing is sent), the second, 'Merge anyway', sends the explicit confirmation, and an answer or a refusal puts it back", async () => {
    const r = await mergeCard({ pr: 52, can_merge: false, reason: "no_checks" }, { mergeAnswer: MERGED });
    await r.t.operate.read(REPO_A, () => false);
    const WARN = "This repository runs no checks on the update. Merge it only if you have looked at it.";
    expect(r.card().merge).toEqual({ label: "Merge update", disabled: false, why: WARN });
    expect(await r.t.operate.mergeUpdate()).toBe(false);
    expect(posts(r)).toHaveLength(0);
    expect(r.card().merge).toEqual({ label: "Merge anyway", disabled: false, why: WARN });
    expect(await r.t.operate.mergeUpdate()).toBe(true);
    expect(posts(r)).toEqual([["POST", updateMergeUrl(REPO_A), { confirm_no_checks: true }]]);
    expect(r.t.state.op.mergeConfirm).toBeNull();
  });

  it("an ordinary merge sends no confirmation, and a member cannot ask for one", async () => {
    const r = await mergeCard(CAN, { mergeAnswer: MERGED });
    await r.t.operate.read(REPO_A, () => false);
    await r.t.operate.mergeUpdate();
    expect(posts(r)).toEqual([["POST", updateMergeUrl(REPO_A), undefined]]);
    const m = await mergeCard({ pr: 52, can_merge: false, reason: "no_checks" }, { canEdit: false });
    await m.t.operate.read(REPO_A, () => false);
    expect(await m.t.operate.mergeUpdate()).toBe(false);
    expect(await m.t.operate.mergeUpdate()).toBe(false);
    expect(posts(m)).toHaveLength(0);
  });

  it("a member sees the button disabled with the admin-only reason, and the cloud is never asked", async () => {
    const r = await mergeCard(CAN, { canEdit: false });
    await r.t.operate.read(REPO_A, () => false);
    expect(r.card().merge).toEqual({ label: "Merge update", disabled: true, why: "Only an owner or admin can merge the update." });
    expect(gets(r)).toHaveLength(0);
    expect(await r.t.operate.mergeUpdate()).toBe(false);
    expect(posts(r)).toHaveLength(0);
  });

  it("no button before step 3, after the merge moved the update on, or when the update failed", async () => {
    for (const eu of [card(), card({ update: upd({ phase: "pr", state: "started" }) }), card({ update: upd({ phase: "restart", state: "ok", pr: 52 }) }), card({ update: upd({ phase: "failed", state: "failed", failure_code: "pr_closed", pr: 52 }), behind: BEHIND }), { behind: BEHIND, update: null }]) {
      const r = await carded(eu, { mergeRead: CAN, mergeAnswer: MERGED });
      await r.t.operate.read(REPO_A, () => false);
      expect(r.t.view().updateCard.merge, JSON.stringify(eu)).toBeNull();
      expect(gets(r)).toHaveLength(0);
    }
  });
});

describe("Merge update: the request and what is said after it", () => {
  it("one click is one POST of the merge route, says it is merging while the call is out, and ignores a second press", async () => {
    const r = await mergeCard();
    await r.t.operate.read(REPO_A, () => false);
    let release;
    r.routes["POST " + updateMergeUrl(REPO_A)] = undefined;
    const slow = new Promise((res) => { release = res; });
    const real = r.call.getMockImplementation();
    r.call.mockImplementation(async (m, p, b, s) => (m === "POST" && p === updateMergeUrl(REPO_A) ? (r.log.push([m, p, b]), await slow, MERGED) : real(m, p, b, s)));
    const first = r.t.operate.mergeUpdate();
    await flush();
    expect(r.card().merge).toEqual({ label: "Merging…", disabled: true, why: "" });
    expect(await r.t.operate.mergeUpdate()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(posts(r)).toEqual([["POST", updateMergeUrl(REPO_A), undefined]]);
  });

  it("says the merge was sent and asks again; the card does not move itself (that is GitHub's merge event)", async () => {
    const r = await mergeCard();
    await r.t.operate.read(REPO_A, () => false);
    expect(await r.t.operate.mergeUpdate()).toBe(true);
    expect(r.card()).toMatchObject({ note: "Merged. This card moves on when GitHub confirms the merge.", detail: "Step 3 of 4: Waiting for someone to merge the pull request." });
  });

  it("an answer of already merged says so", async () => {
    const r = await mergeCard(CAN, { mergeAnswer: { pr: 52, merged: true, already: true } });
    await r.t.operate.read(REPO_A, () => false);
    expect(await r.t.operate.mergeUpdate()).toBe(true);
    expect(r.card().note).toBe(UPDATE_WORDS.mergeAlready);
  });

  it("nothing is sent while the read says it cannot be merged: the offer is a cue and the press does nothing", async () => {
    const no = await mergeCard({ pr: 52, can_merge: false, reason: "checks_pending" });
    await no.t.operate.read(REPO_A, () => false);
    expect(await no.t.operate.mergeUpdate()).toBe(false);
    expect(posts(no)).toHaveLength(0);
  });

  it.each([
    [e(403, "forbidden"), "Only an owner or admin can update the engine."],
    [e(401, "unauthenticated"), "Your session has ended. Sign in again."],
    [e(404, "not_found"), "That project isn't installed any more."],
    [e(409, "checks_failed"), UPDATE_WORDS.mergeWhy.checks_failed],
    [e(409, "pr_changed"), UPDATE_WORDS.mergeWhy.pr_changed],
    [e(409, "blocked"), UPDATE_WORDS.mergeWhy.blocked],
    [e(409, "merge_method"), UPDATE_WORDS.mergeWhy.merge_method],
    [e(409, "not_waiting"), UPDATE_WORDS.mergeWhy.not_waiting],
    [e(503, "github_unavailable"), "GitHub couldn't be reached. Try again."],
    [e(502, "github_refused"), "That didn't send. Try again."],
    [e(500, "internal_error"), "That didn't send. Try again."],
    [e(409, "unknown"), "That didn't send. Try again."],
  ])("a refusal %# is said in the card's own words, never the server's, and the offer is asked for again", async (err, words) => {
    const r = await mergeCard(CAN, { mergeAnswer: err });
    await r.t.operate.read(REPO_A, () => false);
    expect(await r.t.operate.mergeUpdate()).toBe(false);
    expect(r.card().note).toBe(words);
    expect(strings(r.card()).join(" ")).not.toMatch(/server text/);
    expect(gets(r).length).toBeGreaterThan(1); // the offer was dropped and read again: what was shown may be out of date
  });
});

describe("a click on Merge update", () => {
  beforeEach(() => {
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (text) => ({ text }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("calls merge() with no argument, and one click is one POST through the real controller", async () => {
    const r = await mergeCard();
    await r.t.operate.read(REPO_A, () => false);
    const merge = vi.fn(() => r.t.operate.mergeUpdate());
    const nodes = updateNodes(r.t.view().updateCard, () => {}, () => {}, () => merge());
    const [btn] = byId(nodes, "tm-merge-update");
    expect(btn.textContent).toBe("Merge update");
    expect(btn.attrs.disabled).toBeUndefined();
    expect(btn.attrs["aria-disabled"]).toBe("false");
    expect(byId(nodes, "tm-merge-why")).toHaveLength(0);
    btn.on.click({ type: "click", target: btn, isTrusted: true });
    await flush();
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0]).toEqual([]);
    expect(posts(r)).toHaveLength(1);
  });

  it("when it cannot be merged the button is aria-disabled (never disabled), points at its reason, and a click makes no call", async () => {
    const r = await mergeCard({ pr: 52, can_merge: false, reason: "checks_pending" });
    await r.t.operate.read(REPO_A, () => false);
    const merge = vi.fn(() => r.t.operate.mergeUpdate());
    const nodes = updateNodes(r.t.view().updateCard, () => {}, () => {}, () => merge());
    const [btn] = byId(nodes, "tm-merge-update");
    expect(btn.attrs["aria-disabled"]).toBe("true");
    expect(btn.attrs.disabled).toBeUndefined();
    expect(btn.getAttribute("aria-describedby")).toBe("tm-merge-why");
    expect(byId(nodes, "tm-merge-why")[0].textContent).toBe(UPDATE_WORDS.mergeWhy.checks_pending);
    btn.on.click({ type: "click" });
    await flush();
    expect(merge).not.toHaveBeenCalled();
    expect(posts(r)).toHaveLength(0);
  });
});
