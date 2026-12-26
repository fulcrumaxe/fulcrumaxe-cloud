import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISCOVERY_ANALYST_ROLE, PROPOSAL_VERIFIER_ROLE, reviewSchemaFor, structuredSchemaFor } from "@fulcrumaxe/runner-protocol";
import { outcomeOf } from "../../../src/engines/claude/engine.js";
import { engineFor, fixtureText, makeRig } from "./rig.js";

/**
 * D#6 RUNNER-STRUCTURED-OUTPUT, through the real engine over a fake binary that prints the stream the installed CLI prints: an init line and a result line
 * (the stream fixtures' own shapes). With `--json-schema` the CLI puts its answer in the result line's `structured_output` field. The shape is taken from the
 * CLI's documented result message; no capture of it is committed yet, so this is the one place that states it (see the PR note about a real-binary canary).
 */
const init = (): string => fixtureText("stream.tooluse.synthetic.jsonl").split("\n").find((line) => line.includes('"subtype":"init"'))!;
const ANSWER = { category: "bug", claims: [{ text: "a claim", verdict: "supported", cites: [{ path: "src/a.ts", start_line: 1, end_line: 3 }] }] };
const resultLine = (extra: Record<string, unknown>): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess-0001", total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 4 }, ...extra });
const TEXT_ENVELOPE = (value: unknown): string => `Done.\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->`;

async function run(role: string, stream: string[]) {
  const rig = makeRig();
  rig.fake.set("stream.jsonl", [init(), ...stream].join("\n") + "\n");
  const { handle } = await engineFor(rig).start(rig.startOptions({ role }));
  const outcome = await outcomeOf(handle);
  return { outcome, argv: rig.fake.argv() };
}

describe("structured output through the engine", () => {
  it.each([PROPOSAL_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE])("%s: the command line carries the role's schema and the answer is read from structured_output", async (role) => {
    const { outcome, argv } = await run(role, [resultLine({ result: "", structured_output: ANSWER })]);
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1]!)).toEqual(structuredSchemaFor(role));
    expect(outcome.status).toBe("ok");
    expect(outcome.agentOutput).toEqual(ANSWER);
  });

  it("the structured answer wins over a text envelope in the same result", async () => {
    const { outcome } = await run(PROPOSAL_VERIFIER_ROLE, [resultLine({ result: TEXT_ENVELOPE({ category: "doc", claims: [] }), structured_output: ANSWER })]);
    expect(outcome.agentOutput).toEqual(ANSWER);
  });

  it("fallback: a result with no structured_output is still read from the text envelope", async () => {
    const { outcome } = await run(PROPOSAL_VERIFIER_ROLE, [resultLine({ result: TEXT_ENVELOPE({ category: "doc", claims: [] }) })]);
    expect(outcome.agentOutput).toEqual({ category: "doc", claims: [] });
  });

  it.each([null, "text", ["a"], 7])("fallback: a structured_output that is not an object (%j) is ignored and the text envelope decides", async (bad) => {
    const { outcome } = await run(PROPOSAL_VERIFIER_ROLE, [resultLine({ result: TEXT_ENVELOPE({ category: "doc", claims: [] }), structured_output: bad })]);
    expect(outcome.agentOutput).toEqual({ category: "doc", claims: [] });
  });

  it("a role with no fixed shape gets no flag and keeps the text path", async () => {
    const { outcome, argv } = await run("executor", [resultLine({ result: TEXT_ENVELOPE({ verdict: "done" }) })]);
    expect(argv).not.toContain("--json-schema");
    expect(outcome.agentOutput).toEqual({ verdict: "done" });
  });

  it("an oversized structured_output is not taken (same cap as the text envelope)", async () => {
    const huge = { category: "bug", claims: [], pad: "x".repeat(300 * 1024) };
    const { outcome } = await run(PROPOSAL_VERIFIER_ROLE, [resultLine({ result: "", structured_output: huge })]);
    expect(outcome.agentOutput).toBeUndefined();
  });
});

