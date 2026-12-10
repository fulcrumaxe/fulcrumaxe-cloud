// apps/workspace/test/team-auto.test.mjs
//
// The Team settings' "Apply engine updates automatically" switch (D#587). The switch belongs to a repository that is ticked and eligible, is read when the sheet opens, and a save puts the
// shown value after the cloud's answer. Pinned: it is off until the cloud says on, nothing is drawn for a repository the cloud did not answer for (or one that is not ticked), a failed read draws
// no switch, every save and its words (on, off, refused).
import { describe, expect, it, vi } from "vitest";
import { REPOS_URL, SETTINGS_URL, createTeam, createTeamApi, describe as describeState, updateAutoUrl } from "../apps/team/team-model.js";
import { REPO_A, REPO_B, makeFixtures } from "./fixtures/team/fixtures.mjs";

const NOW = Date.parse("2026-11-16T15:00:00.000Z");
const F = makeFixtures(NOW);
const e = (status, code) => Object.assign(new Error("server text that must never be shown"), { status, code });
const flush = () => new Promise((r) => setTimeout(r, 0));

async function opened({ read = { enabled: false, can_edit: true }, save = { enabled: true, can_edit: true }, canEdit = true } = {}) {
  const log = [];
  const routes = {
    ["GET " + SETTINGS_URL]: F.settings({ can_edit: canEdit }),
    ["GET " + REPOS_URL]: F.list([F.repo({})]),
    ["GET " + updateAutoUrl(REPO_A)]: read,
    ["PUT " + updateAutoUrl(REPO_A)]: save,
  };
  const call = vi.fn(async (method, path, body) => {
    log.push([method, path, body]);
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
  t.toggleSheet();
  await flush();
  log.length = 0;
  return { t, log, view: () => describeState(t.state, NOW).sheet };
}
const row = (v, id = REPO_A) => v.repos.find((r) => r.id === id.toLowerCase());

describe("the automatic-merge switch", () => {
  it("is off when the cloud says off, and only a ticked, eligible repository has one", async () => {
    const { view } = await opened();
    expect(row(view())).toMatchObject({ autoOffer: true, autoKnown: true, auto: false });
    expect(row(view(), REPO_B)).toMatchObject({ autoOffer: false, auto: false });
  });
  it("shows on when the cloud says on", async () => {
    const { view } = await opened({ read: { enabled: true, can_edit: true } });
    expect(row(view())).toMatchObject({ autoKnown: true, auto: true });
  });
  it("draws nothing for a repository whose read failed, rather than a guess", async () => {
    const { view } = await opened({ read: e(500, "internal_error") });
    expect(row(view())).toMatchObject({ autoKnown: false, auto: false });
  });
  it("saves the shown value, says it in words, and takes the answer as the value", async () => {
    const { t, log, view } = await opened();
    await t.setAuto(REPO_A.toLowerCase(), true);
    expect(log.filter((l) => l[0] === "PUT")).toEqual([["PUT", updateAutoUrl(REPO_A), { enabled: true }]]);
    expect(row(view()).auto).toBe(true);
    expect(t.state.notice).toMatch(/merged automatically/);
    await t.setAuto(REPO_A.toLowerCase(), false);
    expect(row(view()).auto).toBe(false);
    expect(t.state.notice).toMatch(/wait for a person/);
  });
  it("keeps the old value and says why when the cloud refuses", async () => {
    const { t, view } = await opened({ save: e(403, "forbidden") });
    await t.setAuto(REPO_A.toLowerCase(), true);
    expect(row(view()).auto).toBe(false);
    expect(t.state.notice).not.toMatch(/server text/);
    expect(t.state.notice.length).toBeGreaterThan(0);
  });
});
