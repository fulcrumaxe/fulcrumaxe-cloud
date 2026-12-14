// apps/workspace/test/workspace-ui-fixes.test.mjs
//
// A batch of faults found by reading the Team, Onboarding and Machines windows during a real engine run: the header said LIVE for a silent engine, the remedy named the wrong
// thing, the log panel offered a loader that could not load, two steps were "Up next", the strip counted the wrong path, a nameless machine had no name to read. Each state is pinned here;
// the page itself is driven in e2e/workspace-ui-fixes.spec.ts.
import { describe, expect, it, vi } from "vitest";
import { chipOf, readRepos, describe as describeState } from "../apps/team/team-model.js";
import { HALT_WORDS, NEXT_WORDS, describeHalt } from "../apps/team/team-operate.js";
import { WATCH_WORDS, watchView } from "../apps/team/team-runners.js";
import { engineSection } from "../apps/onboarding/onboarding-engine.js";
import { openStepCount, parseTracks, primaryTrack, stripState } from "../shell/core/onboarding-mode.js";
import { readMachine } from "../apps/runners/runners-fleet.js";
import { makeFixtures } from "./fixtures/team/fixtures.mjs";

const NOW = Date.parse("2026-12-08T12:10:00.000Z");
const F = makeFixtures(NOW);
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const session = (state, over = {}) => ({ state, last_start_mode: "created", last_start_at: ago(9000), stopped_reason: null, state_at: ago(9000), ...over });
const repoOf = (over = {}) => readRepos([F.repo({ operate_enabled: true, machine: "online", ...over })])[0];
const hm = (iso) => { const d = new Date(iso); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };

describe("the header word for the engine's connection", () => {
  it("live: heard a minute ago", () => {
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(60), session: session("running") }), NOW)).toBe("Live");
  });
  it("silent: the status said live when it was read, but the engine has not reported for 6 hours and the machine is online", () => {
    const r = repoOf({ liveness: "live", last_heard_at: ago(6 * 3600), session: session("running") });
    expect(chipOf(r, NOW)).toBe("Engine silent since " + hm(ago(6 * 3600)));
    expect(chipOf(r, NOW)).not.toMatch(/live/i);
  });
  it("silent between the two readings: a live word ages with the clock, so it is Live at 5 min and silent at 8 min", () => {
    const r = repoOf({ liveness: "live", last_heard_at: ago(300), session: session("running") });
    expect(chipOf(r, NOW)).toBe("Live");
    expect(chipOf(r, NOW + 180000)).toMatch(/^Engine silent since /);
  });
  it("silent with the machine offline is the machine's own trouble: Stale, not a claim about the engine", () => {
    expect(chipOf(repoOf({ liveness: "stale", machine: "offline", last_heard_at: ago(3600), session: session("stale") }), NOW)).toBe("Stale since " + hm(ago(3600)));
  });
  it("silent from the server's own stale word with the machine online says so too", () => {
    expect(chipOf(repoOf({ liveness: "stale", machine: "online", last_heard_at: ago(3600), session: session("stale") }), NOW)).toBe("Engine silent since " + hm(ago(3600)));
  });
  it("stopped, starting, halted and operate off keep their own words (a halt has none here) and are never Live", () => {
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(5), session: session("stopped", { stopped_reason: "person" }) }), NOW)).toBe("Stopped");
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(5), session: session("starting") }), NOW)).toBe("Starting");
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(5), halted: true, session: session("halted") }), NOW)).toBe(""); // the halt chip says Halted; this one never repeats it (bug 104)
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(5), halted: true, halt_pending: true, session: session("running") }), NOW)).toBe("");
  });
  it("a call with no clock (an older caller) keeps the status word as it was", () => {
    expect(chipOf(repoOf({ liveness: "live", last_heard_at: ago(6 * 3600), session: session("running") }))).toBe("Live");
  });
});

