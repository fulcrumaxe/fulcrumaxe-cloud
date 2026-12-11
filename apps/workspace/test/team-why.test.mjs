// apps/workspace/test/team-why.test.mjs
//
// The Console's "Why" table (apps/team/team-why.js). The code lists come from the protocol's own exports, never a hand copy, so a code added there with no sentence here fails
// this file. The links on the page are in e2e/team-console.spec.ts and e2e/team.spec.ts.
import { describe, expect, it } from "vitest";
import { BRIDGE_RECOVERED, BRIDGE_REFUSED, GATE_NAME, GATE_RESULT, HOST_STOPPED, NEUTRAL, REFUSAL, SPAWN_BLOCKED, toggleWhy, whyFor } from "../apps/team/team-why.js";
import { feedRows } from "../apps/team/team-console.js";
import { BRIDGE_REFUSAL_REASONS, GATE_NAMES, GATE_RESULTS, HOST_REASONS, SPAWN_BLOCKED_REASONS } from "../../../packages/runner-protocol/src/engineEvents.ts";
import { COMMAND_REFUSALS } from "../../../packages/runner-protocol/src/engineCommands.ts";

const one = (s) => typeof s === "string" && s.trim() !== "" && /[.]$/.test(s) && !/[\n]/.test(s);
const keys = (o) => Object.keys(o).sort();
const sorted = (a) => [...a].sort();

describe("every code in the protocol has a sentence and a next step", () => {
  const cases = [
    ["spawn_blocked", SPAWN_BLOCKED_REASONS, SPAWN_BLOCKED], ["host_stopped", HOST_REASONS, HOST_STOPPED], ["bridge_refused", BRIDGE_REFUSAL_REASONS, BRIDGE_REFUSED], ["refusal", COMMAND_REFUSALS, REFUSAL], ["gate", GATE_RESULTS, GATE_RESULT],
  ];
  it.each(cases)("%s: no code is missing, and the table holds none the protocol dropped", (group, codes, table) => {
    expect(codes.length).toBeGreaterThan(0);
    expect(codes.filter((c) => !Object.hasOwn(table, c))).toEqual([]);
    expect(keys(table)).toEqual(sorted(codes));
    for (const c of codes) {
      const w = whyFor(group, c, { gate: "ci_full" });
      expect([w.known, one(w.sentence), one(w.next)], group + ":" + c).toEqual([true, true, true]);
    }
  });
  it("every gate has a name", () => {
    expect(keys(GATE_NAME)).toEqual(sorted(GATE_NAMES));
  });
  it("the protocol lists are the ones the engine events accept (a spot check that the exports are not empty copies)", () => {
    expect(SPAWN_BLOCKED_REASONS).toContain("planned_prs");
    expect(HOST_REASONS).toContain("crash_loop");
    expect(COMMAND_REFUSALS).toContain("checkout_not_found");
    expect(GATE_RESULTS).toEqual(["pass", "fail", "error", "skipped"]);
    expect(BRIDGE_REFUSAL_REASONS).toContain("unsafe_manifest");
  });
});

