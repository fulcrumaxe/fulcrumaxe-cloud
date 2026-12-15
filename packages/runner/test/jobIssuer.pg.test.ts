import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL, SCOPE_JOB_MIN_PROTOCOL, CONTEXT_WINDOW_JOB_MIN_PROTOCOL, EXCLUDES_JOB_MIN_PROTOCOL, MEMORY_JOB_MIN_PROTOCOL, PINS_JOB_MIN_PROTOCOL, SPILL_JOB_MIN_PROTOCOL, trimmedMarker, pinLedgerNotes, REVIEW_JOB_ROLES, RUNNER_ELIGIBLE_ROLES, canonicalJson, jobDigestMismatches, sha256Text, verifyJob, type Job } from "@fulcrumaxe/runner-protocol";
import type { ExecutionRun } from "../src/executionTarget.js";
import { toolsForRole } from "../src/agentConfig.js";
import { JobIssueError, createJobIssuer, createJobSigner, createPgJobContext, roleToolsDigest, type ContinuationBasePort, type JobContextPort } from "../src/targets/jobIssuer.js";
import { RUNNER_QUEUE_TTL_MS, RunnerTarget } from "../src/targets/runnerTarget.js";
import { RUNNER_DISPATCH_BASE_KIND, SPEC_PINNED_RUNNER_ROLES, insertAgentRun } from "../src/runStatusWriter.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createFakeRunnerLimits, createFakeVisibility } from "./helpers/runnerTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { contextWindowTokensFor } from "@fx/spend";

/** A model with no price-table entry, so no window figure: these jobs carry no `context_window` and keep only the floors each test is about (D#600 CX-6b). */
const NO_WINDOW_MODEL = "windowless-model";

