// apps/workspace/test/runners-place.test.mjs
//
// D#845 ON-28a: Machines places, moves and removes a project on any machine. The pure half (who may press Place a project and why not, the move, remove and checkout calls, the launch
// argument) and the Onboarding picker in the Machines app's mode: the machine fixed, a repo that runs elsewhere moved here, every refusal drawn with its unchanged words. The picker is
// clicked against the small stand-in for the DOM that onboarding-picker-confirm.test.mjs uses (there is no jsdom in this package); the real DOM, the keys and axe are in
// e2e/machines-place.spec.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = [];
let placeAnswers = [];
let moveAnswers = [];
let machinesBody = null;
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const R1 = "11111111-1111-4111-8111-111111111111";
const R2 = "22222222-2222-4222-8222-222222222222";
const SETUP = "99999999-9999-4999-8999-999999999999";

vi.mock("../apps/_lib/api.js", async (orig) => {
  const real = await orig();
  const { ApiFailure } = real;
  return {
    ...real,
    api: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.startsWith("/api/runners/repos/picker")) {
        const asked = new URLSearchParams(path.split("?")[1] || "").get("new_check");
        return { repos: [{ id: R1, name: "acme/api", visibility: "private", active_preset: "balanced" }, { id: R2, name: "acme/web", visibility: "private", active_preset: null }], owners: [], ...(asked ? { new_check: { id: asked, newness: "new" } } : {}) };
      }
      if (path === "/api/runners") return { runners: [{ id: M1, name: "free-box", state: "online_idle", facts: { engine: "microvm" } }, { id: M2, name: "busy-box", state: "online_idle", facts: { engine: "microvm" } }] };
      if (path === "/api/machines") return machinesBody || { machines: [{ id: M1, name: "free-box", tier: "microvm", live: true, running: null }, { id: M2, name: "busy-box", tier: "microvm", live: true, running: { repo_id: R2, name: "acme/web" } }] };
      if (path === "/api/v1/engine/settings") return { watch_enabled: true, operate_enabled: false, can_edit: true, repos: [] };
      if (method === "GET" && /^\/api\/v1\/repos\/[^/]+\/twin$/.test(path)) throw new ApiFailure(503, "not_configured", "SERVER WORDS");
      if (method === "POST" && path.endsWith("/place")) {
        const next = placeAnswers.shift();
        if (next) throw Object.assign(new ApiFailure(next.status, next.code, "SERVER WORDS"), next.reason ? { reason: next.reason } : {}, next.setupId ? { setupId: next.setupId } : {}); // the way the real client carries them
        return { setup_id: SETUP };
      }
      if (method === "POST" && path.endsWith("/move")) {
        const next = moveAnswers.shift();
        if (next) throw new ApiFailure(next.status, next.code, "SERVER WORDS");
        return {};
      }
      if (method === "POST" && path.endsWith("/remove")) {
        const next = moveAnswers.shift();
        if (next) throw new ApiFailure(next.status, next.code, "SERVER WORDS");
        return { machine_parts: "queued", already_removed: false };
      }
      if (method === "POST" && path === "/api/v1/billing/checkout-session") return { url: "https://checkout.stripe.com/c/pay/x" };
      throw new Error("unexpected " + method + " " + path);
    },
  };
});

class FakeNode {}
class FakeText extends FakeNode { constructor(t) { super(); this.text = t; } }
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren(...n) { this.children = n.map((x) => (x instanceof FakeNode ? x : new FakeText(String(x)))); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
  addEventListener(t, f) { this.listeners[t] = f; }
  get textContent() { return this.children.map((c) => (c instanceof FakeText ? c.text : c.textContent)).join(""); }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof FakeEl) c.find(pred, out); return out; }
}
globalThis.Node = FakeNode;
globalThis.document = { body: { tag: "body" }, activeElement: null, createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) };

const eng = await import("../apps/onboarding/onboarding-engine.js");
const P = await import("../apps/runners/runners-place.js");
const F = await import("../apps/runners/runners-fleet.js");
const REPOS = await import("../apps/repos/repos-runners.js");

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); }
  throw new Error("timed out");
}
const MACHINE = { id: M1, name: "free-box" };

