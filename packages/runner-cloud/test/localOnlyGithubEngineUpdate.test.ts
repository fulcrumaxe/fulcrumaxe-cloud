import { describe, expect, it } from "vitest";
import { ENGINE_INSTALL_RECORD_PATH, ENGINE_UPDATE_DOCUMENTS, ENGINE_UPDATE_PR_BODIES, GITHUB_GRAPHQL_DOCUMENTS, LOCAL_ONLY_ALLOWLIST, SETUP_INSTALL_DOCUMENTS, localOnlyGithub, localOnlyViolation, type GithubClient, type GithubRequest } from "../src/localOnlyGithub.js";

/**
 * D#893 NS-C-B3 (A38, A39): the engine update's layout read and its retitle, on a client built with `engineUpdate` and on no other. A38 is the one read of a file's TEXT this fence lets through for a customer repository, so
 * the guard tests are about what it cannot be made to read: another path, ref, field or document, from any other client, and what the engineUpdate client cannot do besides.
 */
const NOT = "not_allowlisted";
const ON = { engineUpdate: true } as const;
const R = "/repos/acme/app";
const DOC = ENGINE_UPDATE_DOCUMENTS.EngineInstallRecord;
const gql = (query: string, variables: Record<string, unknown>): GithubRequest => ({ method: "POST", path: "/graphql", body: { query, variables } });
const read = gql(DOC, { owner: "acme", name: "app" });
const retitle = (over: Record<string, unknown> = {}): GithubRequest => ({ method: "PATCH", path: `${R}/pulls/7`, body: { title: "Move the engine to the new layout (v1.0.0 to v1.2.0)", body: ENGINE_UPDATE_PR_BODIES.migrate, ...over } });
const SHA = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";

