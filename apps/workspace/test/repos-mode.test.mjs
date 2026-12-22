// apps/workspace/test/repos-mode.test.mjs
//
// D#6 R5b-2b-iii: the Repos app's mode picker, state by state. The decisions are in pickerModel and the controller (no DOM); the
// DOM wiring (radiogroup, aria-describedby, focus on error) is driven in the browser by e2e/repos-mode.spec.ts. The vitest environment is node.
import { describe, expect, it, vi } from "vitest";
import { MODES, UNAVAILABLE_TEXT, createModeController, modeUrl, pickerModel, readView, refusalWords } from "../apps/repos/repos-runners.js";

const REPO = "99999999-9999-4999-8999-999999999999";
const NAME = "Acme/widgets";
const HASH = "ab".repeat(32);
const KEYS = ["title", "sandbox", "sandboxHelp", "localOnly", "localOnlyHelp", "cloudVerified", "cloudVerifiedHelp", "keyRequired", "keyRequiredWhy", "typeName", "apply", "cancel", "saving", "saved", "leaveCancels", "leaveQueued", "leaveSetsAside", "leaveAutoMergeOff", "mainAutoMergeStays", "needsReapproval", "adminOnly", "saveFailed", "nameMismatch", "copyChanged", "keyGone", "publicRepo", "visibilityUnknown"];
const COPY = Object.fromEntries(KEYS.map((k) => [k, "copy:" + k]));
const body = (over = {}) => ({
  repo_id: REPO, execution_mode: "sandbox", full_name: NAME, key_required: false, copy_sha256: HASH, can_change: true,
  pending_runner_runs: 0, allowances_in_force: false, allowances_set_aside: false, auto_merge: false, copy: COPY, ...over,
});
const fail = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });

/** A call() that answers by "METHOD path"; a function value is called each time, an Error is thrown. */
function fakeCall(routes) {
  const log = [];
  const call = vi.fn(async (method, path, b) => {
    log.push([method, path, b]);
    const r = routes[method];
    const v = typeof r === "function" ? r(b) : r;
    if (v instanceof Error) throw v;
    return v;
  });
  call.log = log;
  return call;
}
const posts = (call) => call.log.filter((a) => a[0] === "POST");
async function ready(over = {}, routes = {}) {
  const call = fakeCall({ GET: body(over), ...routes });
  const ctl = createModeController({ call, repoId: REPO });
  await ctl.load();
  return { call, ctl };
}
const model = (ctl) => pickerModel(ctl.state);
const option = (m, mode) => m.options.find((o) => o.mode === mode);

describe("loading and failed reads", () => {
  it("is loading before the answer, and the model says so", async () => {
    const ctl = createModeController({ call: fakeCall({ GET: body() }), repoId: REPO });
    expect(model(ctl).kind).toBe("loading");
  });
  it("a failed read is the error state, with a sentence of the app's own", async () => {
    const ctl = createModeController({ call: fakeCall({ GET: fail(500, "internal") }), repoId: REPO });
    await ctl.load();
    expect(model(ctl).kind).toBe("error");
    expect(UNAVAILABLE_TEXT).not.toContain("server text");
  });
  it("an answer with a missing part, an unknown mode or a missing string is the error state, not a half picker", async () => {
    for (const bad of [{ execution_mode: "weird" }, { key_required: "no" }, { copy_sha256: "" }, { copy: { ...COPY, cancel: "" } }, { copy: null }]) {
      const ctl = createModeController({ call: fakeCall({ GET: body(bad) }), repoId: REPO });
      await ctl.load();
      expect(model(ctl).kind, JSON.stringify(Object.keys(bad))).toBe("error");
    }
    expect(readView(null)).toBeNull();
  });
  it("a quiet re-read that fails keeps the picker the user has", async () => {
    let n = 0;
    const call = fakeCall({ GET: () => (n++ === 0 ? body() : fail(500, "internal")) });
    const ctl = createModeController({ call, repoId: REPO });
    await ctl.load();
    await ctl.load(true);
    expect(model(ctl).kind).toBe("ready");
  });
  it("reads from the repo's execution-mode url", async () => {
    const { call } = await ready();
    expect(call.log[0]).toEqual(["GET", modeUrl(REPO), undefined]);
    expect(modeUrl("a/b")).toBe("/api/runners/repos/a%2Fb/execution-mode");
  });
});

