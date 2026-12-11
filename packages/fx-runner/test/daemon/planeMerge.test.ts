import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlaneMergeClaimReply, PlaneMergeReportMessage, PlaneMergeVerifyMessage, type PlaneMergeOrderedConfig } from "@fulcrumaxe/runner-protocol";
import { ENQUEUE_PULL_REQUEST_DOCUMENT, MERGE_QUEUE_READ_DOCUMENT, createPublicHeadsReader, planePushGit, diffTreeEntries, sameChangeKeys, treeFromEntries } from "@fulcrumaxe/runner-protocol/planePush";
import type { PlaneMergeClaimResult, PlaneMergeOrder, PlaneMergeReportResult, PlaneMergeVerifyResult } from "../../src/daemon/client.js";
import type { FactsGit } from "../../src/daemon/conflictFacts.js";
import { checkContent, createPlaneMergeHandler, readOrderedFact, readTree, type PlaneMergeOutcome } from "../../src/daemon/planeMerge.js";
import { createPushLog, type PushLog } from "../../src/daemon/pushLog.js";
import { ledgerOptions } from "../helpers/ledgerOptions.js";
import { createPlanePushGithub } from "../../src/daemon/planePushGithub.js";
import { startGitHttpServer, type GitHttpServer } from "../helpers/gitHttpServer.js";
import { removeTree, tempDir } from "../helpers/tempTree.js";

/**
 * D#6 PUBLIC-MERGE PR3: the runner's side of a merge order, on real git. A public bare repository served over smart HTTP by `git http-backend`, a private
 * repository and its daemon mirror, a fake of GitHub's API on loopback that enforces what the merge touches (a User-Agent, a live bearer, a revoked token
 * answering 401, the `sha` precondition as 409, an unmergeable pull request as 405) and a fake of the cloud's three order routes that holds the protocol
 * schemas strictly. Not faked faithfully: TLS (loopback http is the one place the clients allow plain http), GitHub's branch protection and rate limits, and
 * the permission difference between two App tokens beyond "a write token may merge, a read token may not".
 */
const T = 60_000;
const IDS = "=== FORBIDDEN_PATTERNS_START ===\nacme-internal-host\n=== FORBIDDEN_PATTERNS_END ===\n";
const PUBLIC_FILES: Record<string, string> = { "README.md": "# widgets\n", "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n", "tools/run.sh": "#!/bin/sh\necho run\n" };
const OVERLAY_FILES: Record<string, string> = { "docs/ops/plan.md": "private plan\n", "rules/ids.txt": IDS };
const OVERLAY_GLOBS = ["docs/ops/", "rules/"];
const READ = ["ghs", "readtokenvalue00000001"].join("_");
const WRITE = ["ghs", "writetokenvalue0000002"].join("_");
const BRANCH = "fx/p-11111111-2222-4333-8444-555555555555";
const ORDER_ID = "0b1b6c52-7a43-4d5e-8a77-0f0f0f0f0f0f";
const PR_NUMBER = 7;
const SHA_A = "a".repeat(40);

// A push into a bare repository (and a commit) may start `maintenance`/`gc --auto` detached; it keeps writing into the tree after the test's own git call
// returned, which races the removal of the tree (ENOTEMPTY, `pm-merge-*` left behind). Nothing here needs it.
const noBackgroundGit = { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0", GIT_CONFIG_KEY_1: "maintenance.auto", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_KEY_2: "receive.autogc", GIT_CONFIG_VALUE_2: "false" };
const cleanEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...noBackgroundGit });
const sh = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=Item Author", "-c", "user.email=author@example.test", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { encoding: "utf8", env: cleanEnv() }).trim();
const put = (dir: string, files: Record<string, string | Buffer>): void => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
};
/** A file whose name is not valid UTF-8 (0xff is never a UTF-8 byte). Git stores names as bytes. */
const putBadName = (dir: string): void => writeFileSync(Buffer.concat([Buffer.from(`${dir}/src/`), Buffer.from([0x66, 0xff, 0x6f, 0x2e, 0x74, 0x78, 0x74])]), "x\n");
const commitAll = (dir: string, msg: string): string => {
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", msg);
  return sh(dir, "rev-parse", "HEAD");
};

interface World {
  root: string;
  bare: string;
  pubWork: string;
  mainTip: string;
  priv: string;
  mirror: string;
  base: string;
  server: GitHttpServer;
  workRoot: string;
}
let world: World;
let gh: FakeGithub | undefined;

beforeEach(async () => {
  const root = tempDir("pm-merge-"); // registered for removal (after the file) before anything below can throw
  const bare = path.join(root, "pub", "acme", "widgets.git");
  mkdirSync(bare, { recursive: true });
  sh(bare, "init", "-q", "--bare", "-b", "main");
  const pubWork = path.join(root, "pubwork");
  mkdirSync(pubWork);
  sh(pubWork, "init", "-q", "-b", "main");
  put(pubWork, PUBLIC_FILES);
  chmodSync(path.join(pubWork, "tools/run.sh"), 0o755);
  const mainTip = commitAll(pubWork, "initial public");
  sh(pubWork, "push", "-q", bare, "main");
  const priv = path.join(root, "priv");
  mkdirSync(priv);
  sh(priv, "init", "-q", "-b", "main");
  put(priv, { ...PUBLIC_FILES, ...OVERLAY_FILES });
  chmodSync(path.join(priv, "tools/run.sh"), 0o755);
  const base = commitAll(priv, "private base");
  const mirror = path.join(root, "mirror.git");
  execFileSync("git", ["clone", "--bare", "--no-local", "-q", priv, mirror], { env: cleanEnv() });
  const server = await startGitHttpServer(path.join(root, "pub"), new Map());
  world = { root, bare, pubWork, mainTip, priv, mirror, base, server, workRoot: path.join(root, "state", "plane-merge") };
});
afterEach(async () => {
  await world.server.close();
  await gh?.close();
  gh = undefined;
  removeTree(world.root); // retries a busy directory; tempTree's afterAll is the backstop if this throws
});

/** The public pull request's commit: one commit on `parent` (default: the public main tip), pushed as the order's branch. */
function publicPr(files: Record<string, string | Buffer>, remove: string[] = [], over: { parent?: string; mode?: string } = {}): string {
  sh(world.pubWork, "checkout", "-q", "-B", BRANCH, over.parent ?? world.mainTip);
  put(world.pubWork, files);
  for (const r of remove) rmSync(path.join(world.pubWork, r));
  if (over.mode !== undefined) chmodSync(path.join(world.pubWork, "src/a.ts"), parseInt(over.mode, 8));
  const head = commitAll(world.pubWork, "public change");
  sh(world.pubWork, "push", "-q", "-f", world.bare, `HEAD:refs/heads/${BRANCH}`);
  return head;
}
/** The item's reviewed commit on the private repository's run branch, pushed to the mirror (which keeps it). */
function privateRun(files: Record<string, string | Buffer>, remove: string[] = [], over: { mode?: string; bad?: boolean } = {}): string {
  sh(world.priv, "checkout", "-q", "-B", "fx/run", world.base);
  put(world.priv, files);
  for (const r of remove) rmSync(path.join(world.priv, r));
  if (over.mode !== undefined) chmodSync(path.join(world.priv, "src/a.ts"), parseInt(over.mode, 8));
  if (over.bad) putBadName(world.priv);
  const head = commitAll(world.priv, "item work");
  sh(world.priv, "push", "-q", "-f", world.mirror, "HEAD:refs/heads/fx/run");
  return head;
}
const CHANGE = { "src/c.ts": "export const c = 3;\n" };

// ---------------------------------------------------------------------------------------------------------------------------------------------
// GitHub's API for the code repository: the calls the merge makes, with the rules they meet.

interface PullFake {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  mergeable: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  defaultBranch: string;
  /** What the body of a GET says about the head and base repositories and the number; each differs from the truth only when a test sets it. */
  headRepo: string;
  baseRepo: string;
  reportedNumber: number | undefined;
}
/** D#694 B7-1: how the code repository merges. The two reads (the GraphQL `mergeQueue` and the branch rules) are separate facts, so a test can make them disagree or fail. */
interface QueueFake {
  graphql: boolean;
  rules: boolean;
  readFails: boolean;
  /** What the enqueue mutation answers: the entry, a stale-head error, a permission error (GraphQL or HTTP 403), or something else. */
  enqueue: "ok" | "head_moved" | "forbidden" | "forbidden_http" | "other";
  /** The queue entry the enqueue created. */
  queued: boolean;
}
interface FakeGithub {
  origin: string;
  seen: Array<{ method: string; path: string; authorization: string | undefined; body: unknown }>;
  /** The tokens that are live now; a revoked one answers 401. */
  live: Set<string>;
  pull: PullFake;
  queue: QueueFake;
  /** Runs after a GET of the pull request was answered (a test moves the head here, between the runner's read and its merge call). */
  afterGet: (() => void) | undefined;
  /** Makes the next merge call fail with this status once (e.g. 500). */
  failMerge: number | undefined;
  failGet: number | undefined;
  /** D#483 S5-j2c2: makes the default branch's ref read fail with this status. */
  failRef: number | undefined;
  close(): Promise<void>;
}

