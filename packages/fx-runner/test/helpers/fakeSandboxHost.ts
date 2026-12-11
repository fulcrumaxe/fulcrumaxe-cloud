import { statSync } from "node:fs";
import { PROBE_MARKER, type SandboxHost } from "../../src/sandbox/probe.js";

export interface RunCall {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  timeoutMs: number;
}

type Outcome = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

export const PASSING: Outcome = { code: 0, stdout: PROBE_MARKER, stderr: "", timedOut: false };
export const failing = (stderr: string, code: number | null = 1): Outcome => ({ code, stdout: "", stderr, timedOut: false });

/**
 * Every made-up temp path is root's and closed, so a script standing in for bwrap or tmux counts as trusted (the tool trust rule has its own tests). TEST ONLY.
 * The same goes for a Nix store program on the PATH of the machine running the test: a development or CI shell puts bwrap, socat and python3 there, and the one rule left
 * (a store path counts only when reached through the system's own links) would refuse them while every owner and mode check is already answered as root's. The directories are read at
 * each question (a test may stub PATH); the rule itself is tested with real answers in `sandbox/trustedJobTools.test.ts`.
 */
export const ROOT_TRUST: NonNullable<SandboxHost["testOnlyTrust"]> = {
  get trustedStoreDirs(): readonly string[] {
    return (process.env["PATH"] ?? "").split(":").filter((dir) => dir !== "");
  },
  testOnlyRealPath: (target) => target,
  testOnlySkipLinkWalk: true,
  // The real kind of file (a directory is not a program), root as the owner, closed to everyone else.
  stat: (target) => {
    try {
      return { uid: 0, mode: (statSync(target).mode & 0o170000) | 0o755 };
    } catch {
      return undefined;
    }
  },
};

export interface FakeSandboxHost extends SandboxHost {
  calls: RunCall[];
}

/** A machine that exists only in the test: the files and directories it has, and what the sandbox tool answers. No process is started. */
export function fakeSandboxHost(over: { files?: Record<string, string>; sysctls?: Record<string, string>; dirs?: readonly string[]; outcome?: Outcome; /** The WSL2 facts the entry point would read from the kernel: the interop entry, and the mount table text. */ wsl?: { interop?: boolean; mountinfo?: string } } = {}): FakeSandboxHost {
  const files = over.files ?? {};
  const wsl = over.wsl === undefined ? undefined : { interopEntry: () => over.wsl?.interop === true, mountinfo: () => over.wsl?.mountinfo };
  const dirs = new Set(over.dirs ?? []);
  const calls: RunCall[] = [];
  return {
    calls,
    wsl,
    testOnlyTrust: ROOT_TRUST,
    run: async (command, args, env, timeoutMs) => {
      calls.push({ command, args, env, timeoutMs });
      return over.outcome ?? PASSING;
    },
    sysctl: async (name) => (over.sysctls !== undefined && Object.hasOwn(over.sysctls, name) ? over.sysctls[name] : undefined),
    isDir: (target) => dirs.has(target),
    isFile: (target) => Object.hasOwn(files, target),
    readText: (target) => (Object.hasOwn(files, target) ? files[target] : undefined),
  };
}

/** A host with the tool trust rule answered as if every made-up temp tool were root's (a rig whose private tool directory holds copies or links the test user owns). TEST ONLY. */
export function withRootTrust<T extends SandboxHost>(host: T): T {
  return { ...host, testOnlyTrust: ROOT_TRUST };
}
