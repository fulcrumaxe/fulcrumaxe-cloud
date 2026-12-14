import { describe, expect, it } from "vitest";
import { createScalewayCredentialProbe } from "../src/probe.js";
import { OTHER_KEY, PROJECT, SECRET, U, ZONE, useRig } from "./helpers/harness.js";

const rig = useRig();
const probe = (zones: readonly string[] = [ZONE]) => createScalewayCredentialProbe(rig.opts(), zones);
const methods = (): string => rig.world.requests.map((r) => `${r.method} ${r.path.split("?")[0]}`).join("\n");

describe("credential probe", () => {
  it("is ok for a working key, makes and deletes one throwaway key, orders nothing, and counts servers we did not make", async () => {
    rig.world.state.servers.push({ id: U(0xd, 70), project_id: PROJECT, name: "theirs", offer_id: U(0xa, 1), zone: ZONE, status: "ready", tags: [], protected: false, ips: [], install: null });
    rig.world.state.servers.push({ id: U(0xd, 71), project_id: PROJECT, name: "ours", offer_id: U(0xa, 1), zone: ZONE, status: "ready", tags: ["fx-managed=1"], protected: false, ips: [], install: null });
    expect(await probe().check({ secretKey: SECRET, projectId: PROJECT })).toEqual({ verdict: "ok", unlabelledServers: 1 });
    expect(rig.world.state.sshKeys).toHaveLength(0);
    expect(methods()).not.toMatch(/POST .*\/servers/);
    expect(methods()).toContain("POST /iam/v1alpha1/ssh-keys");
    expect(methods()).toMatch(/DELETE \/iam\/v1alpha1\/ssh-keys\//);
    expect(JSON.stringify(rig.world.requests.map((r) => r.body))).not.toContain(SECRET);
  });
  it("is invalid for a key Scaleway refuses, a project it does not cover, and malformed input (no network for the last)", async () => {
    expect(await probe().check({ secretKey: OTHER_KEY, projectId: PROJECT })).toEqual({ verdict: "invalid" });
    rig.world.failNext.push({ status: 403, type: "permissions_denied" });
    expect(await probe().check({ secretKey: SECRET, projectId: PROJECT })).toEqual({ verdict: "invalid" });
    const n = rig.world.requests.length;
    expect(await probe().check({ secretKey: SECRET, projectId: "not-a-uuid" })).toEqual({ verdict: "invalid" });
    expect(await probe().check({ secretKey: "short", projectId: PROJECT })).toEqual({ verdict: "invalid" });
    expect(rig.world.requests.length).toBe(n);
  });
  it("is read_only when the key can read but not manage SSH keys", async () => {
    rig.world.readOnlyTokens.add(SECRET);
    expect(await probe().check({ secretKey: SECRET, projectId: PROJECT })).toEqual({ verdict: "read_only" });
  });
  it("is unreachable when Scaleway cannot be reached, errors out, or the throwaway key cannot be deleted", async () => {
    rig.world.failNext.push({ status: 503 }, { status: 503 }, { status: 503 });
    expect(await probe().check({ secretKey: SECRET, projectId: PROJECT })).toEqual({ verdict: "unreachable" });
    rig.world.failNext.length = 0;
    rig.world.failNext.push({ method: "DELETE", status: 500 }, { method: "DELETE", status: 500 });
    expect(await createScalewayCredentialProbe(rig.opts({ maxRetries: 0 }), [ZONE]).check({ secretKey: SECRET, projectId: PROJECT })).toEqual({ verdict: "unreachable" });
    expect(rig.world.state.sshKeys).toHaveLength(1);
    expect(rig.world.state.sshKeys[0]!.name).toMatch(/^fx-probe-/);
  });
  it("does not carry the key out in any result", async () => {
    expect(JSON.stringify(await probe().check({ secretKey: SECRET, projectId: PROJECT }))).not.toContain(SECRET);
  });
});