async function startGithub(head: string): Promise<FakeGithub> {
  const writers = new Set([WRITE]);
  const state: FakeGithub = {
    origin: "",
    seen: [],
    live: new Set([READ]),
    pull: { number: PR_NUMBER, state: "open", merged: false, draft: false, mergeable: true, headSha: head, headRef: BRANCH, baseRef: "main", defaultBranch: "main", headRepo: "acme/widgets", baseRepo: "acme/widgets", reportedNumber: undefined },
    queue: { graphql: false, rules: false, readFails: false, enqueue: "ok", queued: false },
    afterGet: undefined,
    failMerge: undefined,
    failGet: undefined,
    failRef: undefined,
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      state.seen.push({ method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, body });
      const json = (status: number, b: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (!req.headers["user-agent"]) return json(403, { message: "Request forbidden by administrative rules. Please make sure your request has a User-Agent header." });
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (bearer === undefined || !state.live.has(bearer)) return json(401, { message: "Bad credentials" });
      const p = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "DELETE" && p === "/installation/token") {
        state.live.delete(bearer);
        return void res.writeHead(204).end();
      }
      // The default branch's ref, read from the public repository itself: the sha is whatever the bare repository holds now.
      if (req.method === "GET" && p === "/repos/acme/widgets/git/ref/heads/main") {
        if (state.failRef !== undefined) return json(state.failRef, { message: "boom" });
        return json(200, { ref: "refs/heads/main", object: { sha: sh(world.bare, "rev-parse", "refs/heads/main"), type: "commit" } });
      }
      const pr = state.pull;
      if (req.method === "GET" && p === `/repos/acme/widgets/pulls/${pr.number}`) {
        if (state.failGet !== undefined) return json(state.failGet, { message: "boom" });
        json(200, {
          number: pr.reportedNumber ?? pr.number,
          node_id: "PR_kwDOAAAAAQ",
          state: pr.state,
          merged: pr.merged,
          draft: pr.draft,
          head: { sha: pr.headSha, ref: pr.headRef, repo: { full_name: pr.headRepo } },
          base: { ref: pr.baseRef, repo: { full_name: pr.baseRepo, default_branch: pr.defaultBranch } },
        });
        state.afterGet?.();
        return;
      }
      // The two queue reads and the enqueue (D#694 B7-1), in GitHub's wire shapes: a rule list with a `merge_queue` rule, `mergeQueue` null or an object, and an enqueue that
      // refuses a wrong `expectedHeadOid` and creates no entry then.
      if (req.method === "GET" && p === "/repos/acme/widgets/rules/branches/main") {
        if (state.queue.readFails) return json(500, { message: "boom" });
        return json(200, [{ type: "pull_request", parameters: {}, ruleset_source_type: "Repository", ruleset_source: "acme/widgets", ruleset_id: 1 }, ...(state.queue.rules ? [{ type: "merge_queue", parameters: { max_entries_to_build: 5 }, ruleset_source_type: "Repository", ruleset_source: "acme/widgets", ruleset_id: 1 }] : [])]);
      }
      if (req.method === "POST" && p === "/graphql") {
        const q = body as { query?: unknown; variables?: Record<string, unknown> } | undefined;
        if (q?.query === MERGE_QUEUE_READ_DOCUMENT) {
          if (state.queue.readFails) return json(502, { message: "bad gateway" });
          return json(200, { data: { repository: { mergeQueue: state.queue.graphql ? { id: "MQ_kwDOAAAAAQ" } : null } } });
        }
        if (q?.query === ENQUEUE_PULL_REQUEST_DOCUMENT) {
          if (!writers.has(bearer)) return json(403, { message: "Resource not accessible by integration" });
          if (state.queue.enqueue === "forbidden_http") return json(403, { message: "Resource not accessible by integration" });
          if (state.queue.enqueue === "forbidden") return json(200, { data: { enqueuePullRequest: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
          if (state.queue.enqueue === "other") return json(200, { data: null, errors: [{ type: "UNPROCESSABLE", message: "Pull request is not mergeable" }] });
          if (state.queue.enqueue === "head_moved" || q.variables?.expectedHeadOid !== pr.headSha) return json(200, { data: { enqueuePullRequest: null }, errors: [{ type: "UNPROCESSABLE", message: "Head branch was modified. Review and try the merge again." }] });
          state.queue.queued = true;
          return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_kwDOAAAAAQ", position: 1 } } } });
        }
        return json(200, { errors: [{ message: "unknown document" }] });
      }
      if (req.method === "PUT" && p === `/repos/acme/widgets/pulls/${pr.number}/merge`) {
        if (!writers.has(bearer)) return json(403, { message: "Resource not accessible by integration" });
        if (state.failMerge !== undefined) {
          const s = state.failMerge;
          state.failMerge = undefined;
          return json(s, { message: "boom" });
        }
        const b = body as { sha?: unknown; merge_method?: unknown } | undefined;
        if (b?.merge_method !== "squash") return json(422, { message: "Invalid merge method" });
        if (typeof b.sha === "string" && b.sha !== pr.headSha) return json(409, { message: "Head branch was modified. Review and try the merge again." });
        if (pr.state !== "open" || pr.draft || !pr.mergeable) return json(405, { message: "Pull Request is not mergeable" });
        pr.merged = true;
        pr.state = "closed";
        return json(200, { sha: "c".repeat(40), merged: true, message: "Pull Request successfully merged" });
      }
      json(404, { message: "Not Found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}
const mergeCalls = (g: FakeGithub) => g.seen.filter((s) => s.method === "PUT");
const enqueueCalls = (g: FakeGithub) => g.seen.filter((s) => s.method === "POST" && s.path === "/graphql" && (s.body as { query?: unknown } | undefined)?.query === ENQUEUE_PULL_REQUEST_DOCUMENT);

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The cloud's three order routes, at the protocol level, holding the schemas strictly.

const orderFor = (publicHead: string, reviewedHead: string, orderedConfig?: PlaneMergeOrderedConfig): PlaneMergeOrder => {
  const parsed = PlaneMergeClaimReply.parse({
    order_id: ORDER_ID,
    lease_generation: 1,
    code_repo: "acme/widgets",
    pr_number: PR_NUMBER,
    public_branch: BRANCH,
    expected_public_head: publicHead,
    reviewed_head: reviewedHead,
    private_repo: { id: "5b1b6c52-7a43-4d5e-8a77-0f0f0f0f0f0f", owner: "acme", name: "private-widgets" },
    overlay_globs: OVERLAY_GLOBS,
    pairing_digest: "d".repeat(64),
    read: { token: READ, expires_at: new Date(Date.now() + 3_000_000).toISOString() },
    ...(orderedConfig === undefined ? {} : { ordered_config: orderedConfig }),
  });
  if (!("order_id" in parsed)) throw new Error("not an order");
  return parsed;
};

interface CloudScript {
  verify?: (m: PlaneMergeVerifyMessage, call: number) => PlaneMergeVerifyResult;
  report?: (m: PlaneMergeReportMessage, call: number) => PlaneMergeReportResult;
  claim?: PlaneMergeClaimResult;
  /** The merge mode the cloud sends on its go (D#694 B7-1); absent sends none, as a cloud from before the queue. */
  mode?: "queue" | "direct";
  /** D#519 MQ4-e2-a: whether the runner's latest hello listed `conflict_facts_v1`, as the route reads it. A `conflict` from a runner without it is a 400. */
  conflictCapable?: boolean;
  /** D#483 S5-j2c2: whether the runner's latest hello listed `ordered_facts_v1`, as the route reads it. An `ordered` fact from a runner without it is a 400. */
  orderedCapable?: boolean;
  /** D#483 S5-j2e-RUNNER: whether the runner's latest hello listed `overlap_facts_v1` (and `ordered_facts_v1`), as the route reads it. An `overlap_facts` from a runner without both is a 400. */
  overlapCapable?: boolean;
}
function fakeCloud(order: PlaneMergeOrder, script: CloudScript = {}) {
  const log: string[] = [];
  const verifies: PlaneMergeVerifyMessage[] = [];
  const reports: PlaneMergeReportMessage[] = [];
  let authorized = false;
  let verifyCalls = 0;
  let reportCalls = 0;
  const goWith = (token = WRITE, mergeMode?: "queue" | "direct"): PlaneMergeVerifyResult => ({ kind: "go", token, expiresAt: new Date(Date.now() + 3_000_000).toISOString(), sha: order.expected_public_head, ...(mergeMode === undefined ? {} : { mergeMode }) });
  const client = {
    async planeMergeClaim(): Promise<PlaneMergeClaimResult> {
      log.push("claim");
      return script.claim ?? { kind: "order", order };
    },
    async planeMergeVerify(message: PlaneMergeVerifyMessage): Promise<PlaneMergeVerifyResult> {
      log.push("verify");
      // Strict, as the route: the schema is the contract, and the bound values are the order's.
      const parsed = PlaneMergeVerifyMessage.parse(message);
      verifies.push(parsed);
      verifyCalls++;
      if (parsed.order_id !== order.order_id || parsed.lease_generation !== order.lease_generation || parsed.reviewed_head !== order.reviewed_head || parsed.public_head !== order.expected_public_head || parsed.pairing_digest !== order.pairing_digest) {
        return { kind: "fenced", code: "order_mismatch" };
      }
      if (authorized) return { kind: "fenced", code: "already_issued" };
      if (parsed.ordered !== undefined && script.orderedCapable !== true) return { kind: "error", status: 400, code: "invalid_message" };
      if (parsed.overlap_facts !== undefined && (script.overlapCapable !== true || script.orderedCapable !== true)) return { kind: "error", status: 400, code: "invalid_message" };
      // As the gate reads a fact: only ok and none pass, and an overlap does not.
      const orderedOk = parsed.ordered === undefined || ((parsed.ordered.verdict === "ok" || parsed.ordered.verdict === "none") && !parsed.ordered.overlap);
      const answer = script.verify ? script.verify(parsed, verifyCalls) : parsed.same && !parsed.incomplete && orderedOk ? goWith(WRITE, script.mode) : { kind: "no_go" as const, reasons: ["public_head_not_reviewed"] };
      if (answer.kind === "go") {
        authorized = true;
        // The cloud mints the write credential at this moment: it is live on GitHub from here until the runner revokes it.
        gh!.live.add(answer.token);
      }
      return answer;
    },
    async planeMergeReport(message: PlaneMergeReportMessage): Promise<PlaneMergeReportResult> {
      log.push(`report:${message.result}`);
      const parsed = PlaneMergeReportMessage.parse(message);
      reports.push(parsed);
      reportCalls++;
      // As the route: before a go was issued, only an abort can be true.
      if (!authorized && parsed.result !== "aborted") return { kind: "fenced", code: "not_authorized" };
      // As the route: a conflict verdict is taken only from a runner that listed the capability, for an authorized order (the schema already ties it to a refused 405).
      if (parsed.conflict !== undefined && (script.conflictCapable !== true || !authorized)) return { kind: "error", status: 400, code: "invalid_message" };
      return script.report ? script.report(parsed, reportCalls) : { kind: "recorded" };
    },
  };
  return { client, log, verifies, reports };
}

interface Harness {
  run: () => Promise<PlaneMergeOutcome>;
  lines: string[];
  cloud: ReturnType<typeof fakeCloud>;
}
function harness(order: PlaneMergeOrder, script: CloudScript = {}, over: { syncMirror?: () => Promise<{ dir: string }>; sleeps?: number[]; ordered?: boolean; overlap?: boolean; facts?: { send: boolean; pushLog?: Pick<PushLog, "records">; git?: FactsGit } } = {}): Harness {
  const cloud = fakeCloud(order, script);
  const lines: string[] = [];
  const handler = createPlaneMergeHandler({
    client: cloud.client,
    github: createPlanePushGithub({ apiOrigin: gh!.origin }),
    reader: createPublicHeadsReader({ origin: world.server.origin }),
    syncMirror: over.syncMirror ?? (async () => ({ dir: world.mirror })),
    workRoot: world.workRoot,
    ...(over.ordered === undefined ? {} : { sendOrderedFacts: () => over.ordered! }),
    ...(over.overlap === undefined ? {} : { sendOverlapFacts: () => over.overlap! }),
    ...(over.facts === undefined ? {} : { sendConflictFacts: () => over.facts!.send, ...(over.facts.pushLog === undefined ? {} : { pushLog: over.facts.pushLog }), ...(over.facts.git === undefined ? {} : { factsGit: over.facts.git }) }),
    sleep: async (ms) => void over.sleeps?.push(ms),
    say: (l) => lines.push(l),
  });
  return { run: handler, lines, cloud };
}
/** Both credentials are dead at the end of every order, whatever happened. */
const bothRevoked = (): void => {
  expect(gh!.live.has(READ), "the read credential is revoked").toBe(false);
  expect(gh!.live.has(WRITE), "the write credential is revoked").toBe(false);
};
const workDirsLeft = (): string[] => (existsSync(world.workRoot) ? readdirSync(world.workRoot) : []);

// ---------------------------------------------------------------------------------------------------------------------------------------------

describe("a clean order", () => {
  it("compares the content locally, reports it bound to both shas, merges with the expected sha, and revokes both credentials", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun({ ...CHANGE, "docs/ops/plan.md": "a later private plan\n" });
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed));
    expect(await h.run()).toBe("merged");
    expect(h.cloud.log).toEqual(["claim", "verify", "report:merged"]);
    expect(h.cloud.verifies[0]).toMatchObject({ same: true, incomplete: false, paths: ["src/c.ts"], reviewed_head: reviewed, public_head: head, token_revoked: true });
    expect(h.cloud.reports[0]).toMatchObject({ result: "merged", http_status: 200, token_revoked: true });
    // The one merge call names the expected head and squash, with the write credential.
    expect(mergeCalls(gh)).toHaveLength(1);
    expect(mergeCalls(gh)[0]).toMatchObject({ authorization: `Bearer ${WRITE}`, body: { sha: head, merge_method: "squash" } });
    expect(gh.pull.merged).toBe(true);
    bothRevoked();
    expect(workDirsLeft()).toEqual([]);
    // The read credential travelled only as the git fetch's header; the write credential only to the API.
    const fetchAuth = world.server.seen.map((s) => s.authorization).filter((a): a is string => a !== undefined);
    expect(fetchAuth.length).toBeGreaterThan(0);
    for (const a of fetchAuth) expect(Buffer.from(a.replace(/^Basic /, ""), "base64").toString("utf8")).toBe(`x-access-token:${READ}`);
    expect(gh.seen.filter((s) => s.method === "GET").every((s) => s.authorization === `Bearer ${WRITE}`)).toBe(true);
  }, T);

  it("no token is ever in a log line, a message or a report", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed));
    await h.run();
    const everything = JSON.stringify([h.lines, h.cloud.verifies, h.cloud.reports]);
    expect(everything).not.toContain(READ);
    expect(everything).not.toContain(WRITE);
    // Nothing is left on disk under the work root, and the state directory holds no token either.
    expect(existsSync(world.workRoot) ? readdirSync(world.workRoot) : []).toEqual([]);
  }, T);
});

describe("the content check says no, and no write credential is ever used", () => {
  it.each([
    ["an extra file on the public side", () => [publicPr({ ...CHANGE, "src/extra.ts": "x\n" }), privateRun(CHANGE)] as const],
    ["an overlay path on the public side", () => [publicPr({ ...CHANGE, "docs/ops/plan.md": "leak\n" }), privateRun(CHANGE)] as const],
    ["a different blob", () => [publicPr({ "src/c.ts": "export const c = 4;\n" }), privateRun(CHANGE)] as const],
    ["a mode change on the public side only", () => [publicPr(CHANGE, [], { mode: "755" }), privateRun(CHANGE)] as const],
    ["a file the reviewers deleted that the public side kept", () => [publicPr(CHANGE), privateRun(CHANGE, ["src/b.ts"])] as const],
  ])("%s: same false, incomplete false, no go, no merge call", async (_name, build) => {
    const [head, reviewed] = build();
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed));
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]).toMatchObject({ same: false, incomplete: false });
    expect(mergeCalls(gh)).toHaveLength(0);
    expect(h.cloud.log).toEqual(["claim", "verify"]);
    bothRevoked();
  }, T);
});

