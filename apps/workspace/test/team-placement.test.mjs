// apps/workspace/test/team-placement.test.mjs
//
// A project is placed on a new machine while the Team app is open: the header's "Runner:" must follow, without a reload.
// Two causes are pinned: the header read the runner of the newest engine session (which stays the old machine until the new one reports) instead of the
// placed machine, and nothing told the open app that a placement had changed. Fake client; the placement call goes through the real api() with a stub fetch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLACEMENT_EVENT, api, onPlacement } from "../apps/_lib/api.js";
import { REPOS_URL, SETTINGS_URL, createTeam, createTeamApi, describe as describeState, readRepos } from "../apps/team/team-model.js";
import { REPO_A, makeFixtures } from "./fixtures/team/fixtures.mjs";

const NOW = Date.parse("2026-11-16T15:00:00.000Z");
const F = makeFixtures(NOW);
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const OLD = "Old laptop", NEW = "New studio";

/** Repo rows as the cloud answers before and after the move: the session's runner is still the old one, the placed machine is the new one. */
const before = () => F.list([F.repo({ runner_name: OLD, machine_name: OLD })]);
const after = () => F.list([F.repo({ runner_name: OLD, machine_name: NEW })]);

function setup() {
  let repos = before();
  const call = vi.fn(async (method, path) => {
    if (method === "GET" && path === SETTINGS_URL) return F.settings();
    if (method === "GET" && path === REPOS_URL) return repos;
    if (method === "GET" && /\/(agents|lanes|gates|log)\b/.test(path)) return F.envelope([]);
    if (method === "GET" && /\/plan$/.test(path)) return null;
    if (method === "GET" && /\/stats$/.test(path)) return F.stats();
    if (method === "GET" && /\/usage$/.test(path)) return F.usage();
    if (method === "GET" && /\/commands/.test(path)) return F.commands([]);
    if (method === "GET" && /decision-settings/.test(path)) return F.dials();
    return { items: [] };
  });
  const t = createTeam({ client: createTeamApi(call) });
  const shown = () => describeState(t.state, NOW).runner;
  return { t, call, shown, place: () => { repos = after(); } };
}

describe("Team follows a placement change", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("readRepos names the placed machine, and falls back to the session's runner when none is named", () => {
    expect(readRepos(after())[0].runner).toBe(NEW);
    expect(readRepos(F.list([F.repo({ runner_name: OLD, machine_name: null })]))[0].runner).toBe(OLD);
  });

  it("an open app reads again when a placement happens, and shows the new machine", async () => {
    const { t, shown, place } = setup();
    let fire = () => {};
    await t.load();
    t.start({ placement: (fn) => { fire = fn; return () => {}; } });
    expect(shown()).toBe(OLD);
    place();
    fire();
    await flush();
    expect(shown()).toBe(NEW);
    t.stop();
  });

  it("stopping the app stops listening for placements", () => {
    const { t } = setup();
    const off = vi.fn();
    t.start({ placement: () => off });
    t.stop();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("a successful placement call through api() raises the window event; a failed one, a read and another route do not", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const seen = vi.fn();
    const off = onPlacement(seen, target);
    const answer = (status) => vi.fn(async () => ({ ok: status < 300, status, headers: new Headers(), text: async () => (status < 300 ? "{}" : '{"error":{"code":"placement_busy"}}') }));
    const ID = "5d3f2c1e-0000-4000-8000-000000000001";
    vi.stubGlobal("fetch", answer(200));
    for (const verb of ["place", "move", "switch", "remove"]) await api("POST", "/api/runners/repos/" + ID + "/" + verb, {});
    expect(seen).toHaveBeenCalledTimes(4);
    await api("GET", "/api/runners/repos/" + ID + "/move");
    await api("POST", "/api/runners/repos/" + ID + "/rename", {});
    await api("POST", "/api/v1/repos/" + ID + "/place", {});
    expect(seen).toHaveBeenCalledTimes(4);
    vi.stubGlobal("fetch", answer(409));
    await expect(api("POST", "/api/runners/repos/" + ID + "/move", {})).rejects.toThrow();
    expect(seen).toHaveBeenCalledTimes(4);
    off();
    vi.stubGlobal("fetch", answer(200));
    await api("POST", "/api/runners/repos/" + ID + "/move", {});
    expect(seen).toHaveBeenCalledTimes(4);
    expect(PLACEMENT_EVENT).toBe("fulc:placement-changed");
    expect(REPO_A).toBeTruthy();
  });
});
