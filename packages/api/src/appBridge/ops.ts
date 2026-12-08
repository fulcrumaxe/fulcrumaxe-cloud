import type { Target } from "@fx/features/src/surfaceClassification.js";
import { MODEL_CALL_OP } from "./modelCaps.js";
import { effectivePrincipals, type RouteEntry, type Scope } from "../registry.js";

/**
 * Forge workspace apps (FA-05a): the per-op table of the apps bridge. It is the one place that says which calls an app may make, what each needs and which route
 * answers it. It is a module of its own, not `routeSurfaces.ts`, because that map classes the runs and repos reads as `always` while an app's call to them needs
 * the pipeline surface.
 *
 * Three classes:
 *   - `dispatch`: the server runs the named inner route (see bridge.ts for how and as whom).
 *   - `relay` (FA-14): `backend.fetch`. The server calls no route; it queues the call for the install's backend on the installer's machine (relay.ts).
 *   - `confirm`: the server never calls a route. The shell draws its own confirmation and, once the person agrees, makes the person's own call from shell code. The
 *     endpoint answers a `confirm` op with `op_not_allowed`, and the table may never give one an `operationId`.
 *   - `model` (AR-04): the one gateway model call, run by the bridge itself on the account's own key (see model.ts). It names no inner route and is held to the fixed
 *     limits in modelCaps.ts.
 *
 * What is NOT here, on purpose: `listRunEvents` (it returns raw run payload, which no app may read, and it streams), `getUsage` and `getStats` (their answers carry
 * spend and price figures), so `usage:read` maps to no op and is never offered. `identity.token` arrives with tier A.
 *
 * The Forge engine ops (FA-06) are the engine surface's own read routes under their own scopes: `engine.timeline` (the Console timeline), `engine.listRepos` and
 * `engine.getRepo` (the ticked repos with status and last heartbeat). They are not aliases of `repos.*`, which read the plain repo list.
 */
export interface OpRow {
  op: string;
  cls: "dispatch" | "confirm" | "model" | "relay";
  /** The app scope the owner approved at install time. */
  scope: string;
  /** The inner route (dispatch only). */
  operationId?: string;
  /**
   * The route a confirmed call runs (confirm only). The relay endpoint never reaches it (`op_not_allowed`); only the confirm endpoint does, with a session, after the
   * person's click. It must be session-only: a route that lists `token` is refused by the registry walk.
   */
  route?: string;
  surface: Target;
  writes: boolean;
  /** Path parameters the app names in `args`. */
  params: readonly string[];
  /** Where the remaining `args` go: the inner route's query, its body, or nowhere. */
  input: "query" | "body" | "none";
  /** The only other argument names accepted. Anything else is `invalid_request`. */
  inputKeys: readonly string[];
}

const LIST = ["limit", "cursor"] as const;
const read = (op: string, scope: string, operationId: string, surface: Target, params: readonly string[] = [], inputKeys: readonly string[] = []): OpRow => ({
  op, cls: "dispatch", scope, operationId, surface, writes: false, params, input: inputKeys.length > 0 ? "query" : "none", inputKeys,
});

export const OP_TABLE: readonly OpRow[] = [
  read("runs.list", "runs:read", "listRuns", "pipeline", [], ["work_item_id", "status", "role", ...LIST]),
  read("runs.get", "runs:read", "getRun", "pipeline", ["id"]),
  read("work_items.list", "work_items:read", "listWorkItems", "pipeline", [], ["repo_id", "stage", "sort", ...LIST]),
  read("work_items.get", "work_items:read", "getWorkItem", "pipeline", ["id"]),
  read("work_items.timeline", "work_items:read", "getWorkItemTimeline", "pipeline", ["id"]),
  read("repos.list", "repos:read", "listRepos", "engine", [], [...LIST]),
  read("repos.get", "repos:read", "getRepo", "engine", ["id"]),
  read("discussions.list", "discussions:read", "listDiscussions", "pipeline", [], [...LIST]),
  read("discussions.get", "discussions:read", "getDiscussion", "pipeline", ["id"]),
  read("discussions.comments", "discussions:read", "listComments", "pipeline", ["id"], [...LIST]),
  { op: "work_items.setPriority", cls: "dispatch", scope: "work_items:write", operationId: "setWorkItemPriority", surface: "pipeline", writes: true, params: ["id"], input: "body", inputKeys: ["priority", "move"] },
  { op: "runs.cancel", cls: "dispatch", scope: "runs:cancel", operationId: "cancelRun", surface: "pipeline", writes: true, params: ["id"], input: "none", inputKeys: [] },
  { op: "discussions.postComment", cls: "dispatch", scope: "comments:write", operationId: "postComment", surface: "pipeline", writes: true, params: ["id"], input: "body", inputKeys: ["body", "reply_to_id"] },
  // AR-04: no inner route. The arguments are checked by model.ts, not by a route schema.
  { op: MODEL_CALL_OP, cls: "model", scope: "model:call", surface: "always", writes: false, params: [], input: "none", inputKeys: ["prompt", "system", "max_tokens"] },
  // Tier D only: scope `backend:call`, which the owner approves with the manifest's backend block. Audited like a write (the backend may change something).
  { op: "backend.fetch", cls: "relay", scope: "backend:call", surface: "apps", writes: true, params: [], input: "none", inputKeys: ["method", "path", "body"] },
  read("engine.timeline", "engine:timeline:read", "listEngineTimeline", "engine", ["id"], [...LIST]),
  read("engine.listRepos", "engine:repos:read", "listEngineRepos", "engine"),
  read("engine.getRepo", "engine:repos:read", "getEngineRepo", "engine", ["id"]),
  // The relay endpoint refuses this one. The shell draws the card and, on the person's click, calls the confirm endpoint (bridge.ts `callEngineCommand`), which runs `route`.
  { op: "engine.command", cls: "confirm", scope: "engine:commands:send", route: "issueEngineCommand", surface: "engine", writes: true, params: [], input: "none", inputKeys: [] },
];

