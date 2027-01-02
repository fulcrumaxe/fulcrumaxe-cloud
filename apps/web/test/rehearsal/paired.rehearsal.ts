/**
 * The rehearsal: a whole pipeline run without a model, a network or a hand on it. It fails when nothing moves any more, or when a limit, a state or an amount is
 * wrong after any step. A new case is a row in CASES. Run with `pnpm --filter web test:rehearsal`; it is not part of the ordinary test run.
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { guardedPools } from "@fx/db/test/support/pool-teardown.js";
import { closeDown } from "./closeDown";
import { approveSpecs, rehearse, world, type Database, type Item, type Scenario } from "./drive";
import { endingDiffers, endingOf, loadRecording, promptHash, replay, saveRecording, secretHits, type Ending, type Recording } from "./recording";
import { absoluteEntries, continued, knownSettings, publicBase, recorder, lockFolder, recordNotes, refuseRecording, unfinished, usageLine, writtenBytes } from "./record";
import { shellEnv } from "../../../../packages/test-guard/src/hermetic";

/** The item record mode builds, as a person would write it. */
const ITEM = {
  title: "Memory page: show when the list was last loaded, with a Refresh button",
  body: "On the Memory page I can't tell how old the list is. Show when it was last loaded, and add a Refresh button that loads it again. Refreshing must never touch what I'm typing.",
};

