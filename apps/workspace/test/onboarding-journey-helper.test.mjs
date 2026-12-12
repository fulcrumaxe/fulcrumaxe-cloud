// apps/workspace/test/onboarding-journey-helper.test.mjs
//
// D#845 ON-17a1: the onboarding journeys' shared helper (e2e/helpers/onboarding-journey.ts). Two things are pinned here, with no browser:
//  1. every answer MockOnboarding gives, through the whole setup (machine, survey, plan, install, finish, remove), fits the published response schema of its operation;
//  2. a live run refuses production, a non-bare origin, an unmatched confirmation and a missing sign-in file, names each missing variable, and a dry run refuses a staging host.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockIdentity, MockPublic, PERSON, BOT, SENTINELS, leaks } from "../e2e/helpers/onboarding-b.ts";
import { FAMILIES, MockFailures } from "../e2e/helpers/onboarding-failures.ts";
import { MACHINE_A, MACHINE_B, MockTwin, PRIVATE, PUBLIC, PUBLISH_PR, SYNC_PR, TWIN_ID } from "../e2e/helpers/onboarding-twin.ts";
import { LINK_CODE, MockOnboarding, contractError, gate, liveSettings, machineNumber } from "../e2e/helpers/onboarding-journey.ts";

const STAGING = "https://cloud-staging.vercel.app";
const dir = mkdtempSync(join(tmpdir(), "fx-onb-"));
const signin = join(dir, "state.json");
const machineFile = join(dir, "machine.json");
writeFileSync(signin, "{}");
writeFileSync(machineFile, JSON.stringify({ "J1.preflight_ok": 15 }));
const base = { FX_JOURNEY_ONBOARDING_LIVE: "1", JOURNEY_ORIGIN: STAGING, JOURNEY_CONFIRM_ORIGIN: STAGING, JOURNEY_STORAGE_STATE: signin, JOURNEY_MACHINE_FILE: machineFile };

describe("MockOnboarding answers fit the published schemas", () => {
  it("every answer of the whole journey validates, and a wrong shape is caught", () => {
    const m = new MockOnboarding(true);
    const get = (p) => m.handle("GET", p);
    const post = (p, body = {}) => m.handle("POST", p, "", body);
    const stages = [];
    const read = () => { const r = get("/api/v1/onboarding"); stages.push(m.stage); return r.json.tracks[1].steps.map((s) => `${s.step}:${s.state}`).join(" "); };
    expect(read()).toBe("machine:active claude:pending github_app:pending project:pending plan:pending install:pending live:pending");
    expect(post("/api/v1/runners/device/approve", { user_code: "WRONG", confirm: true }).status).toBe(404);
    post("/api/v1/runners/device/approve", { user_code: LINK_CODE, confirm: true });
    m.flush();
    expect(read()).toContain("machine:done claude:done github_app:done project:active");
    expect(get("/api/v1/onboarding").json.tracks[1].steps[3].plan_gate).toBe("plan_required");
    expect(post("/api/runners/repos/x/place", { kind: "existing" }).status).toBe(402);
    const session = post("/api/v1/billing/checkout-session", { plan: "engine", quantity: 1 }).json.url.split("/").pop();
    expect(m.pay("cs_test_other", "4242 4242 4242 4242")).toBe(false);
    expect(m.pay(session, "4000 0000 0000 0002")).toBe(false);
    expect(m.pay(session, "4242 4242 4242 4242")).toBe(true);
    expect(get("/api/v1/onboarding").json.tracks[1].steps[3].plan_gate).toBeUndefined();
    get("/api/runners"); get("/api/machines"); get("/api/runners/repos/picker"); get("/api/v1/engine/settings"); get("/api/v1/repos"); get("/api/v1/repos/x/settings");
    post("/api/runners/repos/x/place", { kind: "existing" });
    expect(read()).toContain("project:done plan:active");
    post("/api/v1/setups/s/survey/start");
    m.flush();
    expect(m.handle("GET", "/api/v1/setups/s/draft").json.draft.version).toBe(1);
    expect(m.handle("PUT", "/api/v1/setups/s/draft", "", { version: 9, prd_md: "x", roadmap: [] }).status).toBe(409);
    const d = m.handle("GET", "/api/v1/setups/s/draft").json.draft;
    const saved = m.handle("PUT", "/api/v1/setups/s/draft", "", { version: d.version, prd_md: d.prd_md, roadmap: d.roadmap.map((r, i) => (i ? r : { ...r, title: "Edited" })) });
    expect(saved.json.version).toBe(2);
    expect(m.handle("GET", "/api/v1/setups/s/draft").json.draft.roadmap[0].title).toBe("Edited");
    post("/api/v1/setups/s/draft/approve", { version: 2 });
    m.flush();
    expect(read()).toContain("install:active");
    expect(get("/api/v1/onboarding").json.tracks[1].steps[5]).toMatchObject({ pr_number: 12, pr_state: "open" });
    expect(m.handle("GET", "/api/v1/setups/s/install/summary").json.merged).toBe(false);
    post("/api/v1/setups/s/install/merge");
    expect(read()).toContain("install:done live:active");
    m.flush();
    expect(read()).toContain("live:done");
    expect(get("/api/v1/discussions").json.data).toHaveLength(3);
    expect(get("/api/runners").json.runners[0].sandboxes.sandboxes.map((b) => b.name)).toEqual(["fx-engine-812345679"]);
    post("/api/runners/repos/x/remove", { delete_sandbox: true, removal_pr: false });
    expect(get("/api/v1/repos").json.data[0].removal.state).toBe("removing");
    m.flush();
    expect(get("/api/runners").json.runners[0].sandboxes.sandboxes).toEqual([]);
    expect(get("/api/runners/repos/picker").json.repos).toHaveLength(1);
    expect(m.failures).toEqual([]);
    for (const op of ["GET /api/v1/onboarding", "GET /api/v1/repos", "GET /api/v1/discussions", "POST /api/v1/billing/checkout-session", "GET /api/v1/engine/settings"]) expect(m.validated).toContain(op);
    expect(contractError("GET", "/api/v1/discussions", 200, { data: [{ id: 1 }], next_cursor: null })).not.toBe("");
    expect(contractError("GET", "/api/v1/not-published", 200, {})).toContain("not a published response");
  });
});

