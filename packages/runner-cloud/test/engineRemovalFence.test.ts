import { describe, expect, it } from "vitest";
import { GITHUB_GRAPHQL_DOCUMENTS, localOnlyViolation, type GithubRequest } from "../src/localOnlyGithub.js";

const R = "/repos/acme/app";
const S = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
const del = { path: "engine/a.txt", mode: "100644", type: "blob", sha: null };
const REF = "refs/heads/fx/engine-remove-1.2.3";
const NEW: Array<[string, GithubRequest]> = [
  ["A19", { method: "GET", path: `${R}/pulls/7` }],
  ["A20", { method: "GET", path: `${R}/git/trees/${S}`, query: { recursive: "1" } }],
  ["A21", { method: "GET", path: `${R}/git/ref/heads/main` }],
  ["A22", { method: "POST", path: `${R}/git/trees`, body: { base_tree: S, tree: [del] } }],
  ["A23", { method: "POST", path: `${R}/git/commits`, body: { message: "Remove the engine", tree: S, parents: [S] } }],
  ["A24", { method: "POST", path: `${R}/git/refs`, body: { ref: REF, sha: S } }],
  ["A37", { method: "GET", path: `${R}/git/blobs/${S}` }],
];

describe("the engineRemove fence (D#845 ON-16b)", () => {
  for (const [id, req] of NEW) {
    it(`${id} holds on the removal client and is refused on every other client`, () => {
      expect(localOnlyViolation(req, [], { engineRemove: true })).toBeNull();
      expect(localOnlyViolation(req)).toBe("not_allowlisted");
      expect(localOnlyViolation(req, [], { gate1Attest: true })).toBe("not_allowlisted");
    });
  }

  it("on the removal client only A1 to A4, A19 to A24 and A37 hold: no status, merge, close, label, delete or other read", () => {
    const refused: GithubRequest[] = [
      { method: "POST", path: `${R}/statuses/${S}`, body: { state: "success", context: "fulcrumaxe/review", description: "x" } },
      { method: "PUT", path: `${R}/pulls/7/merge`, body: { sha: S, merge_method: "squash" } },
      { method: "PATCH", path: `${R}/pulls/7`, body: { state: "closed" } },
      { method: "POST", path: `${R}/issues/7/labels`, body: { labels: ["ci:full"] } },
      { method: "GET", path: `${R}/branches/main/protection` },
      { method: "DELETE", path: R },
      { method: "DELETE", path: `${R}/git/refs/heads/fx/engine-remove-1.2.3` },
      { method: "PATCH", path: `${R}/git/refs/heads/main`, body: { sha: S, force: true } },
      { method: "POST", path: `${R}/git/blobs`, body: { content: "x", encoding: "utf-8" } },
      { method: "GET", path: `${R}/git/blobs/${S}`, query: { recursive: "1" } },
      { method: "GET", path: `${R}/git/blobs/not-a-sha` },
      { method: "GET", path: `${R}/contents/README` },
      { method: "GET", path: `${R}/pulls/7/files` },
      { method: "GET", path: `${R}/git/ref/heads/fx/engine-remove-1.2.3` },
      { method: "POST", path: "/app/installations/9/access_tokens" },
    ];
    for (const req of refused) expect(localOnlyViolation(req, [], { engineRemove: true }), `${req.method} ${req.path}`).toBe("not_allowlisted");
    expect(localOnlyViolation({ method: "GET", path: `${R}/pulls`, query: { head: "acme:fx/engine-remove-1.2.3", state: "open" } }, [], { engineRemove: true })).toBeNull();
    expect(localOnlyViolation({ method: "POST", path: "/graphql", body: { query: GITHUB_GRAPHQL_DOCUMENTS.PullRequestFiles, variables: { owner: "acme", name: "app", number: 7, cursor: null } } }, [], { engineRemove: true })).toBeNull();
  });

  it("holds the bodies to their shape: only the removal branch, only deletions of files, one parent", () => {
    const run = (method: "POST", path: string, body: unknown) => localOnlyViolation({ method, path, body }, [], { engineRemove: true });
    for (const ref of ["refs/heads/main", "refs/heads/fx/engine-remove-latest", "refs/heads/fx/engine-remove-1.2.3/x", "refs/tags/fx/engine-remove-1.2.3", "heads/fx/engine-remove-1.2.3", "refs/heads/fx/engine-remove-1.2"]) {
      expect(run("POST", `${R}/git/refs`, { ref, sha: S }), ref).toBe("not_allowlisted");
    }
    expect(run("POST", `${R}/git/refs`, { ref: REF, sha: S, force: true })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, sha: S }] })).toBe("not_allowlisted"); // an add or a change, not a deletion
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, type: "tree" }] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, content: "x" }] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, path: "../x" }] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, path: "/etc/x" }] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [{ ...del, mode: "040000" }] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: [] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { base_tree: S, tree: Array.from({ length: 501 }, () => del) })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/trees`, { tree: [del] })).toBe("not_allowlisted"); // no base: it would drop the whole repository
    expect(run("POST", `${R}/git/commits`, { message: "x", tree: S, parents: [S, S] })).toBe("not_allowlisted");
    expect(run("POST", `${R}/git/commits`, { message: "x", tree: S, parents: [] })).toBe("not_allowlisted");
    expect(localOnlyViolation({ method: "GET", path: `${R}/git/trees/${S}`, query: { recursive: "true" } }, [], { engineRemove: true })).toBe("not_allowlisted");
  });

  it("A22 takes an edit of text for CLAUDE.md and .gitignore only, as a regular file, with nothing else on the entry (C-A2)", () => {
    const run = (tree: unknown[]) => localOnlyViolation({ method: "POST", path: `${R}/git/trees`, body: { base_tree: S, tree } }, [], { engineRemove: true });
    const edit = { path: "CLAUDE.md", mode: "100644", type: "blob", content: "mine\n" };
    expect(run([edit])).toBeNull();
    expect(run([{ ...edit, path: ".gitignore", mode: "100755" }, del])).toBeNull();
    expect(run([{ ...edit, content: "" }])).toBeNull();
    for (const path of ["README.md", "docs/CLAUDE.md", "claude.md", ".claude/settings.json", "engine/a.txt", "../CLAUDE.md"]) expect(run([{ ...edit, path }]), path).toBe("not_allowlisted");
    expect(run([{ ...edit, mode: "120000" }])).toBe("not_allowlisted"); // a link is never written as text
    expect(run([{ ...edit, mode: "040000" }])).toBe("not_allowlisted");
    expect(run([{ ...edit, type: "tree" }])).toBe("not_allowlisted");
    expect(run([{ ...edit, sha: null }])).toBe("not_allowlisted"); // content and sha together
    expect(run([{ ...edit, sha: S }])).toBe("not_allowlisted");
    expect(run([{ ...edit, content: 5 }])).toBe("not_allowlisted");
    expect(run([{ ...edit, content: "x".repeat(1_048_577) }])).toBe("not_allowlisted");
    // The bound is bytes of UTF-8, not UTF-16 units: 2-byte letters (and 3-byte ones) count in full.
    expect(run([{ ...edit, content: "\u00e9".repeat(524_288) }])).toBeNull(); // exactly 1 MiB
    expect(run([{ ...edit, content: "\u00e9".repeat(524_289) }])).toBe("not_allowlisted"); // 1 MiB + 2 bytes, only 524289 units
    expect(run([{ ...edit, content: "\u20ac".repeat(400_000) }])).toBe("not_allowlisted"); // 1.2 MB in 400000 units
    expect(run([{ path: "CLAUDE.md", mode: "100644", type: "blob" }])).toBe("not_allowlisted"); // neither a deletion nor an edit
    expect(run([{ ...edit, extra: 1 }])).toBe("not_allowlisted");
    // The text edit is allowed on this client alone.
    expect(localOnlyViolation({ method: "POST", path: `${R}/git/trees`, body: { base_tree: S, tree: [edit] } })).toBe("not_allowlisted");
  });

  it("narrows A4 to the removal branch and A1 to PullRequestFiles on the removal client only", () => {
    const pr = (head: string): GithubRequest => ({ method: "POST", path: `${R}/pulls`, body: { title: "t", head, base: "main", body: "b", draft: false } });
    const only = { engineRemove: true };
    expect(localOnlyViolation(pr("fx/engine-remove-1.2.3"), [], only)).toBeNull();
    for (const head of ["main", "fx/issue-4", "fx/engine-remove-latest", "other:fx/engine-remove-1.2.3"]) expect(localOnlyViolation(pr(head), [], only), head).toBe("not_allowlisted");
    expect(localOnlyViolation(pr("fx/issue-4"))).toBeNull(); // every other client is as before
    const doc = (query: string, variables: unknown): GithubRequest => ({ method: "POST", path: "/graphql", body: { query, variables } });
    expect(localOnlyViolation(doc(GITHUB_GRAPHQL_DOCUMENTS.PullRequestFiles, { owner: "acme", name: "app", number: 7 }), [], only)).toBeNull();
    expect(localOnlyViolation(doc(GITHUB_GRAPHQL_DOCUMENTS.MarkReady, { id: "PR_kwDOAbCd123" }), [], only)).toBe("not_allowlisted");
    expect(localOnlyViolation(doc(GITHUB_GRAPHQL_DOCUMENTS.RunBranchState, { owner: "acme", name: "app", head: "a", base: "b" }), [], only)).toBe("not_allowlisted");
  });
});
