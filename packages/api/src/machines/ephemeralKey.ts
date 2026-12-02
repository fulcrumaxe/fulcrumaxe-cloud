import { generateKeyPairSync } from "node:crypto";

/** The label every throwaway SSH key carries (beside the managed and account labels), so the orphan sweep can find one a crash left behind. */
export const EPHEMERAL_KEY_LABEL = "fx-ephemeral-key";

/**
 * A server made with no SSH key makes Hetzner set a root password and email it to the account owner. So a server is never made without a key: when the person chose none, one is
 * made here, in memory, for this one server. Only the PUBLIC half is returned. The private half goes out of scope when this function returns; it is never written, logged or
 * returned, so nobody can ever log in with it, and the key on the server is inert. The firewall stays closed either way.
 */
export function throwawayPublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(String(publicKey.export({ format: "jwk" }).x), "base64url");
  if (raw.length !== 32) throw new Error("throwawayPublicKey: unexpected key length");
  const field = (b: Buffer): Buffer => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]).toString("base64")}`;
}
