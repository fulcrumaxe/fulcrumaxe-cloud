import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Text } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient, type Claimed } from "../../src/daemon/client.js";
import { createJobHandler, type JobHandlerDeps } from "../../src/daemon/jobHandler.js";
import { createEventRelay, type Clock } from "../../src/daemon/lease.js";
import { createFileLedger } from "../../src/daemon/ledger.js";
import { recordSession } from "../../src/engines/claude/session.js";
import { FIXED_ENV, HOST_ENV_ALLOWLIST, LOGIN_SHELL_MARKERS, SUBSCRIPTION_TOKEN_VAR } from "../../src/job/cleanEnv.js";
import { roleToolsDigest } from "../../src/job/roleTools.js";
import { runJob, type RunJobDeps } from "../../src/job/runJob.js";
import { createWorkspaceStore } from "../../src/job/workspace.js";
import type { SandboxPort, StartDetachedOptions } from "../../src/sandbox/port.js";
import { generateRunnerKey } from "../../src/keys.js";
import { fakeGitPath } from "../helpers/fakeGitPath.js";
import { ledgerOptions } from "../helpers/ledgerOptions.js";
import { jobFor, KEYRING, signRaw, RIG_IDENTITY } from "../helpers/signedJob.js";
import { startStrictRunnerCloud, type StrictRunnerCloud } from "../helpers/strictRunnerCloud.js";

/** Bug 135 part 2: the researcher job has no checkout, starts only with the owner's opt-in, and gets a bare prompt and the clean environment. The CLI is a fake (see "Not run for real" in the PR). */
let cloud: StrictRunnerCloud;
let root: string;
let rigs = 0;
beforeEach(async () => {
  cloud = await startStrictRunnerCloud();
  root = mkdtempSync(path.join(tmpdir(), "fxr-researcher-"));
});
afterEach(async () => {
  await cloud.close();
  rmSync(root, { recursive: true, force: true });
});

const clock: Clock = { now: () => new Date(), sleep: (ms, signal) => new Promise<void>((resolve) => { if (signal.aborted) return resolve(); const t = setTimeout(resolve, Math.min(ms, 1)); signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true }); }) };

const PRIVATE = "PLANTED-private-memory-of-the-person";
function rig(over: { web?: boolean; engine?: "microvm" } = {}) {
  const key = generateRunnerKey();
  cloud.trust(key.publicJwk);
  const client = createRunnerClient({ origin: cloud.origin, key, now: () => new Date(), fetchFn: fetch });
  const starts: StartDetachedOptions[] = [];
  let created = 0;
  const port = {
    async createSandbox(opts: { sandboxName: string }) { created++; return { runId: "", sandboxName: opts.sandboxName }; },
    startDetached: (handle: unknown, opts: StartDetachedOptions) => {
      starts.push(opts);
      const event = { runId: opts.runId, role: opts.role, seq: 1, type: "result", ts: "2026-10-08T12:00:00.000Z", sessionId: "s1", agentOutput: { verdict: "done" } } as const;
      return { handle, hookFired: Promise.resolve(event) };
    },
    resume: () => { throw new Error("not used"); },
    async extendTimeout() {}, async stop() {}, async deleteSandbox() {}, async measure() { return []; }, async readCounters() { return undefined; }, async writeFiles() {}, async runCommand() { throw new Error("not used"); },
  } as unknown as SandboxPort;
  const run: Omit<RunJobDeps, "sandbox" | "ledger"> = { workspaces: createWorkspaceStore(path.join(root, "work")), credentials: { mode: "subscription" }, planSession: () => ({ kind: "fresh", branch: null }), defaultModel: "sonnet" };
  const mapAsked: string[] = [];
  const git = fakeGitPath({ prepare: async () => ({ base: "c".repeat(40) }), readGrants: () => [path.join(root, "mirror", "objects")] });
  git.repoMap = async (_job, sha) => { mapAsked.push(sha); return { version: "1", text: "src/PLANTED-map-path.ts" }; };
  const deps: JobHandlerDeps = {
    client, keyring: KEYRING, identity: RIG_IDENTITY, clock, run, sandbox: port, ledger: createFileLedger(path.join(root, `jobs-${++rigs}.json`), ledgerOptions()), git, events: createEventRelay(),
    recordSession: (id, workspace) => recordSession(path.join(root, "sessions.json"), id, workspace), heartbeatMs: 1e9, flushMs: 1e9, runJobFn: runJob,
    ...(over.web === undefined ? {} : { researcherWeb: () => over.web === true }),
    ...(over.engine === undefined ? {} : { engine: over.engine }),
  };
  return {
    starts, git, mapAsked, created: () => created, handle: createJobHandler(deps),
    async claim(job: ReturnType<typeof jobFor>): Promise<Claimed> {
      cloud.enqueue(signRaw(job) as never);
      const claimed = await client.claim();
      if (claimed.kind !== "claimed") throw new Error("expected a claim");
      return claimed;
    },
  };
}

