import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { listDriverEvents } from "@fx/core/src/work-items/driverEvents.js";
import { DEQUEUE_PULL_REQUEST_DOCUMENT, ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_ENTRY_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT } from "../../../github/src/mergeGateGraphql.js";
import { clearMergeQueueModeCache } from "../../src/build/githubMergePort.js";
import { runMergeGateForItem } from "../../src/review/mergeGateRun.js";
import { discussingItem } from "../plan/helpers/panelFixtures.js";
import { seedAccount, seedRepo } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";
import { fakeGitHubRest, freshRepo, type FakeRepoState } from "./helpers/fakeGitHubRest.js";

/**
 * [pg] A stop, an unanswered spending question or the dial holds the merge at the gate's own call to GitHub, whichever route reached it, and however late it landed.
 * The real gate and port over the fake GitHub. The hold is written from the visibility read, which the gate makes after CI and the reviewers and before the call.
 */
vi.mock("@fx/telemetry", async (original) => ({ ...(await original<typeof import("@fx/telemetry")>()), reportError: vi.fn() }));

const h = pgHarness();
const HEAD = "a".repeat(40);
const QUEUE_DOCUMENTS = { read: MERGE_QUEUE_READ_DOCUMENT, enqueue: ENQUEUE_PULL_REQUEST_DOCUMENT, dequeue: DEQUEUE_PULL_REQUEST_DOCUMENT, entry: MERGE_QUEUE_ENTRY_DOCUMENT };
let n = 800;

interface World {
  accountId: string;
  userId: string;
  repoId: string;
  workItemId: string;
  gh: FakeRepoState;
}

async function world(repo: Partial<FakeRepoState> = {}): Promise<World> {
  const accountId = randomUUID();
  const repoId = randomUUID();
  const userId = randomUUID();
  await seedAccount(h.admin, accountId);
  await seedRepo(h.admin, accountId, repoId);
  await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
  await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, userId]);
  await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', settings = '{\"autoMerge\": true}'::jsonb WHERE id = $1", [repoId]);
  const { workItemId } = await discussingItem(h.runWriterPool, accountId, { title: "Add a footer", body: "Show the year in the footer.", category: "feature", repoId });
  await h.admin.query("UPDATE work_items SET gh_number = 7, repo_id = $2, stage = 'review_passed', provenance = 'internal' WHERE id = $1", [workItemId, repoId]);
  const body = "1. The footer shows the year.";
  await h.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, $3, $4, 'system', $5::jsonb)", [accountId, workItemId, body, createHash("sha256").update(body).digest("hex"), JSON.stringify({ acceptance_files: ["src/**", "docs/**"] })]);
  for (const role of ["code-reviewer", "acceptance-tester"]) {
    await h.admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'production', 'succeeded', '{\"verdict\": \"pass\"}'::jsonb, $4)", [accountId, workItemId, role, HEAD]);
  }
  return { accountId, userId, repoId, workItemId, gh: freshRepo({ headSha: HEAD, checks: { [HEAD]: [{ name: "ci", status: "completed", conclusion: "success" }] }, requiredContexts: ["ci"], ...repo }) };
}

const question = async (w: World, itemId = w.workItemId): Promise<string> =>
  (await h.admin.query<{ id: string }>(
    `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
     VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
    [w.accountId, itemId],
  )).rows[0]!.id;
const answer = (w: World, id: string, option: string) => h.admin.query("UPDATE decision_asks SET state = 'answered', answered_option = $2, answered_by = $3, answered_at = clock_timestamp() WHERE id = $1", [id, option, w.userId]);

/** Makes the item a planned pull request the product launched, under a parent. */
async function launched(w: World): Promise<string> {
  const parent = randomUUID();
  await h.admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'feature', 'internal', $4, 'Parent')", [parent, w.accountId, w.repoId, n++]);
  await h.admin.query("SET session_replication_role = replica");
  try {
    await h.admin.query("UPDATE work_items SET planned_pr_key = 'a', parent_id = $2, gh_number = NULL WHERE id = $1", [w.workItemId, parent]);
  } finally {
    await h.admin.query("SET session_replication_role = DEFAULT");
  }
  await h.admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'system', 'child_launch.released', $2::jsonb)", [w.accountId, JSON.stringify({ child_id: w.workItemId })]);
  return parent;
}
const dialAsks = (w: World) => h.admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', 'ask', 'balanced', 1, $3)", [w.accountId, w.repoId, w.userId]);
/** A person's own start of the item (the card's button): the request row and the audit row run_action_request writes with it, which the database's stop check reads. */
const press = async (w: World, key: string = randomUUID(), hash = "press:h") => {
  await h.admin.query("INSERT INTO audit_log (account_id, actor, action, payload, created_at) VALUES ($1, $2, 'run_action.requested', $3::jsonb, clock_timestamp())", [w.accountId, `session:${w.userId}`, JSON.stringify({ kind: "advance_work_item", target_id: w.workItemId, action_id: randomUUID() })]);
  await h.admin.query(
    `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, idempotency_key, request_hash, state, finished_at, created_at)
     VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, $6, 'done', clock_timestamp(), clock_timestamp())`,
    [randomUUID(), w.accountId, w.workItemId, `session:${w.userId}`, key, hash],
  );
};

