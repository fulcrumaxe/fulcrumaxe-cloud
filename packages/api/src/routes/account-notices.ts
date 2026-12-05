import { z } from "zod";
import { NotFoundError } from "@fx/core/src/tenancy/errors.js";
import { dismissAccountNotice, listAccountNotices } from "@fx/db/src/accountNotices.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { RouteEntry } from "../registry.js";

/**
 * The Inbox's account notices (FU-562, migrations 1062 and 1169). A notice is a kind (`area.what`) and at most one id, never text: the app words it. Each owner or admin reads only their
 * OWN rows (row security keys the row to the session's account and user), and dismisses only their own; a notice of another person or account answers 404 exactly like one that does not
 * exist. Session only: a notice is addressed to a person, never to a script.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idParams = z.object({ id: z.string() });
const noticeSchema = z.object({
  id: z.string().uuid(),
  kind: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
  ref: z.string().uuid().nullable(),
  created_at: z.string(),
});
const listResponse = z.object({ notices: z.array(noticeSchema) });
const dismissResponse = z.object({ id: z.string().uuid(), dismissed: z.literal(true) });

export const accountNoticeRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/account/notices",
    operationId: "listAccountNotices",
    summary: "The caller's account notices that are still showing",
    description: "Owner or admin, session only. The caller's own notices that have not been dismissed, newest first (at most 100). Each is a `kind` such as `billing.engines_over_paid`, an optional `ref` id and the time it was posted; the app words it. Another person's notices are never listed.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    responseSchema: listResponse,
    async handler(ctx) {
      const { accountId, userId } = ctx.principal;
      return { notices: await withTenant(ctx.pool, accountId, userId, (client) => listAccountNotices(client)) };
    },
  },
  {
    method: "POST",
    path: "/api/v1/account/notices/{id}/dismiss",
    operationId: "dismissAccountNotice",
    summary: "Dismiss one of the caller's account notices",
    description: "Owner or admin, session only. Takes the notice off the caller's Inbox; nobody else's copy changes. Dismissing a notice again answers 200 the same way. A notice that does not exist, or belongs to another person or account, answers 404 `not_found`.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    responseSchema: dismissResponse,
    async handler(ctx, input) {
      const id = input.params.id!;
      if (!UUID_RE.test(id)) throw new NotFoundError(`notice ${id} not found`);
      const { accountId, userId } = ctx.principal;
      const done = await withTenant(ctx.pool, accountId, userId, (client) => dismissAccountNotice(client, id));
      if (!done) throw new NotFoundError(`notice ${id} not found`);
      return { id, dismissed: true as const };
    },
  },
];
