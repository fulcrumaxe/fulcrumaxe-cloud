// apps/workspace/test/team-startfail.test.mjs
//
// The Team app's "start failed" row. The cloud sends one fact per repo, `start_failed: {code, reason, at} | null`, from the repo's newest session job. The sentence is chosen
// here by the closed code and reason (never the server's text), a missing time reads "no figure", and a list without the fact shows no row.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { REPOS_URL, SETTINGS_URL, createTeam, createTeamApi, describe as describeState, readRepos } from "../apps/team/team-model.js";
import { START_WORDS, readStartFailed, startFailedText } from "../apps/team/team-operate.js";
import { REPO_A, makeFixtures } from "./fixtures/team/fixtures.mjs";

const NOW = Date.parse("2026-11-16T15:00:00.000Z");
const F = makeFixtures(NOW);
const e = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });
const strings = (v) => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const sf = (code, reason = null, at = "2026-11-16T14:55:00.000Z") => ({ code, reason, at });

async function starting(startFailed) {
  const routes = { ["GET " + SETTINGS_URL]: F.settings({ can_edit: true, operate_enabled: true }), ["GET " + REPOS_URL]: F.list([F.repo({ operate_enabled: true, start_failed: startFailed })]) };
  const call = vi.fn(async (method, path) => {
    const r = routes[method + " " + path];
    if (r === undefined) {
      if (path.includes("/agents") || path.includes("/lanes") || path.includes("/gates") || path.includes("/log") || path.includes("/stats") || path.includes("/usage")) return F.envelope([]);
      if (path.endsWith("/plan")) return null;
      if (path.includes("/commands")) return F.commands([]);
      if (path.includes("/decision-settings")) return F.dials();
      throw e(404, "not_found");
    }
    return r;
  });
  const t = createTeam({ client: createTeamApi(call), setTimer: () => 1, clearTimer: () => {}, setRepeat: () => 1, clearRepeat: () => {}, now: () => NOW });
  await t.load();
  t.view = () => describeState(t.state, NOW);
  return t;
}

describe("the start_failed fact", () => {
  it("is read as the closed shape, and a repo without it has none", () => {
    for (const v of [null, undefined, "x", []]) expect(readStartFailed(v)).toBeNull();
    expect(readStartFailed(sf("job_expired"))).toEqual({ code: "job_expired", reason: "", at: "2026-11-16T14:55:00.000Z" });
    expect(readStartFailed({ code: "Not A Word", reason: 5, at: 3 })).toEqual({ code: "", reason: "", at: "" });
    expect(readRepos([{ repo_id: REPO_A, full_name: "a/b" }])[0].startFailed).toBeNull();
  });

  it("chooses the sentence by the code, then the reason, else the plain sentence", () => {
    expect(startFailedText(readStartFailed(sf("job_expired")))).toBe("The engine didn't start (the machine didn't pick up the start in time).");
    expect(startFailedText(readStartFailed(sf("job_silent")))).toBe("The engine didn't start (the machine went quiet).");
    expect(startFailedText(readStartFailed(sf("engine_start_failed", "vm_boot_failed")))).toBe("The engine didn't start (the sandbox didn't start).");
    expect(startFailedText(readStartFailed(sf("something_new", "another_new")))).toBe("The engine didn't start.");
    expect(startFailedText(readStartFailed(sf(null)))).toBe("The engine didn't start.");
  });
});

describe("a start refused because Ubuntu's bubblewrap profile blocks the sandbox (D#587)", () => {
  // The runner's own word, read from where the runner defines it (sandboxFix.ts; nestedProbe.ts re-exports it): the page must say what the runner reports, not a word it was told once.
  const runnerWord = /export const APPARMOR_BWRAP_PROFILE = "([a-z_]+)";/.exec(readFileSync(new URL("../../../packages/fx-runner/src/sandbox/sandboxFix.ts", import.meta.url), "utf8"))?.[1];
  const runnerStart = readFileSync(new URL("../../../packages/fx-runner/src/engineSession/lifecycle.ts", import.meta.url), "utf8");

  it("is the runner's word, and it fits the closed pattern the cloud stores a failure reason under", () => {
    expect(runnerWord).toBe("apparmor_bwrap_profile");
    expect(runnerWord).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
    // the runner reports it as the reason of a failed sandbox boot
    expect(runnerStart).toContain('"vm_boot_failed"');
    expect(runnerStart).toContain("APPARMOR_BWRAP_PROFILE");
  });

  it("says the cause and the next step, not only that the sandbox did not start (the reason wins over the plain code)", () => {
    const text = startFailedText(readStartFailed(sf("vm_boot_failed", runnerWord)));
    expect(text).toBe("The engine didn't start (Ubuntu's AppArmor profile for bubblewrap blocks the engine's sandbox on this machine; run fx-runner doctor there for the fix).");
    // any other reason of the same code keeps the plain sentence, as before
    expect(startFailedText(readStartFailed(sf("vm_boot_failed", "guest")))).toBe("The engine didn't start (the sandbox didn't start).");
  });
});

describe("the row in the operate view", () => {
  it("shows an expired start in words with its time, and nothing when the newest start did not fail", async () => {
    const t = await starting(sf("job_expired"));
    const v = t.view().startFail;
    expect(v).toMatchObject({ id: REPO_A, chip: START_WORDS.chip, text: "The engine didn't start (the machine didn't pick up the start in time)." });
    expect(v.time).toMatch(/^Time: \d\d:\d\d$/);
    for (const s of strings(v)) expect(s).not.toMatch(/\bnull\b|undefined|NaN/);
    expect((await starting(null)).view().startFail).toBeNull();
  });

  it("reads a missing time as no figure", async () => {
    expect((await starting(sf("job_expired", null, ""))).view().startFail.time).toBe("Time: no figure");
    expect((await starting(sf("job_expired", null, "not a time"))).view().startFail.time).toBe("Time: no figure");
  });

  it("keeps markup out: a hostile field reads as no word (the nodes are text, drawn by h(), and the page is driven in e2e)", async () => {
    expect(readStartFailed({ code: "<img src=x onerror=alert(1)>", reason: "<b>", at: "<script>" })).toEqual({ code: "", reason: "", at: "<script>" });
  });
});
