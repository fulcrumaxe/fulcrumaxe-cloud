import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MachineJob as MachineJobSchema, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { createGit, type Git } from "../../src/daemon/git.js";
import type { RunnerClient } from "../../src/daemon/client.js";
import type { Step, StepReporter } from "../../src/daemon/machineJobs.js";
import { TWIN_SYNC_IDENTITY } from "../../src/setup/twinSync.js";
import { createTwinSyncDirectHandler } from "../../src/setup/twinSyncDirect.js";
import { jobOf } from "../helpers/machineJobFixture.js";
import { startGitHttpServer, type GitHttpServer } from "../helpers/gitHttpServer.js";
import { GIT_ENV, git, scratchDir } from "../vm/workspace/helpers.js";

/** D#845 TR-8b: the runner's DIRECT twin sync (a twin in two-repo mode, default branch `trunk`), against REAL git and a smart-HTTP git server standing in for github.com (reads anonymous, a push needs the twin's one token). Not shown: GitHub's own push rules, TLS. */
const TOKEN = "ghs_sentinel_twin_direct_token_5c0e91ab72";
const TWIN_ID = "4f1b8a52-2d3c-4e5f-8a6b-7c8d9e0f1a2b";
const servers: GitHttpServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});
const realGit = (): Git =>
  createGit({
    capture: (command, args, env) =>
      new Promise((resolve) => {
        execFile(command, [...args], { env: { ...GIT_ENV(), ...env }, encoding: "utf8", maxBuffer: 1 << 26 }, (error, stdout) =>
          resolve({ code: error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1, stdout, timedOut: false }),
        );
      }),
  });
