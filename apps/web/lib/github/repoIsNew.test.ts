import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createAppRepoIsNew } from "./repoIsNew";

/** PH-4.9-F3: the live "is this repository brand new" read: our own `repos` row for the coordinates, the read token for the call, and only GitHub's empty-repository answer counts as new. */
const REPO = { accountId: "11111111-1111-4111-8111-111111111111", repoId: "22222222-2222-4222-8222-222222222222" };

function fakePool(row: { gh_owner: string | null; gh_name: string | null } | null) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const client = { query: async (sql: string, params: unknown[] = []) => (queries.push({ sql, params }), { rows: /FROM repos/.test(sql) && row ? [row] : [] }), release: () => undefined };
  const pool = { connect: async () => client, query: client.query } as unknown as Pool;
  return { pool, queries };
}
const reader = (answer: { status: number; body: unknown } | Error) => {
  const sent: unknown[] = [];
  const f = fakePool({ gh_owner: "acme", gh_name: "widgets" });
  const port = createAppRepoIsNew({
    pool: () => f.pool,
    open: async () => ({ request: async (req) => { sent.push(req); if (answer instanceof Error) throw answer; return answer; } }),
  });
  return { port, sent, f };
};

describe("createAppRepoIsNew", () => {
  it("asks for the repo by id AND account, then for one commit of it", async () => {
    const { port, sent, f } = reader({ status: 409, body: { message: "Git Repository is empty.", status: "409" } });
    expect(await port.isNew(REPO)).toBe("new");
    expect(sent).toEqual([{ method: "GET", path: "/repos/acme/widgets/commits", query: { per_page: 1 } }]);
    const q = f.queries.find((x) => /FROM repos/.test(x.sql))!;
    expect(q.sql).toMatch(/id = \$1 AND account_id = \$2/);
    expect(q.params).toEqual([REPO.repoId, REPO.accountId]);
  });

  it("a repo with a commit is existing", async () => {
    expect(await reader({ status: 200, body: [{ sha: "a".repeat(40) }] }).port.isNew(REPO)).toBe("existing");
  });

  it.each([
    ["a 200 with no commit", { status: 200, body: [] }],
    ["a 200 that is not a list", { status: 200, body: { sha: "x" } }],
    ["a 409 that is not the empty-repo answer", { status: 409, body: { message: "Conflict" } }],
    ["a 409 with no body", { status: 409, body: null }],
    ["a 404", { status: 404, body: { message: "Not Found" } }],
    ["a 403", { status: 403, body: { message: "empty" } }],
    ["a 5xx", { status: 503, body: { message: "empty" } }],
    ["a redirect", { status: 301, body: null }],
    ["a transport failure", new Error("socket hang up ghs_secret")],
  ] as const)("is unknown for %s", async (_name, answer) => {
    expect(await reader(answer as never).port.isNew(REPO)).toBe("unknown");
  });

  it("a repo with no row, no owner or no name, or no installation, is unknown and GitHub is not asked", async () => {
    for (const row of [null, { gh_owner: null, gh_name: "w" }, { gh_owner: "a", gh_name: null }]) {
      const f = fakePool(row);
      let opened = 0;
      const port = createAppRepoIsNew({ pool: () => f.pool, open: async () => { opened++; return { request: async () => ({ status: 409, body: { message: "Git Repository is empty." } }) }; } });
      expect(await port.isNew(REPO), JSON.stringify(row)).toBe("unknown");
      expect(opened).toBe(0);
    }
    const f = fakePool({ gh_owner: "acme", gh_name: "widgets" });
    const port = createAppRepoIsNew({ pool: () => f.pool, open: async () => { throw new Error("no_installation"); } });
    expect(await port.isNew(REPO)).toBe("unknown");
  });
});
