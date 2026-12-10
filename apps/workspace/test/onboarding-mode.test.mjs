// apps/workspace/test/onboarding-mode.test.mjs
//
// D#37 WS-F9a: the gate decision table (core/onboarding-mode.js) and the registry limit it relies on
// (core/app-registry.js restrictTo). The browser-level checks of the same branches are in e2e/onboarding.spec.ts.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ONBOARDING_APPS, engineLiveEnded, enterOnboardingMode, isOpenStep, parseSteps, parseTracks, resolveAccess, shownTracks } from "../shell/core/onboarding-mode.js";

const V1 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1", "getOnboarding");
const fixture = (name) => JSON.parse(readFileSync(join(V1, name), "utf8"));
/** A body whose pipeline steps are `steps`, in both places the API carries them (the top-level list and `tracks[0]`). */
const withSteps = (body, steps) => ({ ...body, steps, tracks: [{ ...body.tracks[0], steps }, body.tracks[1]] });
const reply = (status, body) => vi.fn(() => Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }));

describe("resolveAccess: which screen a signed-in session gets", () => {
  it("open: the desktop, and no onboarding read is made", async () => {
    const doFetch = reply(200, fixture("200-new.json"));
    expect(await resolveAccess({ workspace_access: "open" }, doFetch)).toBe("desktop");
    expect(doFetch).not.toHaveBeenCalled();
  });

  for (const access of ["subscription_ended", undefined, "", "past_due", "OPEN"]) {
    it(`${JSON.stringify(access)}: today's gate whatever onboarding says, and no read is made`, async () => {
      const doFetch = reply(200, fixture("200-new.json"));
      expect(await resolveAccess({ workspace_access: access }, doFetch)).toBe("gate");
      expect(doFetch).not.toHaveBeenCalled();
    });
  }

  for (const name of ["200-new.json", "200-step3.json", "200-pay.json", "200-skipped.json"]) {
    it(`no_subscription + ${name}: onboarding mode after exactly one read`, async () => {
      const doFetch = reply(200, fixture(name));
      expect(await resolveAccess({ workspace_access: "no_subscription" }, doFetch)).toBe("onboarding");
      expect(doFetch).toHaveBeenCalledTimes(1);
      expect(doFetch.mock.calls[0][0]).toBe("/api/v1/onboarding");
    });
  }

  // Steps 1 and 2 follow the current state on the server, so a finished account can have one of them open again.
  for (const reverted of ["model_key", "readonly_app"]) {
    it(`no_subscription + every other step done but ${reverted} open again: onboarding mode, not the gate`, async () => {
      const done = fixture("200-complete.json");
      const body = withSteps(done, done.steps.map((s) => (s.step === reverted ? { ...s, completed_at: null } : s)));
      const doFetch = reply(200, body);
      expect(await resolveAccess({ workspace_access: "no_subscription" }, doFetch)).toBe("onboarding");
      expect(doFetch).toHaveBeenCalledTimes(1);
    });
  }

  // Paid without a preview: the skipped preview does not hold the account in onboarding mode on its own.
  it("no_subscription + everything done or skipped: the gate, not onboarding mode", async () => {
    const done = fixture("200-complete.json");
    const body = withSteps(done, done.steps.map((s) => (s.step === "preview" ? { ...s, completed_at: null, skipped: true } : s)));
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, body))).toBe("gate");
  });

  it("no_subscription + all six steps done: onboarding complete + unpaid still gets the gate", async () => {
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, fixture("200-complete.json")))).toBe("gate");
  });

  for (const status of [401, 403, 404, 500, 503]) {
    it(`no_subscription + a ${status} answer fails closed to the gate`, async () => {
      expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(status, fixture("200-new.json")))).toBe("gate");
    });
  }

  it("no_subscription + a network failure, an unreadable body or an invalid body fail closed to the gate", async () => {
    const s = { workspace_access: "no_subscription" };
    expect(await resolveAccess(s, vi.fn(() => Promise.reject(new TypeError("offline"))))).toBe("gate");
    expect(await resolveAccess(s, vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("x")) })))).toBe("gate");
    const bad = fixture("200-new.json");
    for (const body of [null, "x", {}, { steps: [] }, { steps: bad.steps }, withSteps(bad, bad.steps.slice(1)), withSteps(bad, [...bad.steps].reverse()),
      withSteps(bad, bad.steps.map((x, i) => (i ? x : { ...x, completed_at: "not a time" }))),
      withSteps(bad, bad.steps.map((x, i) => (i ? x : { ...x, completed_at: undefined })))]) {
      expect(await resolveAccess(s, reply(200, body))).toBe("gate");
    }
  });

  describe("a read that never answers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    it("is given up on after five seconds and gives the gate", async () => {
      const hang = vi.fn((_url, init) => new Promise((_ok, fail) => init.signal.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError")))));
      const result = resolveAccess({ workspace_access: "no_subscription" }, hang);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result).toBe("gate");
    });
  });
});

