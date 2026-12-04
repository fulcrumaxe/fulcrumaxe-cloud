/** The app has no deep link to a single screen, so the one link every email carries is the app origin itself; the copy says where to go once it is open. */

export interface EmailText {
  subject: string;
  text: string;
}

/** The engine kinds an email can name (migration 1163). The words below are fixed copy; nothing from a repo is ever interpolated. */
export type EngineKind = "halt_applied" | "agent_blocked" | "gate_failed" | "command_not_confirmed" | "machine_quiet";

export interface EngineMailItem {
  kind: EngineKind;
  count: number;
  /** Whole numbers only (a halt epoch or a PR number). Anything that is not a positive safe integer is dropped here, so no string can ride in. */
  nums?: readonly number[];
}

const ENGINE_ORDER: readonly EngineKind[] = ["halt_applied", "agent_blocked", "gate_failed", "command_not_confirmed", "machine_quiet"];
const MAX_NUMS = 5;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function engineLine(item: EngineMailItem): string {
  const n = item.count;
  const nums = (item.nums ?? []).filter((x) => Number.isSafeInteger(x) && x > 0).slice(0, MAX_NUMS);
  switch (item.kind) {
    case "halt_applied":
      return `${plural(n, "halt was", "halts were")} applied by the engine.${nums.length > 0 ? ` Halt epoch: ${nums.join(", ")}.` : ""}`;
    case "agent_blocked":
      return `${plural(n, "agent", "agents")} stopped as blocked.`;
    case "gate_failed":
      return `${plural(n, "gate", "gates")} failed.${nums.length > 0 ? ` Pull requests: ${nums.map((x) => `#${x}`).join(", ")}.` : ""}`;
    case "command_not_confirmed":
      return `${plural(n, "command was", "commands were")} not confirmed by the machine.`;
    case "machine_quiet":
      return `${plural(n, "engine has", "engines have")} gone quiet.`;
  }
}

/**
 * Fixed copy, counts and the app link. Never the question, an option, an answer, a name, a title or any text of a repo: the email says only that something waits.
 * `first` is asks never emailed before; `reminder` is overdue asks getting their one reminder. `engine` lists the engine kinds with a count each (and, for a halt or a
 * failed gate, the whole numbers only); with none given the output is exactly what it was before engine kinds existed.
 */
export function buildEmailText(input: { appOrigin: string; first: number; reminder: number; engine?: readonly EngineMailItem[] }): EmailText {
  const { first, reminder } = input;
  const engine = ENGINE_ORDER.flatMap((k) => (input.engine ?? []).filter((e) => e.kind === k && e.count > 0));
  const total = first + reminder;
  const noun = (n: number): string => `${n} ${n === 1 ? "decision is" : "decisions are"}`;
  const lines: string[] = [];
  if (first > 0) lines.push(`${noun(first)} waiting for your answer.`);
  if (reminder > 0) lines.push(`${noun(reminder)} overdue.`);
  for (const e of engine) lines.push(engineLine(e));
  let subject: string;
  if (engine.length === 0) {
    subject = first === 0 ? "Reminder: a decision is overdue" : total === 1 ? "A decision is waiting for you" : `${total} decisions are waiting for you`;
  } else if (total === 0) {
    subject = engine.length === 1 ? ENGINE_SUBJECT[engine[0]!.kind] : "The engine needs a look";
  } else {
    subject = "Decisions and engine events are waiting for you";
  }
  lines.push("", `Open ${total > 0 ? "Needs you to answer" : "the Team app"}: ${input.appOrigin}`, "");
  lines.push(total > 0 ? "You get one email per 15 minutes at most, and at most one reminder for each decision." : "You get one email per 15 minutes at most. You can turn each kind off in your engine email preferences.");
  return { subject, text: lines.join("\n") };
}

const ENGINE_SUBJECT: Record<EngineKind, string> = {
  halt_applied: "A halt was applied to your engine",
  agent_blocked: "An engine agent is blocked",
  gate_failed: "A gate failed",
  command_not_confirmed: "A command was not confirmed",
  machine_quiet: "Your engine has gone quiet",
};
