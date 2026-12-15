/**
 * The decision-type catalogue (D#7 DP1, DP-OD7).
 *
 * One entry per decision type, shaped like `packages/roles/src/manifest.ts`.
 * This is THE catalogue -- DP-OD7 is binding: later subsystems (D#5, D#6,
 * and DP5's declared-classes guard) contribute entries here, none keeps its
 * own. A decision type absent from this list is unknown, and unknown
 * escalates to class 3 (C1) -- see `decide.ts`, which never guesses.
 *
 * This is a frozen v1 list: `test/catalogue.test.ts` enumerates it exactly,
 * so an addition or removal is a deliberate, reviewed change to this file,
 * not a silent drift.
 *
 * `timeoutOutcomes` (D#7 DP12a-1, DP-C5 R2) lists what an unanswered ask may resolve to for the entry. Only the two internal,
 * reversible-before-build class-2 entries, and `run_extension` (D#7 DP13: proceeding means continuing a run, still through `reserve()`
 * and the ceilings), allow `proceed_recommended`; every other asked entry is `stop_and_flag` only, and a class-1
 * entry (never asked) has none. A later class-3 entry is `stop_and_flag` only unless its own reviewed PR says otherwise and names why.
 *
 * `allowedDispositions` values use DP-C1's `ask | announce | act`
 * vocabulary. An entry that does not lock itself more conservatively than
 * its class allows lists every disposition its class's presets can ever
 * propose for it, so the preset's choice is never clamped away.
 */
import type { CatalogueEntry } from "./types.js";

/**
 * Which catalogue decided (D#7 DP3b, DP-C3b). The receipt writer stamps
 * this on every receipt itself -- it is never a caller input -- so a
 * receipt says which version of the dials' vocabulary resolved it.
 * `test/catalogue-version.test.ts` pins a hash of the catalogue and the
 * three presets next to this number: changing either without bumping it
 * (and updating the pin) fails that test.
 */
export const CATALOGUE_VERSION = 12;

/**
 * How long a class-2 or class-3 decision stays free to reverse, in hours (D#7 C23: a per-entry catalogue field, 24 h, the same on every
 * preset including Autonomous; it is a catalogue field, not a setting). Entries that cannot be reversed carry it too and ignore it.
 */
export const DEFAULT_REVERSAL_WINDOW_HOURS = 24;

