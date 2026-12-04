import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ClaimReply, DEPLOY_ORDER_CLAIM_PATH, DEPLOY_ORDER_REPORT_PATH, MEMORY_PROPOSALS_PATH, PLANE_MERGE_CLAIM_PATH, PLANE_MERGE_REPORT_PATH, PLANE_MERGE_VERIFY_PATH, PLANE_PUSH_PAIRING_PATH, PLANE_PUSH_REPORT_PATH, PLANE_PUSH_TOKEN_PATH } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { seedVerifyRow } from "@fx/db/test/helpers/verifyRows.js";
import {
  CLAIM_PATH, claimRun, deployOrderClaimRun, deployOrderReportRun, memoryProposalsRun, planeMergeClaimRun, planeMergeReportRun, planeMergeVerifyRun, planePushPairingRun, planePushReportRun, planePushTokenRun,
  requireRunnerSurface, runnerSurfaceOn, toResponse, verifyRunnerRequest,
  type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse, type RunnerLeaseOps,
} from "../src/index.js";
import { harness, newKey, registerKey, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] D#893 PR-5a: the surface gate of the runner door. Runner-signed routes of a cloud-only surface are refused with 404 `surface_off` once the signature has named the
 * runner and before anything is written (no nonce row, no request-budget bump); the shared claim route is never refused, but hands out no run of a cloud-only kind
 * (and signals no merge or deploy order) to an account without the pipeline surface. Real Postgres, the real verifier.
 */
type Run = (deps: RunnerCloudDeps, req: RunnerHttpRequest) => Promise<RunnerHttpResponse>;
const GATED: ReadonlyArray<readonly [string, Run, string]> = [
  [PLANE_PUSH_TOKEN_PATH, planePushTokenRun, "pipeline"],
  [PLANE_PUSH_PAIRING_PATH, planePushPairingRun, "pipeline"],
  [PLANE_MERGE_CLAIM_PATH, planeMergeClaimRun, "pipeline"],
  [PLANE_MERGE_VERIFY_PATH, planeMergeVerifyRun, "pipeline"],
  [DEPLOY_ORDER_CLAIM_PATH, deployOrderClaimRun, "pipeline"],
  [MEMORY_PROPOSALS_PATH, memoryProposalsRun, "memory"],
];