describe("a path that is not UTF-8", () => {
  it("is 'could not know' (incomplete, never the same), also when the reviewed side holds the identical bytes", async () => {
    sh(world.pubWork, "checkout", "-q", "-B", BRANCH, world.mainTip);
    put(world.pubWork, CHANGE);
    putBadName(world.pubWork);
    const head = commitAll(world.pubWork, "public change");
    sh(world.pubWork, "push", "-q", "-f", world.bare, `HEAD:refs/heads/${BRANCH}`);
    const reviewed = privateRun(CHANGE, [], { bad: true });
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed));
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]).toMatchObject({ same: false, incomplete: true });
    expect(mergeCalls(gh)).toHaveLength(0);
    bothRevoked();
    // The raw-byte reader refuses the tree outright; it does not turn the name into U+FFFD and carry on.
    expect(await readTree(world.bare, head)).toBeNull();
  }, T);
});

describe("checkContent against real repositories", () => {
  const check = async (head: string, reviewed: string, publicDefault = world.mainTip) => checkContent({ publicDir: world.bare, publicHead: head, publicDefault, privateDir: world.mirror, reviewedHead: reviewed, overlayGlobs: OVERLAY_GLOBS });

  it("same content: same, and the public paths are the change set", async () => {
    const head = publicPr({ ...CHANGE, "src/a.ts": "export const a = 9;\n" });
    const reviewed = privateRun({ ...CHANGE, "src/a.ts": "export const a = 9;\n", "rules/ids.txt": `${IDS}# more\n` });
    expect(await check(head, reviewed)).toEqual({ same: true, incomplete: false, paths: expect.arrayContaining(["src/a.ts", "src/c.ts"]) });
  }, T);

  it("the same end content reached from another base entry is a different change", async () => {
    // Public main moved a.ts on; the private base still has the old one. Both ends are a.ts = 3.
    sh(world.pubWork, "checkout", "-q", "-B", "main", world.mainTip);
    put(world.pubWork, { "src/a.ts": "export const a = 2;\n" });
    const moved = commitAll(world.pubWork, "main moved");
    sh(world.pubWork, "push", "-q", world.bare, "main");
    const head = publicPr({ "src/a.ts": "export const a = 3;\n" }, [], { parent: moved });
    const reviewed = privateRun({ "src/a.ts": "export const a = 3;\n" });
    expect(await check(head, reviewed, moved)).toMatchObject({ same: false, incomplete: false });
  }, T);

  it("a two-parent public head is 'could not know'", async () => {
    const side = (() => {
      sh(world.pubWork, "checkout", "-q", "-B", "side", world.mainTip);
      put(world.pubWork, { "src/side.ts": "s\n" });
      return commitAll(world.pubWork, "side");
    })();
    sh(world.pubWork, "checkout", "-q", "-B", BRANCH, world.mainTip);
    put(world.pubWork, CHANGE);
    commitAll(world.pubWork, "public change");
    sh(world.pubWork, "merge", "-q", "--no-ff", "-m", "merge", side);
    const head = sh(world.pubWork, "rev-parse", "HEAD");
    sh(world.pubWork, "push", "-q", "-f", world.bare, `HEAD:refs/heads/${BRANCH}`);
    expect(await check(head, privateRun(CHANGE))).toEqual({ same: false, incomplete: true, paths: [] });
  }, T);

  it("a public head whose parent is not the merge base with the default branch is 'could not know'", async () => {
    sh(world.pubWork, "checkout", "-q", "-B", "stack", world.mainTip);
    put(world.pubWork, { "src/stack.ts": "s\n" });
    const stacked = commitAll(world.pubWork, "stacked parent");
    const head = publicPr(CHANGE, [], { parent: stacked });
    expect(await check(head, privateRun(CHANGE))).toEqual({ same: false, incomplete: true, paths: [] });
  }, T);

  it("unreadable input is 'could not know', not 'no files': a commit that is not there, and an overlay list that does not compile", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    expect(await check(SHA_A, reviewed)).toEqual({ same: false, incomplete: true, paths: [] });
    expect(await checkContent({ publicDir: world.bare, publicHead: head, publicDefault: world.mainTip, privateDir: world.mirror, reviewedHead: reviewed, overlayGlobs: ["[bad"] })).toEqual({ same: false, incomplete: true, paths: [] });
  }, T);

  it("the reviewed side not being readable is 'not the same' (as the cloud's own check), with the public paths", async () => {
    const head = publicPr(CHANGE);
    const r = await check(head, SHA_A);
    expect(r).toEqual({ same: false, incomplete: false, paths: ["src/c.ts"] });
  }, T);

  it("parity: the local reader and the GitHub-shaped reader give the same keys for the same commits", async () => {
    const heads = [publicPr({ ...CHANGE, "src/a.ts": "export const a = 9;\n" }), publicPr({ "src/b.ts": "export const b = 5;\n" }, ["src/a.ts"]), publicPr(CHANGE, [], { mode: "755" })];
    for (const head of heads) {
      const local = await readTree(world.bare, head);
      const baseLocal = await readTree(world.bare, world.mainTip);
      // What GitHub's recursive tree endpoint answers: directories included as `tree` entries, files as `blob`, with sizes and urls we ignore.
      const github = (commit: string) => {
        const out = execFileSync("git", ["-C", world.bare, "ls-tree", "-r", "-t", "-z", commit], { env: cleanEnv() }).toString("utf8");
        return treeFromEntries(
          out.split("\0").filter(Boolean).map((rec) => {
            const m = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.*)$/s.exec(rec)!;
            return { path: m[4], mode: m[1], type: m[2] === "tree" ? "tree" : m[2], sha: m[3], size: 1, url: "https://api.example.test/x" };
          }),
        );
      };
      const remoteHead = github(head);
      const remoteBase = github(world.mainTip);
      expect(local).not.toBeNull();
      expect([...local!.entries()]).toEqual([...remoteHead!.entries()]);
      const keep = (p: string) => !p.startsWith("docs/");
      expect(sameChangeKeys(diffTreeEntries(baseLocal!, local!, keep).keys, diffTreeEntries(remoteBase!, remoteHead!, keep).keys)).toBe(true);
    }
  }, T);
});

