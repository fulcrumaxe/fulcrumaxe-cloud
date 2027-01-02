/**
 * Items of a private + public pair, from a person's typed approval to the merge, with the real database, workflows, worker, publish script, sweeps and webhook
 * route. After the approvals the driver only does what the platform's schedules and GitHub do: call every sweep in vercel.json, deliver GitHub's webhooks, let
 * time pass. Every point where a person has to press something is listed in `did`.
 *
 * Where this is less than the real thing:
 *  - the push record of a run is written by the harness, not by the git proxy;
 *  - the account, its connections and the proposals are written by SQL, and the run-action workflow is started directly;
 *  - the receipt login is the admin login, so its rights are never tried;
 *  - the model-key decryption, the model connection and the DNS lookup are stand-ins;
 *  - two sweeps' 30 s gaps are cut to nothing, and every cron runs at every tick, not on its own schedule;
 *  - there is no merge queue, so a generated file that is stale only there is not seen.
 * What it does not catch: with the fix of #2126 (one workflow per item after a Spec is published) switched off, the single-item cases stay green.
 */
import { createHmac, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { Pool, PoolClient } from "pg";
import { expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import type { EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { envelopeSpentUsd } from "../../../../packages/spend/src/envelope.js";
import { listStalledItems } from "../../../../packages/core/src/work-items/stalled.js";
import { recordRunPush } from "../../../../packages/worker/test/helpers/recordedPush.js";
import { createFakeModelConnectionPort, createTestConnectionStatusPort, loadBuildWorker, parsePlanePublishInput,phaseLine, runPlanePublish } from "../../../../packages/worker/test/support/rehearsalRunner.js";
import { createFakeGithub, type FakeGithub, type FakeRepo } from "./github";
import { serveRepos } from "./gitServer";
import { createFakeHostedPort } from "./publicRepo";
import type { StepRunner } from "./recording";
import { PANEL_ROLES } from "../../../../packages/pipeline/src/plan/panelRoles.js";
import { createSandboxSdk, type AgentCall } from "./sandbox";
import { createScheduler, type Scheduler } from "./scheduler";

/** The limit the person types for each item. Nothing the pipeline does may change it or open another one. */
const TYPED_USD = 200;
/** Ticks in a row that change nothing before the run counts as stuck. A tick calls every sweep once and wakes every sleeping workflow. */
const QUIET_TICKS = 25;
const MAX_TICKS = 200;
/** How long CI takes in a slow case. */
const SLOW_CI_TICKS = 6;
/** Sweeps that may answer "not configured" here, each with why. Any other such answer fails the run. */
const NOT_CONFIGURED_HERE: Record<string, string> = {
  "reconcile:results:engine_session_stops": "engine sessions, not the hosted path; needs the runner job signer",
  "reconcile:results:github_installations": "needs the platform's GitHub App credentials",
  "reconcile:results:stripe_subscriptions": "there is no Stripe here",
  "reconcile:results:machine_checkout_check": "licences are not sold here: there is no Stripe key",
  "reconcile:results:model_key_health": "checking a stored key calls the model provider",
  "reconcile:results:model_credits_revalidate": "checking a stored key calls the model provider",
  "proposal-verify-sweep": "verifies new proposals; the ones here are written ready to approve",
  "proposal-verify-sweep:analysis": "reads a repository for new proposals",
};

/** Every part of a sweep's answer that says it is not configured, as `sweep` or `sweep:job`. */
function switchedOff(at: string, value: unknown): string[] {
  if (typeof value === "string") return /not[_ ]configured|unconfigured/.test(value) ? [at] : [];
  if (typeof value !== "object" || value === null) return [];
  const job = (value as { job?: unknown }).job;
  const here = typeof job === "string" ? `${at}:${job}` : at;
  if ((value as { configured?: unknown }).configured === false) return [here];
  return [...new Set(Object.entries(value).flatMap(([key, v]) => switchedOff(typeof job === "string" || Array.isArray(value) || ["result", "jobs", "idle"].includes(key) ? here : `${here}:${key}`, v)))];
}

export interface Item {
  /** One capital letter; the item is `ITEM-<key>` in every prompt. */
  key: string;
  category: "small" | "feature";
  /** `own`: a file nobody else touches. `shared`: a line of `src/shared.ts`. `migration`: a new migration with the next free number. */
  changes: "own" | "shared" | "migration";
  /** The first review asks for one change. */
  reviewerAsks?: boolean;
  /** The item in a person's words, for a run whose agents are recorded ones. */
  text?: { title: string; body: string };
}

export interface Scenario {
  items: Item[];
  /** How many publishes the scan refuses before one goes through. */
  refusedPublishes?: number;
  /** The first publish is turned back before the scan looks, because the public main had moved: nothing is wrong with the files. */
  staleFirstPublish?: boolean;
  /** What the scan says it found; left out, a private name. */
  scanFinds?: { kind: string; rule_key: string };
  /** How many public commits get a failing required check. */
  redCi?: number;
  /** Both default branches get a commit while the first review runs. */
  mainsMove?: boolean;
  /**
   * The first publish is refused because the public branch moved, and both default branches move while the first review runs: the platform's own retry brings
   * the reviewed branch up to date under the reviewers and then publishes.
   */
  updatedDuringReview?: boolean;
  /** Every webhook is delivered twice, and the first "opened" one only after everything else. */
  badDelivery?: boolean;
  /** A person raises "builds at once" for the account and the repository; without it a new account builds two per repository. */
  buildsAtOnce?: number;
  /** CI stays pending for some ticks and GitHub has not worked out mergeability at first; when CI ends, its check events are delivered. */
  slowCi?: boolean;
  /** CI stays running until every item's public pull request is open, as when five items are built faster than one CI run. */
  ciWaitsForAll?: boolean;
  /**
   * After a public merge, somebody brings the private default branch up to it, as the team's sync does. The platform itself only reports the difference, so
   * without this the private branch never receives a merged change.
   */
  privateSynced?: boolean;
  /** The same program, caught behind: it copies nothing until a publish has been refused for a public main that is ahead, and follows a few ticks after that. */
  privateFollows?: "late" | "asked";
  /** The private repository starts from the public one's commit, as a real pair does. Without it the two share no history. */
  sharedHistory?: boolean;
  /** Once an item's public pull request is open, somebody changes another line of the shared file on public main, and nothing of that push is heard: it books no comparison. */
  publicMovesUnheard?: boolean;
  /** The panel seat whose agent run fails. */
  failingSeat?: string;
  /** A real tree both repositories start from, instead of the two-file toy. */
  tree?: { repo: string; commit: string };
  /** How long one step of the product may stay busy: a real agent takes many minutes. */
  patienceMs?: number;
  /** The account's own role settings and rows of the routing table, as a real account has them; left out, the product's defaults choose. */
  settings?: {
    roles?: ReadonlyArray<{ role: string; mode: "off" | "weekly" | "feature_critical" | "always"; model?: string }>;
    routing?: ReadonlyArray<{ role: string; size: "Small" | "Feature" | "Critical"; model: string }>;
  };
  /** Who answers for the agents instead of the script (recording.ts): a replay, or the step that starts a real one. */
  agentSteps?: StepRunner;
}

export const world = {
  scheduler: undefined as Scheduler | undefined,
  /** The current case's fake of the public repository's hosted port. */
  hosted: undefined as ReturnType<typeof createFakeHostedPort> | undefined,
  /** Live connections the product built that nothing here stands in for; any entry turns the case red. */
  live: [] as string[],
};

/** What the product's tables and the two repositories say after a step. */
export interface State {
  items: Array<{ id: string; key: string; stage: string; code: string | undefined; publish: string | null | undefined; marks: string[]; runs: string[]; asks: string[] }>;
  /** Per limit: scope, amount in USD, version. */
  limits: unknown[][];
  /** What the product has drawn on each limit. */
  spent: number[];
  pauses: number;
  pulls: string[];
  cleanups: string[];
}

/** One case's world: the account, both repositories, the product wired to them, and the helpers the loop uses. */
export interface Rig {
  db: Database;
  admin: PoolClient;
  n: number;
  scenario: Scenario;
  hooks: Hooks;
  /** `accountId`, `userId`, `repoId`: the private repository's row. */
  account: Awaited<ReturnType<typeof seedAccount>>;
  owner: string;
  privateName: string;
  publicName: string;
  publicId: number;
  github: FakeGithub;
  own: FakeRepo;
  code: FakeRepo;
  server: Awaited<ReturnType<typeof serveRepos>>;
  scheduler: Scheduler;
  clock: { ticks: number; publicSince?: number };
  /** What happened, in order. */
  did: string[];
  unplayed: string[];
  /** Agents still at work. The workflows only wait for them, so no time passes in the app until they are done. */
  working: Set<Promise<string | string[]>>;
  off: Set<string>;
  press: { pool: Pool; principal: { accountId: string; userId: string; type: string; role: string } };
  runActionRoutes: typeof import("../../../../packages/api/src/routes/run-actions.js").runActionRoutes;
  specApproved: Set<string>;
  itemIn: (text: string) => Item | undefined;
  /** What the builder does: writes the item's change on its branch and pushes it. Answers with the builder's envelope. */
  build: (item: Item, branch: string, prompt: string, patch?: string) => Promise<string>;
  ciRunning: () => boolean;
  cron: (name: string) => Promise<void>;
  deliver: (payload: object, delivery: string, event?: string) => Promise<void>;
  pushed: () => Promise<void>;
  sync: () => void;
  read: () => Promise<State>;
  describe: (state: State) => string;
  lines: (state: State) => string[];
}

/** What a case of its own shape changes (a split item, a person stepping in). Each left out keeps what every other case does. */
export interface Hooks {
  /** Answers for one agent run before the script does; `undefined` leaves the run to the script. A build writes with `rig.build`. */
  agent?: (run: { call: AgentCall; prompt: string; item: Item | undefined; branch: string | undefined }, rig: Rig) => Promise<string | undefined> | string | undefined;
  /** A build's branch is the one this run's own prompt names: a sandbox kept for a Build again still holds the stopped run's prompt. */
  ownPrompt?: boolean;
  /** Holds CI running, on top of the scenario's own hold: a person's hand edit has to come before the public PR can merge. */
  ciRunning?: (rig: Rig) => boolean;
  /** The person's presses after each step, in place of `approveSpecs` (call it to keep those). */
  presses?: (rig: Rig, state: State) => Promise<void>;
  /** When the run is finished, in place of `allMerged`. */
  done?: (rig: Rig, state: State) => boolean;
  /** What must hold after every step, in place of `holdsLimits`. The fake GitHub's unknown routes and unplayed roles are checked always. */
  check?: (rig: Rig, state: State, at: string) => void | Promise<void>;
  /** A run ends by checking that no job of the app failed; a case that expects one to says so here. */
  jobFailedExpected?: boolean;
}

export const envelope = (value: unknown): string => `Done.\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->`;

const CRONS = Object.values((JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as { schedules: Record<string, { path: string }> }).schedules).map((s) => s.path.replace("/api/cron/", ""));

export interface Database {
  pg: EphemeralPostgres;
  admin: PoolClient;
  adminPool: Pool;
  appPool: Pool;
  createPool(url: string): Pool;
}

export const pathsOf = (i: Item): string[] => (i.changes === "shared" ? ["src/shared.ts"] : i.changes === "migration" ? [`migrations/0002_${i.key.toLowerCase()}.sql`] : [`src/${i.key.toLowerCase()}.ts`]);
/** `src/shared.ts` as it starts: one line per item, far enough apart that git merges two edits by itself. */
const SHARED = ["A", "B", "C", "D", "E"].map((k) => `export const line${k} = 0;\n//\n//\n//\n`).join("");

/** The two repositories, the account, the product's wiring and the typed approvals: everything before the first step. */
export async function setUpWorld(db: Database, n: number, scenario: Scenario, hooks: Hooks = {}): Promise<Rig> {
  const { admin, adminPool } = db;
  const scheduler = createScheduler();
  world.scheduler = scheduler;
  const did: string[] = [];
  const unplayed: string[] = [];
  /** The step the loop is on, and the one the first public pull request was seen at. */
  const clock: { ticks: number; publicSince?: number } = { ticks: 0 };
  /** Set when the setup is done; the agents only run in steps after that. */
  const made: { rig?: Rig } = {};
  let refusals = scenario.refusedPublishes ?? 0;
  let mainsMoved = false;
  let movedRefusal = false;
  let stale: "due" | "refused" | "done" = scenario.staleFirstPublish === true ? "due" : "done";
  const owner = `acme${n}`;
  const privateName = `${owner}/widgets`;
  const publicName = `${owner}/widgets-public`;
  const [privateId, publicId] = [9001 + n * 10, 9002 + n * 10];
  const seed = { "README.md": "widgets\n", "src/shared.ts": SHARED, "migrations/0001_init.sql": "SELECT 1;\n" };

  const ciRunning = (): boolean =>
    (made.rig !== undefined && hooks.ciRunning?.(made.rig) === true) ||
    (scenario.ciWaitsForAll === true && (github.repos.get(publicName)?.pulls.length ?? 0) < scenario.items.length) || (scenario.slowCi === true && (clock.publicSince === undefined || clock.ticks - clock.publicSince < SLOW_CI_TICKS));
  const github = createFakeGithub({ redCi: scenario.redCi ?? 0, ciRunning, unknownReads: scenario.slowCi ? 2 : 0 });
  if (scenario.tree) {
    github.addRepo(owner, "widgets-public", publicId, false, {}, scenario.tree);
    const privateRepo = github.addRepo(owner, "widgets", privateId, true, {}, scenario.tree);
    github.commit(privateRepo, "main", { "docs/ops/notes.md": "private\n" }, "the private files");
  } else if (scenario.sharedHistory) {
    const first = github.addRepo(owner, "widgets-public", publicId, false, seed);
    const privateRepo = github.addRepo(owner, "widgets", privateId, true, {}, { repo: first.dir, commit: github.head(first, "main")! });
    github.commit(privateRepo, "main", { "docs/ops/notes.md": "private\n" }, "the private files");
  } else {
    github.addRepo(owner, "widgets", privateId, true, { ...seed, "docs/ops/notes.md": "private\n" });
    github.addRepo(owner, "widgets-public", publicId, false, seed);
  }
  const own = github.repos.get(privateName)!;
  const code = github.repos.get(publicName)!;
  const server = await serveRepos(github.repos);

  // The account: a private repository paired with a public one, the App installed on both, auto-merge on.
  const a = await seedAccount(admin, randomUUID());
  await admin.query("UPDATE repos SET gh_owner = $2, gh_name = 'widgets', gh_repo_id = $3, settings = settings || '{\"autoMerge\": true}'::jsonb WHERE id = $1", [a.repoId, owner, privateId]);
  await admin.query("INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) SELECT account_id, installation_id, $2, 'team', $3, 'widgets-public' FROM repos WHERE id = $1", [a.repoId, publicId, owner]);
  await admin.query("UPDATE model_connections SET status = 'ok' WHERE account_id = $1", [a.accountId]);
  await admin.query("UPDATE accounts SET model_budget_usd_month = 5000, hosted_plan_paid = true WHERE id = $1", [a.accountId]);
  for (const r of scenario.settings?.roles ?? []) await admin.query("INSERT INTO role_settings (account_id, repo_id, role, mode, model) VALUES ($1, $2, $3, $4, $5)", [a.accountId, a.repoId, r.role, r.mode, r.model ?? null]);
  for (const r of scenario.settings?.routing ?? []) {
    const changed = await admin.query("UPDATE routing_rows SET model = $3 WHERE role = $1 AND size = $2 AND table_version = (SELECT version FROM routing_tables WHERE status = 'live')", [r.role, r.size, r.model]);
    if (changed.rowCount !== 1) throw new Error(`the routing table has no row for ${r.role}, ${r.size}`);
  }
  await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, $3, $4)", [a.repoId, a.accountId, publicName, ["docs/ops/"]]);

  /** An item with its own words carries no marker; such an item is the only one of its run. */
  const itemIn = (text: string): Item | undefined => scenario.items.find((i) => i.key === /\bITEM-([A-Z])\b/.exec(text)?.[1]) ?? (scenario.items[0]?.text ? scenario.items[0] : undefined);
  const pushes = new Map<string, number>();
  const asked = new Set<string>();

  /** What the builder does: writes the item's change on its branch (which starts at the commit the prompt names, else at the default branch). */
  const build = async (item: Item, branch: string, prompt: string, patch?: string, commits?: readonly string[]) => {
    const done = () => envelope({ verdict: "done", summary: `ITEM-${item.key} done`, files_touched: pathsOf(item), tests: "pnpm test: 1 passed" });
    // A run that pushed nothing leaves nothing on GitHub: nothing of the platform commits for it.
    if (commits?.length === 0) {
      did.push(`no push ${item.key}`);
      return done();
    }
    const push = (pushes.get(item.key) ?? 0) + 1;
    pushes.set(item.key, push);
    const before = github.head(own, branch);
    const from = before ?? /builds on the commit ([0-9a-f]{40})/.exec(prompt)?.[1] ?? "main";
    const files: Record<string, string> = {};
    const removed: string[] = [];
    // A migration keeps the number an earlier renumber round gave it. A renumber round ("git mv") moves it above the default branch's latest.
    const migrations = (ref: string): string[] => github.git(own.dir, "ls-tree", "--name-only", ref, "migrations/").split("\n").filter(Boolean);
    const named = item.changes === "migration" && before ? migrations(before).find((f) => f.endsWith(`_${item.key.toLowerCase()}.sql`)) : undefined;
    for (const file of patch === undefined ? (named ? [named] : pathsOf(item)) : []) {
      if (item.changes === "shared") files[file] = `${github.git(own.dir, "show", `${from}:${file}`)}\n`.replace(new RegExp(`line${item.key} = \\d+`), `line${item.key} = ${push}`);
      else files[file] = item.changes === "migration" ? `SELECT ${push};\n` : `export const ${item.key.toLowerCase()} = ${push};\n`;
    }
    if (named && prompt.includes("git mv")) {
      const base = /the default branch is at ([0-9a-f]{40})/.exec(prompt)![1]!;
      const next = Math.max(...migrations(base).map((f) => Number(/\/(\d+)_/.exec(f)![1]))) + 1;
      const moved = `migrations/${String(next).padStart(4, "0")}_${item.key.toLowerCase()}.sql`;
      files[moved] = github.git(own.dir, "show", `${before}:${named}`) + "\n";
      delete files[named];
      removed.push(named);
    }
    // A recorded step's commits become one, with their messages in order: the product reads them line by line and the last reason for a file wins.
    github.commit(own, branch, files, commits?.join("\n\n") ?? `ITEM-${item.key}: change ${push}`, from, patch, removed);
    for (const pull of own.pulls) if (pull.head === branch && pull.state === "open") github.hooks.push({ action: "synchronize", repo: own, pull });
    did.push(`push ${item.key}${push}`);
    // What the git proxy records for the push a real run makes through it.
    const run = (await admin.query("SELECT r.id, r.work_item_id FROM agent_runs r WHERE r.account_id = $1 AND r.role = 'executor' AND (strpos($2, r.work_item_id::text) > 0 OR strpos($2, r.id::text) > 0) ORDER BY r.created_at DESC LIMIT 1", [a.accountId, branch])).rows[0];
    await recordRunPush(admin, own.dir, { accountId: a.accountId, repoId: a.repoId, workItemId: run.work_item_id, runId: run.id, branch, old: before });
    return done();
  };

  /** A run's checkout sits on what its prompt names: its branch, else the reviewed commit, else the default branch. */
  let updatedFrom: string | undefined;
  const checkoutOf = (call: AgentCall): string => {
    const prompt = [...call.files.values()].join("\n");
    const branch = /git push origin (\S+)/.exec(prompt)?.[1];
    const named = own.pulls.filter((p) => p.state === "open").find((p) => prompt.includes(github.head(own, p.head)!));
    // A sandbox stays on the commit it checked out, wherever the branch goes after that.
    if (!branch && updatedFrom !== undefined && prompt.includes(updatedFrom)) return updatedFrom;
    return (branch ? github.head(own, branch) : null) ?? (named ? github.head(own, named.head) : null) ?? github.head(own, "main")!;
  };
  /**
   * Each role's runs, by sandbox and prompt: with the role, the order names a recorded step. The same sandbox asked again with the same prompt gets the same answer,
   * never a second run; with another prompt it is another run, as a fix round in the builder's kept sandbox is.
   */
  const rounds = new Map<string, Map<string, Promise<string | string[]>>>();
  const working = new Set<Promise<string | string[]>>();

  const sdk = createSandboxSdk(
    {
      agent: async (call) => {
        const prompt = [...call.files.values()].join("\n");
        if (process.env.REHEARSAL_PROMPTS) appendFileSync(process.env.REHEARSAL_PROMPTS, `\n\n===== ${n} ${call.role} =====\n${prompt}`);
        const item = itemIn(prompt);
        // A kept sandbox still holds the earlier run's prompt: the branch is the one this run's own prompt names.
        const branch = ((hooks.ownPrompt ? /git push origin (\S+)/.exec(call.promptFile ?? "") : null) ?? /git push origin (\S+)/.exec(prompt))?.[1];
        const hooked = await hooks.agent?.({ call, prompt, item, branch }, made.rig!);
        if (hooked !== undefined) return hooked;
        if (scenario.agentSteps) {
          // A build's sandbox carries no role in its name; the branch it is told to push is what marks it.
          const role = branch ? "executor" : call.role;
          const seen = rounds.get(role) ?? new Map<string, Promise<string | string[]>>();
          rounds.set(role, seen);
          const run = `${call.sandbox}\n${call.promptFile}`;
          const asked = seen.get(run);
          if (asked) return asked;
          const round = seen.size + 1;
          const answered = (async () => {
            if (!call.promptFile) throw new Error(`${role}, round ${round}: the product fed the agent no prompt file`);
            const limits = JSON.parse(call.files.get("/fx/run-limits.json") ?? "{}") as { max_model_calls?: number };
            const limitHook = [...call.files].find(([file]) => file.endsWith("/limit-hook.sh"))?.[1];
            const context = new Map([...call.files].filter(([file]) => file.startsWith("/fx/context/")));
            const step = await scenario.agentSteps!({ role, round, prompt: call.promptFile, argv: call.argv, maxModelCalls: limits.max_model_calls, limitHook, context, checkout: checkoutOf(call), repo: own.dir, ...(call.alive ? { alive: call.alive } : {}) });
            if (step.exit !== "answer") throw new Error(`${role}, round ${round} ended as "${step.exit}"`);
            if (branch && item) await build(item, branch, prompt, step.patch, step.commits);
            return step.before ? [...step.before, step.answer] : step.answer;
          })().catch((error: Error) => {
            unplayed.push(error.message);
            throw error;
          });
          seen.set(run, answered);
          working.add(answered);
          void answered.finally(() => working.delete(answered)).catch(() => undefined);
          return answered;
        }
        if (branch && item) return build(item, branch, prompt);
        if (call.role === "project-manager" && item) {
          const files = pathsOf(item);
          return envelope({ category: item.category, feasible: true, reason: "", split_proposed: false, summary: `ITEM-${item.key}`, spec: `1. ITEM-${item.key} changes ${files.join(", ")}.\n2. A test pins it.`, acceptance_files: files });
        }
        if (call.role === "code-reviewer") {
          if (scenario.updatedDuringReview && updatedFrom === undefined) {
            updatedFrom = github.head(own, own.pulls.find((p) => p.state === "open")!.head)!;
            for (const repo of [own, code]) github.commit(repo, "main", { "docs/elsewhere.md": "somebody else's change\n" }, "somebody else's change");
            did.push("somebody moves both mains");
          }
          if (scenario.mainsMove && !mainsMoved) {
            mainsMoved = true;
            for (const repo of [own, code]) github.commit(repo, "main", { "docs/elsewhere.md": "somebody else's change\n" }, "somebody else's change");
            did.push("somebody moves both mains");
          }
          if (item?.reviewerAsks && !asked.has(item.key)) {
            asked.add(item.key);
            did.push(`review of ${item.key} asks for a change`);
            return envelope({ verdict: "needs-fix", summary: `ITEM-${item.key} needs a change`, issues: [{ file: pathsOf(item)[0], line: 1, severity: "high", description: "say more", fix: "say more" }] });
          }
        }
        // A feature item's Spec is read by a panel first.
        // A seat answers with its comment, or the panel counts it as missing.
        if ((PANEL_ROLES as readonly string[]).includes(call.role)) {
          if (call.role === scenario.failingSeat) throw new Error(`the ${call.role} seat's run fails`);
          return envelope({ comment: `ITEM-${item?.key ?? "?"}: the ${call.role} sees no obstacle`, stance: "agree", challenge: false });
        }
        if (!["code-reviewer", "security-reviewer", "acceptance-tester"].includes(call.role)) {
          unplayed.push(call.role);
          throw new Error(`the scripted agent does not play the role ${call.role}`);
        }
        return envelope({ verdict: "pass", summary: "ok" });
      },
      // The publish script itself, as the sandbox runs it, with GitHub's two hosts pointed at the fake.
      publish: async (call) => {
        const input = parsePlanePublishInput([...call.files].find(([f]) => f.endsWith("input.json"))![1])!;
        if (stale === "due") {
          stale = "refused";
          did.push("publish turned back: the public main moved");
          return `${phaseLine({ phase: "refused", code: "public_tip_moved" })}\n`;
        }
        // The half-hourly sweep can come due here and send before the driver has moved the mains: they move first, so the order is the same whoever sends.
        if (stale === "refused") moveBothMains();
        if (refusals > 0) {
          refusals -= 1;
          did.push("publish refused by the scan");
          return `${phaseLine({ phase: "refused", code: "scan_refused", refusals: [{ ...(scenario.scanFinds ?? { kind: "identifier", rule_key: "owner-name" }), place: "src/shared.ts" }] })}\n`;
        }
        if (scenario.updatedDuringReview && !movedRefusal) {
          movedRefusal = true;
          did.push("publish A refused:public_tip_moved");
          return `${phaseLine({ phase: "refused", code: "public_tip_moved" })}\n`;
        }
        const said: string[] = [];
        await runPlanePublish(input, {
          gitOrigin: server.origin,
          apiOrigin: "http://api.invalid",
          say: (line) => said.push(line),
          fetchFn: (async (url: URL, init: { method: string; body?: string }) => {
            const res = await github.request({ method: init.method, path: url.pathname, ...(init.body !== undefined && { body: JSON.parse(init.body) as unknown }) });
            return new Response(JSON.stringify(res.body ?? null), { status: res.status });
          }) as never,
        });
        const last = said.at(-1) ?? "";
        const phase = /"phase":"([a-z_]+)"/.exec(last)?.[1];
        const why = /"code":"([a-z_]+)"/.exec(last)?.[1];
        const item = itemIn(input.title) ?? itemIn(input.body);
        did.push(`publish ${item?.key ?? "?"} ${phase}${why ? `:${why}` : ""}`);
        if (phase === "updated") for (const pull of code.pulls) if (pull.head === input.branch && pull.state === "open") github.hooks.push({ action: "synchronize", repo: code, pull });
        return `${said.join("\n")}\n`;
      },
      checkoutHead: (call) => checkoutOf(call),
    },
    [],
  );

  // The product also builds connections of its own, past the one replaced below: the public repository's gets the same fake, and every other is reported by name.
  // Before the routes are imported, so that they get these.
  world.hosted = createFakeHostedPort(github, publicName);
  vi.doMock("../../lib/github/planePushHosted", async (original) => ({
    ...(await original<object>()),
    createLivePlanePushPort: () => new Proxy({}, { get: (_, key) => world.hosted![key as keyof NonNullable<typeof world.hosted>] }),
  }));
  vi.doMock("../../lib/github/setupPush", async (original) => {
    const names = ["createLiveEngineRepoTokenPort", "createLiveSetupPushPort", "createLiveEngineCodeTokenPorts"];
    const refused = names.map((name) => [name, () => {
      world.live.push(name);
      throw new Error(`the rehearsal has nothing in place of ${name}`);
    }]);
    return { ...(await original<object>()), ...Object.fromEntries(refused) };
  });
  const { setInstallationHttpForTests } = await import("../../lib/github/installationHttp");
  setInstallationHttpForTests(async () => ({ request: (req: Parameters<typeof github.request>[0]) => github.request(req) }) as never);
  const workerLib = await import("../../lib/worker");
  const buildWorker = await loadBuildWorker();
  let built: Awaited<ReturnType<Awaited<ReturnType<typeof loadBuildWorker>>>> | undefined;
  workerLib.setWorkerWiringForTests({
    provider: undefined,
    createWorker: async (options) => {
      built ??= await buildWorker({
        ...options,
        vercel: { teamId: "team_rehearsal", projectId: "prj_rehearsal", getToken: async () => "tok" },
        ports: { ...options.ports, planePublish: { ...options.ports.planePublish!, hosted: world.hosted as never }, decryptTenantKey: async () => "fake-key", modelConnection: createFakeModelConnectionPort(), connectionStatus: createTestConnectionStatusPort() },
        targetOverrides: {},
        sdk,
        lookup: async () => [{ address: "140.82.112.3", family: 4 }],
        createPools: async () => ({ runnerPool: db.createPool(runWriterUrlFrom(db.pg.appUserUrl)), platformOpsPool: db.createPool(db.pg.platformOpsUrl), receiptPool: adminPool, close: async () => undefined }),
      });
      return built;
    },
  });

  const { proposalRoutes } = await import("../../../../packages/api/src/routes/proposals.js");
  // The app's kick after an approval is an HTTP call to itself; the run-action sweep does the same work.
  const { runActionDeps, runActionRoutes } = await import("../../../../packages/api/src/routes/run-actions.js");
  const { runActionWorkflow } = await import("../../workflows/runAction");
  runActionDeps.getRunActionSignal = () => ({ signal: async (m) => void (await scheduler.start(runActionWorkflow as never, [(m as { actionId: string }).actionId])) });
  const principal = { accountId: a.accountId, userId: a.userId, type: "session", role: "owner" };
  const press = { pool: db.appPool, principal } as const;

  if (scenario.buildsAtOnce !== undefined) {
    for (const repo of [null, a.repoId]) await admin.query("INSERT INTO build_concurrency_settings (account_id, repo_id, max_builds, version, changed_by) VALUES ($1, $2, $3, 1, $4)", [a.accountId, repo, scenario.buildsAtOnce, a.userId]);
    did.push(`person sets builds at once to ${scenario.buildsAtOnce}`);
  }

  // One proposal per item, all approved at once with a TYPED limit, through the real route.
  for (const [index, item] of scenario.items.entries()) {
    const proposalId = randomUUID();
    await admin.query(
      `INSERT INTO proposals (id, account_id, repo_id, dedupe_key, sources, discussion_number, title, summary, category_hint, provenance, owner_process, state)
       VALUES ($1, $2, $3, $4, '{github_discussion}', $5, $6, $7, $8, 'internal', 'product', 'new')`,
      [proposalId, a.accountId, a.repoId, `gh:discussion:${52 + index}`, 52 + index, item.text?.title ?? `ITEM-${item.key}`, item.text?.body ?? `ITEM-${item.key}: change ${pathsOf(item).join(", ")}.`, item.category],
    );
    await proposalRoutes.find((r) => r.operationId === "approveProposal")!.handler({ ...press, idempotencyKey: randomUUID() } as never, { params: { id: proposalId }, body: { amount_usd: TYPED_USD }, query: {} } as never);
    did.push(`person approves proposal ${item.key}`);
  }

  const cron = async (name: string) => {
    const { GET } = (await import(/* @vite-ignore */ `../../app/api/cron/${name}/route.ts`)) as { GET: (r: NextRequest) => Promise<Response> };
    const res = await GET(new NextRequest(`https://rehearsal.test/api/cron/${name}`, { headers: { authorization: "Bearer rehearsal-cron" } }));
    expect(res.status, `sweep ${name}`).toBe(200);
    // A sweep that is switched off answers 200 too, and then its step never runs.
    for (const part of switchedOff(name, await res.json())) if (!(part in NOT_CONFIGURED_HERE)) off.add(part);
  };
  const off = new Set<string>();

  // GitHub's side of a delivery: signed with the App's webhook secret, through the real route.
  const { githubWebhookHandler, defaultGithubWebhookDeps } = await import("../../app/api/github/webhook/handler");
  const installation = (await admin.query("SELECT i.gh_installation_id FROM installations i JOIN repos r ON r.installation_id = i.id WHERE r.id = $1", [a.repoId])).rows[0].gh_installation_id;
  const hookDeps = {
    ...defaultGithubWebhookDeps(),
    appCredentials: ((kind: string) => {
      if (kind !== "team") throw new Error("not_configured");
      return { appId: "111", privateKeyPem: "unused", webhookSecret: "rehearsal-hook" };
    }) as never,
  };
  const deliver = async (payload: object, delivery: string, event = "pull_request") => {
    const raw = JSON.stringify({ ...payload, installation: { id: Number(installation) } });
    const headers = new Headers({ "x-github-hook-installation-target-id": "111", "x-hub-signature-256": `sha256=${createHmac("sha256", "rehearsal-hook").update(raw).digest("hex")}`, "x-github-event": event, "x-github-delivery": delivery });
    const res = await githubWebhookHandler(new NextRequest("https://rehearsal.test/api/github/webhook", { method: "POST", headers, body: raw }), hookDeps);
    expect(res.status, `webhook ${event}`).toBe(200);
  };
  const UNHEARD = "somebody changes public main, and nobody hears of it";
  // GitHub also says when a default branch moves.
  const mains = new Map([own, code].map((r) => [r, github.head(r, "main")!]));
  // A function, not a constant: the publish stub above calls it too.
  function moveBothMains() {
    stale = "done";
    for (const repo of [own, code]) github.commit(repo, "main", { "docs/elsewhere.md": "somebody else's change\n" }, "somebody else's change");
    did.push("somebody moves both mains");
  }
  const pushed = async () => {
    // The other change lands on both mains once the turned-back publish is written down. A push heard before that finds nothing to send again.
    if (stale === "refused" && (await admin.query("SELECT 1 FROM plane_push_attempts WHERE account_id = $1 AND outcome = 'public_tip_moved'", [a.accountId])).rows.length > 0) moveBothMains();
    if (scenario.publicMovesUnheard && !did.includes(UNHEARD) && code.pulls.length > 0) {
      github.commit(code, "main", { "src/shared.ts": `${github.git(code.dir, "show", "main:src/shared.ts")}\n`.replace("lineE = 0", "lineE = 9") }, "somebody else's change");
      mains.set(code, github.head(code, "main")!);
      did.push(UNHEARD);
    }
    if (scenario.publicMovesUnheard && !did.includes(UNHEARD) && code.pulls.length > 0) {
      github.commit(code, "main", { "src/shared.ts": `${github.git(code.dir, "show", "main:src/shared.ts")}\n`.replace("lineE = 0", "lineE = 9") }, "somebody else's change");
      mains.set(code, github.head(code, "main")!);
      did.push(UNHEARD);
    }
    for (const [repo, before] of mains) {
      const after = github.head(repo, "main")!;
      if (after === before) continue;
      mains.set(repo, after);
      const [login, name] = repo === own ? [owner, "widgets"] : [owner, "widgets-public"];
      const id = repo === own ? privateId : publicId;
      await deliver({ ref: "refs/heads/main", before, after, repository: { id, name, full_name: `${login}/${name}`, default_branch: "main", private: repo === own, owner: { login } }, sender: { login: "fulcrumaxe[bot]", type: "Bot" }, commits: [] }, randomUUID(), "push");
    }
  };
  /** The team's sync: the private default branch takes the public one's files; private-only paths stay. */
  let synced = github.head(code, "main")!;
  const sync = () => {
    const tip = github.head(code, "main")!;
    if (tip === synced) return;
    const files: Record<string, string> = {};
    for (const file of github.git(code.dir, "diff", "--name-only", synced, tip).split("\n").filter(Boolean)) files[file] = `${github.git(code.dir, "show", `${tip}:${file}`)}\n`;
    github.commit(own, "main", files, "sync from the public repository");
    synced = tip;
    did.push("somebody syncs private main");
  };

  // The items the approvals made (the seeded rows of the account are not part of the run).
  const read = async () => {
    const rows = (await admin.query("SELECT * FROM work_items WHERE account_id = $1 AND id <> $2 AND stage <> 'closed' ORDER BY title", [a.accountId, a.workItemId])).rows as Array<Record<string, unknown> & { id: string; stage: string; title: string }>;
    const runs = (await admin.query("SELECT work_item_id, role, status, envelope->>'verdict' AS verdict FROM agent_runs WHERE account_id = $1 AND id <> $2 ORDER BY created_at, role", [a.accountId, a.runId])).rows as Array<{ work_item_id: string; role: string; status: string; verdict: string | null }>;
    const asks = (await admin.query("SELECT work_item_id, decision_type FROM decision_asks WHERE account_id = $1 AND state IN ('open', 'overdue')", [a.accountId])).rows as Array<{ work_item_id: string; decision_type: string }>;
    const events = (await admin.query("SELECT work_item_id, code, reasons FROM work_item_driver_events WHERE account_id = $1 AND code IS NOT NULL ORDER BY created_at, seq", [a.accountId])).rows as Array<{ work_item_id: string; code: string; reasons: string[] }>;
    const refused = (await admin.query("SELECT r.work_item_id, t.outcome FROM plane_push_attempts t JOIN agent_runs r ON r.account_id = t.account_id AND r.id = t.run_id WHERE t.account_id = $1 ORDER BY t.attempt_no", [a.accountId])).rows as Array<{ work_item_id: string; outcome: string | null }>;
    const items = rows.map((w) => ({
      id: w.id,
      key: /ITEM-([A-Z])/.exec(w.title)?.[1] ?? (scenario.items[0]?.text ? scenario.items[0].key : "?"),
      // The last thing the product wrote down about why it stopped, and the last publish that did not go through.
      code: events.filter((e) => e.work_item_id === w.id).map((e) => (e.reasons.length ? `${e.code} (${e.reasons.join(", ")})` : e.code)).at(-1),
      publish: refused.filter((e) => e.work_item_id === w.id).at(-1)?.outcome,
      stage: w.stage,
      marks: Object.entries(w).filter(([k, v]) => v !== null && /needs_human|halt(ed)?_|blocked|hold/.test(k) && v !== 0 && v !== false).map(([k, v]) => `${k}=${String(v)}`),
      runs: runs.filter((r) => r.work_item_id === w.id).map((r) => `${r.role}:${r.status}${r.verdict ? `:${r.verdict}` : ""}`),
      asks: asks.filter((q) => q.work_item_id === w.id).map((q) => q.decision_type),
    }));
    const limits = (await admin.query("SELECT DISTINCT ON (id) id, scope, amount_usd::float8 AS amount, version FROM approval_envelopes WHERE account_id = $1 ORDER BY id, version DESC", [a.accountId])).rows;
    // The product's own reading of what each limit has been drawn on.
    const spent: number[] = [];
    for (const l of limits) spent.push(await envelopeSpentUsd(admin, a.accountId, l.id as string));
    const pauses = (await admin.query("SELECT count(*)::int AS n FROM envelope_pause_asks WHERE account_id = $1", [a.accountId])).rows[0].n as number;
    const pulls = [own, code].flatMap((r) => r.pulls.map((p) => `${r.name}#${p.number}:${p.merged ? "merged" : p.state}`));
    // What the sweep that closes the private pull request and the branch recorded.
    const cleanups = (await admin.query("SELECT outcomes FROM branch_cleanups WHERE account_id = $1 ORDER BY created_at", [a.accountId])).rows.map((r) => (r.outcomes as Array<{ outcome: string }>).map((o) => o.outcome).join(","));
    return { items, limits: limits.map((l) => [l.scope, l.amount, l.version]), spent, pauses, pulls, cleanups };
  };
  /** One line per item: its stage and what the product itself recorded as the reason. */
  const lines = (state: Awaited<ReturnType<typeof read>>) =>
    state.items.map((i) => `ITEM-${i.key}: ${i.stage}${i.code ? ` | recorded: ${i.code}` : ""}${i.publish && i.publish !== "pr_opened" && i.publish !== "updated" ? ` | publish: ${i.publish}` : ""}${i.asks.length ? ` | asks a person: ${i.asks.join(",")}` : ""}${i.marks.length ? ` | ${i.marks.join(" ")}` : ""}`);
  const describe = (state: Awaited<ReturnType<typeof read>>) =>
    [...lines(state), ...state.items.map((i) => `runs ${i.key}: ${i.runs.join(" ")}`), `pulls: ${state.pulls.join(" ")}`, `cleanup: ${state.cleanups.join(" ; ")}`,`happened: ${did.join(" / ")}`, `waiting: ${scheduler.live().map((r) => r.name).join(" ")}`, `not faked: ${[...new Set(github.unknown)].join(" ; ")}`].join("\n");

  made.rig = {
    db, admin, n, scenario, hooks, account: a, owner, privateName, publicName, publicId, github, own, code, server, scheduler, clock, did, unplayed, off, press, runActionRoutes,
    specApproved: new Set<string>(), itemIn, build, ciRunning, cron, deliver, pushed, sync, read, describe, lines, working,
  };
  return made.rig!;
}

/** The press on an item whose category has a Spec to approve, through the real route. */
export async function approveSpecs(rig: Rig, state: State): Promise<void> {
  for (const item of state.items.filter((i) => i.stage === "spec_ready" && !rig.specApproved.has(i.id))) {
    // Only an item whose category has a Spec to approve; one that stops here without one is reported as stuck. The category is the product's own record: a real
    // sorter may read an item otherwise than the scenario meant it.
    const { kind } = (await rig.db.admin.query<{ kind: string | null }>("SELECT kind FROM work_items WHERE id = $1", [item.id])).rows[0]!;
    if (kind !== "feature" && kind !== "critical") continue;
    if (rig.scheduler.live().some((r) => JSON.stringify(r.args).includes(item.id))) continue;
    rig.specApproved.add(item.id);
    rig.did.push(`person approves the Spec of ${item.key}`);
    await rig.runActionRoutes.find((r) => r.operationId === "approveWorkItem")!.handler({ ...rig.press, idempotencyKey: randomUUID() } as never, { params: { id: item.id }, body: {}, query: {} } as never);
  }
}

/** One item per scenario item, each under the one typed limit, and nobody asked for more. */
export function holdsLimits(rig: Rig, state: State, at: string): void {
  expect(state.limits, `one limit per item, the typed one, ${at}`).toEqual(rig.scenario.items.map(() => ["item", TYPED_USD, 1]));
  expect(Math.max(...state.spent), `spend stays inside each limit, ${at}`).toBeLessThanOrEqual(TYPED_USD);
  expect(state.pauses, `nobody is asked for more, ${at}`).toBe(0);
}

/** Done is the public pull requests merged and the sweep having closed the private ones. */
export const allMerged = (rig: Rig, state: State): boolean =>
  state.items.length === rig.scenario.items.length && state.items.every((i) => i.stage === "merged") && rig.scheduler.live().length === 0 && rig.own.pulls.every((p) => p.state !== "open");

export async function rehearse(db: Database, n: number, scenario: Scenario, hooks: Hooks = {}) {
  return runTicks(await setUpWorld(db, n, scenario, hooks));
}

/** Steps the product until the run is done, or nothing has changed for a while. Closes the world. */
export async function runTicks(rig: Rig) {
  const { scenario, hooks, publicName, publicId, owner, github, code, server, scheduler, clock, did, unplayed, off, ciRunning, cron, deliver, pushed, sync, read, describe, lines, working } = rig;
  /** What the app's check for items that stand still says of this account, `minutes` from now. */
  const standsStill = async (minutes: number) =>
    (await listStalledItems({ pool: rig.db.appPool, principal: { accountId: rig.account.accountId, userId: rig.account.userId } }, { limit: 10, now: new Date(Date.now() + minutes * 60_000) })).items;
  let late: { payload: object; delivery: string } | undefined;
  let behind = 0;
  let last = "";
  let quiet = 0;
  try {
    for (let tick = 0; ; tick++) {
      const wasRunning = ciRunning();
      clock.ticks = tick;
      if (clock.publicSince === undefined && code.pulls.length > 0) clock.publicSince = tick;
      for (const name of CRONS) await cron(name);
      expect([...off], "no sweep is switched off").toEqual([]);
      // As GitHub reports a finished CI run: one check_run and one check_suite per open pull request.
      if (scenario.slowCi && wasRunning && !ciRunning()) {
        for (const pull of code.pulls.filter((p) => p.state === "open")) {
          const sha = github.head(code, pull.head)!;
          const pull_requests = [{ number: pull.number, head: { ref: pull.head, sha }, base: { ref: "main", sha: github.head(code, "main")! } }];
          const check = { id: pull.number, name: "test", head_sha: sha, status: "completed", conclusion: "success", app: { id: 15368, slug: "github-actions" }, pull_requests };
          const repository = { id: publicId, name: "widgets-public", full_name: publicName, default_branch: "main", private: false, owner: { login: owner } };
          for (const event of ["check_run", "check_suite"]) await deliver({ action: "completed", [event]: check, repository, sender: { login: "github-actions[bot]", type: "Bot" } }, randomUUID(), event);
          did.push("CI finishes");
        }
      }
      for (const hook of github.hooks.splice(0)) {
        const delivery = { payload: github.payloadOf(hook), delivery: randomUUID() };
        if (scenario.badDelivery && hook.action === "opened" && hook.repo === code && late === undefined) {
          late = delivery;
          continue;
        }
        await deliver(delivery.payload, delivery.delivery);
        // A redelivery carries the same delivery id.
        if (scenario.badDelivery) await deliver(delivery.payload, delivery.delivery);
      }
      if (did.some((d) => d.endsWith("refused:base_diverged"))) behind += 1;
      if (scenario.privateSynced || (scenario.privateFollows === "late" && behind >= 4)) sync();
      if (scenario.privateFollows === "asked") {
        // A booked comparison is a minute ahead and a repeated one five: the run's ticks stand for more than that.
        await rig.db.admin.query("UPDATE plane_parity_checks SET due_at = now() WHERE due_at > now()");
        // The person syncs only once the Inbox says that items wait for it.
        const asked = await rig.db.admin.query<{ reason: string }>("SELECT reason FROM setup_requests WHERE account_id = $1 AND kind = 'parity_drift' AND state = 'open'", [rig.press.principal.accountId]);
        expect(asked.rows.length, "one question for the pair").toBeLessThanOrEqual(1);
        if (asked.rows[0] !== undefined && !rig.did.some((d) => d.startsWith("asked: "))) rig.did.push(`asked: ${asked.rows[0].reason}`);
        if (asked.rows[0]?.reason.includes("go on by themselves")) sync();
        // Every tenth step stands for half an hour gone by: what the cron then does for a refused publish no push will come for again.
        if (tick % 10 === 9) await (await import("../../lib/refusedPublishRetry")).startBackstopRefusedPublishRetries();
      }
      await pushed();
      const settled = async () => {
        do {
          await Promise.allSettled([...working]);
          await scheduler.settle(scenario.patienceMs);
        } while (working.size > 0);
      };
      await settled();
      await (hooks.presses ?? approveSpecs)(rig, await read());
      scheduler.wake();
      await settled();

      const state = await read();
      const at = `tick ${tick}:\n${describe(state)}`;
      // Held after every step, not only at the end.
      await (hooks.check ?? holdsLimits)(rig, state, at);
      // The sweeps also look at earlier cases' accounts, whose repositories this fake does not hold.
      expect([...new Set(github.unknown)].filter((u) => !/ \/repos\/acme\d+\//.test(u) && !/ \/repos\/acme\d+\/widgets(-public)?( |$)/.test(u) || u.includes(`/repos/${owner}/`)), `GitHub was asked something the fake cannot answer, ${at}`).toEqual([]);

      expect(world.live.splice(0), `product code built a live connection the rehearsal does not stand in for, ${at}`).toEqual([]);

      expect(unplayed, `every run has a scripted role (${unplayed.join("; ")}), ${at}`).toEqual([]);
      const done = (hooks.done ?? allMerged)(rig, state);
      // The late delivery arrives after everything: it must not move a merged item back.
      if (done && late) {
        await deliver(late.payload, late.delivery);
        late = undefined;
        continue;
      }
      const now = JSON.stringify([state, did.length]);
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      if (done || quiet >= QUIET_TICKS || tick >= MAX_TICKS) {
        // A job of the app that failed must not pass unseen, whatever the item's stage says afterwards.
        if (!hooks.jobFailedExpected) {
          const failed = await rig.admin.query("SELECT w.planned_pr_key AS part, w.stage, e.code FROM work_item_driver_events e JOIN work_items w ON w.id = e.work_item_id WHERE e.account_id = $1 AND e.kind = 'stopped' AND e.code LIKE 'job_failed%'", [rig.account.accountId]);
          expect(failed.rows, `a job of the app failed, ${at}`).toEqual([]);
          // Not every job writes its failure on an item: the workflow service saw each of them end.
          expect(scheduler.runs.filter((r) => r.error).map((r) => `${r.name}: ${String(r.error)}`), `a job of the app failed, ${at}`).toEqual([]);
        }
        const show = (file: string) => github.git(code.dir, "show", `main:${file}`);
        // A real tree has thousands of files: only their names are kept.
        const files = Object.fromEntries(github.git(code.dir, "ls-tree", "-r", "--name-only", "main").split("\n").map((f) => [f, scenario.tree ? "" : show(f)]));
        // How often the platform itself merged the default branch into an item's branch.
        const broughtUpToDate = (await rig.db.admin.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND kind = 'pr_head_pushed' AND code = 'base_synced'", [rig.press.principal.accountId])).rows.length;
        return { done, state, did, lines: lines(state), at, files, broughtUpToDate, standsStill };
      }
    }
  } finally {
    await server.close();
    github.cleanup();
  }
}