describe("the surface gate of the runner door [pg]", () => {
  let h: Harness;
  let A: SeedRefs;
  let B: SeedRefs;
  let key: TestKey;
  let runnerId: string;
  const engineOnly = async (): Promise<boolean> => false;
  const allOn = async (): Promise<boolean> => true;
  const nonce = (): string => `surface-gate-${randomUUID()}`;
  const count = async (sql: string, args: unknown[]): Promise<number> => Number((await h.admin.query<{ n: string }>(sql, args)).rows[0]!.n);
  const nonces = () => count("SELECT count(*) AS n FROM runner_request_nonces WHERE runner_id = $1", [runnerId]);
  const budgets = () => count("SELECT count(*) AS n FROM rate_limit_windows WHERE bucket_key LIKE $1", [`session:${A.accountId}:runner-req.${runnerId}%`]);

  beforeAll(async () => {
    h = await harness();
    A = await seedAccount(h.admin, randomUUID());
    B = await seedAccount(h.admin, randomUUID());
    key = newKey();
    runnerId = await registerKey(h.admin, A.accountId, A.userId, key);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.admin.query("DELETE FROM runner_request_nonces WHERE runner_id = $1", [runnerId]);
    await h.admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE $1", [`session:${A.accountId}:runner-req.%`]);
  });

  describe.each(GATED)("%s", (path, run, surface) => {
    const call = (over: Partial<RunnerCloudDeps>, k: TestKey = key) => toResponse(() => run(h.deps({ routeSurface: surface, ...over }), signed(k, path, {}, { nonce: nonce() })));

    it(`is refused 404 surface_off while ${surface} is off, with a fixed answer that names no surface, and writes nothing`, async () => {
      const res = await call({ surfaceOn: engineOnly });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: "surface_off", message: "This feature is not part of your workspace yet." } });
      expect(JSON.stringify(res.body)).not.toMatch(/pipeline|memory/);
      expect(await nonces()).toBe(0);
      expect(await budgets()).toBe(0);
    });

    it("is refused when no reader is configured (fail closed), and a reader that throws is an error, never an on", async () => {
      expect((await call({ surfaceOn: undefined })).status).toBe(404);
      expect((await call({ surfaceOn: null })).status).toBe(404);
      const broken = await call({ surfaceOn: async () => { throw new Error("db down"); } });
      expect(broken.status).toBe(500);
      expect(await nonces()).toBe(0);
    });

    it(`goes through to its own handler while ${surface} is on: the refusal is not surface_off and the nonce is recorded`, async () => {
      const res = await call({ surfaceOn: allOn });
      expect((res.body as { error?: { code?: string } }).error?.code).not.toBe("surface_off");
      expect(await nonces()).toBe(1);
    });

    it("asks about the runner's own account, and about this route's surface", async () => {
      const asked: Array<[string, string]> = [];
      await call({ surfaceOn: async (account, s) => (asked.push([account, s]), true) });
      expect(asked).toEqual([[A.accountId, surface]]);
      // Account B has the surface and account A does not: A's runner is refused whatever B holds.
      expect((await call({ surfaceOn: async (account) => account === B.accountId })).status).toBe(404);
    });

    it("an unsigned or mis-signed call is still 401, so the 404 tells nothing to a caller who is not a registered runner", async () => {
      const res = await toResponse(() => run(h.deps({ routeSurface: surface, surfaceOn: engineOnly }), signed(newKey(), path, {}, { nonce: nonce() })));
      expect(res.status).toBe(401);
    });
  });

  it("the report routes are finish paths: never asked, never refused, even with the pipeline off", async () => {
    for (const [path, run] of [[PLANE_PUSH_REPORT_PATH, planePushReportRun], [PLANE_MERGE_REPORT_PATH, planeMergeReportRun], [DEPLOY_ORDER_REPORT_PATH, deployOrderReportRun]] as const) {
      const asked: string[] = [];
      const res = await toResponse(() => run(h.deps({ surfaceOn: async (_a, s) => (asked.push(s), false) }), signed(key, path, {}, { nonce: nonce() })));
      expect((res.body as { error?: { code?: string } }).error?.code, path).not.toBe("surface_off");
      expect(asked, path).toEqual([]);
    }
  });

  it("a route with no surface, an engine route and an always route are never asked and never refused, even with no reader", async () => {
    const verify = (routeSurface?: string) => verifyRunnerRequest(h.deps({ surfaceOn: undefined, ...(routeSurface === undefined ? {} : { routeSurface }) }), "/api/runner/hello", signed(key, "/api/runner/hello", {}, { nonce: nonce() }), { replay: "none" });
    for (const s of [undefined, "engine", "always"]) expect(await verify(s)).toMatchObject({ runnerId });
    await expect(requireRunnerSurface({ surfaceOn: undefined }, A.accountId, "engine")).resolves.toBeUndefined();
    expect(await runnerSurfaceOn({ surfaceOn: undefined }, A.accountId, "pipeline")).toBe(false);
    expect(await runnerSurfaceOn({ surfaceOn: async () => true }, A.accountId, "pipeline")).toBe(true);
  });

  describe("the run-kind gate of the claim", () => {
    const claimed: Array<{ pipelineRuns?: boolean }> = [];
    const leases = (): RunnerLeaseOps => ({
      claimRunnerRun: async (input: { pipelineRuns?: boolean }) => (claimed.push(input), { kind: "idle" as const, retryAfter: 60 }),
    } as unknown as RunnerLeaseOps);
    const claim = async (surfaceOn: RunnerCloudDeps["surfaceOn"]) => {
      await h.admin.query("DELETE FROM runner_claim_stamps WHERE runner_id = $1", [runnerId]);
      return toResponse(() => claimRun(h.deps({ leases: leases(), surfaceOn }), signed(key, CLAIM_PATH, {}, { nonce: nonce() })));
    };
    beforeEach(() => void (claimed.length = 0));

    it("is never refused by route: an engine-only account still gets the 200 idle answer, and the worker is told to hand out engine kinds only", async () => {
      const res = await claim(engineOnly);
      expect(res.status).toBe(200);
      expect(ClaimReply.safeParse(res.body).success).toBe(true);
      expect(claimed).toEqual([expect.objectContaining({ accountId: A.accountId, runnerId, pipelineRuns: false })]);
    });

    it("tells the worker pipeline runs are allowed only when the account has the pipeline surface; no reader and a reader of other surfaces are off", async () => {
      await claim(allOn);
      await claim(undefined);
      await claim(async (_account, s) => s !== "pipeline");
      expect(claimed.map((c) => c.pipelineRuns)).toEqual([true, false, false]);
    });

    it("signals a waiting deploy order only to an account that has the pipeline surface", async () => {
      await h.admin.query("UPDATE runners SET allowed_repo_ids = ARRAY[$2]::uuid[] WHERE id = $1", [runnerId, A.repoId]);
      await h.admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, '{deploy_order_v1}') ON CONFLICT (runner_id) DO UPDATE SET capabilities = '{deploy_order_v1}'", [runnerId, A.accountId]);
      await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
      await h.admin.query("INSERT INTO verify_deploy_orders (account_id, repo_id, verify_row_id, merge_sha, deadline_at) VALUES ($1, $2, $3, $4, $5)", [A.accountId, A.repoId, await seedVerifyRow(h.admin, A), "b".repeat(40), new Date(Date.now() + 3_600_000)]);
      expect((await claim(allOn)).body).toMatchObject({ deploy_order: true });
      expect((await claim(engineOnly)).body).not.toHaveProperty("deploy_order");
      await h.admin.query("UPDATE verify_deploy_orders SET state = 'cancelled', finished_at = now() WHERE account_id = $1", [A.accountId]);
    });
  });
});
