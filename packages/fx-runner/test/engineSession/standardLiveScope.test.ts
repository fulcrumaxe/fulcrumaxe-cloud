import { describe, expect, it } from "vitest";
import { createStandardSessionParts, StandardSessionRefused } from "../../src/engineSession/standardTier.js";
import type { HostGuestDeps, HostGuestScope } from "../../src/setup/hostGuest.js";

/**
 * D#587: the standard tier's parts live as long as the runner, and the scope tools they use are the live limits' current ones (`HostGuestDeps.scope` as a function). A machine whose python3 was bad at start (so no scope tools) has
 * parts that refuse with `scope_unavailable`; once python3 is fixed and the runner looked again, the same parts talk to the manager through the new tools, and when the tools go bad again they stop.
 */
describe("standard-tier session parts follow the live scope tools", () => {
  const toolsOf = (tag: string): HostGuestScope => ({ tools: { systemdRun: `/${tag}/systemd-run`, systemctl: `/${tag}/systemctl`, env: `/${tag}/env`, python3: `/${tag}/python3` }, runtimeDir: `/run/user/${tag}`, budget: { memoryBytes: 1 << 30, tasks: 64 } });
  const build = (scope: HostGuestDeps["scope"]) => {
    const asked: Array<{ tool: string; runtimeDir: string | undefined }> = [];
    const parts = createStandardSessionParts({
      guest: { jobsRoot: "/nonexistent/fx-live-scope", uid: undefined, scope } as unknown as HostGuestDeps,
      xdgRuntimeDir: "/run/user/1",
      capture: async (tool, _args, env) => (asked.push({ tool, runtimeDir: env?.XDG_RUNTIME_DIR }), { code: 0, stdout: "ActiveState=active\n", stderr: "", timedOut: false }),
    });
    return { parts, asked };
  };

  it("a fixed scope that is missing is refused at once, as before", () => {
    expect(() => build(undefined)).toThrow(StandardSessionRefused);
  });

  it("no tools at start-up: the parts exist and say unknown; python3 fixed, the next call asks the manager through the new tools; bad again, it stops", async () => {
    let live: HostGuestScope | undefined;
    const { parts, asked } = build(() => live);
    expect(await parts.state("fx-engine-7")).toBe("unknown");
    expect(asked).toEqual([]);
    live = toolsOf("new");
    expect(await parts.state("fx-engine-7")).toBe("running");
    expect(asked).toEqual([{ tool: "/new/systemctl", runtimeDir: "/run/user/new" }]);
    live = toolsOf("newer");
    expect(await parts.state("fx-engine-7")).toBe("running");
    expect(asked.at(-1)).toEqual({ tool: "/newer/systemctl", runtimeDir: "/run/user/newer" });
    live = undefined;
    expect(await parts.state("fx-engine-7")).toBe("unknown");
    expect(asked).toHaveLength(2);
  });
});