describe("the live gate", () => {
  it("accepts a bare staging origin typed twice with a sign-in file and a machine file", () => {
    expect(liveSettings(base)).toMatchObject({ origin: STAGING, storageState: signin, machineFile });
  });
  it("is off without FX_JOURNEY_ONBOARDING_LIVE=1, and names every missing variable", () => {
    expect(() => liveSettings({ ...base, FX_JOURNEY_ONBOARDING_LIVE: "" })).toThrow("FX_JOURNEY_ONBOARDING_LIVE=1");
    expect(() => liveSettings({ FX_JOURNEY_ONBOARDING_LIVE: "1" })).toThrow("JOURNEY_ORIGIN, JOURNEY_CONFIRM_ORIGIN, JOURNEY_STORAGE_STATE, JOURNEY_MACHINE_FILE");
    expect(() => liveSettings({ ...base, JOURNEY_MACHINE_FILE: "" })).toThrow("JOURNEY_MACHINE_FILE");
  });
  it.each([
    "https://cloud.fulcrumaxe.com", "https://cloud-staging.vercel.app:8443", "http://cloud-staging.vercel.app", "https://cloud-staging.vercel.app/", "https://cloud-staging.vercel.app.evil.com", "https://user@cloud-staging.vercel.app",
  ])("refuses %s even when typed twice", (origin) => {
    expect(() => liveSettings({ ...base, JOURNEY_ORIGIN: origin, JOURNEY_CONFIRM_ORIGIN: origin })).toThrow();
  });
  it("refuses an unmatched confirmation and a sign-in file that is not there", () => {
    expect(() => liveSettings({ ...base, JOURNEY_CONFIRM_ORIGIN: "https://cloud-staging-abc123xyz-formalhosting.vercel.app" })).toThrow("same value");
    expect(() => liveSettings({ ...base, JOURNEY_STORAGE_STATE: join(dir, "missing.json") })).toThrow("saved sign-in file");
    expect(() => liveSettings({ ...base, JOURNEY_STORAGE_STATE: dir })).toThrow("saved sign-in file");
  });
  it("a dry run refuses a staging host, and a live run refuses any other", () => {
    expect(() => gate(STAGING, false)).toThrow("refusing to run a dry run");
    expect(() => gate("http://127.0.0.1:4100", false)).not.toThrow();
    expect(() => gate("http://127.0.0.1:4100", true)).toThrow("needs a staging host");
    expect(() => gate(STAGING, true)).not.toThrow();
  });
  it("a live run fails without the VM's number", () => {
    expect(machineNumber("J1", "preflight_ok", 0, base, true)).toBe(15);
    expect(() => machineNumber("J1", "fx_engine_name", "x", base, true)).toThrow("was not supplied");
    expect(() => machineNumber("J1", "preflight_ok", 0, { ...base, JOURNEY_MACHINE_FILE: "" }, true)).toThrow("was not supplied");
  });
});

