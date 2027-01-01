import { readCheckHold } from "@fx/pipeline";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { readPublicPull } from "@fx/core/src/repos/planePushRecord.js";
import { ARM_WINDOW_DAYS, HELD_STAGES } from "@fx/core/src/work-items/mergeHold.js";
import { readPrivateOnlyNeeds } from "@fx/core/src/work-items/privateNeeds.js";
import { closingTakesBack, readClosingState } from "@fx/core/src/work-items/partContext.js";
import { SPEC_JUDGED_CODE, specApprovedSql } from "@fx/core/src/work-items/specApproval.js";
import { GATE_ASK_HELD, readMergeStartHold, recordHeldStart } from "@fx/core/src/work-items/heldStarts.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { HOLD_SEEN, PLATFORM_HOLD_CODE, TAKE_BACK_ASKED_CODE, TAKE_BACK_ASKED_KEY, LABEL_OFF_REASON, NO_DEQUEUE_REASON, DEQUEUE_REFUSED_REASON, TAKE_BACK_ASK_KEY, recordDriverEvent,SEEN_IN_QUEUE_REASON } from "@fx/core/src/work-items/driverEvents.js";
import type { ArmActor, ArmPort, ArmReading, MergeGateGitHubPort } from "@fx/pipeline";

/**
 * A hold saved after a merge was armed: GitHub's merge queue (or auto-merge) does not know about it, so the arm is taken back here. The holds are read from
 * our own rows, after they are saved; nothing here writes or undoes one, and no failure leaves this function.
 *
 * Whose arm it is: a queue entry whose id is the one our enqueue recorded is ours, whoever GitHub names. Otherwise it is GitHub's answer (who queued it, or who
 * switched auto-merge on) compared with our App's bot by id and by login. Where that cannot settle it, auto-merge falls back on the head we recorded, and anything
 * else is unknown (never a person): left, said on the card and handed to a person.
 * A person's own, and an unknown one, are taken back only when a person pressed Stop. A lifted hold does not put anything back: the merge gate judges the item again.
 * For what the gate itself would hold a merge for (`readMergeStartHold`), this asks for that: the parked-stage sweep asks the gate once when the hold is gone.
 */

type Bot = { id: string; login: string };

export type DisarmPort = ArmPort &
  Pick<MergeGateGitHubPort, "dequeuePullRequest"> &
  Partial<Pick<MergeGateGitHubPort, "getPullRequest">> & {
    /** Our App's bot: its GraphQL id (`BOT_...`) and login (the slug). A failure is a read that did not answer. */
    appBot?(): Promise<Bot>;
  };

/** The merge gate's client for one repository; `code` is a paired item's public repository, whose pull request holds the arm. Null where the cloud does not reach GitHub (a repository on the person's machine). */
export type OpenDisarmGitHub = (pool: Pool, target: { accountId: string; repoId: string; code: { owner: string; name: string } | null }) => Promise<DisarmPort | null>;

/** `label`: a person's label on the pull request (`HOLD_LABELS`). It is on GitHub and not in our rows, so it is read there before anything is taken back. */
export type HoldKind = "stopped" | "stage" | "dial" | "private" | "start" | "check" | "spec" | "parts" | "label";

/** Why a label is looked for: GitHub said one was `set`, or one may have been set while the merge was being armed (`check`). */
export type LabelAsk = "set" | "check";

export type DisarmOutcome = "no_hold" | "nothing_armed" | "taken_back" | "person_arm_left" | "owner_unknown" | "merge_won" | "could_not";

/** A take-back that keeps failing to answer is given up after this long, so it stops being looked at. */
export const RETRY_FOR_MS = 60 * 60_000;
/** How long the look a delivery starts leaves an item alone after GitHub did not answer about it. */
export const UNANSWERED_PAUSE_S = 60;

/**
 * The items of one account (or one of its repositories) whose recorded arm may still stand under a hold: halted, in a held stage, or in a repository whose
 * auto-merge is off, paired and leaving private-only work undone (privateNeeds.ts), or one the merge gate would now hold (heldStarts.ts). Rows only. A finished one is out, so it takes no slot: merged, or what the
 * newest read found needs nothing more (taken back, nothing armed, given up). One left to its person, or of unknown owner, is out until a person presses Stop. A
 * Stop after any of these brings the item back.
 */