export const CATALOGUE: readonly CatalogueEntry[] = [
  // --- class 1: automated_with_monitoring -- never asked ---
  {
    id: "dependency_patch_bump",
    class: "automated_with_monitoring",
    defaultDisposition: "act",
    allowedDispositions: ["act"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: [],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "retry_transient_step_failure",
    class: "automated_with_monitoring",
    defaultDisposition: "act",
    allowedDispositions: ["act"],
    reversal: {
      availability: "not_reversible",
      reason:
        "a retry consumes compute and leaves no artifact of its own to undo; there is nothing to reverse",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: [],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },

  // --- class 2: human_over_the_loop -- ask, announce, or act, per preset ---
  {
    id: "nonbreaking_refactor_approach",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag", "proceed_recommended"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "test_strategy_choice",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag", "proceed_recommended"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#6 R2b-4a (C31): a runner run uses the Claude plan of the member whose subscription runner takes it. Cautious asks for each
    // run, Balanced approves at claim and says so, Autonomous approves at claim. The default when a repo has no dial row is
    // `announce`: the plan holder's own per-runner consent is the deliberate act, and an admin who wants per-run asking sets the
    // repo (or just this decision) to `ask`. Class 2 and not class 3, because class 3 asks at every level, which is the very thing
    // the owner ruled against; spending another member's plan without that member's consent stays impossible at every level.
    id: "runner_run_on_member_plan",
    class: "human_over_the_loop",
    defaultDisposition: "announce",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Stop-and-flag only: going ahead on silence would spend a member's plan without that member's consent (D#7 DP12a-1).
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  // D#483 S5-a: starting work. The three small kinds share one shape: the person's dial moves them (Cautious asks, Balanced
  // starts and says so, Autonomous starts). With no dial row the default is `ask`: starting work is a person's approval until they
  // choose a preset or set the dial; the start gate
  // still needs a confirmed weekly auto-start envelope and the hard rules in `resolveStart` before anything starts.
  {
    id: "start_work_small",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Ruling R-7-DP12a1-4: starting work belongs to the person or the auto-start toggle, never to a timeout, so stop-and-flag only.
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "start_work_bug",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Ruling R-7-DP12a1-4: starting work belongs to the person or the auto-start toggle, never to a timeout, so stop-and-flag only.
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "start_work_doc",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Ruling R-7-DP12a1-4: starting work belongs to the person or the auto-start toggle, never to a timeout, so stop-and-flag only.
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // Launching a sub-item of a parent a person already approved: a planned PR or task of its approved Spec, a fix round, or a
    // follow-up child inside the parent's scope. The envelope limit is the same at every preset (a sub-item never passes the
    // parent's envelope); `resolveSubItemLaunch` checks that before this dial is read.
    id: "launch_sub_item",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Ruling R-7-DP12a1-4: starting work belongs to the person or the auto-start toggle, never to a timeout, so stop-and-flag only.
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#587: building a Feature, Project or Critical item once its Spec is written and published. The person's one approval of the item started the panel and
    // the Spec; this dial says whether the build then follows with no second click. Only Autonomous goes on by itself: Balanced's `announce` clamps to `ask`, so
    // Balanced and Cautious keep asking ("Approve the Spec and build"). Outside text, the spend limits and a halt are checked after this dial, never skipped by it.
    id: "approve_spec_build",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#7 AAP-a1: an agent asks to run one tool call (a customer's own approval service or our gateway raises it). Unlike a decision
    // request this is a real call with exact arguments, so a person's rules may approve or deny it by what the call IS, never by what the
    // agent says about it. Cautious asks for each call; a rule can only approve when this dial resolves to `announce` or `act`. A call that
    // ran can't be un-run, and silence is never a go-ahead: the only timeout outcome is stop-and-flag (R-7-AAP-2).
    id: "tool_call",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: {
      availability: "not_reversible",
      reason: "a tool call that ran can't be un-run; you can deny the next one",
    },
    customerProximity: "internal_only",
    dataSensitivity: "customer_data",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#7 DP13: a run reaches its limit and the platform (not a role card or tool) asks whether to extend it. The extension rules always
    // decide whether an extension is allowed at all; this dial decides whether to ask. Cautious asks, Balanced announces, Autonomous acts.
    // Declared through `PLATFORM_DECLARATIONS` (declared.ts), never by a card or a tool.
    id: "run_extension",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: {
      availability: "not_reversible",
      reason: "compute already spent can't be unspent; you can stop the run at any time",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag", "proceed_recommended"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#7 DW-R4: the merge gate merging a pull request once its reviews pass. The gate reads this together with the repository's
    // auto-merge role setting and both must allow. With no dial row the default is `act`, so a repository that never set this behaves as
    // before (the role setting alone decides). Cautious asks (a person merges), Balanced merges and says so, Autonomous merges. No ask is
    // raised: for `ask` the person's own merge click is the answer, so silence has one outcome, stop-and-flag.
    id: "merge_after_reviews",
    class: "human_over_the_loop",
    defaultDisposition: "act",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: {
      availability: "not_reversible",
      reason: "a merge can't be undone from here; turn the setting off to stop the next one",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#601 MEM-10: an agent's low-risk memory proposal (a fact or a command, for one item or one repository) approved by the person's own setting
    // instead of by a click. Default `ask`, and no preset moves it: approved memory is read into later prompts, so a person raises it on purpose,
    // per repository, and only as far as `announce` (the review screen says what was approved and offers Undo). It is never `act`. Role and account
    // memory, every other kind, and imported or runner-sourced proposals are outside it in code and in the database, whatever the setting says.
    // The undo is the review screen's own (retire the entry), not a compensation, so the receipt page has nothing to offer for it.
    id: "memory_auto_approve",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["announce", "ask"],
    reversal: { availability: "compensating_work" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // No ask is raised for it: at `ask` the proposal waits for a person, as every proposal did before, so silence has one outcome (the guard in
    // catalogue.test.ts wants every class 2 entry to name it).
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // D#7 DP7-1: the receipt a reversal leaves, pointing at the receipt it reverses (`reverses_receipt_id`). `chosen` is `reversed` or
    // `reverse_refused`, never free text. The reversal itself can't be un-reversed: a second attempt on the same receipt replays the first.
    id: "reversal_recorded",
    class: "human_over_the_loop",
    // A record of an undo a person already made, not a choice to make: locked to `act` so no preset or setting turns it into a question.
    defaultDisposition: "act",
    allowedDispositions: ["act"],
    reversal: {
      availability: "not_reversible",
      reason: "a reversal is a record of what a person already undid; to change course, make a new decision",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "publish_deprecation_notice",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    // Locked more conservatively than its class strictly requires: a
    // customer-facing notice is reversible only by publishing a
    // retraction (a compensating action, DP7), so this entry stays
    // ask-only regardless of preset until that exists.
    allowedDispositions: ["ask"],
    reversal: { availability: "compensating_work" },
    customerProximity: "customer_facing",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },

  // D#842 EB-9a: the engine's three decisions, asked of the cloud before the engine acts (spawn an agent, merge a pull request,
  // flip a Spec to ready). The engine runs on a customer's own machine, so each is internal-only with no data of its own.
  // `engine_spec_ready` offers only act or ask: Balanced proposes announce, which clamps to ask, and a Feature or Critical Spec
  // is resolved through `start_parent_item` instead (see `engineDecide.ts`), so this entry never loosens that start.
  {
    id: "engine_spawn",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "engine_merge",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "announce", "ask"],
    reversal: {
      availability: "not_reversible",
      reason: "a merge can't be undone from here; halt the engine or tighten the dial to stop the next one",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "engine_spec_ready",
    class: "human_over_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["act", "ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },

  // --- class 3: human_in_the_loop -- always asked ---
  {
    // D#7 DP7-1: the third reversal on one work item. The first two are `reversal_recorded`; from the third on a person is asked, at
    // every preset (the cap is 2 per work item). Written by the reversal definer itself, which counts the earlier reversals.
    id: "reversal_over_cap",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: {
      availability: "not_reversible",
      reason: "the extra reversal waits for a person's answer; once answered it is a record, not something to undo",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "publish_release_artifact",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: {
      availability: "not_reversible",
      reason:
        "a published release artifact may already be downloaded by users; pulling it does not undo those downloads",
    },
    customerProximity: "customer_facing",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    id: "external_paid_api_call",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: {
      availability: "not_reversible",
      reason: "money already spent cannot be unspent by this system",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // The first start of a feature, project or critical item. Always asked, at every preset.
    id: "start_parent_item",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Class 3 added after v1: stop-and-flag only (D#7 R2 v1 clamps).
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // An item reached its spend envelope and would go past it.
    id: "spend_past_envelope",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: {
      availability: "not_reversible",
      reason: "money already spent cannot be unspent",
    },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Going past a spend envelope on silence is never allowed: stop-and-flag only.
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
  {
    // An item that started as small, doc or bug and that triage then classifies higher.
    id: "start_after_reclassify",
    class: "human_in_the_loop",
    defaultDisposition: "ask",
    allowedDispositions: ["ask"],
    reversal: { availability: "reversible_before_build" },
    customerProximity: "internal_only",
    dataSensitivity: "none",
    // Class 3 added after v1: stop-and-flag only (D#7 R2 v1 clamps).
    timeoutOutcomes: ["stop_and_flag"],
    reversalWindowHours: DEFAULT_REVERSAL_WINDOW_HOURS,
  },
] as const;

/** Looks up one catalogue entry by id. `undefined` for a type not in the catalogue. */
export function getCatalogueEntry(id: string): CatalogueEntry | undefined {
  return CATALOGUE.find((entry) => entry.id === id);
}

export const CATALOGUE_IDS: readonly string[] = CATALOGUE.map((entry) => entry.id);