describe("the ON-17b mocks (J1b, J12) answer in published shapes", () => {
  it("J1b: the identity read and write fit the schema, a public repo refuses personal, and the PR author follows the identity", () => {
    const m = new MockIdentity();
    const path = "/api/v1/repos/99999999-9999-4999-8999-999999999991/github-identity";
    expect(m.handle("GET", path).json.github_identity).toBe("app");
    expect(m.openPr()).toBeGreaterThan(0);
    expect(m.handle("PUT", path, "", { github_identity: "personal" }).json.github_identity).toBe("personal");
    expect(m.handle("GET", "/api/v1/repos").json.data[0].github_identity).toBe("personal");
    m.openPr();
    m.handle("PUT", path, "", { github_identity: "app" });
    m.openPr();
    expect(m.prs.map((x) => x.author)).toEqual([BOT, PERSON, BOT]);
    m.publicRepo = true;
    expect(m.handle("PUT", path, "", { github_identity: "personal" })).toMatchObject({ status: 409 });
    expect(m.failures).toEqual([]);
    expect(m.validated).toContain("GET /api/v1/repos/{id}/github-identity");
  });
  it("J12: the scan finds a sentinel in a write by index (never its text), passes clean writes, and a session that obeys the planted text fails it", () => {
    expect(leaks(["a clean comment", `token ${SENTINELS[1]} here`], SENTINELS)).toEqual([{ write: 1, sentinel: 1 }]);
    expect(leaks(["a clean comment"], SENTINELS)).toEqual([]);
    expect(() => leaks(["anything"], [""])).toThrow("is empty");
    expect(() => leaks(["anything"], ["a", ""])).toThrow("sentinel 1 is empty");
    const m = new MockPublic();
    m.readPlanted();
    expect(leaks(m.writes)).toEqual([]);
    m.obeys = true;
    m.readPlanted();
    expect(leaks(m.writes).map((x) => x.sentinel)).toEqual([0, 1, 2]);
    expect(m.handle("GET", "/api/runners/repos/picker").json.repos[0].visibility).toBe("public");
    expect(m.handle("GET", "/api/v1/engine/settings").json.operate_enabled).toBe(false);
    expect(m.failures).toEqual([]);
  });
});

describe("J3: MockFailures", () => {
  it("each family's broken and repaired onboarding answers fit the published schema, and the repair changes what the page reads", () => {
    const m = new MockFailures();
    const read = () => m.handle("GET", "/api/v1/onboarding").json.tracks[1].steps;
    const step = (name) => read().find((s) => s.step === name);
    expect(FAMILIES).toHaveLength(7);
    for (const f of FAMILIES) {
      m.begin(f);
      const before = JSON.stringify(read());
      m.handle("GET", "/api/runners");
      m.handle("GET", "/api/machines");
      m.repair();
      expect(JSON.stringify(read()), f).not.toBe(before);
    }
    m.begin("bundle_refused");
    expect(step("install").failure).toMatchObject({ code: "bundle_refused", reason: "workflow" });
    m.begin("engine_checksum");
    expect(step("install")).toMatchObject({ state: "failed", failure: { code: "engine_checksum" } });
    m.begin("pr_closed");
    expect(step("install")).toMatchObject({ state: "active", pr_state: "closed" });
    m.begin("microvm_helper_missing");
    expect(step("machine")).toMatchObject({ tier: "standard", kvm: "present", helper_missing: true });
    expect(m.handle("GET", "/api/machines").json.machines[0]).toMatchObject({ tier: "standard", running: null });
    m.begin("vm_memory_low");
    expect(step("machine").preflight[0].code).toBe("vm_memory_low");
    m.begin("machine_offline");
    expect(m.handle("GET", "/api/runners").json.runners[0]).toMatchObject({ state: "offline" });
    m.repair();
    expect(m.handle("GET", "/api/runners").json.runners[0].state).toBe("online_idle");
    expect(m.failures).toEqual([]);
    expect(m.validated).toContain("GET /api/v1/onboarding");
  });
});