/** How many armed items nothing else holds are read at once; every page is asked, so a run of healthy older ones never hides a held one. */
export const HELD_ARMS_PAGE = 200;

export async function heldArms(c: Pick<PoolClient, "query">, accountId: string, repoId: string | null = null, o: { pauseUnanswered?: boolean } = {}): Promise<Array<{ accountId: string; workItemId: string; dialOff: boolean }>> {
  // For the look a delivery starts: an item whose last try got no answer a moment ago is left to a later one, so that deliveries (anyone can cause some on a
  // public repository) do not ask an unanswering GitHub over and over. The sweep asks regardless, and a press of Stop or a label does not come this way.
  const paused = o.pauseUnanswered === true ? `AND NOT (seen.code IS NOT DISTINCT FROM '${HOLD_SEEN.retrying}' AND seen.created_at > now() - interval '${UNANSWERED_PAUSE_S} seconds')` : "";
  const read = async (held: string, limit: number, params: unknown[]) =>
    (
      await c.query<{ id: string; dial_off: boolean; arm_seq: string; repo_id: string; arm_head: string | null }>(
        `SELECT arm.seq::text AS arm_seq, arm.head_sha AS arm_head, w.repo_id, w.id, COALESCE(r.settings->'autoMerge', 'false'::jsonb) <> 'true'::jsonb AS dial_off
           FROM work_items w
           JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id
           JOIN LATERAL (SELECT e.seq, e.created_at, e.head_sha FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_enqueued' ORDER BY e.seq DESC LIMIT 1) arm ON true
           LEFT JOIN LATERAL (SELECT s.code, s.created_at FROM work_item_driver_events s WHERE s.account_id = w.account_id AND s.work_item_id = w.id AND s.seq > arm.seq
                 AND ((s.kind = 'platform_check' AND s.code = ANY($4)) OR (s.kind = 'merge_dequeued' AND s.code = $5)) ORDER BY s.seq DESC LIMIT 1) seen ON true
          WHERE w.account_id = $1 AND ($2::uuid IS NULL OR w.repo_id = $2) AND w.stage <> 'merged' AND r.execution_mode <> 'runner_local'
            AND arm.created_at > now() - make_interval(days => $3)
            AND ${held}
            AND NOT EXISTS (SELECT 1 FROM work_item_driver_events f WHERE f.account_id = w.account_id AND f.work_item_id = w.id AND f.seq > arm.seq AND f.kind = 'merged_via_queue')
            AND (seen.code IS NULL OR seen.code = ANY($6) OR (w.halted_at IS NOT NULL AND seen.created_at < w.halted_at))
            ${paused}
          ORDER BY arm.seq LIMIT ${limit}`,
        [accountId, repoId, ARM_WINDOW_DAYS, Object.values(HOLD_SEEN), PLATFORM_HOLD_CODE, [HOLD_SEEN.retrying, HOLD_SEEN.queuedAgain, HOLD_SEEN.stillArmed], ...params],
      )
    ).rows;
  const rows = await read("(w.halted_at IS NOT NULL OR w.stage = ANY($7) OR COALESCE(r.settings->'autoMerge', 'false'::jsonb) <> 'true'::jsonb)", 20, [HELD_STAGES]);
  // The private-work hold and the gate's own holds are not columns: the armed items nothing else holds are asked one by one, so a healthy one takes no slot.
  for (let after = "0"; ; ) {
    const others = await read("w.halted_at IS NULL AND w.stage = 'review_passed' AND r.settings->'autoMerge' = 'true'::jsonb AND arm.seq > $7::bigint", HELD_ARMS_PAGE, [after]);
    for (const row of others) if ((await readPrivateOnlyNeeds(c, accountId, row.id)) !== null || (await readMergeStartHold(c as PoolClient, accountId, row.id)) !== null || (await checkHolds(c, accountId, row.id, row.repo_id, { seq: row.arm_seq, head_sha: row.arm_head })) || (await specArrived(c, accountId, row.id, row.arm_seq)) || (await labelTakeOpen(c, accountId, row.id, row.arm_seq)) || (await partsChanged(c, accountId, row.id))) rows.push(row);
    if (others.length < HELD_ARMS_PAGE) break;
    after = others[others.length - 1]!.arm_seq;
  }
  return rows.map((r) => ({ accountId, workItemId: r.id, dialOff: r.dial_off }));
}

