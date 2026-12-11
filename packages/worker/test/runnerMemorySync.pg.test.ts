import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

  describe("D#601 PR-A2: the server on the card, the notices and the removal report", () => {
    const sendX = (accountId: string, runnerId: string, files: Array<ReturnType<typeof file>>, extra: { tooLarge?: string[]; gone?: string[]; deletedLocally?: string[] } = {}, secrets: string[] = []) =>
      facade().memorySync({ accountId, runnerId, files, liveSecrets: () => secrets, ...extra });
    const notices = async (accountId: string, runnerId: string) =>
      (await admin.query("SELECT file_name, reason FROM memory_sync_notices WHERE account_id = $1 AND runner_id = $2 ORDER BY file_name", [accountId, runnerId])).rows;
    // The earlier tests of this file leave their own notices (a refused secret): these start from none.
    beforeEach(async () => {
      await admin.query("DELETE FROM memory_sync_notices WHERE account_id = ANY($1::uuid[])", [[a.accountId, b.accountId]]);
    });
    const flagged = async (id: string) => (await admin.query("SELECT runner_id FROM memory_entry_local_deletes WHERE entry_id = $1", [id])).rows;

    it("every card a sync stores carries the verified runner's id in its provenance, and nothing else names a server", async () => {
      const id = await stored(a, runnerA, "provenance names the runner");
      const e = await card(id);
      expect(e.provenance.runner_id).toBe(runnerA);
      expect(JSON.stringify(e.provenance)).not.toMatch(/server/i);
      const other = await stored(a, runnerA2, "provenance of the other machine");
      expect((await card(other)).provenance.runner_id).toBe(runnerA2);
    });

    it("the database refuses a runner_id that is not a uuid, or on a card a runner did not write (the second layer behind the intake)", async () => {
      const insert = (author: string, runner: unknown) =>
        admin.query(
          `INSERT INTO memory_entries (account_id, scope, scope_ref, kind, body, author_kind, provenance, status, content_sha256) VALUES ($1, 'repo', $2, 'fact', $3, $4, $5::jsonb, 'rejected', $6)`,
          [a.accountId, refA, `second layer ${author} ${String(runner)}`, author, JSON.stringify({ runner_id: runner }), sha(`second layer ${author} ${String(runner)}`)],
        );
      await expect(insert("runner_agent", "not-a-uuid")).rejects.toThrow(/provenance_check/);
      await expect(insert("runner_agent", 7)).rejects.toThrow(/provenance_check/);
      await expect(insert("person", runnerA)).rejects.toThrow(/provenance_check/);
      await expect(insert("runner_agent", runnerA)).resolves.toBeDefined();
    });

    it("a secret becomes a refused_secret notice (file name and word only, no text anywhere), and clears when the same name is later sent and kept", async () => {
      const bad = file(`notice token ${LIVE}`, { name: "leaky.md" });
      const out = await sendX(a.accountId, runnerA, [bad], {}, [LIVE]);
      expect(out).toMatchObject({ kind: "ingested", refused: 1 });
      expect(await notices(a.accountId, runnerA)).toEqual([{ file_name: "leaky.md", reason: "refused_secret" }]);
      const dump = JSON.stringify((await admin.query("SELECT * FROM memory_sync_notices")).rows) + JSON.stringify((await admin.query("SELECT payload FROM audit_log WHERE account_id = $1", [a.accountId])).rows);
      expect(dump).not.toContain(LIVE);
      // The person edits the file: a new hash under the same name is a new attempt, and it is kept.
      await sendX(a.accountId, runnerA, [file("notice rewritten without it", { name: "leaky.md" })]);
      expect(await notices(a.accountId, runnerA)).toEqual([]);
    });

    it("too_large is the runner's whole current list: it replaces the too-long notices, an empty list clears them, an absent one leaves them; gone clears either reason", async () => {
      await sendX(a.accountId, runnerA, [], { tooLarge: ["big1.md", "big2.md"] });
      expect(await notices(a.accountId, runnerA)).toEqual([{ file_name: "big1.md", reason: "too_large" }, { file_name: "big2.md", reason: "too_large" }]);
      await sendX(a.accountId, runnerA, [], {});
      expect((await notices(a.accountId, runnerA)).map((r) => r.file_name)).toEqual(["big1.md", "big2.md"]);
      await sendX(a.accountId, runnerA, [], { tooLarge: ["big2.md", "big3.md"] });
      expect((await notices(a.accountId, runnerA)).map((r) => r.file_name)).toEqual(["big2.md", "big3.md"]);
      await sendX(a.accountId, runnerA, [], { gone: ["big3.md"] });
      expect((await notices(a.accountId, runnerA)).map((r) => r.file_name)).toEqual(["big2.md"]);
      await sendX(a.accountId, runnerA, [], { tooLarge: [] });
      expect(await notices(a.accountId, runnerA)).toEqual([]);
      const leaky = file(`gone token ${LIVE}`, { name: "leaky2.md" });
      await sendX(a.accountId, runnerA, [leaky], {}, [LIVE]);
      await sendX(a.accountId, runnerA, [], { gone: ["leaky2.md"] });
      expect(await notices(a.accountId, runnerA)).toEqual([]);
    });

    it("notices are per runner and per account: another runner's and another account's notices are untouched by a clear, and a runner keeps at most 50", async () => {
      await sendX(a.accountId, runnerA, [], { tooLarge: ["same.md"] });
      await sendX(a.accountId, runnerA2, [], { tooLarge: ["same.md"] });
      await sendX(b.accountId, runnerB, [], { tooLarge: ["same.md"] });
      await sendX(a.accountId, runnerA, [], { gone: ["same.md"] });
      expect(await notices(a.accountId, runnerA)).toEqual([]);
      expect(await notices(a.accountId, runnerA2)).toEqual([{ file_name: "same.md", reason: "too_large" }]);
      expect(await notices(b.accountId, runnerB)).toEqual([{ file_name: "same.md", reason: "too_large" }]);
      await sendX(a.accountId, runnerA2, [], { tooLarge: Array.from({ length: 50 }, (_, i) => `cap${String(i).padStart(2, "0")}.md`) });
      expect(await notices(a.accountId, runnerA2)).toHaveLength(50);
      await sendX(a.accountId, runnerA2, [], { tooLarge: [] });
      await sendX(b.accountId, runnerB, [], { tooLarge: [] });
    });

    it("deleted_locally flags an approved card of the placed repository and changes nothing about the card; another repository's card, another account's card, a proposed card and a made-up id are dropped", async () => {
      const mine = await stored(a, runnerA, "flag me when my file is deleted");
      await approve(mine);
      const proposed = await stored(a, runnerA, "still waiting for review");
      const otherRepo = await stored(a, runnerA2, "belongs to the other repository");
      await approve(otherRepo);
      const theirs = await stored(b, runnerB, "belongs to another account");
      await approve(theirs);
      const before = await card(mine);
      await sendX(a.accountId, runnerA, [], { deletedLocally: [mine, proposed, otherRepo, theirs, randomUUID()] });
      expect(await flagged(mine)).toEqual([{ runner_id: runnerA }]);
      for (const id of [proposed, otherRepo, theirs]) expect(await flagged(id)).toEqual([]);
      const after = await card(mine);
      expect({ status: after.status, body: after.body, version: after.version }).toEqual({ status: before.status, body: before.body, version: before.version });
      // The down read still answers the card: a wiped directory never wipes the cloud, and the next restore writes the file back.
      expect((await down(a.accountId, runnerA)).memories.map((m) => m.id)).toContain(mine);
      // A second report is the same flag (one per card).
      await sendX(a.accountId, runnerA, [], { deletedLocally: [mine] });
      expect(await flagged(mine)).toHaveLength(1);
    });

    it("the notices ride along even when the day's allowance is used up (the files are the only thing refused)", async () => {
      await admin.query("DELETE FROM memory_entries WHERE account_id = $1 AND scope_ref = $2 AND status = 'rejected'", [b.accountId, refB]);
      for (let i = 0; i < 100; i++) {
        const body = `allowance ride along ${i}`;
        await admin.query(
          `INSERT INTO memory_entries (account_id, scope, scope_ref, kind, body, author_kind, provenance, status, content_sha256) VALUES ($1, 'repo', $2, 'fact', $3, 'runner_agent', $4::jsonb, 'rejected', $5)`,
          [b.accountId, refB, body, JSON.stringify({ source_path: `r${i}.md`, file_sha: sha(body) }), sha(body)],
        );
      }
      const out = await sendX(b.accountId, runnerB, [file("over the allowance again")], { tooLarge: ["rides.md"] });
      expect(out.kind).toBe("rate_limited");
      expect(await notices(b.accountId, runnerB)).toEqual([{ file_name: "rides.md", reason: "too_large" }]);
      await sendX(b.accountId, runnerB, [], { tooLarge: [] });
      await admin.query("DELETE FROM memory_entries WHERE account_id = $1 AND scope_ref = $2 AND status = 'rejected'", [b.accountId, refB]);
    });
  });
});
