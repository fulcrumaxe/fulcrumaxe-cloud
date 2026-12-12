// apps/workspace/test/runners-stopstart.test.mjs
//
// D#845 ON-26: Stop and Start on a server's card, against a fake call(): every state's words and buttons, the exact request each button sends, every refusal as a fixed
// sentence, the Add an engine answer to a full plan, and that nothing the server wrote or a missing value reaches the screen. The DOM, axe and keys are in e2e/runners.spec.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ADD_ENGINE, DELETE_WAITS, PAUSE_WAY_ON, ENGINE_FULL, ONLY_ADMINS_ACT, PARK_STEPS, RETAIN_NOTE, START_STEPS, STEP_WORDS, STOP_SENTENCE, actionSentence, addEngine, readEnginePlan, ENGINE_NO_PRICE, ENGINE_ONLY_OWNER, engineSheetLine, readServers, serverActions, stopStartAct, stopStartActions, stopStartLines,
} from "../apps/runners/runners-fleet.js";

const LIST = JSON.parse(readFileSync(new URL("../../../packages/api/fixtures/v1/listHetznerServers/200-list.json", import.meta.url), "utf8"));
const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const job = (direction, step, over = {}) => ({ direction, step, failed_step: null, cancel_requested: false, ...over });
const one = (patch) => readServers({ servers: [{ ...LIST.servers[1], ...patch }] })[0];
const fail = (status, code, extra = {}) => Object.assign(new Error("server text that must never be shown"), { status, code, retryAfter: 0, ...extra });
const recorder = (answers = []) => {
  const seen = [];
  return { seen, call: async (method, url, body) => (seen.push([method, url, body]), answers.length ? (() => { const a = answers.shift(); if (a instanceof Error) throw a; return a; })() : {}) };
};
const ids = (s, isAdmin = true) => serverActions(s, { stuck: false, isAdmin }).map((a) => a.id);

describe("what a stopping, stopped or starting server reads", () => {
  it("words each status and keeps the job closed: an unknown step or direction reads as nothing", () => {
    expect(one({ status: "parking", job: job("park", "snapshotting") })).toMatchObject({ status: "Stopping", state: "parking", job: { direction: "park", step: "snapshotting", failedStep: "", cancelling: false } });
    expect(one({ status: "parked", job: null })).toMatchObject({ status: "Stopped", state: "parked" });
    expect(one({ status: "parked", job: null })).not.toHaveProperty("job");
    expect(one({ status: "starting", job: job("unpark", "booting") })).toMatchObject({ status: "Starting", state: "starting" });
    expect(one({ status: "park_failed", failure_code: "snapshot_empty", job: job("park", "snapshotting", { failed_step: "snapshotting" }) })).toMatchObject({ status: "Stop failed", failureCode: "snapshot_empty" });
    expect(one({ job: job("sideways", "snapshotting") }).job).toBeUndefined();
    expect(one({ job: job("park", "<b>x</b>", { failed_step: "nope" }) }).job).toMatchObject({ step: "", failedStep: "" });
    expect(one({ job: undefined }).job).toBeUndefined();
    expect(one({ job: "park" }).job).toBeUndefined();
  });
  it("counts the steps from the two closed lists", () => {
    expect(PARK_STEPS).toEqual(["pausing", "powering_off", "snapshotting", "verifying", "revoking", "deleting", "pruning"]);
    expect(START_STEPS).toEqual(["creating", "booting", "registering", "running"]);
    for (const k of [...PARK_STEPS, ...START_STEPS]) expect(STEP_WORDS[k], k).toMatch(/^[a-z]/);
  });
});

