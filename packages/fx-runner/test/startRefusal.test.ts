import { describe, expect, it } from "vitest";
import { runCheckpointTurn } from "../src/daemon/checkpointTurn.js";
import { EngineRefusal } from "../src/engines/claude/refusal.js";
import { WORKSPACE_REFUSED, startAdvice, startRefusalLine } from "../src/job/startRefusal.js";
import type { SandboxPort } from "../src/sandbox/port.js";

const refusal = new EngineRefusal("bad_start_options", `${WORKSPACE_REFUSED} (git_dir)`);

describe("what a person is told when the agent is not started", () => {
  it("says which turn, why, and what to do; other failures say nothing", () => {
    const line = startRefusalLine("the agent", refusal)!;
    expect(line).toContain(`the agent was not started: bad_start_options: ${WORKSPACE_REFUSED}`);
    expect(startAdvice(line, "/a/workspaces/3f6c1a52")).toContain("remove the folder 3f6c1a52 from the runner's workspaces folder and start the task again");
    expect(startAdvice(line, undefined)).toBe(`${line}. Start the task again`);
    expect(startRefusalLine("the agent", new Error("text from a job"))).toBeUndefined();
  });

  it("shows a home path as ~", () => {
    const line = startRefusalLine("the agent", new EngineRefusal("sandbox_unusable", "the mount at /home/someone/containers/merged went away"))!;
    expect(line).toContain("the mount at ~/containers/merged went away");
    expect(line).not.toContain("someone");
  });

  it("a refused handoff turn is journalled", async () => {
    const lines: string[] = [];
    const sandbox = {
      createSandbox: async () => ({ runId: "r", sandboxName: "s", sessionId: "" }),
      resume: (handle: unknown) => ({ handle, hookFired: Promise.reject(refusal) }),
      stop: async () => undefined,
      deleteSandbox: async () => undefined,
    } as unknown as SandboxPort;
    const job = { run_id: "3f6c1a52-8d0e-4b7a-9c14-0a5e6d2b7f38", role: "executor", role_card: { text: "card" }, model_hint: null } as Parameters<typeof runCheckpointTurn>[0]["job"];
    const result = await runCheckpointTurn({ job, sandbox, credentials: { mode: "subscription" }, defaultModel: "sonnet", workspace: "/w", sessionId: "s", signal: new AbortController().signal, limitMs: 1000, onStep: (text) => lines.push(text) });
    expect(result).toEqual({ finished: false });
    expect(lines).toEqual([expect.stringMatching(/^the handoff turn was not started: .*the branch is pushed without a note$/)]);
  });
});
