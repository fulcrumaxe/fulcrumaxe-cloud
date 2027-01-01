import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { readItemApprover } from "@fx/core/src/work-items/itemApprover.js";

/** Who approved an item, read as the run writer [pg]: on the item, otherwise on the card that was retired into it (an item born from a proposal). */
describe("the person whose approval an item was started on [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let n = 12_000;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  const card = async (a: SeedRefs, stage = "review_passed") => {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4, $5)", [id, a.accountId, a.repoId, stage, n++]);
    return id;
  };
  const approval = async (a: SeedRefs, target: string, o: { state?: string; ago?: string; principal?: string } = {}) => {
    const id = randomUUID();
    const state = o.state ?? "done";
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome, error_code)
       VALUES ($1, $2, 'advance_work_item', $3, $4, $5, $6, $7, now() - $8::interval, '{}'::jsonb, $9)`,
      [id, a.accountId, target, `session:${a.userId}`, o.principal ?? "session", "h".repeat(64), state, o.ago ?? "1 hour", state === "done" ? null : "not_allowed"],
    );
    return id;
  };
  const retiredInto = async (a: SeedRefs, root: string) => {
    const old = await card(a, "closed");
    await admin.query("INSERT INTO work_item_supersedes (account_id, old_work_item_id, root_work_item_id) VALUES ($1, $2, $3)", [a.accountId, old, root]);
    return old;
  };
  const read = (accountId: string, id: string) => withTenant(writerPool, accountId, (c) => readItemApprover(c, accountId, id));

  it("reads the approval on the item, and on the card retired into it when the item has none", async () => {
    const a = await seedAccount(admin, randomUUID());
    const own = await card(a);
    const ownApproval = await approval(a, own);
    expect(await read(a.accountId, own)).toEqual({ id: ownApproval, userId: a.userId });

    const born = await card(a);
    const onOld = await approval(a, await retiredInto(a, born));
    expect(await read(a.accountId, born)).toEqual({ id: onOld, userId: a.userId });

    // The item's own approval wins over the older card's, whichever finished last.
    const both = await card(a);
    await approval(a, await retiredInto(a, both), { ago: "1 minute" });
    const mine = await approval(a, both, { ago: "2 hours" });
    expect((await read(a.accountId, both))?.id).toBe(mine);
  });

  it("finds none for a request that was not performed, a card nothing records as replaced, or another account's item", async () => {
    const a = await seedAccount(admin, randomUUID());
    const refused = await card(a);
    await approval(a, await retiredInto(a, refused), { state: "refused" });
    expect(await read(a.accountId, refused)).toBeNull();

    const unrecorded = await card(a);
    await approval(a, await card(a, "closed"));
    expect(await read(a.accountId, unrecorded)).toBeNull();

    // Somebody who is no owner or admin here (any more).
    const gone = await card(a);
    await approval({ ...a, userId: randomUUID() }, gone);
    expect(await read(a.accountId, gone)).toBeNull();

    const other = await seedAccount(admin, randomUUID());
    const theirs = await card(other);
    await approval(other, theirs);
    expect(await read(a.accountId, theirs)).toBeNull();
  });
});