const QUESTION = "What does the tar package's changelog say about the 7.0 release?\n";
const researcherJob = () => {
  const card = "You are the researcher.\n";
  return jobFor({
    role: "researcher",
    task: { kind: "advise", prompt: QUESTION, prompt_sha256: sha256Text(QUESTION) },
    role_card: { text: card, sha256: sha256Text(card) },
    role_tools_sha256: roleToolsDigest("researcher"),
    memory: { person: PRIVATE, fenced: PRIVATE },
    excludes: ["secrets/**"],
  });
};
const runEnded = (): Array<{ reason: string; detail?: string }> => cloud.seen.flatMap((s) => ((s.body as { events?: Array<{ type: string; reason: string; detail?: string }> } | undefined)?.events ?? []).filter((e) => e.type === "run_ended")) as never;

describe("the researcher job has no checkout (condition 1)", () => {
  it("runs in the empty private directory the store made: no git step, no repo map, no read grant, no .git, no file at all", async () => {
    const r = rig({ web: true });
    expect((await r.handle(await r.claim(researcherJob()))).status).toBe("completed");
    expect(r.git.calls).toEqual([]);
    expect(r.mapAsked).toEqual([]);
    expect(r.starts).toHaveLength(1);
    const start = r.starts[0]!;
    expect(start.extraReadPaths ?? []).toEqual([]);
    expect(path.dirname(start.workdir!)).toBe(path.join(root, "work"));
    expect(readdirSync(start.workdir!)).toEqual([]);
    expect(existsSync(path.join(start.workdir!, ".git"))).toBe(false);
    expect(statSync(start.workdir!).mode & 0o777).toBe(0o700);
    expect(start.checkArgv).toBeUndefined();
    expect(start.allowances).toBeUndefined();
  });

  it("the prompt holds the card and the question and none of the person's memory or excluded paths", async () => {
    const r = rig({ web: true });
    await r.handle(await r.claim(researcherJob()));
    const prompt = r.starts[0]!.prompt;
    expect(prompt).toContain("You are the researcher.");
    expect(prompt).toContain("What does the tar package's changelog say");
    for (const never of [PRIVATE, "MEMORY", "PLANTED-map-path", "REPOSITORY MAP", "secrets/**"]) expect(prompt, never).not.toContain(never);
  });

  it("the environment is the clean one: only the allowlisted names, whatever the host holds (credentialGrep and cleanEnv own the rest)", async () => {
    // Built from parts so no token-shaped literal sits in the source (the secret scanner reads it); every value still carries PLANTED, which the check below looks for.
    const planted = { GH_TOKEN: ["ghp", "PLANTED"].join("_"), GITHUB_TOKEN: ["ghp", "PLANTED2"].join("_"), ANTHROPIC_API_KEY: ["sk", "PLANTED"].join("-"), AWS_SECRET_ACCESS_KEY: "PLANTED", NPM_TOKEN: "PLANTED", DATABASE_URL: ["postgres:", "", "PLANTED"].join("/") };
    Object.assign(process.env, planted);
    try {
      const r = rig({ web: true });
      await r.handle(await r.claim(researcherJob()));
      const env = r.starts[0]!.env as Record<string, string>;
      const allowed = new Set([...HOST_ENV_ALLOWLIST, ...LOGIN_SHELL_MARKERS, SUBSCRIPTION_TOKEN_VAR, ...Object.keys(FIXED_ENV)]);
      expect(Object.keys(env).filter((name) => !allowed.has(name))).toEqual([]);
      expect(JSON.stringify(env)).not.toContain("PLANTED");
    } finally {
      for (const name of Object.keys(planted)) delete process.env[name];
    }
  });
});

describe("the opt-in (condition 4): a researcher job ends before anything starts unless the owner turned it on", () => {
  for (const [name, over] of [["no setting wired (default off)", {}], ["setting off", { web: false }], ["setting on but the engine is microvm", { web: true, engine: "microvm" as const }]] as const) {
    it(name, async () => {
      const r = rig(over);
      expect(await r.handle(await r.claim(researcherJob()))).toEqual({ status: "failed", reason: "researcher_web_off" });
      expect(r.created()).toBe(0);
      expect(r.starts).toEqual([]);
      expect(r.git.calls).toEqual([]);
      expect(existsSync(path.join(root, "work"))).toBe(false);
      expect(runEnded().map((e) => e.detail)).toEqual(["researcher_web_off"]);
    });
  }

  it("another role is not touched by the setting: an executor still takes its git steps with the setting off", async () => {
    const r = rig({ web: false });
    expect((await r.handle(await r.claim(jobFor()))).status).toBe("completed");
    expect(r.git.calls.some((c) => c.startsWith("prepare"))).toBe(true);
  });
});
