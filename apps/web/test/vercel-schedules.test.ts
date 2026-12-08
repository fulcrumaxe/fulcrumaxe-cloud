import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * D#454 H3c: pins the sweep schedules in the `schedules` map of apps/web/vercel.json (migrated from the legacy `crons` list; same paths and cron expressions). The sweeps used to run every minute, which kept
 * the staging Neon compute awake; the schedules below are the agreed cadence, and the marker gate
 * (packages/core pendingWork.ts) is what lets most ticks end without a connection. Written by hand, not derived from
 * the file. It checks the entries and the file's shape.
 */
const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons?: unknown; schedules: Record<string, { path: string; schedule: string; requestMethod?: string }> };
const list = Object.values(config.schedules);

const EXPECTED: Record<string, string> = {
  "/api/cron/api-sweep": "*/5 * * * *",
  "/api/cron/run-action-sweep": "*/5 * * * *",
  "/api/cron/compute-settle-sweep": "*/10 * * * *",
};

/** The twelve entries of the legacy `crons` list, in order, as [route name, cron expression]. */
const OLD_CRONS: Array<[string, string]> = [
  ["api-sweep", "*/5 * * * *"],
  ["run-action-sweep", "*/5 * * * *"],
  ["compute-settle-sweep", "*/10 * * * *"],
  ["runner-sweeper", "*/5 * * * *"],
  ["invariant-sweep", "* * * * *"],
  ["handoff-sweep", "* * * * *"],
  ["reconcile", "7,22,37,52 * * * *"],
  ["stage-resume-sweep", "*/15 * * * *"],
  ["setup-request-check", "* * * * *"],
  ["branch-cleanup", "*/5 * * * *"],
  ["proposal-verify-sweep", "*/15 * * * *"],
  ["merge-queue-sweep", "* * * * *"],
];

describe("apps/web/vercel.json", () => {
  it.each(Object.entries(EXPECTED))("%s runs on %s", (path, schedule) => {
    expect(list.filter((c) => c.path === path)).toEqual([{ path, schedule, requestMethod: "GET" }]);
  });

  it("the runner sweeper (D#6 R2b, C14 section 4) runs every 5 minutes through the shared pending-work gate: every timer is a 'not before' rule, so the cadence only adds up to 5 minutes of delay", () => {
    expect(list.filter((c) => c.path === "/api/cron/runner-sweeper")).toEqual([{ path: "/api/cron/runner-sweeper", schedule: "*/5 * * * *", requestMethod: "GET" }]);
  });

  it("the run handoff sweep (D#599 HO-2b) fires every minute and makes two passes 30 s apart, behind its own pending-work marker, so its deadline is kept to the Spec's 30 s while an idle platform opens no connection", () => {
    expect(list.filter((c) => c.path === "/api/cron/handoff-sweep")).toEqual([{ path: "/api/cron/handoff-sweep", schedule: "* * * * *", requestMethod: "GET" }]);
  });

  it("the parked-stage sweep (D#483 S5-k1b) runs every 15 minutes, behind its own pending-work marker: a limit pause is picked up within one pass of the limit rising", () => {
    expect(list.filter((c) => c.path === "/api/cron/stage-resume-sweep")).toEqual([{ path: "/api/cron/stage-resume-sweep", schedule: "*/15 * * * *", requestMethod: "GET" }]);
  });

  it("the setup-request check (D#598 P8b) fires every minute behind its own pending-work marker, so a request with a check is looked at at the interval its copy states while an idle platform opens no connection", () => {
    expect(list.filter((c) => c.path === "/api/cron/setup-request-check")).toEqual([{ path: "/api/cron/setup-request-check", schedule: "* * * * *", requestMethod: "GET" }]);
  });

  it("the branch cleanup (D#598 P1f-5d) fires every 5 minutes behind its own pending-work marker: it removes branches of items that are already final, its own retry is 15 minutes and its stale pull-request read is per item every 10, so the cadence only adds up to 5 minutes", () => {
    expect(list.filter((c) => c.path === "/api/cron/branch-cleanup")).toEqual([{ path: "/api/cron/branch-cleanup", schedule: "*/5 * * * *", requestMethod: "GET" }]);
  });

  it("the claim verifier sweep (D#483 S4-b2b) runs every 15 minutes, behind its own pending-work marker; one pass at a time holds the sweep's advisory lock", () => {
    expect(list.filter((c) => c.path === "/api/cron/proposal-verify-sweep")).toEqual([{ path: "/api/cron/proposal-verify-sweep", schedule: "*/15 * * * *", requestMethod: "GET" }]);
  });

  it("the merge queue sweep (D#519 MQ3-b) fires every minute behind its own pending-work marker: a waiting CI or a lost webhook is picked up within a minute of the marker, and an idle platform opens no connection", () => {
    expect(list.filter((c) => c.path === "/api/cron/merge-queue-sweep")).toEqual([{ path: "/api/cron/merge-queue-sweep", schedule: "* * * * *", requestMethod: "GET" }]);
  });

  it("changes nothing else: a schedules map (each entry a path, a schedule and GET, no timezone or jitter, no sweep at every minute) and the workflow step's function limit (pinned in stepMaxDuration.test.ts)", () => {
    expect(Object.keys(config)).toEqual(["functions", "schedules"]);
    expect(config.crons).toBeUndefined(); // keeping both would run every route twice
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(["path", "requestMethod", "schedule"]);
    for (const path of [...Object.keys(EXPECTED), "/api/cron/runner-sweeper", "/api/cron/stage-resume-sweep", "/api/cron/proposal-verify-sweep", "/api/cron/branch-cleanup"]) expect(list.find((c) => c.path === path)?.schedule).not.toBe("* * * * *");
  });

  it("is exactly the old crons list, each schedule named after its route, every one a GET to a route file that exports GET", () => {
    expect(config.schedules).toEqual(
      Object.fromEntries(OLD_CRONS.map(([name, schedule]) => [name, { schedule, path: `/api/cron/${name}`, requestMethod: "GET" }])),
    );
    for (const [name, entry] of Object.entries(config.schedules)) {
      expect(entry.path).toBe(`/api/cron/${name}`);
      expect(entry.requestMethod).toBe("GET");
      const route = readFileSync(new URL(`../app/api/cron/${name}/route.ts`, import.meta.url), "utf8");
      expect(route, name).toMatch(/export (async function|const) GET\b/);
    }
  });
});