describe("a reviewer's structured answer through the engine", () => {
  beforeEach(() => void vi.stubEnv("FX_RUNNER_REVIEW_SCHEMA", "on"));
  afterEach(() => void vi.unstubAllEnvs());
  const written = (value: unknown): string => JSON.stringify({ type: "assistant", session_id: "sess-0001", message: { id: "m1", content: [{ type: "text", text: TEXT_ENVELOPE(value) }] } });

  it.each(["code-reviewer", "security-reviewer", "acceptance-tester"])("%s: the command line carries the review schema", async (role) => {
    const { outcome, argv } = await run(role, [resultLine({ result: "", structured_output: { verdict: "pass" } })]);
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1]!)).toEqual(reviewSchemaFor(role, "on"));
    expect(outcome.agentOutput).toEqual({ verdict: "pass" });
  });

  it("an earlier block is read with it, and a differing one makes it could-not-check", async () => {
    const same = await run("code-reviewer", [written({ verdict: "needs-fix", findings: ["x"] }), resultLine({ result: "", structured_output: { verdict: "needs-fix" } })]);
    expect(same.outcome.agentOutput).toEqual({ verdict: "needs-fix", findings: ["x"] });
    const differs = await run("code-reviewer", [written({ verdict: "needs-fix" }), resultLine({ result: "", structured_output: { verdict: "pass" } })]);
    expect(differs.outcome.agentOutput).toMatchObject({ verdict: "unverifiable", verdicts_differ: true });
  });

  it.each(["code-reviewer", "security-reviewer", "acceptance-tester"])("%s: prose with no structured answer is no verdict", async (role) => {
    const said = JSON.stringify({ type: "assistant", session_id: "sess-0001", message: { id: "m1", content: [{ type: "text", text: "All good, I would pass it." }] } });
    const { outcome } = await run(role, [said, resultLine({ result: "All good, I would pass it." })]);
    expect(outcome.agentOutput).toBeUndefined();
  });

  it("an error result with no structured answer gives none, whatever block it holds", async () => {
    const { outcome } = await run("code-reviewer", [resultLine({ is_error: true, subtype: "error_max_structured_output_retries", result: TEXT_ENVELOPE({ verdict: "pass" }) })]);
    expect(outcome.status).toBe("failed");
    expect(outcome.agentOutput).toBeUndefined();
  });

  it("switched on, a pass block alone is no verdict and a needs-fix block stands", async () => {
    expect((await run("code-reviewer", [resultLine({ result: TEXT_ENVELOPE({ verdict: "pass" }) })])).outcome.agentOutput).toBeUndefined();
    expect((await run("code-reviewer", [resultLine({ result: TEXT_ENVELOPE({ verdict: "needs-fix" }) })])).outcome.agentOutput).toEqual({ verdict: "needs-fix" });
  });

  it("a later result line with no structured answer leaves the earlier one; an unusable one or null is never a pass", async () => {
    const later = await run("code-reviewer", [resultLine({ result: "", structured_output: { verdict: "needs-fix" } }), written({ verdict: "pass" }), resultLine({ result: TEXT_ENVELOPE({ verdict: "pass" }) })]);
    expect(later.outcome.agentOutput).toMatchObject({ verdict: "unverifiable", verdicts_differ: true });
    const unusable = await run("code-reviewer", [resultLine({ result: TEXT_ENVELOPE({ verdict: "needs-fix" }), structured_output: "pass" })]);
    expect(unusable.outcome.agentOutput).toEqual({ verdict: "needs-fix" });
    for (const structured_output of ["pass", null]) {
      expect((await run("code-reviewer", [resultLine({ result: TEXT_ENVELOPE({ verdict: "pass" }), structured_output })])).outcome.agentOutput).toBeUndefined();
    }
    const kept = await run("code-reviewer", [resultLine({ result: "", structured_output: { verdict: "needs-fix" } }), resultLine({ result: "", structured_output: null })]);
    expect(kept.outcome.agentOutput).toEqual({ verdict: "needs-fix" });
  });

  it.each([undefined, "off", "1"])("the switch at %j is today's way: no flag, the block alone, the same arguments", async (switched) => {
    vi.stubEnv("FX_RUNNER_REVIEW_SCHEMA", switched);
    const { outcome, argv } = await run("code-reviewer", [resultLine({ result: TEXT_ENVELOPE({ verdict: "pass" }), structured_output: { verdict: "needs-fix" } })]);
    expect(argv).not.toContain("--json-schema");
    expect(outcome.status).toBe("ok");
    expect(outcome.agentOutput).toEqual({ verdict: "needs-fix" });
    // A role that was never asked for a structured answer gets the very same list of arguments, but for what names the job's own files.
    const other = await run("debater", [resultLine({ result: "" })]);
    const flags = (a: readonly string[]) => a.filter((x) => x.startsWith("--"));
    expect(flags(argv)).toEqual(flags(other.argv));
  });
});