/** Each hold: how to land it, and the reason the gate then records. */
const HOLDS: Array<[string, string, (w: World) => Promise<unknown>]> = [
  ["the spending question answered stop", "held_stopped_by_person", async (w) => answer(w, await question(w), "stop_item")],
  ["an open spending question", "held_spend_question_open", (w) => question(w)],
  ["a parent's open question on a planned pull request", "held_spend_question_open", async (w) => question(w, await launched(w))],
  ["a parent's stopped question on a planned pull request", "held_stopped_by_person", async (w) => { const p = await launched(w); await answer(w, await question(w, p), "stop_item"); }],
  ["the dial asking first for a piece the product launched", "held_start_needs_person", async (w) => { await launched(w); await dialAsks(w); }],
];

/** Each route to the merge call. */
const ROUTES: Array<[string, { underQueueSlot?: true }, boolean]> = [
  ["a review workflow", {}, false],
  ["the merge queue's tick", { underQueueSlot: true }, false],
  ["a review workflow on a repository behind GitHub's merge queue", {}, true],
];

const run = (w: World, opts: { underQueueSlot?: true }, queue: boolean, landing?: () => Promise<unknown>) => {
  let landed = false;
  return runMergeGateForItem(
    {
      pool: h.runWriterPool,
      repoVisibility: async () => {
        if (!landed && landing) {
          landed = true;
          await landing();
        }
        return "private" as const;
      },
      http: fakeGitHubRest(w.gh),
      ...(queue ? { queueDocuments: QUEUE_DOCUMENTS } : {}),
    },
    { accountId: w.accountId, workItemId: w.workItemId, prNumber: w.gh.prNumber, ...opts },
  );
};
const queueRepo = (): Partial<FakeRepoState> => ({ mergeQueue: { exists: true, mutations: [] }, rulesetRules: [{ type: "merge_queue", enforcement: "active" }] });
const sent = (w: World) => [...w.gh.merges, ...(w.gh.mergeQueue?.mutations ?? [])];
const events = (w: World) => withTenant(h.runWriterPool, w.accountId, (c) => listDriverEvents(c, w.workItemId));

