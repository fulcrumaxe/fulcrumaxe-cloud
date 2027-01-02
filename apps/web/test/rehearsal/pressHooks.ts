/**
 * A person who presses at one moment of a normal round, once or twice close together, as hooks on the shared driver, and then does what the product offers until
 * the item is merged or closed. Every press goes through the app's dispatcher as the signed-in owner (rights check, body validation, repeat key); a refusal with
 * a code of its own is a fair answer, anything else fails the run.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { approveSpecs, type Hooks, type Rig, type State } from "./drive";

export type Press = "approve_proposal" | "approve_spec" | "stop" | "build_again" | "changes" | "raise" | "lower" | "lower_a_little";
/** `building`, `reviewing` and `fixing`: while that agent is still working. */
/** `waiting_ci`: the fixed version is published and reviewed, and CI on the public pull request has not finished. */
export type Moment = "start" | "spec" | "building" | "reviewing" | "fixing" | "waiting_ci";

export interface PressRow {
  row: string;
  moment: Moment;
  presses: readonly Press[];
  /** The two presses are sent at the same moment, not one after the other. */
  together?: boolean;
  /** What each press must be answered, in the order of `presses`. */
  says: readonly string[];
  /** What the presses must have done, read after the round. */
  did: Effect;
  /** What the person must have had to press afterwards, by name, before the item merged. */
  follows?: readonly string[];
  /** The way forward the card must offer after the row's presses, beside closing the item. */
  offers?: "build_again" | "continue_review";
  /** The last version built must be the one merged. */
  lastBuildMerged?: boolean;
}

/** The limit a person raises to, the one the next agent cannot start under, and a lower one that still holds the round. */
export const RAISED_USD = 300;
const LOW_USD = 0.01;
export const LOWERED_USD = 150;
/** Steps in which nothing changed before the person looks at the card, when no job of the item is waiting, and when one still is. */
const IDLE = 6;
const LONG_IDLE = 20;
const LOOKS = 5;

/** What the app answered one press: the text of `pressed`, and the body of the answer. */
export interface Answer {
  said: string;
  data: Record<string, unknown>;
}

export interface Seen {
  rig: Rig;
  log: PressLog;
  /** The one work item. */
  item: { id: string; stage: string; envelope_id: string | null };
}
export type Effect = (seen: Seen) => Promise<void>;

export interface PressLog {
  /** What each press of the row was answered, once they were made. */
  pressed?: string[];
  answers: Answer[];
  /** What the person did afterwards, from what the product offered. */
  followed: string[];
  /** Where the card or the product did not hold up. */
  faults: string[];
  /** The card's buttons each time the person looked at it. */
  offered: string[][];
  /** What every build was given to work from. */
  builds: string[];
}

/** What a person's change requests say, one text per press: a build that has only one of them is told apart. */
export const NOTES = ["Say a little more in the comment.", "Name the file in the comment."] as const;

interface Item {
  id: string;
  stage: string;
  envelope_id: string | null;
}

/** The work items of the approved proposal. The account is seeded with rows of its own, and the approval leaves a closed `issue` row beside the item. */
export const theItems = async (rig: Rig): Promise<Item[]> =>
  (await rig.db.admin.query<Item>("SELECT id, stage, envelope_id FROM work_items WHERE account_id = $1 AND id <> $2 AND title LIKE 'ITEM-%' AND kind <> 'issue'", [rig.account.accountId, rig.account.workItemId])).rows;
const theItem = async (rig: Rig): Promise<Item | undefined> => (await theItems(rig))[0];

const platformPools = new WeakMap<Rig, Pool>();

/** One request of the signed-in owner, through the dispatcher the app's API routes go through. */
async function send(rig: Rig, method: "POST" | "PUT", path: string, body?: unknown): Promise<Answer> {
  const { handleApiRequest } = await import("../../../../packages/api/src/handler.js");
  const { ROUTES } = await import("../../../../packages/api/src/routes/index.js");
  let platform = platformPools.get(rig);
  if (!platform) platformPools.set(rig, (platform = rig.db.createPool(rig.db.pg.platformOpsUrl)));
  const { accountId, userId } = rig.account;
  const headers: Record<string, string> = { cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId, userId })}` };
  // As the screens send them: a POST carries a repeat key; the limit's PUT refuses one.
  if (method === "POST") headers["idempotency-key"] = randomUUID();
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await handleApiRequest(new Request(`http://localhost/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), rig.db.appPool, platform, ROUTES);
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status < 300) return { said: "accepted", data };
  if (res.status < 500) return { said: `refused ${(data.error as { code?: string } | undefined)?.code}`, data };
  throw new Error(`${method} ${path} answered ${res.status}: ${JSON.stringify(data)}`);
}

