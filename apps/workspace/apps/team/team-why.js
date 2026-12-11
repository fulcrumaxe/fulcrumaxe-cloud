// The Console's "Why" table: for each closed reason the engine can give, one plain sentence and one next step. Lazily loaded (a literal import() in team-console.js and
// team-app.js, on the first click of a "Why?" link), so it is not a boot file. No DOM here except toggleWhy, which writes text nodes only.
//  - Every code is a closed word of the protocol (packages/runner-protocol: SPAWN_BLOCKED_REASONS, HOST_REASONS, COMMAND_REFUSALS, GATE_RESULTS, GATE_NAMES). The unit test
//    derives the lists from those exports and fails when a code has no entry, so a new code cannot ship without words.
//  - A code the table lacks (an older page, a newer engine) gets the neutral line. The server's own text is never shown, and the unknown code is not echoed.
import { h } from "../_lib/dom.js";

const e = (sentence, next) => ({ sentence, next });
export const SPAWN_BLOCKED = {
  circuit_breaker: e("This Discussion's circuit breaker is open: three agents in a row failed on it, so the engine stopped starting more for it.", "Find out why they failed, then reset the breaker for that Discussion on the machine (circuit_breaker.py reset, with its number). A success on it clears the count too."),
  budget: e("The engine's token budget for this session is used up.", "Raise session_ceiling under budget in the repository's .autonomous-team/config.json, or start a fresh budget session on the machine. Your plan's own usage cap is separate."),
  planned_prs: e("The Spec does not say how many pull requests it needs, and the engine will not start an executor without that.", "Add a planned_prs: N line to the Spec on that Discussion, then ask again."),
  no_spec: e("There is no agreed Spec to build from yet.", "Write or finish the Spec on that Discussion, then ask again."),
  halted: e("The engine is halted, so nothing new may start.", "Clear the halt when you are ready for work to continue."),
  cloud_denied: e("Your cloud account does not allow this agent to start right now.", "Check your plan and the dial for starting agents, then try again."),
  cloud_unreachable: e("The engine could not reach the cloud to ask whether it may start.", "Check the machine's network connection. It tries again on its own."),
  other: e("The engine did not start this agent and did not say why.", "Check the engine's own log on the machine."),
};
export const HOST_STOPPED = {
  stopped_by_person: e("Someone stopped the engine on purpose.", "Use Start day or Resume loop when you want it to run again."),
  halted: e("The engine stopped because a halt was applied.", "Clear the halt, then start it again."),
  crash_loop: e("The engine kept crashing, so it stopped itself instead of trying forever.", "Look at the engine's log on the machine, fix the cause, then start it again."),
  operate_off: e("Operate is switched off on that machine, so the engine was stopped.", "Switch Operate on for the machine if you want it to run."),
  machine_shutdown: e("The machine itself shut down or restarted.", "Start the machine again, then start the engine."),
};
// The runner's own refusal to connect a repository's engine (BRIDGE_REFUSAL_REASONS). "Engine silent" is all the page can say without it; every next step ends with the runner trying again by itself.
export const BRIDGE_REFUSED = {
  unsafe_manifest: e("The engine's install record on your machine can be changed by other users, or is a link or another user's file, so the runner won't start the engine from it.", "On the machine, run chmod go-w on the engine's install files (start with .autonomous-team/engine-install.json), or reinstall the engine. The runner looks again within seconds, and fx-runner engine-bridge status shows what it sees."),
  no_manifest: e("The runner found no engine install record in this repository on the machine.", "Check that the repository on the machine is the one the engine is installed in, or install the engine there. The runner looks again within seconds."),
  bad_version: e("The engine's install record does not hold a version the runner can read.", "Reinstall or update the engine so its install record is written again. The runner looks again within seconds."),
  unexpected: e("The runner could not check this repository's engine files and did not say why.", "Run fx-runner engine-bridge status on the machine, and look at the runner's log."),
};
/** The line shown once a refusal is over: the runner said it connects the engine again. Not a code table: there is one cause. */
export const BRIDGE_RECOVERED = "The runner can use the engine again.";
export const REFUSAL = {
  signature_invalid: e("The runner could not check that the command came from you. A machine clock that is wrong by more than a minute can cause this.", "Check the machine's clock, then send it again. If it keeps happening, update the runner."),
  wrong_runner: e("The command was addressed to a different runner.", "Send it again from this repository's page."),
  wrong_repo: e("The command was addressed to a different repository.", "Send it again from the repository you meant."),
  expired: e("The command waited too long before the runner could apply it. A machine clock that is wrong can make it look too old.", "Check the machine is online and its clock is right, then send it again."),
  seq_not_increasing: e("The runner had already seen a newer command, so it ignored this older one.", "Send it again if it is still wanted."),
  halted: e("The engine is halted, and a halt refuses every command.", "Clear the halt first, then send it again."),
  operate_off: e("Operate is off on that machine, so it takes no commands.", "Switch Operate on for the machine, then send it again."),
  host_not_running: e("The engine is not running on that machine.", "Start the engine, then send it again."),
  unknown_ask: e("That question is no longer open.", "Reload the list. It may have been answered already."),
  unknown_agent: e("That agent is not running any more.", "Look at the lanes for what is running now."),
  ceiling: e("A limit stopped it: a spawn blocked by the circuit breaker, the budget, the planned-PR rule or the cloud's denial, or a dial set above the cloud's ceiling.", "For a spawn, open the blocked row on the timeline for the exact limit and use its Why?. For a dial, choose a level the cloud allows."),
  already_answered: e("That question already has an answer.", "Nothing more to do. A second answer was refused so nothing is recorded twice."),
  checkout_not_found: e("The runner found no copy of this repository on the machine.", "Pick the folder where it lives, or run the connect command the Team page shows."),
  checkout_ambiguous: e("The runner found more than one copy and could not tell which to use.", "Pick the folder you mean."),
  checkout_layout_unexpected: e("The copy on the machine is not laid out the way the runner expects.", "Use a plain clone of the repository, then try again."),
  checkout_incomplete: e("The copy on the machine is missing files the engine needs.", "Finish the clone, then try again."),
  checkout_unsafe: e("The runner would not use that folder because it is not safe to use.", "Choose a folder you own and nobody else can write to."),
  checkout_mismatch: e("The copy on the machine belongs to a different repository.", "Pick the folder for this repository."),
  repo_root_invalid: e("The folder chosen is not the top of a repository.", "Pick the top folder of the clone."),
  repo_not_paired: e("This repository is not paired with the runner yet.", "Pair it from the Team page, then try again."),
  engine_version_unusable: e("The engine on that machine is a version the runner cannot work with.", "Update the engine and the runner, then try again."),
  state_dir_missing: e("The engine's state folder does not exist on the machine.", "Start the engine once on the machine so it creates it."),
  state_dir_unreadable: e("The runner cannot read the engine's state folder.", "Fix the folder's permissions, then try again."),
  state_dir_shared: e("The engine's state folder is shared with another repository.", "Give each repository its own state folder."),
  state_dir_reserved: e("The engine's state folder sits in a place the runner keeps for itself.", "Move it somewhere else, then try again."),
  state_dir_unchecked: e("The runner could not check the engine's state folder.", "Try again. If it keeps happening, check the folder on the machine."),
  too_many_repos: e("This runner already watches as many repositories as it can.", "Turn watch off for one you do not need, then try again."),
  settings_damaged: e("The runner's settings file is damaged.", "Repair or remove the file on the machine, then try again."),
  bridge_failed: e("The connection to the engine failed and the runner did not say why.", "Try again. If it keeps happening, check the runner's log."),
};
/** A gate result: the ending of "The <gate> ..." and the next step. */
export const GATE_RESULT = {
  pass: { ending: "passed", next: "Nothing to do. The next step can go ahead." },
  fail: { ending: "failed", next: "Read the reviewer's notes on the pull request, fix what it found, and push again." },
  error: { ending: "could not finish because of an error", next: "This is a fault in the check, not a verdict on the change. Run it again, and check the machine if it repeats." },
  skipped: { ending: "was skipped", next: "A gate your settings do not require, or one with nothing to check. Turn it on in your dials if you want it to run." },
};
export const GATE_NAME = { gate1: "tests and checks", code_review: "code review", security_review: "security review", acceptance: "acceptance test", browser: "browser test", ci_full: "full CI run" };
export const NEUTRAL = e("The engine gave a reason this page does not know.", "Reload the page. The engine's own log on the machine has the detail.");