describe("things that go wrong before the verify", () => {
  it("the public branch is not at the order's head: no check, an abort 'head_moved' is reported, the read credential is revoked", async () => {
    const old = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    const newer = publicPr({ ...CHANGE, "src/more.ts": "m\n" });
    gh = await startGithub(newer);
    const h = harness(orderFor(old, reviewed));
    expect(await h.run()).toBe("head_moved");
    expect(h.cloud.log).toEqual(["claim", "report:aborted"]);
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "head_moved", token_revoked: true });
    bothRevoked();
    expect(mergeCalls(gh)).toHaveLength(0);
  }, T);

  it("a fetch that fails (no such repository) verifies as incomplete, never silence, and revokes the read credential", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const order = { ...orderFor(head, reviewed), code_repo: "acme/missing" };
    const h = harness(order);
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]).toMatchObject({ same: false, incomplete: true, paths: [], token_revoked: true });
    bothRevoked();
  }, T);

  it("a mirror that cannot be synced, and a reviewed commit the mirror does not have, are incomplete", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const a = harness(orderFor(head, reviewed), {}, { syncMirror: async () => Promise.reject(new Error("mirror_failed")) });
    expect(await a.run()).toBe("blocked");
    expect(a.cloud.verifies[0]).toMatchObject({ same: false, incomplete: true });
    const b = harness(orderFor(head, SHA_A));
    expect(await b.run()).toBe("blocked");
    expect(b.cloud.verifies[0]).toMatchObject({ same: false, incomplete: true });
    expect(mergeCalls(gh)).toHaveLength(0);
  }, T);

  it("no order waiting, a fenced claim and a failed claim do nothing", async () => {
    gh = await startGithub(SHA_A);
    const dummy = orderFor(SHA_A, SHA_A);
    for (const claim of [{ kind: "none", retryAfter: 60 }, { kind: "fenced" }, { kind: "error", status: 503 }] as PlaneMergeClaimResult[]) {
      const h = harness(dummy, { claim });
      expect(await h.run()).toBe("none");
      expect(h.cloud.log).toEqual(["claim"]);
      expect(h.lines).toEqual([]);
    }
  }, T);

  it("a verify that cannot be reached is tried three times and then given up on; a verify answered 503 once goes on", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const sleeps: number[] = [];
    const down = harness(orderFor(head, reviewed), { verify: () => ({ kind: "error", status: 503 }) }, { sleeps });
    expect(await down.run()).toBe("failed");
    expect(down.cloud.log.filter((l) => l === "verify")).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    bothRevoked();
    gh.live.add(READ);
    const flaky = harness(orderFor(head, reviewed), { verify: (m, call) => (call === 1 ? { kind: "error", status: 502 } : { kind: "go", token: WRITE, expiresAt: new Date(Date.now() + 3_000_000).toISOString(), sha: head }) });
    expect(await flaky.run()).toBe("merged");
  }, T);

  it("a verify the cloud fences ends the order with no merge", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed), { verify: () => ({ kind: "fenced", code: "already_issued" }) });
    expect(await h.run()).toBe("stopped");
    expect(mergeCalls(gh)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a go-phase 'head moved' and a 'no go' end without a merge call", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    expect(await harness(orderFor(head, reviewed), { verify: () => ({ kind: "head_moved" }) }).run()).toBe("head_moved");
    expect(mergeCalls(gh)).toHaveLength(0);
  }, T);
});