/** The person merges the open public pull request on GitHub. */
async function mergeOnGitHub(rig: Rig): Promise<string> {
  const pull = rig.code.pulls.find((p) => p.state === "open");
  if (!pull) return "refused no_public_pull_request";
  const answer = await rig.github.request({ method: "PUT", path: `/repos/${rig.publicName}/pulls/${pull.number}/merge`, body: { merge_method: "squash" } });
  return answer.status === 200 ? "accepted" : `refused ${answer.status}`;
}

/** `nth` is the press's place in its row. */
async function doPress(rig: Rig, press: Press, nth = 0): Promise<Answer> {
  const none = (why: string): Answer => ({ said: `refused ${why}`, data: {} });
  if (press === "approve_proposal") {
    const { id, work_item_id } = (await rig.db.admin.query<{ id: string; work_item_id: string }>("SELECT id, work_item_id FROM proposals WHERE account_id = $1 ORDER BY discussion_number DESC LIMIT 1", [rig.account.accountId])).rows[0]!;
    const answer = await send(rig, "POST", `/proposals/${id}/approve`, { amount_usd: 200 });
    // The item the proposal was linked to when the person pressed: the link moves on to the item's root later.
    return { said: answer.said, data: { ...answer.data, linked_before: work_item_id } };
  }
  const item = await theItem(rig);
  if (!item) return none("no_item");
  if (press === "approve_spec" || press === "build_again") {
    rig.specApproved.add(item.id);
    return send(rig, "POST", `/work-items/${item.id}/approve`, {});
  }
  if (press === "stop") return send(rig, "POST", `/work-items/${item.id}/cancel`);
  if (press === "changes") return send(rig, "POST", `/work-items/${item.id}/request-changes`, { note: NOTES[nth] });
  if (item.envelope_id === null) return none("no_limit_yet");
  return send(rig, "PUT", `/envelopes/${item.envelope_id}`, { amount_usd: press === "raise" ? RAISED_USD : press === "lower" ? LOW_USD : LOWERED_USD });
}

/** What the product offers the owner on an item nothing is happening to, pressed. An offered button that is refused is a fault of the card. */
async function followCard(rig: Rig, item: Item, log: PressLog): Promise<void> {
  const { getWorkItemActivity } = await import("../../../../packages/core/src/work-items/activity.js");
  const card = await getWorkItemActivity({ pool: rig.press.pool, principal: { accountId: rig.account.accountId, userId: rig.account.userId, role: "owner" } }, item.id);
  const offered: readonly string[] = card.actions;
  log.offered.push([...offered]);
  const tried = (name: string) => log.followed.filter((f) => f.startsWith(`${name}:`)).length;
  const press = async (name: string, answer: Promise<string>) => {
    const said = await answer;
    log.followed.push(`${name}: ${said} (at ${item.stage})`);
    rig.did.push(`person presses ${name}: ${said}`);
    if (said !== "accepted") log.faults.push(`the card offered ${name} at ${item.stage}; the press was ${said}`);
  };
  // The card may say what to do on GitHub first: the person does that too, on the pull request the card links.
  const open = rig.code.pulls.find((p) => p.state === "open");
  if (open && JSON.stringify(card).includes("Close that pull request on GitHub") && !tried("close the pull request on GitHub")) {
    const answer = await rig.github.request({ method: "PATCH", path: `/repos/${rig.publicName}/pulls/${open.number}`, body: { state: "closed" } });
    // The fake reports no close by itself; GitHub does report this one.
    if (answer.status === 200) rig.github.hooks.push({ action: "closed", repo: rig.code, pull: open });
    return press("close the pull request on GitHub", Promise.resolve(answer.status === 200 ? "accepted" : `refused ${answer.status}`));
  }
  // A question about money: the person raises the limit, which is the answer to it.
  const asks = (await rig.db.admin.query<{ decision_type: string }>("SELECT decision_type FROM decision_asks WHERE account_id = $1 AND work_item_id = $2 AND state IN ('open', 'overdue')", [rig.account.accountId, item.id])).rows;
  const said = (answer: Promise<Answer>) => answer.then((a) => a.said);
  if (asks.length > 0 && !tried("raise for the question")) return press("raise for the question", said(doPress(rig, "raise")));
  // A stopped build puts the item back to the Spec: the person approves it again, as the first time.
  if (item.stage === "spec_ready" && !tried("approve the Spec again")) return press("approve the Spec again", said(doPress(rig, "approve_spec")));
  if (item.stage === "review_passed" &&rig.code.pulls.some((p) => p.state === "open") && !tried("merge on GitHub")) return press("merge on GitHub", mergeOnGitHub(rig));
  // Continue the review is the same press as the Spec's approval, on an item whose pull request is open.
  if (offered.includes("continue_review") && !tried("continue_review")) return press("continue_review", said(send(rig, "POST", `/work-items/${item.id}/approve`, {})));
  if (offered.includes("build_again") && tried("build_again") < 2) return press("build_again", said(doPress(rig, "build_again")));
  if (offered.includes("check_again") && !tried("check_again")) return press("check_again", said(send(rig, "POST", `/work-items/${item.id}/check-again`, {})));
  if (offered.includes("close") && !tried("close")) return press("close", said(send(rig, "POST", `/work-items/${item.id}/close`, {})));
  const dead = `nothing to press at ${item.stage} (card offers: ${offered.join(", ") || "nothing"}; open questions: ${asks.map((a) => a.decision_type).join(", ") || "none"})`;
  if (!log.faults.includes(dead)) log.faults.push(dead);
}

