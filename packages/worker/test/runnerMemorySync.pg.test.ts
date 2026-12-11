import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { repoScopeRef } from "@fx/core/src/memory/index.js";
import { createRunnerMemorySyncFacade } from "../src/runnerMemorySync.js";

// Built from pieces so the source holds no token-shaped literal.
const LIVE = ["opaque", "sync", "live", "token", "9c41b7e2d0"].join("-"); // gitleaks:allow
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * [pg] D#601 memory sync: the worker's half of memory-sync, through the run-writer login the intake uses, against real Postgres. The project is the one PLACED on the runner (read from our rows), the
 * cards are `proposed` runner_agent entries, and the down read gives back exactly the approved ones. One test per exit of the states table (on server only, proposed, approved, rejected, deleted locally, deleted in the app).
 */
describe("memory sync in the worker [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let repoA2: string;
  let runnerA: string;
  let runnerA2: string;
  let runnerB: string;
  let runnerNone: string;
  let refA: string;
  let refA2: string;
  let refB: string;
  let n = 0;
  const facade = () => createRunnerMemorySyncFacade(writerPool);
  const file = (body: string, over: Record<string, unknown> = {}) => ({ name: `m${++n}.md`, sha256: sha(body), kind: "fact" as const, body, why: null, ...over });
  const send = (accountId: string, runnerId: string, files: Array<ReturnType<typeof file>>, secrets: string[] = []) => facade().memorySync({ accountId, runnerId, files, liveSecrets: () => secrets });
  const down = (accountId: string, runnerId: string) => facade().memorySyncDown({ accountId, runnerId });
  const card = async (id: string) => (await admin.query("SELECT * FROM memory_entries WHERE id = $1", [id])).rows[0];
  const stored = async (account: SeedRefs, runnerId: string, body: string): Promise<string> => {
    const out = await send(account.accountId, runnerId, [file(body)]);
    if (out.kind !== "ingested" || out.files[0]!.result !== "stored") throw new Error(`not stored: ${JSON.stringify(out)}`);
    return out.files[0]!.id!;
  };
  const approve = (id: string) => admin.query("UPDATE memory_entries SET status = 'approved', approved_at = now(), expires_at = NULL WHERE id = $1", [id]);
  const refOf = async (repoId: string): Promise<string> => {
    const { rows } = await admin.query("SELECT r.gh_node_id, i.gh_installation_id::text AS inst FROM repos r JOIN installations i ON i.id = r.installation_id WHERE r.id = $1", [repoId]);
    return repoScopeRef(rows[0].gh_node_id, rows[0].inst);
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    repoA2 = randomUUID();
    await admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, 777002, 'team')", [repoA2, a.accountId, a.installationId]);
    await admin.query("UPDATE repos SET gh_node_id = 'R_kgDOSyncRepoA1' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE repos SET gh_node_id = 'R_kgDOSyncRepoA2' WHERE id = $1", [repoA2]);
    await admin.query("UPDATE repos SET gh_node_id = 'R_kgDOSyncRepoA1' WHERE id = $1", [b.repoId]);
    runnerA = await insertRunner(admin, a.accountId, a.userId);
    runnerA2 = await insertRunner(admin, a.accountId, a.userId);
    runnerNone = await insertRunner(admin, a.accountId, a.userId);
    runnerB = await insertRunner(admin, b.accountId, b.userId);
    for (const [acct, repo, runner] of [[a, a.repoId, runnerA], [a, repoA2, runnerA2], [b, b.repoId, runnerB]] as const) {
      await admin.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [acct.accountId, repo, runner]);
    }
    refA = await refOf(a.repoId);
    refA2 = await refOf(repoA2);
    refB = await refOf(b.repoId);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  it("on server only: a file is sent and becomes a proposed card of the placed repository; a secret stays on the server (refused, nothing stored), and the reply holds names and words only", async () => {
    const f = file("state one: prefer small PRs", { why: "from review" });
    const secret = file(`state one token ${LIVE}`);
    const out = await send(a.accountId, runnerA, [f, secret], [LIVE]);
    expect(out).toMatchObject({ kind: "ingested", stored: 1, refused: 1, alreadyKnown: 0 });
    expect(out.kind === "ingested" && out.files.map((x) => x.result)).toEqual(["stored", "secret_detected"]);
    expect(JSON.stringify(out)).not.toContain("prefer small PRs");
    const c = await card((out.kind === "ingested" ? out.files[0]!.id : undefined)!);
    expect(c).toMatchObject({ scope: "repo", scope_ref: refA, status: "proposed", author_kind: "runner_agent", why: "from review" });
    expect(c.provenance).toMatchObject({ source_path: f.name, file_sha: f.sha256 });
    expect((await admin.query("SELECT 1 FROM memory_entries WHERE account_id = $1 AND body LIKE '%' || $2 || '%'", [a.accountId, LIVE])).rowCount).toBe(0);
    expect(JSON.stringify((await admin.query("SELECT payload FROM audit_log WHERE account_id = $1", [a.accountId])).rows)).not.toContain(LIVE);
  });

  it("proposed: a pending card is not written down and not listed as gone; it is also not sent again as a duplicate", async () => {
    const id = await stored(a, runnerA, "state two: proposed only");
    const d = await down(a.accountId, runnerA);
    expect(d.memories.map((m) => m.id)).not.toContain(id);
    expect(d.notApproved).not.toContain(id);
    const again = await send(a.accountId, runnerA, [file("state two: proposed only")]);
    expect(again.kind === "ingested" && again.files[0]!.result).toBe("duplicate");
  });

  it("approved: the card is written down with its id, version, kind, text, reason and hash, and a person approving it is all that puts it there", async () => {
    const id = await stored(a, runnerA, "state three: approved text");
    await approve(id);
    const d = await down(a.accountId, runnerA);
    expect(d.memories).toContainEqual({ id, version: 1, kind: "fact", body: "state three: approved text", why: null, content_sha256: sha("state three: approved text") });
    expect(d.notApproved).not.toContain(id);
  });

  it("rejected: a rejected card is neither written down nor listed as gone, and the same file is previously_rejected, not sent again", async () => {
    const id = await stored(a, runnerA, "state four: to be rejected");
    await admin.query("UPDATE memory_entries SET status = 'rejected', expires_at = NULL WHERE id = $1", [id]);
    const d = await down(a.accountId, runnerA);
    expect(d.memories.map((m) => m.id)).not.toContain(id);
    expect(d.notApproved).not.toContain(id);
    const again = await send(a.accountId, runnerA, [file("State four: to be REJECTED")]);
    expect(again.kind === "ingested" && again.files[0]!.result).toBe("previously_rejected");
  });

  it("deleted locally: nothing the runner sends about a missing file touches the card (no file means no message about it), and the next down read lists it again", async () => {
    const id = await stored(a, runnerA, "state five: removed on the server");
    await approve(id);
    // The runner reports a status with no files (the file is gone): the card is as it was.
    expect(await send(a.accountId, runnerA, [])).toMatchObject({ kind: "ingested", stored: 0, refused: 0 });
    expect((await card(id)).status).toBe("approved");
    expect((await down(a.accountId, runnerA)).memories.map((m) => m.id)).toContain(id);
  });

  it("deleted in the app: a deleted, retired or replaced card is listed as no longer approved and not written down; restored, it is written down again; a purged id is in neither list", async () => {
    const del = await stored(a, runnerA, "state six: deleted in app");
    const ret = await stored(a, runnerA, "state six: retired in app");
    const sup = await stored(a, runnerA, "state six: replaced in app");
    for (const id of [del, ret, sup]) await approve(id);
    await admin.query("UPDATE memory_entries SET status = 'deleted', prior_status = 'approved', deleted_at = now() WHERE id = $1", [del]);
    await admin.query("UPDATE memory_entries SET status = 'retired', prior_status = 'approved' WHERE id = $1", [ret]);
    await admin.query("UPDATE memory_entries SET status = 'superseded', prior_status = 'approved' WHERE id = $1", [sup]);
    let d = await down(a.accountId, runnerA);
    expect(d.notApproved).toEqual(expect.arrayContaining([del, ret, sup]));
    expect(d.memories.map((m) => m.id)).not.toEqual(expect.arrayContaining([del]));
    await admin.query("UPDATE memory_entries SET status = 'approved', prior_status = NULL, deleted_at = NULL WHERE id = $1", [del]);
    d = await down(a.accountId, runnerA);
    expect(d.memories.map((m) => m.id)).toContain(del);
    expect(d.notApproved).not.toContain(del);
    await admin.query("DELETE FROM memory_entries WHERE id = $1", [ret]);
    d = await down(a.accountId, runnerA);
    expect(d.notApproved).not.toContain(ret);
    expect(d.memories.map((m) => m.id)).not.toContain(ret);
  });

  it("tenant scoping: another repository of the same account, another account with the same repository node id, and a runner with nothing placed never see or reach each other's cards", async () => {
    const idA = await stored(a, runnerA, "scope check: repo one only");
    const idA2 = await stored(a, runnerA2, "scope check: repo two only");
    const idB = await stored(b, runnerB, "scope check: account b only");
    for (const id of [idA, idA2, idB]) await approve(id);
    expect((await card(idA)).scope_ref).toBe(refA);
    expect((await card(idA2)).scope_ref).toBe(refA2);
    expect((await card(idB)).scope_ref).toBe(refB);
    expect((await card(idB)).account_id).toBe(b.accountId);
    const ids = async (accountId: string, runner: string) => (await down(accountId, runner)).memories.map((m) => m.id);
    expect(await ids(a.accountId, runnerA)).toContain(idA);
    expect(await ids(a.accountId, runnerA)).not.toEqual(expect.arrayContaining([idA2]));
    expect(await ids(a.accountId, runnerA)).not.toEqual(expect.arrayContaining([idB]));
    expect(await ids(a.accountId, runnerA2)).toEqual(expect.arrayContaining([idA2]));
    expect(await ids(a.accountId, runnerA2)).not.toEqual(expect.arrayContaining([idA]));
    expect(await ids(b.accountId, runnerB)).toEqual(expect.arrayContaining([idB]));
    expect(await ids(b.accountId, runnerB)).not.toEqual(expect.arrayContaining([idA]));
    // A runner id of another account, asked under this account, resolves nothing.
    expect(await down(a.accountId, runnerB)).toEqual({ memories: [], notApproved: [] });
    expect(await down(b.accountId, runnerA)).toEqual({ memories: [], notApproved: [] });
    // A runner with no placed project: nothing is written and nothing comes down.
    expect(await down(a.accountId, runnerNone)).toEqual({ memories: [], notApproved: [] });
    const none = await send(a.accountId, runnerNone, [file("scope check: nowhere to go")]);
    expect(none).toMatchObject({ kind: "ingested", stored: 0, refused: 1 });
    expect(none.kind === "ingested" && none.files[0]!.result).toBe("scope_unresolved");
    // The same words in another repository are not a duplicate there.
    const twin = await send(a.accountId, runnerA2, [file("scope check: repo one only")]);
    expect(twin.kind === "ingested" && twin.files[0]!.result).toBe("stored");
  });

  it("a repository the cloud cannot name (no node id, or no installation) gets nothing written and nothing down", async () => {
    await admin.query("UPDATE repos SET gh_node_id = NULL WHERE id = $1", [repoA2]);
    try {
      expect(await down(a.accountId, runnerA2)).toEqual({ memories: [], notApproved: [] });
      const out = await send(a.accountId, runnerA2, [file("unnamed repo text")]);
      expect(out.kind === "ingested" && out.files[0]!.result).toBe("scope_unresolved");
    } finally {
      await admin.query("UPDATE repos SET gh_node_id = 'R_kgDOSyncRepoA2' WHERE id = $1", [repoA2]);
    }
  });

  it("at most 100 stored cards a day per project: at the allowance the answer is rate_limited with a wait, a status with no files is still taken, and with room for one only the first file is handled", async () => {
    const fill = async (count: number) => {
      await admin.query("DELETE FROM memory_entries WHERE account_id = $1 AND scope_ref = $2", [b.accountId, refB]);
      for (let i = 0; i < count; i++) {
        const body = `allowance filler ${i}`;
        await admin.query(
          `INSERT INTO memory_entries (account_id, scope, scope_ref, kind, body, author_kind, provenance, status, expires_at, content_sha256)
           VALUES ($1, 'repo', $2, 'fact', $3, 'runner_agent', $4::jsonb, 'rejected', NULL, $5)`,
          [b.accountId, refB, body, JSON.stringify({ source_path: `f${i}.md`, file_sha: sha(body) }), sha(body)],
        );
      }
    };
    await fill(100);
    const full = await send(b.accountId, runnerB, [file("over the allowance")]);
    expect(full.kind).toBe("rate_limited");
    expect(full.kind === "rate_limited" && full.retryAfter).toBeGreaterThan(0);
    expect(await send(b.accountId, runnerB, [])).toMatchObject({ kind: "ingested", stored: 0 });
    await fill(99);
    const one = await send(b.accountId, runnerB, [file("last one today"), file("not looked at")]);
    expect(one).toMatchObject({ kind: "ingested", stored: 1 });
    expect(one.kind === "ingested" && one.files).toHaveLength(1);
    // Older than a day no longer counts.
    await admin.query("UPDATE memory_entries SET created_at = now() - interval '25 hours' WHERE account_id = $1 AND scope_ref = $2", [b.accountId, refB]);
    expect((await send(b.accountId, runnerB, [file("a new day")])).kind).toBe("ingested");
  });
});
