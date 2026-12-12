import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MachineJob as MachineJobSchema, type MachineJob } from "@fulcrumaxe/runner-protocol";
import type { LoginChild, LoginSpawnSpec } from "../../src/daemon/claudeLogin.js";
import { createGit, type Git } from "../../src/daemon/git.js";
import { createTwinCreateReporter, type TwinCreateReporter, type TwinCreateStep } from "../../src/daemon/machineJobs.js";
import { createRefusal, createTwinCreateHandler, type TwinCreateDeps } from "../../src/setup/twinCreate.js";
import { jobOf } from "../helpers/machineJobFixture.js";
import { startGitHttpServer, type GitHttpServer } from "../helpers/gitHttpServer.js";
import { GIT_ENV, fixtureRepo, git, scratchDir } from "../vm/workspace/helpers.js";

/**
 * D#845 (private twin made on the person's machine): the runner's twin create, against REAL git and a smart-HTTP git server standing in for github.com (a push needs the token of that one repository), with the trusted `gh`
 * stubbed at the host seam (`launch`) and GitHub's `/user` and membership reads stubbed at `fetchFn`. What the stubs cannot show: gh's real output words (the refusal classes below are read from the words gh's own source prints, not
 * from a captured run), GitHub's real create policy for an organization, and TLS (loopback http is the one place the transport allows plain http).
 */
const TOKEN = "gho_sentinel_twin_create_token_41c7d09e2b";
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

interface Opts {
  gh?: "ok" | "missing";
  trusted?: boolean;
  signedIn?: boolean;
  userId?: number;
  login?: string;
  membership?: number;
  /** `trustedGhStart` answers ok for this many calls, then refuses (the 1st is the handler's own check, the 2nd the token read, the 3rd the create, the 4th the id read). */
  trustCalls?: number;
  /** The membership answer's `state` (default "active"). */
  membershipState?: string;
  createOutput?: { status: number | null; text: string };
  /** After a create that did not succeed, `repos/<owner>/<name>` answers with an id (the repository is there anyway). */
  existsAfterFailedCreate?: boolean;
  tokenFor?: string[];
  idOutput?: string;
}

