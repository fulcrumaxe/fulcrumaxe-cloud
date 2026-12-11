/**
 * D#587 (CWE-426): the link directory's expected owner is this process's own user, not whoever owns the state directory. A state directory owned by somebody else gets no link directory. The user id is
 * made to differ from the directory's owner by answering `os.userInfo()` with another number (a test cannot chown to another user without root).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ offset: 0 }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const userInfo = (...args: Parameters<typeof actual.userInfo>) => ({ ...actual.userInfo(...args), uid: actual.userInfo().uid + fake.offset });
  return { ...actual, userInfo, default: { ...actual, userInfo } };
});

const { SHIM_REFUSAL, prepareToolShims, shimDirOf } = await import("../../src/sandbox/toolShims.js");

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
function state(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxshimown-"));
  made.push(dir);
  const inner = path.join(dir, "state");
  mkdirSync(inner, { mode: 0o700 });
  return inner;
}
const tools = { bwrap: "/run/current-system/sw/bin/bwrap", socat: "/run/current-system/sw/bin/socat" };

describe("the link directory's owner is the process's user", () => {
  it("control: a state directory owned by this process's user gets its link directory", () => {
    fake.offset = 0;
    const dir = state();
    expect(prepareToolShims(dir, tools)).toEqual({ ok: true, dir: shimDirOf(dir) });
  });

  it("a state directory whose owner differs from the process's user is refused, and nothing is made in it", () => {
    fake.offset = 1;
    const dir = state();
    expect(prepareToolShims(dir, tools)).toEqual({ ok: false, reason: SHIM_REFUSAL });
    expect(existsSync(shimDirOf(dir))).toBe(false);
    fake.offset = 0;
  });
});