describe("the runner's refusal of the engine (D#587 bug 78)", () => {
  it("says what the person sees on the machine and what to do, in the words of the other tables", () => {
    const w = whyFor("bridge_refused", "unsafe_manifest");
    expect(w.known).toBe(true);
    expect(w.sentence).toMatch(/can be changed by other users/);
    expect(w.sentence).toMatch(/won't start the engine/);
    expect(w.next).toMatch(/chmod go-w/);
    expect(w.next).toMatch(/reinstall the engine/);
    expect(w.next).toMatch(/looks again within seconds/);
    expect(one(BRIDGE_RECOVERED)).toBe(true);
  });
  it("gives each reason its own sentence and next step, and never echoes a word it does not know", () => {
    const seen = new Set(BRIDGE_REFUSAL_REASONS.map((c) => whyFor("bridge_refused", c).sentence));
    expect(seen.size).toBe(BRIDGE_REFUSAL_REASONS.length);
    for (const c of ["engine_install_is_group_writable", "bridge_version", "<img src=x onerror=alert(1)>", "constructor"]) {
      const w = whyFor("bridge_refused", c);
      expect([w.known, w.sentence, w.next], c).toEqual([false, NEUTRAL.sentence, NEUTRAL.next]);
    }
  });
});

describe("the words", () => {
  it("a gate's sentence names the gate and says how it ended", () => {
    expect(whyFor("gate", "fail", { gate: "security_review" }).sentence).toBe("The security review failed.");
    expect(whyFor("gate", "pass", { gate: "nope" }).sentence).toBe("The check passed.");
    expect(whyFor("gate", "skipped").sentence).toBe("The check was skipped.");
  });
  it("a code the table lacks, or a group it lacks, gets the neutral line and is not echoed", () => {
    for (const [g, c] of [["spawn_blocked", "dial_denied"], ["refusal", "<img src=x onerror=alert(1)>"], ["host_stopped", undefined], ["gate", 7], ["nope", "halted"], ["refusal", "constructor"], ["spawn_blocked", "__proto__"], ["constructor", "halted"]]) {
      const w = whyFor(g, c);
      expect([w.known, w.sentence, w.next], g + ":" + String(c)).toEqual([false, NEUTRAL.sentence, NEUTRAL.next]);
      expect(w.sentence + w.next).not.toContain("alert");
    }
  });
});

describe("opening and closing", () => {
  const fake = () => ({ btn: { v: "", setAttribute(k, v) { this.v = k + "=" + v; } }, region: { hidden: true, kids: [], replaceChildren(...k) { this.kids = k; } } });
  it("toggles, and `want` sets the state (so a rebuilt list can reopen what was open)", () => {
    const node = () => ({ className: "", appendChild() {}, addEventListener() {}, setAttribute() {} });
    globalThis.document = { createElement: node, createTextNode: node };
    globalThis.Node = class {};
    const { btn, region } = fake();
    expect(toggleWhy(btn, region, "refusal", "halted", undefined, true)).toBe(true);
    expect([region.hidden, btn.v, region.kids.length]).toEqual([false, "aria-expanded=true", 1]);
    expect(toggleWhy(btn, region, "refusal", "halted", undefined, true)).toBe(true);
    expect(toggleWhy(btn, region, "refusal", "halted")).toBe(false);
    expect([region.hidden, btn.v]).toEqual([true, "aria-expanded=false"]);
    expect(toggleWhy(btn, region, "refusal", "halted")).toBe(true);
  });
});

describe("the timeline rows that carry a Why link", () => {
  const it_ = (seq, kind, detail) => ({ session_id: "s", seq, ts: "2026-11-16T15:00:00.000Z", kind, detail });
  it("a blocked spawn, a stopped engine and a gate result do; a merge does not; a missing reason asks about no code", () => {
    const rows = feedRows([
      it_(5, "spawn_blocked", { role: "executor", reason: "budget" }), it_(4, "host_stopped", { reason: "halted" }), it_(3, "gate_receipt", { pr: 1, gate: "gate1", result: "error" }),
      it_(2, "merged", { pr: 1 }), it_(1, "host_stopped", {}),
    ]);
    expect(rows.map((r) => r.why)).toEqual([{ group: "spawn_blocked", code: "budget", gate: "" }, { group: "host_stopped", code: "halted", gate: "" }, { group: "gate", code: "error", gate: "gate1" }, null, { group: "host_stopped", code: "", gate: "" }]);
  });
});

describe("the timeline rows of the runner's refusal", () => {
  const it_ = (seq, kind, detail) => ({ session_id: "s", seq, ts: "2026-11-16T15:00:00.000Z", kind, detail });
  it("a refusal is a line with its Why link, and the recovery a line without one", () => {
    const rows = feedRows([it_(2, "bridge_recovered", {}), it_(1, "bridge_refused", { reason: "unsafe_manifest" })]);
    expect(rows.map((r) => r.text)).toEqual(["Runner uses the engine again", "Runner would not start the engine: unsafe_manifest"]);
    expect(rows.map((r) => r.why)).toEqual([null, { group: "bridge_refused", code: "unsafe_manifest", gate: "" }]);
  });
});