describe("the hold at the merge and enqueue calls", () => {
  beforeEach(() => clearMergeQueueModeCache());

  describe.each(ROUTES)("%s", (_route, opts, queue) => {
    it.each(HOLDS)("%s, landing just before the call: held, nothing sent to GitHub, recorded to be asked again", async (_hold, reason, land) => {
      const w = await world(queue ? queueRepo() : {});
      expect(await run(w, opts, queue, () => land(w))).toMatchObject({ outcome: "ready_human_merges", headSha: HEAD, reasons: [reason] });
      expect(sent(w)).toEqual([]);
      expect((await events(w)).find((e) => e.kind === "merge_gate")).toMatchObject({ code: "ready_human_merges", reasons: [reason] });
      expect((await events(w)).filter((e) => e.kind === "platform_check" && e.code === "gate_ask_held")).toHaveLength(1);
    });

    it("a person who starts the item again is not held: stopped, then merged", async () => {
      const w = await world(queue ? queueRepo() : {});
      await answer(w, await question(w), "stop_item");
      expect(await run(w, opts, queue)).toMatchObject({ reasons: ["held_stopped_by_person"] });
      await press(w);
      expect((await run(w, opts, queue)).outcome).toBe(queue ? "merge_enqueued" : "merged");
      expect(sent(w)).toHaveLength(1);
    });
  });

  it("held again after it was asked again, the answer is written anew, so it is asked once more", async () => {
    const w = await world();
    await question(w);
    await run(w, {}, false);
    await run(w, {}, false);
    const held = async () => (await events(w)).filter((e) => e.kind === "platform_check" && e.code === "gate_ask_held").length;
    expect(await held()).toBe(1);
    await h.admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'review', 'gate_reask', 'reask:1')", [w.accountId, w.workItemId]);
    await run(w, {}, false);
    expect(await held()).toBe(2);
  });

  it("a person's start since the question was raised merges with the question still open; one from before it does not", async () => {
    const w = await world();
    await press(w);
    await question(w);
    expect(await run(w, {}, false)).toMatchObject({ reasons: ["held_spend_question_open"] });
    await press(w);
    expect((await run(w, {}, false)).outcome).toBe("merged");
  });

  it("whatever comes later wins: answered stop after the person's start, the hold is back", async () => {
    const w = await world();
    const id = await question(w);
    await press(w);
    await answer(w, id, "stop_item");
    expect(await run(w, {}, false)).toMatchObject({ reasons: ["held_stopped_by_person"] });
    expect(sent(w)).toEqual([]);
  });

  it("whatever comes later wins: a newer question after the person's start holds again", async () => {
    const w = await world();
    const id = await question(w);
    await press(w);
    await answer(w, id, "raise_limit");
    await question(w);
    expect(await run(w, {}, false)).toMatchObject({ reasons: ["held_spend_question_open"] });
    expect(sent(w)).toEqual([]);
  });

  it.each(["setup_request_restart:s1:1", "nightly:1", "press:h"])("a start filed with no press mark, under the key %s, is not a person's", async (key) => {
    const w = await world();
    await question(w);
    await press(w, key, "h");
    expect(await run(w, {}, false)).toMatchObject({ reasons: ["held_spend_question_open"] });
  });
});

/**
 * The only calls that merge or enqueue a pull request, and who may make them. A new caller must go through `runMergeGate`, where the hold is read; this fails on one
 * that does not. The runner on a person's machine sends its own enqueue only with the credential the gate's go phase hands over.
 */
describe("no route reaches the merge call without the hold", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const walk = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const at = `${dir}/${e.name}`;
      if (e.isDirectory()) return e.name === "node_modules" || e.name === "test" || e.name.startsWith(".") ? [] : walk(at);
      return /\.tsx?$/.test(e.name) && !/\.(test|d)\.tsx?$/.test(e.name) ? [at] : [];
    });
  const files = [...readdirSync(path.join(root, "packages")).flatMap((p) => walk(`packages/${p}`)), ...walk("apps/web")].filter((f) => !f.startsWith("packages/fx-runner/"));
  const callers = (call: RegExp) => files.filter((f) => call.test(readFileSync(path.join(root, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).sort();
  const GATE = "packages/pipeline/src/build/mergeGate.ts";

  it("the port's merge and enqueue are called by the gate only", () => {
    expect(callers(/\.(mergePullRequest|enqueuePullRequest)\(/)).toEqual([GATE]);
  });
  it("in the gate, each of the two calls follows the hold", () => {
    const source = readFileSync(path.join(root, GATE), "utf8");
    // Both calls are made through `send`, and `send` reads the hold, then claims the item's merge, then calls.
    expect(source.match(/await send\(deps, headSha, \(\) => (deps\.github\.mergePullRequest|enqueue)\(/g)).toHaveLength(2);
    expect(source.match(/deps\.github\.(mergePullRequest|enqueuePullRequest)\b/g)).toHaveLength(2 + 1);
    expect(source).toMatch(/async function send<T>\([^\n]*\n {2}const held = await heldNow\(deps, headSha\);\n {2}if \(held !== null\) return \{ held \};\n {2}const claim = await deps\.claimMerge\?\.\(headSha\);\n {2}if \(claim !== undefined && "reason" in claim\) return [^\n]*\n[\s\S]{0,60}try \{\n {4}const out = await call\(\);/);
  });
  it("the gate is run by one caller, which wires the hold; the only other merge is a plan write-back's, which has no work item", () => {
    expect(callers(/(?<!function )\brunMergeGate\(/)).toEqual(["packages/pipeline/src/review/mergeGateRun.ts"]);
    expect(readFileSync(path.join(root, "packages/pipeline/src/review/mergeGateRun.ts"), "utf8")).toContain("mergeHold: async () => {");
    expect(callers(/(?<!function )\bmergeRecordedHead\(/)).toEqual(["apps/web/lib/mergeQueue.ts"]);
  });
});
