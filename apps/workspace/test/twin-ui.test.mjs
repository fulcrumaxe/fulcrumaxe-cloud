// D#845 ON-27e: the private twin's screens. The pure words and view-model (apps/_lib/dom.js), the picker's choice card and create steps with the plan choice (mountTwinOffer, in apps/onboarding/onboarding-engine.js), and the Repos twin card with
// its Private paths editor and sheets (createTwinCard, in apps/repos/repos-runners.js). The server is a strict fake call(); the drawn trees are the shared h() built against a small stand-in for the DOM calls it makes (no jsdom here), and
// every click is made with a real handler call, so what a button passes is checked. The same screens on the built page, with real clicks, are in e2e/onboarding-twin.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADOPT_COPY, TWIN_COST, TWIN_CREATE_LABELS, TWIN_NOT_PRIVATE, adoptWords, defaultTwinMachine, droppedPaths, narrowWarning, parsePathLines, pathLines, readTwin, readTwinCreate, twinCanAdopt, twinChoice, twinCreateFailureWords, twinCreateRows, twinCreateTarget, twinDetail, twinRecordWords, twinRefusal, twinRepoExistsWords, twinRows,
} from "../apps/_lib/dom.js";
import { mountPublicTwinOffer, mountTwinOffer, mountTwinPlanChoice } from "../apps/onboarding/onboarding-engine.js";
import { MEMBER_TEXT, REMOVE_EVERYTHING, TWIN_ENDS_LINE, TWIN_SHEETS, createRemoveFlow, createTwinCard, createTwinController, endsTwinAfter } from "../apps/repos/repos-runners.js";

const PUB = "11111111-1111-4111-8111-111111111111";
const PRIV = "22222222-2222-4222-8222-222222222222";
const TWIN = "33333333-3333-4333-8333-333333333333";
const SETUP = "44444444-4444-4444-8444-444444444444";
const SHA = "a".repeat(40);
const fail = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });
const flush = () => new Promise((r) => setTimeout(r, 0));
const item = (over = {}) => ({ id: TWIN, public_repo_id: PUB, private_repo_id: PRIV, private_name: "site-private", state: "ready", overlay_globs: [], published_private_sha: SHA, synced_public_sha: null, publish_pr: null, sync_pr: null, failure_code: null, merged_count: null, new_changes_count: null, note: null, created_at: "x", updated_at: "x", ...over });
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", M2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", M3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const REQID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", JOBID = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const machine = (over = {}) => ({ runner_id: M1, name: "build-box-1", github_login: "acme", fits: "login", last_seen_at: "2026-12-12T10:00:00.000Z", ...over });
const req = (over = {}) => ({ id: REQID, phase: "waiting", step: null, machine: { runner_id: M1, name: "build-box-1" }, github_account: { login: "acme", id: 77 }, target: { owner: "acme", name: "site-private" }, failure_code: null, failure_message: null, repo_created: false, private_full_name: null, twin_id: null, record_result: null, created_at: "2026-12-12T10:00:00.000Z", updated_at: "2026-12-12T10:00:00.000Z", ...over });
const createRead = (over = {}) => ({ request: null, owner: "acme", machines: [machine()], ...over });
const PATHS = (over = {}) => ({ overlay_globs: ["internal/**", "notes/**"], binary_globs: [], install_paths: ["tools/x.sh"], fixed_roots: [".env"], identifier_rules_path: ".autonomous-team/ids.txt", plan_data_rules_path: null, revision: "r1", ...over });

/** A server answering by "METHOD path"; a function value is called each time, an Error is thrown. Every call is logged with its arguments. */
function fakeCall(routes) {
  const log = [];
  const call = vi.fn(async (method, path, body) => {
    log.push([method, path, body]);
    const r = routes[method + " " + path];
    if (r === undefined) throw fail(404, "not_found");
    const v = typeof r === "function" ? r(body) : r;
    if (v instanceof Error) throw v;
    return v;
  });
  call.log = log;
  return call;
}

// ── a stand-in for the DOM calls h() and these views make ──────────────────
class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; this.value = ""; this.disabled = false; this.focused = 0; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.on[t] = f; }
  appendChild(c) { this.kids.push(c); return c; }
  replaceChildren(...c) { if (active && this.contains(active) && active !== this) active = null; this.kids = c.map((x) => (x instanceof FakeNode ? x : { text: String(x) })); } // like the browser: anything that is not a node is printed as text
  contains(n) { return n === this || this.kids.some((k) => k instanceof FakeEl && k.contains(n)); }
  focus() { this.focused++; setActive(this); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() { this.removed = true; if (active && this.contains(active)) active = null; const i = bodyEl.kids.indexOf(this); if (i >= 0) bodyEl.kids.splice(i, 1); }
  querySelector(sel) { const id = /data-testid="([^"]+)"/.exec(sel)[1]; return findAll(this, (e) => e.getAttribute("data-testid") === id)[0] || null; }
  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(""); }
}
const findAll = (el, test, out = []) => (test(el) && out.push(el), el.kids.forEach((k) => k instanceof FakeEl && findAll(k, test, out)), out);
const byId = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id)[0];
const allById = (root, id) => findAll(root, (e) => e.getAttribute("data-testid") === id);
const text = (root) => root.textContent;
/** A real click: the handler is called with a sentinel event, and the page's handler must not pass it on. */
const click = (el) => { expect(el, "button is on screen").toBeTruthy(); el.on.click("EVENT"); };
const bodyEl = new FakeEl("body");
let assigned;
const setActive = (e) => { active = e; };
let active = null; // document.activeElement: a focused node that is removed or replaced drops focus to the body, like a browser
const focusDoc = { body: bodyEl, get activeElement() { return active || bodyEl; } };
beforeEach(() => {
  assigned = [];
  bodyEl.kids = [];
  active = null;
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (t) => ({ text: t }), body: bodyEl, get activeElement() { return active || bodyEl; } });
  vi.stubGlobal("window", { location: { assign: (u) => assigned.push(u) } });
});
afterEach(() => vi.unstubAllGlobals());

