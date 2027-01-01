/**
 * What a split item adds to the rehearsal, as hooks on the shared driver: the planner's split answer, a part's or a follow-up's build, what a reviewer of a part
 * was told, a person who puts a file back before the merge, and when a split item is finished.
 */
import { randomUUID } from "node:crypto";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { approveSpecs, envelope, holdsLimits, type Hooks, type Item, type Rig, type State } from "./drive";

export interface Part {
  key: string;
  dependsOn: string[];
}

export interface SplitCase {
  /** The planned pull requests of the one item, in the planner's order. */
  parts: Part[];
  /** Before this part's public pull request can merge, a person puts one of its two files back. */
  handEdit?: string;
  /** The first review of this part passes and leaves one follow-up, which the product turns into an item of its own. */
  followUpFrom?: string;
  /** The follow-up is not made an item until a few steps after every planned part has merged. */
  holdFollowUp?: boolean;
}

/** How many steps the follow-up is held back once the parts have merged. */
export const HELD_STEPS = 6;

export const SPLIT_ITEM: Item = { key: "A", category: "feature", changes: "own" };
export const FOLLOW_FILE = "src/a-follow.ts";
const BUILT = "export const changed = 1;";
/** A part's two files: the one it is about, and the one a person may put back. */
export const partPaths = (key: string): [string, string] => [`src/a-${key}.ts`, `src/a-${key}.note.ts`];

/** A patch that adds each file with the one built line. */
const adds = (files: string[]): string => files.map((f) => `diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1 @@\n+${BUILT}\n`).join("");
const followSpec = envelope({ category: "small", feasible: true, reason: "", split_proposed: false, summary: "ITEM-A follow-up", spec: `1. [code] ${FOLLOW_FILE} names the note. (changes something)\n2. A test pins it.`, acceptance_files: [FOLLOW_FILE] });

