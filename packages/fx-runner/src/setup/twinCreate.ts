/**
 * D#845 (private twin, made on the person's machine): the `twin_create` handler. It makes the private twin of a public repository with the PERSON'S OWN GitHub sign-in on this machine (the trusted `gh`), never with the
 * cloud's GitHub App, and copies the public default branch into it:
 *   gh_check -> clone -> create -> push
 * THREAT MODEL. The adversary is the public repository's contents and a hostile or mistaken cloud reply; at risk are the person's GitHub account (a repository made in the wrong place) and their token. So:
 *  - `gh` is the one the runner located and judged by the user-owned rule (`ghLaunchPlan`); a `gh` that is missing or fails it starts nothing (`gh_missing`, `gh_untrusted`). The account `gh` holds must be the one the signed job names (numeric
 *    id), else nothing is created (`owner_mismatch`); an organization owner needs an active membership (`no_org_permission`);
 *  - the copy is made BEFORE anything is created, anonymously over https into a scratch bare repository with no hooks and no checkout (the seed's own fetch), so a copy that cannot be made (`head_moved`, `too_large`, `clone_failed`) leaves
 *    no empty repository behind;
 *  - the repository is made by `gh repo create <owner>/<name> --private` and by nothing else. An existing name is `name_taken`; nothing is ever overwritten;
 *  - the token (`gh auth token`) is used for one `GET /user`, one membership read, the create, the id read and the push; it reaches `gh` and the push only through the environment of that one child (so the account that creates is the checked one), and is in no report, log line or error. Every failure is a closed code.
 *  - the new repository is NEVER deleted. A push that failed after the create says so (`repo_created: true` on the failed report) and the repository stays where it is, empty or part-filled, for the person to see.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { GITHUB_LOGIN_PATTERN, TWIN_SEED_MAX_PACK_BYTES, type MachineJobOf, type TwinCreateFailureCode } from "@fulcrumaxe/runner-protocol";
import type { MachineJobHandler } from "../daemon/machineJobs.js";
import { prepareWorkDir, type ClaudeLoginHost } from "../daemon/claudeLogin.js";
import type { Git } from "../daemon/git.js";
import { GH_TOKEN_ARGS, ghLaunchPlan } from "../daemon/ghLogin.js";
import { remoteBranchTip } from "../daemon/push.js";
import { withCredential } from "./setupPush.js";
import { LOCAL, storedBytes, targetOf } from "./twinSeed.js";

export const GH_CREATE_LIMIT_MS = 120_000;
const GH_CWD = "twin-create-cwd";
const TOKEN_SHAPE = /^[\x21-\x7e]{1,512}$/;
const FULL = /^[0-9a-f]{40}$/;
const API = "https://api.github.com";

export interface TwinCreateDeps {
  host: Pick<ClaudeLoginHost, "launch" | "locateGh" | "trustedGhStart" | "env"> | undefined;
  git: Git;
  fetchFn: typeof fetch;
  stateDir: string;
  uid?: number | undefined;
  /** The runner's own directory the per-job scratch repository is made in (absolute). */
  scratchRoot: string;
  after: (ms: number, fn: () => void) => () => void;
  /** Address of a repository; default GitHub over https. Replaceable only so a test can point at a loopback server. */
  remoteUrl?: (repo: { id: string; owner: string; name: string }) => string;
  fetchTimeoutMs?: number;
  maxPackBytes?: number;
}

class Stop extends Error {
  constructor(readonly step: "gh_check" | "clone" | "create" | "push", readonly code: TwinCreateFailureCode, readonly created = false) {
    super(code);
  }
}

type GhRun = { status: number | null; output: string };
type Step = "gh_check" | "clone" | "create" | "push";

/**
 * One run of the located, trusted `gh` with a fixed argument vector (no shell). Its output is kept only to classify it; it is never reported. `step` is the step the job is on NOW: a `gh` that stops being trusted between two
 * calls ends the job on that step (the reporter never lets a step go back). `token`, when given, is the one whose numeric id was checked: it is that one child's `GH_TOKEN` and nothing else's, so an account switch in `gh` during
 * the copy cannot change who acts (CWE-367). It is never in an argument vector, a report or a log line.
 */