describe("after the go: the pull request is read again, and the merge call is the only write", () => {
  const setup = async (change?: (g: FakeGithub) => void): Promise<Harness> => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    change?.(gh);
    return harness(orderFor(head, reviewed));
  };

  it("the head moves between the verify and the runner's read: head_moved, no merge call, both credentials revoked", async () => {
    const h = await setup((g) => (g.pull.headSha = "b".repeat(40)));
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "head_moved", token_revoked: true });
    expect(mergeCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("the head moves between the runner's read and its merge call: GitHub's own sha check refuses (409) and nothing merges", async () => {
    const h = await setup((g) => (g.afterGet = () => (g.pull.headSha = "b".repeat(40))));
    expect(await h.run()).toBe("refused");
    expect(mergeCalls(gh!)).toHaveLength(1);
    expect(h.cloud.reports[0]).toMatchObject({ result: "refused", http_status: 409, token_revoked: true });
    expect(gh!.pull.merged).toBe(false);
    bothRevoked();
  }, T);

  it.each([
    ["the base was retargeted", (g: FakeGithub) => (g.pull.baseRef = "release"), "base_retargeted"],
    ["the base is not the repository's default branch", (g: FakeGithub) => (g.pull.defaultBranch = "trunk"), "base_retargeted"],
    ["the base IS the repository's default branch, but that is not the branch the content was compared against", (g: FakeGithub) => ((g.pull.baseRef = "trunk"), (g.pull.defaultBranch = "trunk")), "base_retargeted"],
    ["the pull request was closed", (g: FakeGithub) => (g.pull.state = "closed"), "pr_not_open"],
    ["the pull request was already merged", (g: FakeGithub) => ((g.pull.merged = true), (g.pull.state = "closed")), "pr_not_open"],
    ["the pull request is a draft", (g: FakeGithub) => (g.pull.draft = true), "pr_draft"],
    ["the pull request's branch is another one", (g: FakeGithub) => (g.pull.headRef = "someone/else"), "internal"],
    ["the head repository is not the base repository (a fork)", (g: FakeGithub) => (g.pull.headRepo = "someone/widgets"), "internal"],
    ["GitHub answers another pull request's number", (g: FakeGithub) => (g.pull.reportedNumber = PR_NUMBER + 1), "pr_not_open"],
    ["the base repository is not the order's code repository", (g: FakeGithub) => ((g.pull.headRepo = "acme/other"), (g.pull.baseRepo = "acme/other")), "internal"],
  ])("%s: aborted with a closed code, no merge call, both revoked", async (_n, change, code) => {
    const h = await setup(change);
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: code, token_revoked: true });
    expect(mergeCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it.each([
    [405, "refused"],
    [409, "refused"],
  ] as const)("GitHub refuses the merge with %i: reported as refused with the status, the pull request is not merged", async (status, outcome) => {
    const h = await setup((g) => {
      if (status === 405) g.pull.mergeable = false;
      else g.failMerge = 409;
    });
    expect(await h.run()).toBe(outcome);
    expect(h.cloud.reports[0]).toMatchObject({ result: "refused", http_status: status, token_revoked: true });
    expect(gh!.pull.merged).toBe(false);
    bothRevoked();
  }, T);

  it("a merge call that gets a 500 is refused with that status; a pull request read that fails is 'read_failed'", async () => {
    const a = await setup((g) => (g.failMerge = 500));
    expect(await a.run()).toBe("refused");
    expect(a.cloud.reports[0]).toMatchObject({ result: "refused", http_status: 500 });
    bothRevoked();
    await gh!.close();
    const b = await setup((g) => (g.failGet = 500));
    expect(await b.run()).toBe("aborted");
    expect(b.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "read_failed" });
    expect(mergeCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a write credential about to expire is not used, and is revoked", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed), { verify: () => ({ kind: "go", token: WRITE, expiresAt: new Date(Date.now() + 5_000).toISOString(), sha: head }) });
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "internal", token_revoked: true });
    expect(gh.seen.filter((s) => s.authorization === `Bearer ${WRITE}`).map((s) => s.method)).toEqual(["DELETE"]);
    bothRevoked();
  }, T);

  it("a go that names another sha than the order's is not merged", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed), { verify: () => ({ kind: "go", token: WRITE, expiresAt: new Date(Date.now() + 3_000_000).toISOString(), sha: "b".repeat(40) }) });
    expect(await h.run()).toBe("aborted");
    // The exact code tells this check apart from the later head check (which would say head_moved): the pull request's head is the order's, the go's sha is not.
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "internal", token_revoked: true });
    expect(gh.seen.filter((s) => s.method === "GET")).toHaveLength(0);
    expect(mergeCalls(gh)).toHaveLength(0);
    bothRevoked();
  }, T);
});

// D#694 B7-1: a code repository behind GitHub's merge queue. The runner re-reads the mode with the write credential and must agree with the cloud; it enqueues, never merges.
describe("a repository that merges through GitHub's merge queue", () => {
  const queueSetup = async (opts: { cloud?: "queue" | "direct"; queue?: Partial<QueueFake> } = {}): Promise<Harness> => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    Object.assign(gh.queue, { graphql: true, rules: true }, opts.queue);
    return harness(orderFor(head, reviewed), { mode: opts.cloud ?? "queue" });
  };
  const noWriteBeyondEnqueue = (): void => {
    expect(mergeCalls(gh!)).toHaveLength(0);
    // No auto-merge fallback: the only mutation ever sent is the enqueue.
    expect(gh!.seen.filter((s) => JSON.stringify(s.body ?? "").includes("enablePullRequestAutoMerge"))).toHaveLength(0);
  };

  it("cloud queue and runner queue: the pull request is enqueued, held to the order's sha, and reported as enqueued", async () => {
    const h = await queueSetup();
    expect(await h.run()).toBe("enqueued");
    expect(h.lines).toContain("fx-runner: public merge: enqueued");
    expect(h.cloud.log).toEqual(["claim", "verify", "report:enqueued"]);
    expect(h.cloud.reports[0]).toMatchObject({ result: "enqueued", token_revoked: true });
    expect(h.cloud.reports[0]).not.toHaveProperty("abort_code");
    expect(enqueueCalls(gh!)).toHaveLength(1);
    expect(enqueueCalls(gh!)[0]).toMatchObject({ authorization: `Bearer ${WRITE}`, body: { variables: { pullRequestId: "PR_kwDOAAAAAQ", expectedHeadOid: gh!.pull.headSha } } });
    expect(gh!.queue.queued).toBe(true);
    expect(gh!.pull.merged).toBe(false);
    noWriteBeyondEnqueue();
    bothRevoked();
  }, T);

  it("cloud direct and runner direct: the merge call is made exactly as before", async () => {
    const h = await queueSetup({ cloud: "direct", queue: { graphql: false, rules: false } });
    expect(await h.run()).toBe("merged");
    expect(mergeCalls(gh!)).toHaveLength(1);
    expect(enqueueCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it.each([
    ["the queue read says a queue and the rules say none", { rules: false }],
    ["the rules say a queue and the queue read says none", { graphql: false }],
    ["the reads fail", { readFails: true }],
  ] as const)("runner unknown (%s): queue_unreadable, nothing is merged or enqueued", async (_n, queue) => {
    const h = await queueSetup({ queue });
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "queue_unreadable", token_revoked: true });
    expect(enqueueCalls(gh!)).toHaveLength(0);
    noWriteBeyondEnqueue();
    bothRevoked();
  }, T);

  it.each([
    ["the cloud said queue and the runner reads direct", "queue", { graphql: false, rules: false }],
    ["the cloud said direct and the runner reads queue", "direct", {}],
  ] as const)("%s: queue_mode_mismatch, nothing is merged or enqueued", async (_n, cloud, queue) => {
    const h = await queueSetup({ cloud, queue });
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "queue_mode_mismatch", token_revoked: true });
    expect(enqueueCalls(gh!)).toHaveLength(0);
    noWriteBeyondEnqueue();
    bothRevoked();
  }, T);

  it("an old cloud (the go reply has no merge_mode) facing a queue repository: the runner's own read says queue, so it aborts queue_mode_mismatch and makes no merge call", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    Object.assign(gh.queue, { graphql: true, rules: true });
    const h = harness(orderFor(head, reviewed));
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "queue_mode_mismatch" });
    noWriteBeyondEnqueue();
    expect(enqueueCalls(gh)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a head that moved is a stale-head error: head_moved; a permission refusal is refused with 403 (GraphQL error or HTTP 403) and is not retried as auto-merge; anything else is internal", async () => {
    const moved = await queueSetup({ queue: { enqueue: "head_moved" } });
    expect(await moved.run()).toBe("aborted");
    expect(moved.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "head_moved" });
    expect(gh!.queue.queued).toBe(false);
    noWriteBeyondEnqueue();
    bothRevoked();
    await gh!.close();
    for (const enqueue of ["forbidden", "forbidden_http"] as const) {
      const denied = await queueSetup({ queue: { enqueue } });
      expect(await denied.run()).toBe("refused");
      expect(denied.cloud.reports[0]).toMatchObject({ result: "refused", http_status: 403, token_revoked: true });
      expect(enqueueCalls(gh!)).toHaveLength(1);
      noWriteBeyondEnqueue();
      bothRevoked();
      await gh!.close();
    }
    const other = await queueSetup({ queue: { enqueue: "other" } });
    expect(await other.run()).toBe("aborted");
    expect(other.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "internal" });
    bothRevoked();
  }, T);

  it("the write credential appears in no output line, no report and no error, whichever way the order ends", async () => {
    const cases: Array<[string, { cloud?: "queue" | "direct"; queue?: Partial<QueueFake> }]> = [
      ["enqueued", {}],
      ["mismatch", { cloud: "direct" }],
      ["unreadable", { queue: { readFails: true } }],
      ["refused", { queue: { enqueue: "forbidden" } }],
      ["internal", { queue: { enqueue: "other" } }],
    ];
    for (const [, opts] of cases) {
      const h = await queueSetup(opts);
      const outcome = await h.run();
      const seenByCloud = JSON.stringify({ lines: h.lines, reports: h.cloud.reports, verifies: h.cloud.verifies, log: h.cloud.log, outcome });
      for (const secret of [WRITE, READ]) expect(seenByCloud).not.toContain(secret);
      expect(gh!.live.has(WRITE)).toBe(false);
      await gh!.close();
    }
  }, T);

  it("the mode answer is kept five minutes and only a queue or direct answer is kept; a read that fails is read again", async () => {
    gh = await startGithub(SHA_A);
    let clock = 1_000;
    const github = createPlanePushGithub({ apiOrigin: gh.origin, now: () => clock });
    gh.live.add(WRITE);
    const mode = (): Promise<string> => github.getMergeQueueMode({ codeRepo: "acme/widgets", branch: "main", token: WRITE });
    const reads = (): number => gh!.seen.filter((s) => s.method === "POST" && s.path === "/graphql").length;
    expect(await mode()).toBe("direct");
    expect(await mode()).toBe("direct");
    expect(reads()).toBe(1);
    Object.assign(gh.queue, { graphql: true, rules: true });
    clock += 5 * 60_000 - 1;
    expect(await mode()).toBe("direct");
    clock += 1;
    expect(await mode()).toBe("queue");
    expect(reads()).toBe(2);
    gh.queue.readFails = true;
    clock += 5 * 60_000;
    expect(await mode()).toBe("unknown");
    expect(await mode()).toBe("unknown");
    expect(reads()).toBe(4);
  }, T);
});

