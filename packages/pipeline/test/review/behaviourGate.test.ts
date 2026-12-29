import { describe, expect, it } from "vitest";
import type { GitHubHttp } from "../../src/build/githubMergePort.js";
import { readBehaviourFacts } from "../../src/review/behaviourGate.js";

type Answer = { status: number; body: unknown } | "throws";
const http = (answers: Record<string, Answer>): GitHubHttp => ({
  request: async ({ path }) => {
    const a = answers[path.replace("/repos/customer-co/storefront", "")] ?? { status: 404, body: {} };
    if (a === "throws") throw new Error("network");
    return { ...a, headers: {} };
  },
});
const HEAD = "a".repeat(40);
const read = (answers: Record<string, Answer>, paths: string[] = []) => readBehaviourFacts(http(answers), { owner: "customer-co", name: "storefront" }, { prNumber: 41, headSha: HEAD, paths });
const changed = (...names: string[]): Answer => ({ status: 200, body: names.map((filename) => ({ filename })) });
const file = (content: string): Answer => ({ status: 200, body: { type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") } });

describe("what GitHub says about the reviewed commit", () => {
  it("finds a path written from a package as the one file that ends in it, and says missing only where the whole tree has none", async () => {
    const tree = (truncated: boolean, ...paths: string[]): Answer => ({ status: 200, body: { truncated, tree: paths.map((path) => ({ path, type: "blob" })) } });
    const answers = { "/pulls/41/files": changed("apps/web/e2e/x.spec.ts"), "/contents/apps/web/e2e/x.spec.ts": file("it('x')") };
    const find = async (of: Answer, path: string) => [...(await read({ ...answers, [`/git/trees/${HEAD}`]: of }, [path])).files];
    expect(await find(tree(false, "apps/web/e2e/x.spec.ts"), "e2e/x.spec.ts")).toEqual([["e2e/x.spec.ts", "it('x')"]]);
    expect(await find(tree(false, "apps/web/e2e/x.spec.ts"), "e2e/y.spec.ts")).toEqual([["e2e/y.spec.ts", false]]);
    expect(await find(tree(false, "apps/web/e2e/x.spec.ts", "apps/admin/e2e/x.spec.ts"), "e2e/x.spec.ts")).toEqual([["e2e/x.spec.ts", null]]);
    expect(await find(tree(true, "apps/web/e2e/x.spec.ts"), "e2e/x.spec.ts")).toEqual([["e2e/x.spec.ts", null]]);
    expect(await find("throws", "e2e/x.spec.ts")).toEqual([["e2e/x.spec.ts", null]]);
  });

  it("reads a named file, says which one the commit does not have, and nothing of one it could not read", async () => {
    const out = await read(
      { [`/git/trees/${HEAD}`]: { status: 200, body: { tree: [] } },"/pulls/41/files": changed("src/a.ts"), "/contents/test/a.test.ts": file("it('saves')"), "/contents/test/big.test.ts": { status: 200, body: { type: "file", encoding: "none", content: "" } }, "/contents/test/down.test.ts": { status: 500, body: {} }, "/contents/test/cut.test.ts": "throws" },
      ["test/a.test.ts", "test/gone.test.ts", "test/big.test.ts", "test/down.test.ts", "test/cut.test.ts"],
    );
    expect([...out.files]).toEqual([["test/a.test.ts", "it('saves')"], ["test/gone.test.ts", false], ["test/big.test.ts", null], ["test/down.test.ts", null], ["test/cut.test.ts", null]]);
  });

  it("knows the repository has tests from the change or from the tree, and not where neither can be read", async () => {
    expect((await read({ "/pulls/41/files": changed("src/a.test.ts") })).hasTests).toBe(true);
    expect((await read({ "/pulls/41/files": changed("src/a.ts"), [`/git/trees/${HEAD}`]: { status: 200, body: { tree: [{ path: "tests/test_a.py" }] } } })).hasTests).toBe(true);
    expect((await read({ "/pulls/41/files": changed("src/a.ts"), [`/git/trees/${HEAD}`]: { status: 200, body: { tree: [{ path: "src/a.ts" }] } } })).hasTests).toBe(false);
    expect((await read({ "/pulls/41/files": "throws", [`/git/trees/${HEAD}`]: "throws" })).hasTests).toBe(false);
  });

  it("still reads the other files when one name cannot be encoded", async () => {
    const out = await read({ "/pulls/41/files": changed("src/a.ts"), "/contents/test/a.test.ts": file("it('saves')") }, ["test/\ud83d.test.ts", "test/a.test.ts"]);
    expect([...out.files]).toEqual([["test/\ud83d.test.ts", null], ["test/a.test.ts", "it('saves')"]]);
  });

  it("gives up after its total time, and says nothing of what was not answered", async () => {
    const slow: GitHubHttp = { request: ({ path }) => (path.includes("/pulls/") ? Promise.resolve({ status: 200, body: [{ filename: "src/a.test.ts" }], headers: {} }) : new Promise(() => undefined)) };
    const out = await readBehaviourFacts(slow, { owner: "customer-co", name: "storefront" }, { prNumber: 41, headSha: HEAD, paths: ["test/a.test.ts", "test/b.test.ts"] }, 20);
    expect([...out.files]).toEqual([["test/a.test.ts", null], ["test/b.test.ts", null]]);
  });

  it("calls a change documents only when every file is one", async () => {
    expect((await read({ "/pulls/41/files": changed("README.md", "docs/a.png") })).docsOnly).toBe(true);
    for (const other of ["requirements.txt", "src/a.ts"]) expect((await read({ "/pulls/41/files": changed("README.md", other) })).docsOnly).toBe(false);
  });
});