async function runGh(deps: TwinCreateDeps, step: Step, gh: string, args: readonly string[], limitMs: number, token?: string): Promise<GhRun> {
  const host = deps.host;
  const plan = host === undefined ? undefined : ghLaunchPlan(host, gh, false);
  if (host === undefined || plan === undefined) throw new Stop(step, "gh_untrusted");
  let text = "";
  const child = host.launch({ file: gh, args: [...args], cwd: prepareWorkDir(path.join(deps.stateDir, GH_CWD), deps.uid), env: token === undefined ? plan.env : { ...plan.env, GH_TOKEN: token } });
  child.onOutput((chunk) => {
    if (text.length < 8192) text += chunk;
  });
  return await new Promise<GhRun>((resolve) => {
    const cancel = deps.after(limitMs, () => {
      child.kill();
      resolve({ status: null, output: "" });
    });
    child.onExit((status) => {
      cancel();
      resolve({ status, output: text });
    });
  });
}

async function githubJson(deps: TwinCreateDeps, token: string, pathName: string): Promise<{ status: number; body: unknown } | undefined> {
  const controller = new AbortController();
  const cancel = deps.after(15_000, () => controller.abort());
  try {
    const reply = await deps.fetchFn(`${API}${pathName}`, { method: "GET", redirect: "error", signal: controller.signal, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "fx-runner", "x-github-api-version": "2022-11-28" } });
    return { status: reply.status, body: reply.status === 200 ? await reply.json().catch(() => undefined) : undefined }; // fx-swallow-ok: an unreadable body is read as no answer below
  } catch {
    // fx-swallow-ok: a network failure is "nothing certain", and the caller reports a closed code
    return undefined;
  } finally {
    cancel();
  }
}

/** The closed code for a refused `gh repo create`, from its output. Only this function reads that text. */
export function createRefusal(output: string): TwinCreateFailureCode {
  if (/name already exists|already exists on/i.test(output)) return "name_taken";
  if (/must be a member|not have permission|not allowed|forbidden|HTTP 403|resource not accessible|only organization owners/i.test(output)) return "no_org_permission";
  return "create_failed";
}

/** The runner's own scratch root, made 0700 and refused when it is not a plain directory only we can change (as the twin sync's is). */
function ensureScratchRoot(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) throw new Error("scratch_root_insecure");
}