describe("ready: the three modes", () => {
  it("shows sandbox, local-only and cloud-verified in order, with the current one checked and the words from the copy", async () => {
    const { ctl } = await ready({ execution_mode: "runner_local" });
    const m = model(ctl);
    expect(MODES).toEqual(["sandbox", "runner_local", "runner_verified"]);
    expect(m.options.map((o) => [o.mode, o.checked, o.label])).toEqual([["sandbox", false, "copy:sandbox"], ["runner_local", true, "copy:localOnly"], ["runner_verified", false, "copy:cloudVerified"]]);
    expect(m.options.map((o) => o.help)).toEqual(["copy:sandboxHelp", "copy:localOnlyHelp", "copy:cloudVerifiedHelp"]);
    expect(m.confirm).toBeNull();
    expect(m.locked).toBe(false);
  });
  it("with a key, every option is on", async () => {
    const { ctl } = await ready();
    expect(model(ctl).options.every((o) => !o.disabled && !o.keyOff)).toBe(true);
    expect(model(ctl).keyReason).toBeNull();
  });
});

describe("keyRequired disables cloud-verified with a reason", () => {
  it("is off and says why; the other two stay on; choosing it does nothing", async () => {
    const { ctl } = await ready({ key_required: true });
    const m = model(ctl);
    expect(option(m, "runner_verified")).toMatchObject({ disabled: true, keyOff: true });
    expect(option(m, "sandbox").disabled).toBe(false);
    expect(option(m, "runner_local").disabled).toBe(false);
    expect(m.keyReason).toEqual(["copy:keyRequired", "copy:keyRequiredWhy"]);
    ctl.choose("runner_verified");
    expect(model(ctl).confirm).toBeNull();
  });
  it("a repo already on cloud-verified can still be left when the key is gone, and shows no key reason", async () => {
    const { ctl } = await ready({ key_required: true, execution_mode: "runner_verified" });
    const m = model(ctl);
    expect(option(m, "runner_verified")).toMatchObject({ checked: true, keyOff: false });
    expect(m.keyReason).toBeNull();
    ctl.choose("sandbox");
    expect(model(ctl).confirm).not.toBeNull();
  });
});

describe("not an owner or admin", () => {
  it("every option is off, nothing can be picked, and the model says it is locked", async () => {
    const { ctl } = await ready({ can_change: false });
    expect(model(ctl).locked).toBe(true);
    expect(model(ctl).options.every((o) => o.disabled)).toBe(true);
    ctl.choose("runner_local");
    expect(model(ctl).confirm).toBeNull();
  });
});

describe("the typed name gate", () => {
  it("picking another mode opens the confirmation with the apply button off; it turns on only for the exact name", async () => {
    const { call, ctl } = await ready();
    ctl.choose("runner_local");
    expect(model(ctl).confirm).toMatchObject({ target: "runner_local", applyDisabled: true, showWording: false, effects: [] });
    expect(option(model(ctl), "runner_local").checked).toBe(true);
    for (const wrong of ["acme/widgets", "Acme/widgets ", " Acme/widgets", "Acme/widget", "widgets", ""]) {
      ctl.type(wrong);
      expect(model(ctl).confirm.applyDisabled, JSON.stringify(wrong)).toBe(true);
      await ctl.apply();
    }
    expect(posts(call)).toEqual([]);
    ctl.type(NAME);
    expect(model(ctl).confirm.applyDisabled).toBe(false);
  });
  it("a repo with no stored name can never be confirmed", async () => {
    const { call, ctl } = await ready({ full_name: null });
    ctl.choose("runner_local");
    ctl.type("null");
    ctl.type("");
    expect(model(ctl).confirm.applyDisabled).toBe(true);
    await ctl.apply();
    expect(posts(call)).toEqual([]);
  });
  it("cancel and picking the current mode again both back out, and clear what was typed", async () => {
    const { ctl } = await ready();
    ctl.choose("runner_local");
    ctl.type(NAME);
    ctl.cancel();
    expect(model(ctl).confirm).toBeNull();
    ctl.choose("runner_local");
    expect(ctl.state.typed).toBe("");
    ctl.choose("sandbox");
    expect(model(ctl).confirm).toBeNull();
  });
});