describe("the words of each state", () => {
  it("shows every park step by number and name, then says Delete waits", () => {
    PARK_STEPS.forEach((step, i) => {
      const lines = stopStartLines(one({ status: "parking", job: job("park", step) }));
      expect(lines[0], step).toBe("Stopping: step " + (i + 1) + " of 7, " + STEP_WORDS[step] + ".");
      expect(lines[1]).toBe(DELETE_WAITS);
    });
  });
  it("shows every start step by number and name", () => {
    START_STEPS.forEach((step, i) => expect(stopStartLines(one({ status: "starting", job: job("unpark", step) }))[0], step).toBe("Starting: step " + (i + 1) + " of 4, " + STEP_WORDS[step] + "."));
  });
  it("says getting started when the job is not known yet, and Cancelling once a cancel is waiting", () => {
    expect(stopStartLines(one({ status: "parking", job: null }))[0]).toBe("Stopping: getting started.");
    expect(stopStartLines(one({ status: "starting", job: job("unpark", "creating", { cancel_requested: true }) }))[0]).toBe("Starting: step 1 of 4, creating a server from the snapshot. Cancelling…");
  });
  it("says the engine is saved when stopped, and that Hetzner bills the snapshot to the person", () => {
    expect(stopStartLines(one({ status: "parked", job: null }))).toEqual(["Stopped. Your engine is saved.", "Hetzner no longer bills for this server. Your snapshot stays in your Hetzner project and is billed to you by Hetzner."]);
  });
  it("says a stop that failed before the server was deleted left it running and billed, and one after the check kept the snapshot safe", () => {
    const early = stopStartLines(one({ status: "park_failed", failure_code: "snapshot_empty", job: job("park", "snapshotting", { failed_step: "snapshotting" }) }), "snapshot_empty");
    expect(early).toEqual(["Stopping failed while taking a snapshot. The snapshot was empty.", "Your server still exists and is still billed.", DELETE_WAITS]);
    const late = stopStartLines(one({ status: "park_failed", job: job("park", "deleting", { failed_step: "deleting" }) }), "delete_timed_out");
    expect(late[0]).toBe("Stopping failed while deleting the server. The server wasn't deleted in time.");
    expect(late[1]).toBe("Your snapshot is safe. The server may still exist, and Hetzner keeps billing for it until you press Retry.");
  });
  it("BUG 83: a pause that timed out names its cause and the two ways on, and offers Retry and Cancel", () => {
    const s = one({ status: "park_failed", failure_code: "halt_not_applied", job: job("park", "pausing", { failed_step: "pausing" }) });
    expect(stopStartLines(s, "halt_not_applied")).toEqual(["Stopping failed while pausing the engine at a safe point. The engine didn't stop in time.", "Your server still exists and is still billed.", PAUSE_WAY_ON, DELETE_WAITS]);
    expect(stopStartActions(s)).toEqual(["park-retry", "park-cancel"]);
    expect(stopStartLines(one({ status: "park_failed", job: job("park", "pausing", { failed_step: "pausing" }) }), "park_timed_out")[0]).toBe("Stopping failed while pausing the engine at a safe point. The stop took too long.");
    expect(stopStartLines(one({ status: "park_failed", job: job("park", "snapshotting", { failed_step: "snapshotting" }) }), "snapshot_empty")).not.toContain(PAUSE_WAY_ON);
  });
  it("shows a failed start from Stopped, with the failed step, the safe snapshot and the still-billed server", () => {
    const lines = stopStartLines(one({ status: "parked", failure_code: "boot_timed_out", job: job("unpark", "booting", { failed_step: "booting" }) }), "boot_timed_out");
    expect(lines).toEqual(["Starting failed while booting the server. The new server didn't boot in time.", "Your snapshot is safe.", RETAIN_NOTE, DELETE_WAITS]);
    expect(RETAIN_NOTE).toMatch(/still exist.*billing your Hetzner project.*until you press Retry or Cancel/);
  });
  it("never shows a code or the server's text: an unknown code is a plain sentence, a hetzner_ code says Hetzner didn't answer", () => {
    const s = one({ status: "parked", job: job("unpark", "creating", { failed_step: "creating" }) });
    expect(stopStartLines(s, "weird_code_9")[0]).toBe("Starting failed while creating a server from the snapshot. The step didn't finish.");
    expect(stopStartLines(s, "hetzner_rate_limited")[0]).toContain("Hetzner didn't answer");
    expect(stopStartLines(s, null)[0]).toContain("The step didn't finish.");
    for (const state of ["parking", "parked", "starting", "park_failed"]) expect(JSON.stringify(stopStartLines(one({ status: state, job: null }), undefined)), state).not.toMatch(/null|undefined|NaN|weird_code/);
  });
  it("says nothing for a state that is not a stop or start", () => {
    expect(stopStartLines(one({ status: "ready" }))).toEqual([]);
  });
});

