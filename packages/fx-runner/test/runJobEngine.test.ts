import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeEngine } from "../src/engines/claude/engine.js";
import { createMemoryLedger, runJob, type RunJobResult } from "../src/job/runJob.js";
import { createWorkspaceStore } from "../src/job/workspace.js";
import { createHostSandbox } from "../src/sandbox/hostSandbox.js";
import { RUN_ID, fixtureText, makeFake, makeRig, streamWith } from "./engines/claude/rig.js";
import { sampleJob } from "./helpers/sampleJob.js";

/**
 * The whole path with nothing stubbed between the parts: the real engine over a fake binary, inside the real host tier,
 * driven by the real job runner. What the engine settles with reaches the job's result.
 */
async function run(opts: { stream?: string; stateDirIsWorkspaceRoot?: boolean; modelHint?: string | null } = {}): Promise<{ out: RunJobResult; rig: ReturnType<typeof makeRig> }> {
  const fake = makeFake(opts.stream === undefined ? {} : { stream: opts.stream });
  const rig = makeRig({ fake });
  const stateDir = path.join(rig.root, "state");
  const host = createHostSandbox({
    credentials: { mode: "subscription" },
    makeRuntime: (sandbox, protectedList) => createClaudeEngine({ ...rig.config, sandboxSettings: sandbox, protectedPaths: protectedList }),
    home: rig.root,
    stateDir,
    binaryDir: path.dirname(fake.binary),
    tempRoot: path.join(rig.root, "tmp"),
    workspaceRoot: opts.stateDirIsWorkspaceRoot === true ? path.join(stateDir, "workspaces") : path.join(rig.root, "work"),
  });
  const workspaces = createWorkspaceStore(opts.stateDirIsWorkspaceRoot === true ? path.join(stateDir, "workspaces") : path.join(rig.root, "work"));
  const job = { ...sampleJob(), job_id: "22222222-2222-4222-8222-222222222222", run_id: RUN_ID, continues: null, model_hint: opts.modelHint ?? null };
  const out = await runJob(job, { sandbox: host, workspaces, ledger: createMemoryLedger(), credentials: { mode: "subscription" }, planSession: () => ({ kind: "fresh", branch: null }), defaultModel: "sonnet" });
  return { out, rig };
}