describe("the remedy for a quiet engine names what is known", () => {
  it("never tells the person to restart the runner, and points at the engine host on the machine", () => {
    const words = [NEXT_WORDS.engineQuiet("Studio", "07:01").map((p) => (typeof p === "string" ? p : p.bdi)).join(""), WATCH_WORDS.engineQuiet("07:01"), HALT_WORDS.noneSilent];
    for (const w of words) expect(w).not.toMatch(/restart the runner/i);
    expect(words[0]).toMatch(/engine-host status/);
    expect(words[1]).toMatch(/machine itself is online/);
    expect(words[0]).toMatch(/cannot tell whether the engine was stopped there or has stopped reporting/);
  });
  it("the halt section adds what a local stop looks like only when the engine is silent on an online machine", () => {
    const st = { settings: { canEdit: true }, op: { confirmHalt: null, haltNote: "", stopBusy: false } };
    const quiet = describeHalt(st, repoOf({ liveness: "live", last_heard_at: ago(3600) }), NOW);
    expect(quiet.state).toBe("none");
    expect(quiet.text).toContain(HALT_WORDS.noneSilent.trim());
    const fresh = describeHalt(st, repoOf({ liveness: "live", last_heard_at: ago(30) }), NOW);
    expect(fresh.text).not.toContain(HALT_WORDS.noneSilent.trim());
    const offline = describeHalt(st, repoOf({ liveness: "stale", machine: "offline", last_heard_at: ago(3600) }), NOW);
    expect(offline.text).not.toContain(HALT_WORDS.noneSilent.trim());
    const halted = describeHalt(st, repoOf({ liveness: "live", halted: true, last_heard_at: ago(3600) }), NOW);
    expect(halted.text).toBe(HALT_WORDS.halted);
  });
  it("the live view's banner for a quiet engine does not blame the runner", () => {
    const repo = repoOf({ liveness: "live", last_heard_at: ago(3600) });
    const w = { repoId: repo.id, leaseId: "L", leaseUntil: NOW + 60000, startedAt: NOW - 120000, posting: false, command: "held", machine: "online", postedAt: NOW - 100000, cap: null, ended: false, summary: false, streamOpen: true, streamHealthy: true, leaseOk: true, polling: false, older: "", tickAt: 0 };
    const v = watchView(w, repo, NOW);
    expect(v.state).toBe("engine_quiet");
    expect(v.banner).not.toMatch(/restart the runner/i);
  });
  it("D#587 bug 100: an engine session started from the cloud gets no engine-host advice in the halt section or the live banner; a machine host keeps it", () => {
    const sess = { state: "stale", last_start_mode: "created", last_start_at: ago(7200), stopped_reason: null, state_at: ago(7200) };
    const st = { settings: { canEdit: true }, op: { confirmHalt: null, haltNote: "", stopBusy: false } };
    const repo = repoOf({ liveness: "live", last_heard_at: ago(3600), session: sess });
    const halt = describeHalt(st, repo, NOW);
    expect(halt.text).toBe(HALT_WORDS.none);
    expect(halt.text).not.toMatch(/engine-host/);
    const w = { repoId: repo.id, leaseId: "L", leaseUntil: NOW + 60000, startedAt: NOW - 120000, posting: false, command: "held", machine: "online", postedAt: NOW - 100000, cap: null, ended: false, summary: false, streamOpen: true, streamHealthy: true, leaseOk: true, polling: false, older: "", tickAt: 0 };
    const v = watchView(w, repo, NOW);
    expect(v.state).toBe("engine_quiet");
    expect(v.banner).toBe(WATCH_WORDS.sessionQuiet(hm(ago(3600))));
    expect(v.banner).not.toMatch(/engine-host/);
    const host = repoOf({ liveness: "live", last_heard_at: ago(3600) });
    expect(watchView({ ...w, repoId: host.id }, host, NOW).banner).toMatch(/engine-host status/);
  });
});