describe("the buttons each state offers", () => {
  it("offers Stop first on a running server, and the same to nobody who is not an owner or admin: shown, with the reason", () => {
    expect(ids(one({ status: "ready" }))).toEqual(["stop", "reboot", "delete"]);
    expect(ids(one({ status: "needs_claude_login" }))).toEqual(["stop", "reboot", "delete"]);
    const member = serverActions(one({ status: "ready" }), { stuck: false, isAdmin: false });
    expect(member.every((a) => a.why === ONLY_ADMINS_ACT)).toBe(true);
    expect(member[0]).toMatchObject({ id: "stop", label: "Stop (keeps your engine, stops server billing)" });
  });
  it("offers Cancel on a stop until its access is removed, and none after", () => {
    for (const step of PARK_STEPS) expect(ids(one({ status: "parking", job: job("park", step) })), step).toEqual(PARK_STEPS.indexOf(step) < 4 ? ["park-cancel"] : []);
    expect(ids(one({ status: "parking", job: job("park", "snapshotting", { cancel_requested: true }) }))).toEqual([]);
    expect(ids(one({ status: "parking", job: null }))).toEqual([]);
  });
  it("offers Retry and Cancel on a failed stop, and Cancel only when the failure was before the access was removed", () => {
    expect(ids(one({ status: "park_failed", job: job("park", "verifying", { failed_step: "verifying" }) }))).toEqual(["park-retry", "park-cancel"]);
    expect(ids(one({ status: "park_failed", job: job("park", "revoking", { failed_step: "revoking" }) }))).toEqual(["park-retry"]);
    expect(ids(one({ status: "park_failed", job: null }))).toEqual(["park-retry"]);
  });
  it("offers Start on a stopped server, Retry and Cancel on a failed start, and nothing while it starts", () => {
    expect(ids(one({ status: "parked", job: null }))).toEqual(["start"]);
    expect(ids(one({ status: "parked", job: job("unpark", "booting", { failed_step: "booting" }) }))).toEqual(["start-retry", "start-cancel"]);
    expect(ids(one({ status: "parked", job: job("unpark", "booting") }))).toEqual([]);
    expect(ids(one({ status: "starting", job: job("unpark", "booting") }))).toEqual([]);
    expect(stopStartActions(one({ status: "ready" }))).toEqual([]);
  });
  it("never offers Delete while a stop or start is open", () => {
    for (const s of [one({ status: "parking", job: job("park", "pausing") }), one({ status: "park_failed", job: job("park", "pausing", { failed_step: "pausing" }) }), one({ status: "parked", job: job("unpark", "creating", { failed_step: "creating" }) }), one({ status: "starting", job: job("unpark", "creating") })]) {
      expect(ids(s)).not.toContain("delete");
      expect(stopStartLines(s).at(-1)).toBe(DELETE_WAITS);
    }
  });
  it("labels Retry and Cancel plainly", () => {
    const labels = Object.fromEntries(serverActions(one({ status: "park_failed", job: job("park", "pausing", { failed_step: "pausing" }) }), { stuck: false, isAdmin: true }).map((a) => [a.id, a.label]));
    expect(labels).toEqual({ "park-retry": "Retry", "park-cancel": "Cancel" });
  });
});

describe("the exact request each button sends", () => {
  const CASES = [["stop", "/park"], ["park-cancel", "/park/cancel"], ["park-retry", "/park/retry"], ["start", "/start"], ["start-cancel", "/start/cancel"], ["start-retry", "/start/retry"]];
  for (const [kind, tail] of CASES) {
    it(kind + " is one POST with no body", async () => {
      const r = recorder();
      expect(await stopStartAct(kind, ID, { call: r.call })).toEqual({ said: "", engineFull: false });
      expect(r.seen).toEqual([["POST", "/api/v1/machine-servers/" + ID + tail, undefined]]);
    });
  }
  it("encodes the id in the path and sends nothing for a kind it does not know", async () => {
    const r = recorder();
    await stopStartAct("start", "a/b", { call: r.call });
    expect(r.seen[0][1]).toBe("/api/v1/machine-servers/a%2Fb/start");
    const none = recorder();
    expect((await stopStartAct("delete", ID, { call: none.call })).said).toBe("That didn't work. Try again.");
    expect(none.seen).toEqual([]);
  });
});