describe("what is sent", () => {
  it("cloud-verified sends the mode, the typed name and the copy hash from the read, shows the wording, and succeeds", async () => {
    const { call, ctl } = await ready({}, { POST: { execution_mode: "runner_verified", changed: true, cancelled_runs: 0 } });
    ctl.choose("runner_verified");
    expect(model(ctl).confirm).toMatchObject({ target: "runner_verified", showWording: true });
    ctl.type(NAME);
    await ctl.apply();
    expect(posts(call)).toEqual([["POST", modeUrl(REPO), { mode: "runner_verified", confirm_repo: NAME, copy_sha256: HASH }]]);
    const m = model(ctl);
    expect(m).toMatchObject({ saved: true, error: "", confirm: null });
    expect(option(m, "runner_verified").checked).toBe(true);
  });
  it("local-only and sandbox send no hash (the server refuses an unknown key)", async () => {
    const { call, ctl } = await ready({ execution_mode: "runner_verified" }, { POST: { execution_mode: "runner_local" } });
    ctl.choose("runner_local");
    ctl.type(NAME);
    await ctl.apply();
    expect(posts(call)[0][2]).toEqual({ mode: "runner_local", confirm_repo: NAME });
  });
  it("leaving to the sandbox from a runner mode says the queued runs are cancelled; going between runner modes does not", async () => {
    const { ctl } = await ready({ execution_mode: "runner_verified" });
    ctl.choose("sandbox");
    expect(model(ctl).confirm.effects[0]).toBe("copy:leaveCancels");
    ctl.choose("runner_local");
    expect(model(ctl).confirm.effects).toEqual([]);
  });
  it("from the sandbox with no set-aside allowances there is nothing to confirm beyond the mode itself", async () => {
    const { ctl } = await ready({ execution_mode: "sandbox" });
    ctl.choose("runner_local");
    expect(model(ctl).confirm.effects).toEqual([]);
  });
});