export function createTwinCreateHandler(deps: TwinCreateDeps): MachineJobHandler<"twin_create"> {
  return async ({ job, reporter, signal }) => {
    const { public: from, private: to, account } = job.args;
    const scratch = path.join(deps.scratchRoot, `twin-create-${randomBytes(8).toString("hex")}.git`);
    let at: Step = "gh_check";
    let created = false;
    try {
      // The schema already refuses a job that does not name the public repository as its home; the same fence at the point of use.
      if (job.setup_id !== undefined || from.gh_id !== job.repo_gh_id || !FULL.test(from.head_sha) || !GITHUB_LOGIN_PATTERN.test(account.login)) throw new Stop("gh_check", "create_failed");

      // 1. the machine's gh and the account it holds
      await reporter.report({ step: "gh_check", state: "started" });
      const gh = deps.host?.locateGh?.();
      if (gh === undefined) throw new Stop("gh_check", "gh_missing");
      if (ghLaunchPlan(deps.host!, gh, false) === undefined) throw new Stop("gh_check", "gh_untrusted");
      const tokenRun = await runGh(deps, "gh_check", gh, GH_TOKEN_ARGS, 30_000);
      const token = tokenRun.output.trim();
      if (tokenRun.status === 1) throw new Stop("gh_check", "not_signed_in");
      if (tokenRun.status !== 0 || !TOKEN_SHAPE.test(token)) throw new Stop("gh_check", "gh_failed");
      const me = await githubJson(deps, token, "/user");
      if (me === undefined) throw new Stop("gh_check", "gh_failed");
      if (me.status === 401) throw new Stop("gh_check", "not_signed_in");
      const who = me.body as { id?: unknown; login?: unknown } | undefined;
      if (me.status !== 200 || typeof who?.id !== "number" || typeof who.login !== "string") throw new Stop("gh_check", "gh_failed");
      if (who.id !== account.github_user_id) throw new Stop("gh_check", "owner_mismatch");
      if (to.owner.toLowerCase() !== who.login.toLowerCase()) {
        const member = await githubJson(deps, token, `/user/memberships/orgs/${encodeURIComponent(to.owner)}`);
        if (member === undefined) throw new Stop("gh_check", "gh_failed");
        const m = member.body as { state?: unknown } | undefined;
        if (member.status !== 200 || m?.state !== "active") throw new Stop("gh_check", "no_org_permission");
      }
      await reporter.report({ step: "gh_check", state: "ok" });

      // 2. the copy, before anything exists on the person's account
      at = "clone";
      await reporter.report({ step: "clone", state: "started" });
      const source = targetOf(deps, { id: String(from.gh_id), owner: from.owner, name: from.name });
      try {
        ensureScratchRoot(deps.scratchRoot);
      } catch {
        // fx-swallow-ok: replaced by one closed code; nothing exists on the person's account yet
        throw new Stop("clone", "clone_failed");
      }
      await deps.git.run("mirror_failed", ["init", "-q", "--bare", "--", scratch]);
      try {
        await withCredential(deps.git, undefined, source.target).run("mirror_failed", ["-C", scratch, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-gc", "--", source.url, `+refs/heads/${from.default_branch}:${LOCAL}`], [["transfer.unpackLimit", "1"]], deps.fetchTimeoutMs);
      } catch {
        // fx-swallow-ok: replaced by one closed code; git's own text can hold the address
        throw new Stop("clone", "clone_failed");
      }
      if (signal.aborted) return;
      const tip = (await deps.git.run("mirror_failed", ["-C", scratch, "rev-parse", "--verify", `${LOCAL}^{commit}`]).catch(() => "")).trim(); // fx-swallow-ok: no commit reads as a tip that is not the signed one
      if (tip !== from.head_sha) throw new Stop("clone", "head_moved");
      if ((await storedBytes(deps.git, scratch)) > Math.min(deps.maxPackBytes ?? TWIN_SEED_MAX_PACK_BYTES, TWIN_SEED_MAX_PACK_BYTES)) throw new Stop("clone", "too_large");
      await reporter.report({ step: "clone", state: "ok" });

      // 3. the repository, by the person's own gh
      at = "create";
      await reporter.report({ step: "create", state: "started" });
      if (reporter.closed || signal.aborted) return;
      const repoApi = ["api", `repos/${to.owner}/${to.name}`, "--jq", ".id"];
      const made = await runGh(deps, "create", gh, ["repo", "create", `${to.owner}/${to.name}`, "--private"], GH_CREATE_LIMIT_MS, token);
      if (made.status !== 0) {
        const code = made.status === null ? "create_failed" : createRefusal(made.output);
        if (code === "create_failed") {
          // A create that timed out or ended in words we do not know may still have made the repository: ask GitHub before reporting.
          const probe = await runGh(deps, "create", gh, repoApi, 30_000, token);
          if (probe.status === 0 && /^[1-9][0-9]{0,15}$/.test(probe.output.trim())) throw new Stop("create", code, true);
        }
        throw new Stop("create", code);
      }
      created = true;
      const idRun = await runGh(deps, "create", gh, repoApi, 30_000, token);
      const privateId = idRun.status === 0 && /^[1-9][0-9]{0,15}$/.test(idRun.output.trim()) ? Number(idRun.output.trim()) : undefined;
      await reporter.report({ step: "create", state: "ok", repo_created: true, ...(privateId !== undefined && Number.isSafeInteger(privateId) ? { private_gh_id: privateId } : {}) });

      // 4. the push; the repository stays whatever happens here
      at = "push";
      await reporter.report({ step: "push", state: "started", repo_created: true });
      const dest = targetOf(deps, { id: "0", owner: to.owner, name: to.name });
      const authed = withCredential(deps.git, token, dest.target);
      try {
        await authed.run("push_failed", ["-C", scratch, "push", "--porcelain", "--no-verify", "--no-follow-tags", "--no-recurse-submodules", "--", dest.url, `${LOCAL}:refs/heads/${from.default_branch}`]);
      } catch {
        // fx-swallow-ok: replaced by one closed code; git's own text can hold the address
        throw new Stop("push", "push_failed", true);
      }
      if ((await remoteBranchTip(authed, scratch, dest.url, from.default_branch).catch(() => undefined)) !== from.head_sha) throw new Stop("push", "push_failed", true); // fx-swallow-ok: an unreadable remote is not a landed push
      await reporter.report({ step: "push", state: "ok", repo_created: true, head_sha: from.head_sha });
      await reporter.report({ step: "done", state: "ok", repo_created: true });
    } catch (error) {
      // fx-swallow-ok: a job the cloud already ended has nobody to tell; any other failure is reported below as a closed code
      if (reporter.closed) return;
      const stop = error instanceof Stop ? error : new Stop(at, at === "push" ? "push_failed" : at === "clone" ? "clone_failed" : at === "create" ? "create_failed" : "gh_failed", created);
      await reporter.report({ step: stop.step, state: "failed", failure_code: stop.code, ...(stop.created || created ? { repo_created: true } : {}) });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
}

export type TwinCreateJob = MachineJobOf<"twin_create">;
