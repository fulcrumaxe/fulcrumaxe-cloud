import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { twinBaseRules } from "@fulcrumaxe/runner-protocol";
import { baseNameRules, scanText, secretShaped } from "@fulcrumaxe/runner-protocol/planePush";

/**
 * D#845 TR-10 (PR a): the leak detector on a two-repo twin's PUBLIC repository webhooks.
 *
 * Whatever our App's bot writes on the public repo (a pull request, a comment, a review, an edit, including its edits to other people's pull
 * requests) is public the moment it is written. This runs on each such delivery and, when the bot wrote a private name or secret-shaped text,
 * halts the engine on the twin, records a finding (the Needs you item's source, with the comment's node id so "Hide comment" can follow in PR b)
 * and audits both. Two things are acted on even with clean text: a bot `approved` review is dismissed at once (an App approval would count as
 * a required review), and auto-merge armed by the bot is disabled.
 *
 * Rules this file keeps:
 *   - "is it the bot" is a comparison of NUMERIC GitHub user ids, `sender.id` or `user.id` against the id GitHub gives the App's bot. A login is
 *     never compared. If the bot's id cannot be read, the event is a leak candidate: its text is scanned whoever wrote it, and an approval or an
 *     armed auto-merge halts the engine without a host action (we cannot tell whose it is, and a person's approval is not ours to dismiss). A
 *     delivery whose `sender.id` cannot be read is treated the same way, unless the author id says it is the bot's own.
 *   - The scan is the twin publish's own: `baseNameRules` over the private repo's names (`twinBaseRules`) through `scanText`, and the export mode's
 *     `secretShaped`. Nothing new is invented here. Limit: the twin's declared identifier and plan-data rule files are NOT scanned. The cloud keeps only
 *     their paths and approved object ids (`repo_twins.identifier_rules_path`, `approved_rule_files`); their contents are read by the runner from the
 *     private checkout at publish time, and no cloud-side loader for them exists. A private codename that is not in the repo's name is not detected here.
 *   - The halt is `engine_halt_set_by_leak_detector` (migration 1193): it only sets. Clearing stays a person's act.
 *   - The host-side actions go through the `deps` the app wires (a host-minted token each); their outcome is recorded and audited. A failed action
 *     is recorded as failed and never undoes the halt.
 *   - Nothing here logs or stores the text it scanned: only the place ("pull request body:3"), the rule key and ids.
 *
 * A failure of the halt or its record is thrown after the host action has been tried, so a database fault never leaves an approval standing.
 */
export const LEAK_EVENTS = ["pull_request", "issue_comment", "pull_request_review", "pull_request_review_comment", "issues"] as const;
export type LeakEvent = (typeof LEAK_EVENTS)[number];
export const isLeakEvent = (name: string): name is LeakEvent => (LEAK_EVENTS as readonly string[]).includes(name);

/** The one mutation the leak response client may send to disable auto-merge, and the one message it may send to dismiss a review. Fixed here so the client can compare byte for byte. */
export const DISABLE_AUTO_MERGE_DOCUMENT = "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }";
export const LEAK_DISMISS_MESSAGE = "Dismissed by the platform: an approval from the automation account does not count.";

export type LeakReason = "private_name" | "secret_shaped" | "bot_approval" | "auto_merge_enabled" | "bot_id_unknown";
export type LeakHostAction = "dismiss_review" | "disable_auto_merge";

export interface LeakDetectorDeps {
  /** The numeric GitHub user id of our App's bot. A throw means unknown: the detector then fails closed (see above). */
  botUserId(): Promise<number>;
  /** Dismisses the review with a host-minted token. A throw is recorded as a failed action. */
  dismissReview(input: { repoId: string; owner: string; name: string; prNumber: number; reviewId: number }): Promise<void>;
  /** Disables auto-merge on the pull request with a host-minted token. A throw is recorded as a failed action. */
  disableAutoMerge(input: { repoId: string; owner: string; name: string; prNumber: number; nodeId: string }): Promise<void>;
  warn?: (line: string) => void;
}