// D#767: the confirm step's ordered effect sentences (criteria 5-8).
describe("the confirm step's effect sentences", () => {
  it("criterion 5: leaving a runner mode for the sandbox with a pending run, an allowance in force and auto-merge on shows all four, in order", async () => {
    const { ctl } = await ready({ execution_mode: "runner_local", pending_runner_runs: 1, allowances_in_force: true, auto_merge: true });
    ctl.choose("sandbox");
    expect(model(ctl).confirm.effects).toEqual(["copy:leaveCancels", "copy:leaveQueued", "copy:leaveSetsAside", "copy:leaveAutoMergeOff"]);
  });
  it("the {n} placeholder in leaveQueued is filled with the pending count", async () => {
    const COPY_N = { ...COPY, leaveQueued: "Queued: {n}." };
    const { ctl } = await ready({ execution_mode: "runner_local", pending_runner_runs: 3, copy: COPY_N });
    ctl.choose("sandbox");
    expect(model(ctl).confirm.effects[1]).toBe("Queued: 3.");
  });
  it("with no pending run, no allowance in force and auto-merge off, only the two fixed sentences show", async () => {
    const { ctl } = await ready({ execution_mode: "runner_verified", pending_runner_runs: 0, allowances_in_force: false, auto_merge: false });
    ctl.choose("sandbox");
    expect(model(ctl).confirm.effects).toEqual(["copy:leaveCancels", "copy:leaveQueued"]);
  });
  it("criterion 6: from the sandbox with allowances set aside, choosing runner_local or runner_verified shows exactly the re-approval sentence", async () => {
    const { ctl } = await ready({ execution_mode: "sandbox", allowances_set_aside: true });
    ctl.choose("runner_local");
    expect(model(ctl).confirm.effects).toEqual(["copy:needsReapproval"]);
    ctl.choose("runner_verified");
    expect(model(ctl).confirm.effects).toEqual(["copy:needsReapproval"]);
  });
  it("with allowances_set_aside false, moving onto a runner mode shows no effect sentence", async () => {
    const { ctl } = await ready({ execution_mode: "sandbox", allowances_set_aside: false });
    ctl.choose("runner_local");
    expect(model(ctl).confirm.effects).toEqual([]);
  });
  it("criterion 7 (amended): between the runner modes, with auto-merge off, no effect sentences in either direction", async () => {
    const a = await ready({ execution_mode: "runner_local", allowances_set_aside: true, pending_runner_runs: 5 });
    a.ctl.choose("runner_verified");
    expect(model(a.ctl).confirm.effects).toEqual([]);
    const b = await ready({ execution_mode: "runner_verified", allowances_set_aside: true, pending_runner_runs: 5 });
    b.ctl.choose("runner_local");
    expect(model(b.ctl).confirm.effects).toEqual([]);
  });
  it("criterion 7 (amended): local-only with auto-merge on, picking cloud-verified shows the auto-merge sentence and nothing else", async () => {
    const a = await ready({ execution_mode: "runner_local", auto_merge: true, allowances_in_force: true, pending_runner_runs: 5 });
    a.ctl.choose("runner_verified");
    expect(model(a.ctl).confirm.effects).toEqual(["copy:leaveAutoMergeOff"]);
  });
  it("cloud-verified to local-only shows nothing even if the flag reads on (the server only turns it off when leaving local-only)", async () => {
    const b = await ready({ execution_mode: "runner_verified", auto_merge: true });
    b.ctl.choose("runner_local");
    expect(model(b.ctl).confirm.effects).toEqual([]);
  });
  it("an older body with no sign of the three new facts still reads as ready, with nothing to show for them", async () => {
    const ctl = createModeController({ call: fakeCall({ GET: body({ pending_runner_runs: undefined, allowances_in_force: undefined, allowances_set_aside: undefined }) }), repoId: REPO });
    await ctl.load();
    const m = model(ctl);
    expect(m.kind).toBe("ready");
    ctl.choose("runner_verified");
    expect(model(ctl).confirm.effects).toEqual([]);
  });
  it("a present but malformed pending_runner_runs or allowance flag reads as nothing to show for it, not a half picker", async () => {
    for (const bad of [{ pending_runner_runs: -1 }, { pending_runner_runs: 1.5 }, { allowances_in_force: "no" }, { allowances_set_aside: null }]) {
      const ctl = createModeController({ call: fakeCall({ GET: body(bad) }), repoId: REPO });
      await ctl.load();
      expect(model(ctl).kind, JSON.stringify(bad)).toBe("ready");
    }
  });
});