describe("every refusal is a fixed sentence", () => {
  const SAID = {
    machine_offline: "Can't stop cleanly while the machine is offline. Bring it online first",
    park_in_progress: "A stop or start is already open on this server. Cancel it or let it finish first",
    unpark_in_progress: "A start is already open on this server. Cancel it or let it finish first",
    server_not_parkable: "This server can't be stopped in its current state",
    server_not_parked: "This server isn't stopped. Refresh the list",
    server_not_startable: "This server can't be started in its current state. Refresh the list",
    snapshot_missing: "Your snapshot is missing at Hetzner. Delete the server instead",
    park_too_late: "It's too late to cancel: the machine's access was already removed. Let the stop finish",
    no_park: "There's no stop to cancel. Refresh the list",
    no_unpark: "There's no start to cancel. Refresh the list",
    park_not_failed: "That stop hasn't failed. Refresh the list",
    unpark_not_failed: "That start hasn't failed. Refresh the list",
    plan_required: "The engine needs the Engine plan. Choose it in Budget & billing",
    account_held: "Your account is on hold, so the engine can't start. Resolve the hold first",
    credential_changed: "The Hetzner token that made this server isn't the connected one. Connect that token, then try again",
    not_configured: "Hetzner Cloud servers aren't available right now",
  };
  for (const [code, words] of Object.entries(SAID)) {
    it(code, async () => {
      const r = await stopStartAct("start", ID, { call: async () => { throw fail(409, code); } });
      expect(r).toEqual({ said: words, engineFull: false });
      expect(r.said).not.toContain("server text");
    });
  }
  it("a full plan (402 engine_quantity) says so and asks for Add an engine", async () => {
    const r = await stopStartAct("start", ID, { call: async () => { throw fail(402, "engine_quantity"); } });
    expect(r).toEqual({ said: "Every engine on your plan is in use", engineFull: true });
    expect(ENGINE_FULL).toBe("Every engine on your plan is in use");
    expect(ADD_ENGINE).toBe("Add an engine");
  });
  it("falls back by status, never to the server's words", async () => {
    expect((await stopStartAct("stop", ID, { call: async () => { throw fail(403, "forbidden"); } })).said).toBe(ONLY_ADMINS_ACT);
    expect((await stopStartAct("stop", ID, { call: async () => { throw fail(404, "not_found"); } })).said).toBe("That isn't on your account any more. Refresh the list");
    expect((await stopStartAct("stop", ID, { call: async () => { throw fail(429, "rate_limited", { retryAfter: 4 }); } })).said).toMatch(/^That was too fast\./);
    expect((await stopStartAct("stop", ID, { call: async () => { throw fail(500, "weird"); } })).said).toBe("That didn't work. Try again.");
    expect(actionSentence(fail(409, "machine_offline"))).toBe(SAID.machine_offline);
  });
  it("a cancelled request says nothing", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(await stopStartAct("stop", ID, { call: async () => { throw abort; } })).toEqual({ said: "", engineFull: false });
  });
});