describe("parseSteps", () => {
  it("returns the six steps in the server's order and drops unknown fields", () => {
    const steps = parseSteps({ ...fixture("200-step3.json"), extra: 1 });
    expect(steps.map((s) => s.step)).toEqual(["model_key", "readonly_app", "preview", "pay", "write_app", "first_pr"]);
    expect(steps.findIndex((s) => s.completed_at === null)).toBe(2);
  });

  it("reads skipped: false when the body has none, and keeps true for the preview with no time", () => {
    expect(parseSteps(fixture("200-new.json")).every((s) => s.skipped === false)).toBe(true);
    const old = fixture("200-new.json");
    expect(parseSteps(withSteps(old, old.steps.map((s) => ({ step: s.step, completed_at: s.completed_at })))).every((s) => s.skipped === false)).toBe(true);
    const steps = parseSteps(fixture("200-skipped.json"));
    expect(steps.filter((s) => s.skipped).map((s) => s.step)).toEqual(["preview"]);
    expect(steps.find((s) => s.step === "preview").completed_at).toBeNull();
  });

  it("refuses a skipped step that also has a time, and a skipped that is not a boolean", () => {
    const body = fixture("200-skipped.json");
    for (const bad of [withSteps(body, body.steps.map((x) => (x.step === "pay" ? { ...x, skipped: true } : x))),
      withSteps(body, body.steps.map((x) => (x.step === "preview" ? { ...x, skipped: "yes" } : x))),
      withSteps(body, body.steps.map((x) => (x.step === "preview" ? { ...x, skipped: null } : x)))]) {
      expect(parseSteps(bad)).toBeNull();
    }
  });

  it("a skipped step is not open", () => {
    const steps = parseSteps(fixture("200-skipped.json"));
    expect(steps.filter(isOpenStep).map((s) => s.step)).toEqual(["model_key", "readonly_app", "write_app", "first_pr"]);
  });
});