// The repo's own Auto-merge setting is a different switch from the local-review opt-in: a mode change never writes it.
describe("the confirm step and the repo's own Auto-merge setting", () => {
  async function effects(over, to, main) {
    const { ctl } = await ready(over);
    ctl.choose(to);
    return pickerModel(ctl.state, main).confirm.effects;
  }
  const LEAVE = ["copy:leaveCancels", "copy:leaveQueued"];

  it("on: leaving a runner mode for the sandbox says it stays on, after the opt-in sentence, and with the opt-in off too", async () => {
    expect(await effects({ execution_mode: "runner_local", auto_merge: true }, "sandbox", true)).toEqual([...LEAVE, "copy:leaveAutoMergeOff", "copy:mainAutoMergeStays"]);
    expect(await effects({ execution_mode: "runner_local" }, "sandbox", true)).toEqual([...LEAVE, "copy:mainAutoMergeStays"]);
    expect(await effects({ execution_mode: "runner_verified" }, "sandbox", true)).toEqual([...LEAVE, "copy:mainAutoMergeStays"]);
  });
  it("off: only the opt-in sentence, and nothing about the repo's own setting", async () => {
    expect(await effects({ execution_mode: "runner_local", auto_merge: true }, "sandbox", false)).toEqual([...LEAVE, "copy:leaveAutoMergeOff"]);
    expect(await effects({ execution_mode: "runner_local" }, "runner_verified", false)).toEqual([]);
  });
  it("no value (no Auto-merge switch shown): says nothing about it", async () => {
    expect(await effects({ execution_mode: "runner_local", auto_merge: true }, "sandbox", null)).toEqual([...LEAVE, "copy:leaveAutoMergeOff"]);
  });
  it("local-only to cloud-verified says it too, with the opt-in on or off", async () => {
    expect(await effects({ execution_mode: "runner_local", auto_merge: true }, "runner_verified", true)).toEqual(["copy:leaveAutoMergeOff", "copy:mainAutoMergeStays"]);
    expect(await effects({ execution_mode: "runner_local" }, "runner_verified", true)).toEqual(["copy:mainAutoMergeStays"]);
  });
  it("cloud-verified to local-only and sandbox to a runner mode say nothing about it", async () => {
    expect(await effects({ execution_mode: "runner_verified" }, "runner_local", true)).toEqual([]);
    expect(await effects({ execution_mode: "sandbox" }, "runner_local", true)).toEqual([]);
  });
});

// After a saved move the same open panel must warn from what is true now, with no second GET (the facts are advanced locally).
describe("the facts after a saved move", () => {
  async function applied(over, to) {
    const { call, ctl } = await ready(over, { POST: { execution_mode: to } });
    ctl.choose(to);
    ctl.type(NAME);
    await ctl.apply();
    return { call, ctl };
  }
  it("leaving local-only for the sandbox with an allowance in force: going back says the allowances need re-approval", async () => {
    const { call, ctl } = await applied({ execution_mode: "runner_local", allowances_in_force: true, pending_runner_runs: 2, auto_merge: true }, "sandbox");
    expect(call.log.filter((a) => a[0] === "GET")).toHaveLength(1);
    expect(ctl.state.view).toMatchObject({ mode: "sandbox", pendingRunnerRuns: 0, autoMerge: false, allowancesInForce: false, allowancesSetAside: true });
    ctl.choose("runner_local");
    expect(model(ctl).confirm.effects).toEqual(["copy:needsReapproval"]);
  });
  it("leaving with nothing in force says nothing on the way back, and an earlier set-aside stays set aside", async () => {
    const a = await applied({ execution_mode: "runner_local", allowances_in_force: false, allowances_set_aside: false }, "sandbox");
    a.ctl.choose("runner_local");
    expect(model(a.ctl).confirm.effects).toEqual([]);
    const b = await applied({ execution_mode: "runner_verified", allowances_in_force: false, allowances_set_aside: true }, "sandbox");
    b.ctl.choose("runner_verified");
    expect(model(b.ctl).confirm.effects).toEqual(["copy:needsReapproval"]);
  });
  it("a move from local-only to cloud-verified turns auto-merge off (the server does) and changes none of the other facts", async () => {
    const { ctl } = await applied({ execution_mode: "runner_local", allowances_in_force: true, pending_runner_runs: 4, auto_merge: true }, "runner_verified");
    expect(ctl.state.view).toMatchObject({ pendingRunnerRuns: 4, allowancesInForce: true, allowancesSetAside: false, autoMerge: false });
  });
  it("after local-only with auto-merge on moves to cloud-verified, a later pick of the sandbox on the same panel does not say auto-merge turns off again", async () => {
    const { ctl } = await applied({ execution_mode: "runner_local", auto_merge: true, allowances_in_force: true, pending_runner_runs: 1 }, "runner_verified");
    ctl.choose("sandbox");
    expect(model(ctl).confirm.effects).toEqual(["copy:leaveCancels", "copy:leaveQueued", "copy:leaveSetsAside"]);
  });
  it("a move from cloud-verified to local-only leaves the auto-merge fact alone", async () => {
    const { ctl } = await applied({ execution_mode: "runner_verified", auto_merge: true }, "runner_local");
    expect(ctl.state.view.autoMerge).toBe(true);
  });
  it("coming onto a runner from the sandbox does not claim the set-aside allowances are back in force", async () => {
    const { ctl } = await applied({ execution_mode: "sandbox", allowances_set_aside: true }, "runner_local");
    expect(ctl.state.view).toMatchObject({ allowancesInForce: false, allowancesSetAside: true });
  });
});