export interface LeakTenant {
  accountId: string;
  repoId: string;
  ghRepoId: number;
  owner: string | undefined;
  name: string | undefined;
}

interface LeakItem {
  place: string;
  text: string;
}
export interface LeakFacts {
  event: LeakEvent;
  action: string;
  senderId: number | null;
  authorId: number | null;
  items: LeakItem[];
  /** The GraphQL node id "Hide comment" would name: a comment's or a review's. Null for a pull request or an issue. */
  nodeId: string | null;
  approval: { prNumber: number; reviewId: number } | null;
  /** The delivery is `auto_merge_enabled` (whether or not its ids were readable); `autoMerge` holds the ids the disable needs. */
  autoMergeEnabled: boolean;
  autoMerge: { prNumber: number; nodeId: string } | null;
}

const NODE_ID_RE = /^[A-Za-z0-9_=-]{4,200}$/;
const MAX_TEXT = 200_000;
const rec = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null);
const text = (v: unknown): string => (typeof v === "string" ? v.slice(0, MAX_TEXT) : "");
const nodeIdOf = (v: unknown): string | null => (typeof v === "string" && NODE_ID_RE.test(v) ? v : null);
const idOf = (o: unknown): number | null => posInt(rec(o)?.["id"]);

/** What the detector reads of a delivery; null when the event or action is not one it covers. Pure, so a test can drive every shape. */
export function readLeakFacts(eventName: string, payload: unknown): LeakFacts | null {
  const p = rec(payload);
  if (!p || !isLeakEvent(eventName) || typeof p["action"] !== "string") return null;
  const action = p["action"];
  const base = { event: eventName, action, senderId: idOf(p["sender"]), nodeId: null, approval: null, autoMergeEnabled: false, autoMerge: null } as const;
  switch (eventName) {
    case "pull_request": {
      const pr = rec(p["pull_request"]);
      if (!pr || !["opened", "edited", "reopened", "auto_merge_enabled"].includes(action)) return null;
      const number = posInt(pr["number"]);
      const node = nodeIdOf(pr["node_id"]);
      const autoMerge = number !== null && node !== null ? { prNumber: number, nodeId: node } : null;
      if (action === "auto_merge_enabled") return { ...base, authorId: idOf(pr["user"]), items: [], autoMergeEnabled: true, autoMerge };
      return { ...base, authorId: idOf(pr["user"]), items: [{ place: "pull request title", text: text(pr["title"]) }, { place: "pull request body", text: text(pr["body"]) }] };
    }
    case "issues": {
      const issue = rec(p["issue"]);
      if (!issue || !["opened", "edited", "reopened"].includes(action)) return null;
      return { ...base, authorId: idOf(issue["user"]), items: [{ place: "issue title", text: text(issue["title"]) }, { place: "issue body", text: text(issue["body"]) }] };
    }
    case "issue_comment":
    case "pull_request_review_comment": {
      const c = rec(p["comment"]);
      if (!c || !["created", "edited"].includes(action)) return null;
      return { ...base, authorId: idOf(c["user"]), nodeId: nodeIdOf(c["node_id"]), items: [{ place: eventName === "issue_comment" ? "comment" : "review comment", text: text(c["body"]) }] };
    }
    case "pull_request_review": {
      const r = rec(p["review"]);
      if (!r || !["submitted", "edited"].includes(action)) return null;
      const pr = rec(p["pull_request"]);
      const prNumber = posInt(pr?.["number"]);
      const reviewId = posInt(r["id"]);
      const approved = typeof r["state"] === "string" && r["state"].toLowerCase() === "approved";
      return {
        ...base,
        authorId: idOf(r["user"]),
        nodeId: nodeIdOf(r["node_id"]),
        items: [{ place: "review", text: text(r["body"]) }],
        approval: approved ? { prNumber: prNumber ?? 0, reviewId: reviewId ?? 0 } : null,
      };
    }
  }
}

