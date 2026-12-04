import { ACCOUNT_LABEL, HetznerError, MANAGED_LABEL, MANAGED_LABEL_VALUE, type SshKey } from "@fx/hetzner";
import { reportError } from "@fx/telemetry";
import { withTenant } from "@fx/db/src/withTenant.js";
import { ApiError } from "../errors.js";
import { EPHEMERAL_KEY_LABEL } from "./ephemeralKey.js";
import { parseOpenSshPublicKey } from "./sshPublicKey.js";
import { toApiError, withHetznerClient, type ServerCtx } from "./servers.js";

/**
 * D#587: the SSH keys of the person's Hetzner project, managed from this app. Every call opens the account's own stored Hetzner token (so a key is only ever read, added or removed in
 * that account's own Hetzner project) and returns fixed fields: the id, the name, the fingerprint and the creation time, never the public key text and never anything Hetzner said.
 *
 * A key the app made for a server of an older version (labelled `fx-ephemeral-key`) is never listed, chosen or deleted here. A key is refused for deletion while a server that is not
 * deleted was made with it (that server's `provider_ssh_key_id`): deleting it would not lock the person out of a running server, but a stopped server starts again with the same key.
 * The guard reads our own rows and Hetzner is then asked to delete; a create that picks the key in the gap between the two finds it gone at the server create and is undone whole.
 */
export interface SshKeyView { id: number; name: string; fingerprint: string; created: string }

const NAME_MAX = 64;
const NAME_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ._@-";
/** A plain label: letters, digits, spaces and . _ @ - only, 1 to 64 characters. Returns the trimmed name, or null. */
export function cleanKeyName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > NAME_MAX) return null;
  for (const ch of name) if (!NAME_CHARS.includes(ch)) return null;
  return name;
}

const isOurThrowaway = (k: SshKey): boolean => EPHEMERAL_KEY_LABEL in k.labels;
const viewOf = (k: SshKey): SshKeyView => ({ id: k.id, name: k.name, fingerprint: k.fingerprint, created: k.created });
const audit = (ctx: ServerCtx, action: "machine_credential.added" | "machine_credential.removed", k: SshKeyView): Promise<unknown> =>
  withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, (c) =>
    c.query("SELECT audit_write($1, $2::jsonb)", [action, JSON.stringify({ kind: "ssh_key", key_id: String(k.id), name: k.name, fingerprint: k.fingerprint })]));

/** The keys of the person's Hetzner project that the person can choose, newest first (never the app's own throwaway keys of an older version). */
export async function listAccountSshKeys(ctx: ServerCtx): Promise<SshKeyView[]> {
  try {
    const keys = await withHetznerClient(ctx, (c) => c.listSshKeys());
    return keys.filter((k) => !isOurThrowaway(k)).sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : b.id - a.id)).map(viewOf);
  } catch (e) {
    throw toApiError(e);
  }
}

export async function addAccountSshKey(ctx: ServerCtx, input: { name: unknown; publicKey: unknown }): Promise<SshKeyView> {
  const name = cleanKeyName(input.name);
  if (name === null) throw new ApiError(422, "invalid_request", "Give the key a name of up to 64 letters, digits, spaces and . _ @ -");
  const parsed = parseOpenSshPublicKey(input.publicKey);
  if (!parsed.ok) throw new ApiError(422, "invalid_ssh_key", "That isn't a usable public key. Paste one line that starts with ssh-ed25519, or ssh-rsa with at least 3072 bits", [{ path: "public_key", code: "invalid_ssh_key" }]);
  let made: SshKey;
  try {
    made = await withHetznerClient(ctx, (c) => c.createSshKey({ name, publicKey: parsed.line, labels: { [MANAGED_LABEL]: MANAGED_LABEL_VALUE, [ACCOUNT_LABEL]: ctx.principal.accountId } }));
  } catch (e) {
    if (e instanceof HetznerError && e.code === "uniqueness_error") throw new ApiError(409, "ssh_key_exists", "That key is already in your Hetzner project");
    if (e instanceof HetznerError && e.code === "resource_limit_exceeded") throw new ApiError(409, "ssh_key_limit", "Your Hetzner project has reached its SSH key limit. Delete a key you no longer use, then add this one");
    throw toApiError(e);
  }
  const view = viewOf(made);
  try {
    await audit(ctx, "machine_credential.added", view);
  } catch (e) {
    // No key without its audit row: the key just made is taken back out, and the original error is the answer.
    await withHetznerClient(ctx, (c) => c.deleteSshKey(made.id)).catch((u: unknown) => reportError(u, { stage: "machine_ssh_key.add_undo", route: "/api/v1/machine-ssh-keys" }));
    throw e;
  }
  return view;
}

export async function deleteAccountSshKey(ctx: ServerCtx, id: number): Promise<{ id: number; deleted: true }> {
  const { accountId, userId } = ctx.principal;
  const inUse = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query(
    "SELECT 1 FROM managed_servers WHERE account_id = $1 AND provider_ssh_key_id = $2 AND status <> 'deleted' LIMIT 1", [accountId, String(id)])).rowCount);
  if (inUse) throw new ApiError(409, "ssh_key_in_use", "A server uses this key. Delete that server first, then you can delete the key");
  let key: SshKey | undefined;
  try {
    key = await withHetznerClient(ctx, async (c) => {
      const found = (await c.listSshKeys()).find((k) => k.id === id && !isOurThrowaway(k));
      if (found) await c.deleteSshKey(id);
      return found;
    });
  } catch (e) {
    throw toApiError(e);
  }
  if (key === undefined) throw new ApiError(404, "not_found", "no such SSH key");
  try {
    await audit(ctx, "machine_credential.removed", viewOf(key));
  } catch (e) {
    // The key is already gone at Hetzner; telling the person it failed would be wrong. The missing audit row is reported.
    reportError(e, { stage: "machine_ssh_key.delete_audit", route: "/api/v1/machine-ssh-keys" });
  }
  return { id, deleted: true };
}
