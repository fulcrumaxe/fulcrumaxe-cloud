import { existsSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_READY_LINE } from "../../src/engineHost/guestSession.js";
import { createStandardSessionParts, type StandardSessionDeps } from "../../src/engineSession/standardTier.js";

/**
 * D#587 bug 21: the standard port's `channel`. The held program is faked (the host guest's `hold` answers the READY line and `systemctl` is a table), so the test needs no bubblewrap and no systemd: it checks only what
 * the port wires: no channel without the supervise flag, a refusal for a session this runner does not hold, and the dial of `<root>/.fx-engine` with the runner's uid.
 */
const uid = process.getuid!();
const mocks = vi.hoisted(() => ({ holds: 0 }));
vi.mock("../../src/setup/hostGuest.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/setup/hostGuest.js")>();
  return {
    ...original,
    createHostGuest: () => ({
      guest: {
        hold: async () => {
          mocks.holds++;
          return {
            async *logs() {
              yield { stream: "stdout", data: "fx-engine-session-ready\n" };
            },
            kill: async () => undefined,
          };
        },
        close: async () => undefined,
      },
    }),
  };
});

const XDG = `/run/user/${uid}`;
const NAME = "fx-engine-77";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  mocks.holds = 0;
});

function parts(over: Partial<StandardSessionDeps>) {
  const jobsRoot = path.join(mkdtempSync(path.join(process.env["TMPDIR"] ?? "/tmp", "fx-portchan-")), "roots");
  roots.push(path.dirname(jobsRoot));
  let active = false;
  const deps = {
    guest: { jobsRoot, home: "/home/fx-test", stateDir: "/home/fx-test/.fx/state", cacheDir: "/home/fx-test/.cache/fx", binaryDir: "/home/fx-test/.local/bin", uid, platform: "linux", selfCommand: ["/x/fx-runner"], scope: { tools: { systemctl: "systemctl" }, runtimeDir: XDG } },
    xdgRuntimeDir: XDG,
    isTmpfs: () => true,
    sleep: async () => undefined,
    capture: async (_c: string, args: readonly string[]) => {
      if (args.includes("show")) return { code: 0, stdout: `ActiveState=${active || mocks.holds > 0 ? "active" : "inactive"}\n`, stderr: "" };
      if (args.includes("kill")) active = false;
      return { code: 0, stdout: "", stderr: "" };
    },
    ...over,
  } as unknown as StandardSessionDeps;
  return { parts: createStandardSessionParts(deps), jobsRoot };
}

describe("the standard port's channel", () => {
  it("is absent without the supervise flag, so the lifecycle takes the unchanged no-channel path", () => {
    expect(parts({}).parts.port.channel).toBeUndefined();
    expect(parts({ supervise: undefined }).parts.port.channel).toBeUndefined();
  });

  it("refuses a session this runner does not hold with `not_running`, and dials nothing", async () => {
    const dial = vi.fn();
    const { parts: p } = parts({ supervise: { claudePath: "/x/claude" }, dial });
    await expect((p.port.channel as (n: string) => Promise<unknown>)(NAME)).rejects.toMatchObject({ message: "not_running" });
    expect(dial).not.toHaveBeenCalled();
  });

  it.skipIf(!existsSync(XDG))("dials `<root>/.fx-engine` with the runner's uid once the session is held", async () => {
    const dial = vi.fn(async () => ({ fake: true }) as never);
    const { parts: p, jobsRoot } = parts({ supervise: { claudePath: "/x/claude" }, dial, xdgRuntimeDir: path.join(XDG, `b21p1-${process.pid}`) });
    await p.port.create(NAME, undefined as never);
    await p.port.waitGuest(NAME, new AbortController().signal);
    expect(mocks.holds).toBe(1);
    const channel = p.port.channel as (n: string) => Promise<unknown>;
    await channel(NAME);
    const root = path.join(jobsRoot, (await import("../../src/setup/hostGuest.js")).rootNameOf(NAME));
    expect(dial).toHaveBeenCalledWith(path.join(root, ".fx-engine"), uid);
    expect(SESSION_READY_LINE).toBe("fx-engine-session-ready");
    rmSync(path.join(XDG, `b21p1-${process.pid}`), { recursive: true, force: true });
  });
});