const TABLES = { spawn_blocked: SPAWN_BLOCKED, host_stopped: HOST_STOPPED, bridge_refused: BRIDGE_REFUSED, refusal: REFUSAL };

/** The sentence and next step for a code, from the closed table: `{ sentence, next, known }`. A group or code the table lacks gets the neutral line. `ctx.gate` names a gate. */
export function whyFor(group, code, ctx = {}) {
  if (group === "gate") {
    if (typeof code !== "string" || !Object.hasOwn(GATE_RESULT, code)) return { ...NEUTRAL, known: false };
    const name = ctx && typeof ctx.gate === "string" && Object.hasOwn(GATE_NAME, ctx.gate) ? GATE_NAME[ctx.gate] : "check";
    return { sentence: "The " + name + " " + GATE_RESULT[code].ending + ".", next: GATE_RESULT[code].next, known: true };
  }
  const t = Object.hasOwn(TABLES, group) ? TABLES[group] : null;
  return t && typeof code === "string" && Object.hasOwn(t, code) ? { ...t[code], known: true } : { ...NEUTRAL, known: false };
}

/** Opens or closes a "Why?" region (`want` true or false sets it, none toggles). `region` is filled with text nodes only. Returns whether it is open now. */
export function toggleWhy(btn, region, group, code, ctx, want) {
  const open = want === undefined ? region.hidden : want;
  if (open) {
    const w = whyFor(group, code, ctx);
    region.replaceChildren(h("span", null, h("strong", null, "Why: "), w.sentence + " ", h("strong", null, "Next: "), w.next));
  }
  region.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  return open;
}