const POSTS = (r) => r.seen.filter((c) => c[0] === "POST");
describe("Add an engine", () => {
  const PLAN = { paid_quantity: 2, live_count: 2, price_usd_month: 13 };
  it("reads the plan and its price without sending anything: reading is not buying", async () => {
    const r = recorder([PLAN]);
    expect(await readEnginePlan({ call: r.call })).toEqual({ paid: 2, price: 13 });
    expect(r.seen).toEqual([["GET", "/api/v1/billing/engine", undefined]]);
    expect(POSTS(r)).toHaveLength(0);
  });
  it("takes the price from GET /api/plans when the engine read has none", async () => {
    const r = recorder([{ paid_quantity: 1 }, { engine_plan: { price_usd_month: 9.5 } }]);
    expect(await readEnginePlan({ call: r.call })).toEqual({ paid: 1, price: 9.5 });
    expect(r.seen.map((c) => c[1])).toEqual(["/api/v1/billing/engine", "/api/plans"]);
  });
  it("states the monthly price and the proration, with no price of its own", () => {
    const line = engineSheetLine(13);
    expect(line).toMatch(/\$13 a month/);
    expect(line).toMatch(/prorated/);
    expect(engineSheetLine(9.5)).toMatch(/\$9\.50 a month/);
  });
  it("sets the paid number one higher, once, when the price is the one the sheet showed", async () => {
    const r = recorder([PLAN, {}]);
    expect(await addEngine({ call: r.call, shownPrice: 13 })).toBe("");
    expect(POSTS(r)).toEqual([["POST", "/api/v1/billing/engine-quantity", { quantity: 3 }]]);
  });
  it("never posts when the price can't be read", async () => {
    for (const answers of [[{ paid_quantity: 2 }, {}], [{ paid_quantity: 2, price_usd_month: "free" }, { engine_plan: { price_usd_month: null } }], [{ paid_quantity: 2, price_usd_month: -1 }, null]]) {
      const r = recorder(answers);
      expect(await addEngine({ call: r.call, shownPrice: 13 })).toBe(ENGINE_NO_PRICE);
      expect(POSTS(r)).toHaveLength(0);
    }
    const r = recorder([PLAN]);
    expect(await addEngine({ call: r.call, shownPrice: undefined })).toMatch(/price of an engine changed/);
    expect(POSTS(r)).toHaveLength(0);
  });
  it("a zero price is no price: no $0 sheet and nothing posted (FU-446)", async () => {
    // Both reads answer 0, and so does a zero engine read followed by a missing plan price.
    for (const answers of [[{ paid_quantity: 2, price_usd_month: 0 }, { engine_plan: { price_usd_month: 0 } }], [{ paid_quantity: 2, price_usd_month: 0 }, {}]]) {
      const read = recorder(answers);
      expect(await readEnginePlan({ call: read.call })).toBeNull();
      const r = recorder(answers);
      expect(await addEngine({ call: r.call, shownPrice: 0 })).toBe(ENGINE_NO_PRICE);
      expect(POSTS(r)).toHaveLength(0);
    }
    // A zero on the engine read falls back to the plan's real price, as a missing one does.
    expect(await readEnginePlan({ call: recorder([{ paid_quantity: 1, price_usd_month: 0 }, { engine_plan: { price_usd_month: 13 } }]).call })).toEqual({ paid: 1, price: 13 });
  });
  it("never posts when the price moved since the sheet showed it", async () => {
    const r = recorder([{ ...PLAN, price_usd_month: 31 }]);
    expect(await addEngine({ call: r.call, shownPrice: 13 })).toMatch(/price of an engine changed/);
    expect(POSTS(r)).toHaveLength(0);
  });
  it("does not guess a number when the plan could not be read", async () => {
    const r = recorder([{ paid_quantity: "two", price_usd_month: 13 }]);
    expect(await addEngine({ call: r.call, shownPrice: 13 })).toBe(ENGINE_NO_PRICE);
    expect(POSTS(r)).toHaveLength(0);
  });
  it("says who can add one, and otherwise points to Budget & Billing", async () => {
    expect(await addEngine({ call: async () => { throw fail(403, "forbidden"); } })).toBe(ENGINE_ONLY_OWNER);
    expect(ENGINE_ONLY_OWNER).toBe("Only the account owner can add an engine.");
    expect(await addEngine({ call: async () => { throw fail(502, "stripe_unavailable"); } })).toBe("That didn't work. Add an engine in Budget & Billing.");
  });
  // The card cannot be driven here (its DOM is in e2e/runners.spec.ts), so the wiring is pinned from the source: no request is sent by the card's button.
  const APP = readFileSync(new URL("../apps/runners/runners-app.js", import.meta.url), "utf8");
  const FLEET = readFileSync(new URL("../apps/runners/runners-fleet.js", import.meta.url), "utf8");
  it("no engine-quantity request leaves the card until the sheet is confirmed", () => {
    expect(APP).not.toMatch(/engine-quantity/);
    expect(FLEET.match(/engine-quantity/g)).toHaveLength(1); // the one POST, inside addEngine
    const calls = APP.split("\n").filter((l) => /\baddEngine\(/.test(l) && !l.includes("import"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/run: \(\) => addEngine\(/); // only the sheet's run
    expect(APP).toMatch(/off: !plan/); // no readable price: the sheet's button is off
    expect(APP).toMatch(/if \(engineBusy\) return;/); // a second press does nothing
    expect(APP).toMatch(/\(\) => owner && addOneEngine\(s, eid\)/); // non-owners get a disabled button
  });
});

describe("the stop sheet", () => {
  it("lists what happens, in four plain steps, naming who bills the snapshot", () => {
    expect(STOP_SENTENCE).toHaveLength(4);
    expect(STOP_SENTENCE.join(" ")).toMatch(/engine stops at a safe point.*snapshot.*deleted.*billed to you by Hetzner.*Start/s);
  });
});
