/**
 * The rehearsal for a split item: the planner splits one item into planned pull requests, parts wait for one another, each merges (squashed), and the item closes
 * itself. The pair is the same as in paired.rehearsal.ts; what is particular to a split item is in splitHooks.ts.
 */
import { generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { guardedPools } from "@fx/db/test/support/pool-teardown.js";
import { runTicks, setUpWorld, world, type Database } from "./drive";
import { createFakeHostedPort } from "./publicRepo";
import { partPaths, HELD_STEPS, SPLIT_ITEM, splitHooks, type Part, type SplitCase } from "./splitHooks";

vi.mock("workflow", () => ({
  sleep: () => world.scheduler!.sleep(),
  createHook: (o: { token: string }) => world.scheduler!.createHook(o),
  getStepMetadata: () => ({ attempt: 1 }),
  FatalError: class extends Error {},
}));
vi.mock("workflow/api", () => ({
  start: (fn: never, args: unknown[]) => world.scheduler!.start(fn, args),
  resumeHook: (token: string, payload: unknown) => world.scheduler!.resumeHook(token, payload),
}));
// The app asks GitHub for its own bot's login with its private key, over a pinned connection of its own: answered here, and that connection refuses everything.
vi.mock("../../lib/github/installationHttp", async (original) => ({
  ...(await original<typeof import("../../lib/github/installationHttp")>()),
  readRepoAppLogin: async () => (await import("./github")).APP_LOGIN,
  createPinnedAppFetch: () => async () => {
    throw new Error("the rehearsal has no network");
  },
}));
// Whether a merged change has reached private main is asked of the public pull request through the hosted port the app builds for itself. The driver replaces
// only the publish step's copy of that port, so without this the question goes to the real connection, fails, and a part that needs another never starts.
const hostedHolder = vi.hoisted(() => ({ port: undefined as Record<string, (...args: unknown[]) => unknown> | undefined }));
vi.mock("../../lib/github/planePushHosted", async (original) => ({
  ...(await original<typeof import("../../lib/github/planePushHosted")>()),
  createLivePlanePushPort: () => new Proxy({}, { get: (_target, name: string) => (...args: unknown[]) => hostedHolder.port![name]!(...args) }),
}));
// A split item closes only after nothing has happened in it for a quarter of an hour. That rule is asked as if the quarter hour had passed; every other part of it
// is the product's, and the move to `closed` is still dated by the real clock.
vi.mock("@fx/core/src/work-items/splitComplete.js", async (original) => {
  const real = await original<typeof import("@fx/core/src/work-items/splitComplete.js")>();
  return { ...real, readSplitState: (...[client, accountId, parentId, now, lock]: Parameters<typeof real.readSplitState>) => real.readSplitState(client, accountId, parentId, now + real.SPLIT_SETTLE_MS, lock) };
});
const appPools = vi.hoisted(() => [] as Array<{ end(): Promise<void> }>);
vi.mock("@fx/db/src/pool", async (original) => {
  const real = await original<typeof import("@fx/db/src/pool")>();
  return {
    ...real,
    createPool: (url: string, overrides?: Parameters<typeof real.createPool>[1]) => {
      const pool = real.createPool(url, overrides);
      appPools.push(pool);
      return pool;
    },
  };
});

const independent: Part[] = [{ key: "api", dependsOn: [] }, { key: "page", dependsOn: [] }];
const inTurn: Part[] = [{ key: "api", dependsOn: [] }, { key: "page", dependsOn: ["api"] }];

const CASES: Array<{ name: string; split: SplitCase }> = [
  { name: "a part waits until the part it needs has merged and arrived", split: { parts: inTurn } },
  { name: "a person puts a file back and merges: the next part still starts", split: { parts: inTurn, handEdit: "api" } },
  { name: "a person merges before the review is recorded: nothing it asked for is lost", split: { parts: inTurn, handEdit: "api", followUpFrom: "api" } },
  { name: "two independent parts merge and the item closes", split: { parts: independent } },
  { name: "a follow-up from a review is built after the parts, and only then the item closes", split: { parts: inTurn, followUpFrom: "api", holdFollowUp: true } },
];

describe("rehearsal: a split item, from a typed approval to every part merged [pg]", { timeout: 600_000 }, () => {
  let pg: EphemeralPostgres;
  const pools = guardedPools();
  let adminPool: Pool;
  let admin: PoolClient;
  let db: Database;
  const realTimeout = global.setTimeout;

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: "fx_rehearsal_split", tmpPrefix: "fx-rehearsal-split-" });
    adminPool = pools.create(pg.url);
    await runMigrations(adminPool);
    await createRunWriterTestLogin(pg.url);
    admin = await adminPool.connect();
    db = { pg, admin, adminPool, appPool: pools.create(pg.appUserUrl), createPool: (url) => pools.create(url) };
    const settings = {
      DATABASE_URL_APP_USER: pg.appUserUrl,
      DATABASE_URL_PLATFORM_OPS: pg.platformOpsUrl,
      DATABASE_URL_RUN_WRITER: runWriterUrlFrom(pg.appUserUrl),
      CRON_SECRET: "rehearsal-cron",
      VERCEL_TEAM_ID: "team_rehearsal",
      VERCEL_PROJECT_ID: "prj_rehearsal",
      FX_PLANE_PUSH_IDENTITY_NAME: "Fulcrumaxe Bot",
      FX_PLANE_PUSH_IDENTITY_EMAIL: "bot@example.test",
      FX_GH_FORWARD_SUFFIX: "fixture.test",
      FX_GH_FORWARD_HOST: "gh-proxy.fixture.test",
      FX_GIT_TICKET_SIGNING_KEY_PEM: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      FX_GIT_TICKET_KEY_ID: "rehearsal",
    };
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    (await import("../../lib/github/intakeTrust")).setIntakeAllowlistForTests(["fulcrumaxe[bot]"]);
    global.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => realTimeout(fn, ms === 30_000 && new Error().stack!.includes("app/api/cron/") ? 0 : ms, ...(rest as []))) as typeof setTimeout;
  }, 240_000);

  afterAll(async () => {
    global.setTimeout = realTimeout;
    admin?.release();
    try {
      await pools.stop(() => undefined);
      const own = appPools.filter((p) => !(p as { ending?: boolean }).ending).map((p) => p.end().catch(() => undefined));
      await Promise.race([Promise.all(own), new Promise((done) => realTimeout(done, 3_000))]);
    } finally {
      pg?.cleanup();
    }
  }, 60_000);

  it.each(CASES.map((c, n) => ({ ...c, n })))("$name", async ({ n, split }) => {
    const { hooks, letPartsStart, told, followUp } = splitHooks(split);
    // Accounts and repositories are numbered apart from the paired cases'. The team's sync brings each merged change to private main; without it a part that
    // needs another never starts.
    const rig = await setUpWorld(db, 50 + n, { items: [SPLIT_ITEM], privateSynced: true }, hooks);
    hostedHolder.port = createFakeHostedPort(rig.github, rig.publicName) as never;
    await letPartsStart(rig);
    const out = await runTicks(rig);
    process.stdout.write(`\n[${CASES[n]!.name}]\n${out.lines.join("\n")}\n${out.did.join(" / ")}\n`);
    if (process.env.REHEARSAL_LOG === "1") process.stdout.write(`${out.at}\n`);
    // What a reviewer asked to have done later is kept.
    if (split.followUpFrom !== undefined) {
      const kept = await admin.query("SELECT title FROM work_item_follow_ups WHERE account_id = $1", [rig.account.accountId]);
      expect.soft(kept.rows.length, out.at).toBe(1);
    }
    // Said first, because a parent that closed too early also keeps the run from finishing.
    if (split.holdFollowUp) {
      expect.soft(followUp.heldFor, `the follow-up was held back for a while after the parts, ${out.at}`).toBeGreaterThan(HELD_STEPS);
      expect.soft(followUp.ciHeldFor, `the follow-up's CI was slow for a while, ${out.at}`).toBeGreaterThan(HELD_STEPS);
      expect.soft(followUp.parentClosedEarly,`the item closed before its follow-up had merged, ${out.at}`).toBe(false);
    }
    // The person was first: their merge came before the review had said anything.
    if (split.handEdit !== undefined && split.followUpFrom !== undefined) {
      const merged = out.did.indexOf(`person merges ${split.handEdit}`);
      expect(merged, out.at).toBeGreaterThanOrEqual(0);
      expect(out.did.indexOf(`review of ${split.followUpFrom} leaves a follow-up`), out.did.join(" / ")).toBeGreaterThan(merged);
    }
    expect(out.done, out.at).toBe(true);
    expect(out.state.pulls.filter((p) => p.endsWith(":open"))).toEqual([]);
    // No part was built on a main that lacked the change it needs.
    expect(out.did.filter((d) => d.includes("WITHOUT"))).toEqual([]);
    expect(told.filter((t) => t.endsWith(":NOT TOLD"))).toEqual([]);
    expect(told.length).toBeGreaterThan(0);
    if (split.followUpFrom !== undefined) expect(out.files["src/a-follow.ts"], out.at).toContain("= 1");
    // Each part's own change is on the public default branch; the file a person put back is as they left it.
    for (const part of split.parts) {
      const [file, note] = partPaths(part.key);
      expect(out.files[file], out.at).toContain("= 1");
      if (split.handEdit === part.key) expect(out.files[note], out.at).toBeUndefined();
      else expect(out.files[note], out.at).toContain("= 1");
    }
    // The split item itself closed.
    const parents = await admin.query("SELECT stage FROM work_items WHERE id IN (SELECT parent_id FROM work_items WHERE account_id = $1 AND planned_pr_key IS NOT NULL)", [rig.account.accountId]);
    expect(parents.rows.map((r) => r.stage), out.at).toEqual(["closed"]);
  });
});
