import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { ExecutionRun, ExecutionTarget } from "@fx/runner";
import { guardWorkdir } from "../src/compositionRoot.js";

/**
 * The registry holds wrapped targets, so whatever the wrapper does not forward does not exist for any caller. The member list is read from the interface's own
 * source, so a member added there is checked here without anyone editing a list.
 */
const INTERFACE_SOURCE = new URL("../../runner/src/executionTarget.ts", import.meta.url);

function interfaceMembers(): { name: string; optional: boolean }[] {
  const file = ts.createSourceFile("executionTarget.ts", readFileSync(INTERFACE_SOURCE, "utf8"), ts.ScriptTarget.ES2022, true);
  const found = file.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === "ExecutionTarget");
  if (!found) throw new Error("ExecutionTarget interface not found");
  return found.members.map((m) => ({ name: (m.name as ts.Identifier).text, optional: m.questionToken !== undefined }));
}

const MEMBERS = interfaceMembers();
const METHODS = MEMBERS.filter((m) => m.name !== "runtime");
/** Deliberately not forwarded (see `guardWorkdir`): `admit` does the refusing until every caller handles a precheck refusal. */
const WITHHELD = "precheck";
const FORWARDED = METHODS.filter((m) => m.name !== WITHHELD);

type Call = { name: string; self: unknown; args: unknown[] };

/** A class instance with the named members on its prototype, each recording the `this` it ran with. */
function classTarget(names: string[]): { target: ExecutionTarget; calls: Call[] } {
  const calls: Call[] = [];
  class Fake {
    readonly runtime = "production";
  }
  for (const name of names) {
    Object.defineProperty(Fake.prototype, name, {
      value(this: unknown, ...args: unknown[]) {
        calls.push({ name, self: this, args });
        return name === "forRole" ? this : Promise.resolve(name);
      },
    });
  }
  return { target: new Fake() as unknown as ExecutionTarget, calls };
}

type Methods = Record<string, (...args: unknown[]) => unknown>;
const run = (workdir?: string) => ({ id: "r1", role: "executor", workdir }) as unknown as ExecutionRun;

describe("guardWorkdir", () => {
  it("reads the whole interface", () => {
    expect(MEMBERS.map((m) => m.name)).toEqual(expect.arrayContaining(["runtime", "dispatch", "resume", "followSlice", "settleIfLost", "settleAttachLost", "revisitSavedMeter"]));
  });

  it.each(FORWARDED)("forwards $name to the target, bound to it", async ({ name }) => {
    const { target, calls } = classTarget(METHODS.map((m) => m.name));
    const wrapped = guardWorkdir(target) as unknown as Methods;
    expect(typeof wrapped[name]).toBe("function");
    await wrapped[name]!(run(), {} as PoolClient);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name });
    expect(calls[0]!.self).toBe(target);
  });

  it("withholds precheck, from the wrapper and from what its forRole hands out", () => {
    expect(METHODS.map((m) => m.name)).toContain(WITHHELD);
    const wrapped = guardWorkdir(classTarget(METHODS.map((m) => m.name)).target);
    for (const t of [wrapped, wrapped.forRole!("executor")]) expect(WITHHELD in t).toBe(false);
  });

  it("keeps the runtime and leaves a member the target lacks absent", () => {
    const required = METHODS.filter((m) => !m.optional).map((m) => m.name);
    const wrapped = guardWorkdir(classTarget(required).target);
    expect(wrapped.runtime).toBe("production");
    expect(Object.keys(wrapped).sort()).toEqual(["runtime", ...required.filter((n) => n !== WITHHELD)].sort());
    for (const { name } of METHODS.filter((m) => m.optional)) expect(name in wrapped, name).toBe(false);
  });

  it.each(["dispatch", "resume"])("%s refuses a workdir inside the agent config directory before the target is called", async (name) => {
    const { target, calls } = classTarget(METHODS.map((m) => m.name));
    for (const wrapped of [guardWorkdir(target), guardWorkdir(target).forRole!("executor")]) {
      await expect((wrapped as unknown as Methods)[name]!(run("/fx/agent-config/x"), null) as Promise<unknown>).rejects.toThrow(/agent config/);
    }
    expect(calls.filter((c) => c.name === name)).toEqual([]);
  });
});