export function splitHooks(c: SplitCase) {
  /** One line per reviewer run: its role and the part it was told it judges. */
  const told: string[] = [];
  /** One pull request per planned part, and one for the follow-up. */
  const expected = c.parts.length + (c.followUpFrom === undefined ? 0 : 1);
  let left = false;
  let handEdited = false;
  const held = (rig: Rig) => (c.handEdit === undefined || handEdited ? undefined : rig.code.pulls.find((p) => p.state === "open" && p.title.includes(`part ${c.handEdit}`)));
  const followUp = { heldFor: 0, ciHeldFor: 0, parentClosedEarly: false };
  /** The follow-up's own public pull request waits for CI a few steps too: nothing of the follow-up is running then, and the item must still be open. */
  const slow = (rig: Rig) => (c.holdFollowUp && followUp.ciHeldFor <= HELD_STEPS ? rig.code.pulls.find((p) => p.state === "open" && p.title.includes("FOLLOWUP")) : undefined);

  /** While the follow-up is held, the database refuses its item the way it refuses one that is not ready; the item it belongs to must stay open until it has merged. */
  const holdFollowUp = async (rig: Rig, state: State): Promise<void> => {
    const { accountId } = rig.account;
    const parts = state.items.filter((i) => i.stage === "merged").length;
    const closed = await rig.admin.query("SELECT 1 FROM work_items WHERE stage = 'closed' AND id IN (SELECT parent_id FROM work_items WHERE account_id = $1 AND planned_pr_key IS NOT NULL)", [accountId]);
    const done = await rig.admin.query("SELECT 1 FROM work_items WHERE account_id = $1 AND follow_up_id IS NOT NULL AND stage = 'merged'", [accountId]);
    if (closed.rows.length > 0 && done.rows.length === 0) followUp.parentClosedEarly = true;
    if (slow(rig)) {
      followUp.ciHeldFor += 1;
      rig.did.push("the follow-up's CI is still running");
    }
    if (parts< c.parts.length || followUp.heldFor > HELD_STEPS) return;
    followUp.heldFor += 1;
    if (followUp.heldFor <= HELD_STEPS) rig.did.push("the follow-up is still held back");
    else await rig.admin.query("DROP TRIGGER rehearsal_hold_follow_up ON work_items");
  };

  const hooks: Hooks = {
    agent: async ({ call, prompt, item, branch }, rig) => {
      if (branch && item) {
        const follow = prompt.includes("Build only this follow-up");
        const key = follow ? "follow" : /Build only this planned PR: ([a-z0-9-]+)\./.exec(prompt)?.[1];
        if (key === undefined) throw new Error("a build of the split item names no planned PR");
        // A part is built on a private main that already holds what it needs; a follow-up on one that holds every part.
        const from = rig.github.head(rig.own, branch) ?? /builds on the commit ([0-9a-f]{40})/.exec(prompt)?.[1] ?? "main";
        for (const needed of follow ? c.parts.map((p) => p.key) : c.parts.find((p) => p.key === key)!.dependsOn) {
          const has = rig.github.git(rig.own.dir, "ls-tree", "--name-only", from, partPaths(needed)[0]) !== "";
          rig.did.push(`${key} is built ${has ? "with" : "WITHOUT"} the change of ${needed}`);
        }
        const files: string[] = follow ? [FOLLOW_FILE] : partPaths(key);
        await rig.build(item, branch, prompt, adds(files));
        return envelope({ verdict: "done", summary: `ITEM-${item.key} done`, files_touched: files, tests: "pnpm test: 1 passed" });
      }
      if (call.role === "project-manager" && prompt.includes("FOLLOWUP")) return followSpec;
      if (call.role === "project-manager" && item) {
        const files = c.parts.flatMap((p) => partPaths(p.key));
        const planned_prs = c.parts.map((p) => ({ key: p.key, title: `ITEM-A part ${p.key}`, depends_on: p.dependsOn }));
        return envelope({ category: "feature", feasible: true, reason: "", split_proposed: true, planned_prs, summary: "ITEM-A", spec: `1. ITEM-A changes ${files.join(", ")}.\n2. A test pins it.`, acceptance_files: files });
      }
      if (!["code-reviewer", "security-reviewer", "acceptance-tester"].includes(call.role)) return undefined;
      const part = /the planned part `([a-z0-9-]+)`/.exec(prompt)?.[1];
      // A follow-up is no planned part: its reviewer is told the follow-up's own Spec.
      told.push(`${call.role}:${part ?? (prompt.includes("ITEM-A follow-up") ? "follow-up" : "NOT TOLD")}`);
      if (call.role === "code-reviewer" && !left && part !== undefined && part === c.followUpFrom) {
        left = true;
        rig.did.push(`review of ${part} leaves a follow-up`);
        return envelope({ verdict: "pass", summary: "ok", follow_ups: [{ title: "ITEM-A FOLLOWUP name the note", why: "The note could say what it is for.", file: partPaths(part)[1] }] });
      }
      return undefined;
    },
    // CI does not finish before the person has made their commit: they are quicker than CI.
    ciRunning: (rig) => held(rig) !== undefined || slow(rig) !== undefined,
    presses: async (rig, state) => {
      const pull = held(rig);
      if (pull) {
        handEdited = true;
        // Back as it was before the part: the part added the file, so it goes.
        const note = partPaths(c.handEdit!)[1];
        rig.github.commit(rig.code, pull.head, {}, "a person puts one file back", pull.head, `diff --git a/${note} b/${note}\ndeleted file mode 100644\n--- a/${note}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${BUILT}\n`);
        rig.github.hooks.push({ action: "synchronize", repo: rig.code, pull });
        rig.did.push(`person puts a file of ${c.handEdit} back`);
        // The platform does not merge a head it did not push, so the person merges their own.
        const merged = await rig.github.request({ method: "PUT", path: `/repos/${rig.publicName}/pulls/${pull.number}/merge`, body: { merge_method: "squash" } });
        if (merged.status !== 200) throw new Error(`the person's merge was refused: ${merged.status}`);
        rig.did.push(`person merges ${c.handEdit}`);
      }
      await approveSpecs(rig, state);
      if (c.holdFollowUp) await holdFollowUp(rig, state);
      // What a split item waits for (a part's arrival on private main, the parent's close) is done by sweeps that, with nothing marked, only look again at their
      // half-hour backstop; and the run-action sweep takes a start that nothing kicked only once it is some seconds old. The steps take far less time than
      // either, so time is let pass: the sweeps are marked as due, and a start is made old enough.
      for (const sweep of ["proposal-verify-sweep", "run-action-sweep"] as const) await markWorkPending(sweep);
      await rig.admin.query("UPDATE run_action_requests SET created_at = created_at - interval '1 hour' WHERE account_id = $1 AND state = 'accepted' AND created_at > now() - interval '30 minutes'", [rig.account.accountId]);
    },
    // A split item closes itself once every part has merged, and closed items are not read: what is left are the parts.
    done: (rig, state) => state.items.length === expected && state.items.every((i) => i.stage === "merged") && rig.scheduler.live().length === 0 && rig.own.pulls.every((p) => p.state !== "open"),
    // The weekly auto-start limit is the account's, not an item's.
    check: (rig, state, at) => {
      const own = state.limits.map((l, i) => ({ l, spent: state.spent[i]! })).filter(({ l }) => l[0] !== "weekly_autostart");
      holdsLimits(rig, { ...state, limits: own.map((o) => o.l), spent: own.map((o) => o.spent) } satisfies State, at);
    },
  };

  /** A split item's parts start by themselves: the account's weekly auto-start limit and the launch decision set to act, both plain tenant settings. */
  const letPartsStart = async (rig: Rig): Promise<void> => {
    const { accountId, userId, repoId } = rig.account;
    await rig.admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'weekly_autostart', 500, 1, $3)", [randomUUID(), accountId, userId]);
    await rig.admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', 'act', 'autonomous', 1, $3)", [accountId, repoId, userId]);
    rig.did.push("person lets parts start by themselves");
    if (!c.holdFollowUp) return;
    await rig.admin.query("CREATE OR REPLACE FUNCTION rehearsal_hold_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'rehearsal_held' USING ERRCODE = '55000'; END $$");
    await rig.admin.query("CREATE TRIGGER rehearsal_hold_follow_up BEFORE INSERT ON work_items FOR EACH ROW WHEN (NEW.follow_up_id IS NOT NULL) EXECUTE FUNCTION rehearsal_hold_follow_up()");
  };

  return { hooks, letPartsStart, told, followUp };
}