describe("the log panel's held-back lines agree with what the loader can do", () => {
  const view = async (log) => {
    const { createTeam } = await import("../apps/team/team-model.js");
    const watchMod = await import("../apps/team/team-runners.js");
    const t = createTeam({ client: {}, now: () => NOW });
    const repos = [repoOf({ liveness: "live", last_heard_at: ago(10) })];
    const st = { ...t.state, status: "ready", watchMod, repos, selectedId: repos[0].id, settings: { watch: true, operate: true, canEdit: true, repos: [] }, panels: { agents: null, lanes: null, gates: null, log, plan: null, stats: null, usage: null } };
    return describeState(st, NOW).log;
  };
  const env = (over) => ({ items: [], cursor: "", as_of: ago(10), heard_age_s: 10, source_ages_s: {}, gaps: [], missing_events: 0, held: 0, oldest: null, ...over });
  it("198 held and nothing uploaded: no Load older button (the cloud refuses a cursor it does not hold), and the sentence says what must happen first", async () => {
    const log = await view(env({ held: 198, oldest: null }));
    expect(log.held.text).toBe("198 older lines are on the machine and were not uploaded");
    expect(log.held.canLoad).toBe(false);
    expect(log.held.wait).toBe(WATCH_WORDS.heldWait);
    expect(log.older).toBe("No older uploaded lines"); // not "No older lines": 198 are on the machine
  });
  it("held with an uploaded line: the button is offered, with the cursor", async () => {
    const log = await view(env({ held: 12, oldest: 340 }));
    expect(log.held.canLoad).toBe(true);
    expect(log.held.oldest).toBe(340);
  });
  it("nothing held: no held line at all", async () => {
    expect((await view(env({ held: 0, oldest: 5 }))).held).toBeNull();
  });
});

