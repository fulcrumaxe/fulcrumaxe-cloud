import { describe, expect, it } from "vitest";
import { ENGINE_INSTALL_RECORD_MAX_BYTES } from "../src/localOnlyGithub.js";
import { createRunPullRequestPort } from "../src/runPullRequest.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds } from "./helpers/githubFake.js";

/**
 * D#893 NS-C-B3 (a): the engine install layout read (A38) through the real run port over the strict fake. The record is `.autonomous-team/engine-install.json` at the default branch's head, parsed by `layoutOf`. Anything that is not
 * a readable record naming layout 1 or 2 is UNKNOWN (null), and nothing is guessed from the names at the root. What the fake cannot do: GitHub's real blob size and truncation limits (it cuts at the size the test sets).
 */
const RECORD = ".autonomous-team/engine-install.json";
const repoRef = { id: "11111111-1111-4111-8111-111111111111", owner: "acme", name: "widgets" };

function rig(o: { record?: string | null; files?: string[]; truncated?: boolean; noBranch?: boolean } = {}) {
  const fake = new FakeGithub();
  const repo = fake.addRepo("acme", "widgets");
  repo.files.push(...(o.files ?? []));
  if (o.record !== undefined && o.record !== null) {
    repo.files.push(RECORD);
    repo.contents.set(RECORD, o.record);
  }
  if (o.truncated === true) repo.recordTruncated = true;
  if (o.noBranch === true) repo.branches.clear();
  const port = createRunPullRequestPort({ open: openInstallationKinds(fake), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
  return { fake, repo, port };
}
const record = (extra: Record<string, unknown> = {}): string => JSON.stringify({ engine_version: "1.0.0", engine_commit: "a".repeat(40), source: "fulcrumaxe/fulcrumaxe", ...extra });

describe("the engine install layout read", () => {
  it("reads layout 1 and layout 2 from the record's own `layout` key, with one fenced call", async () => {
    for (const layout of [1, 2] as const) {
      const { fake, port } = rig({ record: record({ layout }) });
      expect(await port.engineLayout({ repo: repoRef }), `layout ${layout}`).toBe(layout);
      expect(fake.calls.map((c) => c.label)).toEqual(["A1 EngineInstallRecord"]);
      expect(fake.denied).toBe(0);
    }
  });

  it("a record without the key is the legacy layout 1 (layoutOf's rule), whatever the repository's root holds", async () => {
    const { port } = rig({ record: record(), files: [".fulcrumaxe/engine/x.sh"] });
    expect(await port.engineLayout({ repo: repoRef })).toBe(1);
  });

  it("MISSING is unknown: no record, an empty repository, and a repository that has an engine folder but no record (nothing is guessed from root names)", async () => {
    expect(await rig({}).port.engineLayout({ repo: repoRef })).toBeNull();
    expect(await rig({ noBranch: true }).port.engineLayout({ repo: repoRef })).toBeNull();
    for (const files of [[".fulcrumaxe/engine/a.sh"], ["backend/a.py", "scripts/start.sh", "hooks/h.sh"], [".autonomous-team/project.json"]]) {
      expect(await rig({ files }).port.engineLayout({ repo: repoRef }), files.join()).toBeNull();
    }
  });

  it("OVERSIZE is unknown: a record over the cap, and one GitHub says it cut", async () => {
    const big = record({ pad: "x".repeat(ENGINE_INSTALL_RECORD_MAX_BYTES) });
    expect(await rig({ record: big }).port.engineLayout({ repo: repoRef })).toBeNull();
    expect(await rig({ record: record({ layout: 2 }), truncated: true }).port.engineLayout({ repo: repoRef })).toBeNull();
    const justFits = record({ layout: 2, pad: "x".repeat(ENGINE_INSTALL_RECORD_MAX_BYTES - record({ layout: 2, pad: "" }).length) });
    expect(Buffer.byteLength(justFits)).toBe(ENGINE_INSTALL_RECORD_MAX_BYTES);
    expect(await rig({ record: justFits }).port.engineLayout({ repo: repoRef })).toBe(2);
  });

  it("MALFORMED is unknown: not JSON, not an object, and a `layout` that is neither 1 nor 2", async () => {
    for (const text of ["", "{", "not json", "null", "[]", "[1]", "7", '"layout"', record({ layout: 3 }), record({ layout: "2" }), record({ layout: 0 }), record({ layout: null }), record({ layout: true }), record({ layout: [2] }), record({ layout: 2.5 })]) {
      expect(await rig({ record: text }).port.engineLayout({ repo: repoRef }), JSON.stringify(text)).toBeNull();
    }
  });

  it("a GitHub that cannot be asked is unknown too (a 5xx, a rate limit, a lost reply), never an error that offers anything", async () => {
    for (const reply of [{ status: 502, body: {} }, { status: 403, body: { message: "rate limited" } }, new Error("socket hang up")]) {
      const { fake, port } = rig({ record: record({ layout: 1 }) });
      fake.inject = { label: /A1 EngineInstallRecord/, reply };
      expect(await port.engineLayout({ repo: repoRef })).toBeNull();
    }
  });

  it("reads only the record: the fenced call is the one document, with the owner and name and nothing else", async () => {
    const { fake, port } = rig({ record: record({ layout: 1 }), files: ["README.md"] });
    await port.engineLayout({ repo: repoRef });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ method: "POST", path: "/graphql", label: "A1 EngineInstallRecord" });
  });
});