describe("the registry limit (app-registry.js restrictTo)", () => {
  async function registry() {
    vi.resetModules();
    global.window = {};
    await import("../shell/core/app-registry.js");
    const apps = window.FULCApps;
    for (const id of ["onboarding", "model-key", "repos", "pipeline", "runs", "themes", "developer"]) apps.register(id, { title: id });
    return { apps, window };
  }
  afterEach(() => delete global.window);

  it("unpaid sees an app outside the four: with no limit every registered app is listed and opens", async () => {
    const { apps } = await registry();
    expect(apps.ids()).toHaveLength(7);
    expect(apps.get("pipeline")).not.toBeNull();
  });

  it("limits get, all, ids, isRegistered, visible and launchable to the four apps", async () => {
    const { apps, window } = await registry();
    expect(enterOnboardingMode()).toBe(true);
    const four = [...ONBOARDING_APPS].sort();
    expect(four).toEqual(["model-key", "onboarding", "repos", "themes"]);
    expect(apps.ids().sort()).toEqual(four);
    expect(apps.all().map((a) => a.id).sort()).toEqual(four);
    expect(apps.visible().map((a) => a.id).sort()).toEqual(four);
    expect(apps.launchable().map((a) => a.id).sort()).toEqual(four);
    for (const id of ["pipeline", "runs", "developer", "nope"]) {
      expect(apps.get(id)).toBeNull();
      expect(apps.isRegistered(id)).toBe(false);
    }
    expect(apps.get("repos").id).toBe("repos");
    // Still limited when entitlements answer Allow for everything.
    window.FULCEntitlements = { _ready: true, decision: () => ({ type: "Allow" }) };
    expect(apps.visible()).toHaveLength(4);
    expect(apps.launchable()).toHaveLength(4);
  });

  it("only narrows: a later restrictTo cannot bring an app back, and a bad argument changes nothing", async () => {
    const { apps } = await registry();
    apps.restrictTo(ONBOARDING_APPS);
    apps.restrictTo(["pipeline", "repos"]);
    expect(apps.ids()).toEqual(["repos"]);
    apps.restrictTo("pipeline");
    apps.restrictTo(null);
    expect(apps.ids()).toEqual(["repos"]);
  });

  it("enterOnboardingMode reports failure when the registry cannot limit", () => {
    global.window = { FULCApps: {} };
    expect(enterOnboardingMode()).toBe(false);
  });
});

// D#37 WS-F9b: the finish-setup strip. The pure rules here; the drawn strip is in e2e/setup-strip.spec.ts.
describe("the finish-setup strip rules", () => {
  const steps = (name, patch = {}) => parseSteps(withSteps(fixture(name), fixture(name).steps.map((s) => (patch[s.step] ? { ...s, ...patch[s.step] } : s))));
  const open = (id) => ({ [id]: { completed_at: null } });

  it("shows while a step is open and never when every step is done or skipped", async () => {
    const { stripState } = await import("../shell/core/onboarding-mode.js");
    expect(stripState(steps("200-new.json"), null).show).toBe(true);
    expect(stripState(steps("200-pay.json"), null).show).toBe(true);
    expect(stripState(steps("200-complete.json"), null).show).toBe(false);
    expect(stripState(steps("200-complete.json", { preview: { completed_at: null, skipped: true } }), null).show).toBe(false);
    expect(stripState(null, null).show).toBe(false);
  });

  it("a dismissed strip stays away while nothing reopens", async () => {
    const { stripState, stripSnapshot } = await import("../shell/core/onboarding-mode.js");
    const s = steps("200-pay.json");
    const snap = stripSnapshot(s);
    expect(snap).toBe("00");
    expect(stripState(s, snap).show).toBe(false);
    expect(stripState(steps("200-new.json"), "11").show).toBe(false); // already open at dismissal: not a reopening
  });

  for (const id of ["model_key", "readonly_app"]) {
    it(`reopening ${id} after a dismissal brings the strip back and ends the dismissal`, async () => {
      const { stripState, stripSnapshot } = await import("../shell/core/onboarding-mode.js");
      const snap = stripSnapshot(steps("200-pay.json"));
      expect(stripState(steps("200-pay.json", open(id)), snap)).toEqual({ show: true, dismissed: null });
    });
  }

  it("reopening a later step (write app) does not undo a dismissal", async () => {
    const { stripState, stripSnapshot } = await import("../shell/core/onboarding-mode.js");
    const snap = stripSnapshot(steps("200-pay.json"));
    expect(stripState(steps("200-pay.json", open("write_app")), snap).show).toBe(false);
  });
});

