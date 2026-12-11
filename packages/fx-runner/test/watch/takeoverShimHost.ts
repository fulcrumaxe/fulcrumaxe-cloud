import { statSync } from "node:fs";
import type { RunHost } from "../../src/commands/run.js";
import { fakeSandboxHost } from "../helpers/fakeSandboxHost.js";

/**
 * A host for the take-over pane command: Linux, no real engine. Every path is root's and closed except what lies under one of `plantedDirs`, which an ordinary login owns, so the real trust rule refuses it.
 * The engine records what `takeOver` was given and ends the session. TEST ONLY.
 */
export function watchTestHost(plantedDirs: readonly string[], onTakeOver: (input: Record<string, unknown>) => void): RunHost {
  const sandbox = fakeSandboxHost();
  sandbox.testOnlyTrust = {
    testOnlyRealPath: (target) => target,
    testOnlySkipLinkWalk: true,
    stat: (target) => {
      try {
        const kind = statSync(target).mode & 0o170000;
        const login = plantedDirs.some((dir) => target === dir || target.startsWith(`${dir}/`));
        return { uid: login ? 1000 : 0, mode: kind | 0o755 };
      } catch {
        return undefined;
      }
    },
  };
  return {
    home: "/home/jane",
    platform: "linux" as const,
    osrelease: "6.1.0",
    signals: {} as RunHost["signals"],
    pid: 1,
    sandbox,
    engine: {
      locate: () => "/bin/claude",
      takeOver: async (input: Record<string, unknown>) => (onTakeOver(input), 0),
    },
  } as unknown as RunHost;
}
