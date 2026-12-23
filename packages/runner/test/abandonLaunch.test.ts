import { describe, expect, it } from "vitest";
import { assistantLine, sliceRig } from "./helpers/sliceRig.js";

/** `StartDetachedResult.abandon`: ends one launch's command without stopping the sandbox, whose name may already be another run's. */
describe("a launch that is abandoned", () => {
  it("kills its own command, leaves the sandbox running, and ends the stream with what was spent already counted", async () => {
    let abandon: (() => Promise<void>) | undefined;
    const rig = sliceRig({ script: { lines: [assistantLine("m1", 10)], endless: true }, onLaunch: (l) => (abandon = l.abandon) });
    const run = rig.inProcess();
    while (rig.vm.log.every((e) => e.kind !== "read")) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    await abandon!();
    const settled = await run;
    expect(settled.outcome).toBe("stopped");
    expect(settled.total).toBe(10);
    // SIGTERM is `abandon`'s own kill. The exit sequence that follows a stop waits first and then sends SIGKILL, so a kill of either kind would not show it.
    expect(rig.vm.log.filter((e) => e.kind === "agent_kill").map((e) => e.sig)).toContain("SIGTERM");
    expect(rig.vm.log.map((e) => e.kind)).not.toContain("sandbox_stop");
  });
});
