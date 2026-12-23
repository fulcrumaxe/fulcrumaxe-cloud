import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { APP_SUBSCRIPTIONS } from "../../../../packages/github/src/appSubscription.js";

/** The production wiring hands the run's call meter to the lifecycle function, so an un-suspend re-sync is counted. */
const captured: {
  apply?: (change: unknown, meter: unknown) => Promise<void>;
  subscriptionGaps?: (kind: string, appBody: unknown) => { missingEvents: string[]; missingPermissions: string[]; unreadable: string[] } | null;
} = {};
const lifecycle = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock("@fx/db/src/pool", () => ({ createPool: () => ({}) }));
vi.mock("@fx/github", () => ({
  loadAppCredentials: () => () => ({ appId: "1", privateKeyPem: "k" }),
  mintAppJwt: () => "jwt",
  recordInstallationLifecycle: (...args: unknown[]) => lifecycle(...args),
}));
vi.mock("@fx/reconcile", () => ({
  createGithubAppApi: () => ({}),
  createGithubInstallationsJob: (deps: { apply: typeof captured.apply; subscriptionGaps: typeof captured.subscriptionGaps }) => (
    (captured.apply = deps.apply), (captured.subscriptionGaps = deps.subscriptionGaps), { name: "github_installations" }
  ),
}));
vi.mock("./repoSync", () => ({ buildSyncRepos: () => async () => undefined }));

describe("githubInstallationsJobFromEnv", () => {
  beforeEach(() => {
    process.env.DATABASE_URL_APP_USER = "postgres://unused";
    lifecycle.mockClear();
  });

  it("passes the run's meter, unchanged, as the fourth argument of recordInstallationLifecycle", async () => {
    const { githubInstallationsJobFromEnv } = await import("./installationReconcile");
    githubInstallationsJobFromEnv({} as Pool, () => undefined);
    const meter = { take: () => true };
    await captured.apply!({ kind: "team", ghInstallationId: 7, action: "unsuspend" }, meter);
    const args = lifecycle.mock.calls[0] as unknown[];
    expect(args[1]).toBe("team");
    expect(args[2]).toEqual({ action: "unsuspend", installation: { id: 7 } });
    expect(args[3]).toBe(meter);
  });

  it("wires the shared comparator: a team body omitting the CI events names exactly those three as missing", async () => {
    const { githubInstallationsJobFromEnv } = await import("./installationReconcile");
    githubInstallationsJobFromEnv({} as Pool, () => undefined);
    const gaps = captured.subscriptionGaps!("team", {
      events: APP_SUBSCRIPTIONS.team.events.filter((e: string) => !["check_run", "check_suite", "status"].includes(e)),
      permissions: { ...APP_SUBSCRIPTIONS.team.permissions },
    });
    expect(gaps?.missingEvents).toEqual(["check_run", "check_suite", "status"]);
  });
});
