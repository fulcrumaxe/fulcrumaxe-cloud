import { describe, expect, it } from "vitest";
import { planeParityAllowed } from "../../../github/src/installationHttp.js";
import { onlyBaseMerges } from "../../src/build/platformMerges.js";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const REFUSED = sha(1);
const BRANCH = "fx/issue-7";
const PLATFORM = `Bring ${BRANCH} up to date with main`;
type Commit = { sha: string; parents: Array<{ sha: string }>; commit: { message: string } };
const commit = (id: number, parents: number[], message = PLATFORM): Commit => ({ sha: sha(id), parents: parents.map((p) => ({ sha: sha(p) })), commit: { message } });

/** The reads, answered from two commit lists; every request is held to what a `plane_parity` client may make. */
function github(branch: Commit[], main: number[], older: number[] = []): GitHubHttp {
  return {
    request: async ({ method, path, query }: { method: string; path: string; query?: Record<string, string | number> }) => {
      const flat = query === undefined ? undefined : Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));
      expect(planeParityAllowed(method, path, flat, "/repos/acme/widgets/")).toBe(true);
      if (path === "/repos/acme/widgets") return { status: 200, body: { default_branch: "main" } };
      if (path.endsWith("/git/ref/heads/main")) return { status: 200, body: { object: { sha: sha(900) } } };
      if (query!.sha !== sha(900)) return { status: 200, body: branch };
      const full = main.map((id) => commit(id, []));
      // A full first page is what says there may be a second.
      return { status: 200, body: query!.page === 1 ? (older.length === 0 ? full : [...full, ...Array.from({ length: 100 - full.length }, (_, i) => commit(1000 + i, []))]) : older.map((id) => commit(id, [])) };
    },
  } as unknown as GitHubHttp;
}
const ask = (http: GitHubHttp, head: number) => onlyBaseMerges({ http, repo: { owner: "acme", name: "widgets" }, branch: BRANCH, from: REFUSED, head: sha(head) });

describe("onlyBaseMerges", () => {
  it("is true for the platform's merges of the default branch on top of the refused head", async () => {
    expect(await ask(github([commit(3, [2, 11]), commit(2, [1, 10])], [11, 10]), 3)).toBe(true);
  });

  it("finds a merged commit on the second page of the default branch's history", async () => {
    expect(await ask(github([commit(2, [1, 10])], [11], [10]), 2)).toBe(true);
  });

  it.each([
    ["another message", [commit(2, [1, 10], "Merge branch 'main'")]],
    ["a commit of its own", [commit(2, [1], PLATFORM)]],
    ["a second parent that is not on the default branch", [commit(2, [1, 55])]],
    ["a first parent that is not the refused head", [commit(2, [7, 10])]],
    ["more merges than the retry makes", [commit(5, [4, 10]), commit(4, [3, 10]), commit(3, [2, 10]), commit(2, [1, 10])]],
  ])("is false for %s", async (_l, branch) => {
    expect(await ask(github(branch, [10]), Number.parseInt(branch[0]!.sha, 16))).toBe(false);
  });

  it("throws when GitHub cannot be read, so the caller spends nothing", async () => {
    const down = { request: async () => ({ status: 502, body: {} }) } as unknown as GitHubHttp;
    await expect(ask(down, 2)).rejects.toThrow("platform_merges_unreadable");
  });
});