const SET = { overlay_globs: ["docs/plan/**"], install_paths: [".github/workflows/engine.yml"], blob_globs: [] as string[], identifier_rules_path: null as string | null, plan_data_rules_path: null as string | null };
const put = (dir: string, file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const commit = (dir: string, message: string): string => (git(dir, "add", "-A"), git(dir, "commit", "-q", "--allow-empty", "-m", message), git(dir, "rev-parse", "HEAD"));

interface Opts {
  pub?: (dir: string) => void;
  twin?: (dir: string) => void;
  /** The public repository's default branch (default `main`). */
  pubBranch?: string;
  token?: "ok" | "refused";
}

async function world(o: Opts = {}) {
  const root = scratchDir("fxw-tdirect-");
  const bare = (name: string): string => {
    const dir = path.join(root, "acme", `${name}.git`);
    mkdirSync(path.dirname(dir), { recursive: true });
    git(root, "init", "-q", "--bare", dir);
    git(dir, "config", "http.receivepack", "true");
    return dir;
  };
  const pubRepo = bare("widgets");
  const twinRepo = bare("widgets-private");
  const pub = path.join(root, "pub");
  git(root, "init", "-q", "-b", "main", pub);
  put(pub, "README.md", "hello\n");
  put(pub, "src/a.ts", "export const a = 1;\n");
  put(pub, "gone.txt", "will be deleted publicly\n");
  put(pub, "run.sh", "#!/bin/sh\necho ok\n");
  chmodSync(path.join(pub, "run.sh"), 0o755);
  const synced = commit(pub, "the commit the twin was last synced to");
  // the twin: the public tree at `synced`, plus its private files, on a default branch called trunk
  const priv = path.join(root, "priv");
  git(root, "clone", "-q", pub, priv);
  git(priv, "checkout", "-q", "-b", "trunk");
  put(priv, "docs/plan/roadmap.md", "private roadmap\n");
  put(priv, ".github/workflows/engine.yml", "name: engine\n");
  put(priv, ".autonomous-team/notes.md", "private notes\n");
  commit(priv, "twin seed");
  o.twin?.(priv);
  const base = commit(priv, "twin work");
  git(priv, "push", "-q", twinRepo, "HEAD:refs/heads/trunk");
  const mirror = path.join(root, "mirror.git");
  git(root, "clone", "-q", "--bare", twinRepo, mirror);
  put(pub, "src/a.ts", "export const a = 2; // the public change\n");
  put(pub, "src/b.ts", "export const b = 1;\n");
  git(pub, "rm", "-q", "gone.txt");
  o.pub?.(pub);
  const tip = commit(pub, "a stranger's commit");
  git(pub, "push", "-q", pubRepo, `HEAD:refs/heads/${o.pubBranch ?? "main"}`);
  const server = await startGitHttpServer(root, new Map([[TOKEN, ["acme/widgets-private"]]]));
  servers.push(server);
  const scratchRoot = path.join(scratchDir("fxw-tdirect-work-"), "twin-sync");
  const argv: string[][] = [];
  const base0 = realGit();
  const traced: Git = { run: (code, args, config, timeoutMs, extraEnv) => (argv.push([...args]), base0.run(code, args, config, timeoutMs, extraEnv)) };
  const asked: string[] = [];
  const revoked: string[] = [];
  const client: Pick<RunnerClient, "setupPushToken"> = {
    async setupPushToken(_setup, jobId) {
      asked.push(jobId);
      return o.token === "refused" ? { kind: "refused", status: 409, code: "already_issued" } : { kind: "token", token: TOKEN, expiresAt: new Date(Date.now() + 3600_000).toISOString() };
    },
  };
  const mirrorBase = { value: base };
  const handler = createTwinSyncDirectHandler({
    git: traced,
    mirrors: { sync: async () => ({ dir: mirror, base: mirrorBase.value }), objects: () => path.join(mirror, "objects") },
    client, revoke: async (t) => (revoked.push(t), true), scratchRoot, remoteUrl: (repo) => `${server.origin}/${repo.owner}/${repo.name}.git`,
  });
  const job = (args: Record<string, unknown> = {}): MachineJob =>
    ({
      ...jobOf({ kind: "twin_sync", repo_gh_id: 2 }),
      args: { twin_id: TWIN_ID, mode: "direct", synced, branch: "trunk", public: { owner: "acme", name: "widgets", gh_id: 1, tip, ...(o.pubBranch === undefined ? {} : { ref: o.pubBranch }) }, private: { owner: "acme", name: "widgets-private", gh_id: 2, base }, private_set: SET, ...args },
    }) as unknown as MachineJob;
  return { priv, pub, twinRepo, server, scratchRoot, argv, asked, revoked, mirrorBase, handler, base, tip, synced, job };
}
type World = Awaited<ReturnType<typeof world>>;
function reporterOf(): { reporter: StepReporter; steps: Step[] } {
  const steps: Step[] = [];
  let closed = false;
  const reporter: StepReporter = {
    get closed() {
      return closed;
    },
    async report(step) {
      if (closed) return "closed";
      steps.push(step);
      if (step.state === "failed" || (step.state === "ok" && step.head_sha !== undefined)) closed = true;
      return "recorded";
    },
  };
  return { reporter, steps };
}
const run = async (w: World, job: MachineJob = w.job()) => {
  const r = reporterOf();
  await w.handler({ job: MachineJobSchema.parse(job) as never, reporter: r.reporter as never, signal: new AbortController().signal });
  return r.steps;
};
const refs = (repo: string): string[] => git(repo, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((l) => l !== "").sort();
const leftovers = (w: World): string[] => (existsSync(w.scratchRoot) ? readdirSync(w.scratchRoot) : []);
const pushes = (w: World): number => w.server.seen.filter((r) => r.path.includes("git-receive-pack") && r.method === "POST").length;
const failed = (steps: Step[]) => steps.find((s) => s.state === "failed");
const files = (repo: string, rev: string): string[] => git(repo, "ls-tree", "-r", "--name-only", rev).split("\n").filter((l) => l !== "");

describe("the direct sync", () => {
  it("lands ONE non-force commit on the twin's default branch (trunk): the public tree outside the private set plus the twin's own private files, nothing else", async () => {
    const w = await world({ twin: (d) => put(d, "docs/plan/roadmap.md", "private roadmap, edited after the seed\n") });
    const before = refs(w.twinRepo);
    const steps = await run(w);
    const head = git(w.twinRepo, "rev-parse", "trunk");
    expect(steps).toEqual([
      { sub_step: "twin_fetch", state: "started" }, { sub_step: "twin_fetch", state: "ok" }, { sub_step: "push", state: "started" }, { sub_step: "push", state: "ok", head_sha: head },
    ]);
    expect(git(w.twinRepo, "rev-list", "--parents", "-n", "1", "trunk")).toBe(`${head} ${w.base}`);
    expect(refs(w.twinRepo)).toEqual(before.map((l) => (l.startsWith("refs/heads/trunk ") ? `refs/heads/trunk ${head}` : l)));
    expect(files(w.twinRepo, "trunk")).toEqual([".autonomous-team/notes.md", ".github/workflows/engine.yml", "README.md", "docs/plan/roadmap.md", "run.sh", "src/a.ts", "src/b.ts"]);
    expect(git(w.twinRepo, "show", "trunk:src/a.ts")).toContain("the public change");
    expect(git(w.twinRepo, "ls-tree", "trunk", "run.sh")).toMatch(/^100755 blob /);
    for (const kept of ["docs/plan/roadmap.md", ".github/workflows/engine.yml", ".autonomous-team/notes.md"]) expect(git(w.twinRepo, "rev-parse", `trunk:${kept}`), kept).toBe(git(w.twinRepo, "rev-parse", `${w.base}:${kept}`));
    expect(git(w.twinRepo, "log", "-1", "--format=%an <%ae>", "trunk")).toBe(`${TWIN_SYNC_IDENTITY.name} <${TWIN_SYNC_IDENTITY.email}>`);
    expect(() => git(w.twinRepo, "cat-file", "-e", w.tip)).toThrow();
    const pushArgs = w.argv.filter((a) => a.includes("push"));
    expect(pushArgs).toHaveLength(1);
    expect(pushArgs[0]!.some((a) => /force|^\+|--mirror|--tags|--all|--delete/.test(a))).toBe(false);
    expect(pushArgs[0]!.at(-1)).toBe(`${head}:refs/heads/trunk`);
    expect(JSON.stringify(w.argv)).not.toContain(TOKEN);
    expect(w.asked).toHaveLength(1);
    expect(w.revoked).toEqual([TOKEN]);
    for (const r of w.server.seen.filter((x) => x.path.startsWith("/acme/widgets.git/"))) expect(r.authorization).toBeUndefined();
    for (const r of w.server.seen.filter((x) => x.path.includes("git-receive-pack"))) expect(r.path.startsWith("/acme/widgets-private.git/")).toBe(true);
    expect(leftovers(w)).toEqual([]);
  }, 60_000);

  it("reads the public repository's own default branch, named in the job, when it is not main", async () => {
    const w = await world({ pubBranch: "develop" });
    const steps = await run(w);
    expect(steps.at(-1)).toMatchObject({ sub_step: "push", state: "ok" });
    expect(w.argv.some((a) => a.at(-1) === "+refs/heads/develop:refs/fx-sync/public")).toBe(true);
    expect(git(w.twinRepo, "show", "trunk:src/a.ts")).toContain("the public change");
  });

  it("a public file at a private path is left out and reported as a warning with the push; the twin's file stays and the commit still lands", async () => {
    const w = await world({ pub: (d) => (put(d, "docs/plan/roadmap.md", "a public file where the twin keeps its roadmap\n"), put(d, ".github/workflows/engine.yml", "name: public\n")) });
    const steps = await run(w);
    const head = git(w.twinRepo, "rev-parse", "trunk");
    expect(steps.at(-1)).toEqual({ sub_step: "push", state: "ok", head_sha: head, warning: "public_file_at_private_path" });
    expect(git(w.twinRepo, "show", "trunk:docs/plan/roadmap.md")).toBe("private roadmap");
    expect(git(w.twinRepo, "show", "trunk:.github/workflows/engine.yml")).toBe("name: engine");
    expect(git(w.twinRepo, "show", "trunk:src/b.ts")).toBe("export const b = 1;");
  }, 60_000);

  it("a non-private path where the twin differs from what was last synced is a conflict: nothing is pushed and no credential is asked for", async () => {
    const w = await world({ twin: (d) => put(d, "src/a.ts", "export const a = 'the twin edited this';\n") });
    const before = refs(w.twinRepo);
    expect(failed(await run(w))).toEqual({ sub_step: "twin_fetch", state: "failed", failure_code: "conflict", failure_reason: "twin_edit" });
    expect(refs(w.twinRepo)).toEqual(before);
    expect(pushes(w)).toBe(0);
    expect(w.asked).toEqual([]);
    // a file the twin added, or deleted, outside the private set is the same
    for (const twin of [(d: string) => put(d, "notes-by-twin.md", "x\n"), (d: string) => git(d, "rm", "-q", "README.md")]) expect(failed(await run(await world({ twin })))?.failure_code).toBe("conflict");
  }, 120_000);

  it("a twin that moved is private_tip_moved, whether the mirror shows it or only the remote does; nothing is forced", async () => {
    const w = await world();
    w.mirrorBase.value = "f".repeat(40);
    expect(failed(await run(w))).toMatchObject({ failure_code: "private_tip_moved" });
    expect(w.asked).toEqual([]);
    const w2 = await world();
    put(w2.priv, "docs/plan/more.md", "the engine kept working\n");
    commit(w2.priv, "twin moved on");
    git(w2.priv, "push", "-q", w2.twinRepo, "HEAD:refs/heads/trunk");
    const moved = git(w2.twinRepo, "rev-parse", "trunk");
    expect(failed(await run(w2))).toMatchObject({ sub_step: "push", failure_code: "private_tip_moved" });
    expect(git(w2.twinRepo, "rev-parse", "trunk")).toBe(moved);
    expect(pushes(w2)).toBe(0);
    expect(w2.revoked).toEqual([TOKEN]);
  }, 120_000);

  it("reports no_changes when the twin already equals the public tree plus its private files; a symlink coming in is refused", async () => {
    // the public repository's later work undid itself: a new commit, the same tree as the one the twin was synced to
    const w = await world({ pub: (d) => (put(d, "src/a.ts", "export const a = 1;\n"), rmSync(path.join(d, "src/b.ts")), put(d, "gone.txt", "will be deleted publicly\n")) });
    expect(failed(await run(w))).toMatchObject({ failure_code: "no_changes" });
    expect(pushes(w)).toBe(0);
    const link = await world({ pub: (d) => symlinkSync("src/a.ts", path.join(d, "link.ts")) });
    expect(failed(await run(link))).toMatchObject({ failure_code: "sync_unsafe_path" });
    expect(pushes(link)).toBe(0);
  }, 120_000);

  it("refuses an incoming path with an invisible code point (it would alias a private path on a checkout that ignores it); one the twin already has is not new", async () => {
    // U+200C inside `.claude`: not a private path to the overlay matcher, and the name an HFS+ checkout would read as `.claude/x.md`
    const zwnj = await world({ pub: (d) => put(d, ".cla\u200cude/x.md", "not private\n") });
    expect(failed(await run(zwnj))).toMatchObject({ failure_code: "sync_unsafe_path" });
    expect(pushes(zwnj)).toBe(0);
    for (const name of ["src/soft\u00adhyphen.ts", "src/bom\ufeff.ts", "src/vs\ufe0f.ts"]) {
      const w = await world({ pub: (d) => put(d, name, "x\n") });
      expect(failed(await run(w)), name).toMatchObject({ failure_code: "sync_unsafe_path" });
      expect(pushes(w), name).toBe(0);
    }
  }, 120_000);

  it("refuses a job that is not a direct one in every place it could differ, and a token refusal pushes nothing", async () => {
    const w = await world();
    const parsed = (args: Record<string, unknown>) => MachineJobSchema.safeParse(w.job(args)).success;
    expect(parsed({})).toBe(true);
    for (const args of [{ paths: ["src/a.ts"] }, { synced: undefined }, { branch: "bad branch" }, { branch: "a:b" }, { branch: "" }, { mode: "force" }]) expect(parsed(args), JSON.stringify(args)).toBe(false);
    // the branch's length is counted in characters, as the database counts it: 200 astral characters are 400 UTF-16 units and are allowed; 256 characters are not
    expect(parsed({ branch: "\u{1f600}".repeat(200) })).toBe(true);
    expect(parsed({ branch: "\u{1f600}".repeat(255) })).toBe(true);
    expect(parsed({ branch: "\u{1f600}".repeat(256) })).toBe(false);
    expect(parsed({ mode: undefined, synced: undefined, branch: `fx/twin-sync-${w.tip.slice(0, 12)}`, paths: ["src/a.ts"] })).toBe(true);
    const refused = await world({ token: "refused" });
    expect(failed(await run(refused))).toMatchObject({ sub_step: "push", failure_code: "push_failed", failure_reason: "token_refused" });
    expect(pushes(refused)).toBe(0);
  }, 120_000);
});
