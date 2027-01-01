/**
 * GitHub for the rehearsal: the repositories are real bare git repositories in a temporary folder, pull requests and checks are kept here. It answers only what the
 * product asks for; anything else is recorded in `unknown` and answered 404, so a run that stops says which route was missing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakePull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha?: string;
  createdAt: string;
  mergedAt?: string;
  draft: boolean;
  labels: string[];
  reviews?: Array<{ id: number; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" }>;
}

export interface FakeRepo {
  owner: string;
  name: string;
  id: number;
  isPrivate: boolean;
  dir: string;
  pulls: FakePull[];
  checks: Map<string, Array<{ name: string; conclusion: string | null }>>;
  /** Roles of people besides the owner, by login. */
  collaborators?: Record<string, "admin" | "maintain" | "write" | "triage" | "read">;
}

interface Request {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
}
interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** The app's bot login: real GitHub answers "<the app's slug>[bot]". */
export const APP_LOGIN = "fulcrumaxe[bot]";

const ENV = { PATH: process.env.PATH, GIT_AUTHOR_NAME: "person", GIT_AUTHOR_EMAIL: "person@example.test", GIT_COMMITTER_NAME: "person", GIT_COMMITTER_EMAIL: "person@example.test", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as unknown as NodeJS.ProcessEnv;

export const COMMIT_ID = /^[0-9a-f]{40}$/;

export function createFakeGithub(faults: { redCi: number; ciRunning?: () => boolean; unknownReads?: number } = { redCi: 0 }) {
  let redLeft = faults.redCi;
  /** How often each pull request was read: GitHub has not worked out mergeability at the first reads. */
  const reads = new Map<number, number>();
  const root = mkdtempSync(path.join(tmpdir(), "fx-rehearsal-git-"));
  const repos = new Map<string, FakeRepo>();
  const unknown: string[] = [];
  let nextPull = 100;
  const madeByApp = new Set<string>();
  let statusId = 0;

  const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { env: ENV, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).toString().trim();

  /** Who a commit's list entry names: the app and GitHub's own committer for what the app had GitHub make, otherwise the person. */
  const loginsOf = (sha: string): { author: { login: string }; committer: { login: string } } => ({ author: { login: madeByApp.has(sha) ? APP_LOGIN : "person" }, committer: { login: madeByApp.has(sha) ? "web-flow" : "person" } });

  /** A commit made by "somebody": files written on `branch` (created from `from`) of the bare repository, and `removed` taken out. Returns the new head. */
  function commit(repo: FakeRepo, branch: string, files: Record<string, string>, message: string, from = "main", patch = "", removed: readonly string[] = []): string {
    const work = mkdtempSync(path.join(root, "work-"));
    execFileSync("git", ["clone", "-q", repo.dir, work], { env: ENV, stdio: "ignore" });
    const exists = git(work, "branch", "-r", "--list", `origin/${branch}`) !== "";
    git(work, "checkout", "-q", "-B", branch, exists ? `origin/${branch}` : from === "main" ? "origin/main" : from);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      writeFileSync(path.join(work, file), text);
    }
    for (const file of removed) rmSync(path.join(work, file));
    git(work, "add", "-A");
    // A recorded agent's change, as a patch against the commit its working copy was on.
    if (patch !== "") execFileSync("git", ["-C", work, "apply", "--index", "--3way", "--binary", "-"], { env: ENV, input: patch, stdio: ["pipe", "ignore", "pipe"] });
    // The message can be an agent's own text: it goes to git on standard input, never on the command line.
    execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-F", "-"], { env: ENV, input: message, stdio: ["pipe", "ignore", "pipe"] });
    git(work, "push", "-q", "origin", branch);
    const sha = git(work, "rev-parse", "HEAD");
    rmSync(work, { recursive: true, force: true });
    for (const pull of repo.pulls) if (pull.head === branch && pull.state === "open") pull.headSha = sha;
    return sha;
  }

  /** `tree` starts the repository at a commit of a real one on this disk (its history comes along); otherwise `files` are its first commit. */
  function addRepo(owner: string, name: string, id: number, isPrivate: boolean, files: Record<string, string>, tree?: { repo: string; commit: string }): FakeRepo {
    const dir = path.join(root, `${name}.git`);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir], { env: ENV });
    const repo: FakeRepo = { owner, name, id, isPrivate, dir, pulls: [], checks: new Map() };
    repos.set(`${owner}/${name}`, repo);
    if (tree) {
      // The commit can come from a recording file: a full id and nothing else, after the mark that ends git's options.
      if (!COMMIT_ID.test(tree.commit)) throw new Error("addRepo: the tree's commit must be a full 40-digit id");
      git(dir, "fetch", "-q", "--end-of-options", tree.repo, tree.commit);
      git(dir, "update-ref", "refs/heads/main", tree.commit);
      return repo;
    }
    const work = mkdtempSync(path.join(root, "seed-"));
    execFileSync("git", ["init", "-q", "-b", "main", work], { env: ENV });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      writeFileSync(path.join(work, file), text);
    }
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "start");
    git(work, "push", "-q", dir, "main");
    rmSync(work, { recursive: true, force: true });
    return repo;
  }

  const head = (repo: FakeRepo, ref: string): string | null => {
    try {
      return git(repo.dir, "rev-parse", "--verify", "-q", `${ref}^{commit}`);
    } catch {
      return null;
    }
  };

  const repoJson = (r: FakeRepo) => ({ id: r.id, name: r.name, full_name: `${r.owner}/${r.name}`, owner: { login: r.owner }, private: r.isPrivate, visibility: r.isPrivate ? "private" : "public", default_branch: "main", archived: false, disabled: false });

  const ok = (body: unknown, status = 200): Answer => ({ status, body, headers: {} });
  const missing = (): Answer => ({ status: 404, body: { message: "Not Found" }, headers: {} });

  /** What GitHub will tell the app about; the driver delivers these as signed webhooks between the sweeps. */
  const hooks: Array<{ action: "opened" | "closed" | "synchronize"; repo: FakeRepo; pull: FakePull }> = [];
  const payloadOf = (h: (typeof hooks)[number]) => ({ action: h.action, pull_request: pullJson(h.repo, h.pull), repository: repoJson(h.repo) });
  const statuses = new Map<string, Array<Record<string, unknown>>>();
  const routes: Array<[string, RegExp, (repo: FakeRepo, m: RegExpExecArray, req: Request) => Answer]> = [
    ["GET", /^$/, (r) => ok(repoJson(r))],
    ["GET", /^\/git\/ref\/heads\/(.+)$/, (r, m) => {
      const sha = head(r, decodeURIComponent(m[1]!));
      return sha ? ok({ ref: `refs/heads/${decodeURIComponent(m[1]!)}`, object: { sha, type: "commit" } }) : missing();
    }],
    ["GET", /^\/git\/trees\/([^/]+)$/, (r, m) => {
      let sha = head(r, m[1]!);
      try {
        // The id may be a tree's own: a commit's tree is what the comparisons ask for.
        sha ??= git(r.dir, "rev-parse", "--verify", "-q", `${m[1]}^{tree}`);
      } catch {
        sha = null;
      }
      if (!sha) return missing();
      const tree = git(r.dir, "ls-tree", "-r", "-t", "-l", "--full-tree", sha).split("\n").filter(Boolean).map((line) => {
        const [meta, file] = line.split("\t");
        const [mode, type, oid, size] = meta!.split(/\s+/);
        return { path: file, mode, type, sha: oid, ...(size !== "-" && { size: Number(size) }) };
      });
      return ok({ sha, tree, truncated: false });
    }],
    ["GET", /^\/commits\/([0-9a-f]{40})\/check-runs$/, (r, m) => {
      const checks = ci(r, m[1]!);
      const running = faults.ciRunning?.() === true;
      return ok({ total_count: checks.length, check_runs: checks.map((c, i) => ({ id: i + 1, name: c.name, status: running ? "in_progress" : "completed", conclusion: running ? null : c.conclusion,head_sha: m[1], app: { id: 15368, slug: "github-actions" }, details_url: "https://github.com/acme/checks", output: { title: null, summary: null, annotations_count: 0 } })) });
    }],
    ["GET", /^\/commits\/([0-9a-f]{40})\/status$/, (_r, m) => {
      const all = statuses.get(m[1]!) ?? [];
      return ok({ state: "success", sha: m[1], total_count: all.length, statuses: all });
    }],
    ["POST", /^\/statuses\/([0-9a-f]{40})$/, (_r, m, req) => {
      const b = req.body as { state: string; context: string; description?: string };
      statuses.set(m[1]!, [{ ...b, id: ++statusId, creator: { login: APP_LOGIN, type: "Bot" } }, ...(statuses.get(m[1]!) ?? []).filter((s) => s.context !== b.context)]);
      return ok({ id: statusId, ...b }, 201);
    }],
    ["GET", /^\/branches\/main\/protection\/required_status_checks$/, () => ok({ strict: false, contexts: ["test"], checks: [{ context: "test", app_id: 15368 }] })],
    ["GET", /^\/rules\/branches\/main$/, () => ok([])],
    // The protection of a whole branch: only main has one, and it says the same as the required checks above.
    ["GET", /^\/branches\/([^/]+)\/protection$/, (r, m) => {
      const branch = decodeURIComponent(m[1]!);
      if (!head(r, `refs/heads/${branch}`)) return { status: 404, body: { message: "Branch not found" }, headers: {} };
      if (branch !== "main") return { status: 404, body: { message: "Branch not protected" }, headers: {} };
      return ok({ required_status_checks: { strict: false, contexts: ["test"], checks: [{ context: "test", app_id: 15368 }] }, enforce_admins: { enabled: false } });
    }],
    // GitHub's older word knows no "maintain" or "triage": they read as write and read. A stranger can read a public repository and nothing of a private one.
    ["GET", /^\/collaborators\/([^/]+)\/permission$/, (r, m) => {
      const login = decodeURIComponent(m[1]!);
      const role = login === r.owner ? "admin" : (r.collaborators?.[login] ?? (r.isPrivate ? "" : "read"));
      const permission = { admin: "admin", maintain: "write", write: "write", triage: "read", read: "read", "": "none" }[role];
      return ok({ permission, role_name: role, user: { login } });
    }],
    // Only an approval or a request for changes can be dismissed, and only with a message.
    ["PUT", /^\/pulls\/(\d+)\/reviews\/(\d+)\/dismissals$/, (r, m, req) => {
      const review = pullOf(r, m[1]!)?.reviews?.find((x) => x.id === Number(m[2]));
      if (!review) return missing();
      const message = (req.body as { message?: string } | undefined)?.message;
      if (!message || (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED")) return { status: 422, body: { message: "Validation Failed" }, headers: {} };
      review.state = "DISMISSED";
      return ok({ id: review.id, state: review.state });
    }],
    ["GET", /^\/git\/commits\/([0-9a-f]{40})$/, (r, m) => {
      if (!head(r, m[1]!)) return missing();
      const [tree, parents, message] = git(r.dir, "show", "-s", "--format=%T%x00%P%x00%B", m[1]!).split("\0");
      return ok({ sha: m[1], tree: { sha: tree }, parents: parents!.split(" ").filter(Boolean).map((sha) => ({ sha })), message, author: { name: "a", email: "a@example.test", date: "2027-01-01T00:00:00Z" }, committer: { name: "a", email: "a@example.test", date: "2027-01-01T00:00:00Z" } });
    }],
    ["GET", /^\/compare\/(.+)\.\.\.(.+)$/, (r, m) => {
      const [base, tip] = [head(r, decodeURIComponent(m[1]!)), head(r, decodeURIComponent(m[2]!))];
      if (!base || !tip) return missing();
      const merge = git(r.dir, "merge-base", base, tip);
      const commits = git(r.dir, "rev-list", "--reverse", `${base}..${tip}`).split("\n").filter(Boolean);
      const behind = Number(git(r.dir, "rev-list", "--count", `${tip}..${base}`));
      const files = git(r.dir, "diff", "--name-status", "--no-renames", `${merge}..${tip}`).split("\n").filter(Boolean).map((line) => ({ status: { A: "added", M: "modified", D: "removed" }[line[0] as "A"] ?? "modified", filename: line.split("\t")[1]!, changes: 1, patch: patchOf(r, `${merge}..${tip}`, line.split("\t")[1]!) }));
      return ok({ status: commits.length === 0 ? (behind ? "behind" : "identical") : behind ? "diverged" : "ahead", ahead_by: commits.length, behind_by: behind, total_commits: commits.length, merge_base_commit: { sha: merge }, base_commit: { sha: base }, commits: commits.map((sha) => ({ sha })), files });
    }],
    ["GET", /^\/git\/blobs\/([0-9a-f]{40})$/, (r, m) => {
      const bytes = execFileSync("git", ["-C", r.dir, "cat-file", "blob", m[1]!], { env: ENV, maxBuffer: 1 << 28 });
      return ok({ sha: m[1], size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    }],
    // The commit list, newest first. A merge the app asked for is written by its bot and signed by GitHub; anything else is a person's.
    ["GET", /^\/commits$/, (r, _m, req) => {
      const q = (req.query ?? {}) as { sha?: string; per_page?: number; page?: number };
      const per = Number(q.per_page ?? 30);
      const shas = git(r.dir, "rev-list", `--max-count=${per}`, `--skip=${(Number(q.page ?? 1) - 1) * per}`, String(q.sha ?? "main")).split("\n").filter(Boolean);
      return ok(shas.map((sha) => {
        const parents = git(r.dir, "show", "-s", "--format=%P", sha).split(" ").filter(Boolean);
        return { sha, parents: parents.map((p) => ({ sha: p })), ...loginsOf(sha), commit: { message: git(r.dir, "show", "-s", "--format=%B", sha), verification: { verified: madeByApp.has(sha) } } };
      }));
    }],
    ["GET", /^\/commits\/([0-9a-f]{40})$/, (r, m) => {
      if (!head(r, m[1]!)) return missing();
      const parents = git(r.dir, "show", "-s", "--format=%P", m[1]!).split(" ").filter(Boolean);
      // As GitHub lists a merge: against its first parent only (`diff-tree -m` lists every parent's side, whatever else it is given).
      const diff = parents[0] ? [parents[0], m[1]!] : ["--root", "--no-commit-id", m[1]!];
      const files = git(r.dir, "diff-tree", "--name-only", "-r", ...diff).split("\n").filter(Boolean).map((filename) => ({ filename, status: "modified" }));
      return ok({ sha: m[1], parents: parents.map((sha) => ({ sha })), author: { login: APP_LOGIN }, committer: { login: APP_LOGIN }, commit: { verification: { verified: false, reason: "unsigned" } }, files });
    }],
    ["PUT", /^\/pulls\/(\d+)\/merge$/, (r, m, req) => {
      const p = pullOf(r, m[1]!);
      const b = req.body as { sha?: string };
      if (!p || p.state !== "open") return { status: 405, body: { message: "Pull Request is not mergeable" }, headers: {} };
      if (b.sha !== undefined && b.sha !== head(r, p.head)) return { status: 409, body: { message: "Head branch was modified. Review and try the merge again." }, headers: {} };
      // The default branch requires the `test` check: GitHub itself refuses a red one.
      if (faults.ciRunning?.() === true || ci(r, head(r, p.head)!).some((c) => c.conclusion !== "success")) return { status: 405, body: { message: 'Required status check "test" is failing.' }, headers: {} };
      const tip = head(r, p.base)!;
      const tree = git(r.dir, "merge-tree", "--write-tree", tip, head(r, p.head)!).split("\n")[0]!;
      const sha = git(r.dir, "commit-tree", tree, "-p", tip, "-m", p.title);
      git(r.dir, "update-ref", `refs/heads/${p.base}`, sha, tip);
      Object.assign(p, { state: "closed", merged: true, mergeSha: sha, mergedAt: new Date().toISOString() });
      hooks.push({ action: "closed", repo: r, pull: p });
      return ok({ merged: true, sha, message: "Pull Request successfully merged" });
    }],
    ["PATCH", /^\/pulls\/(\d+)$/, (r, m, req) => {
      const p = pullOf(r, m[1]!);
      if (!p) return missing();
      Object.assign(p, req.body as object);
      return ok(pullJson(r, p));
    }],
    // The cleanup after a merge removes the item's branch.
    ["DELETE", /^\/git\/refs\/heads\/(.+)$/, (r, m) => {
      const branch = decodeURIComponent(m[1]!);
      if (!head(r, branch)) return missing();
      git(r.dir, "update-ref", "-d", `refs/heads/${branch}`);
      // As GitHub does: an open pull request whose head branch is deleted is closed.
      for (const p of r.pulls.filter((p) => p.head === branch && p.state === "open")) {
        p.state = "closed";
        hooks.push({ action: "closed", repo: r, pull: p });
      }
      return { status: 204, body: undefined, headers: {} };
    }],
    ["POST", /^\/merges$/, (r, _m, req) => {
      const b = req.body as { base: string; head: string; commit_message?: string };
      const [base, tip] = [head(r, b.base), head(r, b.head)];
      if (!base || !tip) return missing();
      if (git(r.dir, "merge-base", base, tip) === tip) return { status: 204, body: undefined, headers: {} };
      let tree: string;
      try {
        tree = git(r.dir, "merge-tree", "--write-tree", base, tip).split("\n")[0]!;
      } catch {
        return { status: 409, body: { message: "Merge conflict" }, headers: {} };
      }
      const sha = git(r.dir, "commit-tree", tree, "-p", base, "-p", tip, "-m", b.commit_message ?? "merge");
      git(r.dir, "update-ref", `refs/heads/${b.base}`, sha, base);
      madeByApp.add(sha);
      return ok({ sha, parents: [{ sha: base }, { sha: tip }] }, 201);
    }],
    ["GET", /^\/pulls$/, (r, _m, req) => {
      const q = req.query ?? {};
      const wanted = typeof q.head === "string" ? q.head.split(":")[1] : undefined;
      const state = (q.state as string | undefined) ?? "open";
      return ok(r.pulls.filter((p) => (wanted === undefined || p.head === wanted) && (q.base === undefined || p.base === q.base) && (state === "all" || p.state === state)).map((p) => pullJson(r, p)));
    }],
    ["POST", /^\/pulls$/, (r, _m, req) => {
      const b = req.body as { title: string; body?: string; head: string; base: string; draft?: boolean };
      // As GitHub does for a branch that was never pushed.
      if (!head(r, b.head.includes(":") ? b.head.split(":")[1]! : b.head)) return ok({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] }, 422);
      return ok(pullJson(r, open(r, b)), 201);
    }],
    ["GET", /^\/pulls\/(\d+)$/, (r, m) => {
      const p = pullOf(r, m[1]!);
      if (!p) return missing();
      const read = (reads.get(p.number) ?? 0) + 1;
      reads.set(p.number, read);
      return ok(read <= (faults.unknownReads ?? 0) ? { ...pullJson(r, p), mergeable: null, mergeable_state: "unknown" } : pullJson(r, p));
    }],
    // Oldest first, as GitHub lists them. One page is all the rehearsal ever has.
    // A review round reads named files at the head it reviews.
    ["GET", /^\/contents\/(.+)$/, (r, m, req) => {
      const at = `${String(req.query?.ref ?? "main")}:${decodeURIComponent(m[1]!)}`;
      try {
        if (git(r.dir, "cat-file", "-t", at) !== "blob") return ok([]);
        return ok({ type: "file", encoding: "base64", content: execFileSync("git", ["-C", r.dir, "cat-file", "blob", at], { env: ENV, maxBuffer: 1 << 28 }).toString("base64") });
      } catch {
        return missing();
      }
    }],
    ["GET", /^\/pulls\/(\d+)\/commits$/, (r, m, req) => {
      const p = pullOf(r, m[1]!);
      if (!p) return missing();
      if (Number(req.query?.page ?? 1) > 1) return ok([]);
      const log = git(r.dir, "log", "--reverse", "-z", "--format=%H%n%B", `${p.base}..${p.headSha}`);
      // Real GitHub names an author and a committer on every entry (null only for an address it knows no account for), and the product refuses a list without them.
      return ok(log.split("\0").filter(Boolean).map((entry) => ({ sha: entry.slice(0, 40), ...loginsOf(entry.slice(0, 40)), commit: { message: entry.slice(41).trimEnd() } })));
    }],
    ["GET", /^\/pulls\/(\d+)\/files$/, (r, m) => {
      const p = pullOf(r, m[1]!);
      return p ? ok(changed(r, p).map((f) => ({ filename: f.path, status: f.status, changes: 1, patch: patchOf(r, `${p.base}...${p.headSha}`, f.path) }))) : missing();
    }],
  ];

  /** What CI says about a commit: one job, green unless the scenario turned this commit red. */
  const ci = (r: FakeRepo, sha: string) => r.checks.get(sha) ?? (r.checks.set(sha, [{ name: "test", conclusion: redLeft-- > 0 ? "failure" : "success" }]), r.checks.get(sha)!);
  const pullOf = (r: FakeRepo, n: string) => r.pulls.find((p) => p.number === Number(n));
  function open(r: FakeRepo, b: { title: string; body?: string; head: string; base: string; draft?: boolean }): FakePull {
    const branch = b.head.includes(":") ? b.head.split(":")[1]! : b.head;
    const pull: FakePull = { number: ++nextPull, title: b.title, body: b.body ?? "", head: branch, base: b.base, headSha: head(r, branch)!, state: "open", merged: false, draft: b.draft === true, labels: [], createdAt: new Date().toISOString() };
    r.pulls.push(pull);
    hooks.push({ action: "opened", repo: r, pull });
    return pull;
  }
  /** The hunks of one file, as GitHub's `patch` field shows them. */
  const patchOf = (r: FakeRepo, range: string, file: string) => git(r.dir, "diff", "--no-renames", range, "--", file).replace(/^[\s\S]*?(?=^@@)/m, "");
  function changed(r: FakeRepo, p: FakePull): Array<{ path: string; status: string }> {
    const words: Record<string, string> = { A: "added", M: "modified", D: "removed" };
    return git(r.dir, "diff", "--name-status", "--no-renames", `${p.base}...${p.headSha}`).split("\n").filter(Boolean).map((line) => {
      const [letter, file] = line.split("\t");
      return { path: file!, status: words[letter!] ?? "modified" };
    });
  }
  function pullJson(r: FakeRepo, p: FakePull) {
    // An open pull request's head is wherever its branch is now.
    if (p.state === "open") p.headSha = head(r, p.head)!;
    const side = (ref: string, sha: string) => ({ ref, sha, repo: repoJson(r), label: `${r.owner}:${ref}` });
    return { created_at: p.createdAt, updated_at: p.mergedAt ?? p.createdAt, merged_at: p.mergedAt ?? null, closed_at: p.mergedAt ?? null, author_association: "NONE", number: p.number, node_id: `PR_${r.name}_${p.number}`, title: p.title, body: p.body, state: p.state, draft: p.draft, merged: p.merged, merge_commit_sha: p.mergeSha ?? null, mergeable: true, mergeable_state: "clean", changed_files: changed(r, p).length, commits: Number(git(r.dir, "rev-list", "--count", `${p.base}..${p.headSha}`)), head: side(p.head, p.headSha), base: side(p.base, head(r, p.base)!), html_url: `https://github.com/${r.owner}/${r.name}/pull/${p.number}`, url: `https://github.com/${r.owner}/${r.name}/pull/${p.number}`, user: { login: APP_LOGIN, type: "Bot" }, labels: p.labels.map((name) => ({ name })), auto_merge: null };
  }

  /** The GraphQL documents the product sends, by operation name. */
  const graphql: Record<string, (r: FakeRepo, v: Record<string, unknown>) => unknown> = {
    RunBranchCommits: (r, v) => {
      const short = (ref: unknown) => String(ref).replace(/^refs\/heads\//, "");
      const list = git(r.dir, "rev-list", `${short(v.base)}..${short(v.head)}`).split("\n").filter(Boolean);
      const nodes = list.map((sha) => ({ changedFilesIfAvailable: git(r.dir, "diff-tree", "--no-commit-id", "--name-only", "-r", sha).split("\n").filter(Boolean).length, parents: { totalCount: git(r.dir, "rev-list", "--parents", "-n", "1", sha).split(" ").length - 1 } }));
      return { repository: { baseRef: { compare: { commits: { totalCount: nodes.length, nodes } } } } };
    },
    RunBranchState: (r, v) => {
      const short = (ref: unknown) => String(ref).replace(/^refs\/heads\//, "");
      const tip = head(r, short(v.head));
      const ahead = tip && head(r, short(v.base)) ? Number(git(r.dir, "rev-list", "--count", `${short(v.base)}..${tip}`)) : 0;
      return { repository: { defaultBranchRef: { name: "main", target: { oid: head(r, "main") } }, ref: tip ? { name: short(v.head), target: { oid: tip } } : null, baseRef: head(r, short(v.base)) ? { compare: { aheadBy: ahead } } : null } };
    },
  };

  async function request(req: Request): Promise<Answer> {
    if (req.path === "/graphql") {
      const body = req.body as { query: string; variables?: Record<string, unknown> };
      const name = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? "?";
      const v = body.variables ?? {};
      const target = repos.get(`${String(v.owner)}/${String(v.name)}`);
      // No merge queue on the host: the repository merges directly.
      if (target && body.query.includes("mergeQueue(")) return ok({ data: { repository: { mergeQueue: null } } });
      if (target && graphql[name]) return ok({ data: graphql[name]!(target, v) });
      // One pull request read by number for its state and its place in a merge queue (it has none).
      if (target && body.query.includes("pullRequest(number: $number)") && body.query.includes("mergeQueueEntry")) {
        const pull = target.pulls.find((p) => p.number === Number(v.number));
        const read = pull && { id: `PR_${target.name}_${pull.number}`, state: pull.merged ? "MERGED" : pull.state.toUpperCase(), merged: pull.merged, headRefOid: head(target, pull.head) ?? pull.headSha, autoMergeRequest: null, mergeQueueEntry: null };
        return ok({ data: { repository: { pullRequest: read ?? null } } });
      }
      if (name === "MarkReady") {
        const [, repoName, number] = /^PR_(.+)_(\d+)$/.exec(String(v.id)) ?? [];
        const pull = [...repos.values()].find((r) => r.name === repoName)?.pulls.find((p) => p.number === Number(number));
        if (pull) return (pull.draft = false), ok({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      unknown.push(`graphql ${name} ${JSON.stringify(v).slice(0, 200)}`);
      return ok({ errors: [{ message: "not faked" }] });
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(req.path);
    const repo = m ? repos.get(`${m[1]}/${m[2]}`) : undefined;
    if (repo) {
      for (const [method, pattern, answer] of routes) {
        const hit = method === req.method ? pattern.exec(m![3]!) : null;
        if (hit) return answer(repo, hit, req);
      }
    }
    unknown.push(`${req.method} ${req.path} ${JSON.stringify(req.query ?? {})} ${JSON.stringify(req.body ?? "").slice(0, 200)}`);
    return missing();
  }

  return { repos, hooks, payloadOf, unknown, addRepo, commit, head, git, open, request, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export type FakeGithub = ReturnType<typeof createFakeGithub>;