describe("the report is tried again until it is recorded", () => {
  it("a 503 with retry_after is waited out (capped), a network failure is backed off, and a fenced report ends it", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const sleeps: number[] = [];
    const h = harness(orderFor(head, reviewed), { report: (_m, call) => (call === 1 ? { kind: "retry", retryAfter: 600 } : call === 2 ? { kind: "error", status: 0 } : { kind: "recorded" }) }, { sleeps });
    expect(await h.run()).toBe("merged");
    expect(h.cloud.log.filter((l) => l.startsWith("report"))).toHaveLength(3);
    expect(sleeps).toEqual([60_000, 3_000]);
    bothRevoked();
    gh.live.add(READ);
    gh.pull.merged = false;
    gh.pull.state = "open";
    const fenced = harness(orderFor(head, reviewed), { report: () => ({ kind: "fenced", code: "fenced" }) });
    expect(await fenced.run()).toBe("stopped");
  }, T);
});

describe("the heads reader refuses what it was not built for, before any network call", () => {
  it("a branch that is the base branch or a ref, and a repository that is not owner/name", async () => {
    const reader = createPublicHeadsReader({ origin: world.server.origin });
    const dir = path.join(world.root, "scratch.git");
    mkdirSync(dir);
    sh(dir, "init", "-q", "--bare");
    for (const branch of ["main", "refs/heads/x", "a..b", "x.lock"]) await expect(reader.fetchHeads(dir, "acme/widgets", branch)).rejects.toThrow();
    await expect(reader.fetchHeads(dir, "acme/widgets/extra", BRANCH)).rejects.toThrow();
    expect(world.server.seen).toEqual([]);
    expect(() => createPublicHeadsReader({ origin: "http://example.com" })).toThrow();
  }, T);
});