describe("runJob over the real engine and the host tier (fake binary)", () => {
  it("a clean run is done, with the session and the agent's result", async () => {
    const { out } = await run();
    expect(out).toMatchObject({ status: "done", sessionId: expect.any(String) });
  });

  // A background command can end after the answer: the CLI wakes the agent for one more turn, which writes a second `result`.
  const answer = (verdict: string): string => `done\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify({ verdict })}\n\`\`\`\n<!-- /AGENT_OUTPUT -->`;
  const two = (first: string, second: string, over: Record<string, unknown> = {}): string => {
    const lines = fixtureText("stream.subscription.jsonl").trim().split("\n");
    const result = JSON.parse(lines.find((l) => (JSON.parse(l) as { type?: string }).type === "result")!) as Record<string, unknown>;
    const others = lines.filter((l) => (JSON.parse(l) as { type?: string }).type !== "result");
    return [...others, JSON.stringify({ ...result, result: first }), JSON.stringify({ ...result, num_turns: 1, result: second, ...over })].join("\n") + "\n";
  };
  const finished = async (stream: string): Promise<RunJobResult> => (await run({ stream })).out;

  it("a later result with no block keeps the answer given before it", async () => {
    expect(await finished(two(answer("pass"), "no action needed, my verdict above stands"))).toMatchObject({ status: "done", agentOutput: { verdict: "pass" } });
    expect(await finished(two(`${answer("pass")}\n\nA background command is still running.`, "no action needed"))).toMatchObject({ status: "done", agentOutput: { verdict: "pass" } });
  });

  it("a later result with its own block replaces the answer", async () => {
    expect(await finished(two(answer("pass"), answer("needs-fix")))).toMatchObject({ status: "done", agentOutput: { verdict: "needs-fix" } });
  });

  it("a later result with a broken or cut-off block has no answer", async () => {
    const out = await finished(two(answer("pass"), "correction\n<!-- AGENT_OUTPUT -->\n```json\n{\"verdict\":"));
    expect(out).toMatchObject({ status: "done" });
    expect(out).not.toHaveProperty("agentOutput");
  });

  it("a block the agent writes after a result ends that result's answer, also when the closing result has none", async () => {
    const lines = two(answer("pass"), "done").trim().split("\n");
    const correction = { type: "assistant", message: { id: "late", content: [{ type: "text", text: "correction\n<!-- AGENT_OUTPUT -->\n```json\n{not json" }] } };
    const out = await finished([...lines.slice(0, -1), JSON.stringify(correction), lines.at(-1)!].join("\n") + "\n");
    expect(out).toMatchObject({ status: "done" });
    expect(out).not.toHaveProperty("agentOutput");
  });

  it("the block the agent ended a message with is preferred over one a result carried", async () => {
    const mixed = `before\n${answer("pass")}\nafter`;
    const said = (text: string): string => JSON.stringify({ type: "assistant", message: { id: "own", content: [{ type: "text", text }] } });
    const lines = two(mixed, "no action needed").trim().split("\n");
    for (const between of [[], [said(mixed)]]) {
      const stream = [...lines.slice(0, -2), said(answer("needs-fix")), ...between, ...lines.slice(-2)].join("\n") + "\n";
      expect(await finished(stream)).toMatchObject({ status: "done", agentOutput: { verdict: "needs-fix" } });
    }
  });

  it("a complete block in a message after an answered result is the answer of a block-free closing result; half and quoted blocks do not count", async () => {
    const said = (text: string): string => JSON.stringify({ type: "assistant", message: { id: "later", content: [{ type: "text", text }] } });
    const lines = two(answer("pass"), "done").trim().split("\n");
    const with_ = (...between: string[]): string => [...lines.slice(0, -1), ...between.map(said), lines.at(-1)!].join("\n") + "\n";
    expect(await finished(with_(`correction\n${answer("needs-fix")}`))).toMatchObject({ status: "done", agentOutput: { verdict: "needs-fix" } });
    expect(await finished(with_(`correction\n${answer("needs-fix")}`, `the log shows:\n${answer("pass")}\nnot mine`, "half\n<!-- AGENT_OUTPUT -->"))).toMatchObject({ status: "done", agentOutput: { verdict: "needs-fix" } });
    const quoted = await finished(with_(`the log shows:\n${answer("needs-fix")}\nnot mine`));
    expect(quoted).toMatchObject({ status: "done" });
    expect(quoted).not.toHaveProperty("agentOutput");
  });

  it.each([
    ["pass", "needs-fix with a sentence after it", `${answer("needs-fix")}\nmore`, undefined],
    ["pass", "a half-written correction", "correction\n<!-- AGENT_OUTPUT -->\n```json\n{", undefined],
    ["pass", "a pass block with text around it", `before\n${answer("pass")}\nafter`, undefined],
    ["done", "blocked with a sentence after it", `${answer("blocked")}\nmore`, undefined],
    ["pass", "a complete needs-fix", answer("needs-fix"), "needs-fix"],
    ["needs-fix", "a pass block with text around it", `before\n${answer("pass")}\nafter`, "needs-fix"],
    ["needs-fix", "a half-written block", "<!-- AGENT_OUTPUT -->\n```json\n{", "needs-fix"],
    ["blocked", "a done block with text around it", `before\n${answer("done")}\nafter`, "blocked"],
  ])("after an answer of %s, %s, then a block-free result", async (first, _what, later, verdict) => {
    const said = (text: string): string => JSON.stringify({ type: "assistant", message: { id: "m", content: [{ type: "text", text }] } });
    const lines = two(answer(first), "anything else").trim().split("\n");
    const opening = [...lines.slice(0, -2), said(answer(first))];
    // In a further turn, and in the same one: there no result gave an answer, so this runner has none.
    for (const [head, expected] of [[[...opening, lines.at(-2)!], verdict], [opening, undefined]] as const) {
      const out = await finished([...head, said(later), said("anything else"), lines.at(-1)!].join("\n") + "\n");
      expect(out).toMatchObject({ status: "done" });
      if (expected === undefined) expect(out).not.toHaveProperty("agentOutput");
      else expect(out).toMatchObject({ agentOutput: { verdict: expected } });
    }
  });

  it("a pass counts only while nothing later speaks against it", async () => {
    const said = (text: string): string => JSON.stringify({ type: "assistant", message: { id: "m", content: [{ type: "text", text }] } });
    const pass = answer("pass");
    const against = `${answer("needs-fix")}\nmore`;
    const lines = two(against, "anything else").trim().split("\n");
    const others = lines.slice(0, -2);
    const first = two(pass, "x").trim().split("\n").at(-2)!;
    const [second, last] = [lines.at(-2)!, lines.at(-1)!];
    for (const tail of [
      [said(pass), first, said(against), second, said("anything else"), last],
      [said(`before\n${pass}`), said(against), second, said("anything else"), last],
      [said(pass), second, last],
    ]) {
      expect(await finished([...others, ...tail].join("\n") + "\n")).toMatchObject({ status: "done", agentOutput: { verdict: "needs-fix" } });
    }
  });

  it.each(["needs-fix", "Needs-Fix", "unverifiable", "checkpoint"])("an own %s is not lost to a block with words around it in a result", async (verdict) => {
    const said = (text: string): string => JSON.stringify({ type: "assistant", message: { id: "m", content: [{ type: "text", text }] } });
    const aside = `before\n${answer("pass")}\nafter`;
    const lines = two(aside, "anything else").trim().split("\n");
    const others = lines.slice(0, -2);
    const own = two(answer(verdict), "x").trim().split("\n").at(-2)!;
    const [quoting, late] = [lines.at(-2)!, lines.at(-1)!];
    const mine = said(answer(verdict));
    for (const tail of [
      [mine, quoting, late],
      [mine, said(aside), quoting, late],
      [mine, own, quoting, late],
      [mine, said(aside), quoting],
      [mine, own, said(aside), quoting],
    ]) {
      expect(await finished([...others, ...tail].join("\n") + "\n")).toMatchObject({ status: "done", agentOutput: { verdict } });
    }
    // The only block there is, with words after it, counts as it always did.
    const only = `${answer(verdict)}\nafter`;
    expect(await finished([...others, said(only), two(only, "x").trim().split("\n").at(-2)!].join("\n") + "\n")).toMatchObject({ status: "done", agentOutput: { verdict } });
  });

  it("a later result that is an error, or the turn limit, is still that end", async () => {
    expect(await finished(two(answer("pass"), "boom", { is_error: true, subtype: "error_during_execution" }))).toMatchObject({ status: "failed", reason: "agent_error" });
    expect(await finished(two(answer("pass"), "limit", { subtype: "error_max_turns" }))).toMatchObject({ status: "failed", reason: "turn_limit" });
  });

  it.each(["opus", "claude-opus-5", "gpt-5"])("a job for the unknown model %s is refused as model_unsupported and no process starts", async (hint) => {
    const { out, rig } = await run({ modelHint: hint });
    expect(out).toEqual({ status: "failed", reason: "model_unsupported" });
    expect(rig.spawns).toEqual([]);
    expect(rig.fake.spawnCount()).toBe(0);
  });

  it("a credential that does not match the mode ends the run as credential_mismatch", async () => {
    expect(await run({ stream: streamWith("ANTHROPIC_API_KEY") }).then((r) => r.out)).toMatchObject({ status: "failed", reason: "credential_mismatch" });
  });

  it("a stream that does not open with the init line ends the run as no_init_line", async () => {
    const withoutInit = fixtureText("stream.subscription.jsonl").split("\n").slice(1).join("\n");
    expect(await run({ stream: withoutInit }).then((r) => r.out)).toMatchObject({ status: "failed", reason: "no_init_line" });
  });

  it("a workspace under the runner's state directory is a coded refusal, and the agent never starts", async () => {
    const { out, rig } = await run({ stateDirIsWorkspaceRoot: true });
    expect(out).toMatchObject({ status: "failed", reason: "sandbox_grant_refused" });
    expect(existsSync(path.join(rig.fake.dir, "argv.txt"))).toBe(false);
  });
});
