/**
 * The rehearsal: a whole pipeline run without a model, a network or a hand on it. It fails when nothing moves any more, or when a limit, a state or an amount is
 * wrong after any step. A new case is a row in CASES. Run with `pnpm --filter web test:rehearsal`; it is not part of the ordinary test run.
 */
import { generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { guardedPools } from "@fx/db/test/support/pool-teardown.js";
import { rehearse, world, type Database, type Item, type Scenario } from "./drive";

interface Case {
  name: string;
  scenario: Scenario;
  /** What a person and the agents are expected to do, in order; left out where the order is the product's to choose. */
  happens?: string[];
}

// The Workflow service: a plain promise per workflow, with sleeps and hooks the driver controls.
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
// Every pool the app makes for itself is kept, so it can be closed before the database goes.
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

const one: Item = { key: "A", category: "small", changes: "own" };
const opened = ["person approves proposal A", "push A1", "publish A pr_opened"];

const FIVE: Item[] = [
  { key: "A", category: "small", changes: "own" },
  { key: "B", category: "small", changes: "shared" },
  { key: "C", category: "small", changes: "shared" },
  { key: "D", category: "small", changes: "migration" },
  { key: "E", category: "small", changes: "migration" },
];

const CASES: Case[] = [
  { name: "a small item goes through", scenario: { items: [one] }, happens: opened },
  // An item whose Spec a person approves, because only such an item asks the platform's own setting before it repairs anything.
  {
    name: "the first publish of an approved item is refused by the scan",
    scenario: { items: [{ ...one, category: "feature" }], refusedPublishes: 1 },
    happens: ["person approves proposal A", "person approves the Spec of A", "push A1", "publish refused by the scan", "push A2", "publish A pr_opened"],
  },
  { name: "CI is red once", scenario: { items: [one], redCi: 1 }, happens: [...opened, "push A2", "publish A updated"] },
  { name: "a reviewer asks for one change", scenario: { items: [{ ...one, reviewerAsks: true }] }, happens: [...opened, "review of A asks for a change", "push A2", "publish A updated"] },
  { name: "both default branches move during the review", scenario: { items: [one], mainsMove: true } },
  { name: "webhooks come twice, and one late", scenario: { items: [one], badDelivery: true } },
  { name: "CI takes a while and mergeability is unknown at first", scenario: { items: [one], slowCi: true }, happens: [...opened, "CI finishes"] },
  // No race at all: the second item is built after the first one's change is on the public main only.
  { name: "a second item changes a file the first one already merged", scenario: { items: [FIVE[1]!, FIVE[2]!], buildsAtOnce: 1 } },
  // The way a round runs: five at once on one pair, every public pull request open before CI lets any of them merge. B and C change one file (cleanly); D and E each
  // bring a migration with the same number.
  { name: "five items at once", scenario: { items: FIVE, buildsAtOnce: 5, ciWaitsForAll: true } },
  { name: "five items at once, private main kept in step", scenario: { items: FIVE, buildsAtOnce: 5, ciWaitsForAll: true, privateSynced: true } },
  // The limits a new account has (two builds per repository), and CI that answers at once: a later item publishes after a sibling has already merged.
  { name: "five items, two at a time", scenario: { items: FIVE } },
  { name: "five items, two at a time, private main kept in step", scenario: { items: FIVE, privateSynced: true } },
];

describe("rehearsal: items of a pair, from a typed approval to merged [pg]", { timeout: 600_000 }, () => {
  let pg: EphemeralPostgres;
  const pools = guardedPools();
  let adminPool: Pool;
  let admin: PoolClient;
  let db: Database;
  const realTimeout = global.setTimeout;

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: "fx_rehearsal", tmpPrefix: "fx-rehearsal-" });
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
      // A key made for this run only: without one the sweep that closes the private pull request is switched off.
      FX_GIT_TICKET_SIGNING_KEY_PEM: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      FX_GIT_TICKET_KEY_ID: "rehearsal",
    };
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    // No App credentials exist here, so the platform's bot is on the intake allowlist, the other list of trusted authors.
    (await import("../../lib/github/intakeTrust")).setIntakeAllowlistForTests(["fulcrumaxe[bot]"]);
    // Two sweeps wait 30 s between their two passes. That wait is the product's and is cut short here; every other timer keeps its length.
    global.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => realTimeout(fn, ms === 30_000 && new Error().stack!.includes("app/api/cron/") ? 0 : ms, ...(rest as []))) as typeof setTimeout;
  }, 240_000);

  afterAll(async () => {
    global.setTimeout = realTimeout;
    admin?.release();
    try {
      // Ends the pools this file made; then the app's own, with a bound: a run that failed half way can still hold a client.
      await pools.stop(() => undefined);
      const own = appPools.filter((p) => !(p as { ending?: boolean }).ending).map((p) => p.end().catch(() => undefined));
      await Promise.race([Promise.all(own), new Promise((done) => realTimeout(done, 3_000))]);
    } finally {
      pg?.cleanup();
    }
  }, 60_000);

  it.each(CASES.map((c, n) => ({ ...c, n })))("$name", async ({ n, scenario, happens }) => {
    const out = await rehearse(db, n, scenario);
    // One line per item, whether or not it got there.
    process.stdout.write(`\n[${CASES[n]!.name}]\n${out.lines.join("\n")}\n`);
    if (process.env.REHEARSAL_LOG === "1") process.stdout.write(`${out.at}\n`);
    expect(out.done, out.at).toBe(true);
    if (happens) expect(out.did).toEqual(happens);
    // Both pull requests of every item are finished: the public one merged, the private one closed by the sweep.
    expect(out.state.pulls.filter((p) => p.endsWith(":open"))).toEqual([]);
    // Each item's own change is on the public default branch, and no sibling's merge took it away again.
    for (const item of scenario.items) {
      const pushed = out.did.filter((d) => d.startsWith(`push ${item.key}`)).length;
      if (item.changes === "shared") expect(out.files["src/shared.ts"]).toContain(`line${item.key} = ${pushed}`);
      else if (item.changes === "own") expect(out.files[`src/${item.key.toLowerCase()}.ts`]).toContain(`= ${pushed}`);
    }
    // Every migration on the public branch has its own number.
    const numbers = Object.keys(out.files).flatMap((f) => /^migrations\/(\d+)_/.exec(f)?.[1] ?? []);
    expect(new Set(numbers).size, `migration numbers: ${numbers.join(", ")}`).toBe(numbers.length);
    // Runs were charged, so the limit check had something to hold.
    for (const spent of out.state.spent) expect(spent).toBeGreaterThan(0);
    expect(out.state.items.flatMap((i) => i.runs).filter((r) => /:(queued|running|starting)\b/.test(r))).toEqual([]);
  });
});
