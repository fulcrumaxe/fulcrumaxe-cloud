import { describe, expect, it, vi } from "vitest";
import type { ResolvedSandboxRun, RunSurfaceLayers } from "@fx/github";
import { gateRunResolverBySurface } from "./surfaceGate";

/** D#893 PR-5c: the proxy's sandbox path is part of the pipeline surface, per account, and closed when the layers cannot be read. */

const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";

const run: ResolvedSandboxRun = { role: "executor", product: "team", installationId: 7, appKind: "team", owner: "acme", repo: "widgets" };

const layers = (accountId: string, account: string | null, env: string | null = null): RunSurfaceLayers => ({
  accountId,
  environmentRows: env === null ? [] : [{ surfaceKey: "pipeline", state: env }],
  accountRows: account === null ? [] : [{ surfaceKey: "pipeline", state: account }],
});

const gate = (read: (name: string) => Promise<RunSurfaceLayers | null>, deployEnv = "production", inner: (n: string) => Promise<ResolvedSandboxRun | null> = async () => run) =>
  gateRunResolverBySurface(inner, read, () => deployEnv);

describe("gh-proxy surface gate (D#893 PR-5c)", () => {
  it("refuses when the account's pipeline surface is off, even though the environment has it on", async () => {
    expect(await gate(async () => layers(ACCOUNT_A, "off", "on"))("sb")).toBeNull();
  });

  it("allows when the account has pipeline on, and carries the account id on the resolved run", async () => {
    expect(await gate(async () => layers(ACCOUNT_A, "on"))("sb")).toEqual({ ...run, accountId: ACCOUNT_A });
  });

  it("allows when the environment has it on and the account has no override; refuses at the production default with neither", async () => {
    expect(await gate(async () => layers(ACCOUNT_A, null, "on"))("sb")).toMatchObject({ accountId: ACCOUNT_A });
    expect(await gate(async () => layers(ACCOUNT_A, null))("sb")).toBeNull();
  });

  it("follows the catalogue default outside production when nothing is stored", async () => {
    // In staging the pipeline default is on: an account with nothing set keeps working, and an explicit off still refuses.
    expect(await gate(async () => layers(ACCOUNT_A, null), "staging")("sb")).toMatchObject({ accountId: ACCOUNT_A });
    expect(await gate(async () => layers(ACCOUNT_A, "off"), "staging")("sb")).toBeNull();
  });

  it("refuses when the surface cannot be read (the reader answers null)", async () => {
    expect(await gate(async () => null)("sb")).toBeNull();
  });

  it("refuses when the reader throws", async () => {
    expect(await gate(async () => { throw new Error("db down"); })("sb")).toBeNull();
  });

  it("does not read the layers for a name the run resolver refuses", async () => {
    const read = vi.fn(async () => layers(ACCOUNT_A, "on"));
    expect(await gate(read, "production", async () => null)("sb")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("a cross-account run: only the layers of the account the run names count, so another account's 'on' never opens it", async () => {
    // The reader is keyed by sandbox name and answers the run's own account. Two sandboxes, two accounts: A is on, B is off.
    const read = async (name: string): Promise<RunSurfaceLayers | null> => (name === "sb-a" ? layers(ACCOUNT_A, "on") : layers(ACCOUNT_B, "off"));
    const g = gate(read);
    expect(await g("sb-a")).toMatchObject({ accountId: ACCOUNT_A });
    expect(await g("sb-b")).toBeNull();
  });
});