// D#519 MQ4-e2-a, C15-15: the conflict facts ride the report that follows a refused 405, and nothing is computed on any other path.
describe("the conflict verdict on the merge report", () => {
  const EDIT = { "src/a.ts": "export const a = 2;\n" };
  let logRoot: string;
  let pushLog: PushLog;
  beforeEach(() => {
    logRoot = tempDir("pm-facts-");
    pushLog = createPushLog(path.join(logRoot, "push-log", "pushes.json"), ledgerOptions());
  });
  afterEach(() => {
    pushLog.close();
    removeTree(logRoot);
  });
  /** The private default moves to a conflicting edit of the same file, in the mirror. Returns the new default tip. */
  const defaultMoves = (): string => {
    sh(world.priv, "checkout", "-q", "main");
    put(world.priv, { "src/a.ts": "export const a = 3;\n" });
    const tip = commitAll(world.priv, "default moved");
    sh(world.priv, "push", "-q", "-f", world.mirror, "HEAD:refs/heads/main");
    return tip;
  };
  const spyGit = (calls: string[][]): FactsGit => async (dir, args, input, extra) => {
    calls.push(args);
    return planePushGit(dir, args, input, extra);
  };
  const conflictOrder = async (opts: { moves?: boolean; covered?: boolean } = {}) => {
    const head = publicPr(EDIT);
    const reviewed = privateRun(EDIT);
    const tip = opts.moves === false ? world.base : defaultMoves();
    gh = await startGithub(head);
    gh.pull.mergeable = false;
    if (opts.covered !== false) pushLog.append({ ref: "refs/heads/fx/run", old_sha: "0".repeat(40), new_sha: reviewed, started_at: new Date().toISOString(), job_id: randomUUID(), start: world.base });
    return { order: orderFor(head, reviewed), reviewed, tip };
  };
  const objectFiles = (): string => execFileSync("find", [path.join(world.mirror, "objects"), "-type", "f"], { encoding: "utf8" }).split("\n").sort().join("\n");

  it("a refused 405 with the capability kept: the report carries the platform verdict, and the mirror is untouched", async () => {
    const { order, tip } = await conflictOrder();
    const before = objectFiles();
    const h = harness(order, { conflictCapable: true }, { facts: { send: true, pushLog } });
    expect(await h.run()).toBe("refused");
    expect(h.cloud.reports[0]).toMatchObject({ result: "refused", http_status: 405, conflict: { verdict: "conflict_platform", paths: ["src/a.ts"], base_sha: tip, base_ref: "main" } });
    expect(objectFiles()).toBe(before);
    expect(workDirsLeft()).toEqual([]);
    bothRevoked();
  }, T);

  it("a commit the log does not hold on a conflict file: conflict_foreign", async () => {
    const { order } = await conflictOrder({ covered: false });
    const h = harness(order, { conflictCapable: true }, { facts: { send: true, pushLog } });
    expect(await h.run()).toBe("refused");
    expect(h.cloud.reports[0]!.conflict).toMatchObject({ verdict: "conflict_foreign", paths: ["src/a.ts"] });
  }, T);

  it("a private default that has not taken the conflicting change reads clean: no field, today's stop", async () => {
    const { order } = await conflictOrder({ moves: false });
    const h = harness(order, { conflictCapable: true }, { facts: { send: true, pushLog } });
    expect(await h.run()).toBe("refused");
    expect(h.cloud.reports[0]).toMatchObject({ result: "refused", http_status: 405 });
    expect(h.cloud.reports[0]).not.toHaveProperty("conflict");
  }, T);

  it("no push log: unknown, with nothing else in the field", async () => {
    const { order } = await conflictOrder();
    const h = harness(order, { conflictCapable: true }, { facts: { send: true } });
    expect(await h.run()).toBe("refused");
    expect(h.cloud.reports[0]!.conflict).toEqual({ verdict: "unknown", paths: [] });
  }, T);

  it("facts that take too long are unknown, and the report still goes", async () => {
    const { order } = await conflictOrder();
    const slow: FactsGit = () => new Promise<Buffer>(() => undefined);
    // The harness has no timeout option: build the handler with a short one.
    const lines: string[] = [];
    const cloud = fakeCloud(order, { conflictCapable: true });
    const handler = createPlaneMergeHandler({ client: cloud.client, github: createPlanePushGithub({ apiOrigin: gh!.origin }), reader: createPublicHeadsReader({ origin: world.server.origin }), syncMirror: async () => ({ dir: world.mirror }), workRoot: world.workRoot, sleep: async () => undefined, say: (l) => lines.push(l), sendConflictFacts: () => true, pushLog, factsGit: slow, factsTimeoutMs: 200 });
    expect(await handler()).toBe("refused");
    expect(cloud.reports[0]!.conflict).toEqual({ verdict: "unknown", paths: [] });
    expect(workDirsLeft()).toEqual([]);
  }, T);

  it("a hello that dropped conflict_facts_v1: nothing is computed and nothing new is sent", async () => {
    const { order } = await conflictOrder();
    const calls: string[][] = [];
    const h = harness(order, {}, { facts: { send: false, pushLog, git: spyGit(calls) } });
    expect(await h.run()).toBe("refused");
    expect(h.cloud.reports[0]).not.toHaveProperty("conflict");
    expect(calls).toEqual([]);
    // Not wired at all (a build or a test without the option) is the same.
    const bare = harness(order, {}, {});
    gh!.live.add(READ);
    expect(await bare.run()).toBe("refused");
    expect(bare.cloud.reports[0]).not.toHaveProperty("conflict");
  }, T);

  it("the facts are computed only after a refused 405: merged, another status, aborted and enqueued compute nothing", async () => {
    const calls: string[][] = [];
    const facts = { send: true, pushLog, git: spyGit(calls) };
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    gh = await startGithub(head);
    const merged = harness(orderFor(head, reviewed), { conflictCapable: true }, { facts });
    expect(await merged.run()).toBe("merged");
    expect(merged.cloud.reports[0]).not.toHaveProperty("conflict");
    await gh.close();

    gh = await startGithub(head);
    gh.failMerge = 409;
    const other = harness(orderFor(head, reviewed), { conflictCapable: true }, { facts });
    expect(await other.run()).toBe("refused");
    expect(other.cloud.reports[0]).toMatchObject({ http_status: 409 });
    expect(other.cloud.reports[0]).not.toHaveProperty("conflict");
    await gh.close();

    gh = await startGithub(head);
    gh.pull.headSha = "b".repeat(40);
    const aborted = harness(orderFor(head, reviewed), { conflictCapable: true }, { facts });
    expect(await aborted.run()).toBe("aborted");
    expect(aborted.cloud.reports[0]).not.toHaveProperty("conflict");
    await gh.close();

    gh = await startGithub(head);
    Object.assign(gh.queue, { graphql: true, rules: true });
    const queued = harness(orderFor(head, reviewed), { conflictCapable: true, mode: "queue" }, { facts });
    expect(await queued.run()).toBe("enqueued");
    expect(queued.cloud.reports[0]).not.toHaveProperty("conflict");
    expect(calls).toEqual([]);
  }, T);

  it("the route's rule, in the fake: a verdict from a runner without the capability is refused as invalid_message", async () => {
    const { order } = await conflictOrder();
    const h = harness(order, { conflictCapable: false }, { facts: { send: true, pushLog } });
    await h.run();
    expect(h.cloud.reports.some((r) => r.conflict !== undefined)).toBe(true);
    expect(h.cloud.log.filter((l) => l.startsWith("report"))).toHaveLength(1);
  }, T);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// D#483 S5-j2c2: the ordering fact on the verify message, and the default branch's tip read again after the go.

const MIG = { name: "migrations", path_pattern: "db/migrations/*.sql", key_pattern: "^(\\d{4})_.+\\.sql$", key_kind: "integer" as const };
const SEEDS = { name: "seeds", path_pattern: "db/seeds/*.sql", key_pattern: "^(\\d{3})-.+\\.sql$", key_kind: "integer" as const };
const CONFIG: PlaneMergeOrderedConfig = { configured: true, resources: [MIG] };
const TIP_FILES = { "db/migrations/0001_init.sql": "create 1;\n", "db/migrations/0002_users.sql": "create 2;\n", "db/seeds/001-a.sql": "seed 1;\n" };

/** A commit on the public default branch, pushed: the tip moves on. */
function advanceMain(files: Record<string, string | Buffer>): string {
  sh(world.pubWork, "checkout", "-q", "-B", "main", world.mainTip);
  put(world.pubWork, files);
  world.mainTip = commitAll(world.pubWork, "public main moves on");
  sh(world.pubWork, "push", "-q", world.bare, "HEAD:refs/heads/main");
  return world.mainTip;
}
const refReads = (g: FakeGithub) => g.seen.filter((s) => s.method === "GET" && s.path.includes("/git/ref/"));

describe("the ordering fact (ordered_facts_v1)", () => {
  async function order(files: Record<string, string>, config: PlaneMergeOrderedConfig | null = CONFIG, over: { ordered?: boolean; script?: CloudScript } = {}) {
    const head = publicPr(files);
    const reviewed = privateRun(files);
    gh = await startGithub(head);
    return harness(orderFor(head, reviewed, config ?? undefined), { orderedCapable: true, ...over.script }, { ordered: over.ordered ?? true });
  }

  it("a key above the tip's highest: ok, computed at the tip it read; the tip is read again with the write credential before the one merge call", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" });
    expect(await h.run()).toBe("merged");
    expect(h.cloud.verifies[0]!.ordered).toEqual({ verdict: "ok", tip_sha: world.mainTip, behind: false, overlap: false });
    expect(refReads(gh!)).toHaveLength(1);
    expect(refReads(gh!)[0]!.authorization).toBe(`Bearer ${WRITE}`);
    // The read comes after the pull request read and before the merge call.
    const at = (m: string, frag: string) => gh!.seen.findIndex((s) => s.method === m && s.path.includes(frag));
    expect(at("GET", "/git/ref/")).toBeGreaterThan(at("GET", "/pulls/"));
    expect(at("GET", "/git/ref/")).toBeLessThan(at("PUT", "/merge"));
    bothRevoked();
  }, T);

  it.each([
    ["a duplicate key", { "db/migrations/0003_a.sql": "a;\n", "db/migrations/0003_b.sql": "b;\n" }, "key_0003"],
    ["a key below the tip's highest", { "db/migrations/0001_other.sql": "x;\n" }, "key_0001"],
  ])("%s: out_of_order, named by codes; no go, no merge call, no tip read", async (_name, files, key) => {
    advanceMain(TIP_FILES);
    const h = await order(files);
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]!.ordered).toEqual({ verdict: "out_of_order", resource: "resource_migrations", key, highest: "highest_0002", tip_sha: world.mainTip, behind: false, overlap: false });
    expect(mergeCalls(gh!)).toHaveLength(0);
    expect(refReads(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("several resources: each is checked, and the first one out of order names itself", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "c;\n", "db/seeds/001-again.sql": "s;\n" }, { configured: true, resources: [MIG, SEEDS] });
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]!.ordered).toMatchObject({ verdict: "out_of_order", resource: "resource_seeds", key: "key_001", highest: "highest_001" });
  }, T);

  it("no resource applies (an empty configured list): none, and the pull request merges", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0001_other.sql": "x;\n" }, { configured: true, resources: [] });
    expect(await h.run()).toBe("merged");
    expect(h.cloud.verifies[0]!.ordered).toMatchObject({ verdict: "none", tip_sha: world.mainTip });
  }, T);

  it("nothing configured: the detected migrations directory applies, as the cloud's own default does", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "c;\n" }, { configured: false, resources: [] });
    expect(await h.run()).toBe("merged");
    expect(h.cloud.verifies[0]!.ordered).toMatchObject({ verdict: "ok" });
  }, T);

  it("behind the tip and sharing a file with what the tip gained: overlap, no go; behind with a disjoint change: no overlap, and it merges", async () => {
    advanceMain(TIP_FILES);
    const shared = publicPr({ "src/a.ts": "export const a = 2;\n" });
    const oldTip = world.mainTip;
    advanceMain({ "src/a.ts": "export const a = 3;\n" });
    const reviewed = privateRun({ "src/a.ts": "export const a = 2;\n" });
    gh = await startGithub(shared);
    const h = harness(orderFor(shared, reviewed, CONFIG), { orderedCapable: true }, { ordered: true });
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]!.ordered).toMatchObject({ verdict: "none", behind: true, overlap: true, tip_sha: world.mainTip });
    expect(world.mainTip).not.toBe(oldTip);
    bothRevoked();
    await gh.close();
    // A change to another file: behind, but clean.
    const disjoint = publicPr({ "src/c.ts": "export const c = 3;\n" }, [], { parent: oldTip });
    const reviewed2 = privateRun({ "src/c.ts": "export const c = 3;\n" });
    gh = await startGithub(disjoint);
    const h2 = harness(orderFor(disjoint, reviewed2, CONFIG), { orderedCapable: true }, { ordered: true });
    expect(await h2.run()).toBe("merged");
    expect(h2.cloud.verifies[0]!.ordered).toEqual({ verdict: "none", behind: true, overlap: false, tip_sha: world.mainTip });
  }, T);

  it("a path that is not UTF-8: unknown, and the fact carries no path", async () => {
    advanceMain(TIP_FILES);
    sh(world.pubWork, "checkout", "-q", "-B", BRANCH, world.mainTip);
    put(world.pubWork, CHANGE);
    putBadName(world.pubWork);
    const head = commitAll(world.pubWork, "public change");
    sh(world.pubWork, "push", "-q", "-f", world.bare, `HEAD:refs/heads/${BRANCH}`);
    const reviewed = privateRun(CHANGE, [], { bad: true });
    gh = await startGithub(head);
    const h = harness(orderFor(head, reviewed, CONFIG), { orderedCapable: true }, { ordered: true });
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]!.ordered).toEqual({ verdict: "unknown", tip_sha: world.mainTip, behind: false, overlap: false });
    expect(mergeCalls(gh)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a tree that cannot be read whole (a tree object missing from the store) is unknown, never in order", async () => {
    const dir = path.join(world.root, "broken");
    mkdirSync(dir);
    sh(dir, "init", "-q", "-b", "main");
    put(dir, TIP_FILES);
    const tip = commitAll(dir, "tip");
    put(dir, { "db/migrations/0003_next.sql": "c;\n" });
    const head = commitAll(dir, "head");
    expect(await readOrderedFact(dir, head, tip, CONFIG)).toEqual({ verdict: "ok", tip_sha: tip, behind: false, overlap: false });
    // The loose tree object of a directory is gone: the listing fails, and that is "could not know".
    const seeds = sh(dir, "rev-parse", `${tip}:db/seeds`);
    rmSync(path.join(dir, ".git", "objects", seeds.slice(0, 2), seeds.slice(2)));
    expect(await readOrderedFact(dir, head, tip, CONFIG)).toEqual({ verdict: "unknown", tip_sha: tip, behind: false, overlap: false });
    // And a repository that is not there at all.
    expect(await readOrderedFact(path.join(world.root, "does-not-exist"), head, tip, CONFIG)).toEqual({ verdict: "unknown", tip_sha: tip, behind: false, overlap: false });
  }, T);

  it("the default branch's tip moves between the facts and the merge step: base_moved, no merge or enqueue call, both credentials revoked", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" });
    gh!.afterGet = () => void advanceMain({ "db/migrations/0003_theirs.sql": "theirs;\n" });
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "base_moved", token_revoked: true });
    expect(mergeCalls(gh!)).toHaveLength(0);
    expect(enqueueCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("the same on a repository behind GitHub's merge queue: nothing is enqueued", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" }, CONFIG, { script: { mode: "queue" } });
    gh!.queue.graphql = true;
    gh!.queue.rules = true;
    gh!.afterGet = () => void advanceMain({ "db/migrations/0003_theirs.sql": "theirs;\n" });
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "base_moved" });
    expect(enqueueCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a tip read that fails is read_failed: nothing is merged", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" });
    gh!.failRef = 500;
    expect(await h.run()).toBe("aborted");
    expect(h.cloud.reports[0]).toMatchObject({ result: "aborted", abort_code: "read_failed" });
    expect(mergeCalls(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a cloud without the capability (the hello dropped it): the claim carries nothing to use, the verify has no ordered key, the tip is not read, and it merges as before", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" }, CONFIG, { ordered: false, script: { orderedCapable: false } });
    expect(await h.run()).toBe("merged");
    expect("ordered" in h.cloud.verifies[0]!).toBe(false);
    expect(refReads(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("a claim reply with no ordered_config (the fake cloud says go): no ordered key is sent and no tip is read", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" }, null);
    expect(await h.run()).toBe("merged");
    expect("ordered" in h.cloud.verifies[0]!).toBe(false);
    expect(refReads(gh!)).toHaveLength(0);
    bothRevoked();
  }, T);

  it("the write credential is in no line, fact, message or report on any of these paths", async () => {
    advanceMain(TIP_FILES);
    const h = await order({ "db/migrations/0003_next.sql": "create 3;\n" });
    gh!.afterGet = () => void advanceMain({ "db/migrations/0003_theirs.sql": "theirs;\n" });
    await h.run();
    const everything = JSON.stringify([h.lines, h.cloud.verifies, h.cloud.reports]);
    expect(everything).not.toContain(WRITE);
    expect(everything).not.toContain(READ);
  }, T);
});

