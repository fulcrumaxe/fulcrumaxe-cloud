import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every place in the runner that starts a program, and whether it starts the agent CLI in a working copy. One that does must call the check of the working copy
 * first. A new call site, or one more in a listed file, fails here: say which it is, and if it starts the CLI in a working copy, check the copy before it.
 */
const SRC = fileURLToPath(new URL("../src", import.meta.url));
const START = /(?<![.\w])(?:spawn|spawnFn|spawnSync|execFile|execFileSync|execSync|fork|runForeground)\(|\bconfig\.launch\(\{/g;

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
/** The file without its comment lines. */
const code = (file: string): string => readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, "");

const found = (): Record<string, number> =>
  Object.fromEntries(files(SRC).map((file) => [path.relative(SRC, file).split(path.sep).join("/"), [...code(file).replace(/\bfunction \w+\(/g, "").matchAll(START)].length] as const).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));

/** The sites that start the CLI in a working copy, each with the check that has to come before the start. */
const CHECKED: Readonly<Record<string, readonly [check: string, start: string]>> = {
  // New session, resume (a fix round), repair turn (job/runJob.ts), handoff turn (daemon/checkpointTurn.ts): all reach this one start through the sandbox port.
  "engines/claude/engine.ts": ["workspaceRefusal(workdir)", "const child = spawnFn("],
  // Take-over (commands/watchPane.ts through kit.takeOver): `takeoverCommand` checks, and the start follows it with nothing between.
  "engines/claude/takeover.ts": ["workspaceRefusal(known.workspace)", "return { argv, cwd: known.workspace }"],
  // The microVM guest: a resume is checked inside the guest.
  "vm/sandboxd/guestRuntime.ts": ["GUEST_WORKSPACE_CHECK, \"fx-check\", workdir]", "withToken: true"],
};

describe("where the agent CLI is started", () => {
  it.each(Object.entries(CHECKED))("%s checks the working copy before it starts the CLI", (file, [check, start]) => {
    const text = code(path.join(SRC, file));
    expect(text.indexOf(check), check).toBeGreaterThan(-1);
    expect(text.indexOf(start), start).toBeGreaterThan(text.indexOf(check));
  });

  it("the interactive start of a take-over is the one command built by takeoverCommand", () => {
    expect(code(path.join(SRC, "engines/claude/kit.ts"))).toMatch(/const \{ argv, cwd \} = takeoverCommand\(input\);\s*input\.onStart\?\.\(\);\s*return runHeldTakeover\(cwd, input\.pid, \(\) => runForeground\(/);
  });

  it("no other call site has appeared", () => {
    expect(found()).toEqual(ALL_SITES);
  });
});

/** Every program start in the runner, by file. */
const ALL_SITES: Readonly<Record<string, number>> = {
  // The app backend the verify step starts, not the CLI.
  "daemon/appBackendSpawn.ts": 1,
  // The capture helpers. The CLI's short questions through them (version, help, auth status) run in the empty launch directory, never a working copy;
  // `runForeground` is the take-over's start, checked above.
  "engines/claude/capture.ts": 5,
  "engines/claude/engine.ts": 1,
  "engines/claude/kit.ts": 1,
  // The guest's plain commands (no token), and the CLI's token launch.
  "vm/sandboxd/guestRuntime.ts": 2,
};
