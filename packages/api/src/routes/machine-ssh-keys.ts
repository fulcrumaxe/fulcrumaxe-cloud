import { z } from "zod";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { ApiError } from "../errors.js";
import type { ServerCtx } from "../machines/servers.js";
import { addAccountSshKey, deleteAccountSshKey, listAccountSshKeys } from "../machines/sshKeys.js";
import { MAX_PUBLIC_KEY_CHARS } from "../machines/sshPublicKey.js";
import { mapError } from "./machine-credential.js";

/**
 * D#587: the SSH keys of the person's own Hetzner project, managed from the app. Every route is session-only (`principals` omitted: an API token gets 403) and owner or admin, like the
 * server routes, and opens the account's stored Hetzner token, so a key is only ever read, added or removed in that account's own Hetzner project. A key's id is Hetzner's number.
 * Only the PUBLIC key is ever sent here: the private half of a key made in the browser never reaches this API.
 */
const idParams = z.object({ id: z.string() });
const ID = /^[0-9]{1,15}$/;
const addBody = z.strictObject({ name: z.string().max(200), public_key: z.string().max(MAX_PUBLIC_KEY_CHARS * 2) });
export const sshKeySchema = z.object({ id: z.number().int().positive(), name: z.string(), fingerprint: z.string(), created: z.string() });
export const sshKeyListSchema = z.object({ keys: z.array(sshKeySchema) });
export const sshKeyDeleteSchema = z.object({ id: z.number().int().positive(), deleted: z.literal(true) });

const serverCtx = (ctx: RouteContext): ServerCtx => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId, role: ctx.principal.role } });
const NOT_CONNECTED = "With no Hetzner token connected the answer is 404 `not_connected`. `credential_invalid` means the stored token was refused; a `hetzner_*` code means Hetzner did not answer or refused.";

export const machineSshKeyRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/machine-ssh-keys",
    operationId: "listHetznerSshKeys",
    summary: "The SSH keys in the account's Hetzner project that a server can be made with",
    description: "Session only, owner or admin. Read from Hetzner on each call, newest first: the id, name, fingerprint and creation time of each key, never the key itself. Keys the app made for servers of an older version are not listed. " + NOT_CONNECTED,
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    sessionLimit: SESSION_LIMITS.machineSshKeyRead,
    responseSchema: sshKeyListSchema,
    async handler(ctx) {
      try {
        return { keys: await listAccountSshKeys(serverCtx(ctx)) };
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/machine-ssh-keys",
    operationId: "addHetznerSshKey",
    summary: "Add a public SSH key (with a name) to the account's Hetzner project",
    description:
      "Session only, owner or admin. `public_key` is one OpenSSH public key line: `ssh-ed25519`, or `ssh-rsa` with at least 3072 bits; anything else is 422 `invalid_ssh_key`. Only the public half is accepted and kept. " +
      "409 `ssh_key_exists` (Hetzner already has that key) or `ssh_key_limit` (the Hetzner project is full). Writes one `machine_credential.added` audit row naming the key id, name and fingerprint. " + NOT_CONNECTED,
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineSshKeyWrite,
    bodySchema: addBody,
    responseSchema: sshKeySchema,
    successStatus: 201,
    async handler(ctx, input) {
      const b = input.body as z.infer<typeof addBody>;
      try {
        return await addAccountSshKey(serverCtx(ctx), { name: b.name, publicKey: b.public_key });
      } catch (err) {
        throw mapError(err);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/v1/machine-ssh-keys/{id}",
    operationId: "deleteHetznerSshKey",
    summary: "Delete one SSH key from the account's Hetzner project",
    description:
      "Session only, owner or admin. Refused with 409 `ssh_key_in_use` while a server that is not deleted (stopped, being made, starting or ready) was made with the key. A key that is not in the account's Hetzner project is 404. " +
      "A malformed id is 400 `invalid_request`. Writes one `machine_credential.removed` audit row. " + NOT_CONNECTED,
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    sessionLimit: SESSION_LIMITS.machineSshKeyWrite,
    paramsSchema: idParams,
    responseSchema: sshKeyDeleteSchema,
    extraResponses: { "409": "Error `ssh_key_in_use`." },
    async handler(ctx, input) {
      const id = (input.params as { id: string }).id;
      if (!ID.test(id) || Number(id) < 1) throw new ApiError(400, "invalid_request", "the key id is not valid");
      try {
        return await deleteAccountSshKey(serverCtx(ctx), Number(id));
      } catch (err) {
        throw mapError(err);
      }
    },
  },
];