type Arm = { seq: string; code: string | null; reasons: string[]; head_sha: string | null; pr_number: number | null; queue_entry_id: string | null };
type Held = {
  hold: { kind: HoldKind; key: string; takesPersons: boolean };
  repoId: string;
  arm: Arm | null;
  /** The pull request the facts are recorded against (the item's own). */
  factPr: number;
  code: { owner: string; name: string } | null;
  /** The pull request on GitHub that can hold the arm. */
  githubPr: number;
};

/** A part of a split change whose gate would now hold it: a part it left something to has merged or closed since, or the two leave something to each other. */
const partsChanged = async (c: Pick<PoolClient, "query">, accountId: string, workItemId: string): Promise<boolean> => closingTakesBack(await readClosingState(c as PoolClient, accountId, workItemId));

/** A take-back of this arm, for this hold, that got no answer. */
const takeBackPending = async (c: Pick<PoolClient, "query">, accountId: string, workItemId: string, kind: HoldKind, armSeq: string): Promise<boolean> =>
  (await c.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND code = $3 AND starts_with(dedupe_key, $4) LIMIT 1", [accountId, workItemId, HOLD_SEEN.retrying, `hold:${kind}:${armSeq}:`])).rows.length > 0;

/** A label's take-back of this arm that is still open: the newest word it left is that GitHub did not answer, or refused. */
const labelTakeOpen = async (c: Pick<PoolClient, "query">, accountId: string, workItemId: string, armSeq: string): Promise<boolean> => {
  const last = (
    await c.query<{ code: string; reasons: string[] }>(
      "SELECT code, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind IN ('merge_dequeued', 'platform_check') AND 'hold_label' = ANY(reasons) AND seq > $3 ORDER BY seq DESC LIMIT 1",
      [accountId, workItemId, armSeq],
    )
  ).rows[0];
  return last !== undefined && (last.code === HOLD_SEEN.retrying || last.code === HOLD_SEEN.couldNot) && !last.reasons.includes(LABEL_OFF_REASON);
};

/**
 * Whether a runner's check holds what was armed, from the stored rows. A failed check holds on the rows alone, also one that arrived after the hand-over to
 * GitHub. One not run may be stood in for by the repository's own green check, which only the gate reads: it counts here only while a take-back the gate asked
 * for is unanswered. A take-back is never tried again for a hold that has ended.
 */
async function checkHolds(c: Pick<PoolClient, "query">, accountId: string, workItemId: string, repoId: string, arm: { seq: string; head_sha: string | null }): Promise<boolean> {
  if (arm.head_sha === null) return false;
  const standing = await readCheckHold(c, { accountId, workItemId, repoId, head: arm.head_sha });
  if (standing === null) return false;
  return standing !== "not_run" || (await takeBackPending(c, accountId, workItemId, "check", arm.seq));
}

/**
 * Whether what was armed may stand under a Spec version nobody approved (specApproval.ts): the item's newest version is unapproved and is not the one the gate
 * judged when it armed (an arm with no such fact, from before it was written, counts too). The take-back asks the gate again, which arms afresh where the newest
 * version leaves nothing to hold. A take-back GitHub did not answer stays due until it is answered. A planned PR keeps its pinned version, so it never has one.
 */
async function specArrived(c: Pick<PoolClient, "query">, accountId: string, workItemId: string, armSeq: string): Promise<boolean> {
  const pending = await c.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND code = $3 AND starts_with(dedupe_key, $4) LIMIT 1", [accountId, workItemId, HOLD_SEEN.retrying, `hold:spec:${armSeq}:`]);
  if (pending.rows.length > 0) return true;
  const { rows } = await c.query(
    `SELECT 1 FROM spec_versions s
      WHERE s.account_id = $1 AND s.work_item_id = $2 AND s.erased_at IS NULL
        AND s.version = (SELECT max(n.version) FROM spec_versions n WHERE n.account_id = s.account_id AND n.work_item_id = s.work_item_id AND n.erased_at IS NULL)
        AND 'spec_v' || s.version IS DISTINCT FROM (SELECT j.reasons[1] FROM work_item_driver_events j WHERE j.account_id = $1 AND j.work_item_id = $2 AND j.kind = 'platform_check' AND j.code = $3 ORDER BY j.seq DESC LIMIT 1)
        AND NOT ${specApprovedSql("s", "s.work_item_id")}`,
    [accountId, workItemId, SPEC_JUDGED_CODE],
  );
  return rows.length > 0;
}

async function readHeld(c: PoolClient, accountId: string, workItemId: string, dialOff: boolean, checkHeld: boolean, specHeld: boolean, label: LabelAsk | undefined): Promise<Held | "no_hold" | "nothing_armed" | "merge_won"> {
  const item = (
    await c.query<{ repo_id: string | null; stage: string; halted: boolean; halt_epoch: string }>(
      "SELECT repo_id, stage, halted_at IS NOT NULL AS halted, halt_epoch::text AS halt_epoch FROM work_items WHERE account_id = $1 AND id = $2",
      [accountId, workItemId],
    )
  ).rows[0];
  if (!item || item.repo_id === null) return "no_hold";
  const arm =
    (
      await c.query<Arm>(
        // Ordered by the number, not by the text of the same name: as text, 9 is newer than 10 and a later arm would never be found.
        "SELECT e.seq::text AS seq, code, reasons, head_sha, pr_number, queue_entry_id FROM work_item_driver_events e WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' ORDER BY e.seq DESC LIMIT 1",
        [accountId, workItemId],
      )
    ).rows[0] ?? null;
  // A paired change that leaves private-only work undone is a person's to merge: what we armed before that was known is taken back.
  const privateLeft = !item.halted && item.stage === "review_passed" && arm !== null && (await readPrivateOnlyNeeds(c, accountId, workItemId)) !== null;
  const hold: Held["hold"] | null = item.halted
    ? { kind: "stopped", key: `stop:${item.halt_epoch}`, takesPersons: true }
    : HELD_STAGES.includes(item.stage)
      ? { kind: "stage", key: `stage:${item.stage}:${arm?.seq ?? "none"}`, takesPersons: false }
      : dialOff && arm !== null
        ? { kind: "dial", key: `dial:${arm.seq}`, takesPersons: false }
        : privateLeft
          ? { kind: "private", key: `private:${arm.seq}`, takesPersons: false }
          : item.stage === "review_passed" && arm !== null && (await readMergeStartHold(c, accountId, workItemId)) !== null
            ? { kind: "start", key: `start:${arm.seq}`, takesPersons: false }
            : item.stage === "review_passed" && arm !== null && (checkHeld || (await checkHolds(c, accountId, workItemId, item.repo_id, arm)))
              ? { kind: "check", key: `check:${arm.seq}`, takesPersons: false }
              : item.stage === "review_passed" && arm !== null && (specHeld || (await specArrived(c, accountId, workItemId, arm.seq)))
                ? { kind: "spec", key: `spec:${arm.seq}`, takesPersons: false }
                : item.stage === "review_passed" && arm !== null && (await partsChanged(c, accountId, workItemId))
                  ? { kind: "parts", key: `parts:${arm.seq}`, takesPersons: false }
                  : item.stage === "review_passed" && arm !== null && (label !== undefined || (await labelTakeOpen(c, accountId, workItemId, arm.seq)))
                    ? { kind: "label", key: `label:${arm.seq}`, takesPersons: false }
                    : null;
  if (hold === null) return "no_hold";
  if (arm !== null) {
    const { rows } = await c.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merged_via_queue' AND seq > $3 LIMIT 1", [accountId, workItemId, arm.seq]);
    if (rows.length > 0) return "merge_won";
  }
  const factPr =
    arm?.pr_number ??
    (await c.query<{ pr_number: number }>("SELECT pr_number FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND pr_number IS NOT NULL ORDER BY seq DESC LIMIT 1", [accountId, workItemId])).rows[0]?.pr_number;
  if (factPr === undefined) return "nothing_armed";
  const paired = await readPublicPull(c, accountId, workItemId);
  return { hold, repoId: item.repo_id, arm, factPr, code: paired && { owner: paired.owner, name: paired.name }, githubPr: paired?.prNumber ?? factPr };
}

type Owner = "ours" | "person" | "unknown";

/** Whose one arm is, by GitHub's actor where it settles it and by our record (`recorded`) where it does not. */
function ownerOf(actor: ArmActor | null, bot: Bot | null, recorded: boolean): Owner {
  if (actor !== null && actor.login !== null) {
    const ours = bot !== null && (actor.id === bot.id || actor.login === `${bot.login}[bot]` || (actor.type === "Bot" && actor.login === bot.login));
    if (ours) return "ours";
    // Someone else for certain: we know who we are, or it is a login no App can have.
    if (bot !== null || (actor.type !== "Bot" && !actor.login.endsWith("[bot]"))) return "person";
  } else if (actor !== null && bot !== null && actor.id === bot.id) return "ours";
  return recorded ? "ours" : "unknown";
}

/** `unread`: our own identity did not answer, so an unknown owner here is not settled yet. */
async function owners(github: DisarmPort, arm: Arm | null, reading: ArmReading): Promise<{ entry: Owner | null; auto: Owner | null; unread: boolean }> {
  let bot: Bot | null = null;
  let unread = false;
  try {
    bot = (await github.appBot?.()) ?? null;
  } catch {
    // fx-swallow-ok: recorded by the caller as unanswered and tried again, with its line
    unread = true;
  }
  const recorded = arm !== null && !arm.reasons.includes(SEEN_IN_QUEUE_REASON);
  return {
    // The entry's own id is ours alone, so it is asked first. Auto-merge has no id: the head only says which change, so GitHub's actor comes first there.
    entry: reading.entryId === null ? null : recorded && arm.code === "queue" && arm.queue_entry_id === reading.entryId ? "ours" : ownerOf(reading.entryBy, bot, false),
    auto: !reading.autoMerge ? null : ownerOf(reading.autoBy, bot, recorded && arm.code === "auto_merge" && arm.head_sha === reading.headSha),
    unread,
  };
}

type Found = { code: string; reasons?: string[] };

/** A repeat of an unanswered try: it only restarts the pause, and is not counted as something newly found. */
const ASKED_AGAIN = "asked_again";

/** Records what this read found, unless it is what the last one found. `code` null: taken back. */
async function record(c: PoolClient, accountId: string, workItemId: string, held: Held, found: Found, extra: { queueEntryId?: string; headSha?: string } = {}): Promise<void> {
  const { hold, arm } = held;
  const takenBack = found.code === PLATFORM_HOLD_CODE;
  const last = (
    await c.query<{ seq: string; code: string; key: string; reasons: string[]; stale: boolean; waited: boolean }>(
      `SELECT e.seq::text AS seq, e.code, e.dedupe_key AS key, e.reasons, e.seq < $5::bigint OR (w.halted_at IS NOT NULL AND e.created_at < w.halted_at) AS stale,
              e.created_at <= now() - interval '${UNANSWERED_PAUSE_S} seconds' AS waited
         FROM work_item_driver_events e JOIN work_items w ON w.id = e.work_item_id AND w.account_id = e.account_id
        WHERE e.account_id = $1 AND e.work_item_id = $2 AND ((e.kind = 'platform_check' AND e.code = ANY($3)) OR (e.kind = 'merge_dequeued' AND e.code = $4)) ORDER BY e.seq DESC LIMIT 1`,
      [accountId, workItemId, Object.values(HOLD_SEEN), PLATFORM_HOLD_CODE, arm?.seq ?? "0"],
    )
  ).rows[0];
  // A later unanswered try of the same hold is written again once the pause has passed: the pause (`heldArms`) counts from the newest row.
  const again = last !== undefined && found.code === HOLD_SEEN.retrying && last.code === found.code && last.waited && last.key.startsWith(`hold:${hold.key}:`);
  const reasons = [`hold_${hold.kind}`, ...(found.reasons ?? []), ...(again ? [ASKED_AGAIN] : [])];
  if (last !== undefined && !last.stale && !takenBack && !again) {
    // Taken back stays the last word: finding nothing armed afterwards says nothing new.
    if (last.code === PLATFORM_HOLD_CODE && found.code === HOLD_SEEN.nothingArmed) return;
    // An unanswered take-back is counted per hold, so a new hold writes its own first row.
    if (last.code === found.code && (found.code !== HOLD_SEEN.retrying || last.key.startsWith(`hold:${hold.key}:`)) && (found.reasons ?? []).every((r) => last.reasons.includes(r))) return;
  }
  const fact = { workItemId, reasons, headSha: arm?.head_sha ?? extra.headSha, prNumber: held.factPr };
  const dedupeKey = `hold:${hold.key}:${found.code}:${last?.seq ?? "0"}`;
  await recordDriverEvent(c, accountId, { ...fact, dedupeKey, kind: takenBack ? "merge_dequeued" : "platform_check", code: found.code, ...(extra.queueEntryId ? { queueEntryId: extra.queueEntryId } : {}) });
  if (found.code === HOLD_SEEN.ownerUnknown) await recordDriverEvent(c, accountId, { ...fact, dedupeKey: `${dedupeKey}:told`, kind: "escalated", code: found.code });
}

const asksGateAgain = (kind: HoldKind): boolean => kind === "start" || kind === "check" || kind === "spec" || kind === "label";

/**
 * The merge gate is asked once when this hold is gone (heldStarts.ts). Recorded BEFORE GitHub is asked to take the arm back, so a reply that is lost, a removal
 * delivery that never comes and a process that dies all leave the same record; `reaskMergeGate` works from it. Keyed by the arm.
 * A process that dies between this and the answer leaves the take-back unconfirmed: a removal then holds until a person presses. The next attempt records a new ask
 * once a removal has come in since, so its answer cannot be read as the answer for that removal.
 */
async function askLater(c: PoolClient, accountId: string, workItemId: string, held: Held): Promise<void> {
  if (held.arm === null) return;
  // Every take-back is recorded before it is sent, so a removal older than it is not read as its answer. A start or check hold's record also asks the gate again: it
  // is the one writer of the commit's status, and for a check hold found from the rows nothing else would ask it.
  // A label's asks too: the gate records that the label holds, which is what its removal asks from.
  // The same arm can be taken back again (auto-merge switched on again leaves no new arm). The key counts what has happened since the arm: every removal,
  // whoever made it, and everything a take-back found. So a second, real removal makes a new record, and a repeat of the same attempt or delivery does not.
  const { rows } = await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND seq > $3
        AND (kind = 'merge_dequeued' OR (kind = 'platform_check' AND code = ANY($4::text[]) AND NOT ($5 = ANY(reasons))))`,
    [accountId, workItemId, held.arm.seq, Object.values(HOLD_SEEN), ASKED_AGAIN],
  );
  const found = Number(rows[0]?.n ?? 0);
  const armKey = found === 0 ? held.arm.seq : `${held.arm.seq}:${found}`;
  if (!asksGateAgain(held.hold.kind)) {
    await recordDriverEvent(c, accountId, { workItemId, kind: "platform_check", code: TAKE_BACK_ASKED_CODE, dedupeKey: `${TAKE_BACK_ASKED_KEY}${armKey}` });
    return;
  }
  await recordHeldStart(c, accountId, { workItemId, code: GATE_ASK_HELD, dedupeKey: `${TAKE_BACK_ASK_KEY}${armKey}` });
}

/** A read or a take-back that did not answer: tried again while there is an arm to sweep, and given up RETRY_FOR_MS after this hold's first such answer since anything else was found. */
async function unanswered(c: PoolClient, accountId: string, workItemId: string, held: Held): Promise<Found> {
  if (held.arm === null) return { code: HOLD_SEEN.couldNot };
  const { rows } = await c.query<{ old: boolean }>(
    `SELECT created_at < now() - make_interval(secs => $5) AS old FROM work_item_driver_events
      WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND code = $3 AND starts_with(dedupe_key, $6)
        AND seq > GREATEST($4::bigint, COALESCE((SELECT max(o.seq) FROM work_item_driver_events o WHERE o.account_id = $1 AND o.work_item_id = $2
              AND ((o.kind = 'platform_check' AND o.code = ANY($7) AND o.code <> $3) OR (o.kind = 'merge_dequeued' AND o.code = $8))), 0))
      ORDER BY seq LIMIT 1`,
    [accountId, workItemId, HOLD_SEEN.retrying, held.arm.seq, RETRY_FOR_MS / 1000, `hold:${held.hold.key}:`, Object.values(HOLD_SEEN), PLATFORM_HOLD_CODE],
  );
  return { code: rows[0]?.old === true ? HOLD_SEEN.couldNot : HOLD_SEEN.retrying };
}

/**
 * Takes back what can still merge a held item's pull request, and records what it found. `dialOff`: the repository's auto-merge was just turned off.
 */
export async function disarmHeld(deps: { pool: Pool; openGitHub: OpenDisarmGitHub }, input: { accountId: string; workItemId: string; dialOff?: boolean; checkHeld?: boolean; specHeld?: boolean; label?: LabelAsk }): Promise<DisarmOutcome> {
  const { accountId, workItemId } = input;
  const failedLine = (): void => console.warn(JSON.stringify({ event: "hold.disarm_failed", account_id: accountId, work_item_id: workItemId }));
  let held: Held | null = null;
  const write = (work: (c: PoolClient) => Promise<void>) => withTenant(deps.pool, accountId, work);
  try {
    const read = await withTenant(deps.pool, accountId, (c) => readHeld(c, accountId, workItemId, input.dialOff === true, input.checkHeld === true, input.specHeld === true, input.label));
    if (typeof read === "string") return read;
    held = read;
    const { hold, arm } = read;
    const github = await deps.openGitHub(deps.pool, { accountId, repoId: read.repoId, code: read.code });
    if (github === null) return arm === null ? "nothing_armed" : "could_not";
    const pr = { repoId: read.repoId, prNumber: read.githubPr };
    if (hold.kind === "label") {
      let labelled: boolean;
      try {
        if (!github.getPullRequest) throw new Error("no read of the pull request");
        labelled = (await github.getPullRequest(pr)).labelHeld === true;
        // For a paired item either pull request's label holds: the item's own one is read in its own repository.
        if (!labelled && read.code !== null) {
          const own = await deps.openGitHub(deps.pool, { accountId, repoId: read.repoId, code: null });
          if (!own?.getPullRequest) throw new Error("no read of the item's own pull request");
          labelled = (await own.getPullRequest({ repoId: read.repoId, prNumber: read.factPr })).labelHeld === true;
        }
      } catch (err) {
        // Only a label GitHub told us of (or a take-back already under way) is recorded as unanswered: a look that found nothing to go on says nothing on the card.
        if (input.label !== "check") throw err;
        failedLine();
        return "could_not";
      }
      if (!labelled) {
        // The label came off while a take-back was still open: what the card said of it ends here. Where the arm still stands, that is recorded too, which closes the
        // take-back's ask: a removal after this is someone else's and holds. Where it is gone, the ask stays open for GitHub's report of our own removal.
        if (arm !== null && (await withTenant(deps.pool, accountId, (c) => labelTakeOpen(c, accountId, workItemId, arm.seq)))) {
          const now = await github.readArm(pr);
          const armed = now.open && !now.merged && (now.autoMerge || now.entryId !== null);
          await write((c) => record(c, accountId, workItemId, read, { code: armed ? HOLD_SEEN.stillArmed : HOLD_SEEN.nothingArmed, reasons: [LABEL_OFF_REASON] }, { headSha: now.headSha }));
        }
        return "no_hold";
      }
    }
    const reading = await github.readArm(pr);
    const extra = { headSha: reading.headSha };
    if (reading.merged) {
      if (arm !== null) await write((c) => record(c, accountId, workItemId, read, { code: HOLD_SEEN.merged }, extra));
      return "merge_won";
    }
    if (!reading.open || (!reading.autoMerge && reading.entryId === null)) {
      if (arm !== null) await write((c) => record(c, accountId, workItemId, read, { code: HOLD_SEEN.nothingArmed }, extra));
      if (hold.kind === "start") await markWorkPending("stage-resume-sweep");
      return "nothing_armed";
    }

    const whose = await owners(github, arm, reading);
    const takes = (o: Owner | null): boolean => o !== null && (o === "ours" || hold.takesPersons);
    const takeEntry = takes(whose.entry);
    const takeAuto = takes(whose.auto);

    // Refused: no retry can do it. Thrown: not answered, so tried again.
    let refused = false;
    let lost = false;
    // Only this makes a removal ours: GitHub answered our dequeue with success.
    let dequeued = false;
    // GitHub refused the dequeue itself: we know the entry was not taken out by us.
    let entryRefused = false;
    if (takeAuto || takeEntry) await write((c) => askLater(c, accountId, workItemId, read));
    // Auto-merge first: it would put a removed entry straight back.
    if (takeAuto) {
      try {
        if (!(await github.disableAutoMerge(pr))) refused = true;
      } catch {
        // fx-swallow-ok: not answered; recorded below as tried again, with one line
        lost = true;
      }
    }
    if (takeEntry) {
      try {
        const out = await github.dequeuePullRequest?.(pr);
        dequeued = out?.dequeued === true;
        if (out === undefined || (!out.dequeued && out.reason !== "not_queued")) refused = entryRefused = true;
        // "Not in the queue" can be GitHub having merged it meanwhile: a label, or what is left between parts, is never said to hold a merged one.
        else if (!out.dequeued && (hold.kind === "label" || hold.kind === "parts") && (await github.readArm(pr)).merged) {
          await write((c) => record(c, accountId, workItemId, read, { code: HOLD_SEEN.merged }, extra));
          return "merge_won";
        }
      } catch {
        // fx-swallow-ok: not answered; recorded below as tried again, with one line
        lost = true;
      }
    }

    const left = (o: Owner) => [...(whose.entry === o && !takeEntry ? ["arm_entry"] : []), ...(whose.auto === o && !takeAuto ? ["arm_auto"] : [])];
    const persons = left("person");
    const unsettled = whose.unread && left("unknown").length > 0;
    // What was taken is recorded as taken even so: only the arm left unsettled is tried again.
    const failedTake = lost;
    if (unsettled) lost = true;
    const unknown = unsettled ? [] : left("unknown");
    await write(async (c) => {
      // A dequeue that succeeded is written down even where auto-merge could not be switched off.
      if (dequeued || (!refused && !failedTake && (takeAuto || takeEntry))) {
        await record(c, accountId, workItemId, read, { code: PLATFORM_HOLD_CODE, ...(dequeued ? {} : { reasons: [NO_DEQUEUE_REASON] }) }, { ...extra, ...(takeEntry ? { queueEntryId: reading.entryId! } : {}) });
      }
      if (persons.length > 0) await record(c, accountId, workItemId, read, { code: HOLD_SEEN.personLeft, reasons: persons }, extra);
      if (unknown.length > 0) await record(c, accountId, workItemId, read, { code: HOLD_SEEN.ownerUnknown, reasons: unknown }, extra);
      if (refused) await record(c, accountId, workItemId, read, { code: HOLD_SEEN.couldNot, ...(entryRefused ? { reasons: [DEQUEUE_REFUSED_REASON] } : {}) }, extra);
      else if (lost) await record(c, accountId, workItemId, read, await unanswered(c, accountId, workItemId, read), extra);
    });
    if (asksGateAgain(hold.kind) && (takeAuto || takeEntry)) await markWorkPending("stage-resume-sweep");
    if (refused || lost) {
      failedLine();
      return "could_not";
    }
    if (takeAuto || takeEntry) return "taken_back";
    return unknown.length > 0 ? "owner_unknown" : "person_arm_left";
  } catch {
    // fx-swallow-ok: a fixed-code line. The hold is saved and stands; the card says what became of the merge.
    failedLine();
    const read = held;
    if (read !== null) {
      // fx-swallow-ok: the line above already says it; the card falls back on the hold's age
      await write(async (c) => record(c, accountId, workItemId, read, await unanswered(c, accountId, workItemId, read))).catch(failedLine);
    }
    return "could_not";
  }
}