function mount(extra = {}) {
  const host = {
    root: null,
    replaceChildren(...n) { this.root = n[0] ?? null; },
    contains() { return false; },
    querySelector() { return null; },
  };
  const seen = { team: [], setup: [], actions: [], refused: [], moved: [], placed: 0, cleared: 0 };
  const waits = [];
  const env = {
    machine: MACHINE, signal: undefined, search: "", clearReturn() { seen.cleared++; }, announce() {}, canOpen: () => true, openApp() {}, onPlaced() { seen.placed++; },
    openTeam: (id) => seen.team.push(id), openSetup: (setup, repo) => seen.setup.push([setup, repo]), runAction: (id) => seen.actions.push(id), machineRefused: (t) => seen.refused.push(t),
    moveHere: (repoId, carry) => P.moveHere(repoId, M1, carry), wait: (ms) => { waits.push(ms); return Promise.resolve(); }, ...extra,
  };
  const picker = eng.mountProjectPicker(host, env);
  const byId = (id) => host.root?.find((e) => e.attrs["data-testid"] === id)[0];
  const all = (id) => host.root?.find((e) => e.attrs["data-testid"] === id) || [];
  const click = (id) => byId(id).listeners.click({ type: "click", isTrusted: true });
  return { host, picker, byId, all, click, seen, waits, text: () => host.root.textContent };
}
const posts = (suffix) => calls.filter((c) => c.method === "POST" && c.path.endsWith(suffix));
const pick = async (m, repo) => {
  await until(() => m.all("ob-pick-repo").length > 0);
  m.all("ob-pick-repo").find((e) => e.attrs["data-repo"] === repo).listeners.click({});
};

beforeEach(() => { calls.length = 0; placeAnswers = []; moveAnswers = []; machinesBody = null; });

describe("who may press Place a project, and what a machine that cannot says", () => {
  it("an admin on an online free machine may; a member may not and is told why; an offline machine is named", () => {
    expect(F.placeState({ name: "Desktop", live: true, admin: true, adminKnown: true })).toEqual({ allowed: true, reason: "" });
    expect(F.placeState({ name: "Desktop", live: true, admin: false, adminKnown: true })).toEqual({ allowed: false, reason: F.ONLY_ADMINS_ACT });
    expect(F.placeState({ name: "Desktop", live: false, admin: true, adminKnown: true })).toEqual({ allowed: false, reason: "Desktop is offline" });
    expect(F.placeState({ name: "Desktop", live: false, admin: false, adminKnown: true }).reason).toBe(F.ONLY_ADMINS_ACT); // the role comes first
    expect(F.placeState({ name: "Desktop", live: true, admin: false, adminKnown: false })).toEqual({ allowed: false, reason: "" }); // the role is not read yet
    expect(F.PLACE_ACTION).toBe("Place a project");
    expect(F.REMOVE_ACTION).toBe("Remove project from this machine");
  });
});

describe("Remove project uses the Repos app's words and request", () => {
  it("the sheet's words are the Repos app's own", () => {
    expect(P.REMOVE_TITLE).toBe(REPOS.TITLE);
    expect(P.REMOVE_TITLE).toBe("Remove from fulcrumaxe");
    expect(P.DELETE_LABEL).toBe(REPOS.DELETE_LABEL);
    expect(P.PR_LABEL).toBe(REPOS.PR_LABEL);
    expect(P.DEFAULT_TICKS).toEqual({ deleteSandbox: true, removalPr: false });
    expect(P.REMOVE_BODY).toBe(" stops working with fulcrumaxe. The GitHub repo itself is never deleted.");
  });
  it("posts the Repos route with the two ticks and answers '' when it was accepted", async () => {
    expect(await P.removeProject(R2, { deleteSandbox: true, removalPr: false })).toBe("");
    expect(posts("/remove")).toEqual([{ method: "POST", path: REPOS.removeUrl(R2), body: { delete_sandbox: true, removal_pr: false } }]);
    expect(await P.removeProject(R2, { deleteSandbox: false, removalPr: true })).toBe("");
    expect(posts("/remove")[1].body).toEqual({ delete_sandbox: false, removal_pr: true });
  });
  it("a refusal is the Repos app's sentence for it, never the server's words", async () => {
    moveAnswers = [{ status: 409, code: "setup_running" }, { status: 403, code: "forbidden" }, { status: 500, code: "boom" }];
    expect(await P.removeProject(R2, P.DEFAULT_TICKS)).toBe(REPOS.REFUSALS.setup_running);
    expect(await P.removeProject(R2, P.DEFAULT_TICKS)).toBe(REPOS.REFUSALS.forbidden);
    expect(await P.removeProject(R2, P.DEFAULT_TICKS)).toBe(REPOS.REFUSALS.other);
  });
});