describe("startSetupStrip: who reads, and how often", () => {
  const load = async () => {
    vi.resetModules();
    global.window = {};
    return import("../shell/core/onboarding-mode.js");
  };
  afterEach(() => { delete global.window; delete global.document; });

  it("a member makes no read at all", async () => {
    const { startSetupStrip } = await load();
    const doFetch = reply(200, fixture("200-pay.json"));
    expect(await startSetupStrip({ is_admin: false }, doFetch)).toBe(false);
    expect(await startSetupStrip({}, doFetch)).toBe(false);
    expect(await startSetupStrip(null, doFetch)).toBe(false);
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("an owner or admin of an open session makes exactly one read, however often it is started", async () => {
    const { startSetupStrip } = await load();
    const doFetch = reply(200, fixture("200-pay.json"));
    expect(await startSetupStrip({ is_admin: true }, doFetch)).toBe(true);
    expect(await startSetupStrip({ is_admin: true }, doFetch)).toBe(false);
    expect(doFetch).toHaveBeenCalledTimes(1);
    expect(doFetch.mock.calls[0][0]).toBe("/api/v1/onboarding");
  });

  it("an onboarding-mode session reuses the read resolveAccess made", async () => {
    const { startSetupStrip, resolveAccess } = await load();
    const doFetch = reply(200, fixture("200-pay.json"));
    expect(await resolveAccess({ workspace_access: "no_subscription" }, doFetch)).toBe("onboarding");
    await startSetupStrip({ is_admin: true }, doFetch);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("a 403, a network failure and a bad body leave no strip and do not throw", async () => {
    for (const doFetch of [reply(403, {}), vi.fn(() => Promise.reject(new TypeError("offline"))), reply(200, { steps: [] })]) {
      const { startSetupStrip } = await load();
      await expect(startSetupStrip({ is_admin: true }, doFetch)).resolves.toBe(true);
    }
  });

  it("reportSteps does nothing for a session that is not showing the strip", async () => {
    const { reportSteps } = await load();
    expect(() => reportSteps(parseSteps(fixture("200-pay.json")))).not.toThrow();
  });
});

describe("parseTracks: the engine track's setup", () => {
  // D#845 ON-11a1: the engine track's `setup` is kept only when its id is a UUID and its phase and state are known; anything else is "no setup" and the track still reads.
  it("D#845 ON-12: the setup's kind is new only when the server says so, and anything else reads as existing", () => {
    const body = fixture("200-setup.json");
    const id = "6f1d2c3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    const kindOf = (kind) => parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: { id, phase: "survey", state: "started", kind } }] }).setup.kind;
    expect(kindOf("new")).toBe("new");
    for (const k of ["existing", "NEW", "", null, 7, undefined]) expect(kindOf(k)).toBe("existing");
  });
  it("keeps the engine track's setup only when it is valid", () => {
    const body = fixture("200-setup.json");
    expect(parseTracks(body).setup).toEqual({ id: "6f1d2c3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", phase: "plan", state: "ok", survey_run_id: null, repo_id: "3b7f6a0e-9d2c-4e51-8a14-5c6d7e8f9a0b", kind: "existing", failure_reason: null });
    expect(parseTracks(fixture("200-new.json")).setup).toBeNull();
    const withSetup = (setup) => parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup }] });
    const id = "6f1d2c3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    for (const bad of [undefined, null, "x", 3, [], {}, { id, phase: "plan" }, { id: "not-a-uuid", phase: "plan", state: "ok" }, { id, phase: "nope", state: "ok" }, { id, phase: "plan", state: "nope" }, { id: 7, phase: "plan", state: "ok" }]) {
      const parsed = withSetup(bad);
      expect(parsed.setup, JSON.stringify(bad)).toBeNull();
      expect(parsed.engine).toHaveLength(7);
    }
    expect(withSetup({ id, phase: "done", state: "failed", extra: "dropped" }).setup).toEqual({ id, phase: "done", state: "failed", survey_run_id: null, repo_id: null, kind: "existing", failure_reason: null });
    // D#845 bug 6: the survey's closed failure_reason is kept as the real read sends it; anything that is not a lowercase word is dropped.
    expect(withSetup({ id, phase: "survey", state: "failed", failure_reason: "deadline" }).setup.failure_reason).toBe("deadline");
    for (const bad of ["Deadline", "it ran long!", "", 7, null, undefined, {}]) expect(withSetup({ id, phase: "survey", state: "failed", failure_reason: bad }).setup.failure_reason).toBeNull();
    const own = parseTracks(body);
    expect(own.engine.every((s) => !("setup" in s))).toBe(true);
  });

  it("keeps a failure's several paths, only plain repo paths and at most fifty", () => {
    const body = fixture("200-setup.json");
    const at = "2026-12-01T00:00:00.000Z";
    const withPaths = (paths) => {
      const steps = body.tracks[1].steps.map((s) => (s.step === "install" ? { ...s, state: "failed", completed_at: null, failure: { code: "layout_collision", at, paths } } : s));
      return parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], steps }] }).engine.find((s) => s.step === "install").failure;
    };
    expect(withPaths(["docs/PRD.md", "scripts"]).paths).toEqual(["docs/PRD.md", "scripts"]);
    expect(withPaths(["docs/PRD.md", "/abs", "a/../b", "x\\y", 7, "", "ok/file"]).paths).toEqual(["docs/PRD.md", "ok/file"]);
    expect(withPaths(Array.from({ length: 80 }, (_, i) => "d/f" + i)).paths).toHaveLength(50);
    for (const none of [undefined, "docs/PRD.md", [], ["/abs", 3]]) expect("paths" in withPaths(none), JSON.stringify(none)).toBe(false);
  });

  // A coldstart step the engine left to the cloud is stored as `skipped`; a live setup in that state must still read.
  it("keeps a setup whose state is skipped", () => {
    const body = fixture("200-setup.json");
    const id = "6f1d2c3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    const parsed = parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: { id, phase: "install", state: "skipped" } }] });
    expect(parsed.setup).toEqual({ id, phase: "install", state: "skipped", survey_run_id: null, repo_id: null, kind: "existing", failure_reason: null });
    // D#845 ON-10e2b: the survey's run is kept only when it is a UUID; anything else reads as "no run".
    const run = "7a1d2c3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    for (const [given, held] of [[run, run], [null, null], ["not-a-uuid", null], [7, null], [undefined, null]]) {
      const p = parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: { id, phase: "survey", state: "started", survey_run_id: given } }] });
      expect(p.setup).toEqual({ id, phase: "survey", state: "started", survey_run_id: held, repo_id: null, kind: "existing", failure_reason: null });
    }
    expect(parsed.engine).toHaveLength(7);
    // FU-297: the setup's repository is kept only when it is a UUID; anything else reads as null.
    const repo = "3b7f6a0e-9d2c-4e51-8a14-5c6d7e8f9a0b";
    for (const [given, held] of [[repo, repo], [null, null], ["not-a-uuid", null], [7, null], [undefined, null]]) {
      const p = parseTracks({ ...body, tracks: [body.tracks[0], { ...body.tracks[1], setup: { id, phase: "survey", state: "started", repo_id: given } }] });
      expect(p.setup.repo_id).toBe(held);
    }
  });
});