describe("the overlap facts (overlap_facts_v1)", () => {
  const EDIT = { "src/a.ts": "export const a = 2;\n" };
  let logRoot: string;
  let pushLog: PushLog;
  beforeEach(() => {
    logRoot = tempDir("pm-overlap-");
    pushLog = createPushLog(path.join(logRoot, "push-log", "pushes.json"), ledgerOptions());
  });
  afterEach(() => {
    pushLog.close();
    removeTree(logRoot);
  });
  /** Both default branches gain an edit of `src/a.ts` after the item was built: the public one (the ordering fact's overlap) and the private mirror's (the pair the facts read). */
  async function overlapOrder(opts: { covered?: boolean; privateMoves?: boolean; script?: CloudScript; harness?: { ordered?: boolean; overlap?: boolean; log?: boolean } } = {}) {
    const head = publicPr(EDIT);
    const reviewed = privateRun(EDIT);
    advanceMain({ "src/a.ts": "export const a = 3;\n" });
    let tip = world.base;
    if (opts.privateMoves !== false) {
      sh(world.priv, "checkout", "-q", "main");
      put(world.priv, { "src/a.ts": "export const a = 3;\n" });
      tip = commitAll(world.priv, "default moved");
      sh(world.priv, "push", "-q", "-f", world.mirror, "HEAD:refs/heads/main");
    }
    if (opts.covered !== false) pushLog.append({ ref: "refs/heads/fx/run", old_sha: "0".repeat(40), new_sha: reviewed, started_at: new Date().toISOString(), job_id: randomUUID(), start: world.base });
    gh = await startGithub(head);
    const over = opts.harness ?? {};
    const h = harness(orderFor(head, reviewed, CONFIG), { orderedCapable: true, overlapCapable: true, ...opts.script }, { ordered: over.ordered ?? true, overlap: over.overlap ?? true, facts: { send: false, ...(over.log === false ? {} : { pushLog }) } });
    return { h, tip };
  }

  it("an overlap the runner pushed itself: the verify carries conflict_platform with the shared paths and the private default tip; no go, no merge call, nothing left behind", async () => {
    const { h, tip } = await overlapOrder();
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]).toMatchObject({ ordered: { overlap: true }, overlap_facts: { verdict: "conflict_platform", paths: ["src/a.ts"], base_sha: tip, base_ref: "main" } });
    expect(mergeCalls(gh!)).toHaveLength(0);
    expect(workDirsLeft()).toEqual([]);
    bothRevoked();
  }, T);

  it("a commit the log does not hold on the shared file: conflict_foreign; no push log: unknown with no paths", async () => {
    const foreign = await overlapOrder({ covered: false });
    expect(await foreign.h.run()).toBe("blocked");
    expect(foreign.h.cloud.verifies[0]!.overlap_facts).toMatchObject({ verdict: "conflict_foreign", paths: ["src/a.ts"] });
  }, T);

  it("no push log: unknown with no paths", async () => {
    const none = await overlapOrder({ harness: { log: false } });
    expect(await none.h.run()).toBe("blocked");
    expect(none.h.cloud.verifies[0]!.overlap_facts).toEqual({ verdict: "unknown", paths: [] });
  }, T);

  it("a private default that has not taken the change: unknown, still sent, so the cloud can say why it cannot start", async () => {
    const { h } = await overlapOrder({ privateMoves: false });
    expect(await h.run()).toBe("blocked");
    expect(h.cloud.verifies[0]!.overlap_facts).toEqual({ verdict: "unknown", paths: [] });
  }, T);

  it("no overlap in the ordering fact: nothing is computed and nothing is sent, and the pull request merges", async () => {
    const head = publicPr(CHANGE);
    const reviewed = privateRun(CHANGE);
    advanceMain({ "src/a.ts": "export const a = 3;\n" });
    gh = await startGithub(head);
    const calls: string[][] = [];
    const spy: FactsGit = async (dir, args, input, extra) => {
      calls.push(args);
      return planePushGit(dir, args, input, extra);
    };
    const h = harness(orderFor(head, reviewed, CONFIG), { orderedCapable: true, overlapCapable: true }, { ordered: true, overlap: true, facts: { send: false, pushLog, git: spy } });
    expect(await h.run()).toBe("merged");
    expect(h.cloud.verifies[0]!.ordered).toMatchObject({ behind: true, overlap: false });
    expect(h.cloud.verifies[0]).not.toHaveProperty("overlap_facts");
    expect(calls).toEqual([]);
  }, T);

  it.each([
    ["the hello dropped overlap_facts_v1", { ordered: true, overlap: false }],
    ["the hello dropped ordered_facts_v1 (no ordering fact at all)", { ordered: false, overlap: true }],
  ])("%s: the field is never sent", async (_name, flags) => {
    const { h } = await overlapOrder({ harness: flags, script: { overlapCapable: false, orderedCapable: flags.ordered } });
    await h.run();
    expect(h.cloud.verifies[0]).not.toHaveProperty("overlap_facts");
  }, T);

  it("the fake cloud enforces the capability as the route does: the field from a runner that did not list it is a 400, and the order ends as failed", async () => {
    const { h } = await overlapOrder({ script: { overlapCapable: false } });
    expect(await h.run()).toBe("failed");
  }, T);
});