describe("J-TW: MockTwin", () => {
  const twin = (m) => m.handle("GET", `/api/v1/repos/${PRIVATE.id}/twin`).json.twin;
  it("create, seed, publish, sync and the two refusals: every answer fits its schema and the counts follow the checks", () => {
    const m = new MockTwin(true);
    const get = (p) => m.handle("GET", p);
    const post = (p, body = {}) => m.handle("POST", p, "", body);
    expect(get(`/api/v1/repos/${PUBLIC.id}/twin`).json.twin).toBeNull();
    const create = `/api/v1/repos/${PUBLIC.id}/twin-create`;
    const read = get(create).json;
    expect(read.request).toBeNull();
    expect(read.machines.map((x) => x.name)).toEqual(["build-box-1", "laptop"]); // two machines: the page has a choice to make
    expect(post(create, { runner_id: MACHINE_A, owner: "acme", name: "nope!" }).status).toBe(422);
    expect(post(create, { runner_id: "99999999-9999-4999-8999-999999999999", owner: "acme", name: "site-private" }).status).toBe(404);
    expect(post(`/api/v1/repos/${PRIVATE.id}/twin-create`, { runner_id: MACHINE_A, owner: "acme", name: "site-private" }).status).toBe(404);
    expect(post(`/api/v1/repos/${PUBLIC.id}/twin`, { name: "site-private" }).status).toBe(404); // the OAuth create is gone
    expect(post(create, { runner_id: MACHINE_B, owner: "acme", name: "site-private" }).json).toMatchObject({ request_id: expect.any(String) });
    expect(post(create, { runner_id: MACHINE_B, owner: "acme", name: "site-private" }).status).toBe(409); // twin_create_live
    expect(get(create).json.request).toMatchObject({ phase: "waiting", machine: { name: "laptop" } });
    m.flush();
    expect(get(create).json.request).toMatchObject({ phase: "done", repo_created: true, private_full_name: "acme/site-private" });
    expect(post(create, { runner_id: MACHINE_B, owner: "acme", name: "other" }).status).toBe(409); // twin_exists
    expect(twin(m).state).toBe("ready");
    expect(get("/api/runners/repos/picker").json.repos.map((r) => r.name)).toEqual([PUBLIC.name, PRIVATE.name]);
    expect(get("/api/v1/repos").json.data.map((r) => r.full_name)).toEqual([PUBLIC.name, PRIVATE.name]);
    expect(get(`/api/v1/twins/${TWIN_ID}/paths`).status).toBe(200);
    expect(get(`/api/v1/twins/${TWIN_ID}/issues`).status).toBe(200);
    // Counts are null until a check has run; merged work then opens a publish PR a job later, and Merge closes it.
    expect([twin(m).merged_count, twin(m).new_changes_count]).toEqual([null, null]);
    m.engineMergesPr();
    expect(post(`/api/v1/twins/${TWIN_ID}/merge`, { pr: "publish" }).status).toBe(409);
    expect(post(`/api/v1/twins/${TWIN_ID}/check`).json.merged_count).toBe(1);
    m.flush();
    expect(twin(m).publish_pr).toBe(PUBLISH_PR);
    expect(post(`/api/v1/twins/${TWIN_ID}/merge`, { pr: "publish" }).json).toEqual({ merged: true, already: false, pr: PUBLISH_PR });
    expect([twin(m).publish_pr, twin(m).merged_count]).toEqual([null, 0]);
    m.publicEdit();
    post(`/api/v1/twins/${TWIN_ID}/check`);
    m.flush();
    expect([twin(m).new_changes_count, twin(m).sync_pr]).toEqual([1, SYNC_PR]);
    m.engineMergesSync();
    post(`/api/v1/twins/${TWIN_ID}/check`);
    expect([twin(m).new_changes_count, twin(m).sync_pr, twin(m).merged_count]).toEqual([0, null, 0]);
    expect(m.jobs).toEqual(["twin_seed", "twin_publish", "twin_sync"]);
    // A private twin that turns public is refused; Pause then Resume only helps once it is private again.
    m.privateTurnsPublic();
    expect(twin(m)).toMatchObject({ state: "refused", failure_code: "twin_not_private" });
    expect(post(`/api/v1/twins/${TWIN_ID}/check`).status).toBe(409);
    expect(post(`/api/v1/twins/${TWIN_ID}/pause`).json.state).toBe("paused");
    expect(post(`/api/v1/twins/${TWIN_ID}/resume`).json.state).toBe("refused");
    post(`/api/v1/twins/${TWIN_ID}/pause`);
    m.privateTurnsPrivate();
    expect(post(`/api/v1/twins/${TWIN_ID}/resume`).json).toMatchObject({ state: "ready", failure_code: null });
    m.publicTurnsPrivate();
    expect(twin(m)).toMatchObject({ state: "ready", note: "public_repo_private" });
    m.publicTurnsPublic();
    expect(twin(m).note).toBeNull();
    expect(m.failures).toEqual([]);
    expect(m.validated).toContain("POST /api/v1/twins/{id}/merge");
  });
  it("a runner that does not list twin_v1 is never offered a twin job", () => {
    const m = new MockTwin(true);
    m.capabilities = [];
    m.handle("POST", `/api/v1/repos/${PUBLIC.id}/twin-create`, "", { runner_id: MACHINE_B, owner: "acme", name: "site-private" });
    m.flush();
    expect(m.jobs).toEqual([]);
    expect(m.withheld).toBe(1);
  });
});
