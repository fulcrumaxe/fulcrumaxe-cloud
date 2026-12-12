import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeEngine, outcomeOf } from "../../../src/engines/claude/engine.js";
import { interpreterGuardedSpawn } from "../../../src/engines/claude/interpreterGuard.js";
import { storedBinarySource } from "../../../src/engines/claude/pin.js";
import type { SpawnFn } from "../../../src/engines/claude/capture.js";
import { createCloserLimits, detectCloser, type JobLimits } from "../../../src/sandbox/jobLimits.js";
import { testLaunch } from "../../helpers/launch.js";
import { tempDir } from "../../helpers/tempTree.js";
import { closedDir, plantTool, scratchTrust } from "../../helpers/userTrust.js";
import { DEFAULT_VERSION, makeFake, makeRig, type Fake } from "./rig.js";

/**
 * D#587 follow-up (CWE-426), the job path. Every production job is wrapped (`limits.wrap`: the descriptor closer, or `systemd-run`, goes first), so the guarded spawn only sees the wrapper and the CLI's `#!/usr/bin/env node`
 * finds `node` by name on the job's own PATH. The engine therefore resolves the trusted interpreter itself and puts its directory first on the job environment BEFORE the wrap. These run a REAL spawn through the REAL
 * `createCloserLimits(...).wrap` (the real python3 closer) over a real scratch tree: a planted group-writable `node` earlier on the PATH must never run.
 * What cannot be faked faithfully: another user's ownership (injected by `scratchTrust`), a real npm install (stand-in `node` and `claude` shell scripts that record which node ran) and the `systemd-run` scope (the closer chain is the same for it).
 */
const closer = detectCloser({ searchPath: process.env.PATH ?? "", trustedStoreDirs: (process.env.PATH ?? "").split(":") });

interface Layout {
  root: string;
  marker: string;
  goodDir: string;
  evilDir: string;
  claude: string;
  fake: Fake;
}