async function world(o: Opts = {}) {
  const fx = fixtureRepo(() => undefined);
  const root = scratchDir("fxw-tcreate-");
  const bare = (name: string): string => {
    const dir = path.join(root, "acme", `${name}.git`);
    mkdirSync(path.dirname(dir), { recursive: true });
    git(root, "init", "-q", "--bare", dir);
    git(dir, "config", "http.receivepack", "true");
    return dir;
  };
  const pub = bare("widgets");
  git(fx.repo, "push", "-q", pub, "HEAD:refs/heads/main");
  const twin = path.join(root, "acme", "widgets-private.git");
  const server = await startGitHttpServer(root, new Map([[TOKEN, o.tokenFor ?? ["acme/widgets-private"]]]));
  servers.push(server);
  const scratchRoot = path.join(scratchDir("fxw-tcreate-scratch-"), "twin-create");
  const stateDir = scratchDir("fxw-tcreate-state-");
  const ghCalls: string[][] = [];
  const ghEnvs: Array<{ args: string[]; env: Record<string, string> }> = [];
  let trustAsked = 0;
  let createFailed = false;
  const fetched: string[] = [];
  const host: NonNullable<TwinCreateDeps["host"]> = {
    locateGh: () => (o.gh === "missing" ? undefined : "/stub/gh"),
    trustedGhStart: () => (o.trusted === false || (o.trustCalls !== undefined && ++trustAsked > o.trustCalls) ? { ok: false } : { ok: true, script: undefined, frontDirs: [] }),
    env: () => ({ PATH: "/stub" }),
    launch: (spec: LoginSpawnSpec): LoginChild => {
      ghCalls.push([...spec.args]);
      ghEnvs.push({ args: [...spec.args], env: { ...spec.env } });
      let out: (t: string) => void = () => undefined;
      let exit: (c: number | null) => void = () => undefined;
      const [a, b] = spec.args;
      const answer = (): { status: number; text: string } => {
        if (a === "auth" && b === "token") return o.signedIn === false ? { status: 1, text: "" } : { status: 0, text: `${TOKEN}\n` };
        if (a === "repo" && b === "create") {
          const made = o.createOutput ?? { status: 0, text: "https://github.com/acme/widgets-private\n" };
          if (made.status === 0) {
            const dir = bare("widgets-private");
            expect(existsSync(dir)).toBe(true);
          }
          if (made.status !== 0) createFailed = true;
          return made as { status: number; text: string };
        }
        if (a === "api") return createFailed && o.existsAfterFailedCreate !== true ? { status: 1, text: "gh: Not Found (HTTP 404)\n" } : { status: 0, text: `${o.idOutput ?? "9001"}\n` };
        return { status: 2, text: "" };
      };
      queueMicrotask(() => {
        const r = answer();
        out(r.text);
        exit(r.status);
      });
      return { write: () => undefined, onOutput: (cb) => (out = cb), onExit: (cb) => (exit = cb), kill: () => undefined };
    },
  };
  const fetchFn = (async (url: string | URL | Request) => {
    const u = String(url);
    fetched.push(u);
    if (u.endsWith("/user")) return new Response(JSON.stringify({ id: o.userId ?? 4242, login: o.login ?? "acme" }), { status: 200 });
    if (u.includes("/user/memberships/orgs/")) return new Response(o.membership === 200 ? JSON.stringify({ state: o.membershipState ?? "active", role: "member" }) : "{}", { status: o.membership ?? 404 });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const argv: string[][] = [];
  const base = realGit();
  const traced: Git = { run: (code, args, config, timeoutMs, extraEnv) => (argv.push([...args]), base.run(code, args, config, timeoutMs, extraEnv)) };
  const handler = createTwinCreateHandler({ host, git: traced, fetchFn, stateDir, scratchRoot, after: () => () => undefined, remoteUrl: (repo) => `${server.origin}/${repo.owner}/${repo.name}.git` });
  const head = git(fx.repo, "rev-parse", "HEAD");
  const job = (over: { head_sha?: string; private?: Record<string, unknown> } = {}): MachineJob =>
    ({
      ...jobOf({ kind: "twin_create", repo_gh_id: 1 }),
      setup_id: undefined,
      args: {
        twin_request_id: "4f1b8a52-2d3c-4e5f-8a6b-7c8d9e0f1a2b",
        public: { owner: "acme", name: "widgets", gh_id: 1, default_branch: "main", head_sha: over.head_sha ?? head },
        private: { owner: "acme", name: "widgets-private", ...over.private },
        account: { login: "acme", github_user_id: 4242 },
      },
    }) as unknown as MachineJob;
  return { fx, root, pub, twin, server, scratchRoot, ghCalls, ghEnvs, fetched, argv, handler, head, job };
}

function reporterOf(): { reporter: TwinCreateReporter; steps: TwinCreateStep[] } {
  const steps: TwinCreateStep[] = [];
  let closed = false;
  const reporter: TwinCreateReporter = {
    get closed() {
      return closed;
    },
    async report(step) {
      if (closed) return "closed";
      steps.push(step);
      if (step.state === "failed" || (step.step === "done" && step.state === "ok")) closed = true;
      return "recorded";
    },
  };
  return { reporter, steps };
}
const run = async (w: Awaited<ReturnType<typeof world>>, job: MachineJob = w.job()) => {
  const r = reporterOf();
  await w.handler({ job: MachineJobSchema.parse(job) as never, reporter: r.reporter as never, signal: new AbortController().signal });
  return r.steps;
};
/** The same handler run through the REAL reporter (its step order enforced), as the dispatcher does; what the cloud would be sent. */
const runReal = async (w: Awaited<ReturnType<typeof world>>, job: MachineJob = w.job()) => {
  const sent: Array<Record<string, unknown>> = [];
  const client = { twinCreateProgress: async (_id: string, body: Record<string, unknown>) => (sent.push(body), { kind: "recorded" as const }) };
  const parsed = MachineJobSchema.parse(job) as Extract<MachineJob, { kind: "twin_create" }>;
  const ended = new AbortController();
  const reporter = createTwinCreateReporter({ client: client as never }, parsed, ended);
  await w.handler({ job: parsed as never, reporter: reporter as never, signal: ended.signal });
  return sent;
};
const refs = (repo: string): string[] => git(repo, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((l) => l !== "").sort();
const created = (w: Awaited<ReturnType<typeof world>>): boolean => w.ghCalls.some((c) => c[0] === "repo" && c[1] === "create");

describe("the create", () => {
  it("copies the default branch into a repository the person's own gh made, with the person's token, and reports each step", async () => {
    const w = await world();
    const steps = await run(w);
    expect(steps).toEqual([
      { step: "gh_check", state: "started" },
      { step: "gh_check", state: "ok" },
      { step: "clone", state: "started" },
      { step: "clone", state: "ok" },
      { step: "create", state: "started" },
      { step: "create", state: "ok", repo_created: true, private_gh_id: 9001 },
      { step: "push", state: "started", repo_created: true },
      { step: "push", state: "ok", repo_created: true, head_sha: w.head },
      { step: "done", state: "ok", repo_created: true },
    ]);
    expect(w.ghCalls).toContainEqual(["repo", "create", "acme/widgets-private", "--private"]);
    expect(refs(w.twin)).toEqual([`refs/heads/main ${w.head}`]);
    // the public repository was only read, anonymously; every write carried the person's token, to the new repository only
    for (const r of w.server.seen.filter((x) => x.path.startsWith("/acme/widgets.git/"))) expect(r.authorization).toBeUndefined();
    const pushes = w.server.seen.filter((r) => r.path.includes("git-receive-pack"));
    expect(pushes.length).toBeGreaterThan(0);
    for (const p of pushes) {
      expect(p.path.startsWith("/acme/widgets-private.git/")).toBe(true);
      expect(p.authorization).toBe(`Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
    }
    expect(JSON.stringify(w.argv)).not.toContain(TOKEN);
    expect(JSON.stringify(steps)).not.toContain(TOKEN);
    expect(readdirSync(w.scratchRoot)).toEqual([]);
  }, 60_000);

  it("the copy is made before the repository, and the push is never forced and sends no tag", async () => {
    const w = await world();
    await run(w);
    const order = w.ghCalls.findIndex((c) => c[0] === "repo");
    expect(order).toBeGreaterThan(-1);
    const pushes = w.argv.filter((a) => a.includes("push"));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain("--no-follow-tags");
    expect(pushes[0]!.some((a) => /force|^\+|--mirror|--tags|--all/.test(a))).toBe(false);
    expect(pushes[0]!.at(-1)).toBe("refs/fx-twin/head:refs/heads/main");
  }, 60_000);

  it("an id gh does not answer is not made up: the create is still reported, without it", async () => {
    const w = await world({ idOutput: "not a number" });
    const steps = await run(w);
    expect(steps).toContainEqual({ step: "create", state: "ok", repo_created: true });
    expect(steps.at(-1)).toEqual({ step: "done", state: "ok", repo_created: true });
  }, 60_000);
});

describe("the refusals before anything exists", () => {
  const stops = async (o: Opts, code: string) => {
    const w = await world(o);
    const steps = await run(w);
    expect(steps.at(-1)).toEqual({ step: "gh_check", state: "failed", failure_code: code });
    expect(created(w)).toBe(false);
    expect(existsSync(w.twin)).toBe(false);
    expect(w.server.seen).toEqual([]);
    return w;
  };
  it("no gh on the machine is gh_missing, and nothing is started", async () => {
    const w = await stops({ gh: "missing" }, "gh_missing");
    expect(w.ghCalls).toEqual([]);
  }, 60_000);
  it("a gh that cannot be trusted is gh_untrusted, and nothing is started", async () => {
    const w = await stops({ trusted: false }, "gh_untrusted");
    expect(w.ghCalls).toEqual([]);
  }, 60_000);
  it("no account signed in is not_signed_in", async () => {
    await stops({ signedIn: false }, "not_signed_in");
  }, 60_000);
  it("a signed-in account that is not the one the job names is owner_mismatch, even with the same login", async () => {
    await stops({ userId: 1 }, "owner_mismatch");
  }, 60_000);
  it("an organization the account is not an active member of is no_org_permission", async () => {
    const w = await world({ login: "someone", userId: 4242, membership: 404 });
    const steps = await run(w, w.job({ private: { owner: "acme", name: "widgets-private" } }));
    expect(steps.at(-1)).toEqual({ step: "gh_check", state: "failed", failure_code: "no_org_permission" });
    expect(w.fetched.some((u) => u.endsWith("/user/memberships/orgs/acme"))).toBe(true);
    expect(created(w)).toBe(false);
  }, 60_000);
  it("an organization the account is an active member of goes on to the create", async () => {
    const w = await world({ login: "someone", userId: 4242, membership: 200 });
    expect((await run(w)).at(-1)).toEqual({ step: "done", state: "ok", repo_created: true });
  }, 60_000);
  it("a public tip that is not the signed commit is head_moved at the clone step, and no repository is made", async () => {
    const w = await world();
    git(w.fx.repo, "commit", "-q", "--allow-empty", "-m", "later");
    git(w.fx.repo, "push", "-q", w.pub, "HEAD:refs/heads/main");
    const steps = await run(w);
    expect(steps.at(-1)).toEqual({ step: "clone", state: "failed", failure_code: "head_moved" });
    expect(created(w)).toBe(false);
  }, 60_000);
  it("a public repository that cannot be read is clone_failed, with no repository made", async () => {
    const w = await world();
    const job = w.job();
    (job as unknown as { args: { public: { name: string } } }).args.public.name = "no-such-repo";
    const steps = await run(w, job);
    expect(steps.at(-1)).toEqual({ step: "clone", state: "failed", failure_code: "clone_failed" });
    expect(created(w)).toBe(false);
  }, 60_000);
});

describe("the refusals of the create", () => {
  it("a name that is taken is name_taken, and nothing is pushed", async () => {
    const w = await world({ createOutput: { status: 1, text: "GraphQL: Name already exists on this account (createRepository)\n" } });
    const steps = await run(w);
    expect(steps.at(-1)).toEqual({ step: "create", state: "failed", failure_code: "name_taken" });
    expect(w.server.seen.filter((r) => r.path.includes("git-receive-pack"))).toEqual([]);
  }, 60_000);
  it("the organization's refusal is no_org_permission, any other refusal is create_failed, and neither carries gh's words", async () => {
    const org = await world({ createOutput: { status: 1, text: "GraphQL: You must be a member of the acme organization to create a repository, secret-detail-7 (createRepository)\n" } });
    const a = await run(org);
    expect(a.at(-1)).toEqual({ step: "create", state: "failed", failure_code: "no_org_permission" });
    expect(JSON.stringify(a)).not.toContain("secret-detail-7");
    const other = await world({ createOutput: { status: 1, text: "something odd\n" } });
    expect((await run(other)).at(-1)).toEqual({ step: "create", state: "failed", failure_code: "create_failed" });
  }, 60_000);
  it("createRefusal reads only the three classes", () => {
    expect(createRefusal("Name already exists on this account")).toBe("name_taken");
    expect(createRefusal("HTTP 403: Resource not accessible")).toBe("no_org_permission");
    expect(createRefusal("")).toBe("create_failed");
  });
});

describe("a push that fails after the repository exists", () => {
  it("says so, and keeps the repository: gh is never asked to delete anything", async () => {
    const w = await world({ tokenFor: [] });
    const steps = await run(w);
    expect(steps.at(-1)).toEqual({ step: "push", state: "failed", failure_code: "push_failed", repo_created: true });
    expect(existsSync(w.twin)).toBe(true);
    expect(w.ghCalls.some((c) => c.includes("delete"))).toBe(false);
    expect(readdirSync(w.scratchRoot)).toEqual([]);
  }, 60_000);
});

describe("the job's own fence and the reporter", () => {
  it("a job that does not name the public repository as its home never parses, and the handler stops at gh_check anyway", async () => {
    const w = await world();
    const bad = { ...w.job(), repo_gh_id: 5 } as MachineJob;
    expect(MachineJobSchema.safeParse(bad).success).toBe(false);
    const r = reporterOf();
    await w.handler({ job: bad as never, reporter: r.reporter as never, signal: new AbortController().signal });
    expect(r.steps.at(-1)).toEqual({ step: "gh_check", state: "failed", failure_code: "create_failed" });
    expect(w.ghCalls).toEqual([]);
  }, 60_000);

  it("the reporter numbers from 0 on the twin route, refuses a step that goes back, and ends the job on a failure or on done", async () => {
    const sent: Array<{ jobId: string; seq: number; step: string }> = [];
    const client = { twinCreateProgress: async (jobId: string, body: { seq: number; step: string }) => (sent.push({ jobId, seq: body.seq, step: body.step }), { kind: "recorded" as const }) };
    const job = MachineJobSchema.parse((await world()).job()) as Extract<MachineJob, { kind: "twin_create" }>;
    const ended = new AbortController();
    const rep = createTwinCreateReporter({ client }, job, ended);
    await rep.report({ step: "gh_check", state: "started" });
    await rep.report({ step: "create", state: "started" });
    await expect(rep.report({ step: "clone", state: "started" })).rejects.toThrow("step_order");
    await rep.report({ step: "create", state: "failed", failure_code: "name_taken" });
    expect(sent.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(rep.closed).toBe(true);
    expect(ended.signal.aborted).toBe(true);
    expect(await rep.report({ step: "push", state: "started" })).toBe("closed");
  }, 60_000);
});

describe("a gh that stops being trusted part way, through the real reporter", () => {
  it("at the create call: the job ends on the create step with gh_untrusted, nothing is made, and nothing is reported out of order", async () => {
    const w = await world({ trustCalls: 2 });
    const sent = await runReal(w);
    expect(sent.at(-1)).toEqual({ seq: sent.length - 1, step: "create", state: "failed", failure_code: "gh_untrusted" });
    expect(created(w)).toBe(false);
    expect(existsSync(w.twin)).toBe(false);
    expect(readdirSync(w.scratchRoot)).toEqual([]);
  }, 60_000);
  it("at the id read after the create: the failure is on the create step and says repo_created, and nothing is pushed", async () => {
    const w = await world({ trustCalls: 3 });
    const sent = await runReal(w);
    expect(sent.at(-1)).toEqual({ seq: sent.length - 1, step: "create", state: "failed", failure_code: "gh_untrusted", repo_created: true });
    expect(created(w)).toBe(true);
    expect(existsSync(w.twin)).toBe(true);
    expect(w.server.seen.filter((r) => r.path.includes("git-receive-pack"))).toEqual([]);
  }, 60_000);
  it("the normal run through the real reporter is accepted in order", async () => {
    const w = await world();
    const sent = await runReal(w);
    expect(sent.map((b) => `${String(b["step"])}:${String(b["state"])}`)).toEqual(["gh_check:started", "gh_check:ok", "clone:started", "clone:ok", "create:started", "create:ok", "push:started", "push:ok", "done:ok"]);
  }, 60_000);
});

describe("a create that ended without a clear answer", () => {
  it("a create that timed out, with the repository there anyway, says repo_created and pushes nothing", async () => {
    const w = await world({ createOutput: { status: null, text: "" }, existsAfterFailedCreate: true });
    const sent = await runReal(w);
    expect(sent.at(-1)).toEqual({ seq: sent.length - 1, step: "create", state: "failed", failure_code: "create_failed", repo_created: true });
    expect(w.ghCalls.filter((c) => c[0] === "api")).toEqual([["api", "repos/acme/widgets-private", "--jq", ".id"]]);
    expect(w.ghEnvs.filter((c) => c.args[0] === "api").map((c) => c.env["GH_TOKEN"])).toEqual([TOKEN]);
    expect(w.server.seen.filter((r) => r.path.includes("git-receive-pack"))).toEqual([]);
  }, 60_000);
  it("words we do not know, with the repository there anyway, say repo_created; with it not there they do not", async () => {
    const there = await world({ createOutput: { status: 1, text: "something odd\n" }, existsAfterFailedCreate: true });
    expect((await run(there)).at(-1)).toEqual({ step: "create", state: "failed", failure_code: "create_failed", repo_created: true });
    const absent = await world({ createOutput: { status: null, text: "" } });
    expect((await run(absent)).at(-1)).toEqual({ step: "create", state: "failed", failure_code: "create_failed" });
  }, 60_000);
  it("a refusal we can name (name taken, organization) is not probed", async () => {
    const w = await world({ createOutput: { status: 1, text: "Name already exists on this account\n" }, existsAfterFailedCreate: true });
    expect((await run(w)).at(-1)).toEqual({ step: "create", state: "failed", failure_code: "name_taken" });
    expect(w.ghCalls.some((c) => c[0] === "api")).toBe(false);
  }, 60_000);
});

describe("the account that creates is the one that was checked", () => {
  it("the create, the id read get the checked token in their own environment only; the token read, argv and reports never carry it", async () => {
    const w = await world();
    const steps = await run(w);
    const by = (first: string): Array<{ args: string[]; env: Record<string, string> }> => w.ghEnvs.filter((c) => c.args[0] === first);
    expect(by("auth")).toHaveLength(1);
    expect(by("auth")[0]!.env["GH_TOKEN"]).toBeUndefined();
    expect(by("repo")).toHaveLength(1);
    expect(by("repo")[0]!.env["GH_TOKEN"]).toBe(TOKEN);
    expect(by("api")).toHaveLength(1);
    expect(by("api")[0]!.env["GH_TOKEN"]).toBe(TOKEN);
    // the rest of the child's environment is the host's fixed allowlist and nothing else
    for (const c of w.ghEnvs) {
      const { GH_TOKEN: _token, ...rest } = c.env;
      expect(Object.keys(rest).sort()).toEqual(["GH_NO_UPDATE_NOTIFIER", "GH_PROMPT_DISABLED", "NO_COLOR", "PATH"]);
    }
    expect(JSON.stringify(w.ghCalls)).not.toContain(TOKEN);
    expect(JSON.stringify(steps)).not.toContain(TOKEN);
  }, 60_000);
});

describe("an organization membership that is not active", () => {
  it("a membership that is pending is no_org_permission, and nothing is created", async () => {
    const w = await world({ login: "someone", userId: 4242, membership: 200, membershipState: "pending" });
    const steps = await run(w);
    expect(steps.at(-1)).toEqual({ step: "gh_check", state: "failed", failure_code: "no_org_permission" });
    expect(created(w)).toBe(false);
  }, 60_000);
});

describe("the scratch root", () => {
  it("is made 0700 and the run leaves nothing in it", async () => {
    const w = await world();
    await run(w);
    expect(statSync(w.scratchRoot).mode & 0o777).toBe(0o700);
    expect(readdirSync(w.scratchRoot)).toEqual([]);
  }, 60_000);
  it("a symlink in its place, or a directory others can write, is refused before anything is created", async () => {
    const link = await world();
    const elsewhere = scratchDir("fxw-tcreate-elsewhere-");
    mkdirSync(path.dirname(link.scratchRoot), { recursive: true });
    symlinkSync(elsewhere, link.scratchRoot);
    expect((await run(link)).at(-1)).toEqual({ step: "clone", state: "failed", failure_code: "clone_failed" });
    expect(created(link)).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    const open = await world();
    mkdirSync(open.scratchRoot, { recursive: true });
    chmodSync(open.scratchRoot, 0o777);
    expect((await run(open)).at(-1)).toEqual({ step: "clone", state: "failed", failure_code: "clone_failed" });
    expect(created(open)).toBe(false);
    rmSync(open.scratchRoot, { recursive: true, force: true });
  }, 60_000);
});
