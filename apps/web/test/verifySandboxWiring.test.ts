import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateWorkerOptions } from "@fx/worker";
import { verifySavesOn } from "@fx/api/src/verifyClasses.js";
import { verifyExcusedNames } from "@fx/api/src/verifyExcusedNames.js";
import { verifyFirewallRoutes } from "@fx/api/src/verifyFirewallRoutes.js";
import { bypassSecretFor, ownHosts } from "@fx/webhooks";
import { getWorker, setWorkerWiringForTests } from "../lib/worker";

/** D#6 P5: production hands the worker everything a sandbox check needs. Without it a repository with no runner would stay `no_browser`. */
describe("the sandbox check as production wires it", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    setWorkerWiringForTests();
  });

  it("passes the sandbox hooks and the sandbox verdict", async () => {
    vi.stubEnv("VERCEL_TEAM_ID", "team_1");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_1");
    let options: CreateWorkerOptions | undefined;
    setWorkerWiringForTests({ createWorker: async (o) => ((options = o), {} as never) });
    await getWorker();
    const stage = options!.verifyStage!;
    expect(stage.sandbox).toEqual({ ownHosts, bypassSecretFor, routes: verifyFirewallRoutes, excused: verifyExcusedNames, saves: verifySavesOn });
    // An envelope that is not this run's record is refused by the sandbox's rules, not read as a runner's answer.
    expect(stage.run!.sandboxOutcome!([], { journeys: [] }, { runId: "r", origin: "https://app.example.test", testAccountLabel: "octo" }).input).toEqual({ status: "unverified", reason: "envelope_rejected" });
  });
});