/** True when the numeric ids say the bot wrote this: it sent it, or it authored what was just opened, created or submitted. Numbers compare as numbers; no login is read. */
export function isBotAct(f: LeakFacts, botId: number): boolean {
  return f.senderId === botId || (["opened", "created", "submitted"].includes(f.action) && f.authorId === botId);
}

export interface LeakHit {
  reason: "private_name" | "secret_shaped";
  place: string;
  ruleKey: string;
}

/** The first private-name or secret-shaped hit in the items, by the twin publish's own rules; null when clean. */
export function scanLeakItems(items: readonly LeakItem[], rules: { names: string[]; words: string[]; mask: string[] }): LeakHit | null {
  const idRules = baseNameRules(rules);
  for (const item of items) {
    if (item.text === "") continue;
    const named = idRules.length > 0 ? scanText(item.place, item.text, { identifierRules: { rules: idRules } })[0] : undefined;
    if (named) return { reason: "private_name", place: `${item.place}:${named.line ?? 1}`, ruleKey: named.rule ?? "base-rule#1" };
    const lines = item.text.split("\n");
    for (const [i, raw] of lines.entries()) {
      const line = raw.replace(/\r$/, "");
      if (secretShaped(line) || secretShaped(raw)) return { reason: "secret_shaped", place: `${item.place}:${i + 1}`, ruleKey: "secret_shaped" };
    }
  }
  return null;
}

interface TwinFacts {
  names: { names: string[]; words: string[]; mask: string[] };
}

/** The twin whose PUBLIC repo this is (two_repo mode, not removed) and the private-name rules of its pair; null for any other repo. */
async function readTwin(client: PoolClient, accountId: string, repoId: string): Promise<TwinFacts | null> {
  const { rows } = await client.query<{ bo: string | null; bn: string | null; vo: string | null; vn: string | null }>(
    `SELECT pb.gh_owner AS bo, pb.gh_name AS bn, pv.gh_owner AS vo, pv.gh_name AS vn
       FROM repo_twins t JOIN repos pb ON pb.account_id = t.account_id AND pb.id = t.public_repo_id
       LEFT JOIN repos pv ON pv.account_id = t.account_id AND pv.id = t.private_repo_id
      WHERE t.account_id = $1 AND t.public_repo_id = $2 AND t.mode = 'two_repo' AND t.state <> 'removed'`,
    [accountId, repoId],
  );
  const r = rows[0];
  if (!r) return null;
  const empty = { names: [], words: [], mask: [] };
  if (!r.vo || !r.vn || !r.bo || !r.bn) return { names: empty };
  return { names: twinBaseRules({ owner: r.vo, name: r.vn }, { owner: r.bo, name: r.bn }) };
}

interface Finding {
  reason: LeakReason;
  place: string;
  ruleKey: string | null;
  hostAction: LeakHostAction | null;
}

export type LeakRun = { ran: false } | { ran: true; findings: number };