interface Case {
  name: string;
  scenario: Scenario;
  /** What a person and the agents are expected to do, in order; left out where the order is the product's to choose. */
  happens?: string[];
  /** A recording replayed: the run must end as the recording says it did, merged or not. */
  replayed?: Recording;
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
// The app asks GitHub for its own bot's login with its private key, over a pinned connection of its own: answered here, and that connection refuses everything.
vi.mock("../../lib/github/installationHttp", async (original) => ({
  ...(await original<typeof import("../../lib/github/installationHttp")>()),
  readRepoAppLogin: async () => (await import("./github")).APP_LOGIN,
  createPinnedAppFetch: () => async () => {
    throw new Error("the rehearsal has no network");
  },
}));
// Every pool the app makes for itself is kept, so it can be closed before the database goes.
const appPools = vi.hoisted(() => [] as import("./closeDown").Watched[]);
vi.mock("@fx/db/src/pool", async (original) => {
  const real = await original<typeof import("@fx/db/src/pool")>();
  const { watch } = await import("./closeDown");
  return {
    ...real,
    createPool: (url: string, overrides?: Parameters<typeof real.createPool>[1]) => {
      const pool = real.createPool(url, overrides);
      appPools.push(watch(pool));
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

/** `FX_REHEARSAL_RECORDING` names a recording to replay; without one this hand-written one proves the replay itself. */
const answer = (value: unknown): string => `Done.\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->`;
const handStep = (role: string, value: unknown, patch = ""): Recording["steps"][number] => ({ role, round: 1, promptHash: "", exit: "answer", answer: answer(value), patch, model: "hand-written", cli: "none", ms: 0, turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const handWritten: Recording = {
      item: { title: "Say when the list was loaded", body: "Next to the heading, say when the list was loaded." },
      steps: [
        // The planner runs twice: it sizes the item, then writes the Spec.
        ...[1, 2].map((round) => ({ ...handStep("project-manager", { category: "small", feasible: true, reason: "", split_proposed: false, summary: "loaded at", spec: "1. The heading says when the list was loaded.\n2. A test pins it.", acceptance_files: ["src/loaded.ts"] }), round })),
        handStep("executor", { verdict: "done", summary: "done", files_touched: ["src/loaded.ts"], tests: "1 passed" }, "diff --git a/src/loaded.ts b/src/loaded.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/loaded.ts\n@@ -0,0 +1 @@\n+export const loadedAt = () => new Date();\n"),
        handStep("code-reviewer", { verdict: "pass", summary: "ok" }),
        handStep("acceptance-tester", { verdict: "pass", summary: "ok" }),
      ],
    };
const FROM_FILE = Boolean(process.env.FX_REHEARSAL_RECORDING);
const recorded: Recording = FROM_FILE ? loadRecording(process.env.FX_REHEARSAL_RECORDING!) : handWritten;
/** Record mode sets this: it writes how the run ended into the file it is saving. */
let saveEnding: ((ended: Ending) => void) | undefined;

const CASES: Case[] = [
  { name: "a small item goes through", scenario: { items: [one] }, happens: opened },
  // An item whose Spec a person approves, because only such an item asks the platform's own setting before it repairs anything.
  {
    name: "the first publish of an approved item is refused by the scan",
    scenario: { items: [{ ...one, category: "feature" }], refusedPublishes: 1 },
    happens: ["person approves proposal A", "person approves the Spec of A", "push A1", "publish refused by the scan", "push A2", "publish A pr_opened"],
  },
  // A publish turned back for a moved main is not the one fix round: the scan's first refusal still gets it.
  {
    name: "a publish turned back for a moved main, then refused by the scan over a figure",
    scenario: { items: [{ ...one, category: "feature" }], staleFirstPublish: true, refusedPublishes: 1, scanFinds: { kind: "plan_data", rule_key: "plan-figure" } },
    // The fix round ran: the builder pushed again after the refusal.
    happens: ["person approves proposal A", "person approves the Spec of A", "push A1", "publish turned back: the public main moved", "somebody moves both mains", "publish refused by the scan", "push A2", "publish A pr_opened"],
  },
  { name: "CI is red once", scenario: { items: [one], redCi: 1 }, happens: [...opened, "push A2", "publish A updated"] },
  { name: "a reviewer asks for one change", scenario: { items: [{ ...one, reviewerAsks: true }] }, happens: [...opened, "review of A asks for a change", "push A2", "publish A updated"] },
  { name: "both default branches move during the review", scenario: { items: [one], mainsMove: true } },
  // The reviewers' passes are for the head that was there when they started. The run reads the head again and takes the new one, or it would stop for good.
  { name: "the branch is brought up to date while its reviewers run", scenario: { items: [one], updatedDuringReview: true } },
  { name: "webhooks come twice, and one late",scenario: { items: [one], badDelivery: true } },
  { name: "CI takes a while and mergeability is unknown at first", scenario: { items: [one], slowCi: true }, happens: [...opened, "CI finishes"] },
  // No race at all: the second item is built after the first one's change is on the public main only.
  { name: "sync when asked: a second item", scenario: { items: [FIVE[1]!, FIVE[2]!], buildsAtOnce: 1, privateFollows: "asked", sharedHistory: true } },
  // Nothing else is in flight and no push is heard: only the merge check's own answer can have the two mains compared.
  { name: "one item held for a change of public main that nobody heard of", scenario: { items: [FIVE[1]!], slowCi: true, privateFollows: "asked", sharedHistory: true, publicMovesUnheard: true } },
  { name: "private main follows the first merge late", scenario: { items: [FIVE[1]!, FIVE[2]!], buildsAtOnce: 1, privateFollows: "late" } },
  {
    name: "an item whose agents are replayed from a recording",
    // A recording of a real tree is replayed on that commit, out of this checkout.
    scenario: { items: [{ ...one, text: recorded.item }], agentSteps: replay(recorded), ...(recorded.base ? { tree: { repo: fileURLToPath(new URL("../../../..", import.meta.url)), commit: recorded.base } } : {}) },
    // A real recording may hold a fix round; the hand-written one goes straight through.
    ...(FROM_FILE ? {} : { happens: opened }),
    replayed: recorded,
  },
  // The way a round runs: five at once on one pair, every public pull request open before CI lets any of them merge. B and C change one file (cleanly); D and E each
  // bring a migration with the same number.
  { name: "sync when asked: five at once", scenario: { items: FIVE, buildsAtOnce: 5, ciWaitsForAll: true, privateFollows: "asked" } },
  { name: "five items at once, private main kept in step", scenario: { items: FIVE, buildsAtOnce: 5, ciWaitsForAll: true, privateSynced: true } },
  // The limits a new account has (two builds per repository), and CI that answers at once: a later item publishes after a sibling has already merged.
  { name: "sync when asked: five, two a time", scenario: { items: FIVE, privateFollows: "asked" } },
  { name: "five items, two at a time, private main kept in step", scenario: { items: FIVE, privateSynced: true } },
];

// Record mode (the switch) is one case alone, with a real tree and, but for a dry run, a real model.
const RECORD = process.env.FX_REHEARSAL_RECORD === "1";
const recordSetup = (globalThis as { fxRecordSetup?: boolean }).fxRecordSetup === true;
if (RECORD !== recordSetup) throw new Error(RECORD ? "record with `pnpm --filter web test:record`" : "recording starts the installed claude: set FX_REHEARSAL_RECORD=1 to do it on purpose");
if (RECORD) {
  const ROOT = process.env.FX_REHEARSAL_DIR ?? path.join(os.homedir(), ".fx-rehearsal");
  const refused = refuseRecording(shellEnv, ROOT);
  if (refused) throw new Error(`record mode refuses: ${refused}`);
  // Before anything in the folder is touched; held until this process ends.
  await lockFolder(ROOT);
  // Before anything is started: pnpm puts relative folders on the path of what it runs.
  process.env.PATH = absoluteEntries(process.env.PATH);
  const source = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  // A recording that stopped part way (a limit, a signal, the power) is continued into a new file: its steps are not paid for again.
  const standIn = Boolean(process.env.FX_REHEARSAL_STANDIN);
  const earlier = process.env.FX_REHEARSAL_RESUME ? loadRecording(process.env.FX_REHEARSAL_RESUME) : undefined;
  const saved = earlier ? continued(earlier, standIn) : undefined;
  const base = publicBase(source, saved?.base ?? process.env.FX_REHEARSAL_BASE);
  process.stdout.write(`record: on the public commit ${base}\n`);
  // The account's role settings and routing rows, so that the run asks for the models the real account would. The routing table is the whole database's, and
  // this run is the only one in it.
  const settings = process.env.FX_REHEARSAL_SETTINGS ? (knownSettings(JSON.parse(readFileSync(process.env.FX_REHEARSAL_SETTINGS, "utf8"))) as unknown as Scenario["settings"]) : undefined;
  const chosen = `models: ${settings ? `chosen with these settings: ${JSON.stringify(settings)}` : "the product's defaults"}`;
  const item = saved?.item ?? (process.env.FX_REHEARSAL_ITEM ? { title: process.env.FX_REHEARSAL_ITEM, body: process.env.FX_REHEARSAL_ITEM } : ITEM);
  const recording: Recording = { item, base, notes: saved?.notes ?? [...recordNotes(standIn), chosen], steps: [] };
  const file = path.join(ROOT, "recordings", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const say = (line: string): void => void process.stdout.write(`${line}\n`);
  const limit = (name: string): number | undefined => (process.env[name] ? Number(process.env[name]) : undefined);
  const record = recorder({ recording, file, root: ROOT, source, standIn, saved: saved?.steps, carried: earlier ? unfinished(earlier) : undefined, stepMs: limit("FX_REHEARSAL_STEP_MS"), itemMs: limit("FX_REHEARSAL_ITEM_MS"), say });
  CASES.splice(0, CASES.length, { name: "record one item", scenario: { items: [{ ...one, text: recording.item }], tree: { repo: source, commit: base }, patienceMs: 4 * 60 * 60_000, agentSteps: record, settings } });
  const writtenAtStart = writtenBytes();
  saveEnding = (ended) => {
    recording.ended = ended;
    saveRecording(file, recording);
    say(`record: how it ended is saved: ${ended.merged ? "merged" : "stopped without merging"}; ${ended.items.join("; ")}`);
  };
  afterAll(() => {
    say(usageLine("all steps", recording.steps));
    say(`record: written to disk by this run and the programs it started and waited for (not the test database):${Math.round((writtenBytes() - writtenAtStart) / 1e6)} MB`);
    for (const note of recording.notes!) say(`record: ${note}`);
    for (const cli of new Set(recording.steps.map((s) => s.cli))) say(`record: claude ${cli}`);
    if (recording.steps.length > 0) say(`record: saved to ${file.replace(os.homedir(), "~")}`);
    for (const hit of recording.notForPublishing ?? []) say(`record: not for publishing: ${hit}`);
    // Last, so that it is seen.
    const secrets = secretHits(recording.notForPublishing ?? []);
    if (secrets.length > 0) say(`record: !!! LOOK AT THE FILE: it holds what reads like a real secret: ${secrets.join("; ")}`);
  });
}

describe("rehearsal: items of a pair, from a typed approval to merged [pg]", { timeout: RECORD ? 4 * 60 * 60_000 : 600_000 }, () => {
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
      if (pg) await closeDown({ superuserUrl: pg.url, app: appPools, endOwn: () => pools.stop(() => undefined), pools: guardedPools });
    } finally {
      pg?.cleanup();
    }
  }, 60_000);

  it.skipIf(RECORD)("an item whose agents are replayed from a recording stays green on unchanged prompts and turns red on a changed one", async () => {
    // The prompts of one run, as a recording would hold them.
    const seen = new Map<string, string>();
    const held = replay({ ...recorded, steps: recorded.steps.map((s) => ({ ...s, promptHash: "" })) });
    const items = [{ ...one, text: recorded.item }];
    const noting: Scenario = { items, agentSteps: async (ask) => (seen.set(`${ask.role} ${ask.round}`, promptHash(ask.prompt)), held(ask)) };
    const base = recorded.base ? { tree: { repo: fileURLToPath(new URL("../../../..", import.meta.url)), commit: recorded.base } } : {};
    const ends = async (n: number, scenario: Scenario) => expect(endingDiffers(recorded.ended, endingOf(await rehearse(db, n, scenario)))).toBeUndefined();
    await ends(CASES.length, { ...noting, ...base });
    const hashed: Recording = { ...recorded, steps: recorded.steps.map((s) => ({ ...s, promptHash: seen.get(`${s.role} ${s.round}`) ?? "" })) };
    expect(seen.size).toBeGreaterThan(1);
    await ends(CASES.length + 1, { items, agentSteps: replay(hashed), ...base });
    // One word of the task changes.
    const changed = [{ ...one, text: { ...recorded.item, title: `${recorded.item.title} today` } }];
    await expect(rehearse(db, CASES.length + 2, { items: changed, agentSteps: replay(hashed), ...base })).rejects.toThrow("the prompt for project-manager, round 1 differs from the recorded one");
  });

  // These four take the hand-written steps apart to change them, so they say nothing about a recording and are left out when one is replayed.
  it.skipIf(RECORD || FROM_FILE)("a replayed builder's commit message with a reason reaches the reviewer's prompt", async () => {
    const why = "the note the test reads";
    const patch = "diff --git a/src/outside.ts b/src/outside.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/outside.ts\n@@ -0,0 +1 @@\n+export const outside = 1;\n";
    const messages = ["say when it was loaded", `and its note\n\nOutside the Spec's list: src/outside.ts: ${why}`];
    const steps = recorded.steps.map((s) => ({ ...s, promptHash: "", ...(s.role === "executor" ? { patch: s.patch + patch, commits: messages } : {}) }));
    // A file outside the list brings the security reviewer in too.
    const held = replay({ ...recorded, steps: [...steps, { ...handStep("security-reviewer", { verdict: "pass", summary: "ok" }), promptHash: "" }] });
    let reviewed = "";
    const scenario: Scenario = { items: [{ ...one, text: recorded.item }], agentSteps: async (ask) => (ask.role === "code-reviewer" && (reviewed = ask.prompt), held(ask)) };
    expect((await rehearse(db, CASES.length + 3, scenario)).done).toBe(true);
    expect(reviewed).toContain(why);
  });

  // A background command that ends after the agent's answer wakes it, and it says one more thing: the run then holds two results.
  it.skipIf(RECORD || FROM_FILE)("an agent that says more after its verdict is read as the cloud reads it, and is not asked again", async () => {
    const steps = recorded.steps.map((s) => ({ ...s, promptHash: "", ...(s.role === "acceptance-tester" ? { before: [s.answer], answer: "The background command was stopped; my verdict above stands." } : {}) }));
    const played = replay({ ...recorded, steps });
    let tested = 0;
    const scenario: Scenario = { items: [{ ...one, text: recorded.item }], agentSteps: async (ask) => (ask.role === "acceptance-tester" && tested++, played(ask)) };
    const out = await rehearse(db, CASES.length + 900, scenario);
    expect([out.done, tested], out.at).toEqual([true, 1]);
  });

  // The product keeps the builder's sandbox for the fix round: the same sandbox asked with another prompt is another run, not the first answer again.
  it.skipIf(RECORD || FROM_FILE)("a replayed review that asks for a change gets a second builder step, and its change is merged", async () => {
    const review = (round: number, value: unknown) => ({ ...handStep("code-reviewer", value), round });
    const again = (step: Recording["steps"][number], patch = step.patch) => ({ ...step, round: 2, patch });
    const [first, second, builder, , tester] = recorded.steps as [Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number]];
    const fix = "diff --git a/src/fixed.ts b/src/fixed.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/fixed.ts\n@@ -0,0 +1 @@\n+export const fixed = 1;\n";
    const steps = [
      first,
      second,
      builder,
      review(1, { verdict: "needs-fix", summary: "one change wanted", issues: [{ file: "src/loaded.ts", line: 1, severity: "high", description: "say more", fix: "say more" }] }),
      again(builder, fix),
      review(2, { verdict: "pass", summary: "ok" }),
      tester,
      again(tester),
      handStep("security-reviewer", { verdict: "pass", summary: "ok" }),
      again(handStep("security-reviewer", { verdict: "pass", summary: "ok" })),
    ];
    const out = await rehearse(db, CASES.length + 4, { items: [{ ...one, text: recorded.item }], agentSteps: replay({ ...recorded, steps: steps.map((s) => ({ ...s, promptHash: "" })) }) });
    expect(out.done, out.at).toBe(true);
    expect(Object.keys(out.files)).toEqual(expect.arrayContaining(["src/loaded.ts", "src/fixed.ts"]));
  });

  // A reviewer that does as its prompt says: told that a test gap on unchanged code is a follow-up, it passes and notes it; not told, it would ask for another round.
  // A stopped item is a case too: its ending is saved with the steps, and a replay that ends the same way passes.
  it.skipIf(RECORD || FROM_FILE)("an item that stops at the fix-round limit replays to the same ending, and a different one is printed beside it", async () => {
    const [first, second, builder, , tester] = handWritten.steps as [Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number]];
    const asks = handStep("code-reviewer", { verdict: "needs-fix", summary: "again", findings: ["src/loaded.ts:1 - still wrong"] });
    const rounds = [1, 2, 3, 4, 5].flatMap((round) => [
      { ...builder, round, ...(round === 1 ? {} : { patch: `diff --git a/src/fix${round}.ts b/src/fix${round}.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/fix${round}.ts\n@@ -0,0 +1 @@\n+export const fix = ${round};\n` }) },
      { ...asks, round },
      { ...tester, round },
      { ...handStep("security-reviewer", { verdict: "pass", summary: "ok" }), round },
    ]);
    const held: Recording = { ...handWritten, steps: [first, second, ...rounds] };
    const run = async (n: number) => endingOf(await rehearse(db, n, { items: [{ ...one, text: held.item }], agentSteps: replay(held) }));
    const ended = await run(CASES.length + 6);
    expect(ended.merged, endingDiffers(undefined, ended)).toBe(false);
    expect(ended.items.join("\n")).toContain("max_fix_rounds");
    expect(ended.runs["code-reviewer"]!.length).toBeGreaterThan(1);
    expect(endingDiffers(ended, await run(CASES.length + 7))).toBeUndefined();
    expect(endingDiffers({ ...ended, merged: true, items: ["ITEM-A: merged"] }, ended)).toMatch(/recorded:\n {2}merged[\s\S]*replayed:\n {2}stopped without merging[\s\S]*max_fix_rounds/);
  });

  it.skipIf(RECORD || FROM_FILE)("the second review puts a test gap on unchanged code into follow_ups, and the item merges", async () => {
    const [first, second, builder, , tester] = recorded.steps as [Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number], Recording["steps"][number]];
    const fix = "diff --git a/src/fixed.ts b/src/fixed.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/fixed.ts\n@@ -0,0 +1 @@\n+export const fixed = 1;\n";
    const asks = handStep("code-reviewer", { verdict: "needs-fix", summary: "one change wanted", findings: ["src/loaded.ts:1 - the list loses its error"] });
    const gap = "No test for the heading of src/loaded.ts";
    const steps = [first, second, builder, asks, { ...builder, round: 2, patch: fix }, tester, { ...tester, round: 2 }, handStep("security-reviewer", { verdict: "pass", summary: "ok" }), { ...handStep("security-reviewer", { verdict: "pass", summary: "ok" }), round: 2 }];
    const played = replay({ ...recorded, steps: steps.map((s) => ({ ...s, promptHash: "" })) });
    const told = new Map<number, string>();
    const agentSteps: NonNullable<Scenario["agentSteps"]> = async (ask) => {
      if (ask.role !== "code-reviewer") return played(ask);
      told.set(ask.round, ask.prompt);
      if (ask.round === 1) return played(ask);
      const narrowed = ask.prompt.includes("goes into `follow_ups` and not into `findings`");
      const value = narrowed ? { verdict: "pass", summary: "the error is kept: fixed", follow_ups: [{ title: gap, why: "" }] } : { verdict: "needs-fix", summary: gap, findings: [gap] };
      return { exit: "answer", answer: answer(value), patch: "" };
    };
    const out = await rehearse(db, CASES.length + 5, { items: [{ ...one, text: recorded.item }], agentSteps });
    expect(out.done, out.at).toBe(true);
    expect([...told.keys()]).toEqual([1, 2]);
    expect(told.get(2)).toContain("the list loses its error");
    expect((await db.admin.query("SELECT title, disposition FROM work_item_follow_ups WHERE title = $1", [gap])).rows).toEqual([{ title: gap, disposition: "note" }]);
  });

  // The panel of a feature item, as the product seats it: a UI word adds the designer, an outside-dependency word the researcher.
  const PANEL = ["technical-architect", "product-owner", "performance-expert"];
  it.skipIf(RECORD).each([
    { name: "a panel of four with the designer", body: "ITEM-A: add a button", seats: [...PANEL, "ux-designer"], failing: undefined, n: 40 },
    { name: "a panel with the researcher", body: "ITEM-A: call the API", seats: [...PANEL, "researcher"], failing: undefined, n: 41 },
    // What the product does with a seat whose run fails: it does not ask it again, the Spec is written from the others and says who did not post, and the item goes on.
    { name: "a panel seat fails", body: "ITEM-A: add a button", seats: [...PANEL, "ux-designer"], failing: "ux-designer", n: 42 },
  ])("$name", async ({ body, seats, failing, n }) => {
    const out = await rehearse(db, n, { items: [{ ...one, category: "feature", text: { title: "ITEM-A", body } }], failingSeat: failing });
    expect(out.done, out.at).toBe(true);
    const spec = (await db.admin.query<{ body: string }>("SELECT body FROM spec_versions ORDER BY created_at DESC LIMIT 1")).rows[0]!.body;
    const lines = spec.split("\n").filter((line) => /^- [a-z-]+: (posted|DID NOT POST)/.test(line));
    expect(lines).toEqual(seats.map((role) => (role === failing ? `- ${role}: DID NOT POST (runner_failed)` : `- ${role}: posted`)));
    // One run for each seat, the failed one too.
    const runs = out.state.items[0]!.runs.filter((r) => seats.some((role) => r.startsWith(role)));
    expect(runs.length, runs.join(", ")).toBe(seats.length);
  });

  it.each(CASES.map((c, n) => ({ ...c, n })))("$name",async ({ n, scenario, happens }) => {
    const out = await rehearse(db, n, scenario);
    // One line per item, whether or not it got there.
    process.stdout.write(`\n[${CASES[n]!.name}]\n${out.lines.join("\n")}\n`);
    if (process.env.REHEARSAL_LOG === "1") process.stdout.write(`${out.at}\n`);
    saveEnding?.(endingOf(out));
    const { replayed } = CASES[n]!;
    if (replayed) {
      expect(endingDiffers(replayed.ended, endingOf(out))).toBeUndefined();
      // Stopped as the recording stopped: that is all such a case holds.
      if (replayed.ended?.merged === false) return;
    }
    expect(out.done, out.at).toBe(true);
    // Nobody syncs here until the Inbox asks, so a sync in the run means the question was there.
    if (scenario.privateFollows === "asked") expect(out.did, out.at).toContain("somebody syncs private main");
    // A pair with shared history is only behind, and that is what the person is told.
    if (scenario.sharedHistory) expect(out.did.find((d) => d.startsWith("asked: ")), out.at).toMatch(/^asked: Private main of \S+ is behind public main of \S+, and \d+ items? waits? for it\./);
    if (happens) expect(out.did).toEqual(happens);
    // A branch brought up to date under its reviewers: their passes carry to the new head, and no reviewer is started a second time.
    if (scenario.updatedDuringReview) {
      expect(out.broughtUpToDate, out.at).toBe(1);
      const reviews = out.state.items[0]!.runs.map((r) => r.split(":")[0]!).filter((role) => role === "code-reviewer" || role === "acceptance-tester");
      expect(reviews.sort(), out.state.items[0]!.runs.join(" ")).toEqual(["acceptance-tester", "code-reviewer"]);
    }
    // Both pull requests of every item are finished: the public one merged, the private one closed by the sweep.
    expect(out.state.pulls.filter((p) => p.endsWith(":open"))).toEqual([]);
    // Each item's own change is on the public default branch, and no sibling's merge took it away again.
    for (const item of scenario.items) {
      const pushed = out.did.filter((d) => d.startsWith(`push ${item.key}`)).length;
      // A replayed item changes what its recorded patch changes.
      // While recording, what the real agent changes is its own choice.
      if (RECORD) continue;
      if (scenario.agentSteps) expect(Object.keys(out.files)).toEqual(expect.arrayContaining(recorded.steps.flatMap((s) => [...s.patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!))));
      else if (item.changes === "shared") expect(out.files["src/shared.ts"]).toContain(`line${item.key} = ${pushed}`);
      else if (item.changes === "own") expect(out.files[`src/${item.key.toLowerCase()}.ts`]).toContain(`= ${pushed}`);
    }
    // Every migration on the public branch has its own number.
    const numbers = Object.keys(out.files).flatMap((f) => /^migrations\/(\d+)_/.exec(f)?.[1] ?? []);
    expect(new Set(numbers).size, `migration numbers: ${numbers.join(", ")}`).toBe(numbers.length);
    // Runs were charged, so the limit check had something to hold.
    for (const spent of out.state.spent) expect(spent).toBeGreaterThan(0);
    expect(out.state.items.flatMap((i) => i.runs).filter((r) => /:(queued|running|starting)\b/.test(r))).toEqual([]);
  });

  // The items here are approved from proposals, so they have no issue number: the app's check for items that stand still must still name one that does.
  it("an item the scan never lets through stands still, and the app's check names it", async () => {
    const out = await rehearse(db, CASES.length, { items: [{ ...one, category: "feature" }], refusedPublishes: 99 });
    expect(out.done, out.at).toBe(false);
    const rows = await out.standsStill(180);
    process.stdout.write(`\n${out.lines.join("\n")}\nstands: ${JSON.stringify(rows)}\n`);
    expect(rows).toMatchObject([{ title: expect.stringContaining("ITEM-A") }]);
  });

  // After seven days the app no longer asks the merge check by itself, and the list names a press: that press has to get the item through the gate.
  it("an item that has stood for eight days, behind main, is merged by the press the list names", async () => {
    let labelled = false;
    let waited: number | undefined;
    let pressed = false;
    const out = await rehearse(db, CASES.length + 1, { items: [{ ...one, category: "feature" }], slowCi: true }, {
      ciRunning: () => !labelled,
      presses: async (rig, state) => {
        await approveSpecs(rig, state);
        const item = state.items[0]!;
        const pull = rig.code.pulls.find((p) => p.state === "open");
        if (!pull || pressed) return;
        if (!labelled) {
          pull.labels.push("do-not-merge");
          labelled = true;
          rig.did.push("a person labels the pull request do-not-merge");
        } else if (waited === undefined) {
          const gate = (await rig.admin.query<{ reasons: string[] | null }>("SELECT reasons FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'merge_gate' ORDER BY seq DESC LIMIT 1", [item.id])).rows[0];
          if (!gate?.reasons?.includes("label_hold") || rig.scheduler.live().length > 0) return;
          // The label comes off and no delivery says so; everything on record is eight days old; main has moved on.
          pull.labels.length = 0;
          await rig.admin.query("UPDATE work_item_driver_events SET created_at = created_at - interval '8 days' WHERE work_item_id = $1", [item.id]);
          for (const repo of [rig.own, rig.code]) rig.github.commit(repo, "main", { "docs/elsewhere.md": "somebody else's change\n" }, "somebody else's change");
          waited = 0;
          rig.did.push("eight days pass");
        } else if (waited < 3) {
          expect(item.stage, "nothing asks for an answer this old").toBe("review_passed");
          waited += 1;
          rig.did.push("nothing happens");
        } else {
          pressed = true;
          rig.did.push("a person presses Check the merge");
          await rig.runActionRoutes.find((r) => r.operationId === "approveWorkItem")!.handler({ ...rig.press, idempotencyKey: randomUUID() } as never, { params: { id: item.id }, body: {}, query: {} } as never);
        }
      },
    });
    process.stdout.write(`\n${out.lines.join("\n")}\n${out.did.join("\n")}\n`);
    expect(pressed, out.at).toBe(true);
    expect(out.done, out.at).toBe(true);
  });
});