describe("FU-486: the finishing note follows the engine track's Go live step", () => {
  const T = "2026-11-20T10:00:00.000Z";
  const track = (live) => [{ step: "install", state: "done", completed_at: T }, { step: "live", state: live, completed_at: live === "done" ? T : null }];
  it("is over when Go live is done or failed, and not while it is pending or active", () => {
    expect(engineLiveEnded(track("done"))).toBe(true);
    expect(engineLiveEnded(track("failed"))).toBe(true);
    expect(engineLiveEnded(track("pending"))).toBe(false);
    expect(engineLiveEnded(track("active"))).toBe(false);
    expect(engineLiveEnded(null)).toBe(false);
    expect(engineLiveEnded(undefined)).toBe(false);
  });
  it("the Onboarding app reads the engine track's steps, not the pipeline track's (st.steps)", () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "onboarding", "onboarding-app.js"), "utf8");
    expect(app).toMatch(/const liveEnded = \(\) => engineLiveEnded\(st\.parsed && st\.parsed\.engine\);/);
    expect(app).not.toMatch(/\(st\.steps \|\| \[\]\)\.find\(\(x\) => x && x\.step === "live"\)/);
  });
});

describe("D#893 PR-9: a pipeline track that is not offered", () => {
  const T = "2026-11-20T10:00:00.000Z";
  /** A fixture with the pipeline track not offered; `engineDone` marks every engine step done. */
  const engineOnly = (name = "200-new.json", engineDone = false) => {
    const b = fixture(name);
    const engine = engineDone ? b.tracks[1].steps.map((s) => ({ ...s, state: "done", completed_at: T })) : b.tracks[1].steps;
    return { ...b, tracks: [{ ...b.tracks[0], offered: false }, { ...b.tracks[1], steps: engine, offered: true }] };
  };

  it("parseTracks reads offered; a body without the field (an older server) offers the pipeline track", () => {
    expect(parseTracks(engineOnly()).offered).toEqual({ pipeline: false, engine: true });
    expect(parseTracks(fixture("200-new.json")).offered).toEqual({ pipeline: true, engine: true });
    const old = fixture("200-new.json");
    delete old.tracks[0].offered;
    delete old.tracks[1].offered;
    expect(parseTracks(old).offered.pipeline).toBe(true);
  });

  it("only an explicit false hides it: other values do not", () => {
    for (const v of [null, 0, "false", undefined]) {
      const b = fixture("200-new.json");
      b.tracks[0].offered = v;
      expect(parseTracks(b).offered.pipeline, String(v)).toBe(true);
    }
  });

  it("shownTracks is the engine track alone: no choice screen on a first visit, and old pipeline progress does not bring the pipeline track back", () => {
    expect(shownTracks(parseTracks(engineOnly("200-new.json")))).toEqual(["engine"]);
    const progressed = engineOnly("200-step3.json");
    progressed.tracks[0].chosen_at = T;
    expect(shownTracks(parseTracks(progressed))).toEqual(["engine"]);
    expect(shownTracks(parseTracks(fixture("200-new.json")))).toEqual([]);
  });

  it("parseSteps (the strip) reads nothing from a pipeline track that is not offered", () => {
    expect(parseSteps(engineOnly())).toBeNull();
    expect(parseSteps(fixture("200-new.json"))).not.toBeNull();
  });

  it("the gate reads the engine track: a step open is onboarding mode, after exactly one read", async () => {
    const doFetch = reply(200, engineOnly());
    expect(await resolveAccess({ workspace_access: "no_subscription" }, doFetch)).toBe("onboarding");
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it("the gate ignores an open pipeline step when the pipeline track is not offered: engine all done is the gate", async () => {
    const body = engineOnly("200-new.json", true);
    expect(body.tracks[0].steps.some(isOpenStep)).toBe(true);
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, body))).toBe("gate");
  });

  it("a failed engine step still holds the account in onboarding mode so the failure can be read", async () => {
    const b = engineOnly("200-new.json", true);
    b.tracks[1].steps = b.tracks[1].steps.map((s) => (s.step === "live" ? { ...s, state: "failed", completed_at: null, failure: { code: "x", at: T } } : s));
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, b))).toBe("onboarding");
  });

  it("an engine track that does not fit fails closed to the gate", async () => {
    const b = engineOnly();
    b.tracks[1].steps = b.tracks[1].steps.slice(1);
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, b))).toBe("gate");
  });

  it("an offered pipeline track keeps today's decision (an open pipeline step, engine all done)", async () => {
    const b = fixture("200-new.json");
    b.tracks[1].steps = b.tracks[1].steps.map((s) => ({ ...s, state: "done", completed_at: T }));
    expect(await resolveAccess({ workspace_access: "no_subscription" }, reply(200, b))).toBe("onboarding");
  });

  it("the engine-only desktop keeps the same four apps: Machines is not added (a wider unpaid desktop needs its own ruling)", () => {
    expect([...ONBOARDING_APPS].sort()).toEqual(["model-key", "onboarding", "repos", "themes"]);
  });

  it("the Onboarding app hides 'Add the other track' and does not feed the strip when the pipeline track is not offered", () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "onboarding", "onboarding-app.js"), "utf8");
    expect(app).toMatch(/shown\.length === 1 && st\.parsed\.offered\.pipeline \?/);
    expect(app).toMatch(/parsed\.offered\.pipeline && window\.FULCOnboardingMode/);
  });
});