/** Runs the detector for one verified delivery whose tenant is resolved. Resolves with how many findings it recorded; throws on a database fault (after trying the host action). */
export async function runLeakDetector(deps: LeakDetectorDeps, appUserPool: Pool, tenant: LeakTenant, eventName: string, payload: unknown): Promise<LeakRun> {
  const facts = readLeakFacts(eventName, payload);
  if (!facts || !tenant.repoId) return { ran: false };
  const twin = await withTenant(appUserPool, tenant.accountId, (client) => readTwin(client, tenant.accountId, tenant.repoId));
  if (!twin) return { ran: false };

  let botId: number | null = null;
  try {
    const id = await deps.botUserId();
    botId = typeof id === "number" && Number.isSafeInteger(id) && id >= 1 ? id : null;
  } catch {
    // fx-swallow-ok: fail closed by design; the bot is unknown, so the event is a leak candidate and a fixed line says so (no id, no login)
    (deps.warn ?? console.warn)("github webhook: the bot's user id could not be read; the event is treated as a leak candidate");
  }

  const finding = decide(facts, botId, twin);
  if (!finding) return { ran: true, findings: 0 };

  const errors: unknown[] = [];
  let findingId: string | null = null;
  try {
    findingId = await withTenant(appUserPool, tenant.accountId, async (client) => {
      const { rows } = await client.query<{ o_finding: string }>(
        "SELECT o_finding FROM engine_halt_set_by_leak_detector($1::bigint, $2, $3, $4, $5, $6, $7, $8)",
        [tenant.ghRepoId, facts.event, facts.action.slice(0, 40), finding.reason, finding.place, finding.ruleKey, facts.nodeId, finding.hostAction],
      );
      return rows[0]!.o_finding;
    });
  } catch (error) {
    // fx-swallow-ok: collected and rethrown below, after the host action has been tried (an approval must not outlive a database fault)
    errors.push(error);
  }

  if (finding.hostAction !== null && tenant.owner && tenant.name) {
    let outcome: "done" | "failed" = "failed";
    try {
      if (finding.hostAction === "dismiss_review" && facts.approval && facts.approval.prNumber > 0 && facts.approval.reviewId > 0) {
        await deps.dismissReview({ repoId: tenant.repoId, owner: tenant.owner, name: tenant.name, prNumber: facts.approval.prNumber, reviewId: facts.approval.reviewId });
        outcome = "done";
      } else if (finding.hostAction === "disable_auto_merge" && facts.autoMerge) {
        await deps.disableAutoMerge({ repoId: tenant.repoId, owner: tenant.owner, name: tenant.name, prNumber: facts.autoMerge.prNumber, nodeId: facts.autoMerge.nodeId });
        outcome = "done";
      }
    } catch {
      // fx-swallow-ok: recorded as a failed action on the finding (a Needs you item names it); the halt stands either way and the cause can carry a token or a URL
      (deps.warn ?? console.warn)(`github webhook: leak detector host action ${finding.hostAction} failed`);
    }
    if (findingId !== null) {
      const id = findingId;
      try {
        await withTenant(appUserPool, tenant.accountId, (client) => client.query("SELECT twin_leak_host_action_record($1::uuid, $2)", [id, outcome]));
      } catch (error) {
        // fx-swallow-ok: collected and rethrown below
        errors.push(error);
      }
    }
  }
  if (errors.length > 0) throw errors[0];
  return { ran: true, findings: 1 };
}

function decide(f: LeakFacts, botId: number | null, twin: TwinFacts): Finding | null {
  // Unknown bot, or a delivery whose sender id cannot be read (and whose author is not the bot): we cannot tell whose act it is, so it fails closed the same way.
  if (botId === null || (f.senderId === null && !isBotAct(f, botId))) {
    // Whoever wrote it, an approval or an armed auto-merge halts (no host action: it may be a person's), and any hit in the text halts.
    if (f.approval !== null) return { reason: "bot_id_unknown", place: "review state:approved", ruleKey: null, hostAction: null };
    if (f.autoMergeEnabled) return { reason: "bot_id_unknown", place: "pull request auto-merge", ruleKey: null, hostAction: null };
    const hit = scanLeakItems(f.items, twin.names);
    return hit ? { reason: hit.reason, place: hit.place, ruleKey: hit.ruleKey, hostAction: null } : null;
  }
  if (!isBotAct(f, botId)) return null;
  if (f.approval !== null) return { reason: "bot_approval", place: "review state:approved", ruleKey: null, hostAction: "dismiss_review" };
  if (f.autoMergeEnabled) return { reason: "auto_merge_enabled", place: "pull request auto-merge", ruleKey: null, hostAction: "disable_auto_merge" };
  const hit = scanLeakItems(f.items, twin.names);
  return hit ? { reason: hit.reason, place: hit.place, ruleKey: hit.ruleKey, hostAction: null } : null;
}
