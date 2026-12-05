/**
 * Every email carries the app origin. When an item's repo is known it also carries links into that repo's Console (`/#/team/console?repo=<uuid>`), and an ask or a command also gets a
 * link to its own card (`&item=ask:<uuid>` or `&item=command:<uuid>`). The ids are opaque uuids; no repo text is ever put in an email.
 */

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

/** The items of one repo that get their own link. Halts, gates, blocked agents and quiet machines have no card of their own: they get the repo link only. */
export interface MailRepoLinks {
  repoId: string;
  items?: readonly { kind: "ask" | "command"; id: string }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LINKED_REPOS = 5;
const MAX_LINKED_ITEMS = 10;

function linkLines(origin: string, repos: readonly MailRepoLinks[]): string[] {
  const base = origin.replace(/\/+$/, "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of repos) {
    if (!UUID.test(r.repoId) || seen.has(r.repoId) || seen.size >= MAX_LINKED_REPOS) continue;
    seen.add(r.repoId);
    const repoLink = `${base}/#/team/console?repo=${r.repoId}`;
    out.push(`Console for one of your repos: ${repoLink}`);
    const items = (r.items ?? []).filter((i) => (i.kind === "ask" || i.kind === "command") && UUID.test(i.id)).slice(0, MAX_LINKED_ITEMS);
    for (const i of items) out.push(`  ${i.kind === "ask" ? "A decision" : "A command"}: ${repoLink}&item=${i.kind}:${i.id}`);
  }
  return out;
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
export function buildEmailText(input: { appOrigin: string; first: number; reminder: number; engine?: readonly EngineMailItem[]; links?: readonly MailRepoLinks[] }): EmailText {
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
  lines.push("", `Open ${total > 0 ? "Needs you to answer" : "the Team app"}: ${input.appOrigin}`);
  const links = linkLines(input.appOrigin, input.links ?? []);
  if (links.length > 0) lines.push("", ...links);
  lines.push("");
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