describe("criterion 8: opening the picker sends one GET and nothing else until Apply", () => {
  it("still sends exactly one GET on load, whatever the new fields carry", async () => {
    const { call } = await ready({ pending_runner_runs: 2, allowances_in_force: true, allowances_set_aside: true, auto_merge: true });
    expect(call.log).toEqual([["GET", modeUrl(REPO), undefined]]);
  });
});

describe("saving", () => {
  it("while the request is out the model is saving, everything is off, and a second press sends nothing", async () => {
    let release = () => {};
    const gate = new Promise((r) => (release = r));
    const { call, ctl } = await ready({}, { POST: async () => { await gate; return { execution_mode: "runner_local" }; } });
    ctl.choose("runner_local");
    ctl.type(NAME);
    const first = ctl.apply();
    const second = ctl.apply();
    const m = model(ctl);
    expect(m.saving).toBe(true);
    expect(m.confirm.applyDisabled).toBe(true);
    expect(m.options.every((o) => o.disabled)).toBe(true);
    ctl.cancel();
    ctl.choose("sandbox");
    release();
    await Promise.all([first, second]);
    expect(posts(call)).toHaveLength(1);
    expect(model(ctl).saved).toBe(true);
  });
});

describe("refusals are sentences of the copy, never the server's text", () => {
  async function refused(error, over = {}) {
    const { call, ctl } = await ready(over, { POST: error });
    ctl.choose(over.execution_mode === "runner_verified" ? "sandbox" : "runner_verified");
    ctl.type(NAME);
    await ctl.apply();
    return { call, ctl, m: model(ctl) };
  }
  it("400 confirmation_mismatch: the name sentence, the choice stays so it can be retyped", async () => {
    const { m } = await refused(fail(400, "confirmation_mismatch"));
    expect(m.error).toBe("copy:nameMismatch");
    expect(m.confirm).not.toBeNull();
    expect(m.saved).toBe(false);
  });
  it("409 copy_changed: the wording sentence, and the picker re-reads so the next confirm carries the new hash", async () => {
    let n = 0;
    const call = fakeCall({ GET: () => body({ copy_sha256: n++ === 0 ? HASH : "cd".repeat(32) }), POST: fail(409, "copy_changed") });
    const ctl = createModeController({ call, repoId: REPO });
    await ctl.load();
    ctl.choose("runner_verified");
    ctl.type(NAME);
    await ctl.apply();
    expect(model(ctl).error).toBe("copy:copyChanged");
    expect(ctl.state.view.hash).toBe("cd".repeat(32));
  });
  it("409 api_key_required: the key sentence, and the re-read turns cloud-verified off", async () => {
    let n = 0;
    const call = fakeCall({ GET: () => body({ key_required: n++ > 0 }), POST: fail(409, "api_key_required") });
    const ctl = createModeController({ call, repoId: REPO });
    await ctl.load();
    ctl.choose("runner_verified");
    ctl.type(NAME);
    await ctl.apply();
    expect(model(ctl).error).toBe("copy:keyGone");
    expect(option(model(ctl), "runner_verified").disabled).toBe(true);
  });
  it("409 public_repo and repo_visibility_unknown have their own sentences", async () => {
    expect((await refused(fail(409, "public_repo"))).m.error).toBe("copy:publicRepo");
    expect((await refused(fail(409, "repo_visibility_unknown"))).m.error).toBe("copy:visibilityUnknown");
  });
  it("403: the admin-only sentence, and the picker turns read-only", async () => {
    const { m } = await refused(fail(403, "forbidden"));
    expect(m.error).toBe("copy:adminOnly");
    expect(m.locked).toBe(true);
    expect(m.confirm).toBeNull();
  });
  it("any other failure, and a network error with no status: the generic save sentence, and the choice is kept for a retry", async () => {
    for (const e of [fail(500, "internal"), new Error("offline"), fail(429, "rate_limited")]) {
      const { m } = await refused(e);
      expect(m.error).toBe("copy:saveFailed");
      expect(m.confirm).not.toBeNull();
    }
  });
  it("the next press clears the error, and an abort leaves the state alone", async () => {
    let n = 0;
    const { ctl } = await ready({}, { POST: () => (n++ === 0 ? fail(500, "internal") : { execution_mode: "runner_verified" }) });
    ctl.choose("runner_verified");
    ctl.type(NAME);
    await ctl.apply();
    expect(model(ctl).error).toBe("copy:saveFailed");
    await ctl.apply();
    expect(model(ctl)).toMatchObject({ error: "", saved: true });
    const aborted = await ready({}, { POST: Object.assign(new Error("x"), { name: "AbortError" }) });
    aborted.ctl.choose("runner_local");
    aborted.ctl.type(NAME);
    await aborted.ctl.apply();
    expect(model(aborted.ctl).error).toBe("");
  });
  it("refusalWords is by status and code only", () => {
    expect(refusalWords(fail(409, "something_new"), COPY)).toBe("copy:saveFailed");
    expect(refusalWords(undefined, COPY)).toBe("copy:saveFailed");
  });
});