const BY_OP = new Map(OP_TABLE.map((r) => [r.op, r]));
export const opRow = (op: string): OpRow | undefined => BY_OP.get(op);

/**
 * The token scope each app scope narrows (the inner route lists it). Invariant, checked by a walk over the registry in the tests: every dispatch op's inner route lists
 * `token` and carries exactly this scope. That marks the route as API-safe; the narrowing itself is the bridge's own app-scope check, made before dispatch.
 */
export const TOKEN_SCOPE_OF: Readonly<Record<string, Scope>> = {
  "runs:read": "read",
  "work_items:read": "read",
  "repos:read": "read",
  "engine:timeline:read": "read",
  "engine:repos:read": "read",
  "discussions:read": "read",
  "work_items:write": "work_items:write",
  "runs:cancel": "runs:cancel",
  "comments:write": "discussions:write",
};

/** The command kinds an app may ask for. An approval sentence (`answer_ask`) is not one: the person must see what an ask is before answering it, which a card cannot show. */
export const APP_COMMAND_KINDS: readonly string[] = ["start_day", "pause_loop", "resume_loop", "set_dial", "request_spawn", "stop_agent"];

/** The op name format the audit table also checks. */
export const OP_NAME_RE = /^[a-z][a-z_]*(\.[A-Za-z][A-Za-z_]*)+$/;

/**
 * The registry walk: what must hold between a table and the route registry, for any table handed in (the tests also hand in a planted bad one). Returns the
 * violations; empty means sound. A route that is session-only, or that needs a recent sign-in, is not API-safe and fails here.
 */
export function validateOpTable(rows: readonly OpRow[], routes: readonly Pick<RouteEntry, "operationId" | "principals" | "scope" | "method" | "startsRun">[]): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.op)) bad.push(`${r.op}: listed twice`);
    seen.add(r.op);
    if (!OP_NAME_RE.test(r.op)) bad.push(`${r.op}: not a valid op name`);
    if (r.scope === "usage:read") bad.push(`${r.op}: usage:read maps to no op`);
    if (r.cls === "confirm" || r.cls === "model" || r.cls === "relay") {
      if (r.operationId !== undefined) bad.push(`${r.op}: a ${r.cls} op names a route`);
      if (r.cls === "model" && r.writes) bad.push(`${r.op}: a model op is not a write`);
      if (r.cls === "confirm" && r.route !== undefined) {
        const target = routes.find((x) => x.operationId === r.route);
        if (target === undefined) bad.push(`${r.op}: no route ${r.route}`);
        else if (effectivePrincipals(target).includes("token")) bad.push(`${r.op}: ${r.route} lists token (a confirmed call must be session only)`);
      }
      continue;
    }
    const entry = routes.find((x) => x.operationId === r.operationId);
    if (entry === undefined) {
      bad.push(`${r.op}: no route ${String(r.operationId)}`);
      continue;
    }
    if (!effectivePrincipals(entry).includes("token")) bad.push(`${r.op}: ${entry.operationId} does not list token (not API-safe)`);
    if (entry.scope !== TOKEN_SCOPE_OF[r.scope]) bad.push(`${r.op}: ${entry.operationId} scope ${String(entry.scope)} is not the one ${r.scope} maps to`);
    if (entry.startsRun === true) bad.push(`${r.op}: ${entry.operationId} starts a run`);
    if (r.writes !== (entry.method !== "GET")) bad.push(`${r.op}: writes flag disagrees with ${entry.method}`);
  }
  return bad;
}