describe("the twin's words and view-model", () => {
  it("the choice card is the Spec's copy, with the owner and name filled in; the twin is marked recommended", () => {
    const c = twinChoice("acme", "site");
    expect(c.make).toBe("Make a private twin (recommended)");
    expect(c.makeText).toBe("We'll create acme/site-private, copy your code into it, and run the engine there. Plans, Discussions and work stay private. Merged work comes back to acme/site as a pull request you merge.");
    expect(c.stay).toBe("Stay public-only");
    expect(c.stayText).toBe("The engine surveys this public repo and drafts a plan you review item by item. It can't run here yet.");
    expect(TWIN_COST).toBe("CI on the private repo uses your GitHub Actions minutes (GitHub Free includes 2,000 a month). Public repos run Actions free.");
    expect([ADOPT_COPY.use, ADOPT_COPY.again]).toEqual(["Use my approved plan", "Survey again"]);
  });

  it("the three track rows follow the state: created, copying, ready; none for a removed twin; a failed copy is failed", () => {
    const at = (state) => twinRows(state).map((r) => r.state);
    expect(twinRows("seeding").map((r) => r.label)).toEqual(["Private twin created", "Copying your code…", "Ready"]);
    expect(at("creating")).toEqual(["active", "pending", "pending"]);
    expect(at("not_connected")).toEqual(["done", "active", "pending"]);
    expect(at("seeding")).toEqual(["done", "active", "pending"]);
    expect(at("failed")).toEqual(["done", "failed", "pending"]);
    for (const s of ["ready", "paused", "conflict", "refused"]) expect(at(s)).toEqual(["done", "done", "done"]);
    expect(twinRows("removed")).toEqual([]);
    expect(twinRows("__proto__")).toEqual([]);
  });

  it("an open publish or sync pull request is a line in the Spec's words; a number that is not one is no line", () => {
    const lines = (over, pub) => twinDetail(item(over), "acme", pub).twin.lines;
    expect(lines({ publish_pr: 7 })).toContain("Publish PR #7 is open and public now: merging puts its files on main");
    expect(lines({ sync_pr: 9 }, "acme/site")).toContain("acme/site has new changes: bringing them in (PR #9 on the private repo)");
    for (const bad of [0, -1, 1.5, "7", null]) expect(lines({ publish_pr: bad, sync_pr: bad }).join(" ")).not.toMatch(/PR #/);
    expect(twinDetail(item({ state: "removed", publish_pr: 7 }), "acme").twin.lines.join(" ")).not.toMatch(/PR #/);
  });

  it("readTwin keeps an item only when it fits, and lowercases its ids", () => {
    expect(readTwin({ twin: item({ id: TWIN.toUpperCase() }) })).toMatchObject({ id: TWIN, public_repo_id: PUB, private_repo_id: PRIV, state: "ready" });
    for (const bad of [null, {}, { twin: null }, { twin: item({ id: "x" }) }, { twin: item({ state: "toString" }) }, { twin: item({ private_name: "../x" }) }, { twin: item({ public_repo_id: 3 }) }]) expect(readTwin(bad)).toBeNull();
    expect(readTwin({ twin: item({ private_repo_id: "nope" }) }).private_repo_id).toBeNull();
  });

  it("a plan may be carried only into a ready or paused twin, and every other state is refused by the page too", () => {
    for (const s of ["ready", "paused"]) expect(twinCanAdopt({ state: s })).toBe(true);
    for (const s of ["creating", "not_connected", "seeding", "conflict", "refused", "failed", "removed"]) expect(twinCanAdopt({ state: s })).toBe(false);
    expect(twinCanAdopt(null)).toBe(false);
  });

  it("every refusal is a fixed sentence by its closed code; the server's own words never show", () => {
    for (const code of ["twin_exists", "pairing_exists", "twin_repo_not_public", "rate_limited", "validation_failed", "twin_state", "twin_not_ready", "twin_paths_changed", "runner_not_found", "runner_offline", "runner_cannot_create", "github_account_unknown", "github_account_mismatch", "runner_not_yours", "twin_create_live", "repo_unnamed", "default_branch_empty", "not_configured"]) {
      expect(twinRefusal(fail(409, code))).not.toMatch(/server text|undefined|null|_/);
    }
    expect(twinRefusal(fail(403, "forbidden"))).toBe("Only an owner or admin can change this.");
    expect(twinRefusal(fail(500, "boom"))).toBe("That didn't go through. Try again.");
    expect(twinRefusal(fail(409, "__proto__"))).toBe("That didn't go through. Try again.");
    expect(adoptWords({ adopted: true })).toMatch(/carried over/);
    expect(adoptWords({ adopted: false, reason: "no_draft" })).toMatch(/no plan to carry over/);
    expect(adoptWords({ adopted: false, reason: "bad_state" })).toMatch(/already started/);
  });

  it("the path lists round-trip, and narrowing is what a new list no longer holds", () => {
    expect(parsePathLines(" a/** \n\n b.txt \n")).toEqual(["a/**", "b.txt"]);
    expect(pathLines(["a", "b"])).toBe("a\nb");
    expect(pathLines(null)).toBe("");
    expect(droppedPaths(["a", "b", "c"], ["b", "x"])).toEqual(["a", "c"]);
    expect(droppedPaths([], ["x"])).toEqual([]);
    expect(narrowWarning(["a"])).toContain("Removing 1 path ");
    expect(narrowWarning(["a", "b"])).toContain("Removing 2 paths ");
  });
});

// FU-479: the install step on a public repo draws the picker's own card, for the setup's repo, from the picker's list read and the twin read. Nothing is sent until a button is pressed.
describe("the install step's twin offer (mountPublicTwinOffer)", () => {
  const PICKER = (visibility) => ({ repos: [{ id: PUB, name: "acme/site", visibility, active_preset: null }, { id: PRIV, name: "acme/site-private", visibility: "private", active_preset: null }], owners: [] });
  const mountIt = (routes, repoId = PUB) => {
    const host = new FakeEl("div");
    const call = fakeCall(routes);
    const announce = vi.fn();
    return { host, call, announce, offer: mountPublicTwinOffer(host, { repoId, call, announce, wait: () => new Promise(() => {}) }) };
  };

  it("draws the choice card the picker draws, and makes the twin on a machine only when asked: one create, no GitHub page", async () => {
    const { host, call } = mountIt({
      "GET /api/runners/repos/picker": PICKER("public"),
      [`GET /api/v1/repos/${PUB}/twin`]: { twin: null },
      [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead(),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
    });
    await flush(); await flush();
    const c = twinChoice("acme", "site");
    expect(text(byId(host, "ob-twin-make"))).toBe(c.make);
    expect(text(byId(host, "ob-twin-make-text"))).toBe(c.makeText);
    expect(call.log.map((l) => l[0] + " " + l[1])).toEqual(["GET /api/runners/repos/picker", `GET /api/v1/repos/${PUB}/twin`, `GET /api/v1/repos/${PUB}/twin-create?owner=acme`]);
    click(byId(host, "ob-twin-make"));
    await flush();
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/repos/${PUB}/twin-create`, { runner_id: M1, owner: "acme", name: "site-private" }]]);
    expect(assigned).toEqual([]);
  });

  it("draws nothing for a private repo, a repo the list does not hold, or a list that cannot be read, and never reads the twin then", async () => {
    for (const routes of [
      { "GET /api/runners/repos/picker": PICKER("private") },
      { "GET /api/runners/repos/picker": { repos: [] } },
      { "GET /api/runners/repos/picker": fail(500, "boom") },
      { "GET /api/runners/repos/picker": { nope: true } },
    ]) {
      const { host, call } = mountIt(routes);
      await flush(); await flush();
      expect(host.kids).toEqual([]);
      expect(call.log.map((l) => l[1])).toEqual(["/api/runners/repos/picker"]);
    }
  });

  it("with twins off (503) draws no card, and destroy leaves nothing behind, even when the list answers late", async () => {
    const { host } = mountIt({ "GET /api/runners/repos/picker": PICKER("public"), [`GET /api/v1/repos/${PUB}/twin`]: fail(503, "not_configured") });
    await flush(); await flush();
    expect(text(host)).not.toContain("private twin");
    const late = mountIt({ "GET /api/runners/repos/picker": PICKER("public"), [`GET /api/v1/repos/${PUB}/twin`]: { twin: null } });
    late.offer.destroy();
    await flush(); await flush();
    expect(late.host.kids).toEqual([]);
  });
});

describe("the picker's twin card (mountTwinOffer)", () => {
  const SITE = { id: PUB, name: "acme/site", visibility: "public" };
  const PRIVATE = { id: PRIV, name: "acme/site-private", visibility: "private" };
  const mount = (repo, routes, over = {}) => {
    const host = new FakeEl("div");
    const call = fakeCall(routes);
    const env = { repo, call, announce: vi.fn(), redraw: vi.fn(), pick: vi.fn(), install: vi.fn(), wait: () => new Promise(() => {}), ...over };
    return { host, call, env, offer: mountTwinOffer(host, env) };
  };

  it("with twins off (503), or the read failing, draws nothing: no card, no placeholder text", async () => {
    for (const e of [fail(503, "not_configured"), fail(500, "boom"), fail(404, "not_found")]) {
      const { host } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: e });
      await flush();
      expect(host.kids).toEqual([]);
    }
    const { host } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { not_a_twin: true } });
    await flush();
    expect(host.kids).toEqual([]);
  });

  it("a public repo with no twin gets the choice card in the Spec's words; Stay public-only takes it away without a request", async () => {
    const { host, call } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: null } });
    await flush();
    const c = twinChoice("acme", "site");
    expect(text(byId(host, "ob-twin-make"))).toBe(c.make);
    expect(text(byId(host, "ob-twin-make-text"))).toBe(c.makeText);
    expect(text(byId(host, "ob-twin-stay"))).toBe(c.stay);
    expect(text(byId(host, "ob-twin-stay-text"))).toBe(c.stayText);
    expect(text(byId(host, "ob-twin-cost"))).toBe(TWIN_COST);
    click(byId(host, "ob-twin-stay"));
    expect(host.kids).toEqual([]);
    expect(call.log.map((l) => l[0])).toEqual(["GET", "GET"]); // the twin, and the newest create (a reload shows one that is running)
  });

  it("a private repo that is not half of a twin gets no card", async () => {
    const { host } = mount(PRIVATE, { [`GET /api/v1/repos/${PRIV}/twin`]: { twin: null } });
    await flush();
    expect(host.kids).toEqual([]);
  });

  it("Make a private twin lists the machines, defaults to the newest one signed in as the owner, shows machine, account and target, and sends one create with the name the person typed", async () => {
    const { host, call, env } = mount(SITE, {
      [`GET /api/v1/repos/${PUB}/twin`]: { twin: null },
      [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead({ machines: [machine({ runner_id: M3, name: "org-box", github_login: "jp", fits: "org", last_seen_at: "2026-12-12T12:00:00.000Z" }), machine({ runner_id: M2, name: "old-box", last_seen_at: "2026-12-12T08:00:00.000Z" }), machine({})] }),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
    });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    expect(env.announce).not.toHaveBeenCalled();
    expect(byId(host, "ob-twin-heading").focused).toBe(1); // the person moved to a new stage: its heading has focus
    const rows = allById(host, "ob-twin-machine-row").map((r) => text(r).trim());
    expect(rows).toEqual(["org-box GitHub account jp (can create under acme)", "old-box GitHub account acme (the owner)", "build-box-1 GitHub account acme (the owner)"]);
    expect(allById(host, "ob-twin-machine").map((r) => [r.getAttribute("data-machine"), r.getAttribute("checked")])).toEqual([[M3, null], [M2, null], [M1, "true"]]); // newest of the owner's own: build-box-1
    expect(text(byId(host, "ob-twin-target"))).toBe("build-box-1 will make the private repo acme/site-private as the GitHub account acme.");
    expect(byId(host, "ob-twin-name").value).toBe("site-private");
    byId(host, "ob-twin-name").on.input({ target: { value: " widgets-private " } });
    expect(text(byId(host, "ob-twin-target"))).toBe("build-box-1 will make the private repo acme/widgets-private as the GitHub account acme."); // the target follows the name as it is typed
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/repos/${PUB}/twin-create`, { runner_id: M1, owner: "acme", name: "widgets-private" }]]);
    expect(assigned).toEqual([]);
    expect(env.announce).toHaveBeenCalledWith(expect.stringContaining("Making acme/widgets-private on build-box-1."));
  });

  it("choosing another machine changes the line that says who will make it, keeps focus on that machine, and the create goes to it", async () => {
    const { host, call } = mount(SITE, {
      [`GET /api/v1/repos/${PUB}/twin`]: { twin: null },
      [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead({ machines: [machine({}), machine({ runner_id: M2, name: "laptop", github_login: "acme-ci", fits: "org", last_seen_at: "2026-12-12T09:00:00.000Z" })] }),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
    });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    const second = allById(host, "ob-twin-machine")[1];
    second.on.change();
    expect(text(byId(host, "ob-twin-target"))).toBe("laptop will make the private repo acme/site-private as the GitHub account acme-ci.");
    expect(allById(host, "ob-twin-machine").map((r) => r.getAttribute("checked"))).toEqual([null, "true"]);
    expect(allById(host, "ob-twin-machine")[1].focused).toBe(1);
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(call.log.find((l) => l[0] === "POST")[2].runner_id).toBe(M2);
  });

  it("with no machine signed in as the owner nothing is chosen for the person: Create waits for a choice, and says so", async () => {
    const { host, call } = mount(SITE, {
      [`GET /api/v1/repos/${PUB}/twin`]: { twin: null },
      [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead({ machines: [machine({ fits: "org", github_login: "jp" })] }),
    });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    expect(text(byId(host, "ob-twin-owner-note"))).toContain("None of your machines is signed in to GitHub as acme");
    expect(allById(host, "ob-twin-machine")[0].getAttribute("checked")).toBeNull();
    expect(byId(host, "ob-twin-create").disabled).toBe(true);
    expect(text(byId(host, "ob-twin-target"))).toBe("Choose a machine to make acme/site-private.");
    byId(host, "ob-twin-create").on.click();
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([]);
  });

  it("with no eligible machine the plain steps are shown, there is no Create button, and Check again finds a machine that has come online", async () => {
    let answer = createRead({ machines: [] });
    const { host, call } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: () => answer });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    expect(text(byId(host, "ob-twin-heading"))).toBe("Connect a machine to make the private twin");
    expect(allById(host, "ob-twin-no-machine-steps")[0].kids.map((li) => text(li))).toEqual([
      "Connect a machine: run the install and setup commands from the Machines step on the computer you use with GitHub, and leave it running.",
      "Sign in to GitHub on it as acme: run gh auth login there.",
      "Come back here and press Check again.",
    ]);
    expect(byId(host, "ob-twin-create")).toBeUndefined();
    expect(byId(host, "ob-twin-name")).toBeUndefined();
    answer = createRead({});
    click(byId(host, "ob-twin-recheck"));
    await flush();
    expect(byId(host, "ob-twin-create")).toBeTruthy();
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([]);
  });

  it("a name that is not a repo name is refused on the page and nothing is sent", async () => {
    const { host, call } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead() });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    byId(host, "ob-twin-name").on.input({ target: { value: "bad name!" } });
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(text(byId(host, "ob-twin-error"))).toBe(twinRefusal({ code: "validation_failed" }));
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([]);
  });

  it("every refusal of the create is its own fixed sentence, never the server's words; a stale machine list is read again", async () => {
    const codes = { runner_not_found: 404, runner_offline: 409, runner_cannot_create: 409, github_account_unknown: 409, github_account_mismatch: 409, runner_not_yours: 409, repo_unnamed: 409, default_branch_empty: 409, validation_failed: 422, github_unavailable: 503, not_configured: 503 };
    const seen = new Set();
    for (const [code, status] of Object.entries(codes)) {
      let reads = 0;
      const { host, call } = mount(SITE, {
        [`GET /api/v1/repos/${PUB}/twin`]: { twin: null },
        [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: () => { reads++; return createRead(); },
        [`POST /api/v1/repos/${PUB}/twin-create`]: fail(status, code),
      });
      await flush();
      click(byId(host, "ob-twin-make"));
      await flush();
      click(byId(host, "ob-twin-create"));
      await flush();
      const said = text(byId(host, "ob-twin-error"));
      expect(said, code).toBe(twinRefusal({ code }));
      expect(said).not.toMatch(/server text|undefined|null|_/);
      seen.add(said);
      expect(byId(host, "ob-twin-create"), code).toBeTruthy(); // still on the setup: the person can change the machine and try again
      expect(call.log.filter((l) => l[0] === "POST")).toHaveLength(1);
      if (code.startsWith("runner_") || code.startsWith("github_account")) expect(reads, code).toBe(3); // the list the refusal found stale is read again
    }
    expect(seen.size).toBe(Object.keys(codes).length);
  });

  it("when the refusal leaves no machine, the plain steps replace the setup; when another window's create is running its progress is followed", async () => {
    let list = createRead();
    const a = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: () => list, [`POST /api/v1/repos/${PUB}/twin-create`]: () => { list = createRead({ machines: [] }); return Promise.reject(fail(409, "runner_offline")); } });
    await flush();
    click(byId(a.host, "ob-twin-make"));
    await flush();
    click(byId(a.host, "ob-twin-create"));
    await flush();
    expect(byId(a.host, "ob-twin-no-machine-steps")).toBeTruthy();
    expect(byId(a.host, "ob-twin-create")).toBeUndefined();
    let live = createRead();
    const b = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: () => live, [`POST /api/v1/repos/${PUB}/twin-create`]: () => { live = createRead({ request: req({ phase: "working", step: "clone" }) }); return Promise.reject(fail(409, "twin_create_live")); } });
    await flush();
    click(byId(b.host, "ob-twin-make"));
    await flush();
    click(byId(b.host, "ob-twin-create"));
    await flush();
    expect(allById(b.host, "ob-twin-step").map((r) => r.getAttribute("data-state"))).toEqual(["done", "active", "pending", "pending"]);
    expect(byId(b.host, "ob-twin-error")).toBeUndefined();
  });

  it("an existing twin (twin_exists) shows its card instead of the setup", async () => {
    let twin = null;
    const { host } = mount(SITE, {
      [`GET /api/v1/repos/${PUB}/twin`]: () => ({ twin }),
      [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead(),
      [`POST /api/v1/repos/${PUB}/twin-create`]: () => { twin = item({ state: "seeding", published_private_sha: null }); return Promise.reject(fail(409, "twin_exists")); },
    });
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(text(byId(host, "ob-twin-line"))).toContain("Copying your code");
    expect(text(host)).toContain("This repo has a private twin: site-private");
  });

  it("a public repo with a live twin sends the person to the twin: the twin's lines, 'Set up the private twin', and the public repo cannot be placed", async () => {
    const { host, offer, env } = mount(SITE, { [`GET /api/v1/repos/${PUB}/twin`]: { twin: item({ state: "seeding", published_private_sha: null }) } });
    await flush();
    expect(offer.holdsPlace()).toBe(true);
    expect(text(byId(host, "ob-twin-line"))).toBe("Copying your code into the private repo…");
    click(byId(host, "ob-twin-setup"));
    expect(env.pick).toHaveBeenCalledTimes(1);
    expect(env.pick.mock.calls[0]).toEqual([PRIV]);
  });

  it("the private twin repo shows the three rows and the state's sentence; a twin waiting on the App offers 'Add <name> to the GitHub app'", async () => {
    const { host, offer, env } = mount(PRIVATE, { [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item({ state: "not_connected", published_private_sha: null }) } });
    await flush();
    expect(offer.holdsPlace()).toBe(false);
    expect(allById(host, "ob-twin-row").map((r) => [text(r), r.getAttribute("data-state")])).toEqual([
      ["Private twin createdDone", "done"], ["Copying your code…Up next", "active"], ["ReadyWaiting", "pending"],
    ]);
    expect(text(byId(host, "ob-twin-add-to-app"))).toBe("Add site-private to the GitHub app");
    click(byId(host, "ob-twin-add-to-app"));
    expect(env.install).toHaveBeenCalledTimes(1);
    expect(env.install.mock.calls[0]).toEqual([]);
  });

  describe("Use my approved plan", () => {
    const placedWith = async (state, adopt) => {
      const m = mount(PRIVATE, { [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item({ state }) }, [`POST /api/v1/twins/${TWIN}/adopt-plan`]: adopt });
      await flush();
      m.offer.placed(SETUP);
      await flush();
      return m;
    };

    it("is offered with Survey again once the setup is placed and the twin is ready or paused; the call carries the setup and shows the answer in words", async () => {
      for (const state of ["ready", "paused"]) {
        const { host, call } = await placedWith(state, { adopted: true, draft_id: "d", reason: null });
        expect(text(byId(host, "ob-twin-adopt"))).toBe("Use my approved plan");
        expect(text(byId(host, "ob-twin-again"))).toBe("Survey again");
        click(byId(host, "ob-twin-adopt"));
        await flush();
        expect(call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/twins/${TWIN}/adopt-plan`, { setup_id: SETUP }]]);
        expect(text(byId(host, "ob-twin-adopted"))).toMatch(/carried over/);
        expect(byId(host, "ob-twin-adopt")).toBeUndefined();
      }
    });

    it("is not offered in any other state, so the page never asks the server for what it will refuse", async () => {
      for (const state of ["creating", "not_connected", "seeding", "conflict", "refused", "failed"]) {
        const { host, call } = await placedWith(state, { adopted: true });
        expect(byId(host, "ob-twin-adopt"), state).toBeUndefined();
        expect(call.log.filter((l) => l[0] === "POST")).toEqual([]);
      }
    });

    it("Survey again sends nothing and takes the choice away", async () => {
      const { host, call } = await placedWith("ready", { adopted: true });
      click(byId(host, "ob-twin-again"));
      expect(byId(host, "ob-twin-adopt")).toBeUndefined();
      expect(call.log.filter((l) => l[0] === "POST")).toEqual([]);
    });

    it("a server refusal (the route's own 409 when the twin moved on) is a fixed sentence, and the twin is read again", async () => {
      const { host, call } = await placedWith("ready", fail(409, "twin_not_ready"));
      click(byId(host, "ob-twin-adopt"));
      await flush();
      expect(text(byId(host, "ob-twin-error"))).toBe(twinRefusal({ code: "twin_not_ready" }));
      expect(call.log.filter((l) => l[0] === "GET").length).toBe(3);
    });

    it("no plan on the public repo, or a survey already started, is said in words", async () => {
      for (const [reason, re] of [["no_draft", /no plan to carry over/], ["bad_state", /already started/]]) {
        const { host } = await placedWith("ready", { adopted: false, draft_id: null, reason });
        click(byId(host, "ob-twin-adopt"));
        await flush();
        expect(text(byId(host, "ob-twin-adopted"))).toMatch(re);
      }
    });
  });
});

// D#845 (private twin made on the person's machine): the progress and the end of a create, state by state and code by code. The server is a strict fake call(); each answer of GET /twin-create is shaped like the route's.
describe("a create on a machine: progress, failure, retry (mountTwinOffer)", () => {
  const SITE = { id: PUB, name: "acme/site", visibility: "public" };
  const CREATE = `GET /api/v1/repos/${PUB}/twin-create?owner=acme`;
  /** Answers one after the other; the last one stays. */
  const seq = (...answers) => { let i = 0; return () => answers[Math.min(i++, answers.length - 1)]; };
  const mount = (routes, over = {}) => {
    const host = new FakeEl("div");
    const call = fakeCall({ [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, ...routes });
    const waits = [];
    const env = { repo: SITE, call, announce: vi.fn(), redraw: vi.fn(), pick: vi.fn(), install: vi.fn(), wait: vi.fn((ms) => { waits.push(ms); return Promise.resolve(); }), ...over };
    return { host, call, env, waits, offer: mountTwinOffer(host, env) };
  };
  const states = (host) => allById(host, "ob-twin-step").map((r) => r.getAttribute("data-state"));
  const make = async (m) => { await flush(); click(byId(m.host, "ob-twin-make")); await flush(); click(byId(m.host, "ob-twin-create")); await flush(); await flush(); };

  it("waiting, then each step working and done, row by row; every change is said once to the live region and a done create becomes the twin's own card", async () => {
    let made = false;
    const m = mount({
      [CREATE]: seq(createRead(), createRead({ request: req({ phase: "waiting" }) }), createRead({ request: req({ phase: "working", step: "gh_check" }) }), createRead({ request: req({ phase: "working", step: "gh_check" }) }), createRead({ request: req({ phase: "working", step: "clone" }) }),
        createRead({ request: req({ phase: "working", step: "create" }) }), createRead({ request: req({ phase: "working", step: "push" }) }), createRead({ request: req({ phase: "done", step: "done", twin_id: TWIN, repo_created: true, private_full_name: "acme/site-private" }) })),
      [`POST /api/v1/repos/${PUB}/twin-create`]: () => { made = true; return { request_id: REQID, job_id: JOBID }; },
      [`GET /api/v1/repos/${PUB}/twin`]: () => ({ twin: made ? item({ state: "seeding", published_private_sha: null }) : null }),
    });
    await make(m);
    expect(m.env.announce.mock.calls.map((c) => c[0])).toEqual([
      "Making acme/site-private on build-box-1. Waiting for build-box-1 to pick this up.",
      "build-box-1 is working: check the github sign-in.",
      "build-box-1 is working: copy your public code.",
      "build-box-1 is working: create the private repo.",
      "build-box-1 is working: put your code in it.",
      "The private repo is made.",
      "Your private twin is ready.",
    ]);
    expect(m.waits.every((ms) => ms === 3000)).toBe(true); // the loop's pace: no timer of its own beyond the wait it is given
    expect(text(host(m))).toContain("This repo has a private twin: site-private"); // done: the card is the twin's own
  });
  const host = (m) => m.host;

  it("each phase draws its rows: waiting is all pending, working marks the step, and a step is never drawn done before the machine reports it", async () => {
    expect(twinCreateRows(req0({ phase: "waiting" })).map((r) => r.state)).toEqual(["pending", "pending", "pending", "pending"]);
    expect(twinCreateRows(req0({ phase: "working", step: null })).map((r) => r.state)).toEqual(["active", "pending", "pending", "pending"]);
    for (const [step, want] of [["gh_check", ["active", "pending", "pending", "pending"]], ["clone", ["done", "active", "pending", "pending"]], ["create", ["done", "done", "active", "pending"]], ["push", ["done", "done", "done", "active"]]]) {
      expect(twinCreateRows(req0({ phase: "working", step })).map((r) => r.state), step).toEqual(want);
    }
    expect(twinCreateRows(req0({ phase: "failed", step: "create" })).map((r) => r.state)).toEqual(["done", "done", "failed", "pending"]);
    expect(twinCreateRows(req0({ phase: "failed", step: null })).map((r) => r.state)).toEqual(["failed", "pending", "pending", "pending"]);
    for (const phase of ["done", "needs_install", "not_recorded"]) expect(twinCreateRows(req0({ phase, step: "done" })).map((r) => r.state), phase).toEqual(["done", "done", "done", "done"]);
    expect(Object.keys(TWIN_CREATE_LABELS)).toEqual(["gh_check", "clone", "create", "push"]);
  });
  const req0 = (over) => readTwinCreate(createRead({ request: req(over) })).request;

  it("a poll that finds nothing new redraws nothing, so focus and the live region are left alone", async () => {
    const m = mount({
      [CREATE]: seq(createRead(), createRead({ request: req({ phase: "working", step: "clone" }) })),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
    });
    await flush();
    click(byId(m.host, "ob-twin-make"));
    await flush();
    click(byId(m.host, "ob-twin-create"));
    await flush();
    const list = byId(m.host, "ob-twin-steps");
    for (let i = 0; i < 5; i++) await flush();
    expect(byId(m.host, "ob-twin-steps")).toBe(list);
    expect(byId(m.host, "ob-twin-heading").focused).toBe(1);
  });

  it("each failure code is its own sentence that names the machine, and none shows the server's words, a code name or a placeholder", async () => {
    const codes = ["gh_missing", "gh_untrusted", "gh_failed", "not_signed_in", "owner_mismatch", "no_org_permission", "name_taken", "create_failed", "clone_failed", "head_moved", "too_large", "push_failed", "kind_unsupported", "job_expired", "job_silent", "job_overran"];
    const said = new Set();
    for (const code of codes) {
      const m = mount({ [CREATE]: createRead({ request: req({ phase: "failed", step: "clone", failure_code: code, failure_message: "SERVER WORDS", repo_created: code === "push_failed" }) }) });
      await flush();
      const w = text(byId(m.host, "ob-twin-failure"));
      expect(w, code).toBe(twinCreateFailureWords(code, req0({ phase: "failed", failure_code: code })));
      expect(w).not.toMatch(/SERVER WORDS|undefined|null|NaN|_/);
      expect(byId(m.host, "ob-twin-failure").getAttribute("role")).toBe("alert");
      said.add(w);
    }
    expect(said.size).toBe(codes.length);
    expect(twinCreateFailureWords("owner_mismatch", req0({ login: "acme" }))).toContain("different account than acme");
    expect(twinCreateFailureWords("gh_missing", req0({}))).toContain("build-box-1");
  });

  it("a failure before the repo was made offers Try again with the same name; it goes back to the setup with the machines read again", async () => {
    let reads = 0;
    const m = mount({
      [CREATE]: () => (++reads === 1 ? createRead({ request: req({ phase: "failed", step: "clone", failure_code: "clone_failed" }) }) : createRead()),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
    });
    await flush();
    expect(text(byId(m.host, "ob-twin-heading"))).toBe("The private twin wasn't made");
    expect(states(m.host)).toEqual(["done", "failed", "pending", "pending"]);
    expect(byId(m.host, "ob-twin-another-name")).toBeUndefined();
    click(byId(m.host, "ob-twin-retry"));
    await flush();
    expect(byId(m.host, "ob-twin-name").value).toBe("site-private");
    expect(byId(m.host, "ob-twin-heading").focused).toBe(1);
    click(byId(m.host, "ob-twin-create"));
    await flush();
    expect(m.call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/repos/${PUB}/twin-create`, { runner_id: M1, owner: "acme", name: "site-private" }]]);
  });

  it("name_taken, and a repo that was made, never offer the same name again: the page refuses it and the sentence says the repo exists", async () => {
    for (const request of [req({ phase: "failed", step: "create", failure_code: "name_taken" }), req({ phase: "failed", step: "push", failure_code: "push_failed", repo_created: true, private_full_name: "acme/site-private" }),
      req({ phase: "failed", step: "push", failure_code: "job_silent", repo_created: true, private_full_name: "acme/site-private" })]) {
      const m = mount({ [CREATE]: createRead({ request }), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } });
      await flush();
      expect(byId(m.host, "ob-twin-retry"), request.failure_code).toBeUndefined();
      if (request.repo_created) {
        expect(text(byId(m.host, "ob-twin-repo-exists"))).toBe(twinRepoExistsWords(req0({ repo_created: true, private_full_name: "acme/site-private" })));
        expect(text(byId(m.host, "ob-twin-repo-exists"))).toContain("we never delete a repo");
      }
      click(byId(m.host, "ob-twin-another-name"));
      await flush();
      expect(byId(m.host, "ob-twin-name").value).toBe("site-private-2");
      byId(m.host, "ob-twin-name").on.input({ target: { value: "SITE-private" } }); // GitHub names are not case-sensitive
      click(byId(m.host, "ob-twin-create"));
      await flush();
      expect(text(byId(m.host, "ob-twin-error"))).toBe("A repo called site-private already exists on GitHub. Choose a different name.");
      expect(m.call.log.filter((l) => l[0] === "POST")).toEqual([]);
      byId(m.host, "ob-twin-name").on.input({ target: { value: "site-twin" } });
      click(byId(m.host, "ob-twin-create"));
      await flush();
      expect(m.call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/repos/${PUB}/twin-create`, { runner_id: M1, owner: "acme", name: "site-twin" }]]);
    }
  });

  it("too_large has no retry (the same copy would be refused); a failure and an expiry that did not make the repo are retried", async () => {
    const big = mount({ [CREATE]: createRead({ request: req({ phase: "failed", step: "clone", failure_code: "too_large" }) }) });
    await flush();
    expect(byId(big.host, "ob-twin-retry")).toBeUndefined();
    expect(byId(big.host, "ob-twin-another-name")).toBeUndefined();
    for (const code of ["job_expired", "job_silent", "job_overran", "gh_missing", "not_signed_in", "owner_mismatch", "no_org_permission", "create_failed", "head_moved", "kind_unsupported"]) {
      const m = mount({ [CREATE]: createRead({ request: req({ phase: "failed", step: "gh_check", failure_code: code }) }) });
      await flush();
      expect(byId(m.host, "ob-twin-retry"), code).toBeTruthy();
    }
  });

  it("not_recorded says why in words (never the server's code), keeps the repo and offers only another name", async () => {
    for (const record_result of ["twin_exists", "pairing_exists", "not_found", "refused"]) {
      const m = mount({ [CREATE]: createRead({ request: req({ phase: "not_recorded", step: "done", repo_created: true, private_full_name: "acme/site-private", record_result }) }) });
      await flush();
      const w = text(byId(m.host, "ob-twin-failure"));
      expect(w, record_result).toBe(twinRecordWords(req0({ phase: "not_recorded", private_full_name: "acme/site-private", repo_created: true, record_result })));
      expect(w).toContain("acme/site-private was made and holds your code");
      expect(w).not.toMatch(/twin_exists|pairing_exists|not_found|refused|_/);
      expect(states(m.host)).toEqual(["done", "done", "done", "done"]);
      expect(byId(m.host, "ob-twin-retry")).toBeUndefined();
      expect(byId(m.host, "ob-twin-another-name")).toBeTruthy();
      expect(text(byId(m.host, "ob-twin-repo-exists"))).toContain("we never delete a repo");
    }
  });

  it("needs_install: the repo is made and recorded; Add <name> to the GitHub app uses the install-url helper, and 'I have added it' reads the twin", async () => {
    let twin = null;
    const m = mount({ [CREATE]: createRead({ request: req({ phase: "working", step: "push" }) }), [`GET /api/v1/repos/${PUB}/twin`]: () => ({ twin }), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } });
    // the reload path: a create that is working is followed to its end
    await flush();
    expect(states(m.host)).toEqual(["done", "done", "done", "active"]);
    const n = mount({ [CREATE]: createRead({ request: req({ phase: "needs_install", step: "done", twin_id: TWIN, repo_created: true, private_full_name: "acme/site-private", record_result: "ok" }) }) }, { install: undefined, repo: SITE });
    await flush();
    // a twin that is recorded shows the twin's own card on the read of the twin; a card drawn from the create alone keeps the explicit step
    const o = mount({
      [CREATE]: seq(createRead(), createRead({ request: req({ phase: "needs_install", step: "done", twin_id: TWIN, repo_created: true, private_full_name: "acme/site-private" }) })),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
      [`GET /api/v1/repos/${PUB}/twin`]: () => ({ twin }),
      "GET /api/v1/github/install-url?app_kind=team": { url: "https://github.com/apps/fx/installations/new" },
    }, { install: undefined });
    await make(o);
    expect(text(byId(o.host, "ob-twin-heading"))).toBe("Your private repo is made");
    expect(text(byId(o.host, "ob-twin-status"))).toBe("acme/site-private was made and recorded as your twin. One step is left: add it to the GitHub app so the engine can use it.");
    expect(text(byId(o.host, "ob-twin-add-to-app"))).toBe("Add site-private to the GitHub app");
    click(byId(o.host, "ob-twin-add-to-app"));
    await flush();
    expect(assigned).toEqual(["https://github.com/apps/fx/installations/new"]);
    twin = item({ state: "not_connected", published_private_sha: null });
    click(byId(o.host, "ob-twin-continue"));
    await flush();
    expect(text(host(o))).toContain("This repo has a private twin: site-private");
    // with the picker's own install, that is what the button calls
    const p = mount({ [CREATE]: seq(createRead(), createRead({ request: req({ phase: "needs_install", step: "done", twin_id: TWIN, repo_created: true, private_full_name: "acme/site-private" }) })), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } });
    await make(p);
    click(byId(p.host, "ob-twin-add-to-app"));
    expect(p.env.install).toHaveBeenCalledTimes(1);
    void n;
  });

  it("an install-url that is not GitHub's is never followed, and a refusal is a sentence", async () => {
    const o = mount({
      [CREATE]: seq(createRead(), createRead({ request: req({ phase: "needs_install", step: "done", twin_id: TWIN, repo_created: true, private_full_name: "acme/site-private" }) })),
      [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID },
      "GET /api/v1/github/install-url?app_kind=team": { url: "https://evil.example/x" },
    }, { install: undefined });
    await make(o);
    click(byId(o.host, "ob-twin-add-to-app"));
    await flush();
    expect(assigned).toEqual([]);
    expect(text(byId(o.host, "ob-twin-error"))).toBe("Installing the GitHub App isn't available right now.");
  });

  it("a reload while a create runs (or after it stopped) draws it again with no click, and a create that is done or was never made draws the choice card", async () => {
    const running = mount({ [CREATE]: createRead({ request: req({ phase: "working", step: "create" }) }) });
    await flush();
    expect(states(running.host)).toEqual(["done", "done", "active", "pending"]);
    expect(byId(running.host, "ob-twin-make")).toBeUndefined();
    expect(text(byId(running.host, "ob-twin-account"))).toBe("Running on build-box-1, signed in to GitHub as acme.");
    expect(allById(running.host, "ob-twin-step").map((r) => text(r))).toEqual(["Check the GitHub sign-inDone", "Copy your public codeDone", "Create the private repoWorking", "Put your code in itWaiting"]);
    const failed = mount({ [CREATE]: createRead({ request: req({ phase: "failed", step: "clone", failure_code: "head_moved" }) }) });
    await flush();
    expect(text(byId(failed.host, "ob-twin-failure"))).toContain("changed while it was being copied");
    for (const request of [null, req({ phase: "done", step: "done", twin_id: TWIN })]) {
      const m = mount({ [CREATE]: createRead({ request }) });
      await flush();
      expect(byId(m.host, "ob-twin-make")).toBeTruthy();
    }
  });

  it("a create that goes on for ever says it is still waiting and offers Check again; the loop stops asking, and Check again starts it again", async () => {
    const m = mount({ [CREATE]: seq(createRead(), createRead({ request: req({ phase: "waiting" }) })), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } }, { wait: () => Promise.resolve() });
    await flush();
    click(byId(m.host, "ob-twin-make"));
    await flush();
    click(byId(m.host, "ob-twin-create"));
    for (let i = 0; i < 30; i++) await flush();
    expect(byId(m.host, "ob-twin-check")).toBeTruthy();
    const reads = m.call.log.length;
    await flush(); await flush();
    expect(m.call.log.length).toBe(reads);
    click(byId(m.host, "ob-twin-check"));
    await flush();
    expect(m.call.log.length).toBeGreaterThan(reads);
  });

  it("destroy ends the loop: no read is made after it, even when a wait is still pending", async () => {
    let release;
    const m = mount({ [CREATE]: seq(createRead(), createRead({ request: req({ phase: "waiting" }) })), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } }, { wait: () => new Promise((r) => { release = r; }) });
    await flush();
    click(byId(m.host, "ob-twin-make"));
    await flush();
    click(byId(m.host, "ob-twin-create"));
    await flush(); await flush();
    const reads = m.call.log.length;
    m.offer.destroy();
    release();
    await flush(); await flush();
    expect(m.call.log.length).toBe(reads);
    expect(m.host.kids).toEqual([]);
  });

  it("nothing is ever sent to the retired OAuth route or to GitHub's authorize page", async () => {
    const m = mount({ [CREATE]: seq(createRead(), createRead({ request: req({ phase: "failed", step: "create", failure_code: "create_failed" }) })), [`POST /api/v1/repos/${PUB}/twin-create`]: { request_id: REQID, job_id: JOBID } });
    await make(m);
    click(byId(m.host, "ob-twin-retry"));
    await flush();
    click(byId(m.host, "ob-twin-create"));
    await flush();
    expect(m.call.log.filter((l) => l[1] === `/api/v1/repos/${PUB}/twin` && l[0] !== "GET")).toEqual([]);
    expect(assigned).toEqual([]);
  });
});

describe("the twin create's words and view-model", () => {
  it("readTwinCreate keeps what fits and drops the rest: a request outside the closed phases, steps and codes is no request, a machine with a bad id or account is dropped, and ids are lowercased", () => {
    const got = readTwinCreate(createRead({ machines: [machine({ runner_id: M1.toUpperCase() }), machine({ runner_id: "nope" }), machine({ runner_id: M2, github_login: "bad login" }), machine({ runner_id: M3, fits: "x" }), machine({ runner_id: M3, name: "" }), null, 4] }));
    expect(got.machines.map((m) => m.runner_id)).toEqual([M1]);
    for (const bad of [{ phase: "queued" }, { step: "unzip" }, { failure_code: "SERVER_CODE" }, { target: { owner: "a/b", name: "x" } }, { target: { owner: "acme", name: "../x" } }, { github_account: { login: "bad login", id: 1 } }, { machine: null }]) {
      expect(readTwinCreate(createRead({ request: { ...req({}), ...bad } })).request, JSON.stringify(bad)).toBeNull();
    }
    for (const bad of [null, {}, { owner: "acme" }, { owner: "a/b", machines: [] }, { owner: "acme", machines: "x" }, "x"]) expect(readTwinCreate(bad)).toBeNull();
    expect(readTwinCreate(createRead({ request: req({ private_full_name: "../x" }) })).request.full).toBeNull();
  });

  it("the default machine is the most recently heard one signed in as the owner; one that can only create under the owner is never chosen for the person", () => {
    const m = (id, last, fits = "login") => ({ runner_id: id, name: id, github_login: "acme", fits, last_seen_at: last });
    expect(defaultTwinMachine([m("a", "2026-12-12T08:00:00Z"), m("b", "2026-12-12T10:00:00Z"), m("c", "2026-12-12T09:00:00Z")]).runner_id).toBe("b");
    expect(defaultTwinMachine([m("a", "2026-12-12T08:00:00Z"), m("n", "2026-12-12T11:00:00Z", "org")]).runner_id).toBe("a");
    expect(defaultTwinMachine([m("n", "2026-12-12T11:00:00Z", "org")])).toBeNull();
    expect(defaultTwinMachine([])).toBeNull();
    expect(twinCreateTarget(null, "acme", "x")).toBe("Choose a machine to make acme/x.");
  });
});

describe("the Repos twin controller", () => {
  const make = (routes, over = {}) => {
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item() }, [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), ...routes });
    return { call, ctl: createTwinController({ call, repoId: PRIV, ...over }) };
  };

  it("twins off (503) or none leaves the card off, and no paths are read", async () => {
    for (const e of [fail(503, "not_configured"), { twin: null }]) {
      const { ctl, call } = make({ [`GET /api/v1/repos/${PRIV}/twin`]: e });
      await ctl.load();
      expect(ctl.state.phase).toBe("off");
      expect(call.log.some((l) => l[1].includes("/paths"))).toBe(false);
    }
  });

  it("an owner or admin reads the private paths; a member reads none and makes no request for them", async () => {
    const admin = make({});
    await admin.ctl.load();
    expect(admin.ctl.state).toMatchObject({ phase: "ready", pathsState: "ok", paths: { overlay: ["internal/**", "notes/**"], install: ["tools/x.sh"], revision: "r1", identifier: ".autonomous-team/ids.txt" } });
    const member = make({}, { canChange: () => false });
    await member.ctl.load();
    expect(member.ctl.state.pathsState).toBe("member");
    expect(member.call.log.some((l) => l[1].includes("/paths"))).toBe(false);
    const denied = make({ [`GET /api/v1/twins/${TWIN}/paths`]: fail(403, "forbidden") });
    await denied.ctl.load();
    expect(denied.ctl.state.pathsState).toBe("member");
  });

  it("pause and resume are POSTs and the answer is the twin as it is; Stop publishing and Cancel are the one DELETE and end the card", async () => {
    const { ctl, call } = make({ [`POST /api/v1/twins/${TWIN}/pause`]: item({ state: "paused" }), [`POST /api/v1/twins/${TWIN}/resume`]: item(), [`DELETE /api/v1/twins/${TWIN}`]: item({ state: "removed" }) });
    await ctl.load();
    expect(await ctl.act("pause")).toBe(true);
    expect(ctl.state.row.state).toBe("paused");
    expect(await ctl.act("resume")).toBe(true);
    expect(ctl.state.row.state).toBe("ready");
    expect(await ctl.act("cancel")).toBe(true);
    expect(ctl.state).toMatchObject({ phase: "off", row: null });
    expect(call.log.filter((l) => l[0] !== "GET").map((l) => l[0] + " " + l[1])).toEqual([`POST /api/v1/twins/${TWIN}/pause`, `POST /api/v1/twins/${TWIN}/resume`, `DELETE /api/v1/twins/${TWIN}`]);
  });

  it("a state the twin has moved on from is a fixed sentence and a re-read, never the server's words", async () => {
    let state = "ready";
    const { ctl } = make({ [`GET /api/v1/repos/${PRIV}/twin`]: () => ({ twin: item({ state }) }), [`POST /api/v1/twins/${TWIN}/pause`]: () => { state = "conflict"; return Promise.reject(fail(409, "twin_state")); } });
    await ctl.load();
    expect(await ctl.act("pause")).toBe(false);
    expect(ctl.state.error).toBe(twinRefusal({ code: "twin_state" }));
    expect(ctl.state.row.state).toBe("conflict");
  });

  it("narrowing the private set asks first and sends nothing; the same save again sends it with the revision it read", async () => {
    const { ctl, call } = make({ [`PUT /api/v1/twins/${TWIN}/paths`]: PATHS({ revision: "r2", overlay_globs: ["notes/**"] }) });
    await ctl.load();
    expect(await ctl.savePaths("notes/**", "")).toBe(false);
    expect(ctl.state.warn).toBe(narrowWarning(["internal/**"]));
    expect(call.log.some((l) => l[0] === "PUT")).toBe(false);
    expect(await ctl.savePaths("notes/**", "")).toBe(true);
    expect(call.log.filter((l) => l[0] === "PUT")).toEqual([["PUT", `/api/v1/twins/${TWIN}/paths`, { revision: "r1", overlay_globs: ["notes/**"], binary_globs: [] }]]);
    expect(ctl.state).toMatchObject({ warn: "", notice: "Saved." });
  });

  it("widening the set sends at once with no warning; a changed warning (another narrowing) asks again", async () => {
    const { ctl, call } = make({ [`PUT /api/v1/twins/${TWIN}/paths`]: PATHS() });
    await ctl.load();
    expect(await ctl.savePaths("internal/**\nnotes/**\nextra/**", "assets/*.png")).toBe(true);
    expect(call.log.filter((l) => l[0] === "PUT")[0][2]).toEqual({ revision: "r1", overlay_globs: ["internal/**", "notes/**", "extra/**"], binary_globs: ["assets/*.png"] });
    expect(await ctl.savePaths("notes/**", "")).toBe(false);
    expect(await ctl.savePaths("", "")).toBe(false); // two removed now: the warning is another one
    expect(call.log.filter((l) => l[0] === "PUT").length).toBe(1);
  });

  it("a stale revision re-reads the paths and says so; an unallowed path is a fixed sentence", async () => {
    let n = 0;
    const { ctl } = make({ [`GET /api/v1/twins/${TWIN}/paths`]: () => PATHS({ revision: "r" + ++n }), [`PUT /api/v1/twins/${TWIN}/paths`]: fail(409, "twin_paths_changed") });
    await ctl.load();
    expect(await ctl.savePaths("internal/**\nnotes/**\nz", "")).toBe(false);
    expect(ctl.state.error).toBe(twinRefusal({ code: "twin_paths_changed" }));
    expect(ctl.state.paths.revision).toBe("r2");
    const bad = make({ [`PUT /api/v1/twins/${TWIN}/paths`]: fail(422, "invalid_role_settings_input") });
    await bad.ctl.load();
    await bad.ctl.savePaths("internal/**\nnotes/**\n/abs", "");
    expect(bad.ctl.state.error).toBe("One of those paths isn't allowed, or a rule file would no longer be private.");
  });
});

describe("the Repos twin card", () => {
  const REPOS = [{ id: PUB, full_name: "acme/site" }, { id: PRIV, full_name: "acme/site-private" }];
  const mount = async (routes, over = {}) => {
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item() }, [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), ...routes });
    const env = { repoId: PRIV, call, getRepo: (id) => REPOS.find((r) => r.id === id), canChange: () => true, removeRepo: vi.fn(), onChanged: vi.fn(), announce: vi.fn(), focusFallback: vi.fn(), doc: focusDoc, ...over };
    const card = createTwinCard(env);
    await card.load();
    return { card, call, env, el: card.el };
  };

  it("is empty with twins off or no twin", async () => {
    for (const e of [fail(503, "not_configured"), { twin: null }]) expect((await mount({ [`GET /api/v1/repos/${PRIV}/twin`]: e })).el.kids).toEqual([]);
  });

  it("names the public repo it publishes to, says the cost and shows an open publish pull request", async () => {
    const { el } = await mount({ [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item({ publish_pr: 7, sync_pr: 9 }) } });
    expect(text(byId(el, "repos-twin-publishes"))).toBe("Publishes to acme/site");
    expect(allById(el, "repos-twin-line").map(text)).toEqual(expect.arrayContaining(["Publish PR #7 is open and public now: merging puts its files on main", "acme/site has new changes: bringing them in (PR #9 on the private repo)"]));
    expect(text(byId(el, "repos-twin-cost"))).toBe(TWIN_COST);
    expect(text(el)).not.toMatch(/\b(null|undefined|NaN)\b/);
  });

  it("the public repo's own card says where the work runs, with no editor and no removal", async () => {
    const { el } = await mount({ [`GET /api/v1/repos/${PUB}/twin`]: { twin: item() } }, { repoId: PUB });
    expect(text(byId(el, "repos-twin-runs-in"))).toContain("site-private");
    expect(byId(el, "repos-twin-overlay")).toBeUndefined();
    expect(byId(el, "repos-twin-remove")).toBeUndefined();
  });

  it("a member reads the card without the Private paths editor, and the buttons are not drawn", async () => {
    const { el, call } = await mount({}, { canChange: () => false });
    expect(text(byId(el, "repos-twin-paths-member"))).toBe(MEMBER_TEXT);
    expect(byId(el, "repos-twin-overlay")).toBeUndefined();
    expect(byId(el, "repos-twin-pause")).toBeUndefined();
    expect(call.log.some((l) => l[1].includes("/paths"))).toBe(false);
  });

  it("Pause opens a sheet that says what stays on GitHub; nothing is sent until its button, which sends one POST and announces it", async () => {
    const { el, call, env } = await mount({ [`POST /api/v1/twins/${TWIN}/pause`]: item({ state: "paused" }) });
    click(byId(el, "repos-twin-pause"));
    expect(call.log.some((l) => l[0] === "POST")).toBe(false);
    const sheet = byId(bodyEl, "repos-twin-sheet");
    expect(sheet.open).toBe(true);
    expect(text(sheet)).toContain(TWIN_SHEETS.pause.lines[1]);
    expect(text(sheet)).toContain("Everything already on GitHub stays");
    click(byId(bodyEl, "repos-twin-sheet-confirm"));
    await flush();
    expect(call.log.filter((l) => l[0] === "POST").map((l) => l[1])).toEqual([`/api/v1/twins/${TWIN}/pause`]);
    expect(sheet.removed).toBe(true);
    expect(env.announce).toHaveBeenCalledWith("Paused.");
    expect(text(byId(el, "repos-twin-line"))).toContain("Paused.");
    expect(byId(el, "repos-twin-resume")).toBeTruthy();
    expect(document.activeElement).toBe(byId(el, "repos-twin-resume")); // the Pause button is gone: focus is on Resume, not the body
  });

  it("Resume puts focus back on Pause, and a press while a request is in flight is ignored (aria-disabled, never native disabled)", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { el, call } = await mount({
      [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item({ state: "paused" }) },
      [`POST /api/v1/twins/${TWIN}/resume`]: () => gate.then(() => item()),
    });
    click(byId(el, "repos-twin-resume"));
    expect(byId(el, "repos-twin-resume").getAttribute("aria-disabled")).toBe("true");
    expect(byId(el, "repos-twin-resume").disabled).toBe(false);
    expect(byId(el, "repos-twin-overlay").getAttribute("aria-disabled")).toBe("true");
    expect(byId(el, "repos-twin-overlay").disabled).toBe(false);
    expect(document.activeElement).toBe(byId(el, "repos-twin-resume"));
    byId(el, "repos-twin-resume").on.click("EVENT");
    byId(el, "repos-twin-paths-save").on.click("EVENT");
    release();
    await flush();
    expect(call.log.filter((l) => l[0] === "POST").length).toBe(1);
    expect(call.log.some((l) => l[0] === "PUT")).toBe(false);
    expect(document.activeElement).toBe(byId(el, "repos-twin-pause"));
    expect(byId(el, "repos-twin-pause").getAttribute("aria-disabled")).toBe("false");
  });

  it("Cancel on the sheet sends nothing; Stop publishing says the private repo stays on GitHub and sends one DELETE", async () => {
    const { el, call, env } = await mount({ [`DELETE /api/v1/twins/${TWIN}`]: item({ state: "removed" }) });
    click(byId(el, "repos-twin-stop"));
    expect(text(byId(bodyEl, "repos-twin-sheet"))).toContain("The private repo stays on GitHub");
    click(byId(bodyEl, "repos-twin-sheet-cancel"));
    expect(call.log.some((l) => l[0] === "DELETE")).toBe(false);
    expect(document.activeElement).toBe(byId(el, "repos-twin-stop")); // the card was rebuilt, and focus is on the new button that opened the sheet
    click(byId(el, "repos-twin-stop"));
    click(byId(bodyEl, "repos-twin-sheet-confirm"));
    await flush();
    expect(call.log.filter((l) => l[0] === "DELETE").length).toBe(1);
    expect(el.kids).toEqual([]);
    expect(env.focusFallback).toHaveBeenCalled(); // the card is gone: focus goes to the page's heading, not the body
  });

  it("Escape on the sheet, and a refused Pause, leave focus on the opener", async () => {
    const { el, env } = await mount({ [`POST /api/v1/twins/${TWIN}/pause`]: fail(409, "twin_state"), [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item() } });
    click(byId(el, "repos-twin-pause"));
    byId(bodyEl, "repos-twin-sheet").on.cancel({ preventDefault() {} });
    expect(document.activeElement).toBe(byId(el, "repos-twin-pause"));
    click(byId(el, "repos-twin-pause"));
    click(byId(bodyEl, "repos-twin-sheet-confirm"));
    await flush();
    expect(document.activeElement).toBe(byId(el, "repos-twin-pause"));
    expect(env.focusFallback).not.toHaveBeenCalled();
  });

  it("focus the person has moved on to is left alone", async () => {
    const other = new FakeEl("input");
    const { el } = await mount({ [`POST /api/v1/twins/${TWIN}/pause`]: item({ state: "paused" }) });
    click(byId(el, "repos-twin-pause"));
    click(byId(bodyEl, "repos-twin-sheet-confirm"));
    other.focus();
    await flush();
    expect(document.activeElement).toBe(other);
  });

  it("a long install list shows its first 50 paths and says how many more, not thousands of items", async () => {
    const install = Array.from({ length: 5000 }, (_, i) => "tools/f" + i + ".sh");
    const { el } = await mount({ [`GET /api/v1/twins/${TWIN}/paths`]: PATHS({ install_paths: install }) });
    const items = findAll(byId(el, "repos-twin-fixed"), (e) => e.tag === "li");
    expect(items.length).toBeLessThan(60);
    expect(text(byId(el, "repos-twin-fixed-more"))).toBe("and " + (5000 - 50) + " more");
    expect(text(byId(el, "repos-twin-fixed")).includes("tools/f49.sh")).toBe(true);
    expect(text(byId(el, "repos-twin-fixed")).includes("tools/f50.sh")).toBe(false);
    expect(text(el)).toContain("Always private (" + (1 + 1 + 5000) + ")");
  });

  it("shows the two rule file paths as read-only text, and says when none is set", async () => {
    const none = await mount({ [`GET /api/v1/twins/${TWIN}/paths`]: PATHS({ identifier_rules_path: null }) });
    expect(text(byId(none.el, "repos-twin-paths-rules"))).toContain("Name rules file: none set. Plan rules file: none set.");
    expect(text(byId(none.el, "repos-twin-paths-names-warn"))).toContain("Other private names are not checked");
    expect(text(byId(none.el, "repos-twin-paths-plan-warn"))).toContain("Plan figures are not checked");
    expect(text(byId(none.el, "repos-twin-paths-names-checked"))).toContain("own name");
    const set = await mount({ [`GET /api/v1/twins/${TWIN}/paths`]: PATHS({ identifier_rules_path: ".autonomous-team/ids.txt", plan_data_rules_path: ".autonomous-team/plan.json" }) });
    expect(text(byId(set.el, "repos-twin-paths-rules"))).toContain("Name rules file: .autonomous-team/ids.txt. Plan rules file: .autonomous-team/plan.json.");
    expect(set.el.querySelector('[data-testid="repos-twin-paths-names-warn"]')).toBeNull();
    expect(set.el.querySelector('[data-testid="repos-twin-paths-plan-warn"]')).toBeNull();
  });

  it("Remove everything opens the repo's own removal sheet for the private repo, and the twin ends after that removal was sent, once", async () => {
    const { el, card, env, call } = await mount({ [`DELETE /api/v1/twins/${TWIN}`]: item({ state: "removed" }) });
    expect(text(byId(el, "repos-twin-remove"))).toBe(REMOVE_EVERYTHING);
    click(byId(el, "repos-twin-remove"));
    expect(env.removeRepo).toHaveBeenCalledTimes(1);
    expect(env.removeRepo.mock.calls[0][0]).toBe(REPOS[1]);
    await card.stopAfterRemoval();
    await card.stopAfterRemoval();
    expect(call.log.filter((l) => l[0] === "DELETE").length).toBe(1);
    expect(env.onChanged).toHaveBeenCalled();
  });

  it("the Private paths editor shows the person's lists and the read-only ones; narrowing warns on the first Save and sends on the second", async () => {
    const { el, call } = await mount({ [`PUT /api/v1/twins/${TWIN}/paths`]: PATHS({ revision: "r2", overlay_globs: ["notes/**"] }) });
    expect(byId(el, "repos-twin-overlay").value).toBe("internal/**\nnotes/**");
    const fixed = text(byId(el, "repos-twin-fixed"));
    for (const p of [".env", "tools/x.sh", ".autonomous-team/ids.txt"]) expect(fixed).toContain(p);
    byId(el, "repos-twin-overlay").value = "notes/**";
    click(byId(el, "repos-twin-paths-save"));
    await flush();
    expect(text(byId(el, "repos-twin-paths-warn"))).toContain("Removing 1 path");
    expect(call.log.some((l) => l[0] === "PUT")).toBe(false);
    expect(byId(el, "repos-twin-overlay").value).toBe("notes/**"); // what was typed is still there after the warning
    click(byId(el, "repos-twin-paths-save"));
    await flush();
    expect(call.log.filter((l) => l[0] === "PUT")[0][2]).toEqual({ revision: "r1", overlay_globs: ["notes/**"], binary_globs: [] });
  });

  it("editing the list takes the stale warning and its 'Save and publish those files' label away at once, leaving the box being typed in", async () => {
    const { el } = await mount({});
    const box = byId(el, "repos-twin-overlay");
    box.value = "notes/**";
    click(byId(el, "repos-twin-paths-save"));
    await flush();
    expect(byId(el, "repos-twin-paths-warn")).toBeTruthy();
    expect(text(byId(el, "repos-twin-paths-save"))).toBe("Save and publish those files");
    const typing = byId(el, "repos-twin-overlay");
    typing.value = "internal/**\nnotes/**";
    typing.on.input();
    expect(byId(el, "repos-twin-paths-warn")).toBeUndefined();
    expect(text(byId(el, "repos-twin-paths-save"))).toBe("Save");
    expect(byId(el, "repos-twin-overlay")).toBe(typing);
  });

  it("a re-read of the repo list never paints over text the person is typing", async () => {
    const { el, card } = await mount({});
    byId(el, "repos-twin-overlay").value = "typed/**";
    const box = byId(el, "repos-twin-overlay");
    card.repaint();
    expect(byId(el, "repos-twin-overlay")).toBe(box);
    box.value = "internal/**\nnotes/**";
    card.repaint();
    expect(byId(el, "repos-twin-overlay")).not.toBe(box);
  });
});

// ── Ruling 111 / 119.6 / 119.7, FU-319, FU-319b and FU-297: Merge, Check again, the counts, the refused twin and the note, and the plan choice after a reload ──
describe("the twin's counts, refusal and note (words)", () => {
  const lines = (over, pub = "acme/site") => twinDetail(item(over), "acme", pub).twin.lines;
  const ids = (over) => twinDetail(item(over), "acme", "acme/site").twin.actions.map((a) => a.id);

  it("the counts are merged_count and new_changes_count, singular at one, and null says 'not checked yet' instead of showing zero", () => {
    expect(lines({ merged_count: 3, new_changes_count: 2 })).toEqual(expect.arrayContaining(["Waiting to publish: 3 merged changes", "acme/site has 2 new changes"]));
    expect(lines({ merged_count: 1, new_changes_count: 1 })).toEqual(expect.arrayContaining(["Waiting to publish: 1 merged change", "acme/site has 1 new change"]));
    expect(lines({ merged_count: 0, new_changes_count: 0 })).toEqual(expect.arrayContaining(["Waiting to publish: 0 merged changes", "acme/site has 0 new changes"]));
    expect(lines({})).toEqual(expect.arrayContaining(["Waiting to publish: not checked yet", "New changes on acme/site: not checked yet"]));
    for (const bad of [-1, 1.5, "3", NaN]) expect(lines({ merged_count: bad, new_changes_count: bad }).join("|")).toMatch(/not checked yet.*not checked yet/);
    expect(lines({ merged_count: 3 }).join("|")).not.toMatch(/\b(null|undefined|NaN)\b/);
  });

  it("an open sync pull request carries the count in its sentence; an open publish pull request replaces the waiting line", () => {
    expect(lines({ sync_pr: 9, new_changes_count: 2 })).toContain("acme/site has 2 new changes: bringing them in (PR #9 on the private repo)");
    expect(lines({ publish_pr: 7, merged_count: 3 })).toContain("Publish PR #7 is open and public now: merging puts its files on main");
    expect(lines({ publish_pr: 7, merged_count: 3 }).join("|")).not.toContain("Waiting to publish");
  });

  it("only a twin that has been copied and is not stopped has counts, and readTwin keeps them only when they are counts", () => {
    for (const state of ["creating", "not_connected", "seeding", "failed", "refused", "removed"]) expect(lines({ state, merged_count: 3 }).join("|"), state).not.toMatch(/Waiting to publish|new change/);
    expect(readTwin({ twin: item({ merged_count: 3, new_changes_count: 0 }) })).toMatchObject({ merged_count: 3, new_changes_count: 0 });
    expect(readTwin({ twin: item({ merged_count: -2, new_changes_count: "x" }) })).toMatchObject({ merged_count: null, new_changes_count: null });
  });

  it("Merge is offered with an open publish pull request in a ready, paused or conflicting twin; the sync pull request has none; Check again is for ready and conflict only", () => {
    for (const state of ["ready", "paused", "conflict"]) expect(ids({ state, publish_pr: 7 }), state).toContain("merge");
    expect(twinDetail(item({ publish_pr: 7 }), "acme").twin.actions.find((a) => a.id === "merge").label).toBe("Merge publish PR #7");
    expect(ids({ publish_pr: null })).not.toContain("merge");
    expect(ids({ sync_pr: 9, publish_pr: null })).not.toContain("merge");
    for (const state of ["creating", "not_connected", "seeding", "refused", "failed", "removed"]) expect(ids({ state, publish_pr: 7 }), state).not.toContain("merge");
    for (const state of ["ready", "conflict"]) expect(ids({ state }), state).toContain("check");
    for (const state of ["paused", "creating", "not_connected", "seeding", "refused", "failed", "removed"]) expect(ids({ state }), state).not.toContain("check");
  });

  it("a twin refused because its private repo is public says how to come back (private again, then Pause and Resume); another refusal keeps its own sentence", () => {
    expect(TWIN_NOT_PRIVATE).toMatch(/private again/);
    expect(TWIN_NOT_PRIVATE).toMatch(/Pause and Resume/);
    expect(lines({ state: "refused", failure_code: "twin_not_private" })[0]).toBe(TWIN_NOT_PRIVATE);
    expect(lines({ state: "refused", failure_code: null })[0]).toMatch(/held back/);
    expect(lines({ state: "ready", failure_code: "twin_not_private" })[0]).not.toBe(TWIN_NOT_PRIVATE);
    expect(readTwin({ twin: item({ state: "refused", failure_code: "twin_not_private" }) }).failure_code).toBe("twin_not_private");
    expect(readTwin({ twin: item({ state: "failed", failure_code: "something_internal" }) }).failure_code).toBeNull();
    expect(twinRefusal(fail(409, "twin_not_private"))).toBe(TWIN_NOT_PRIVATE);
  });

  it("a public repo that turned private adds one note line and keeps the twin working; no other note word shows", () => {
    expect(lines({ note: "public_repo_private" }).filter((l) => /public repo is private now/.test(l))).toHaveLength(1);
    expect(lines({ note: null }).join("|")).not.toMatch(/is private now/);
    expect(readTwin({ twin: item({ note: "public_repo_private" }) }).note).toBe("public_repo_private");
    expect(readTwin({ twin: item({ note: "anything else" }) }).note).toBeNull();
    expect(lines({ state: "removed", note: "public_repo_private" }).join("|")).not.toMatch(/is private now/);
  });

  it("the merge refusals are fixed sentences by code, each its own", () => {
    for (const code of ["twin_no_pr", "twin_pr_changed", "twin_pr_blocked"]) expect(twinRefusal(fail(409, code)), code).not.toMatch(/server text|undefined|null|_/);
    expect(twinRefusal(fail(409, "twin_no_pr"))).toMatch(/isn't open any more/);
    expect(twinRefusal(fail(409, "twin_pr_changed"))).toMatch(/closed or changed on GitHub/);
    expect(twinRefusal(fail(409, "twin_pr_blocked"))).toMatch(/GitHub will not merge this yet/);
  });
});

describe("Merge and Check again on the Repos twin card", () => {
  const REPOS = [{ id: PUB, full_name: "acme/site" }, { id: PRIV, full_name: "acme/site-private" }];
  const mount = async (twin, routes, over = {}) => {
    const cur = { row: twin };
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: () => ({ twin: cur.row }), [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), ...routes });
    const env = { repoId: PRIV, call, getRepo: (id) => REPOS.find((r) => r.id === id), canChange: () => true, removeRepo: vi.fn(), onChanged: vi.fn(), announce: vi.fn(), focusFallback: vi.fn(), doc: focusDoc, ...over };
    const card = createTwinCard(env);
    await card.load();
    return { card, call, env, el: card.el, cur };
  };
  const posts = (call) => call.log.filter((l) => l[0] !== "GET");
  const twinReads = (call) => call.log.filter((l) => l[0] === "GET" && l[1].endsWith("/twin")).length;

  it("Merge is on the publish line only: one POST with pr 'publish', then the twin is read again and the line follows", async () => {
    const { el, call, env, cur } = await mount(item({ publish_pr: 7, merged_count: 3 }), { [`POST /api/v1/twins/${TWIN}/merge`]: { merged: true, already: false, pr: 7 } });
    expect(text(byId(el, "repos-twin-merge"))).toBe("Merge publish PR #7");
    expect(allById(el, "repos-twin-merge")).toHaveLength(1);
    cur.row = item({ publish_pr: null, merged_count: 0 });
    click(byId(el, "repos-twin-merge"));
    await flush();
    expect(posts(call)).toEqual([["POST", `/api/v1/twins/${TWIN}/merge`, { pr: "publish" }]]);
    expect(env.announce).toHaveBeenCalledWith("Merged.");
    expect(env.onChanged).toHaveBeenCalledTimes(1);
    expect(byId(el, "repos-twin-merge")).toBeUndefined();
    expect(allById(el, "repos-twin-line").map(text)).toContain("Waiting to publish: 0 merged changes");
  });

  it("there is no Merge for an open sync pull request alone (the engine merges that one), and a member sees neither button", async () => {
    const sync = await mount(item({ sync_pr: 9, new_changes_count: 1 }), {});
    expect(byId(sync.el, "repos-twin-merge")).toBeUndefined();
    expect(allById(sync.el, "repos-twin-line").map(text)).toContain("acme/site has 1 new change: bringing them in (PR #9 on the private repo)");
    const member = await mount(item({ publish_pr: 7 }), {}, { canChange: () => false });
    expect(byId(member.el, "repos-twin-merge")).toBeUndefined();
    expect(byId(member.el, "repos-twin-check")).toBeUndefined();
  });

  it("each 409 of the merge route is its own fixed sentence, shown on the card, with the twin read again", async () => {
    for (const code of ["twin_pr_changed", "twin_pr_blocked", "twin_no_pr"]) {
      const m = await mount(item({ publish_pr: 7 }), { [`POST /api/v1/twins/${TWIN}/merge`]: fail(409, code) });
      const reads = twinReads(m.call);
      click(byId(m.el, "repos-twin-merge"));
      await flush();
      expect(text(byId(m.el, "repos-twin-error")), code).toBe(twinRefusal({ code }));
      expect(twinReads(m.call), code).toBe(reads + 1);
      expect(m.env.announce).not.toHaveBeenCalledWith("Merged.");
      expect(m.env.onChanged).not.toHaveBeenCalled();
    }
  });

  it("a check that fails or still runs is named; a head with no checks is asked about, and only the next click on the same pull request confirms", async () => {
    const refusals = { failed: Object.assign(fail(409, "twin_checks_failed"), { check: "lint" }), running: Object.assign(fail(409, "twin_checks_pending"), { check: "build" }), none: fail(409, "twin_no_checks") };
    let answer = refusals.failed;
    const m = await mount(item({ publish_pr: 7 }), { [`POST /api/v1/twins/${TWIN}/merge`]: () => { if (answer) throw answer; return { merged: true, already: false, pr: 8 }; } });
    const press = async () => { click(byId(m.el, "repos-twin-merge")); await flush(); };
    await press();
    expect(text(byId(m.el, "repos-twin-error"))).toBe("The check “lint” is failing on the pull request. Nothing was merged. Fix it on GitHub, then try again.");
    answer = refusals.running;
    await press();
    expect(text(byId(m.el, "repos-twin-error"))).toContain("The check “build” is still running.");
    answer = refusals.none;
    await press();
    expect(text(byId(m.el, "repos-twin-error"))).toBe("This repo ran no checks on the pull request. Press Merge again to merge it without checks.");
    // Another pull request was never asked about.
    m.cur.row = item({ publish_pr: 8 });
    answer = refusals.failed;
    await press();
    answer = refusals.none;
    await press();
    answer = null;
    await press();
    expect(posts(m.call).map((p) => p[2])).toEqual([{ pr: "publish" }, { pr: "publish" }, { pr: "publish" }, { pr: "publish", confirm_no_checks: true }, { pr: "publish" }, { pr: "publish", confirm_no_checks: true }]);
  });

  it("Check again is one POST with no body, answers with the twin as it reads now, and says the counts follow", async () => {
    const m = await mount(item({ merged_count: null }), { [`POST /api/v1/twins/${TWIN}/check`]: item({ merged_count: 2, new_changes_count: 0 }) });
    expect(allById(m.el, "repos-twin-line").map(text)).toContain("Waiting to publish: not checked yet");
    click(byId(m.el, "repos-twin-check"));
    await flush();
    expect(posts(m.call)).toEqual([["POST", `/api/v1/twins/${TWIN}/check`, undefined]]);
    expect(m.env.announce).toHaveBeenCalledWith("Checking again. The counts follow within a minute or two.");
    expect(allById(m.el, "repos-twin-line").map(text)).toContain("Waiting to publish: 2 merged changes");
  });

  it("Check again is drawn for a ready or conflicting twin only, and a twin that moved on is a sentence and a re-read", async () => {
    for (const state of ["paused", "refused", "failed"]) expect(byId((await mount(item({ state }), {})).el, "repos-twin-check"), state).toBeUndefined();
    expect(byId((await mount(item({ state: "conflict" }), {})).el, "repos-twin-check")).toBeTruthy();
    const m = await mount(item(), { [`POST /api/v1/twins/${TWIN}/check`]: fail(409, "twin_state") });
    m.cur.row = item({ state: "refused" });
    click(byId(m.el, "repos-twin-check"));
    await flush();
    expect(text(byId(m.el, "repos-twin-error"))).toBe(twinRefusal({ code: "twin_state" }));
    expect(byId(m.el, "repos-twin-check")).toBeUndefined();
  });

  it("a refused twin shows the way back, and Pause is there to start it", async () => {
    const m = await mount(item({ state: "refused", failure_code: "twin_not_private" }), {});
    expect(text(allById(m.el, "repos-twin-line")[0])).toBe(TWIN_NOT_PRIVATE);
    expect(byId(m.el, "repos-twin-pause")).toBeTruthy();
    expect(byId(m.el, "repos-twin-merge")).toBeUndefined();
  });

  it("the public repo's note is one line of the card", async () => {
    const m = await mount(item({ note: "public_repo_private" }), {});
    expect(allById(m.el, "repos-twin-line").map(text).filter((t) => /public repo is private now/.test(t))).toHaveLength(1);
  });
});

describe("the twin's plan choice survives a reload (FU-297)", () => {
  const SETUP_ROW = { id: SETUP, repo_id: PRIV };
  const mountChoice = async (state) => {
    const host = new FakeEl("div");
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item({ state }) }, [`POST /api/v1/twins/${TWIN}/adopt-plan`]: { adopted: true, draft_id: "d", reason: null } });
    mountTwinPlanChoice(host, { setup: SETUP_ROW, call, announce: vi.fn() });
    await flush();
    return { host, call };
  };

  it("with no placing click at all, the setup's own repository is read and its plan choice is drawn; the call carries the setup's id", async () => {
    const { host, call } = await mountChoice("ready");
    expect(call.log[0]).toEqual(["GET", `/api/v1/repos/${PRIV}/twin`, undefined]);
    expect(text(byId(host, "ob-twin-adopt"))).toBe("Use my approved plan");
    click(byId(host, "ob-twin-adopt"));
    await flush();
    expect(call.log.filter((l) => l[0] === "POST")).toEqual([["POST", `/api/v1/twins/${TWIN}/adopt-plan`, { setup_id: SETUP }]]);
  });

  it("a repo with no twin (or twins off) draws nothing, and a twin that is not ready offers no plan", async () => {
    for (const answer of [{ twin: null }, fail(503, "not_configured")]) {
      const host = new FakeEl("div");
      mountTwinPlanChoice(host, { setup: SETUP_ROW, call: fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: answer }), announce: vi.fn() });
      await flush();
      expect(host.kids).toEqual([]);
    }
    expect(byId((await mountChoice("seeding")).host, "ob-twin-adopt")).toBeUndefined();
  });
});

// ── Ruling 124 (ON-27f): "Issues on the public repo" and Bring into private repo ──
describe("the twin card's public issues and Bring into private repo", () => {
  const REPOS = [{ id: PUB, full_name: "acme/site" }, { id: PRIV, full_name: "acme/site-private" }];
  const ISSUES = (over = {}) => ({ issues: [{ number: 12, title: "<b>Crash</b> on start", author: "stranger", brought_issue: null }, { number: 9, title: "Old one", author: "ann", brought_issue: 4 }], can_bring: true, ...over });
  const url = `/api/v1/twins/${TWIN}/issues`;
  const mount = async (routes, over = {}, row = item()) => {
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: () => ({ twin: row }), [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), [`GET ${url}`]: ISSUES(), ...routes });
    const env = { repoId: PRIV, call, getRepo: (id) => REPOS.find((r) => r.id === id), canChange: () => true, removeRepo: vi.fn(), onChanged: vi.fn(), announce: vi.fn(), focusFallback: vi.fn(), doc: focusDoc, ...over };
    const card = createTwinCard(env);
    await card.load();
    return { card, call, env, el: card.el };
  };
  const posts = (call) => call.log.filter((l) => l[0] === "POST");

  it("lists the open issues as text (a title is never markup); the button shows only with can_bring, and a brought one says 'Brought as #N'", async () => {
    const { el } = await mount({});
    expect(allById(el, "repos-twin-issue").map(text)).toEqual(["#12 <b>Crash</b> on start · strangerBring into private repo", "#9 Old one · annBrought as #4"]);
    expect(text(byId(el, "repos-twin-bring-12"))).toBe("Bring into private repo");
    expect(byId(el, "repos-twin-bring-9")).toBeUndefined();
    const member = await mount({ [`GET ${url}`]: ISSUES({ can_bring: false }) });
    expect(allById(member.el, "repos-twin-issue")).toHaveLength(2);
    expect(allById(member.el, "repos-twin-bring-12")).toHaveLength(0);
    const noAdmin = await mount({}, { canChange: () => false });
    expect(byId(noAdmin.el, "repos-twin-bring-12")).toBeUndefined();
  });

  it("one click is one POST for that issue; the answer is 'Brought as #N', announced, and the button is gone", async () => {
    const { el, call, env } = await mount({ [`POST ${url}/12/bring`]: { private_issue: 31, already: false } });
    click(byId(el, "repos-twin-bring-12"));
    await flush();
    expect(posts(call)).toEqual([["POST", `${url}/12/bring`, undefined]]);
    expect(text(byId(el, "repos-twin-brought-12"))).toBe("Brought as #31");
    expect(byId(el, "repos-twin-bring-12")).toBeUndefined();
    expect(env.announce).toHaveBeenCalledWith("Brought as #31.");
  });

  it("a second answer for an issue already brought says the same number; no list for a twin that is not live, none when the route is off", async () => {
    const { el } = await mount({ [`POST ${url}/12/bring`]: { private_issue: 4, already: true } });
    click(byId(el, "repos-twin-bring-12"));
    await flush();
    expect(text(byId(el, "repos-twin-brought-12"))).toBe("Brought as #4");
    for (const row of [item({ state: "refused" }), item({ state: "seeding" })]) {
      const m = await mount({}, {}, row);
      expect(byId(m.el, "repos-twin-issues"), row.state).toBeUndefined();
      expect(m.call.log.some((l) => l[1].endsWith("/issues")), row.state).toBe(false);
    }
    const off = await mount({ [`GET ${url}`]: fail(503, "not_configured") });
    expect(byId(off.el, "repos-twin-issues")).toBeUndefined();
    expect(byId(off.el, "repos-twin-issues-error")).toBeUndefined();
  });

  it("each refusal is its own fixed sentence and the list is read again where the issue changed", async () => {
    for (const [status, code, re] of [[409, "issue_not_open", /closed or is a pull request/], [409, "issue_bring_in_progress", /being brought in right now/], [409, "twin_not_private", /private again/], [503, "github_unavailable", /couldn't be reached/], [409, "twin_state", /state changed/]]) {
      const m = await mount({ [`POST ${url}/12/bring`]: fail(status, code) });
      const reads = m.call.log.filter((l) => l[1] === url).length;
      click(byId(m.el, "repos-twin-bring-12"));
      await flush();
      expect(text(byId(m.el, "repos-twin-error")), code).toMatch(re);
      expect(text(m.el), code).not.toContain("server text");
      if (code === "issue_not_open" || code === "twin_state") expect(m.call.log.filter((l) => l[1] === url).length, code).toBe(reads + 1);
      expect(byId(m.el, "repos-twin-bring-12"), code).toBeTruthy();
      expect(m.env.announce).not.toHaveBeenCalled();
    }
  });

  it("an unreadable list is a sentence with Try again, which reads it again", async () => {
    let fails = true;
    const m = await mount({ [`GET ${url}`]: () => (fails ? fail(503, "github_unavailable") : ISSUES()) });
    expect(text(byId(m.el, "repos-twin-issues-error"))).toMatch(/couldn't be read/);
    fails = false;
    click(byId(m.el, "repos-twin-issues-retry"));
    await flush();
    expect(allById(m.el, "repos-twin-issue")).toHaveLength(2);
  });

  it("malformed items are dropped, and no list at all reads 'No open issues.'", async () => {
    const m = await mount({ [`GET ${url}`]: { issues: [{ number: 0, title: "x", author: "a", brought_issue: null }, { number: 3, title: 7, author: "a", brought_issue: null }, null], can_bring: true } });
    expect(allById(m.el, "repos-twin-issue")).toHaveLength(0);
    expect(text(byId(m.el, "repos-twin-issues-none"))).toBe("No open issues.");
    expect(text(m.el)).not.toMatch(/\b(null|undefined|NaN)\b/);
  });
});

// ── review fixes: a removal ends the twin only when the sheet confirmed it and it came from "Remove everything" ──
describe("when a removal ends the private twin too", () => {
  const REMOVE = `/api/runners/repos/${PRIV}/remove`;
  const flowWith = (routes) => {
    const seen = [];
    const call = fakeCall({ [`GET /api/v1/machine-servers?repo_id=${PRIV}`]: { servers: [] }, ...routes });
    const flow = createRemoveFlow({ call, onDone: (ok, d) => seen.push({ ok, ends: endsTwinAfter(ok, d) }) });
    return { flow, seen, call };
  };
  const repo = { id: PRIV, full_name: "acme/site-private" };

  it("a confirmed removal from Remove everything ends the twin, and the sheet says so before it is confirmed", async () => {
    const { flow, seen } = flowWith({ [`POST ${REMOVE}`]: { machine_parts: "none", already_removed: false } });
    flow.begin(repo, { twin: true });
    expect(flow.state.endsTwin).toBe(true);
    await flow.confirm();
    expect(seen).toEqual([{ ok: true, ends: true }]);
    expect(TWIN_ENDS_LINE).toMatch(/private repo stays on GitHub/);
  });

  it("the plain Remove from fulcrumaxe button never ends the twin, even when the removal is confirmed", async () => {
    const { flow, seen } = flowWith({ [`POST ${REMOVE}`]: { machine_parts: "none", already_removed: false } });
    flow.begin(repo);
    await flow.confirm();
    expect(seen).toEqual([{ ok: true, ends: false }]);
  });

  it("an unreadable answer and a 404 never end the twin, whatever opened the sheet", async () => {
    const odd = flowWith({ [`POST ${REMOVE}`]: { surprise: true } });
    odd.flow.begin(repo, { twin: true });
    await odd.flow.confirm();
    expect(odd.seen).toEqual([{ ok: false, ends: false }]);
    expect(odd.flow.state.phase).toBe("error");
    const gone = flowWith({ [`POST ${REMOVE}`]: fail(404, "not_found") });
    gone.flow.begin(repo, { twin: true });
    await gone.flow.confirm();
    expect(gone.seen).toEqual([{ ok: false, ends: false }]);
    const refused = flowWith({ [`POST ${REMOVE}`]: fail(500, "boom") });
    refused.flow.begin(repo, { twin: true });
    await refused.flow.confirm();
    expect(refused.seen).toEqual([]); // a refusal reports nothing done
    expect(endsTwinAfter(undefined, { endsTwin: true })).toBe(false);
    expect(endsTwinAfter(true, null)).toBe(false);
  });
});

describe("hardening from review", () => {
  it("the issues list is cut at 50 on the client", async () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ number: i + 1, title: "t" + i, author: "a", brought_issue: null }));
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: { twin: item() }, [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), [`GET /api/v1/twins/${TWIN}/issues`]: { issues: many, can_bring: true } });
    const ctl = createTwinController({ call, repoId: PRIV });
    await ctl.load();
    await ctl.loadIssues();
    expect(ctl.state.issues.list).toHaveLength(50);
  });

  it("the offer's error is an alert, and the already-exists answers are announced", async () => {
    const host = new FakeEl("div");
    const wait = () => new Promise(() => {});
    const create = { [`GET /api/v1/repos/${PUB}/twin-create?owner=acme`]: createRead() };
    const env = { repo: { id: PUB, name: "acme/site", visibility: "public" }, announce: vi.fn(), redraw: vi.fn(), wait, call: fakeCall({ [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, ...create, [`POST /api/v1/repos/${PUB}/twin-create`]: fail(409, "twin_exists") }) };
    mountTwinOffer(host, env);
    await flush();
    click(byId(host, "ob-twin-make"));
    await flush();
    click(byId(host, "ob-twin-create"));
    await flush();
    expect(env.announce).toHaveBeenCalledWith(twinRefusal({ code: "twin_exists" }));
    const bad = new FakeEl("div");
    mountTwinOffer(bad, { ...env, announce: vi.fn(), call: fakeCall({ [`GET /api/v1/repos/${PUB}/twin`]: { twin: null }, ...create, [`POST /api/v1/repos/${PUB}/twin-create`]: fail(500, "boom") }) });
    await flush();
    click(byId(bad, "ob-twin-make"));
    await flush();
    click(byId(bad, "ob-twin-create"));
    await flush();
    expect(byId(bad, "ob-twin-error").getAttribute("role")).toBe("alert");
    expect(text(byId(bad, "ob-twin-error"))).toBe("That didn't go through. Try again.");
  });
});

// ── FU-413: a twin refused for a changed rule file shows the old and new sha and a link to the change, and an owner or admin approves it ──
describe("the rule file change on the twin card", () => {
  const OLD = "9".repeat(40);
  const NEW = "d".repeat(40);
  const BASE = "1".repeat(40);
  const HEAD = "2".repeat(40);
  const change = (over = {}) => ({ base: BASE, head: HEAD, files: [{ slot: "identifier", path: ".autonomous-team/ids.txt", old: OLD, new: NEW }], ...over });
  const refused = (over = {}) => item({ state: "refused", failure_code: "scan_refused", rule_change: change(), ...over });
  const REPOS = [{ id: PUB, full_name: "acme/site" }, { id: PRIV, full_name: "acme/site-private" }];
  const mount = async (twin, routes = {}, over = {}) => {
    const cur = { row: twin };
    const call = fakeCall({ [`GET /api/v1/repos/${PRIV}/twin`]: () => ({ twin: cur.row }), [`GET /api/v1/twins/${TWIN}/paths`]: PATHS(), ...routes });
    const env = { repoId: PRIV, call, getRepo: (id) => REPOS.find((r) => r.id === id), canChange: () => true, removeRepo: vi.fn(), onChanged: vi.fn(), announce: vi.fn(), focusFallback: vi.fn(), doc: focusDoc, ...over };
    const card = createTwinCard(env);
    await card.load();
    return { card, call, env, el: card.el, cur };
  };
  const posts = (call) => call.log.filter((l) => l[0] !== "GET");

  it("the view says the rule file changed and offers Approve, only for a refused twin whose refusal is a scan with a change on record", () => {
    const v = twinDetail(readTwin({ twin: refused() }), "acme").twin;
    expect(v.lines).toContain("Rule file changed. Review and approve.");
    expect(v.actions[0]).toEqual({ id: "approve_rules", label: "Approve the rule change" });
    expect(v.rule_change).toEqual({ files: [{ slot: "identifier", label: "Name rules file", path: ".autonomous-team/ids.txt", old: OLD, new: NEW }], compare_url: `https://github.com/acme/site-private/compare/${BASE}...${HEAD}` });
    for (const over of [{ state: "ready" }, { failure_code: "twin_not_private" }, { failure_code: null }, { rule_change: null }]) {
      const w = twinDetail(readTwin({ twin: refused(over) }), "acme").twin;
      expect(w.actions.map((a) => a.id), JSON.stringify(over)).not.toContain("approve_rules");
      expect(w.rule_change, JSON.stringify(over)).toBeNull();
    }
  });

  it("a change that does not fit (a sha that is not a git object id, a path that is empty or long, an unknown slot, no files) is dropped whole, never half shown", () => {
    const bad = [
      change({ base: "main" }), change({ head: "x" }), change({ files: [] }), change({ files: [{ slot: "other", path: "a", old: OLD, new: NEW }] }), change({ files: [{ slot: "identifier", path: "", old: OLD, new: NEW }] }),
      change({ files: [{ slot: "identifier", path: "a".repeat(201), old: OLD, new: NEW }] }), change({ files: [{ slot: "identifier", path: "a", old: "zz", new: NEW }] }), change({ files: [{ slot: "identifier", path: "a", old: OLD, new: null }] }),
      change({ files: [{ slot: "identifier", path: "a", old: OLD, new: NEW }, { slot: "plan_data", path: "b", old: null, new: NEW }, { slot: "plan_data", path: "c", old: null, new: NEW }] }), "text", [], 7,
    ];
    for (const rule_change of bad) expect(readTwin({ twin: refused({ rule_change }) }).rule_change, JSON.stringify(rule_change)).toBeNull();
    expect(readTwin({ twin: refused({ rule_change: change({ files: [{ slot: "plan_data", path: "rules/plan.json", old: null, new: NEW }] }) }) }).rule_change.files[0].old).toBeNull();
  });

  it("the card shows each file's path and its sha before and now as text, and the link to the change on the private repo; no file content is drawn", async () => {
    const m = await mount(refused());
    expect(text(byId(m.el, "repos-twin-rule-file"))).toBe(`Name rules file .autonomous-team/ids.txt: ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`);
    const link = byId(m.el, "repos-twin-rule-diff");
    expect(link.attrs).toMatchObject({ href: `https://github.com/acme/site-private/compare/${BASE}...${HEAD}`, target: "_blank", rel: "noopener noreferrer" });
    expect(allById(m.el, "repos-twin-line").map(text)).toContain("Rule file changed. Review and approve.");
    expect(text(byId(m.el, "repos-twin-approve-rules"))).toBe("Approve the rule change");
    const added = await mount(refused({ rule_change: change({ files: [{ slot: "plan_data", path: "rules/plan.json", old: null, new: NEW }] }) }));
    expect(text(byId(added.el, "repos-twin-rule-file"))).toBe(`Plan rules file rules/plan.json: none to ${NEW.slice(0, 12)}`);
  });

  it("Approve is one POST that sends back the shas shown, by slot; the twin is read again and the card follows it", async () => {
    const m = await mount(refused({ rule_change: change({ files: [{ slot: "identifier", path: "a/ids.txt", old: OLD, new: NEW }, { slot: "plan_data", path: "a/plan.json", old: null, new: "c".repeat(40) }] }) }), {
      [`POST /api/v1/twins/${TWIN}/approve-rules`]: item({ state: "ready" }),
    });
    m.cur.row = item({ state: "ready" });
    click(byId(m.el, "repos-twin-approve-rules"));
    await flush();
    expect(posts(m.call)).toEqual([["POST", `/api/v1/twins/${TWIN}/approve-rules`, { identifier_sha: NEW, plan_data_sha: "c".repeat(40) }]]);
    expect(m.env.announce).toHaveBeenCalledWith("Rule change approved. The next publish is held to it.");
    expect(m.env.onChanged).toHaveBeenCalledTimes(1);
    expect(byId(m.el, "repos-twin-approve-rules")).toBeUndefined();
    expect(byId(m.el, "repos-twin-rule-change")).toBeUndefined();
  });

  it("a change that moved on is its own fixed sentence, the twin is read again and shows the new change; other refusals never show the server's text", async () => {
    const m = await mount(refused(), { [`POST /api/v1/twins/${TWIN}/approve-rules`]: fail(409, "twin_rules_changed") });
    m.cur.row = refused({ rule_change: change({ files: [{ slot: "identifier", path: ".autonomous-team/ids.txt", old: NEW, new: "c".repeat(40) }] }) });
    click(byId(m.el, "repos-twin-approve-rules"));
    await flush();
    expect(text(byId(m.el, "repos-twin-error"))).toBe(twinRefusal({ code: "twin_rules_changed" }));
    expect(text(byId(m.el, "repos-twin-error"))).toMatch(/changed again/);
    expect(text(byId(m.el, "repos-twin-rule-new"))).toBe("c".repeat(12));
    expect(m.env.onChanged).not.toHaveBeenCalled();
    const gone = await mount(refused(), { [`POST /api/v1/twins/${TWIN}/approve-rules`]: fail(403, "forbidden") });
    click(byId(gone.el, "repos-twin-approve-rules"));
    await flush();
    expect(text(byId(gone.el, "repos-twin-error"))).toBe("Only an owner or admin can change this.");
    expect(text(byId(gone.el, "repos-twin-error"))).not.toContain("server text");
  });

  it("a member reads the change and the link but has no Approve button, and a press that is already in flight is ignored", async () => {
    const member = await mount(refused(), {}, { canChange: () => false });
    expect(byId(member.el, "repos-twin-rule-file")).toBeTruthy();
    expect(byId(member.el, "repos-twin-approve-rules")).toBeUndefined();
    let release;
    const slow = await mount(refused(), { [`POST /api/v1/twins/${TWIN}/approve-rules`]: () => new Promise((r) => (release = r)) });
    click(byId(slow.el, "repos-twin-approve-rules"));
    click(byId(slow.el, "repos-twin-approve-rules"));
    expect(posts(slow.call)).toHaveLength(1);
    slow.cur.row = item({ state: "ready" });
    release(item({ state: "ready" }));
    await flush();
  });
});