describe("the move, the checkout and the launch argument", () => {
  it("Move here posts the route with the carry choice the Move to another machine sheet offers", async () => {
    expect(await P.moveHere(R2, M1, false)).toEqual({ said: "", code: "" });
    expect(await P.moveHere(R2, M1, true)).toEqual({ said: "", code: "" });
    expect(posts("/move").map((c) => c.body)).toEqual([{ to_runner_id: M1 }, { to_runner_id: M1, carry_state: true }]);
  });
  it("a refused move carries its sentence and closed code", async () => {
    moveAnswers = [{ status: 402, code: "engine_quantity" }, { status: 409, code: "machine_single_project" }];
    const a = await P.moveHere(R2, M1, false);
    expect(a.code).toBe("engine_quantity");
    expect(a.said).not.toBe("");
    expect(a.said).not.toMatch(/SERVER WORDS/);
    expect((await P.moveHere(R2, M1, false)).said).toBe("One project per machine: that machine is already running a project");
  });
  it("Choose plan calls the checkout route and goes only to a billing page", async () => {
    const r = await P.startCheckout({ origin: "https://app.example.com" });
    expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/v1/billing/checkout-session", body: { plan: "engine", quantity: 1, success_path: "/", cancel_path: "/" } });
    expect(r).toEqual({ said: "", note: "", url: "https://checkout.stripe.com/c/pay/x" });
  });
  it("the launch argument is read by shape and anything else is ignored", () => {
    expect(F.readLaunch({ tab: "servers", runner_id: M2.toUpperCase(), place: R1 })).toEqual({ tab: "servers", runner: M2, place: R1 });
    expect(F.readLaunch({ tab: "fleet", runner_id: "nope", place: 5 })).toEqual({ tab: "", runner: "", place: "" });
    expect(F.readLaunch(undefined)).toEqual({ tab: "", runner: "", place: "" });
    expect(P.pickLine("acme/api")).toBe("Pick the machine for acme/api.");
    expect(P.pickLine("")).toBe("Pick the machine for this project.");
  });
});