/** An npm-style install: the CLI is a `#!/usr/bin/env node` script in a closed directory with the trusted node beside it; an earlier group-writable directory holds a planted node. Both stand-in nodes run the script, after recording their name. */
function layout(): Layout {
  const root = tempDir("fxjobintp-");
  const marker = path.join(root, "marker.txt");
  const stand = (word: string): string => `#!/bin/sh\necho ${word} >> '${marker}'\nexec /bin/sh "$@"\n`;
  const evilDir = closedDir(path.join(root, "evil-bin"));
  chmodSync(plantTool(evilDir, "node", stand("EVIL-NODE")), 0o775);
  chmodSync(evilDir, 0o775);
  const goodDir = closedDir(path.join(root, "good-bin"));
  plantTool(goodDir, "node", stand("GOOD-NODE"));
  const fake = makeFake();
  const claude = plantTool(goodDir, "agent", readFileSync(fake.binary, "utf8").replace(/^#!\/bin\/sh/, "#!/usr/bin/env node"));
  return { root, marker, goodDir, evilDir, claude, fake };
}
/** Runs `body` with the process's own PATH set to `value` (the job environment copies it by name), and puts it back. */
async function withHostPath<T>(value: string, body: () => Promise<T>): Promise<T> {
  const before = process.env.PATH;
  process.env.PATH = value;
  try {
    return await body();
  } finally {
    process.env.PATH = before;
  }
}
const ran = (marker: string): string[] => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter((line) => line !== "") : []);

/** A rig whose engine runs the layout's CLI: every start goes through the interpreter guard (as bin/fx-runner.mjs wires it) and the job through the real closer. */
function rigFor(l: Layout) {
  const rig = makeRig({ fake: l.fake });
  const trust = (): ReturnType<typeof scratchTrust> => scratchTrust(l.root);
  const guarded = interpreterGuardedSpawn(rig.config.spawn as SpawnFn, trust) as SpawnFn;
  const wrapped: Array<{ command: string; args: string[] }> = [];
  const real = createCloserLimits(closer);
  const limits: JobLimits = {
    wrap(job, command, args, env) {
      const launch = real.wrap(job, command, args, env);
      wrapped.push({ command: launch.command, args: launch.args });
      return launch;
    },
    exceeded: (runId) => real.exceeded(runId),
  };
  rig.config.spawn = guarded;
  rig.config.trust = trust;
  rig.config.limits = limits;
  rig.config.binary = storedBinarySource({ launch: testLaunch(), storedPath: l.claude, cacheDir: path.join(rig.root, "cache"), spawn: guarded });
  return { rig, wrapped };
}

describe.skipIf(!closer.ok)("a job through the real closer wrapper runs the trusted node, never a planted one", () => {
  it("npm-style CLI: the planted node earlier on the PATH never runs, and the job itself did go through the closer", async () => {
    const l = layout();
    const { rig, wrapped } = rigFor(l);
    // the job's PATH is the host's, read by `cleanEnv`: the planted node first, the trusted one next, then whatever the machine has (its own real node is a trusted copy too, so it must come after ours)
    const status = await withHostPath(`${l.evilDir}:${l.goodDir}:${process.env.PATH ?? ""}`, async () => {
      const { handle } = await createClaudeEngine(rig.config).start(rig.startOptions());
      return (await outcomeOf(handle)).status;
    });
    expect(status).toBe("ok");
    expect(wrapped).toHaveLength(1);
    expect(path.basename(wrapped[0]!.command)).toMatch(/^python3/);
    expect(wrapped[0]!.args).toContain(l.claude);
    const words = ran(l.marker);
    expect(words.length).toBeGreaterThan(0);
    expect(words.filter((word) => word !== "GOOD-NODE")).toEqual([]);
    // the agent's own start (not only the version and help questions) ran the trusted node, with the prompt on its input
    expect(readFileSync(path.join(l.fake.dir, "stdin.txt"), "utf8")).toContain("PROMPT-TEXT-FROM-JOB");
    expect(l.fake.envText().split("\n").find((line) => line.startsWith("PATH="))!.split("=")[1]!.split(":")[0]).toBe(realpathSync(l.goodDir));
  });

  it("the tool-shim directory stays ahead of the interpreter's directory, so a bwrap or socat beside node cannot shadow the root-checked shims", async () => {
    const l = layout();
    const { rig } = rigFor(l);
    const shimDir = closedDir(path.join(l.root, "tool-shims"));
    plantTool(shimDir, "bwrap");
    plantTool(l.goodDir, "bwrap");
    rig.config.envOptions = { ...(rig.config.envOptions ?? {}), frontPathDirs: [shimDir] };
    const status = await withHostPath(`${l.evilDir}:${l.goodDir}:${process.env.PATH ?? ""}`, async () => {
      const { handle } = await createClaudeEngine(rig.config).start(rig.startOptions());
      return (await outcomeOf(handle)).status;
    });
    expect(status).toBe("ok");
    const entries = l.fake.envText().split("\n").find((line) => line.startsWith("PATH="))!.slice("PATH=".length).split(":");
    expect(entries[0]).toBe(shimDir);
    expect(entries[1]).toBe(realpathSync(l.goodDir));
    expect(ran(l.marker).filter((word) => word !== "GOOD-NODE")).toEqual([]);
  });

  it("with no trusted node the engine refuses before anything is started, with one path-free sentence", async () => {
    const l = layout();
    // the host's own search path holds no node at all (a real one on the test machine would be a trusted copy), so the planted one is the only candidate
    await withHostPath(l.evilDir, () => refusedWithoutTrustedNode(l));
  });
});

async function refusedWithoutTrustedNode(l: Layout): Promise<void> {
  const { rig, wrapped } = rigFor(l);
  const starts: string[] = [];
  rig.config.spawn = ((command: string) => (starts.push(command), spawn("true"))) as unknown as SpawnFn;
  rig.config.binary = async () => ({ path: l.claude, version: DEFAULT_VERSION });
  let thrown: unknown;
  try {
    await createClaudeEngine(rig.config).start(rig.startOptions());
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: "claude_binary_missing" });
  expect((thrown as Error).message).toContain("agent is a script that needs node, which cannot be trusted");
  expect((thrown as Error).message).not.toContain(l.root);
  expect(starts).toEqual([]);
  expect(wrapped).toEqual([]);
  expect(ran(l.marker)).toEqual([]);
  expect(readdirSync(l.root)).not.toContain("marker.txt");
}
