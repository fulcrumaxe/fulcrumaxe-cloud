import { generateKeyPairSync, randomUUID } from "node:crypto";
import { ScalewayError, createScalewayClient, type ScalewayOptions } from "./client.js";

/** Every server the cloud creates carries the tag `fx-managed=1`; a server without it was not made by us. */
export const MANAGED_TAG = "fx-managed=1";
/** Names the account (its uuid) a server was made for, as `fx-account=<uuid>`. */
export const ACCOUNT_TAG_PREFIX = "fx-account=";

/** What checking a key found. `invalid`: Scaleway refused the key or project (401/403 on the read), or either is not shaped like a UUID. `read_only`: it reads but cannot manage SSH keys. `unreachable`: no answer we can rely on. */
export type ScalewayProbeResult = { verdict: "ok"; unlabelledServers: number } | { verdict: "invalid" | "read_only" | "unreachable" };
export interface ScalewayCredentialProbe { check(c: { secretKey: string; projectId: string }): Promise<ScalewayProbeResult> }
/** The zone the free read goes to, and the zones whose servers are counted. A zone that has no Elastic Metal answers an empty list or 404, and counts none. */
export const PROBE_ZONE = "fr-par-2";
export const COUNT_ZONES: readonly string[] = ["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-3", "pl-waw-2", "pl-waw-3"];

function throwawayPublicKey(): string {
  const x = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const raw = Buffer.from(x, "base64url");
  const field = (b: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]).toString("base64")} fx-probe`;
}

/**
 * Asks Scaleway what a key can do, before anything is saved, at no cost: a read (the first hourly offer in one zone), a write (one IAM SSH key `fx-probe-<uuid>` made in the
 * project and deleted again), and a list of the project's servers to count those we did not make. Nothing is ordered. The secret key stays in the client closure; no result carries it.
 * A key that was made but could not be deleted is `unreachable`: a delete is a write too, so the key is not proven, and the person tries again; the orphan is inert and named
 * `fx-probe-*` so a sweep can remove it. Not provable for free: that the key may create Elastic Metal servers (there is no free write call for that); the first create's 403 says so.
 */
export function createScalewayCredentialProbe(options: Omit<ScalewayOptions, "secretKey"> = {}, zones: readonly string[] = COUNT_ZONES): ScalewayCredentialProbe {
  return {
    async check({ secretKey, projectId }) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(projectId)) return { verdict: "invalid" };
      let client: ReturnType<typeof createScalewayClient>;
      try { client = createScalewayClient({ ...options, secretKey }); } catch {
        // fx-swallow-ok: a key the client refuses to hold is not one Scaleway issues; the error text is fixed and names no value
        return { verdict: "invalid" };
      }
      try {
        try { await client.verifyKey(PROBE_ZONE); } catch (e) {
          if (e instanceof ScalewayError && (e.code === "unauthorized" || e.code === "forbidden")) return { verdict: "invalid" };
          throw e;
        }
        let key: { id: string };
        try { key = await client.createSshKey({ name: `fx-probe-${randomUUID()}`, publicKey: throwawayPublicKey(), projectId }); } catch (e) {
          if (e instanceof ScalewayError && (e.code === "forbidden" || e.code === "unauthorized")) return { verdict: "read_only" };
          throw e;
        }
        for (let attempt = 0; ; attempt++) {
          try { await client.deleteSshKey(key.id); break; } catch (e) {
            if (attempt >= 1) throw e;
          }
        }
        let unlabelled = 0;
        for (const zone of zones) {
          let servers;
          try { servers = await client.listServers(zone, { projectId }); } catch (e) {
            if (e instanceof ScalewayError && e.code === "not_found") continue;
            throw e;
          }
          unlabelled += servers.filter((s) => !s.tags.includes(MANAGED_TAG)).length;
        }
        return { verdict: "ok", unlabelledServers: unlabelled };
      } catch {
        // fx-swallow-ok: every other failure (a network error, a rate limit, a shape we do not know) is "could not check"; nothing of the error is kept
        return { verdict: "unreachable" };
      }
    },
  };
}
