/** Record mode's own guards, on throwaway repositories: no agent, no model. */
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { absoluteEntries, cloneForStep, cloudLimits, continued, folderLockName, lockFolder,installPackages, knownSettings, pnpmCheck, protect, publicBase, recorder, recordNotes, refuseRecording, unfinished } from "./record";
import { closeDown } from "./closeDown";
import { loadRecording,promptHash, saveRecording, stepSum, type Recording, type Step } from "./recording";
import { createSandboxSdk, roleOf, type AgentCall } from "./sandbox";
import { buildSandboxEnv, createVercelSandboxPort, sandboxNameFor } from "../../../../packages/worker/test/support/rehearsalRunner.js";
import { RUNNER_ELIGIBLE_ROLES } from "../../../../packages/runner-protocol/src/job.js";
import { PANEL_ROLES } from "../../../../packages/pipeline/src/plan/panelRoles.js";

const root = mkdtempSync(path.join(os.tmpdir(), "fx-record-"));
afterAll(() => {
  protect(root, true);
  rmSync(root, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=person", "-c", "user.email=person@example.test", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } as unknown as NodeJS.ProcessEnv }).trim();

/** A repository with one commit on main. */
function source(name: string): { dir: string; head: string } {
  const dir = path.join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

describe("record mode", () => {
  it("takes a step's change without running anything the step put in the copy's own git folder", async () => {
    const { dir, head } = source("step");
    const copy = path.join(root, "copy");
    const clone = await cloneForStep(dir, copy, path.join(root, "own.git"), head);
    // The prompt's own commands work: the origin is a throwaway that holds the commit.
    git(copy, "fetch", "-q", "--depth", "1", "origin", head);
    git(copy, "push", "-q", "origin", "work:made-by-the-agent");
    // What a step can do: a new git folder whose settings name programs, and a repository inside the copy that does the same.
    const marker = path.join(root, "ran");
    const trap = (repo: string): void => {
      git(repo, "init", "-q");
      for (const key of ["core.fsmonitor", "filter.x.clean", "filter.x.process", "diff.x.textconv", "diff.external"]) git(repo, "config", key, `touch ${marker}; cat`);
      writeFileSync(path.join(repo, ".gitattributes"), "* filter=x diff=x\n");
    };
    rmSync(path.join(copy, ".git"), { recursive: true });
    trap(copy);
    mkdirSync(path.join(copy, "inner"));
    trap(path.join(copy, "inner"));
    git(path.join(copy, "inner"), "-c", "core.fsmonitor=false", "-c", "filter.x.clean=cat", "-c", "filter.x.process=", "commit", "-q", "--allow-empty", "-m", "inner");
    rmSync(marker, { force: true });
    writeFileSync(path.join(copy, "a.txt"), "changed\n");
    const change = await clone.change("made-by-the-agent");
    expect(change.patch).toContain("+changed");
    expect(change.patch).not.toContain("throwaway-origin");
    expect(change.nested).toEqual(["inner"]);
    expect(existsSync(marker), "a program the copy's settings name ran").toBe(false);
  });

  it("takes what was pushed, with its commit messages in order, and nothing of an unpushed run", async () => {
    const { dir, head } = source("pushed");
    const copy = path.join(root, "pushed-copy");
    const clone = await cloneForStep(dir, copy, path.join(root, "pushed-own.git"), head);
    for (const [file, message] of [["b.txt", "first of two"], ["c.txt", "second\n\nOutside the Spec's list: c.txt: the test needs it"]] as const) {
      writeFileSync(path.join(copy, file), `${file}\n`);
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", message);
    }
    writeFileSync(path.join(copy, "left.txt"), "left\n");
    const before = await clone.change("fx/work");
    expect(before.commits).toEqual([]);
    expect(before.patch).toContain("b/left.txt");
    git(copy, "push", "-q", "origin", "work:fx/work");
    const after = await clone.change("fx/work");
    expect(after.commits).toEqual(["first of two", "second\n\nOutside the Spec's list: c.txt: the test needs it"]);
    expect(after.patch).toContain("b/c.txt");
    expect(after.patch).not.toContain("left.txt");
    expect(after.unpushed).toBe(true);
    // A list of other object stores would reach into any repository on this computer.
    writeFileSync(path.join(copy, ".git", "throwaway-origin.git", "objects", "info", "alternates"), `${path.join(dir, ".git", "objects")}\n`);
    await expect(clone.change("fx/work")).rejects.toThrow("other object stores");
  });

  it("installs without holding up the process: a version check running beside it still reads its answer", async () => {
    const { dir, head } = source("installing");
    const bin = mkdtempSync(path.join(root, "bin-"));
    // An install that takes three seconds, and a claude that answers its version after half a second, against a limit of a second and a half.
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nsleep 3\n", { mode: 0o700 });
    writeFileSync(path.join(bin, "stand-in"),'#!/bin/sh\nif [ "$1" = --version ]; then sleep 0.5; echo "2.1.295 (Claude Code)"; fi\n', { mode: 0o700 });
    const copy = path.join(root, "installing-copy");
    git(root, "clone", "-q", dir, copy);
    const pin = (await import(/* @vite-ignore */ fileURLToPath(new URL("../../../../packages/fx-runner/src/engines/claude/pin.ts", import.meta.url)))) as {
      inspectBinary(opts: object, env: Record<string, string>): Promise<{ version?: string }>;
    };
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const launch = { root: path.join(root, "launch"), home: os.homedir(), processCwd: () => process.cwd(), uid: process.getuid!() };
    const checked = pin.inspectBinary({ storedPath: path.join(bin, "stand-in"),cacheDir: path.join(root, "cache"), spawn, launch, timeoutMs: 1_500 }, { PATH: process.env.PATH! });
    await new Promise((done) => setTimeout(done, 100));
    await installPackages(dir, head, copy);
    vi.unstubAllEnvs();
    expect((await checked).version).toBe("2.1.295");
  });

  it("makes a step again under the same name after a stop in any of its phases", async () => {
    const { dir, head } = source("stopped");
    const bin = mkdtempSync(path.join(root, "bin-"));
    // The install leaves what a real one does: a folder of packages.
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nmkdir -p node_modules && touch node_modules/installed\n", { mode: 0o700 });
    const copy = path.join(root, "stopped-copy");
    const own = path.join(root, "stopped-own.git");
    const put = (file: string): void => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "left\n");
    };
    const left: Record<string, string[]> = {
      emptying: [path.join(`${copy}.tree`, "a.txt"), `${copy}.tar`],
      install: [path.join(`${copy}.tree`, "a.txt"), path.join(copy, "node_modules", "half")],
      "putting back": [path.join(`${copy}.tree`, "node_modules", "installed"), path.join(copy, "a.txt")],
      agent: [path.join(copy, ".git", "index.lock"), path.join(own, "HEAD")],
      "reading the change": [path.join(own, "index.lock"), path.join(own, "unswitched.index")],
    };
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    for (const [phase, files] of Object.entries(left)) {
      for (const file of files) put(file);
      const clone = await cloneForStep(dir, copy, own, head);
      await installPackages(dir, head, copy);
      expect((await clone.change()).patch, phase).toBe("");
      expect([existsSync(`${copy}.tree`), existsSync(`${copy}.tar`), existsSync(path.join(copy, "node_modules", "installed"))], phase).toEqual([false, false, true]);
    }
    vi.unstubAllEnvs();
  });

  it("takes nothing from a copy whose git folder holds a link, such as one to another repository's packs", async () => {
    const { dir, head } = source("linked");
    const other = source("other-repository").dir;
    writeFileSync(path.join(other, "private.txt"), "private text\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "private");
    git(other, "gc", "-q");
    const copy = path.join(root, "linked-copy");
    const clone = await cloneForStep(dir, copy, path.join(root, "linked-own.git"), head);
    const pack = path.join(copy, ".git", "throwaway-origin.git", "objects", "pack");
    rmSync(pack, { recursive: true, force: true });
    symlinkSync(path.join(other, ".git", "objects", "pack"), pack);
    // The branch names the other repository's commit, which only the link makes readable.
    mkdirSync(path.join(copy, ".git", "throwaway-origin.git", "refs", "heads", "fx"), { recursive: true });
    writeFileSync(path.join(copy, ".git", "throwaway-origin.git", "refs", "heads", "fx", "work"), `${git(other, "rev-parse", "HEAD")}\n`);
    await expect(clone.change("fx/work")).rejects.toThrow("left a link");
  });

  it("installs two copies at the same time", async () => {
    const { dir, head } = source("twice");
    const bin = mkdtempSync(path.join(root, "bin-"));
    const marks = path.join(root, "twice-marks");
    writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\necho start >> ${marks}\nsleep 1\necho end >> ${marks}\nmkdir -p node_modules && touch node_modules/installed\n`, { mode: 0o700 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const copies = ["one", "two"].map((name) => path.join(root, `twice-${name}`));
    await Promise.all(copies.map(async (copy) => (await cloneForStep(dir, copy, `${copy}.git`, head), installPackages(dir, head, copy))));
    vi.unstubAllEnvs();
    expect(readFileSync(marks, "utf8").split("\n").slice(0, 2)).toEqual(["start", "start"]);
    expect(copies.map((copy) => existsSync(path.join(copy, "node_modules", "installed")) && existsSync(path.join(copy, "a.txt")))).toEqual([true, true]);
  });

  it("reads a running agent's output while it installs", async () => {
    const { dir, head } = source("beside");
    const bin = mkdtempSync(path.join(root, "bin-"));
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nsleep 2\n", { mode: 0o700 });
    const copy = path.join(root, "beside-copy");
    await cloneForStep(dir, copy, `${copy}.git`, head);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const agent = spawn("sh", ["-c", "while true; do echo line; sleep 0.1; done"], { stdio: ["ignore", "pipe", "ignore"] });
    let lines = 0;
    agent.stdout.on("data", (data) => (lines += String(data).split("\n").length - 1));
    await installPackages(dir, head, copy);
    const during = lines;
    agent.kill("SIGKILL");
    vi.unstubAllEnvs();
    expect(during).toBeGreaterThan(5);
  });

  it("runs an install in a group of its own, through the starter it is given, so that a stop ends pnpm and everything it started", async () => {
    const { dir, head } = source("halted");
    const bin = mkdtempSync(path.join(root, "bin-"));
    const pids = path.join(root, "halted-pids");
    writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\nsleep 60 &\necho $$ $! > ${pids}\nwait\n`, { mode: 0o700 });
    const copy = path.join(root, "halted-copy");
    await cloneForStep(dir, copy, `${copy}.git`, head);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    // As the runner's starter does: every group it starts is on the list a stop signal and the watch end.
    const groups: number[] = [];
    const tracked = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
      const child = spawn(command, args, options!);
      if (options?.detached) groups.push(child.pid!);
      return child;
    }) as typeof spawn;
    const installing = installPackages(dir, head, copy, [], tracked);
    const failed = expect(installing).rejects.toThrow("SIGKILL");
    while (!existsSync(pids) || !readFileSync(pids, "utf8").includes("\n")) await new Promise((done) => setTimeout(done, 20));
    const [pnpm, child] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    process.kill(-groups.at(-1)!, "SIGKILL");
    await failed;
    vi.unstubAllEnvs();
    const alive = (pid: number): boolean => existsSync(`/proc/${pid}/stat`) && !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.startsWith("Z");
    await vi.waitFor(() => expect([alive(pnpm!), alive(child!)]).toEqual([false, false]));
  });

  it("keeps only the known fields of a settings file, drops relative path entries, and refuses commit messages that are not texts", () => {
    const raw = { note: "do not keep", roles: [{ role: "executor", mode: "always", model: "m", token: "do not keep" }], routing: [{ role: "executor", size: "Small", model: { deep: 1 } }] };
    expect(knownSettings(raw)).toEqual({ roles: [{ role: "executor", mode: "always", model: "m" }], routing: [{ role: "executor", size: "Small" }] });
    expect(absoluteEntries(["./node_modules/.bin", "/usr/bin", "", "bin", "/bin"].join(path.delimiter))).toBe(["/usr/bin", "/bin"].join(path.delimiter));
    const file = path.join(root, "edited.json");
    for (const commits of ["one message", [1], [null]]) {
      writeFileSync(file, JSON.stringify({ item: { title: "t", body: "b" }, steps: [{ commits }] }));
      expect(() => loadRecording(file)).toThrow("not a list of texts");
    }
  });

  it("ends the agents for a stop file of this run, not for one an earlier run left behind", async () => {
    const stop = path.join(root, "stop-file");
    writeFileSync(stop, "SIGINT");
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(stop, yesterday, yesterday);
    const [worker, agent] = [0, 1].map(() => spawn("sleep", ["60"], { detached: true, stdio: "ignore" }));
    const ended = new Promise((done) => agent!.on("close", done));
    const script = fileURLToPath(new URL("../../../../packages/fx-runner/test/support/agentWatch.mjs", import.meta.url));
    const watch = spawn(process.execPath, [script, JSON.stringify({ worker: worker!.pid, above: [process.pid], stops: [stop] })], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    watch.stdin!.write(`+${agent!.pid}\n`);
    await new Promise((done) => setTimeout(done, 1_000));
    expect([agent!.exitCode, agent!.signalCode, watch.exitCode]).toEqual([null, null, null]);
    writeFileSync(stop, "SIGINT");
    await ended;
    expect(agent!.signalCode).toBe("SIGKILL");
  });

  it("switches pnpm's check off in a copy without losing the step's own edit of the file, and without the line reaching a commit", async () => {
    const { dir } = source("workspace");
    const mine = "packages:\n  - apps/*\n";
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), mine);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a workspace");
    const head = git(dir, "rev-parse", "HEAD");
    const copy = path.join(root, "workspace-copy");
    const file = path.join(copy, "pnpm-workspace.yaml");
    const clone = await cloneForStep(dir, copy, path.join(root, "workspace-own.git"), head);
    pnpmCheck(copy, true);
    expect(readFileSync(file, "utf8")).toContain("verifyDepsBeforeRun: false");
    // The runner refuses a copy whose git settings name a program.
    expect(git(copy, "config", "--local", "--list")).not.toContain("filter.");
    // The step adds to the end of the file, after the switch, and commits everything as a builder does.
    appendFileSync(file, "catalog: {}\n");
    git(copy, "add", "-A");
    git(copy, "commit", "-q", "-m", "a catalog");
    git(copy, "push", "-q", "origin", "work:fx/work");
    pnpmCheck(copy, false);
    expect(readFileSync(file, "utf8")).toBe(`${mine}catalog: {}\n`);
    const change = await clone.change("fx/work");
    expect(change.patch).toContain("+catalog: {}");
    expect(change.patch).not.toContain("verifyDepsBeforeRun");
    expect(change.unpushed).toBe(false);
  });

  it("refuses with CI, with a key in the shell, and with a folder inside a git repository", () => {
    const outside = path.join(root, "state");
    expect(refuseRecording({}, outside)).toBeUndefined();
    expect(refuseRecording({ CI: "true" }, outside)).toContain("CI is set");
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) expect(refuseRecording({ [name]: "" }, outside)).toContain(`${name} is set`);
    const inside = source("inside").dir;
    expect(refuseRecording({}, path.join(inside, "deeper", "state"))).toContain("inside a git repository");
    symlinkSync(inside, path.join(root, "link"));
    expect(refuseRecording({}, path.join(root, "link", "state"))).toContain("inside a git repository");
  });

  // A real sandbox streams the agent's messages, and the app ends a run that is silent for a quarter of an hour. A recorded step answers once, at its end.
  it.each([["working", true], ["silent", false]] as const)("keeps the app waiting for a recorded step only while its agent is %s", async (_name, working) => {
    // The port's own waits on a command use real time (an abort signal), so real time has to pass for it to read what was streamed; the limits use the faked timers.
    const real = setTimeout;
    const pass = (): Promise<unknown> => new Promise((done) => real(done, 100));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let call: AgentCall | undefined;
      let answer!: (text: string) => void;
      const sdk = createSandboxSdk({ agent: (c) => ((call = c), new Promise<string>((done) => (answer = done))), publish: async () => "", checkoutHead: () => "0".repeat(40) }, []);
      const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk, reader: { probeMs: 5, pauseMs: 1 } });
      const sandboxName = sandboxNameFor({ role: "executor", runId: "r1", accountId: "00000000-0000-4000-8000-000000000001", repoId: "00000000-0000-4000-8000-000000000002", pr: 1 });
      // The port wants a key to inject for the model's host; nothing is sent anywhere.
      const policy = [{ host: "api.anthropic.com", purpose: "model" as const, authHeader: "x-api-key", authValue: "none" }];
      const handle = await port.createSandbox({ sandboxName, retention: { persistent: false }, timeoutMs: 7_200_000, networkPolicy: policy });
      const run = await port.startDetached(handle, { runId: "r1", role: "executor", roleCard: "card", prompt: "go", model: "sonnet-5", capUsd: 5, networkPolicy: policy, env: buildSandboxEnv("executor"), onEvent: () => undefined });
      let ended = "still running";
      void run.hookFired.then(() => (ended = "answered"), (error: Error) => (ended = `given up: ${error.message}`));
      await pass();
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        if (working) call!.alive?.();
        await pass();
        await vi.advanceTimersByTimeAsync(10);
        await pass();
      }
      answer("done");
      for (let i = 0; i < 20 && ended === "still running"; i++) {
        await vi.advanceTimersByTimeAsync(10);
        await pass();
      }
      expect(ended).toMatch(working ? /^answered$/ : /^given up: .*silence/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a cut-off step from the change it had made, says so, and passes on that its agent is at work", async () => {
    const { dir, head } = source("carried");
    const state = path.join(root, "carried-state");
    const seen: Array<{ prompt: string; file: string | null }> = [];
    let beats = 0;
    // The first attempt writes a new file and hits its limit; the second reads what it finds.
    const record = (file: string, attempt: "cut off" | "again", carried?: readonly Step[]) => {
      const recording: Recording = { item: { title: "t", body: "b" }, steps: [] };
      const start = async () => async (step: { prompt: string; copy: string; alive?: () => void }) => {
        const made = path.join(step.copy, "made.txt");
        seen.push({ prompt: step.prompt, file: existsSync(made) ? readFileSync(made, "utf8") : null });
        if (attempt === "cut off") writeFileSync(made, "the code\n");
        step.alive?.();
        return { exit: attempt === "cut off" ? ("limit" as const) : ("answer" as const), result: { result: "ok" }, usage: {}, turns: 1, cli: "none" };
      };
      const run = recorder({ recording, file, root: state, source: dir, standIn: true, carried, start, say: () => undefined });
      return run({ role: "executor", round: 1, prompt: "build it", argv: ["--model", "m"], checkout: head, repo: dir, alive: () => void beats++ });
    };
    const first = path.join(root, "carried-first.json");
    await record(first, "cut off");
    const left = unfinished(loadRecording(first));
    expect(left.map((s) => [s.role, s.exit])).toEqual([["executor", "limit"]]);
    const before = beats;

    const step = await record(path.join(root, "carried-second.json"), "again", left);
    expect(seen[1]!.file).toBe("the code\n");
    expect(seen[1]!.prompt).toMatch(/already in this working copy[\s\S]*\n\nbuild it$/);
    expect(beats).toBeGreaterThan(before);
    // The recording holds the product's own prompt and the whole change, so a replay and a later resume see an ordinary step.
    expect(step.patch).toContain("+the code");
    expect(step.promptHash).toBe(promptHash("build it"));
    expect(seen[0]!.prompt).toBe("build it");

    // A change that no longer fits stops the step before any agent is started.
    const spoiled = [{ ...left[0]!, patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-not there\n+x\n" }];
    await expect(record(path.join(root, "carried-third.json"), "again", spoiled)).rejects.toThrow("the change left by the cut-off step does not apply");
    expect(seen).toHaveLength(2);
  });

  it("continues a recording that stopped at its third step, running only that step and the later ones", async () => {
    const { dir, head } = source("resume");
    const state = path.join(root, "resume-state");
    const ran: string[] = [];
    // The third step stops as a signal or a power cut would: nothing comes back.
    const record = (file: string, stopAt?: string, saved?: Recording) => {
      const recording: Recording = { item: { title: "t", body: "b" }, base: head, steps: [] };
      const start = async () => async (step: { role: string }) => {
        if (step.role === stopAt) throw new Error("stopped");
        ran.push(step.role);
        return { exit: "answer" as const, result: { result: `${step.role} ok` }, usage: {}, turns: 1, cli: "none" };
      };
      const run = recorder({ recording, file, root: state, source: dir, standIn: true, saved: saved?.steps, start, say: () => undefined });
      const ask = (role: string, prompt = `${role} on 2026-12-31`) => run({ role, round: 1, prompt, argv: ["--model", "m"], checkout: head, repo: dir });
      return { recording, ask };
    };
    // Without a base in the saved file there are no packages to prepare.
    const first = record(path.join(root, "first.json"), "three");
    first.recording.base = undefined;
    await first.ask("one");
    await first.ask("two");
    await expect(first.ask("three")).rejects.toThrow("stopped");
    const kept = loadRecording(path.join(root, "first.json"));
    expect(kept.steps.map((s) => s.role)).toEqual(["one", "two"]);

    ran.length = 0;
    const saved = continued({ ...kept, base: head, notes: recordNotes(true), steps: [...kept.steps, { ...kept.steps[1]!, role: "four", exit: "limit" }] }, true);
    expect(saved.steps.map((s) => s.role)).toEqual(["one", "two"]);
    const second = record(path.join(root, "second.json"), undefined, saved);
    second.recording.base = undefined;
    // The same prompts on another day.
    for (const role of ["one", "two"]) await second.ask(role, `${role} on 2027-01-01`);
    await second.ask("three");
    await second.ask("four");
    expect(ran).toEqual(["three", "four"]);
    expect(loadRecording(path.join(root, "second.json")).steps.map((s) => s.role)).toEqual(["one", "two", "three", "four"]);

    const third = record(path.join(root, "third.json"), undefined, saved);
    third.recording.base = undefined;
    await expect(third.ask("one", "something else")).rejects.toThrow("the saved step one, round 1 no longer counts: its prompt differs");
    expect(ran).toEqual(["three", "four"]);
    expect(() => continued({ ...kept, base: head, notes: recordNotes(true) }, false)).toThrow("made by the stand-in");
  });

  it("keeps the item when a step fails on the recorder's side: saves, says how to continue, starts nothing more, and a continued run redoes that step alone", async () => {
    const { dir, head } = source("failed");
    const file = path.join(root, "failed.json");
    const said: string[] = [];
    const ran: string[] = [];
    const record = (to: string, failing?: string, saved?: Recording) => {
      const recording: Recording = { item: { title: "t", body: "b" }, steps: [] };
      const start = async () => async (step: { role: string }) => {
        ran.push(step.role);
        return { exit: step.role === failing ? ("error" as const) : ("answer" as const), result: { result: "ok" }, usage: {}, turns: 1, cli: "none", ...(step.role === failing ? { problem: "the version could not be read" } : {}) };
      };
      const run = recorder({ recording, file: to, root: path.join(root, "failed-state"), source: dir, standIn: true, saved: saved?.steps, start, say: (line) => said.push(line) });
      return (role: string) => run({ role, round: 1, prompt: role, argv: ["--model", "m"], checkout: head, repo: dir });
    };
    const first = record(file, "reviewer");
    await first("tester");
    expect((await first("reviewer")).exit).toBe("error");
    expect(said.at(-1)).toContain(`continue with FX_REHEARSAL_RESUME=${file}`);
    await expect(first("builder")).rejects.toThrow("nothing more is run");

    ran.length = 0;
    const saved = continued({ ...loadRecording(file), base: head, notes: recordNotes(true) }, true);
    const second = record(path.join(root, "failed-second.json"), undefined, saved);
    await second("tester");
    await second("reviewer");
    expect(ran).toEqual(["reviewer"]);
  });

  it("knows every role the product can start, each by its own name, and can give each its tools", async () => {
    const tools = (await import(/* @vite-ignore */ fileURLToPath(new URL("../../../../packages/fx-runner/src/job/roleTools.ts", import.meta.url)))) as { ROLE_TOOLS: Record<string, unknown> };
    // Every role the product can seat on a panel is one it can start, and one with a sandbox name the fake reads back exactly: also where one name holds another.
    for (const role of PANEL_ROLES) expect(RUNNER_ELIGIBLE_ROLES).toContain(role);
    const ids = { accountId: "11111111-1111-4111-8111-111111111111", repoId: "22222222-2222-4222-8222-222222222222", pr: 7 };
    for (const role of RUNNER_ELIGIBLE_ROLES) {
      expect(roleOf(sandboxNameFor({ role, runId: "33333333-3333-4333-8333-333333333333", ...ids })), role).toBe(role);
      expect(tools.ROLE_TOOLS[role], role).toBeDefined();
    }
    expect(roleOf(sandboxNameFor({ role: "tomorrows-reviewer", runId: "33333333-3333-4333-8333-333333333333" }))).toBe("unknown (tomorrows-reviewer)");
    expect(roleOf("another-tools-sandbox")).toBe("unknown");
  });

  // No agent is started, so none of the sandbox's own programs is needed: this is what the recorder changes in the launch the engine built.
  it("launches a step with the cloud's turn limit, a hook that says what the limits file holds once there is one, and this computer's browser", async () => {
    const load = async (file: string): Promise<unknown> => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../../packages/fx-runner/${file}`, import.meta.url)));
    const { stepLaunch } = (await load("test/support/claudeStep.ts")) as {
      stepLaunch(args: string[], options: object, step: object, files: { note: string; hook: string }, browsers?: string): { args: string[]; options: { env?: Record<string, string> } };
    };
    const [settings, note, hook] = ["settings.json", "note.json", "hook.sh"].map((name) => path.join(root, `warned-${name}`)) as [string, string, string];
    // As the engine writes it: read only, with every hook off.
    writeFileSync(settings, JSON.stringify({ disableAllHooks: true, permissions: {} }), { mode: 0o400 });
    // Standing in for the product's hook script: it prints the limits file it finds, and nothing without one.
    const script = "[ -r /fx/run-limits.json ] && read -r j < /fx/run-limits.json\nprintf '%s' \"$j\"\n";
    const { warning, turnLimit } = cloudLimits(["--max-turns", "5"], 300, script);
    const args = ["--model", "m", "--max-turns", "300", "--settings", settings];
    // The runner's mark is taken out: with it the repository skips its browser tests, which a cloud run does not.
    const launched = stepLaunch(args, { env: { PATH: "/bin", FX_RUNNER_JOB: "1" } }, { turnLimit, warning }, { note, hook }, "/browsers");
    expect(launched.args).toEqual(["--model", "m", "--max-turns", "5", "--settings", settings]);
    expect(launched.options.env).toEqual({ PATH: "/bin", PLAYWRIGHT_BROWSERS_PATH: "/browsers" });
    const written = JSON.parse(readFileSync(settings, "utf8")) as { disableAllHooks: boolean; permissions: object; hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    expect([written.disableAllHooks, written.permissions]).toEqual([false, {}]);
    const said = (): string => execFileSync("/bin/sh", ["-c", written.hooks.PostToolUse[0]!.hooks[0]!.command], { encoding: "utf8" });
    expect(said()).toBe("");
    expect(warning!.at).toBe(4);
    writeFileSync(note, warning!.limits(4));
    expect(JSON.parse(said())).toEqual({ model_calls_remaining: 1 });
    // A run with no hook of the product's keeps its settings.
    writeFileSync(settings, "{}");
    expect(stepLaunch(args, {}, { turnLimit: 7 }, { note, hook }).args).toContain("7");
    expect(readFileSync(settings, "utf8")).toBe("{}");
  });

  it("hands a step the files holding what the product cut out of its prompt, and names them where they are", async () => {
    const { dir, head } = source("cut");
    const state = path.join(root, "cut-state");
    const seen: Array<{ prompt: string; text: string; readable: boolean }> = [];
    const start = async () => async (step: { prompt: string; context?: string }) => {
      const file = /\S+findings\.md/.exec(step.prompt)![0];
      seen.push({ prompt: step.prompt, text: readFileSync(file, "utf8"), readable: step.context === path.dirname(file) });
      return { exit: "answer" as const, result: { result: `read ${file}` }, usage: {}, turns: 1, cli: "none" };
    };
    const recording: Recording = { item: { title: "t", body: "b" }, steps: [] };
    const run = recorder({ recording, file: path.join(root, "cut.json"), root: state, source: dir, standIn: true, start, say: () => undefined });
    const ask = { role: "executor", round: 2, prompt: "the rest: /fx/context/findings.md", argv: ["--model", "m"], checkout: head, repo: dir };
    const step = await run({ ...ask, context: new Map([["/fx/context/findings.md", "the second finding\n"]]) });
    expect(seen).toEqual([{ prompt: expect.stringMatching(/^the rest: \/\S+\/context\/executor-2\/findings\.md$/), text: "the second finding\n", readable: true }]);
    // What is saved reads as a cloud run's would, and a replay asks the product's own prompt.
    expect([step.promptHash, step.answer]).toEqual([promptHash(ask.prompt), "read /fx/context/findings.md"]);
    // A prompt that names a file the product did not write starts nothing.
    const without = recorder({ recording: { item: { title: "t", body: "b" }, steps: [] }, file: path.join(root, "cut-without.json"), root: path.join(root, "cut-without-state"), source: dir, standIn: true, start, say: () => undefined });
    await expect(without(ask)).rejects.toThrow("the product wrote no /fx/context/findings.md");
    expect(seen).toHaveLength(1);
  });

  it("keeps both results of a run that went on after its answer, and adds up their turns and tokens", async () => {
    const load = async (file: string): Promise<unknown> => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../../packages/fx-runner/${file}`, import.meta.url)));
    const { resultFigures } = (await load("test/support/claudeStep.ts")) as { resultFigures(log: string): { results: Record<string, unknown>[]; usage: Record<string, number>; turns: number } };
    const line = (message: object) => JSON.stringify({ kind: "stdout", line: JSON.stringify(message) });
    const first = { type: "result", result: "the verdict", num_turns: 84, usage: { input_tokens: 168, output_tokens: 47485, service_tier: "standard" } };
    const second = { type: "result", result: "that command was stopped", num_turns: 1, usage: { input_tokens: 2, output_tokens: 92 } };
    const figures = resultFigures([line(first), line({ type: "assistant" }), line(second)].join("\n"));
    expect([figures.results, figures.turns, figures.usage]).toEqual([[first, second], 85, { input_tokens: 170, output_tokens: 47577 }]);

    const { dir, head } = source("twice-source");
    const start = async () => async () => ({ exit: "answer" as const, result: second, results: figures.results, usage: figures.usage, turns: figures.turns, cli: "none" });
    const run = recorder({ recording: { item: { title: "t", body: "b" }, steps: [] }, file: path.join(root, "twice-source.json"), root: path.join(root, "twice-source-state"), source: dir, standIn: true, start, say: () => undefined });
    const step = await run({ role: "code-reviewer", round: 1, prompt: "review it", argv: ["--model", "m"], checkout: head, repo: dir });
    expect([step.before, step.answer, step.turns, step.tokens?.input]).toEqual([["the verdict"], "that command was stopped", 85, 170]);
  });

  // The two hand-overs between the recorder and the program it starts; what is handed over is checked above.
  it("starts the agent with the launch the step says, every other program as it is", async () => {
    const load = async (file: string): Promise<unknown> => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../../packages/fx-runner/${file}`, import.meta.url)));
    const { stepSpawn } = (await load("test/support/claudeStep.ts")) as {
      stepSpawn(start: (command: string, args: string[], options: object) => unknown, step: object, files: object, browsers: string, seen: () => void): (command: string, args: string[], options: object) => unknown;
    };
    const started: Array<[string, string[], object]> = [];
    const [settings, note, hook] = ["settings.json", "note.json", "hook.sh"].map((name) => path.join(root, `handed-${name}`)) as [string, string, string];
    writeFileSync(settings, "{}");
    const { warning } = cloudLimits(["--max-turns", "5"], 300, ":\n");
    let seen = 0;
    const spawned = stepSpawn((...call) => void started.push(call), { role: "executor", turnLimit: 5, warning }, { note, hook }, "/browsers", () => seen++);
    spawned("git", ["status"], { env: { FX_RUNNER_JOB: "1" } });
    const engine = ["--model", "m", "--disallowedTools", "WebFetch", "WebSearch"];
    spawned("claude", [...engine, "--max-turns", "300", "--settings", settings], { env: { FX_RUNNER_JOB: "1" } });
    expect(seen).toBe(1);
    expect(started).toEqual([
      ["git", ["status"], { env: { FX_RUNNER_JOB: "1" } }],
      ["claude", [...engine, "--max-turns", "5", "--settings", settings], { env: { PLAYWRIGHT_BROWSERS_PATH: "/browsers" } }],
    ]);
    expect(readFileSync(settings, "utf8")).toContain(hook);
  });

  it("gives the local runner's side this computer's browser, and each step the cloud's limits", async () => {
    const { dir, head } = source("handed");
    const browsers = path.join(root, "handed-browsers");
    mkdirSync(browsers);
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", browsers);
    try {
      const got: unknown[] = [];
      const runner = {
        spawnTracked: spawn,
        claudeSteps: async (setup: { reads: readonly string[]; browsers?: string }) => {
          got.push([setup.reads, setup.browsers]);
          return async (step: { turnLimit: number; warning?: { at: number }; context?: string }) => {
            got.push([step.turnLimit, step.warning?.at, step.context]);
            return { exit: "answer" as const, result: { result: "ok" }, usage: {}, turns: 1, cli: "none" };
          };
        },
      };
      const run = recorder({ recording: { item: { title: "t", body: "b" }, steps: [] }, file: path.join(root, "handed.json"), root: path.join(root, "handed-state"), source: dir, standIn: true, runner, say: () => undefined });
      await run({ role: "code-reviewer", round: 1, prompt: "review it", argv: ["--model", "m", "--max-turns", "40"], limitHook: ":\n", context: new Map([["/fx/context/findings.md", "the rest\n"]]), checkout: head, repo: dir });
      expect(got).toEqual([[[browsers], browsers], [40, 32, path.join(root, "handed-state", "context", "code-reviewer-1")]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets the started program read the folder of the step's own cut text, as the runner does", async () => {
    const load = async (file: string): Promise<unknown> => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../../packages/fx-runner/${file}`, import.meta.url)));
    type Settings = { permissions: { allow: string[] }; sandbox: { filesystem: { allowRead: string[]; denyRead: string[] } } };
    const { claudeSteps } = (await load("test/support/claudeStep.ts")) as { claudeSteps(setup: object): Promise<(step: object) => Promise<unknown>> };
    const { createHostSandbox } = (await load("src/sandbox/hostSandbox.ts")) as { createHostSandbox(config: object): unknown };
    const { settingsFor } = (await load("src/engines/claude/settingsFile.ts")) as { settingsFor(role: string, sandbox: object, workspace: string, protectedList: object, excludes: string[], spillDir?: string): Settings };
    const { readRulesFor } = (await load("src/engines/claude/filePermissions.ts")) as { readRulesFor(dir: string): string[] };
    const at = path.join(realpathSync(root), "spilled");
    const [copy, context] = [path.join(at, "work", "executor-2"), path.join(at, "context", "executor-2")];
    for (const made of [copy, context]) mkdirSync(made, { recursive: true });
    // The runner's own sandbox, which checks the grant; only the engine is left out, and the settings are the ones it would write.
    let given: Settings | undefined;
    const host = (config: object): unknown =>
      createHostSandbox({
        ...config,
        makeRuntime: (sandbox: object, protectedList: object) => ({
          start: async (options: { role: string; workdir: string; spillDir?: string }) => {
            given = settingsFor(options.role, sandbox, options.workdir, protectedList, [], options.spillDir);
            throw new Error("the settings are seen");
          },
        }),
      });
    const standInSource = fileURLToPath(new URL("./standin.mjs", import.meta.url));
    const step = await claudeSteps({ root: at, standInSource, reads: [], host, say: () => undefined });
    const out = await step({ name: "rh-executor-2", role: "executor", prompt: "p", model: "m", copy, context, turnLimit: 5, timeoutMs: 60_000 });
    expect(given, JSON.stringify(out)).toBeDefined();
    expect(given!.permissions.allow).toEqual(expect.arrayContaining(readRulesFor(context)));
    expect(given!.sandbox.filesystem.allowRead).toContain(context);
    expect(given!.sandbox.filesystem.denyRead).toContain(path.dirname(context));
  });

  it("fails by name a pool that does not end, within its own bound", async () => {
    const pool = { totalCount: 0, idleCount: 0, waitingCount: 0, end: () => new Promise<void>(() => undefined) };
    const asking = { create: () => ({ query: async () => ({ rows: [] }) }), stop: async () => undefined };
    const closing = closeDown({ superuserUrl: "unused", app: [{ pool: pool as never, sockets: new Set() }], endOwn: async () => undefined, pools: () => asking as never, endMs: 200 });
    await expect(closing).rejects.toThrow("app pool 0: did not end");
  });

  it("counts the warning against the smaller of the turns and the model calls, with the cloud's defaults where a run names none", () => {
    const left = (argv: string[], calls?: number) => [cloudLimits(argv, calls, "hook").turnLimit, cloudLimits(argv, calls, "hook").warning!.at];
    expect(left(["--model", "m"])).toEqual([100, 80]);
    expect(left(["--max-turns", "40"], 300)).toEqual([40, 32]);
    expect(left(["--max-turns", "100"], 20)).toEqual([100, 16]);
    // The number falls with the turns.
    const { warning } = cloudLimits(["--max-turns", "40"], 300, "hook");
    for (const [turn, n] of [[32, 8], [39, 1], [41, 0]] as const) expect(warning!.limits(turn)).toBe(`{"model_calls_remaining":${n}}`);
    // A run the product gave no hook is told nothing.
    expect(cloudLimits(["--max-turns", "40"], 300, undefined).warning).toBeUndefined();
  });

  it("carries a cut-off change for the build alone", () => {
    const cut = (role: string) => ({ role, round: 1, exit: "limit", patch: "diff" }) as Step;
    expect(unfinished({ item: { title: "t", body: "b" }, steps: ["executor", "code-reviewer", "acceptance-tester", "security-reviewer"].map(cut) }).map((s) => s.role)).toEqual(["executor"]);
  });

  it("stops the item at a role it does not know, naming it, before anything is started", async () => {
    const { dir, head } = source("unknown-role");
    const said: string[] = [];
    const recording: Recording = { item: { title: "t", body: "b" }, steps: [] };
    // No `start` of its own: getting past the check would load the runner and look for claude.
    const run = recorder({ recording, file: path.join(root, "unknown-role.json"), root: path.join(root, "unknown-role-state"), source: dir, standIn: true, say: (line) => said.push(line) });
    const ask = (role: string) => run({ role, round: 1, prompt: "p", argv: ["--model", "m"], checkout: head, repo: dir });
    await expect(ask("unknown (tomorrows-reviewer)")).rejects.toThrow("record mode does not know: unknown (tomorrows-reviewer)");
    await expect(ask("executor")).rejects.toThrow("nothing more is run");
    expect(said.at(-1)).toContain("tomorrows-reviewer");
    expect(existsSync(path.join(root, "unknown-role-state", "work"))).toBe(false);
  });

  it("says in the recording that a researcher here is started without the web", async () => {
    const { dir, head } = source("researcher");
    const recording: Recording = { item: { title: "t", body: "b" }, steps: [] };
    const start = async () => async () => ({ exit: "answer" as const, result: { result: "ok" }, usage: {}, turns: 1, cli: "none" });
    const run = recorder({ recording, file: path.join(root, "researcher.json"), root: path.join(root, "researcher-state"), source: dir, standIn: true, start, say: () => undefined });
    await run({ role: "researcher", round: 1, prompt: "p", argv: ["--model", "m"], checkout: head, repo: dir });
    expect(loadRecording(path.join(root, "researcher.json")).notes?.join("\n")).toContain("researcher, round 1: started without the web tools");
  });

  it("installs the packages once and gives every copy links to them that cannot be written through", async () => {
    const { dir } = source("shared");
    mkdirSync(path.join(dir, "apps", "web"), { recursive: true });
    mkdirSync(path.join(dir, "packages", "db"), { recursive: true });
    for (const name of ["apps/web", "packages/db"]) writeFileSync(path.join(dir, name, "package.json"), "{}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a workspace");
    const head = git(dir, "rev-parse", "HEAD");
    const bin = mkdtempSync(path.join(root, "bin-"));
    const runs = path.join(root, "shared-runs");
    // What pnpm lays out: one store folder, and in a project links into it and to the repository's own packages.
    writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\necho run >> ${runs}\nmkdir -p node_modules/.pnpm/next apps/web/node_modules/@fx\necho outside > node_modules/.pnpm/next/index.js\nln -s ../../../node_modules/.pnpm/next apps/web/node_modules/next\nln -s ../../../../packages/db apps/web/node_modules/@fx/db\n`, { mode: 0o700 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const shared = path.join(root, "shared-packages");
    const copies = ["first", "second"].map((name) => path.join(root, `shared-${name}`));
    for (const copy of copies) {
      await cloneForStep(dir, copy, path.join(root, `${path.basename(copy)}.git`), head);
      await installPackages(dir, head, copy, [], spawn, shared);
    }
    vi.unstubAllEnvs();
    expect(readFileSync(runs, "utf8")).toBe("run\n");
    for (const copy of copies) {
      const modules = path.join(copy, "apps", "web", "node_modules");
      expect(readFileSync(path.join(modules, "next", "index.js"), "utf8")).toBe("outside\n");
      // The repository's own package is the copy's, with whatever the step changes in it; the outside one lies outside the copy.
      expect(realpathSync(path.join(modules, "@fx", "db"))).toBe(realpathSync(path.join(copy, "packages", "db")));
      expect(realpathSync(path.join(modules, "next")).startsWith(realpathSync(shared))).toBe(true);
      expect(() => writeFileSync(path.join(modules, "next", "index.js"), "changed\n")).toThrow("EACCES");
      expect(() => writeFileSync(path.join(modules, "next", "new.js"), "new\n")).toThrow("EACCES");
    }
  });

  it("keeps the repository's objects once, and a copy still fetches, compares and pushes", async () => {
    const { dir, head } = source("borrowed");
    const copy = path.join(root, "borrowed-copy");
    const clone = await cloneForStep(dir, copy, path.join(root, "borrowed-own.git"), head);
    for (const where of [path.join(copy, ".git"), path.join(copy, ".git", "throwaway-origin.git"), path.join(root, "borrowed-own.git")]) {
      expect(readFileSync(path.join(where, "objects", "info", "alternates"), "utf8")).toContain("objects-");
    }
    writeFileSync(path.join(copy, "b.txt"), "b\n");
    git(copy, "add", "-A");
    git(copy, "commit", "-q", "-m", "second");
    git(copy, "push", "-q", "origin", "work:fx/work");
    expect((await clone.change("fx/work")).patch).toContain("b/b.txt");
  });

  it("starts no recorded role with a web tool or the Chrome flag", async () => {
    const load = async (file: string): Promise<unknown> => import(/* @vite-ignore */ fileURLToPath(new URL(`../../../../packages/fx-runner/${file}`, import.meta.url)));
    const step = (await load("test/support/claudeStep.ts")) as { engineRole(role: string): string; reachesOut(args: readonly string[]): string | undefined };
    const tools = (await load("src/job/roleTools.ts")) as { webToolsFor(role: string): boolean };
    const argv = (await load("src/engines/claude/argv.ts")) as { claudeArgv(input: object): string[]; chromeFlagFor(role: string, method: string | undefined): boolean };
    const line = (role: string): string[] => argv.claudeArgv({ cliModel: "m", roleTools: [], allowRules: [], settingsPath: "s", mcpPath: "p", web: tools.webToolsFor(role), chrome: argv.chromeFlagFor(role, undefined) });
    for (const role of RUNNER_ELIGIBLE_ROLES) expect(step.reachesOut(line(step.engineRole(role))), role).toBeUndefined();
    // And the check itself sees both, on the product's own command line for the two roles that have them.
    expect(step.reachesOut(line("researcher"))).toBe("WebFetch");
    expect(step.reachesOut(line("deploy-verifier"))).toBe("the Chrome flag");
  });

  it("lets one recording at a time use a folder, and a run that died does not block the next", async () => {
    const dir = path.join(root, "locked");
    const release = await lockFolder(dir);
    await expect(lockFolder(dir)).rejects.toThrow("another recording is running");
    release();
    // Another process takes the name, as a run does, and is killed with no chance to tidy up.
    const other = spawn(process.execPath, ["-e", 'require("node:net").createServer().listen("\\0" + process.argv[1], () => console.log("held"))', folderLockName(dir).slice(1)], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((done) => other.stdout!.once("data", done));
    await expect(lockFolder(dir)).rejects.toThrow("another recording is running");
    const gone = new Promise((done) => other.once("exit", done));
    other.kill("SIGKILL");
    await gone;
    (await lockFolder(dir))();
  });

  it("notices a saved step that was changed by hand", () => {
    const step: Step = { role: "executor", round: 1, promptHash: "h", exit: "answer", answer: "done", patch: "", model: "m", cli: "c", ms: 1, turns: 1, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
    step.sum = stepSum(step);
    const file = path.join(root, "summed.json");
    saveRecording(file, { item: { title: "t", body: "b" }, steps: [step] });
    expect(loadRecording(file).steps).toHaveLength(1);
    writeFileSync(file, readFileSync(file, "utf8").replace('"done"', '"all good"'));
    expect(() => loadRecording(file)).toThrow("was changed after it was recorded");
  });

  it("starts only from a commit the public main contains", () => {
    const { dir, head } = source("public");
    expect(() => publicBase(dir)).toThrow("no remote of this checkout is the public repository");
    git(dir, "remote", "add", "pub", "https://github.com/fulcrumaxe/fulcrumaxe-cloud.git");
    git(dir, "update-ref", "refs/remotes/pub/main", head);
    expect(publicBase(dir)).toBe(head);
    writeFileSync(path.join(dir, "private.txt"), "not published\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "local only");
    expect(publicBase(dir)).toBe(head);
    expect(() => publicBase(dir, "HEAD")).toThrow("is not contained in the public main");
    expect(() => publicBase(dir, "--all")).toThrow();
  });
});
