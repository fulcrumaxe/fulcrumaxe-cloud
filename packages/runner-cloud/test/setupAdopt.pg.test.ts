import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { adoptExistingEngine, createRunPullRequestPort, removeProjectRoute, type RunnerCloudDeps } from "../src/index.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds } from "./helpers/githubFake.js";
import { harness, type Harness } from "./helpers.js";

/** The repository's files on the strict GitHub fake: `WITH_MARKER` holds our engine's install marker, `NO_MARKER` does not, `LINKED_MARKER` has a symlink of that name. */
const WITH_MARKER = { files: ["src/a.ts", ".autonomous-team/engine-install.json"], links: [] as string[] };
const NO_MARKER = { files: ["src/a.ts"], links: [] as string[] };
const LINKED_MARKER = { files: ["src/a.ts"], links: [".autonomous-team/engine-install.json"] };
const ROADMAP = [{ row_key: "A1", title: "First", summary: "x", size: "S", depends_on: [], keep: true }];

/** [pg] Bug 7: "Keep the existing engine" (POST /api/v1/setups/:id/adopt-engine) against the real definers, grants and row security. */
describe("adoptExistingEngine [pg]", () => {
  let h: Harness;
  beforeAll(async () => { h = await harness(); });
  afterAll(() => h.close());

  /** The real install port (`createRunPullRequestPort`: the fence, the fixed document, the answer's shape checks) over the strict fake. `fake.calls` is every request the port sent. */
  let fake = new FakeGithub();
  function world(spec: { files: string[]; links: string[] }): FakeGithub {
    fake = new FakeGithub();
    const repo = fake.addRepo("acme", "widgets");
    repo.files.push(...spec.files);
    repo.links.push(...spec.links);
    return fake;
  }
  const depsFor = (spec: { files: string[]; links: string[] } | "unreadable"): RunnerCloudDeps => {
    const github = world(spec === "unreadable" ? NO_MARKER : spec);
    // GitHub answering 502 to the layout read: the port throws its `unavailable`
    if (spec === "unreadable") github.inject = { label: /RepoLayout/, reply: { status: 502, body: { message: "Bad Gateway" } } };
    const open = openInstallationKinds(github);
    return h.deps({ setupInstall: createRunPullRequestPort({ open: async (r, purpose) => open(r, purpose), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined }) });
  };
  async function rig(phase = "plan", draft: "approved" | "draft" | "no_kept_rows" | "none" = "approved") {
    const who: SeedRefs = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const setupId = (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase) VALUES ($1, $2, 'existing', $3, $4) RETURNING id", [who.accountId, who.repoId, who.userId, phase])).rows[0]!.id;
    if (draft === "approved" || draft === "no_kept_rows") await h.admin.query("INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, status, approved_by, approved_at, final_at) VALUES ($1, $2, $3, 'survey', '# P', $4::jsonb, 'approved', $5, now(), now())", [who.accountId, who.repoId, setupId, JSON.stringify(draft === "approved" ? ROADMAP : ROADMAP.map((r) => ({ ...r, keep: false }))), who.userId]);
    // an unapproved draft: the setup is at phase `plan` (the draft step sets it) but nothing is approved
    if (draft === "draft") await h.admin.query("INSERT INTO project_drafts (account_id, repo_id, setup_id, source, prd_md, roadmap, status) VALUES ($1, $2, $3, 'survey', '# P', $4::jsonb, 'draft')", [who.accountId, who.repoId, setupId, JSON.stringify(ROADMAP)]);
    return { who, setupId, p: { accountId: who.accountId, userId: who.userId } };
  }
  const refusal = (p: Promise<unknown>) => p.then(() => ({ status: 0, code: "none" }), (e: { status: number; code: string }) => ({ status: e.status, code: e.code }));
  const row = async (id: string) => (await h.admin.query("SELECT phase, state, adopted_existing FROM project_setups WHERE id = $1", [id])).rows[0];
  const audits = async (accountId: string) => (await h.admin.query("SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'project.engine_adopted'", [accountId])).rows;

  it("finishes the setup, keeps the plan, writes one audit row and no job", async () => {
    const r = await rig();
    const out = await adoptExistingEngine(depsFor(WITH_MARKER), r.p, r.setupId);
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ setup_id: r.setupId, phase: "done", adopted_existing: true });
    expect(await row(r.setupId)).toEqual({ phase: "done", state: "ok", adopted_existing: true });
    expect((await h.admin.query("SELECT status FROM project_drafts WHERE setup_id = $1", [r.setupId])).rows[0].status).toBe("approved");
    const a = await audits(r.who.accountId);
    expect(a).toHaveLength(1);
    expect(a[0].payload).toMatchObject({ setup_id: r.setupId, previous_phase: "plan", plan_paths: expect.arrayContaining(["docs/PRD.md"]) });
    expect((await h.admin.query("SELECT count(*)::int AS n FROM machine_jobs WHERE setup_id = $1", [r.setupId])).rows[0].n).toBe(0);
    // the only thing sent to the repository's host was the one read of its tree
    expect(fake.calls.map((c) => [c.method, c.path])).toEqual([["POST", "/graphql"]]);
  });

  it("refuses a setup whose plan is not approved: an open draft, a draft with no kept row, or no draft, even though the phase is `plan`", async () => {
    for (const draft of ["draft", "no_kept_rows", "none"] as const) {
      const r = await rig("plan", draft);
      expect(await refusal(adoptExistingEngine(depsFor(WITH_MARKER), r.p, r.setupId)), draft).toEqual({ status: 409, code: "setup_not_ready" });
      expect(await row(r.setupId), draft).toMatchObject({ phase: "plan", adopted_existing: false });
      expect(await audits(r.who.accountId), draft).toHaveLength(0);
    }
  });

  it("the plan is checked again under the lock: a plan that is gone between the first look and the change is refused, nothing written", async () => {
    const r = await rig();
    const d = depsFor(WITH_MARKER);
    const real = d.setupInstall!.repoLayout.bind(d.setupInstall);
    // the repository read is the gap between the first look and the locked change
    d.setupInstall!.repoLayout = async (input) => {
      const out = await real(input);
      await h.admin.query("DELETE FROM project_drafts WHERE setup_id = $1", [r.setupId]);
      return out;
    };
    expect(await refusal(adoptExistingEngine(d, r.p, r.setupId))).toEqual({ status: 409, code: "setup_not_ready" });
    expect(await row(r.setupId)).toMatchObject({ phase: "plan", adopted_existing: false });
    expect(await audits(r.who.accountId)).toHaveLength(0);
  });

  it("is idempotent, including two calls at once: one change, one audit row", async () => {
    const r = await rig();
    const d = depsFor(WITH_MARKER);
    const both = await Promise.all([adoptExistingEngine(d, r.p, r.setupId), adoptExistingEngine(d, r.p, r.setupId)]);
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    expect((await adoptExistingEngine(d, r.p, r.setupId)).status).toBe(200);
    expect(await audits(r.who.accountId)).toHaveLength(1);
  });

  it("refuses with no engine marker in the repo now, writing nothing", async () => {
    const r = await rig();
    expect(await refusal(adoptExistingEngine(depsFor(NO_MARKER), r.p, r.setupId))).toEqual({ status: 409, code: "no_engine_install" });
    expect(await row(r.setupId)).toMatchObject({ phase: "plan", adopted_existing: false });
    expect(await audits(r.who.accountId)).toHaveLength(0);
  });

  it("a symlink named like the marker is no marker: refused, writing nothing", async () => {
    const r = await rig();
    expect(await refusal(adoptExistingEngine(depsFor(LINKED_MARKER), r.p, r.setupId))).toEqual({ status: 409, code: "no_engine_install" });
    expect(await row(r.setupId)).toMatchObject({ phase: "plan", adopted_existing: false });
    expect(await audits(r.who.accountId)).toHaveLength(0);
  });

  it("fails closed when the repo cannot be read", async () => {
    const r = await rig();
    expect(await refusal(adoptExistingEngine(depsFor("unreadable"), r.p, r.setupId))).toEqual({ status: 503, code: "repo_tree_unknown" });
    expect(await row(r.setupId)).toMatchObject({ phase: "plan", adopted_existing: false });
  });

  it("refuses a setup that is not at the plan step", async () => {
    for (const phase of ["install", "finish"]) {
      const r = await rig(phase);
      expect(await refusal(adoptExistingEngine(depsFor(WITH_MARKER), r.p, r.setupId)), phase).toEqual({ status: 409, code: "setup_not_ready" });
    }
  });

  it("owner or admin only; another account and a bad id are 404", async () => {
    const r = await rig();
    const member = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [member, `${member}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [r.who.accountId, member]);
    expect(await refusal(adoptExistingEngine(depsFor(WITH_MARKER), { accountId: r.who.accountId, userId: member }, r.setupId))).toEqual({ status: 403, code: "forbidden" });
    const other = await rig();
    expect(await refusal(adoptExistingEngine(depsFor(WITH_MARKER), other.p, r.setupId))).toEqual({ status: 404, code: "not_found" });
    expect(await refusal(adoptExistingEngine(depsFor(WITH_MARKER), r.p, "not-a-uuid"))).toEqual({ status: 404, code: "not_found" });
    await h.admin.query("UPDATE account_members SET role = 'admin' WHERE user_id = $1", [member]);
    expect((await adoptExistingEngine(depsFor(WITH_MARKER), { accountId: r.who.accountId, userId: member }, r.setupId)).status).toBe(200);
  });

  it("the flag is readable by the app role, and removing the project afterwards still works", async () => {
    const r = await rig();
    const d = depsFor(WITH_MARKER);
    await adoptExistingEngine(d, r.p, r.setupId);
    const sentBefore = fake.calls.length;
    const flag = await withTenant(h.appPool, r.who.accountId, r.who.userId, async (c) => (await c.query("SELECT adopted_existing FROM project_setups WHERE id = $1", [r.setupId])).rows[0].adopted_existing);
    expect(flag).toBe(true);
    // the real removal path, with the removal pull request asked for: an adopted setup has no install pull request, so none is opened and nothing is written to the repository
    const gh = fake;
    const out = await removeProjectRoute(d, r.p, r.who.repoId, { delete_sandbox: true, removal_pr: true });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ repo_id: r.who.repoId, pr: { code: "install_pr_not_merged" } });
    expect((await row(r.setupId)).phase).toBe("removed");
    expect(gh.calls).toHaveLength(sentBefore);
    expect(gh.repos.get("acme/widgets")!.pulls).toEqual([]);
    expect(await audits(r.who.accountId)).toHaveLength(1);
  });
});