describe("the setup path: one step up next, the strip counts the path", () => {
  const pip = (done) => ["model_key", "readonly_app", "preview", "pay", "write_app", "first_pr"].map((s) => ({ step: s, completed_at: done.includes(s) ? "2026-12-01T10:00:00.000Z" : null }));
  const eng = (states) => ["machine", "claude", "github_app", "project", "plan", "install", "live"].map((s) => ({ step: s, state: states[s] || "pending", completed_at: (states[s] || "pending") === "done" ? "2026-12-01T10:00:00.000Z" : null, failure: null }));
  const body = ({ pipeline, engine, chosen }) => ({ tracks: [{ track: "pipeline", chosen_at: chosen.pipeline, steps: pipeline }, { track: "engine", chosen_at: chosen.engine, steps: engine, setup: null }] });
  // The case from the real run: the pipeline list had earlier progress (read-only app), the engine path was chosen, only Go live is left.
  const onEngine = parseTracks(body({ pipeline: pip(["readonly_app"]), engine: eng({ machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done", live: "active" }), chosen: { pipeline: null, engine: "2026-12-02T10:00:00.000Z" } }));

  it("the engine path is the primary one when only it was chosen, and the count is its open steps", () => {
    expect(primaryTrack(onEngine)).toBe("engine");
    expect(openStepCount(onEngine)).toBe(1);
  });
  it("a first visit, a pipeline-only choice and a later pipeline choice all count the pipeline steps", () => {
    const first = parseTracks(body({ pipeline: pip([]), engine: eng({ machine: "active" }), chosen: { pipeline: null, engine: null } }));
    expect(primaryTrack(first)).toBe("pipeline");
    expect(openStepCount(first)).toBe(6);
    const both = parseTracks(body({ pipeline: pip(["model_key"]), engine: eng({ machine: "active" }), chosen: { pipeline: "2026-12-03T10:00:00.000Z", engine: "2026-12-02T10:00:00.000Z" } }));
    expect(primaryTrack(both)).toBe("pipeline");
    expect(openStepCount(both)).toBe(5);
    const bothEngineLast = parseTracks(body({ pipeline: pip(["model_key"]), engine: eng({ machine: "active" }), chosen: { pipeline: "2026-12-02T10:00:00.000Z", engine: "2026-12-03T10:00:00.000Z" } }));
    expect(primaryTrack(bothEngineLast)).toBe("engine");
    expect(openStepCount(bothEngineLast)).toBe(7);
  });
  it("a failed engine step is still open", () => {
    const p = parseTracks(body({ pipeline: pip([]), engine: eng({ machine: "done", claude: "failed" }).map((s) => (s.step === "claude" ? { ...s, failure: { code: "x", at: "2026-12-01T10:00:00.000Z" } } : s)), chosen: { pipeline: null, engine: "2026-12-02T10:00:00.000Z" } }));
    expect(openStepCount(p)).toBe(6);
  });
  it("the strip follows the count it is given, and hides at zero even when pipeline steps are open", () => {
    const steps = parseTracks(body({ pipeline: pip([]), engine: eng({}), chosen: { pipeline: null, engine: null } })).pipeline;
    expect(stripState(steps, null).show).toBe(true);
    expect(stripState(steps, null, 0).show).toBe(false);
    expect(stripState(steps, null, 1).show).toBe(true);
  });

  // The few DOM calls h() makes, as the onboarding-engine tests stand them in.
  function withFakeDom(fn) {
    class FakeNode {}
    class FakeText extends FakeNode { constructor(t) { super(); this.text = t; } }
    class FakeEl extends FakeNode {
      constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; }
      set className(v) { this.attrs.class = v; }
      setAttribute(k, v) { this.attrs[k] = v; }
      addEventListener() {}
      appendChild(c) { this.children.push(c); }
    }
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (t) => new FakeText(t) });
    try { fn(); } finally { vi.unstubAllGlobals(); }
  }
  const find = (n, f, out = []) => (f(n) && out.push(n), (n.children || []).forEach((c) => find(c, f, out)), out);
  const flat = (n) => (n.text !== undefined ? n.text : (n.children || []).map(flat).join(""));
  const texts = (node) => find(node, (n) => n.attrs && n.attrs["data-testid"] === "ob-engine-state").map((n) => flat(n).trim());
  const ids = (node, id) => find(node, (n) => n.attrs && n.attrs["data-testid"] === id).length;
  const env = (ctx = {}) => ({ ctx: { name: "box", origin: "https://cloud.example.test", price: null, machine: {}, ...ctx }, canOpen: () => true, openApp() {}, runAction() {} });
  it("the engine list marks exactly one step Up next, even when the server calls two active", () => {
    const steps = parseTracks(body({ pipeline: pip([]), engine: eng({ machine: "done", claude: "done", github_app: "active", project: "active" }), chosen: { pipeline: null, engine: "2026-12-02T10:00:00.000Z" } })).engine;
    withFakeDom(() => {
      const words = texts(engineSection(steps, env()));
      expect(words.filter((w) => w.startsWith("Up next"))).toHaveLength(1);
      expect(words[2]).toBe("Up next");
      expect(words[3]).toBe("Waiting");
    });
  });
  it("as the secondary list, nothing is Up next and the GitHub App step (shown in the other list) is not repeated", () => {
    const steps = parseTracks(body({ pipeline: pip([]), engine: eng({ machine: "done", claude: "active" }), chosen: { pipeline: "2026-12-03T10:00:00.000Z", engine: "2026-12-02T10:00:00.000Z" } })).engine;
    withFakeDom(() => {
      const section = engineSection(steps, env({ secondary: true }));
      expect(texts(section).filter((w) => w.startsWith("Up next"))).toHaveLength(0);
      expect(ids(section, "ob-engine-github_app")).toBe(0);
      expect(ids(section, "ob-engine-project")).toBe(1);
    });
  });
});

describe("a machine that was never named", () => {
  it("shows a short id beside the fallback, so two of them can be told apart and nothing reads empty", () => {
    const m = readMachine({ id: "1a2b3c4d-1111-4222-8333-444444444444", name: null });
    expect(m.name).toBe("Unnamed machine (1a2b3c4d)");
    expect(readMachine({ id: "1a2b3c4d-1111-4222-8333-444444444444", name: "  " }).name).toBe("Unnamed machine (1a2b3c4d)");
    expect(readMachine({ id: "1a2b3c4d-1111-4222-8333-444444444444", name: "fx-1a2b3c4d" }).name).toBe("fx-1a2b3c4d");
  });
});