describe("runner_blocked: a repo on a runner that is not private now", () => {
  it.each([
    ["runner_local", "public_repo", "copy:publicRepo"],
    ["runner_verified", "public_repo", "copy:publicRepo"],
    ["runner_local", "repo_visibility_unknown", "copy:visibilityUnknown"],
  ])("a %s repo the server reports as %s shows %s, and the mode stays as stored", async (mode, blocked, words) => {
    const { ctl } = await ready({ execution_mode: mode, runner_blocked: blocked });
    const m = model(ctl);
    expect(m.blocked).toBe(words);
    expect(option(m, mode).checked).toBe(true);
  });
  it("nothing blocked, a missing field (an older server) or a code it does not know shows nothing", async () => {
    for (const over of [{ runner_blocked: null }, {}, { runner_blocked: "something_new" }]) {
      const { ctl } = await ready({ execution_mode: "runner_local", ...over });
      expect(model(ctl).blocked, JSON.stringify(over)).toBe("");
    }
  });
  it("a sandbox repo never shows as blocked, and moving a blocked repo to the sandbox clears it", async () => {
    expect(model((await ready({ execution_mode: "sandbox", runner_blocked: "public_repo" })).ctl).blocked).toBe("");
    const { ctl } = await ready({ execution_mode: "runner_local", runner_blocked: "public_repo" }, { POST: { execution_mode: "sandbox", changed: true } });
    ctl.choose("sandbox");
    ctl.type(NAME);
    await ctl.apply();
    expect(model(ctl)).toMatchObject({ saved: true, blocked: "" });
  });
  it("a repo that turns public after it was set shows as blocked on the next read", async () => {
    let blocked = null;
    const { ctl } = await ready({}, { GET: () => body({ execution_mode: "runner_local", runner_blocked: blocked }) });
    expect(model(ctl).blocked).toBe("");
    blocked = "public_repo";
    await ctl.load(true);
    expect(model(ctl).blocked).toBe("copy:publicRepo");
  });
});
