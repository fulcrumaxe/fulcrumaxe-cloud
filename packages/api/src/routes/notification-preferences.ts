import { z } from "zod";
import { ENGINE_NOTIFY_KINDS, type EngineNotifyKind } from "@fx/db/src/engineNotify.js";
import { readEngineNotifyPrefs, writeEngineNotifyPrefs } from "@fx/db/src/engineNotifyPrefs.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { RouteEntry } from "../registry.js";

/**
 * Engine email preferences (Engine Console phase 1, PR 6). One choice per person and per kind of engine event the 15-minute email can carry (a halt applied, an agent blocked, a gate
 * failed, a command not confirmed, a machine gone quiet). A kind with no stored choice is on. Only an owner or admin receives this mail, so only they can set it; a person reads and
 * writes their OWN choices only (row security keys the row to the session's user), and a token is refused: it is a setting of a person, never of a script.
 */
const kindFlags = Object.fromEntries(ENGINE_NOTIFY_KINDS.map((k) => [k, z.boolean()])) as Record<EngineNotifyKind, z.ZodBoolean>;
const response = z.object({ kinds: z.object(kindFlags).strict() });
const body = z
  .object(Object.fromEntries(ENGINE_NOTIFY_KINDS.map((k) => [k, z.boolean().optional()])) as Record<EngineNotifyKind, z.ZodOptional<z.ZodBoolean>>)
  .strict();

export const notificationPreferenceRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/notification-preferences/engine",
    operationId: "getEngineNotificationPreferences",
    summary: "Which engine events the caller gets by email",
    description: "Owner or admin, session only. One true or false per kind (`halt_applied`, `agent_blocked`, `gate_failed`, `command_not_confirmed`, `machine_quiet`); a kind never set reads true. These are the caller's own choices.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    responseSchema: response,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      return { kinds: await withTenant(ctx.pool, accountId, userId, (client) => readEngineNotifyPrefs(client)) };
    },
  },
  {
    method: "PUT",
    path: "/api/v1/notification-preferences/engine",
    operationId: "setEngineNotificationPreferences",
    summary: "Turn engine email kinds on or off for the caller",
    description: "Owner or admin, session only. Send only the kinds to change; the rest are left as they are. Turning a kind off stops that kind from the next email; it never affects anyone else. Answers every kind's current value.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    bodySchema: body,
    responseSchema: response,
    async handler(ctx, input) {
      const { accountId, userId } = ctx.principal;
      const changes = input.body as z.infer<typeof body>;
      return {
        kinds: await withTenant(ctx.pool, accountId, userId, async (client) => {
          await writeEngineNotifyPrefs(client, accountId, userId, changes);
          return readEngineNotifyPrefs(client);
        }),
      };
    },
  },
];
