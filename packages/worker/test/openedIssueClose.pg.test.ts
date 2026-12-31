import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { SPLIT_COMPLETE_REF_PREFIX } from "@fx/core/src/work-items/splitComplete.js";
import { closeOpenedIssues } from "../src/openedIssueClose.js";
import type { IssueCloseOpen } from "../src/privateIssueClose.js";

/** Migration 1276: only an issue the platform opened is closed, and only once the item's work is in. */
describe("closing the issues the platform opened [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  async function setup() {
    const r = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [r.repoId]);
    const item = async (stage: string, o: { number?: number; gh?: number; ref?: string } = {}) => {
      const id = (await admin.query<{ id: string }>("INSERT INTO work_items (account_id, repo_id, kind, provenance, title, stage, gh_number) VALUES ($1, $2, 'task', 'internal', 't', $3, $4) RETURNING id", [r.accountId, r.repoId, stage, o.gh ?? null])).rows[0]!.id;
      if (o.number) await admin.query("UPDATE work_items SET opened_issue_state = 'open', opened_issue_number = $2, opened_issue_at = now(), opened_issue_title = 't', opened_issue_body_sha256 = repeat('0', 64) WHERE id = $1", [id, o.number]);
      if (o.ref) await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'spec_ready', 'closed', now(), 'control_plane', $3)", [r.accountId, id, o.ref]);
      return id;
    };
    return { r, item, target: { accountId: r.accountId, repoId: r.repoId } };
  }

  /** GitHub as far as one issue goes: every issue open until it is patched. */
  function github(answer: (number: number) => number = () => 200) {
    const patched: number[] = [];
    const open: IssueCloseOpen = async () => ({
      async request(req) {
        const number = Number(req.path.split("/").pop());
        const status = answer(number);
        if (status !== 200) return { status, body: {} };
        if (req.method === "PATCH") patched.push(number);
        return { status, body: { number, state: req.method === "PATCH" ? "closed" : "open" } };
      },
    });
    return { open, patched };
  }
  const states = async (accountId: string) => (await admin.query<{ n: number; s: string }>("SELECT opened_issue_number AS n, opened_issue_state AS s FROM work_items WHERE account_id = $1 AND opened_issue_number IS NOT NULL ORDER BY 1", [accountId])).rows;

  it("closes the issue of a merged item and of a completed split, never another: not of a person's close, not of unfinished work, not an issue somebody else opened", async () => {
    const { r, item, target } = await setup();
    await item("merged", { number: 11 });
    await item("closed", { number: 12, ref: `${SPLIT_COMPLETE_REF_PREFIX}v:1` });
    await item("closed", { number: 13, ref: "close:abc" });
    await item("pr_opened", { number: 14 });
    await item("merged", { gh: 15 });
    const gh = github();
    expect(await closeOpenedIssues(appPool, gh.open, target)).toBe(2);
    expect(gh.patched.sort()).toEqual([11, 12]);
    expect(await states(r.accountId)).toEqual([{ n: 11, s: "closed" }, { n: 12, s: "closed" }, { n: 13, s: "open" }, { n: 14, s: "open" }]);
    expect(await closeOpenedIssues(appPool, gh.open, target)).toBe(0);
  });

  it("a passing failure leaves the issue to be asked again; one that will not pass is not asked for ever", async () => {
    const { r, item, target } = await setup();
    await item("merged", { number: 21 });
    await item("merged", { number: 22 });
    const warned: string[] = [];
    expect(await closeOpenedIssues(appPool, github((n) => (n === 21 ? 502 : 403)).open, target, (line) => warned.push(line))).toBe(1);
    expect(await states(r.accountId)).toEqual([{ n: 21, s: "open" }, { n: 22, s: "closed" }]);
    expect(warned).toHaveLength(2);
    expect(await closeOpenedIssues(appPool, github().open, target)).toBe(1);
  });
});