describe("the place sheet of one machine", () => {
  it("lists full names, says where a placed repo runs, draws no machine list, and sends this machine's id and no other", async () => {
    const m = mount();
    await until(() => m.all("ob-pick-repo").length === 2);
    expect(m.all("ob-pick-repo").map((e) => e.textContent)).toEqual(["acme/api · Private", "acme/web · Private · runs on busy-box"]);
    m.all("ob-pick-repo")[0].listeners.click({});
    await until(() => m.byId("ob-pick-confirm"));
    expect(m.all("ob-pick-machine")).toHaveLength(0);
    expect(m.byId("ob-pick-confirm").attrs.disabled).toBeFalsy();
    expect(posts("/place")).toHaveLength(0); // nothing is sent until Confirm
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(posts("/place")).toEqual([{ method: "POST", path: `/api/runners/repos/${R1}/place`, body: { kind: "existing", runner_id: M1 } }]);
    expect(JSON.stringify(posts("/place"))).not.toContain(M2);
    expect(m.text()).toContain("Placed acme/api.");
    expect(m.byId("ob-pick-continues").textContent).toBe("Its setup continues in Team.");
    m.click("ob-pick-open-team");
    expect(m.seen.team).toEqual([R1]);
    expect(m.seen.placed).toBe(1);
  });

  it("a repo placed elsewhere is confirmed as a move: the route is move with to_runner_id, never place", async () => {
    const m = mount();
    await pick(m, R2);
    await until(() => m.byId("ob-pick-move"));
    expect(m.byId("ob-pick-elsewhere").textContent).toBe("acme/web runs on busy-box. Move it here?");
    expect(m.byId("ob-pick-confirm")).toBeUndefined();
    m.click("ob-pick-move");
    await until(() => m.byId("ob-pick-placed"));
    expect(posts("/move")).toEqual([{ method: "POST", path: `/api/runners/repos/${R2}/move`, body: { to_runner_id: M1 } }]);
    expect(posts("/place")).toHaveLength(0);
    expect(m.byId("ob-pick-placed").textContent).toBe("Moved acme/web here.");
    m.click("ob-pick-open-team");
    expect(m.seen.team).toEqual([R2]);
  });

  it("ticking the memory choice sends carry_state", async () => {
    const m = mount();
    await pick(m, R2);
    await until(() => m.byId("ob-pick-carry"));
    m.byId("ob-pick-carry").listeners.change({ target: { checked: true } });
    m.click("ob-pick-move");
    await until(() => m.byId("ob-pick-placed"));
    expect(posts("/move")[0].body).toEqual({ to_runner_id: M1, carry_state: true });
  });

  it("a refused move keeps the sheet open with its words; an engine count refusal offers Add an engine and says a move needs no engine", async () => {
    moveAnswers = [{ status: 402, code: "engine_quantity" }];
    const m = mount();
    await pick(m, R2);
    await until(() => m.byId("ob-pick-move"));
    m.click("ob-pick-move");
    await until(() => m.byId("ob-pick-error"));
    expect(m.byId("ob-pick-move-free").textContent).toBe("Moving it here doesn't need another engine.");
    m.click("ob-pick-add-engine");
    expect(m.seen.actions).toEqual(["add_engine"]);
    expect(m.byId("ob-pick-add-machine")).toBeUndefined();
    expect(m.byId("ob-pick-move")).toBeDefined(); // a way to try again
    expect(m.byId("ob-pick-change")).toBeDefined(); // and a way back
  });

  it("every refusal of the place route is drawn with its unchanged sentence", async () => {
    const codes = ["account_not_active", "project_already_placed", "operate_consent_stale", "operate_public_pending", "placement_busy", "no_eligible_machine", "plan_required", "plan_ended", "repo_visibility_unknown", "repo_new_unknown"];
    for (const code of codes) {
      placeAnswers = [{ status: 409, code }];
      const m = mount();
      await pick(m, R1);
      await until(() => m.byId("ob-pick-confirm"));
      m.click("ob-pick-confirm");
      await until(() => m.byId("ob-pick-error"));
      expect(m.byId("ob-pick-error").textContent, code).toBe(eng.placeRefusal({ code }, "acme/api").text);
      expect(m.byId("ob-pick-add-machine"), code).toBeUndefined(); // the sheet is on a machine already
    }
    expect(eng.placeRefusal({ code: "plan_required" }).text).toBe("Pick the Engine plan to run the engine.");
    expect(eng.placeRefusal({ code: "plan_ended" }).text).toBe("Plan ended: the engine is stopped.");
  });

  it("each reason a machine is not eligible has its own sentence, and a busy or unfit machine closes the sheet with it", async () => {
    for (const reason of ["not_live", "paused", "draining", "claude_not_ready", "low_memory", "low_disk", "server_deleting"]) {
      placeAnswers = [{ status: 409, code: "machine_not_eligible", reason }];
      const m = mount();
      await pick(m, R1);
      await until(() => m.byId("ob-pick-confirm"));
      m.click("ob-pick-confirm");
      await until(() => m.seen.refused.length === 1);
      expect(m.seen.refused[0], reason).toBe(eng.placeRefusal({ code: "machine_not_eligible", reason }).text);
    }
    placeAnswers = [{ status: 409, code: "machine_single_project" }];
    const m = mount();
    await pick(m, R1);
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.seen.refused.length === 1);
    expect(m.seen.refused[0]).toBe("One project per machine, and that machine already has one. Pick another machine.");
  });

  it("setup_exists says See that setup, which opens Team for that repo; engine_quantity, plan_required and plan_ended each have their button", async () => {
    const buttons = { setup_exists: ["see-setup", null], engine_quantity: ["add-engine", "add_engine"], plan_required: ["choose-plan", "choose_plan"], plan_ended: ["renew", "renew"] };
    for (const [code, [id, action]] of Object.entries(buttons)) {
      placeAnswers = [{ status: 409, code, setupId: SETUP }];
      const m = mount();
      await pick(m, R1);
      await until(() => m.byId("ob-pick-confirm"));
      m.click("ob-pick-confirm");
      await until(() => m.byId("ob-pick-" + id));
      m.click("ob-pick-" + id);
      if (action) expect(m.seen.actions, code).toEqual([action]);
      else expect(m.seen.setup).toEqual([[SETUP, R1]]);
      expect(m.byId("ob-pick-move-free"), code).toBeUndefined(); // R1 runs nowhere, so there is no move to say it for
    }
  });

  it("an unknown load is asked again 4 times 8 s apart, with 'Checking the machine…', then its own sentence", async () => {
    placeAnswers = Array.from({ length: 9 }, () => ({ status: 409, code: "machine_not_eligible", reason: "load_unknown" }));
    const m = mount();
    await pick(m, R1);
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.seen.refused.length === 1);
    expect(m.waits).toEqual([8000, 8000, 8000, 8000]);
    expect(posts("/place")).toHaveLength(5);
    expect(m.seen.refused[0]).toBe(eng.placeRefusal({ code: "machine_not_eligible", reason: "load_unknown" }).text); // the sheet closes and the card says it
    expect(eng.CHECKING_MACHINE).toBe("Checking the machine…");
  });

  it("closing the sheet while it waits for the machine stops the wait: nothing more is sent", async () => {
    placeAnswers = [{ status: 409, code: "machine_not_eligible", reason: "load_unknown" }];
    let release;
    const m = mount({ wait: () => new Promise((r) => { release = r; }) });
    await pick(m, R1);
    await until(() => m.byId("ob-pick-confirm"));
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-note"));
    expect(m.byId("ob-pick-note").textContent).toBe("Checking the machine…");
    m.picker.destroy();
    release();
    await tick();
    await tick();
    expect(posts("/place")).toHaveLength(1);
  });

  it("the way back from GitHub: ?create=ok&repo= opens the confirm for that repo, asks the server whether it is new, and clears the address", async () => {
    const m = mount({ search: `?create=ok&repo=${R1}` });
    await until(() => m.byId("ob-pick-confirm"));
    expect(calls.some((c) => c.path === `/api/runners/repos/picker?new_check=${R1}`)).toBe(true);
    expect(m.seen.cleared).toBe(1);
    m.click("ob-pick-confirm");
    await until(() => m.byId("ob-pick-placed"));
    expect(posts("/place")[0].body).toEqual({ kind: "new", runner_id: M1 });
  });

  it("every create outcome that is not ok is a sentence, and the repo is not opened", () => {
    for (const outcome of ["created_not_connected", "name_taken", "visibility_not_allowed", "refused", "github_busy", "rate_limited", "install_first", "failed"]) {
      expect(eng.parseReturn("?create=" + outcome)).toEqual({ outcome, repo: "" });
      expect(typeof eng.CREATE_OUTCOMES[outcome]).toBe("string");
    }
    expect(eng.CREATE_OUTCOMES.name_taken).toBe("A repo with that name already exists there. Pick another name.");
    expect(eng.parseReturn("?create=bogus")).toBeNull();
  });

  it("{ place: repo } opens the confirm for that repo when the read lists it", async () => {
    const st = { id: R1, done: false };
    const m = mount({ wanted: () => (st.done ? "" : st.id), wantedDone: () => { st.done = true; } });
    await until(() => m.byId("ob-pick-confirm"));
    expect(st.done).toBe(true);
    expect(posts("/place")).toHaveLength(0);
  });

  it("without env.machine (Onboarding) nothing changes: the machine list is drawn and a placed repo is not marked", async () => {
    const m = mount({ machine: undefined });
    await until(() => m.all("ob-pick-repo").length === 2);
    expect(m.all("ob-pick-repo").map((e) => e.textContent)).toEqual(["acme/api · Private", "acme/web · Private"]);
    m.all("ob-pick-repo")[0].listeners.click({});
    await until(() => m.byId("ob-pick-confirm"));
    expect(m.all("ob-pick-machine").length).toBe(2);
  });
});