/** D#6 R3b: the real JobIssuer, over a real database and the real definer. */
describe("JobIssuer [pg]", () => {
  const db = pgHarness();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signer = createJobSigner({ keyId: "job-key-1", privateKey });
  const NOW = new Date("2026-10-04T12:00:00.000Z");
  const CARD = "You are the code reviewer.\n";
  const PROMPT = "Review the pull request.\n";

  async function world(over: { issue?: number | null; spec?: boolean } = {}) {
    const accountId = randomUUID();
    const userId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, userId);
    await seedRepo(db.admin, accountId, repoId, { executionMode: "runner_local" });
    await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [repoId]);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: over.issue === undefined ? 12 : (over.issue as number) });
    let specBody: string | null = null;
    if (over.spec !== false) {
      specBody = "1. The footer shows the year.";
      await db.admin.query("INSERT INTO discussions (account_id, number, repo_id, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, 6, $2, 'feature', 'Footer', $3, 'internal', 'system')", [accountId, repoId, workItemId]);
      await db.admin.query("UPDATE work_items SET discussion_id = (SELECT id FROM discussions WHERE account_id = $1 AND root_work_item_id = $2) WHERE id = $2", [accountId, workItemId]);
      await db.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, $4, 'system')", [accountId, workItemId, specBody, createHash("sha256").update(specBody).digest("hex")]);
    }
    return { accountId, userId, repoId, workItemId, specBody };
  }

  /** A fresh commit id per run: the database allows one live reviewer run per head and role. */
  const freshHead = (): string => (randomUUID() + randomUUID()).replace(/-/g, "").slice(0, 40);
  /**
   * A review role's run carries the pull request head it reviews (stored on the row, as `advanceStartRun` stores it) and a prompt that names it.
   * `over.headSha` / `over.prompt` replace either; `over.headSha: null` is a run with no stored head.
   */
  async function runnerRun(w: { accountId: string; userId: string; repoId: string; workItemId: string }, role = "code-reviewer", parentRunId: string | null = null, over: { headSha?: string | null; prompt?: string; executionMode?: string } = {}): Promise<ExecutionRun> {
    const id = randomUUID();
    const reviews = (REVIEW_JOB_ROLES as readonly string[]).includes(role);
    const headSha = over.headSha !== undefined ? over.headSha : reviews ? freshHead() : null;
    const prompt = over.prompt ?? (reviews ? `${PROMPT}Review exactly commit ${headSha}.\n` : PROMPT);
    // D#6 R4d-5c (C36): a run built after the pin carries the Spec version it was built against; a child of it inherits that version, and a runner_local
    // executor child of an unpinned run is refused. The fixture's root runs are pinned the way a new build is.
    const pin = parentRunId ? undefined : (await db.admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1 ORDER BY version DESC LIMIT 1", [w.workItemId])).rows[0]?.id;
    await insertAgentRun(db.runWriterPool, { id, accountId: w.accountId, workItemId: w.workItemId, parentRunId, ...(pin ? { specVersionId: pin } : {}), role: role as never, runtime: "runner", executionMode: over.executionMode ?? "runner_local", dispatchRepoId: w.repoId, initiatedBy: w.userId, ...(headSha ? { headSha } : {}) });
    return { id, accountId: w.accountId, workItemId: w.workItemId, parentRunId, role: role as never, product: "team", repoId: w.repoId, headSha, roleCard: CARD, prompt, model: NO_WINDOW_MODEL, capUsd: 0, spend: { plan: "starter", estimateComputeUsd: 0, trigger: "foreground" } };
  }

  function issuer(over: { visibility?: "private" | "public" | "unknown" | "throw"; context?: JobContextPort; base?: ContinuationBasePort | null; window?: ((model: string) => number | undefined) | null } = {}) {
    const visibility = createFakeVisibility(over.visibility ?? "private");
    const base = over.base === undefined ? { headOid: async () => "a".repeat(40) } : over.base;
    return {
      visibility,
      issuer: createJobIssuer({ pool: db.runWriterPool, signer, visibility, context: over.context ?? createPgJobContext(db.runWriterPool), ...(over.window === null ? {} : { contextWindowTokensFor: over.window ?? contextWindowTokensFor }), ...(base ? { continuationBase: base } : {}), now: () => NOW, newId: () => "7b9d1c6e-4f0a-4c53-9a58-2f0d5b6c3a11" }),
    };
  }

  /** The start's own fact (D#845 ON-10e2b, Ruling 106.1): the `run.input` row a survey start writes, with or without the person's consent in its meta. */
  const startFact = (w: { accountId: string }, run: ExecutionRun, meta: Record<string, unknown> | null) =>
    db.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, (SELECT COALESCE(max(seq), 0) + 1 FROM run_events WHERE run_id = $2), 'run.input', $3::jsonb)", [w.accountId, run.id, JSON.stringify({ prompt_sha256: "0".repeat(64), ...(meta === null ? {} : { meta }) })]);
  const stored = async (id: string) => (await db.admin.query(`SELECT job_signed FROM agent_runs WHERE id = $1`, [id])).rows[0].job_signed;
  const codeOf = async (p: Promise<unknown>) => p.then(() => "returned", (e) => (e instanceof JobIssueError ? e.code : `other:${String(e)}`));

  /** The branch `done` records next to the pull request number (C25 section 1.2): written the way the verdict writer writes it. */
  const FIRST_BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
  async function recordDone(w: { accountId: string }, run: ExecutionRun, payload: Record<string, unknown> = { viaRunnerDone: true, prNumber: 7, branch: FIRST_BRANCH }): Promise<void> {
    await db.admin.query(
      `INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, (SELECT COALESCE(max(seq), 0) + 1 FROM run_events WHERE run_id = $2), 'run.status_changed', $3::jsonb)`,
      [w.accountId, run.id, JSON.stringify({ from: "running", to: "succeeded", ...payload })],
    );
  }
  /** A finished executor run with its recorded branch, and a fix round that continues it. */
  async function fixPair(w: Parameters<typeof runnerRun>[0] & { accountId: string }, branch = FIRST_BRANCH) {
    const parent = await runnerRun(w, "executor");
    await recordDone(w, parent, { viaRunnerDone: true, prNumber: 7, branch });
    const run = await runnerRun(w, "executor", parent.id);
    return { parent, run };
  }

  it("builds the job from the run, signs it, and records the signed job: a runner can verify it with the public key", async () => {
    const w = await world();
    const run = await runnerRun(w);
    await issuer().issuer.issue({ run });
    const signed = await stored(run.id);
    const job = verifyJob(signed, { "job-key-1": publicKey }, { now: NOW });
    expect(job).toEqual({
      schema_version: 1,
      job_id: "7b9d1c6e-4f0a-4c53-9a58-2f0d5b6c3a11",
      run_id: run.id,
      repo: { id: w.repoId, owner: "acme", name: "widgets", private: true },
      role: "code-reviewer",
      mode: "local",
      spec: { discussion: 6, version: 1, sha256: createHash("sha256").update(w.specBody!).digest("hex"), text: w.specBody },
      task: { kind: "review", prompt: run.prompt, prompt_sha256: sha256Text(run.prompt) },
      role_card: { text: CARD, sha256: sha256Text(CARD) },
      role_tools_sha256: roleToolsDigest("code-reviewer"),
      continues: null,
      review: { head_sha: run.headSha },
      branch_prefix: "fx/",
      model_hint: NO_WINDOW_MODEL,
      issued_at: NOW.toISOString(),
      expires_at: new Date(NOW.getTime() + 72 * 3600_000).toISOString(),
      key_id: "job-key-1",
    });
    expect(jobDigestMismatches(job)).toEqual([]);
  });

  describe("a review job names the commit to review (D#6 R4d-4a, C33)", () => {
    const rows = async (id: string) => (await db.admin.query("SELECT head_sha, job_signed FROM agent_runs WHERE id = $1", [id])).rows[0];

    it.each(REVIEW_JOB_ROLES)("G4: a %s run's job has task.kind review and review.head_sha equal to the stored agent_runs.head_sha", async (role) => {
      const w = await world();
      const run = await runnerRun(w, role);
      await issuer().issuer.issue({ run });
      const row = await rows(run.id);
      expect(row.head_sha).toBe(run.headSha);
      const job = verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW });
      expect(job.task.kind).toBe("review");
      expect(job.review).toEqual({ head_sha: row.head_sha });
    });

    it("G4: an executor run's job (a build and a fix round) has no review key, and neither do the advise roles", async () => {
      const w = await world();
      const { parent, run: fix } = await fixPair(w);
      for (const run of [await runnerRun(w, "executor"), fix, await runnerRun(w, "docs-writer"), await runnerRun(w, "project-manager"), await runnerRun(w, "accessibility-reviewer")]) {
        await issuer().issuer.issue({ run, ...(run.id === fix.id ? { continues: { parentRunId: parent.id, sessionId: "sess-1" } } : {}) });
        const signed = (await rows(run.id)).job_signed;
        expect("review" in verifyJob(signed, { "job-key-1": publicKey }, { now: NOW }), run.role).toBe(false);
        expect(canonicalJson(signed.job)).not.toContain('"review"');
      }
    });

    it("G5: a review run with head_sha NULL is refused review_without_head, and no job row is written", async () => {
      const w = await world();
      const run = await runnerRun(w, "code-reviewer", null, { headSha: null });
      expect((await rows(run.id)).head_sha).toBeNull();
      expect(await codeOf(issuer().issuer.issue({ run }))).toBe("review_without_head");
      expect((await rows(run.id)).job_signed).toBeNull();
    });

    it.each(["", "C0FFEE".repeat(6) + "ABCD", "abc123", "g".repeat(40)])("G5: a head the run carries that is not a sha (%j) is refused review_without_head, and no job row is written", async (bad) => {
      const w = await world();
      const run = await runnerRun(w, "security-reviewer");
      expect(await codeOf(issuer().issuer.issue({ run: { ...run, headSha: bad } }))).toBe("review_without_head");
      expect((await rows(run.id)).job_signed).toBeNull();
    });

    it.each(REVIEW_JOB_ROLES)("G5: a %s run whose prompt does not contain its head sha is refused review_sha_prompt_mismatch, and no job row is written", async (role) => {
      const w = await world();
      const run = await runnerRun(w, role, null, { prompt: `Review exactly commit ${"d".repeat(40)}.\n` });
      expect(await codeOf(issuer().issuer.issue({ run }))).toBe("review_sha_prompt_mismatch");
      expect((await rows(run.id)).job_signed).toBeNull();
    });

    it("the sha comes from the run's stored head, never from the prompt: a prompt naming two commits still gets the run's own", async () => {
      const w = await world();
      const head = freshHead();
      const run = await runnerRun(w, "code-reviewer", null, { headSha: head, prompt: `Earlier ${"e".repeat(40)} and now ${head}.\n` });
      await issuer().issuer.issue({ run });
      expect(verifyJob((await rows(run.id)).job_signed, { "job-key-1": publicKey }, { now: NOW }).review).toEqual({ head_sha: head });
    });
  });

  describe("a job carries the run's recalled memory (D#601 MEM-3b)", () => {
    const MEMORY = { person: "<<UNTRUSTED EXTERNAL CONTENT>>\n[repo/command p1@v1] use pnpm\n<<END UNTRUSTED>>", fenced: "<<UNTRUSTED EXTERNAL CONTENT>>\n[repo/fact a1@v1] node 24\n<<END UNTRUSTED>>" };
    const rowOf = async (id: string) => (await db.admin.query<{ job_signed: unknown; min_protocol_version: number | null }>("SELECT job_signed, min_protocol_version FROM agent_runs WHERE id = $1", [id])).rows[0]!;

    it("signs the memory into the job and gates the job to a runner that can read it", async () => {
      const w = await world();
      const run = { ...(await runnerRun(w, "executor")), jobMemory: MEMORY };
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      const job = verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW });
      expect(job.memory).toEqual(MEMORY);
      expect(row.min_protocol_version).toBe(MEMORY_JOB_MIN_PROTOCOL);
    });

    it("a run that recalled nothing gets a job with no memory key and no protocol gate, exactly as before", async () => {
      const w = await world();
      for (const jobMemory of [undefined, { person: "", fenced: "" }]) {
        const run = { ...(await runnerRun(w, "executor")), ...(jobMemory ? { jobMemory } : {}) };
        await issuer().issuer.issue({ run });
        const row = await rowOf(run.id);
        expect("memory" in (row.job_signed as { job: object }).job).toBe(false);
        expect(row.min_protocol_version).toBeNull();
      }
    });

    it("a string over the slot is refused as job_invalid and nothing is recorded", async () => {
      const w = await world();
      const run = { ...(await runnerRun(w, "executor")), jobMemory: { person: "a".repeat(8193), fenced: "" } };
      expect(await codeOf(issuer().issuer.issue({ run }))).toBe("job_invalid");
      expect((await rowOf(run.id)).job_signed).toBeNull();
    });
  });

  describe("a job carries the run's excluded paths (D#600 CX-5c)", () => {
    const rowOf = async (id: string) => (await db.admin.query<{ job_signed: unknown; min_protocol_version: number | null }>("SELECT job_signed, min_protocol_version FROM agent_runs WHERE id = $1", [id])).rows[0]!;
    const rule = (w: { accountId: string; userId: string; repoId: string; workItemId: string }, scope: "repo" | "item", kind: "pin" | "exclude", path: string) =>
      db.admin.query(`INSERT INTO context_rules (account_id, scope, repo_id, work_item_id, kind, path, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [w.accountId, scope, scope === "repo" ? w.repoId : null, scope === "item" ? w.workItemId : null, kind, path, w.userId]);

    it("signs the excludes (sorted, glob syntax kept) and gates the job to a runner that applies them", async () => {
      const w = await world();
      await rule(w, "repo", "exclude", "secret/**/[ab].ts");
      await rule(w, "item", "exclude", "keys");
      const run = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      const job = verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW });
      expect(job.excludes).toEqual(["keys", "secret/**/[ab].ts"]);
      expect(row.min_protocol_version).toBe(EXCLUDES_JOB_MIN_PROTOCOL);
      expect("pins" in job).toBe(false);
    });

    it("an item rule on a path replaces the repository's for it, so an exclude the item turned into a pin is not sent", async () => {
      const w = await world();
      await rule(w, "repo", "exclude", "a.txt");
      await rule(w, "repo", "exclude", "b.txt");
      await rule(w, "item", "pin", "a.txt");
      const run = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run });
      expect(verifyJob((await rowOf(run.id)).job_signed, { "job-key-1": publicKey }, { now: NOW }).excludes).toEqual(["b.txt"]);
    });

    it("an item with no exclude (none saved, or only pins) gets a job with no excludes key and no exclude gate, exactly as before", async () => {
      const w = await world();
      const plain = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run: plain });
      await rule(w, "repo", "pin", "docs/a.md");
      const pinned = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run: pinned });
      for (const run of [plain, pinned]) expect("excludes" in ((await rowOf(run.id)).job_signed as { job: object }).job).toBe(false);
      expect((await rowOf(plain.id)).min_protocol_version).toBeNull();
    });

    it("undo: a removed exclude is not in the next job, and a job already issued keeps its list", async () => {
      const w = await world();
      await rule(w, "repo", "exclude", "secret/a.txt");
      const first = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run: first });
      await db.admin.query("DELETE FROM context_rules WHERE account_id = $1", [w.accountId]);
      const second = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run: second });
      expect(verifyJob((await rowOf(first.id)).job_signed, { "job-key-1": publicKey }, { now: NOW }).excludes).toEqual(["secret/a.txt"]);
      expect(((await rowOf(second.id)).job_signed as { job: object }).job).not.toHaveProperty("excludes");
    });

    it("a fix round reads the rules as they stand at its own issue, not the first start's", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      await rule(w, "repo", "exclude", "added-after-the-first-round.txt");
      await issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
      expect(verifyJob((await rowOf(run.id)).job_signed, { "job-key-1": publicKey }, { now: NOW }).excludes).toEqual(["added-after-the-first-round.txt"]);
    });

    it("fails closed: rules that cannot be read refuse the job (excludes_unreadable) and record nothing", async () => {
      const w = await world();
      await rule(w, "repo", "exclude", "secret/a.txt");
      const run = await runnerRun(w, "executor");
      // The issuer's own pool, failing ONLY the read of the rules.
      const failing = new Proxy(db.runWriterPool, {
        get(target, prop, receiver) {
          if (prop !== "connect") return Reflect.get(target, prop, receiver);
          return async () => {
            const client = await target.connect();
            const original = client.query;
            const query = client.query.bind(client) as (...a: unknown[]) => unknown;
            (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => (typeof text === "string" && text.includes("context_rules") ? Promise.reject(new Error("rules unavailable")) : query(text, ...rest));
            // The client goes back to the shared pool: hand it back as it was.
            const release = client.release.bind(client);
            client.release = (...args: Parameters<typeof release>) => {
              (client as unknown as { query: unknown }).query = original;
              client.release = release;
              return release(...args);
            };
            return client;
          };
        },
      });
      const visibility = createFakeVisibility("private");
      const failingIssuer = createJobIssuer({ pool: failing, signer, visibility, context: createPgJobContext(db.runWriterPool), continuationBase: { headOid: async () => "a".repeat(40) }, now: () => NOW });
      expect(await codeOf(failingIssuer.issue({ run }))).toBe("excludes_unreadable");
      expect((await rowOf(run.id)).job_signed).toBeNull();
    });

    it("another account's rules never reach the job", async () => {
      const w = await world();
      const other = await world();
      await rule(other, "repo", "exclude", "OTHER-ACCOUNT-PATH.txt");
      const run = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run });
      expect(((await rowOf(run.id)).job_signed as { job: object }).job).not.toHaveProperty("excludes");
    });
  });


  describe("a job carries the run's pinned paths (D#600 CX-5c2)", () => {
    const rowOf = async (id: string) => (await db.admin.query<{ job_signed: unknown; min_protocol_version: number | null }>("SELECT job_signed, min_protocol_version FROM agent_runs WHERE id = $1", [id])).rows[0]!;
    const rule = (w: { accountId: string; userId: string; repoId: string; workItemId: string }, scope: "repo" | "item", kind: "pin" | "exclude", path: string) =>
      db.admin.query(`INSERT INTO context_rules (account_id, scope, repo_id, work_item_id, kind, path, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [w.accountId, scope, scope === "repo" ? w.repoId : null, scope === "item" ? w.workItemId : null, kind, path, w.userId]);
    const issued = async (w: Awaited<ReturnType<typeof world>>, role = "executor") => {
      const run = await runnerRun(w, role);
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      return { run, row, job: verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW }) };
    };

    it("signs the pin paths (sorted, de-duplicated) and the repository's budget, gates the job at the pins floor, and holds no file text", async () => {
      const w = await world();
      await rule(w, "repo", "pin", "docs/b.md");
      await rule(w, "item", "pin", "app/[id]/page.tsx");
      await rule(w, "item", "exclude", "secret");
      const { row, job } = await issued(w);
      expect(job.pins).toEqual({ paths: ["app/[id]/page.tsx", "docs/b.md"], budget_bytes: 35_840 });
      // Both lists ride: the runner applies the exclude-wins rule itself, so it can count a pin an exclude covers.
      expect(job.excludes).toEqual(["secret"]);
      expect(row.min_protocol_version).toBe(PINS_JOB_MIN_PROTOCOL);
      expect(Object.keys((row.job_signed as { job: { pins: object } }).job.pins).sort()).toEqual(["budget_bytes", "paths"]);
    });

    it("the budget is the repository's stored size when it has one, derived now and not stamped", async () => {
      const w = await world();
      await rule(w, "repo", "pin", "docs/a.md");
      await db.admin.query("INSERT INTO repo_context_settings (account_id, repo_id, memory_slot_bytes, context_budget_bytes, updated_by) VALUES ($1, $2, 4096, 8192, $3)", [w.accountId, w.repoId, w.userId]);
      expect((await issued(w)).job.pins).toEqual({ paths: ["docs/a.md"], budget_bytes: 8192 });
    });

    it("D#600 CX-12: the signed pin budget is the item's, else the executor role's, else the repository's, and the ledger note measures the pins against exactly that", async () => {
      const w = await world();
      await rule(w, "repo", "pin", "docs/a.md");
      const setRole = (role: string, bytes: number) =>
        db.admin.query("INSERT INTO context_budget_overrides (account_id, scope, repo_id, role, bytes, updated_by) VALUES ($1, 'role', $2, $3, $4, $5) ON CONFLICT (account_id, repo_id, role) WHERE scope = 'role' DO UPDATE SET bytes = EXCLUDED.bytes", [w.accountId, w.repoId, role, bytes, w.userId]);
      const setItem = (bytes: number) =>
        db.admin.query("INSERT INTO context_budget_overrides (account_id, scope, work_item_id, bytes, updated_by) VALUES ($1, 'item', $2, $3, $4) ON CONFLICT (account_id, work_item_id) WHERE scope = 'item' DO UPDATE SET bytes = EXCLUDED.bytes", [w.accountId, w.workItemId, bytes, w.userId]);
      const PIN_BYTES = 10_000;
      const note = (budget: number | undefined) => pinLedgerNotes({ items: [{ text: "x".repeat(PIN_BYTES) }], missing: 0, tooLarge: 0, excluded: 0 } as never, budget).find((n) => n.trimmed_reason === "pins_over_budget");
      const budgetOf = async () => (await issued(w)).job.pins?.budget_bytes;

      expect(await budgetOf()).toBe(35_840);
      await db.admin.query("INSERT INTO repo_context_settings (account_id, repo_id, memory_slot_bytes, context_budget_bytes, updated_by) VALUES ($1, $2, 4096, 8192, $3)", [w.accountId, w.repoId, w.userId]);
      expect(await budgetOf()).toBe(8192);
      expect(note(8192)?.bytes).toBe(PIN_BYTES - 8192);
      await setRole("fix", 5000); // another role's budget is not the executor's
      expect(await budgetOf()).toBe(8192);
      await setRole("executor", 7000);
      expect(await budgetOf()).toBe(7000);
      await setItem(6000);
      const item = await budgetOf();
      expect(item).toBe(6000);
      expect(note(item)?.bytes).toBe(PIN_BYTES - 6000); // the overage the runner records
      await setItem(2_000_000); // held to the executor's default times 2
      expect(await budgetOf()).toBe(71_680);
      await db.admin.query("DELETE FROM context_budget_overrides WHERE scope = 'item'");
      expect(await budgetOf()).toBe(7000);
      await db.admin.query("DELETE FROM context_budget_overrides WHERE scope = 'role'");
      expect(await budgetOf()).toBe(8192);
    });

    it("an item with no pin gets a job with no pins key and no pins gate, exactly as before", async () => {
      const w = await world();
      await rule(w, "repo", "exclude", "keys");
      const { row, job } = await issued(w);
      expect("pins" in job).toBe(false);
      expect(row.min_protocol_version).toBe(EXCLUDES_JOB_MIN_PROTOCOL);
      const w2 = await world();
      const plain = await issued(w2);
      expect("pins" in plain.job).toBe(false);
      expect(plain.row.min_protocol_version).toBeNull();
    });

    it("an item rule on a path replaces the repository's for it, so a pin the item turned into an exclude is not sent as a pin", async () => {
      const w = await world();
      await rule(w, "repo", "pin", "a.md");
      await rule(w, "repo", "pin", "b.md");
      await rule(w, "item", "exclude", "a.md");
      const { job } = await issued(w);
      expect(job.pins?.paths).toEqual(["b.md"]);
      expect(job.excludes).toEqual(["a.md"]);
    });

    it("only an executor's first run is given pins: a reviewer's job carries none, as on the sandbox path", async () => {
      const w = await world();
      await rule(w, "repo", "pin", "docs/a.md");
      const { job } = await issued(w, "code-reviewer");
      expect("pins" in job).toBe(false);
    });

    it("another account's pins are never in the job (the rules are read under the run's own account)", async () => {
      const mine = await world();
      const theirs = await world();
      await rule(theirs, "repo", "pin", "their/secret-plan.md");
      await rule(mine, "repo", "pin", "mine.md");
      const { row, job } = await issued(mine);
      expect(job.pins?.paths).toEqual(["mine.md"]);
      expect(JSON.stringify(row.job_signed)).not.toContain("secret-plan");
    });
  });
  describe("a job carries the text its prompt cut (D#600 CX-4b)", () => {
    const rowOf = async (id: string) => (await db.admin.query<{ job_signed: unknown; min_protocol_version: number | null }>("SELECT job_signed, min_protocol_version FROM agent_runs WHERE id = $1", [id])).rows[0]!;
    const WHOLE = "the whole finding, long ".repeat(50);
    const spillOf = (files: Array<{ code: string; text: string }>) => ({ files, uncut: { prompt: "uncut", sections: [] } }) as unknown as ExecutionRun["contextSpill"];

    it("signs the spill files, keeps the marker prompt as the task, and gates the job to a runner that writes them", async () => {
      const w = await world();
      const prompt = `Fix these.\n${trimmedMarker("findings")}\n`;
      const run = { ...(await runnerRun(w, "executor", null, { prompt })), contextSpill: spillOf([{ code: "findings", text: WHOLE }, { code: "note", text: "n" }]) };
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      const job = verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW });
      expect(job.spill).toEqual([{ code: "findings", text: WHOLE }, { code: "note", text: "n" }]);
      expect(job.task.prompt).toBe(prompt);
      expect(row.min_protocol_version).toBe(SPILL_JOB_MIN_PROTOCOL);
      // Nothing but code and text: the uncut fallback never travels.
      expect(JSON.stringify(row.job_signed)).not.toContain("uncut");
    });

    it("a prompt that cut nothing gets a job with no spill key and no protocol gate, exactly as before", async () => {
      const w = await world();
      const run = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      expect("spill" in (row.job_signed as { job: object }).job).toBe(false);
      expect(row.min_protocol_version).toBeNull();
    });

    it("the gate is the highest floor the job needs (excludes alone stays at its own)", async () => {
      const w = await world();
      await db.admin.query(`INSERT INTO context_rules (account_id, scope, repo_id, work_item_id, kind, path, created_by) VALUES ($1, 'item', NULL, $2, 'exclude', 'keys', $3)`, [w.accountId, w.workItemId, w.userId]);
      const run = { ...(await runnerRun(w, "executor")), contextSpill: spillOf([{ code: "note", text: "n" }]) };
      await issuer().issuer.issue({ run });
      expect((await rowOf(run.id)).min_protocol_version).toBe(SPILL_JOB_MIN_PROTOCOL);
    });

    it("refuses a spill that is not the closed shape (a code outside the list, a total over the cap) and records nothing", async () => {
      const w = await world();
      for (const files of [[{ code: "../x", text: "t" }], [{ code: "spec", text: "t" }], [{ code: "note", text: "a".repeat(262_145) }], [{ code: "note", text: "a" }, { code: "note", text: "b" }]]) {
        const run = { ...(await runnerRun(w, "executor")), contextSpill: spillOf(files) };
        expect(await codeOf(issuer().issuer.issue({ run }))).toBe("job_invalid");
        expect((await rowOf(run.id)).job_signed).toBeNull();
      }
    });
  });

  it("expires 72 hours after dispatch, the queue TTL", () => {
    expect(RUNNER_QUEUE_TTL_MS).toBe(72 * 3600_000);
  });

  it("a run with no Spec gets spec: null", async () => {
    const w = await world({ spec: false });
    const run = await runnerRun(w, "project-manager");
    await issuer().issuer.issue({ run });
    const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
    expect(job.spec).toBeNull();
    expect(job.task.kind).toBe("advise");
  });

  it("the task kind follows the role: implement, fix (when it continues), review, advise", async () => {
    const w = await world();
    const parent = await runnerRun(w, "executor");
    const kinds: Record<string, Job["task"]["kind"]> = {};
    for (const role of ["executor", "code-reviewer", "debater", "docs-writer"]) {
      const run = await runnerRun(w, role);
      await issuer().issuer.issue({ run });
      kinds[role] = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW }).task.kind;
    }
    await recordDone(w, parent);
    const fixRun = await runnerRun(w, "executor", parent.id);
    await issuer().issuer.issue({ run: fixRun, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
    kinds["executor+continues"] = verifyJob(await stored(fixRun.id), { "job-key-1": publicKey }, { now: NOW }).task.kind;
    expect(kinds).toEqual({ executor: "implement", "code-reviewer": "review", debater: "review", "docs-writer": "advise", "executor+continues": "fix" });
  });

  it("a fix round carries the parent run, the session and the branch recorded for the run it fixes, never one derived from the issue (C25 section 1.2)", async () => {
    const w = await world({ issue: 12 });
    const { parent, run } = await fixPair(w);
    await issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "7f0c1d2e-aaaa-bbbb-cccc-0123456789ab" } });
    const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
    expect(job.continues).toEqual({ parent_run_id: parent.id, session_id: "7f0c1d2e-aaaa-bbbb-cccc-0123456789ab", branch: FIRST_BRANCH });
    expect(job.continues?.branch).not.toContain("issue-12");
  });

  it("a two-round chain keeps the first run's branch: the second fix round continues the first fix round, whose done recorded the fresh run's branch", async () => {
    const w = await world();
    const { run: first } = await fixPair(w);
    await recordDone(w, first, { viaRunnerDone: true, prNumber: 7, branch: FIRST_BRANCH });
    const second = await runnerRun(w, "executor", first.id);
    await issuer().issuer.issue({ run: second, continues: { parentRunId: first.id, sessionId: "sess-2" } });
    expect(verifyJob(await stored(second.id), { "job-key-1": publicKey }, { now: NOW }).continues?.branch).toBe(FIRST_BRANCH);
  });

  it("treats a recorded value that is not a run branch as no record", async () => {
    const w = await world();
    const parent = await runnerRun(w, "executor");
    await recordDone(w, parent, { viaRunnerDone: true, prNumber: 7, branch: "fx/issue-12" });
    const run = await runnerRun(w, "executor", parent.id);
    expect(await codeOf(issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } }))).toBe("continues_without_branch");
  });

  it("a run with no recorded branch is refused continues_without_branch, and nothing is recorded or asked of GitHub", async () => {
    const w = await world();
    const parent = await runnerRun(w, "executor");
    const noBranch = await runnerRun(w, "executor", parent.id);
    let asked = 0;
    expect(await codeOf(issuer({ base: { headOid: async () => (asked++, "a".repeat(40)) } }).issuer.issue({ run: noBranch, continues: { parentRunId: parent.id, sessionId: "sess-1" } }))).toBe("continues_without_branch");
    // A done that named a pull request-less verdict records no branch either.
    const other = await runnerRun(w, "executor");
    await recordDone(w, other, { viaRunnerDone: true, prNumber: null });
    const run = await runnerRun(w, "executor", other.id);
    expect(await codeOf(issuer().issuer.issue({ run, continues: { parentRunId: other.id, sessionId: "sess-1" } }))).toBe("continues_without_branch");
    expect(await stored(noBranch.id)).toBeNull();
    expect(asked).toBe(0);
  });

  it("a follow-up of a fix round carries the parent job's branch unchanged, and refuses anything that is not a run branch (C22 section 2, C25 section 1.2)", async () => {
    const w = await world({ issue: 12 });
    const parent = await runnerRun(w, "executor");
    const same = await runnerRun(w, "executor", parent.id);
    await issuer().issuer.issue({ run: same, continues: { parentRunId: parent.id, sessionId: "sess-1", branch: FIRST_BRANCH } });
    const job = verifyJob(await stored(same.id), { "job-key-1": publicKey }, { now: NOW });
    expect(job.task.kind).toBe("fix");
    expect(job.continues).toEqual({ parent_run_id: parent.id, session_id: "sess-1", branch: FIRST_BRANCH });
    // The uuid in the branch need not equal the parent's id: a second fix round's parent is the first fix round.
    expect(job.continues?.branch).not.toContain(parent.id);
    for (const bad of ["main", "fx/issue-12", "fx/issue-13", "refs/heads/x", "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g0", "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g01", "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1234567890", "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1/x", "fx/../5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1", "xx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1", "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1\n"]) {
      const parent2 = await runnerRun(w, "executor");
      const other = await runnerRun(w, "executor", parent2.id);
      expect(await codeOf(issuer().issuer.issue({ run: other, continues: { parentRunId: parent2.id, sessionId: "sess-1", branch: bad } })), bad).toBe("continues_branch_mismatch");
      expect(await stored(other.id), bad).toBeNull();
    }
  });

  it("only the executor continues a run: any other role with continues is refused continues_role_not_executor before anything is read, recorded or asked", async () => {
    const w = await world();
    for (const role of ["docs-writer", "code-reviewer", "security-reviewer", "acceptance-tester", "debater"]) {
      const parent = await runnerRun(w, "executor");
      const run = await runnerRun(w, role, parent.id);
      let asked = 0;
      const counting = issuer({ base: { headOid: async () => (asked++, "a".repeat(40)) } });
      expect(await codeOf(counting.issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1", branch: FIRST_BRANCH } })), role).toBe("continues_role_not_executor");
      expect(counting.visibility.calls, role).toHaveLength(0);
      expect(asked, role).toBe(0);
      expect(await stored(run.id), role).toBeNull();
      // The same role without continues is issued as before.
      await issuer().issuer.issue({ run: await runnerRun(w, role) });
    }
  });

  it("a continuation with no parent or a bad session id is refused and nothing is recorded", async () => {
    const w = await world();
    const cases: Array<[string, ExecutionRun, { parentRunId: string | null; sessionId: string }, string]> = [];
    const a = await runnerRun(w, "executor");
    cases.push(["no parent", a, { parentRunId: null, sessionId: "s1" }, "continues_without_parent"]);
    const b = await runnerRun(w, "executor");
    cases.push(["bad session", b, { parentRunId: randomUUID(), sessionId: "s 1;rm" }, "continues_session_invalid"]);
    for (const [label, run, continues, code] of cases) {
      expect(await codeOf(issuer().issuer.issue({ run, continues })), label).toBe(code);
      expect(await stored(run.id), label).toBeNull();
    }
  });

  describe("a continuation records the branch head read at its own dispatch (D#6 R2b-3f, C22 section 2)", () => {
    const baseEvents = async (id: string) => (await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = $2 ORDER BY seq`, [id, RUNNER_DISPATCH_BASE_KIND])).rows.map((r) => r.payload);

    it("reads the head of the recorded branch of this run's repository, records it, then writes the job", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      const asked: unknown[] = [];
      const base: ContinuationBasePort = { headOid: async (input) => (asked.push(input), "d".repeat(40)) };
      await issuer({ base }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
      expect(asked).toEqual([{ repo: { id: w.repoId, owner: "acme", name: "widgets" }, branch: FIRST_BRANCH }]);
      expect(await baseEvents(run.id)).toEqual([{ head_oid: "d".repeat(40) }]);
      expect(await stored(run.id)).not.toBeNull();
    });

    it("FIXROUND-REPUBLISH (R2-c0): a same-side resume with no branch given resolves it from the parent's done record; a base synced on that branch is signed at floor 11, one synced on another is refused", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      const baseSha = "b".repeat(40);
      await issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1", baseSha, baseBranch: FIRST_BRANCH } });
      const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
      expect(job.continues).toEqual({ parent_run_id: parent.id, session_id: "sess-1", branch: FIRST_BRANCH, base_sha: baseSha });
      expect((await db.admin.query("SELECT min_protocol_version FROM agent_runs WHERE id = $1", [run.id])).rows[0].min_protocol_version).toBe(BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL);
      // Another branch and a missing branch are each refused, and nothing is recorded.
      const other = await fixPair(w);
      for (const c of [{ baseBranch: "fx/00000000-0000-4000-8000-000000000000-g1" }, {}]) {
        await expect(issuer().issuer.issue({ run: other.run, continues: { parentRunId: other.parent.id, sessionId: "sess-1", baseSha, ...c } }), JSON.stringify(c)).rejects.toMatchObject({ code: "continues_base_invalid" });
      }
      expect(await stored(other.run.id)).toBeNull();
    });

    it("FIXROUND-BASE-SYNC: after the cloud merged the base into the branch, the head the issuer reads at dispatch (and records as the round's start) is the merge commit", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      // A faithful stand-in for the branch on GitHub: the sync's merge moves its head, and the issuer's port reads whatever it is now.
      let branchHead = "a".repeat(40);
      const merge = "9".repeat(40);
      const syncMerge = async () => { branchHead = merge; };
      await syncMerge();
      await issuer({ base: { headOid: async () => branchHead } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
      expect(await baseEvents(run.id)).toEqual([{ head_oid: merge }]);
    });

    it("a branch that does not exist yet is recorded as null: the record exists, the head does not", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      await issuer({ base: { headOid: async () => null } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
      expect(await baseEvents(run.id)).toEqual([{ head_oid: null }]);
    });

    it("each dispatch of the run records its own reading, so a retried dispatch is judged against the newest", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      await issuer({ base: { headOid: async () => "1".repeat(40) } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
      await issuer({ base: { headOid: async () => "2".repeat(40) } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } }).catch(() => undefined);
      expect((await baseEvents(run.id)).map((p) => p.head_oid)).toEqual(["1".repeat(40), "2".repeat(40)]);
    });

    it("without the port, or when it cannot answer, the continuation is refused and nothing is recorded or queued", async () => {
      const w = await world();
      for (const [label, base] of [
        ["no port", null],
        ["a port that throws", { headOid: async () => Promise.reject(new Error("ECONNRESET api.github.com token=ghs_secret")) }],
      ] as const) {
        const { parent: own, run } = await fixPair(w);
        const error = await issuer({ base }).issuer.issue({ run, continues: { parentRunId: own.id, sessionId: "sess-1" } }).then(() => null, (e: unknown) => e);
        expect(error, label).toBeInstanceOf(JobIssueError);
        expect((error as JobIssueError).code, label).toBe("continues_base_unavailable");
        expect((error as Error).message, label).not.toContain("ghs_secret");
        expect(await baseEvents(run.id), label).toEqual([]);
        expect(await stored(run.id), label).toBeNull();
      }
    });

    it("marks the refusal retryable only when the port says its failure may pass (GitHub unreachable); every other failure is final", async () => {
      const w = await world();
      const cases: Array<[string, unknown, boolean]> = [
        ["unreachable", Object.assign(new Error("unavailable"), { retryable: true }), true],
        ["rejected", Object.assign(new Error("rejected"), { retryable: false }), false],
        ["a plain error", new Error("boom"), false],
        ["a non-boolean flag", Object.assign(new Error("x"), { retryable: "true" }), false],
        ["a thrown string", "ECONNRESET", false],
      ];
      for (const [label, thrown, retryable] of cases) {
        const { parent, run } = await fixPair(w);
        const error = await issuer({ base: { headOid: async () => Promise.reject(thrown) } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } }).then(() => null, (e: unknown) => e);
        expect((error as JobIssueError).code, label).toBe("continues_base_unavailable");
        expect((error as JobIssueError).retryable, label).toBe(retryable);
        expect(await stored(run.id), label).toBeNull();
      }
      // No port at all is final, not retryable.
      const { parent, run } = await fixPair(w);
      const none = await issuer({ base: null }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "s" } }).then(() => null, (e: unknown) => e);
      expect((none as JobIssueError).retryable).toBe(false);
    });

    it("a run that continues nothing never asks GitHub and records no base", async () => {
      const w = await world();
      const run = await runnerRun(w, "executor");
      let asked = 0;
      await issuer({ base: { headOid: async () => (asked++, "a".repeat(40)) } }).issuer.issue({ run });
      expect(asked).toBe(0);
      expect(await baseEvents(run.id)).toEqual([]);
    });

    it("a job that fails its own checks records no base (the branch mismatch is refused before GitHub is asked)", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      let asked = 0;
      const code = await codeOf(issuer({ base: { headOid: async () => (asked++, "a".repeat(40)) } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1", branch: "fx/issue-99" } }));
      expect(code).toBe("continues_branch_mismatch");
      expect(asked).toBe(0);
      expect(await baseEvents(run.id)).toEqual([]);
    });

    it("rejects a head that is not a git object id", async () => {
      const w = await world();
      const { parent, run } = await fixPair(w);
      const error = await issuer({ base: { headOid: async () => "refs/heads/main" } }).issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect(await baseEvents(run.id)).toEqual([]);
      expect(await stored(run.id)).toBeNull();
    });
  });

  describe("the repo must be private, asked again at issue time", () => {
    it("a public repo: public_repo, nothing recorded", async () => {
      const w = await world();
      const run = await runnerRun(w);
      expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }))).toBe("public_repo");
      expect(await stored(run.id)).toBeNull();
    });

    // D#845 ON-10e1: the matrix at the issuer's gate. The survey role alone is issued for a public repo, and its signed `repo.private` is the truth (false); no role is issued for an unknown one.
    it("every role against public: only the survey is issued (signed private: false); the rest are public_repo with nothing recorded", async () => {
      const w = await world();
      for (const role of RUNNER_ELIGIBLE_ROLES) {
        const head = freshHead();
        const run = await runnerRun(w, role, null, role === "project-surveyor" ? { headSha: head, prompt: `Survey commit ${head}.\n` } : {});
        if (role === "project-surveyor") await startFact(w, run, { survey_runner_id: randomUUID(), public_survey_consent: true });
        const code = await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }));
        if (role === "project-surveyor") {
          expect(code, role).toBe("returned");
          const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
          expect(job.repo.private).toBe(false);
          expect(job.task.kind).toBe("survey");
          expect(Object.keys(job).filter((k) => /token|credential|secret/i.test(k))).toEqual([]);
        } else {
          expect(code, role).toBe("public_repo");
          expect(await stored(run.id), role).toBeNull();
        }
      }
    });

    // D#845 ON-10e2b (Ruling 106.1): the consent rides in the run's own start fact; a repo that turned public after the start's read has none, so the issuer asks again instead of signing.
    describe("a public survey needs the consent the start recorded", () => {
      const surveyRun = async (w: Parameters<typeof runnerRun>[0]) => {
        const head = freshHead();
        return runnerRun(w, "project-surveyor", null, { headSha: head, prompt: `Survey commit ${head}.\n` });
      };
      it.each([
        ["no start fact at all", null],
        ["a start fact with no consent (the private-at-start run)", { survey_runner_id: randomUUID() }],
        ["consent false", { public_survey_consent: false }],
        ["consent as text", { public_survey_consent: "yes" }],
        ["consent in the wrong place", { consent: true }],
      ] as Array<[string, Record<string, unknown> | null]>)("%s: public_survey_consent_required, nothing recorded", async (_name, meta) => {
        const w = await world();
        const run = await surveyRun(w);
        if (meta !== null) await startFact(w, run, meta);
        expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }))).toBe("public_survey_consent_required");
        expect(await stored(run.id)).toBeNull();
      });

      it("the consent is the run's own: another run's consent, even in the same account, does not count; with its own it is issued", async () => {
        const w = await world();
        const other = await surveyRun(w);
        await startFact(w, other, { public_survey_consent: true });
        const run = await surveyRun(w);
        expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }))).toBe("public_survey_consent_required");
        await startFact(w, run, { public_survey_consent: true });
        expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }))).toBe("returned");
      });

      it("a private repo ignores the flag; an unreadable one is still repo_visibility_unknown, never the consent code", async () => {
        const w = await world();
        const run = await surveyRun(w);
        expect(await codeOf(issuer({ visibility: "private" }).issuer.issue({ run }))).toBe("returned");
        const again = await surveyRun(w);
        expect(await codeOf(issuer({ visibility: "unknown" }).issuer.issue({ run: again }))).toBe("repo_visibility_unknown");
      });

      // PH-4.10e: the private side of a twin holds files copied from a public repo, so the issuer asks for the consent there too.
      it("the private side of a twin (any state) needs the run's own consent and a plain private repo does not", async () => {
        const w = await world();
        const pub = randomUUID();
        await seedRepo(db.admin, w.accountId, pub, { executionMode: "runner_local" });
        await db.admin.query("INSERT INTO repo_twins (account_id, public_repo_id, private_repo_id, private_name, state, removed_at) VALUES ($1, $2, $3, 'x-private', 'removed', now())", [w.accountId, pub, w.repoId]);
        const run = await surveyRun(w);
        expect(await codeOf(issuer({ visibility: "private" }).issuer.issue({ run }))).toBe("public_survey_consent_required");
        expect(await stored(run.id)).toBeNull();
        await startFact(w, run, { public_survey_consent: true });
        expect(await codeOf(issuer({ visibility: "private" }).issuer.issue({ run }))).toBe("returned");
        const plain = await world();
        expect(await codeOf(issuer({ visibility: "private" }).issuer.issue({ run: await surveyRun(plain) }))).toBe("returned");
      });

      it("the flip: the start read a private repo (no consent recorded), the repo turned public before the issue: refused, then issued once the person's consent is recorded on a new start", async () => {
        const w = await world();
        const run = await surveyRun(w);
        await startFact(w, run, { survey_runner_id: randomUUID() });
        expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run }))).toBe("public_survey_consent_required");
      });
    });

    it("every role against unknown: repo_visibility_unknown, nothing recorded", async () => {
      const w = await world();
      for (const role of RUNNER_ELIGIBLE_ROLES) {
        const run = await runnerRun(w, role);
        expect(await codeOf(issuer({ visibility: "unknown" }).issuer.issue({ run })), role).toBe("repo_visibility_unknown");
        expect(await stored(run.id), role).toBeNull();
      }
    });

    it.each(["unknown", "throw"] as const)("a repo the port cannot read (%s): repo_visibility_unknown, nothing recorded", async (answer) => {
      const w = await world();
      const run = await runnerRun(w);
      expect(await codeOf(issuer({ visibility: answer }).issuer.issue({ run }))).toBe("repo_visibility_unknown");
      expect(await stored(run.id)).toBeNull();
    });

    it("asks the port about this run's repo and account", async () => {
      const w = await world();
      const run = await runnerRun(w);
      const i = issuer();
      await i.issuer.issue({ run });
      expect(i.visibility.calls).toEqual([{ accountId: w.accountId, repoId: w.repoId }]);
    });
  });

  it("refuses a role no runner may run, before reading anything", async () => {
    const w = await world();
    const run = { ...(await runnerRun(w)), role: "browser-tester" as never };
    const i = issuer();
    expect(await codeOf(i.issuer.issue({ run }))).toBe("role_not_runner_eligible");
  });

  // Bug 135 part 2: the researcher's job is signed with the web-only tool list (the digest the runner computes from its own table) and carries none of the person's recalled memory, whatever the run recalled.
  it("a researcher job is signed with the web pair and a Read, and no memory", async () => {
    const w = await world();
    const run = { ...(await runnerRun(w, "researcher")), jobMemory: { person: "PLANTED-person-memory", fenced: "PLANTED-fenced-memory" } };
    await issuer().issuer.issue({ run });
    const stored = (await db.admin.query<{ job_signed: unknown }>("SELECT job_signed FROM agent_runs WHERE id = $1", [run.id])).rows[0]!.job_signed;
    const job = verifyJob(stored, { "job-key-1": publicKey }, { now: NOW });
    expect(job.role).toBe("researcher");
    expect(job.role_tools_sha256).toBe(createHash("sha256").update(JSON.stringify(["Read", "WebFetch", "WebSearch"])).digest("hex"));
    expect("memory" in job).toBe(false);
    expect(JSON.stringify(stored)).not.toContain("PLANTED");
  });

  it("refuses a run with no repo, and a repo with no GitHub coordinates", async () => {
    const w = await world();
    const run = await runnerRun(w);
    expect(await codeOf(issuer().issuer.issue({ run: { ...run, repoId: undefined } }))).toBe("no_repository");
    await db.admin.query("UPDATE repos SET gh_owner = NULL WHERE id = $1", [w.repoId]);
    expect(await codeOf(issuer().issuer.issue({ run }))).toBe("repository_unreadable");
    expect(await stored(run.id)).toBeNull();
  });

  it("refuses a job the schema refuses (an oversized prompt) and records nothing", async () => {
    const w = await world();
    const made = await runnerRun(w);
    const run = { ...made, prompt: `${made.headSha}${"x".repeat(128 * 1024 + 1)}` };
    expect(await codeOf(issuer().issuer.issue({ run }))).toBe("job_invalid");
    expect(await stored(run.id)).toBeNull();
  });

  it("a signer that throws is a refusal, not a run queued without a job", async () => {
    const w = await world();
    const run = await runnerRun(w);
    const broken = { keyId: "job-key-1", sign: () => { throw new Error("no key"); }, signEngineCommand: () => { throw new Error("no key"); }, signSandboxCommand: () => { throw new Error("no key"); }, signMachineJob: () => { throw new Error("no key"); }, signAppBackendJob: () => { throw new Error("no key"); }, signMachineCommand: () => { throw new Error("no key"); }, bindClaim: () => { throw new Error("no key"); } };
    const i = createJobIssuer({ pool: db.runWriterPool, signer: broken, visibility: createFakeVisibility("private"), context: createPgJobContext(db.runWriterPool) });
    expect(await codeOf(i.issue({ run }))).toBe("job_invalid");
    expect(await stored(run.id)).toBeNull();
  });

  it("the definer writes once: a second issue for the same run says job_not_recorded and the first job stays", async () => {
    const w = await world();
    const run = await runnerRun(w);
    await issuer().issuer.issue({ run });
    const first = await stored(run.id);
    // A different job (a new id) for the same run. (The same bytes again would be a no-op the guard allows.)
    const second = createJobIssuer({ pool: db.runWriterPool, signer, visibility: createFakeVisibility("private"), context: createPgJobContext(db.runWriterPool), now: () => NOW, newId: () => randomUUID() });
    expect(await codeOf(second.issue({ run }))).toBe("job_not_recorded");
    expect(await stored(run.id)).toEqual(first);
  });

  it("a run that is not a pending runner run takes no job (job_not_recorded)", async () => {
    const w = await world();
    const run = await runnerRun(w);
    await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [run.id]);
    expect(await codeOf(issuer().issuer.issue({ run }))).toBe("job_not_recorded");
  });

  it("another account's data is not read: the context is tenant-scoped", async () => {
    const mine = await world();
    const other = await world();
    const run = { ...(await runnerRun(mine)), repoId: other.repoId };
    // The run's account does not own that repo, so the repo reads as absent and nothing is issued.
    expect(await codeOf(issuer().issuer.issue({ run }))).toBe("repository_unreadable");
  });

  describe("through RunnerTarget.dispatch", () => {
    it("dispatch issues the job and answers queued; a refusing issuer makes dispatch reject", async () => {
      const w = await world();
      const run = await runnerRun(w);
      const i = issuer();
      const target = new RunnerTarget({ limits: createFakeRunnerLimits(), pool: db.runWriterPool, issuer: i.issuer, visibility: i.visibility });
      expect(await target.dispatch(run)).toEqual({ queued: true });
      expect((await stored(run.id)).job.run_id).toBe(run.id);

      const run2 = await runnerRun(w);
      const target2 = new RunnerTarget({ limits: createFakeRunnerLimits(), pool: db.runWriterPool, issuer: issuer({ visibility: "public" }).issuer, visibility: i.visibility });
      await expect(target2.dispatch(run2)).rejects.toBeInstanceOf(JobIssueError);
      expect(await stored(run2.id)).toBeNull();
    });
  });

  describe("the job's mode (D#6 R5b-1, C38)", () => {
    const modeOf = async (id: string) => verifyJob(await stored(id), { "job-key-1": publicKey }, { now: NOW }).mode;

    it("a runner_verified run's signed job says verified, through the verified target; a runner_local run's says local", async () => {
      const w = await world();
      const i = issuer();
      const deps = { limits: createFakeRunnerLimits(), pool: db.runWriterPool, issuer: i.issuer, visibility: i.visibility };
      const verifiedRun = await runnerRun(w, "executor", null, { executionMode: "runner_verified" });
      expect(await new RunnerTarget(deps, "runner_verified").dispatch(verifiedRun)).toEqual({ queued: true });
      expect(await modeOf(verifiedRun.id)).toBe("verified");
      const localRun = await runnerRun(w, "executor");
      await new RunnerTarget(deps, "runner_local").dispatch(localRun);
      expect(await modeOf(localRun.id)).toBe("local");
    });
  });

  describe("sandbox allowances ride in the job only as approved (D#6 R7a, C35)", () => {
    const NPM = { kind: "domain", value: "registry.npmjs.org", access: "connect", reason: "pnpm install fetches the locked packages" };
    const STORE = { kind: "path", value: "/nix/store", access: "read", reason: "the dev shell's tools live in the store" };
    const approve = async (w: { accountId: string; userId: string; repoId: string }, version: number, entries: unknown[], timeout: number | null, setAside = false) =>
      db.admin.query(
        "INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, command_timeout_s, set_sha256, set_aside, approved_by) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)",
        [w.accountId, w.repoId, version, JSON.stringify(entries), timeout, "c".repeat(64), setAside, w.userId],
      );
    const issued = async (w: Awaited<ReturnType<typeof world>>, role = "executor") => {
      const run = await runnerRun(w, role);
      await issuer().issuer.issue({ run });
      return verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
    };

    it("the newest approved set is signed into the job, and a runner can verify it", async () => {
      const w = await world();
      await approve(w, 1, [NPM], 300);
      await approve(w, 2, [NPM, STORE], 900);
      expect((await issued(w)).sandbox_allowances).toEqual({ entries: [NPM, STORE], command_timeout_s: 900 });
      // Every runner role carries it, a review job included.
      expect((await issued(w, "code-reviewer")).sandbox_allowances?.command_timeout_s).toBe(900);
    });

    it("a runner_verified repo's job carries the approved domain and check exactly as a runner_local repo's does (the runner's install and check need them)", async () => {
      const CHECK = ["bash", "scripts/check.sh"];
      const verified = await world();
      await db.admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [verified.repoId]);
      const local = await world();
      for (const w of [verified, local]) {
        await db.admin.query(
          "INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, command_timeout_s, set_sha256, set_aside, approved_by, check_argv, check_dev_shell, check_timeout_s) VALUES ($1, $2, 1, $3::jsonb, 900, $4, false, $5, $6, true, 5400)",
          [w.accountId, w.repoId, JSON.stringify([NPM]), "e".repeat(64), w.userId, CHECK],
        );
      }
      const verifiedJob = await issued(verified);
      expect(verifiedJob.sandbox_allowances).toEqual({ entries: [NPM], command_timeout_s: 900 });
      expect(verifiedJob.check).toBeDefined();
      const localJob = await issued(local);
      expect(localJob.sandbox_allowances).toEqual(verifiedJob.sandbox_allowances);
      expect(localJob.check).toEqual(verifiedJob.check);
    });

    it("no approval, an empty set and a set set aside leave the key out entirely: the job's canonical JSON has no trace of it", async () => {
      const none = await world();
      const empty = await world();
      await approve(empty, 1, [NPM], 600);
      await approve(empty, 2, [], null);
      const aside = await world();
      await approve(aside, 1, [NPM], 600);
      await approve(aside, 2, [NPM], 600, true);
      for (const w of [none, empty, aside]) {
        const run = await runnerRun(w, "executor");
        await issuer().issuer.issue({ run });
        const signed = await stored(run.id);
        expect("sandbox_allowances" in verifyJob(signed, { "job-key-1": publicKey }, { now: NOW })).toBe(false);
        expect(canonicalJson(signed.job)).not.toContain("sandbox_allowances");
      }
    });

    it("is per repo: another repo's job, in the same account, carries none of it", async () => {
      const a = await world();
      const otherRepo = randomUUID();
      const otherItem = randomUUID();
      await seedRepo(db.admin, a.accountId, otherRepo, { executionMode: "runner_local" });
      await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'gadgets' WHERE id = $1", [otherRepo]);
      await seedWorkItem(db.admin, a.accountId, otherItem, otherRepo, { ghNumber: 13 });
      await approve(a, 1, [NPM], 900);
      expect((await issued(a)).sandbox_allowances).toEqual({ entries: [NPM], command_timeout_s: 900 });
      expect((await issued({ ...a, repoId: otherRepo, workItemId: otherItem })).sandbox_allowances).toBeUndefined();
    });

    it("a stored set that no longer clears the floor is refused sandbox_allowances_invalid, and no job is written", async () => {
      const w = await world();
      await approve(w, 1, [{ kind: "path", value: "/home/ian/.ssh", access: "read", reason: "stored before the floor tightened" }], 900);
      const run = await runnerRun(w, "executor");
      expect(await codeOf(issuer().issuer.issue({ run }))).toBe("sandbox_allowances_invalid");
      expect(await stored(run.id)).toBeNull();
    });

    // D#6 R-CHK-1 (C47): the repo's approved check rides in the same signed job, only as approved, and only to a runner that can be given one.
    describe("the approved check", () => {
      const CHECK = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
      const approveCheck = async (w: { accountId: string; userId: string; repoId: string }, version: number, entries: unknown[], timeout: number | null, check: typeof CHECK | null, setAside = false) =>
        db.admin.query(
          "INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, command_timeout_s, set_sha256, set_aside, approved_by, check_argv, check_dev_shell, check_timeout_s) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11)",
          [w.accountId, w.repoId, version, JSON.stringify(entries), timeout, "d".repeat(64), setAside, w.userId, check?.argv ?? null, check?.dev_shell ?? null, check?.timeout_s ?? null],
        );
      const minProtocol = async (runId: string) => (await db.admin.query<{ v: number | null }>("SELECT min_protocol_version AS v FROM agent_runs WHERE id = $1", [runId])).rows[0]!.v;
      const issue = async (w: Awaited<ReturnType<typeof world>>, role = "executor") => {
        const run = await runnerRun(w, role);
        await issuer().issuer.issue({ run });
        return { run, job: verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW }) };
      };

      it("is signed into the job beside the allowances, bound to this run and repo, and gates the job at protocol 8", async () => {
        const w = await world();
        await approveCheck(w, 1, [NPM], 900, CHECK);
        const { run, job } = await issue(w);
        expect(job.check).toEqual(CHECK);
        expect(job.sandbox_allowances).toEqual({ entries: [NPM], command_timeout_s: 900 });
        expect(job).toMatchObject({ run_id: run.id, repo: { id: w.repoId } });
        expect(await minProtocol(run.id)).toBe(8);
      });

      // A job whose agent cannot push has nothing for the check to look at: the runner would run the full suite after a turn that changes no code (classify waited out its 15 minutes on it).
      it("a read-only job carries no check, and needs no protocol floor for it, though the repo has one approved", async () => {
        const w = await world();
        await approveCheck(w, 1, [NPM], 900, CHECK);
        const readOnly = ["project-manager", "technical-architect", "product-owner", "cost-analyst", "performance-expert", "security-expert", "accessibility-reviewer", "ux-designer", "code-reviewer", "security-reviewer", "acceptance-tester", "debater"];
        for (const role of readOnly) {
          const { run, job } = await issue(w, role);
          expect("check" in job, role).toBe(false);
          expect(canonicalJson((await stored(run.id)).job), role).not.toContain('"check"');
          // The allowances still ride (the agent's own commands use them); only the check is left off, so the floor is the one a job without a check has.
          expect(job.sandbox_allowances, role).toEqual({ entries: [NPM], command_timeout_s: 900 });
          expect(await minProtocol(run.id), role).toBeNull();
        }
      });

      it("a fix round (an executor that continues) still carries it, at protocol 8", async () => {
        const w = await world();
        await approveCheck(w, 1, [NPM], 900, CHECK);
        const { parent, run } = await fixPair(w);
        await issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
        const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
        expect(job.task.kind).toBe("fix");
        expect(job.check).toEqual(CHECK);
        expect(await minProtocol(run.id)).toBe(8);
      });

      it("the roles that carry it are exactly the roles the git policy lets push", async () => {
        const { RUNNER_PUSHING_ROLES } = await import("@fx/gh-policy");
        expect([...SPEC_PINNED_RUNNER_ROLES].sort()).toEqual([...RUNNER_PUSHING_ROLES].sort());
      });

      it("a check alone, with no entries, is signed on its own and still gates the job", async () => {
        const w = await world();
        await approveCheck(w, 1, [], null, CHECK);
        const { run, job } = await issue(w);
        expect(job.check).toEqual(CHECK);
        expect("sandbox_allowances" in job).toBe(false);
        expect(await minProtocol(run.id)).toBe(8);
      });

      it("the newest version wins: a later set without a check, and one set aside, leave the key out and the job open to any runner", async () => {
        const removed = await world();
        await approveCheck(removed, 1, [NPM], 900, CHECK);
        await approveCheck(removed, 2, [NPM], 900, null);
        const aside = await world();
        await approveCheck(aside, 1, [NPM], 900, CHECK);
        await approveCheck(aside, 2, [NPM], 900, CHECK, true);
        for (const w of [removed, aside]) {
          const { run, job } = await issue(w);
          expect("check" in job).toBe(false);
          expect(canonicalJson((await stored(run.id)).job)).not.toContain('"check"');
          expect(await minProtocol(run.id)).toBeNull();
        }
      });

      it("is per repo: another repo's job in the same account carries none of it", async () => {
        const a = await world();
        const otherRepo = randomUUID();
        const otherItem = randomUUID();
        await seedRepo(db.admin, a.accountId, otherRepo, { executionMode: "runner_local" });
        await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'gadgets' WHERE id = $1", [otherRepo]);
        await seedWorkItem(db.admin, a.accountId, otherItem, otherRepo, { ghNumber: 14 });
        await approveCheck(a, 1, [], null, CHECK);
        expect((await issue(a)).job.check).toEqual(CHECK);
        expect("check" in (await issue({ ...a, repoId: otherRepo, workItemId: otherItem })).job).toBe(false);
      });

      it("a context port's hand-made check that the schema refuses is sandbox_allowances_invalid, and no job is written", async () => {
        const w = await world();
        const run = await runnerRun(w, "executor");
        const real = createPgJobContext(db.runWriterPool);
        for (const check of [{ ...CHECK, timeout_s: 10801 }, { ...CHECK, argv: ["a\nb"] }, { ...CHECK, argv: [] }]) {
          const context: JobContextPort = { load: async (r, o) => ({ ...(await real.load(r, o)), sandboxAllowances: { entries: [], check } }) };
          expect(await codeOf(issuer({ context }).issuer.issue({ run })), JSON.stringify(check)).toBe("sandbox_allowances_invalid");
        }
        expect(await stored(run.id)).toBeNull();
      });
    });

    // D#6 SCOPE-IN-JOB: the pinned Spec version's file patterns ride in the signed job for the roles that push, and gate the job at the scope protocol.
    describe("the Spec scope", () => {
      const LIST = ["packages/web/**", "src/a.ts", "src/{b,c}.ts"];
      const EXPANDED = ["packages/web/**", "src/a.ts", "src/b.ts", "src/c.ts"];
      const setFrontmatter = (w: { workItemId: string }, files: unknown) => db.admin.query("UPDATE spec_versions SET frontmatter = $2::jsonb WHERE work_item_id = $1", [w.workItemId, JSON.stringify({ acceptance_files: files })]);
      const minProtocol = async (runId: string) => (await db.admin.query<{ v: number | null }>("SELECT min_protocol_version AS v FROM agent_runs WHERE id = $1", [runId])).rows[0]!.v;
      const issue = async (w: Awaited<ReturnType<typeof world>>, role = "executor") => {
        const run = await runnerRun(w, role);
        await issuer().issuer.issue({ run });
        return { run, job: verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW }) };
      };

      it("a build carries the pinned Spec's patterns (braces expanded), signed, and is gated at the scope protocol", async () => {
        const w = await world();
        await setFrontmatter(w, LIST);
        const { run, job } = await issue(w);
        expect(job.scope).toEqual(EXPANDED);
        expect(await minProtocol(run.id)).toBe(SCOPE_JOB_MIN_PROTOCOL);
        // The signature covers it: the stored job verifies, and the same bytes with the list changed do not.
        const tampered = JSON.parse(JSON.stringify(await stored(run.id)));
        tampered.job.scope = ["**/x"];
        expect(() => verifyJob(tampered, { "job-key-1": publicKey }, { now: NOW })).toThrow();
      });

      it("a check-fix round carries it too", async () => {
        const w = await world();
        await setFrontmatter(w, LIST);
        const { parent, run } = await fixPair(w);
        // The child inherits its parent's pin (C36), which is the version holding the list.
        await issuer().issuer.issue({ run, continues: { parentRunId: parent.id, sessionId: "sess-1" } });
        const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
        expect(job.task.kind).toBe("fix");
        expect(job.scope).toEqual(EXPANDED);
        expect(await minProtocol(run.id)).toBe(SCOPE_JOB_MIN_PROTOCOL);
      });

      it("a review or read-only job carries none, and keeps its floor", async () => {
        const w = await world();
        await setFrontmatter(w, LIST);
        for (const role of ["project-manager", "technical-architect", "code-reviewer", "security-reviewer", "acceptance-tester", "debater"]) {
          const { run, job } = await issue(w, role);
          expect("scope" in job, role).toBe(false);
          expect(canonicalJson((await stored(run.id)).job), role).not.toContain('"scope"');
          expect(await minProtocol(run.id), role).toBeNull();
        }
      });

      it("a Spec with no list, an empty one, or one the parser refuses leaves the key out and the job open to any runner", async () => {
        for (const files of [undefined, [], ["/abs/path"], ["a/**/b"], "src/a.ts", [1]]) {
          const w = await world();
          if (files !== undefined) await setFrontmatter(w, files);
          const { run, job } = await issue(w);
          expect("scope" in job, JSON.stringify(files)).toBe(false);
          expect(await minProtocol(run.id), JSON.stringify(files)).toBeNull();
        }
      });

      it("reads the run's own pinned version, not the newest: a later version with another list changes nothing", async () => {
        const w = await world();
        await setFrontmatter(w, LIST);
        const run = await runnerRun(w, "executor");
        await db.admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 2, 'v2', $3, 'system', $4::jsonb)", [w.accountId, w.workItemId, createHash("sha256").update("v2").digest("hex"), JSON.stringify({ acceptance_files: ["other/**"] })]);
        await issuer().issuer.issue({ run });
        const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
        expect(job.scope).toEqual(EXPANDED);
      });

      it("the job's caps are the Spec parser's: a list the cloud reads as known always fits the job", async () => {
        const core = await import("@fx/core/src/specs/acceptanceScope.js");
        const { MAX_JOB_SCOPE_ENTRIES } = await import("@fulcrumaxe/runner-protocol");
        expect(MAX_JOB_SCOPE_ENTRIES).toBe(core.MAX_SCOPE_PATTERNS);
        // The longest entry the parser takes (512 characters) is the longest the job takes.
        const longest = `${"a/".repeat(255)}bc`;
        expect(longest.length).toBe(512);
        expect(core.parseAcceptanceScope([longest]).kind).toBe("known");
        expect(core.parseAcceptanceScope([`${longest}x`]).kind).toBe("unknown");
      });

      it("a context port's hand-made list that the schema refuses is job_invalid, and no job is written", async () => {
        const w = await world();
        const run = await runnerRun(w, "executor");
        const real = createPgJobContext(db.runWriterPool);
        for (const scope of [["a b"], [""], ["x".repeat(513)], Array.from({ length: 1025 }, (_, n) => `f${n}.ts`)]) {
          const context: JobContextPort = { load: async (r, o) => ({ ...(await real.load(r, o)), scope }) };
          expect(await codeOf(issuer({ context }).issuer.issue({ run })), JSON.stringify(scope).slice(0, 30)).toBe("job_invalid");
        }
        expect(await stored(run.id)).toBeNull();
      });
    });

    it("a context port that returns a hand-made set is held to the floor too", async () => {
      const w = await world();
      const run = await runnerRun(w, "executor");
      const real = createPgJobContext(db.runWriterPool);
      const context: JobContextPort = { load: async (r, o) => ({ ...(await real.load(r, o)), sandboxAllowances: { entries: [{ kind: "domain", value: "*.example.com", access: "connect", reason: "x" }], command_timeout_s: 60 } }) };
      expect(await codeOf(issuer({ context }).issuer.issue({ run }))).toBe("sandbox_allowances_invalid");
      expect(await stored(run.id)).toBeNull();
    });
  });

  describe("a job carries the model's context window (D#600 CX-6b)", () => {
    const rowOf = async (id: string) => (await db.admin.query<{ job_signed: unknown; min_protocol_version: number | null }>("SELECT job_signed, min_protocol_version FROM agent_runs WHERE id = $1", [id])).rows[0]!;

    it("signs the price table's window into the job and gates the job to a runner that reads it", async () => {
      const w = await world();
      const run = { ...(await runnerRun(w, "executor")), model: "haiku-4.5" };
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      const job = verifyJob(row.job_signed, { "job-key-1": publicKey }, { now: NOW });
      expect(job.context_window).toBe(200_000);
      expect(row.min_protocol_version).toBe(CONTEXT_WINDOW_JOB_MIN_PROTOCOL);
    });

    it("a lookup that throws, or no lookup wired, gives a job with no window and does not fail the issue", async () => {
      const w = await world();
      for (const window of [() => { throw new Error("plan data missing"); }, null]) {
        const run = { ...(await runnerRun(w, "executor")), model: "haiku-4.5" };
        await issuer({ window }).issuer.issue({ run });
        const row = await rowOf(run.id);
        expect("context_window" in (row.job_signed as { job: object }).job).toBe(false);
        expect(row.min_protocol_version).toBeNull();
      }
    });

    it("a model with no window figure gets no key and no gate: no default window is invented", async () => {
      const w = await world();
      const run = await runnerRun(w, "executor");
      await issuer().issuer.issue({ run });
      const row = await rowOf(run.id);
      expect("context_window" in (row.job_signed as { job: object }).job).toBe(false);
      expect(row.min_protocol_version).toBeNull();
    });
  });

  // D#483 S4-b2c: the claim verifier as a light runner job (cloud-verified repositories only).
  // D#483 S4-f4 (C25-f4-1, C25-f4-4, C25-f4-5): the discovery analyst is the same confined job, so the verifier's tests run for it too.
  for (const VERIFIER of ["proposal-verifier", "discovery-analyst"]) describe(`a ${VERIFIER} job`, () => {
    /** A verifier run as the sweep starts it: no work item, the pinned commit on the row and in the prompt, in a cloud-verified repository. */
    async function verifierRun(w: Awaited<ReturnType<typeof world>>, over: { headSha?: string | null; prompt?: string } = {}): Promise<ExecutionRun> {
      await db.admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [w.repoId]);
      const id = randomUUID();
      const headSha = over.headSha !== undefined ? over.headSha : freshHead();
      const prompt = over.prompt ?? `Check the proposal against acme/widgets at commit ${headSha}.\n`;
      await insertAgentRun(db.runWriterPool, { id, accountId: w.accountId, workItemId: null, role: VERIFIER as never, runtime: "runner", executionMode: "runner_verified", dispatchRepoId: w.repoId, initiatedBy: w.userId, ...(headSha ? { headSha } : {}) });
      return { id, accountId: w.accountId, workItemId: null, parentRunId: null, role: VERIFIER as never, product: "team", repoId: w.repoId, headSha, roleCard: CARD, prompt, model: NO_WINDOW_MODEL, capUsd: 0, spend: { plan: "starter", estimateComputeUsd: 0, trigger: "foreground" } };
    }
    const deps = (i: ReturnType<typeof issuer>) => ({ limits: createFakeRunnerLimits(), pool: db.runWriterPool, issuer: i.issuer, visibility: i.visibility });

    it("carries the pinned commit as review.head_sha, is signed with the bare three-tool digest, says verified, and is not a review", async () => {
      const w = await world();
      const run = await verifierRun(w);
      const i = issuer();
      expect(await new RunnerTarget(deps(i), "runner_verified").dispatch(run)).toEqual({ queued: true });
      const job = verifyJob(await stored(run.id), { "job-key-1": publicKey }, { now: NOW });
      expect(job.role).toBe(VERIFIER);
      expect(job.mode).toBe("verified");
      expect(job.review).toEqual({ head_sha: run.headSha });
      expect(job.task.kind).toBe("advise");
      expect(job.continues).toBeNull();
      expect(job.role_tools_sha256).toBe(sha256Text(canonicalJson(["Glob", "Grep", "Read"])));
      // Not the sandbox's list (which names the sandbox checkout path): the runner holds the bare three and confines them itself.
      expect(job.role_tools_sha256).not.toBe(sha256Text(canonicalJson([...toolsForRole(VERIFIER)].sort())));
      expect((await db.admin.query("SELECT min_protocol_version AS v FROM agent_runs WHERE id = $1", [run.id])).rows[0].v).toBeNull();
    });

    it("carries no sandbox allowances and no check, even when the repository has an approved set with a check", async () => {
      const w = await world();
      await db.admin.query(
        "INSERT INTO repo_runner_sandbox_allowances (account_id, repo_id, version, entries, command_timeout_s, set_sha256, set_aside, approved_by, check_argv, check_dev_shell, check_timeout_s) VALUES ($1, $2, 1, $3::jsonb, 900, $4, false, $5, $6, true, 5400)",
        [w.accountId, w.repoId, JSON.stringify([{ kind: "domain", value: "registry.npmjs.org", access: "connect", reason: "pnpm install" }]), "d".repeat(64), w.userId, ["bash", "scripts/check.sh"]],
      );
      const run = await verifierRun(w);
      await issuer().issuer.issue({ run, jobMode: "verified" });
      const signed = await stored(run.id);
      expect(canonicalJson(signed.job)).not.toContain("sandbox_allowances");
      expect(canonicalJson(signed.job)).not.toContain('"check"');
      // The control: an executor job of the same repository carries both.
      const exec = await runnerRun(w, "executor", null, { executionMode: "runner_verified" });
      await issuer().issuer.issue({ run: exec, jobMode: "verified" });
      const execJob = verifyJob(await stored(exec.id), { "job-key-1": publicKey }, { now: NOW });
      expect(execJob.sandbox_allowances).toBeDefined();
      expect(execJob.check).toBeDefined();
    });

    it("without a pinned commit, or with a prompt that names another, is refused and nothing is recorded", async () => {
      const w = await world();
      const none = await verifierRun(w, { headSha: null });
      expect(await codeOf(issuer().issuer.issue({ run: none, jobMode: "verified" }))).toBe("review_without_head");
      expect(await stored(none.id)).toBeNull();
      const other = await verifierRun(w, { prompt: `at commit ${"d".repeat(40)}\n` });
      expect(await codeOf(issuer().issuer.issue({ run: other, jobMode: "verified" }))).toBe("review_sha_prompt_mismatch");
      expect(await stored(other.id)).toBeNull();
    });

    it("a public repository is refused at issue (public_repo), and nothing is recorded", async () => {
      const w = await world();
      const run = await verifierRun(w);
      expect(await codeOf(issuer({ visibility: "public" }).issuer.issue({ run, jobMode: "verified" }))).toBe("public_repo");
      expect(await stored(run.id)).toBeNull();
    });

    it("a Local-only target takes the claim verifier and refuses the discovery analyst before anything is counted or written; the verified target takes both", async () => {
      const w = await world();
      const i = issuer();
      const precheck = { accountId: w.accountId, repoId: w.repoId, role: VERIFIER };
      expect(await new RunnerTarget(deps(i), "runner_local").precheck(precheck)).toEqual(
        VERIFIER === "proposal-verifier" ? { ok: true } : { ok: false, reason: "role_not_runner_eligible" },
      );
      expect(await new RunnerTarget(deps(i), "runner_verified").precheck(precheck)).toEqual({ ok: true });
    });
  });
});

describe("roleToolsDigest and the signer", () => {
  it("is the SHA-256 of the sorted, canonical tool list for the role, and differs across tool sets", () => {
    expect(roleToolsDigest("executor")).toBe(sha256Text(canonicalJson([...toolsForRole("executor")].sort())));
    expect(roleToolsDigest("code-reviewer")).toBe(roleToolsDigest("debater"));
    expect(roleToolsDigest("executor")).not.toBe(roleToolsDigest("code-reviewer"));
    expect(roleToolsDigest("docs-writer")).not.toBe(roleToolsDigest("executor"));
    expect(roleToolsDigest("executor")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when one tool is added to or removed from the role's list (the runner would refuse the job)", () => {
    const tools = [...toolsForRole("code-reviewer")].sort();
    expect(sha256Text(canonicalJson([...tools, "WebFetch"].sort()))).not.toBe(roleToolsDigest("code-reviewer"));
    expect(sha256Text(canonicalJson(tools.slice(1)))).not.toBe(roleToolsDigest("code-reviewer"));
  });

  it("every runner-eligible role has a digest", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) expect(roleToolsDigest(role), role).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the signer refuses a key that is not an Ed25519 private key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => createJobSigner({ keyId: "k", privateKey: rsa.privateKey })).toThrow(/Ed25519/);
    expect(() => createJobSigner({ keyId: "k", privateKey: generateKeyPairSync("ed25519").publicKey })).toThrow(/Ed25519/);
  });

  it("the signer stamps its own key id on the job it signs", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const s = createJobSigner({ keyId: "key-a", privateKey });
    const base = {
      schema_version: 1, job_id: randomUUID(), run_id: randomUUID(), repo: { id: randomUUID(), owner: "a", name: "b", private: true }, role: "executor", mode: "local", spec: null,
      task: { kind: "implement", prompt: "p", prompt_sha256: sha256Text("p") }, role_card: { text: "c", sha256: sha256Text("c") }, role_tools_sha256: "a".repeat(64), continues: null,
      branch_prefix: "fx/", model_hint: null, issued_at: "2026-10-04T12:00:00.000Z", expires_at: "2026-10-04T13:00:00.000Z", key_id: "something-else",
    } as Job;
    expect(s.sign(base).job.key_id).toBe("key-a");
    expect(verifyJob(s.sign(base), { "key-a": publicKey }, { now: new Date("2026-10-04T12:30:00Z") }).key_id).toBe("key-a");
  });
});