describe("A38 the engine install record read", () => {
  it("is one fixed document that names its path in the text and selects the record's size, whether it was cut, and its text, of that one file", () => {
    expect(DOC).toContain(`object(expression: "HEAD:${ENGINE_INSTALL_RECORD_PATH}")`);
    expect(ENGINE_INSTALL_RECORD_PATH).toBe(".autonomous-team/engine-install.json");
    expect(DOC).toContain("... on Blob { byteSize isTruncated text }");
    // no other object, ref, tree, entry, history or field: the expression is the only object selection, and its path is not a variable
    expect(DOC.match(/object\(/g)).toHaveLength(1);
    expect(DOC).not.toMatch(/\$(?!owner|name)\w+/);
    for (const word of ["tree", "entries", "history", "ref(", "pullRequest", "diff", "patch", "blame", "oid"]) expect(DOC, word).not.toContain(word);
  });

  it("is allowed on the engineUpdate client with exactly owner and name", () => {
    expect(localOnlyViolation(read, [], ON)).toBeNull();
    for (const variables of [{ owner: "acme" }, { owner: "acme", name: "app", path: "README.md" }, { owner: "acme", name: "app", expression: "HEAD:x" }, { owner: "..", name: "app" }, { owner: "a c", name: "app" }, { owner: "acme", name: 5 }]) {
      expect(localOnlyViolation(gql(DOC, variables), [], ON), JSON.stringify(variables)).toBe(NOT);
    }
  });

  it("is refused on every other client, option set and exclusion: it is scoped to the engine update alone", () => {
    for (const options of [{}, { gate1Attest: true }, { gate1Status: true }, { engineRemove: true }, { setupInstall: true }, { setupFinish: true }, { setupInstall: true, setupFinish: true, gate1Attest: true, gate1Status: true }, { markReadyOnly: true }]) {
      expect(localOnlyViolation(read, [], options), JSON.stringify(options)).toBe(NOT);
      expect(localOnlyViolation(retitle(), [], options), JSON.stringify(options)).toBe(NOT);
    }
  });

  it("an edited document, another repository document, or a different expression is refused, and no other document reads a file's text", () => {
    for (const edited of [DOC.replace("isTruncated ", ""), DOC.replace("text }", "text oid }"), DOC.replace("HEAD:", "main:"), DOC.replace(".autonomous-team/engine-install.json", "README.md"), DOC.replace("HEAD:.autonomous", "HEAD:.AUTONOMOUS"), DOC + " "]) {
      expect(localOnlyViolation(gql(edited, { owner: "acme", name: "app" }), [], ON)).toBe(NOT);
    }
    for (const other of [...Object.values(GITHUB_GRAPHQL_DOCUMENTS), ...Object.values(SETUP_INSTALL_DOCUMENTS)]) {
      expect(other, "no other fixed document selects a blob's text").not.toMatch(/\bBlob\b|\btext\b/);
    }
  });

  it("the engineUpdate client holds A38, A39 and A40 and nothing else: no repository read, pull request list or open, status, merge, label, close, contents or other GraphQL", () => {
    expect(LOCAL_ONLY_ALLOWLIST.filter((e) => e.only === "engineUpdate").map((e) => e.id)).toEqual(["A38", "A39", "A40", "A41"]);
    const refused: GithubRequest[] = [
      { method: "GET", path: R },
      { method: "GET", path: `${R}/pulls`, query: { head: "acme:fx/engine-update-1.2.0", state: "open" } },
      { method: "POST", path: `${R}/pulls`, body: { title: "x", head: "fx/engine-update-1.2.0", base: "main", body: "y", draft: true } },
      { method: "PATCH", path: `${R}/pulls/7`, body: { state: "closed" } },
      { method: "PUT", path: `${R}/pulls/7/merge`, body: { sha: SHA, merge_method: "squash" } },
      { method: "POST", path: `${R}/statuses/${SHA}`, body: { state: "success", context: "fulcrumaxe/review", description: "x" } },
      { method: "POST", path: `${R}/issues/7/labels`, body: { labels: ["ci:full"] } },
      { method: "GET", path: `${R}/contents/${ENGINE_INSTALL_RECORD_PATH}` },
      { method: "GET", path: `${R}/contents/README.md` },
      { method: "GET", path: `${R}/git/blobs/${SHA}` },
      gql(GITHUB_GRAPHQL_DOCUMENTS.PullRequestFiles, { owner: "acme", name: "app", number: 7 }),
      gql(SETUP_INSTALL_DOCUMENTS.RepoLayout, { owner: "acme", name: "app" }),
      { method: "POST", path: "/graphql", body: { query: "query { viewer { login } }", variables: {} } },
      { method: "POST", path: "/graphql", body: { query: DOC, variables: { owner: "acme", name: "app" }, extra: 1 } },
    ];
    for (const req of refused) expect(localOnlyViolation(req, [], ON), `${req.method} ${req.path}`).toBe(NOT);
  });

  it("a caller can send it only by name, and the wrapper refuses it on a client without the option before anything is sent", async () => {
    const sent: GithubRequest[] = [];
    const inner: GithubClient = { request: async (req) => (sent.push(req), { status: 200, body: { data: {} } }) };
    await localOnlyGithub(inner, ON).graphql("EngineInstallRecord", { owner: "acme", name: "app" });
    expect(sent).toHaveLength(1);
    await expect(localOnlyGithub(inner).graphql("EngineInstallRecord", { owner: "acme", name: "app" })).rejects.toMatchObject({ rule: NOT });
    await expect(localOnlyGithub(inner, { setupInstall: true }).graphql("EngineInstallRecord", { owner: "acme", name: "app" })).rejects.toMatchObject({ rule: NOT });
    expect(sent).toHaveLength(1);
  });
});

describe("A39 the engine update pull request's retitle", () => {
  it("takes the two fixed titles' shapes and the two fixed bodies, on a pull request number, and nothing else", () => {
    for (const title of ["Update the engine", "Update the engine (v1.0.0 to v1.2.0)", "Move the engine to the new layout", "Move the engine to the new layout (v1.0.0 to v1.2.0)"]) {
      for (const body of [ENGINE_UPDATE_PR_BODIES.update, ENGINE_UPDATE_PR_BODIES.migrate]) expect(localOnlyViolation(retitle({ title, body }), [], ON), title).toBeNull();
    }
    for (const over of [{ title: "Update the engine (v1.0 to v1.2.0)" }, { title: "Update the engine v1.0.0 to v1.2.0" }, { title: "Delete everything" }, { title: "Move the engine to the new layout (v1.0.0 to v1.2.0) now" }, { title: "Update the engine\nx" }, { body: "anything else" }, { body: ENGINE_UPDATE_PR_BODIES.migrate + " " }, { extra: 1 }, { state: "closed" }, { draft: false }]) {
      expect(localOnlyViolation(retitle(over), [], ON), JSON.stringify(over)).toBe(NOT);
    }
    expect(localOnlyViolation({ method: "PATCH", path: `${R}/pulls/abc`, body: retitle().body }, [], ON)).toBe(NOT);
    expect(localOnlyViolation({ method: "PATCH", path: `${R}/pulls/7`, query: { x: 1 }, body: retitle().body }, [], ON)).toBe(NOT);
    expect(localOnlyViolation({ method: "POST", path: `${R}/pulls/7`, body: retitle().body }, [], ON)).toBe(NOT);
  });

  it("the plain run-pull-request client still takes only { state: closed } on that path", () => {
    expect(localOnlyViolation({ method: "PATCH", path: `${R}/pulls/7`, body: { state: "closed" } })).toBeNull();
    expect(localOnlyViolation(retitle())).toBe(NOT);
  });
});