/** Waits until the item's running run of `role` has been stopped; fails when the stop never reaches it. */
async function cancelled(rig: Rig, role: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const running = await rig.db.admin.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND work_item_id <> $2 AND role = $3 AND status = 'running'", [rig.account.accountId, rig.account.workItemId, role]);
    if (running.rows.length === 0) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`the stop did not cancel the ${role} run`);
}

export function pressHooks(row: PressRow) {
  const log: PressLog = { answers: [], followed: [], faults: [], offered: [], builds: [] };
  const builds = new Set<string>();
  const reviews = new Set<string>();
  let last = "";
  let idle = 0;

  const now = async (rig: Rig) => {
    if (log.pressed !== undefined) return;
    log.pressed = [];
    if (row.together) log.answers = await Promise.all(row.presses.map((press, nth) => doPress(rig, press, nth)));
    else for (const [nth, press] of row.presses.entries()) log.answers.push(await doPress(rig, press, nth));
    log.pressed = log.answers.map((a) => a.said);
    rig.did.push(`person presses ${row.row}: ${log.pressed.join(", ")}`);
  };

  const hooks: Hooks = {
    ownPrompt: true,
    // The agent is still working when the person presses.
    agent: async ({ call, prompt, branch }, rig) => {
      if (branch) {
        log.builds.push(prompt);
        builds.add(call.sandbox);
        if ((row.moment === "building" && builds.size === 1) || (row.moment === "fixing" && builds.size === 2)) {
          const first = log.pressed === undefined;
          await now(rig);
          // A stopped run's sandbox is gone before it can push; the fake sandbox's stop does nothing, so it is said here.
          // It is gone only once the stop has been carried out, so that is waited for.
          if (first && row.presses.includes("stop")) {
            await cancelled(rig, "executor");
            return "";
          }
        }
      } else if (call.role === "code-reviewer") {
        reviews.add(call.sandbox);
        if (row.moment === "reviewing") {
          const first = log.pressed === undefined;
          await now(rig);
          if (first && row.presses.includes("stop")) await cancelled(rig, "code-reviewer");
        }
      }
      return undefined;
    },
    // The review asks for one change first; CI is slow only once the second review is under way, so the fixed version waits to merge.
    ciRunning: () => row.moment === "waiting_ci" && log.pressed === undefined && reviews.size >= 2,
    presses: async (rig, state) => {
      const item = await theItem(rig);
      const open = rig.code.pulls.some((p) => p.state === "open");
      if (row.moment === "start" || (row.moment === "spec" && item?.stage === "spec_ready" && !rig.scheduler.live().some((r) => JSON.stringify(r.args).includes(item.id))) || (row.moment === "waiting_ci" && open && reviews.size >= 2 && idle >= 3)) await now(rig);
      await approveSpecs(rig, state);
      // As in the split cases: time is let pass for the sweeps the presses lean on.
      for (const sweep of ["proposal-verify-sweep", "run-action-sweep"] as const) await markWorkPending(sweep);
      await rig.admin.query("UPDATE run_action_requests SET created_at = created_at - interval '1 hour' WHERE account_id = $1 AND state = 'accepted' AND created_at > now() - interval '30 minutes'", [rig.account.accountId]);

      const seen = JSON.stringify([state, rig.did.length]);
      idle = seen === last ? idle + 1 : 0;
      last = seen;
      const after = await theItem(rig);
      const waits = rig.scheduler.live().some((r) => r.name === "workItemAdvanceWorkflow") ? LONG_IDLE : IDLE;
      if (log.pressed !== undefined && idle >= waits && after && !["merged", "closed", "closed_unmerged"].includes(after.stage) &&log.followed.length < LOOKS) {
        idle = 0;
        await followCard(rig, after, log);
      }
    },
    // A closed item is no longer read, so an empty list is an item that ended too.
    done: (rig: Rig, state: State) => log.pressed !== undefined && state.items.every((i) => i.stage === "merged") && rig.scheduler.live().length === 0 && rig.own.pulls.every((p) => p.state !== "open"),
    check: (rig, state, at) => {
      const most = row.presses.includes("raise") || log.followed.some((f) => f.startsWith("raise")) ? RAISED_USD : 200;
      if (Math.max(0, ...state.spent) > most) throw new Error(`spend went over the limit, ${at}`);
      if (rig.code.pulls.length > 1 || rig.own.pulls.length > 1) throw new Error(`a second pull request was opened, ${at}`);
    },
  };

  return { hooks, log };
}
