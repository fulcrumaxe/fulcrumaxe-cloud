import { endsWithEnvelopeBlock, extractAgentOutputEnvelope } from "./envelope.js";

/**
 * The reviewers' answer as structured output (`--json-schema`): the CLI makes the session hand its verdict in through a tool before it ends, so a review that ends
 * in prose does not lose it. OFF unless switched on: it is not proven yet that a run with a limited tool list still gets the answer tool. Switched on, a pass needs
 * the structured answer. Where it and the `AGENT_OUTPUT` block both exist, their findings, unchecked criteria and follow-ups are joined; where their verdicts differ
 * nobody knows which was meant, so the answer is "could not check" (a named defect still reads as needs-fix). The schema is loose on purpose: only what a missing value would make unreadable is
 * required, and every other field the block carries is allowed.
 */

/** The value of the switch that turns the request on, on either side. Anything else, or unset, is off. */
export const REVIEW_SCHEMA_ON = "on";

const WORDS = ["pass", "needs-fix", "fail"] as const;
/** The roles that are asked, and whether each may answer "unverifiable" (its prompt offers that word). */
const ASKED: Readonly<Record<string, boolean>> = { "code-reviewer": true, "acceptance-tester": true, "security-reviewer": false };

const written = { type: "string", minLength: 1, pattern: "\\S" } as const;

function schema(role: string, mayBeUnverifiable: boolean): Record<string, unknown> {
  // The acceptance tester checks numbered criteria; the code reviewer's unchecked behaviour has no number.
  const numbered = role === "acceptance-tester";
  const entry = { type: "object", required: numbered ? ["number", "criterion", "reason"] : ["criterion", "reason"], properties: { number: { type: "integer", minimum: 1 }, criterion: written, reason: written } };
  return {
    type: "object",
    description: "Your final answer: the same object as your AGENT_OUTPUT block, with every field of it.",
    required: ["verdict"],
    properties: {
      verdict: { type: "string", enum: [...WORDS, ...(mayBeUnverifiable ? ["unverifiable"] : []), "checkpoint"] },
      summary: { type: "string" },
      findings: { type: "array", description: "Every problem found, as in the block. Empty when there is none." },
      ...(mayBeUnverifiable ? { unverifiable: { type: "array", items: entry } } : {}),
    },
    // One chain, not a list: a tool's input schema may not have `allOf`, `anyOf` or `oneOf` at its top level.
    if: { properties: { verdict: { const: "checkpoint" } } },
    then: { required: ["summary"] },
    ...(mayBeUnverifiable ? { else: { if: { properties: { verdict: { const: "unverifiable" } } }, then: { required: ["unverifiable"], properties: { unverifiable: { type: "array", minItems: 1 } } } } } : {}),
  };
}

/** The schema this role's run is started with, or undefined: the role is not asked, or the switch is not on. */
export function reviewSchemaFor(role: string, switched?: string): Record<string, unknown> | undefined {
  if (switched !== REVIEW_SCHEMA_ON || !Object.hasOwn(ASKED, role)) return undefined;
  return schema(role, ASKED[role]!);
}

const word = (o: Record<string, unknown>): string => (typeof o.verdict === "string" ? o.verdict.trim().toLowerCase() : "");
const KNOWN: ReadonlySet<string> = new Set([...WORDS, "unverifiable", "checkpoint"]);
const logged = (o: Record<string, unknown>): string => (KNOWN.has(word(o)) ? word(o) : "other");

/** Whole entries that say nothing (`namesDefect` in @fx/core has the same list; a test keeps the two equal). */
const NOTHING: ReadonlySet<string> = new Set(["", ...["none", "n/a", "-", "no findings", "no defects found"].flatMap((w) => [w, `${w}.`])]);
const says = (v: unknown): boolean => (typeof v === "string" ? !NOTHING.has(v.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "").toLowerCase()) : v !== null && v !== undefined);
/** A list in any form an answer holds it: a list, one text or one object. */
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === "string" || (typeof v === "object" && v !== null && Object.keys(v).length > 0) ? [v] : []);

/** The list fields of both places, joined: what says nothing is dropped, and exact repeats. A field neither place wrote is left out. */
function joinedLists(structured: Record<string, unknown>, block: Record<string, unknown>): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of ["findings", "unverifiable", "follow_ups"]) {
    if (structured[key] === undefined && block[key] === undefined) continue;
    const seen = new Map<string, unknown>();
    for (const entry of [...listOf(structured[key]), ...listOf(block[key])]) if (says(entry)) seen.set(JSON.stringify(entry), entry);
    out[key] = [...seen.values()];
  }
  return out;
}

/** Half of what a card shows of a summary, so both survive. */
const SIDE_SUMMARY_CHARS = 260;
const side = (name: string, o: Record<string, unknown>): string => `${name} (${logged(o)}): ${typeof o.summary === "string" && o.summary.trim() !== "" ? o.summary.trim().slice(0, SIDE_SUMMARY_CHARS) : "no summary"}`;
const asLine = (v: unknown): string => (typeof v === "string" ? v : typeof (v as { criterion?: unknown } | null)?.criterion === "string" ? (v as { criterion: string }).criterion : JSON.stringify(v));

export interface CombinedAnswer {
  /** Undefined: the run gave no verdict. */
  answer: Record<string, unknown> | undefined;
  /** Set when the two verdicts differ: the words only, for the log. */
  differ?: { structured: string; block: string };
}

/** Whether an answer says anything about the code: it has a verdict key, whatever it holds, or names a defect. A handoff note does neither. */
const speaks = (o: Record<string, unknown>): boolean => Object.hasOwn(o, "verdict") || listOf(o.findings).some(says);

/** A list of unchecked criteria a person can read: the same rule as `unreadUnverifiableSql` in @fx/core (a test keeps the two equal). */
const readableList = (v: unknown): boolean => Array.isArray(v) && v.some((e) => e !== null && typeof e === "object" && !Array.isArray(e) && typeof (e as { criterion?: unknown }).criterion === "string" && (e as { criterion: string }).criterion.trim() !== "");

/** A block with no structured answer beside it stands only where green checks cannot make a pass of it: a pass, or "could not check" with a readable list and no defect, is no verdict. */
const standsAlone = (block: Record<string, unknown>): boolean => word(block) !== "pass" && !(word(block) === "unverifiable" && !listOf(block.findings).some(says) && readableList(block.unverifiable));

/**
 * The answer of a run that was asked for a structured one. `structured` is the last `structured_output` any result line carried: undefined, none did; null, it
 * was there and could not be used (not an object, or too large). Never better than what either of the two alone would give. `block` is the run's last block, if it wrote one.
 */
export function combineReviewAnswer(structured: Record<string, unknown> | null | undefined, block: Record<string, unknown> | undefined): CombinedAnswer {
  try {
    return combined(structured, block);
  } catch {
    // fx-swallow-ok: an entry nested too deep to be compared cannot be stored either; no verdict, and the review is run again
    return { answer: undefined };
  }
}

function combined(structured: Record<string, unknown> | null | undefined, block: Record<string, unknown> | undefined): CombinedAnswer {
  // An answer that cannot be used (null), none, or one that says nothing: the block is all there is, and it stands only where it is stricter than a pass.
  if (structured === null || structured === undefined || !speaks(structured)) return { answer: block !== undefined && standsAlone(block) ? block : undefined };
  if (block === undefined) return { answer: structured };
  const lists = joinedLists(structured, block);
  // A block that says nothing (a handoff note) is not a second verdict: its fields are kept.
  // One with no verdict word that lists unchecked points says it could not check them, which is not a pass either.
  const unchecking = word(structured) === "pass" && word(block) === "" && listOf(block.unverifiable).some(says);
  // A verdict key that holds no word is not a verdict anybody can rely on, whatever the block says.
  const unworded = Object.hasOwn(structured, "verdict") && word(structured) === "";
  if ((speaks(block) && word(structured) !== word(block)) || unchecking || unworded) {
    const { unverifiable, ...kept } = lists;
    const unchecked = [structured.not_checked, block.not_checked, ...(unverifiable ?? []).map(asLine)].filter((t): t is string => typeof t === "string" && t.trim() !== "");
    return {
      differ: { structured: logged(structured), block: logged(block) },
      answer: {
        verdict: "unverifiable",
        // No `unverifiable` list on purpose: green CI covers that word only with a readable list, in this cloud and in one that does not know the flag below.
        verdicts_differ: true,
        ...kept,
        summary: `${side("Structured answer", structured)}\n${side("Final block", block)}`,
        ...(unchecked.length > 0 ? { not_checked: unchecked.join("; ") } : {}),
        ...(structured.security_review_needed === true || block.security_review_needed === true ? { security_review_needed: true } : {}),
      },
    };
  }
  // The stricter of the two: what either place found or flagged stands.
  const answer: Record<string, unknown> = { ...block, ...structured, ...lists };
  if ((typeof structured.summary !== "string" || structured.summary.trim() === "") && block.summary !== undefined) answer.summary = block.summary;
  for (const flag of ["environment_failure", "security_review_needed"]) if (block[flag] === true || structured[flag] === true) answer[flag] = true;
  // "Could not check" with no readable list in one place is for a person; the other place's list must not let green checks cover it.
  if ([structured, block].some((o) => word(o) === "unverifiable" && !readableList(o.unverifiable))) {
    const unchecked = [answer.not_checked, ...listOf(answer.unverifiable).map(asLine)].filter((t): t is string => typeof t === "string" && t.trim() !== "");
    delete answer.unverifiable;
    if (unchecked.length > 0) answer.not_checked = unchecked.join("; ");
  }
  return { answer };
}

/** Counts the calls of the CLI's `StructuredOutput` tool in the raw stream, to say whether the answer came at once, after a retry, or not at all. */
export function structuredCallsIn(message: unknown): number {
  const content = (message as { type?: unknown; message?: { content?: unknown } } | null)?.type === "assistant" ? (message as { message?: { content?: unknown } }).message?.content : undefined;
  return Array.isArray(content) ? content.filter((b) => (b as { type?: unknown; name?: unknown } | null)?.type === "tool_use" && (b as { name?: unknown }).name === "StructuredOutput").length : 0;
}

/** Whether the run's first line lists the answer tool; undefined for any other line. A limited tool list may cut it. */
export function answerToolListed(message: unknown): boolean | undefined {
  const m = message as { type?: unknown; subtype?: unknown; tools?: unknown } | null;
  return m?.type === "system" && m.subtype === "init" && Array.isArray(m.tools) ? m.tools.includes("StructuredOutput") : undefined;
}

/** How the structured answer came (see `combineReviewAnswer` for `structured`). A tool the run never had is said apart from a reviewer that did not use it. */
export function structuredHow(calls: number, structured: object | null | undefined, listed?: boolean, sentNull?: boolean): "at_once" | "after_retry" | "unusable" | "null_answer" | "not_answered" | "answer_tool_missing" {
  if (structured === null) return "unusable";
  if (structured !== undefined) return calls > 1 ? "after_retry" : "at_once";
  if (listed === false && calls === 0) return "answer_tool_missing";
  return sentNull === true ? "null_answer" : "not_answered";
}

/**
 * The block of one main-thread message (assistant text or result), as the sandbox port reads it: `null` when the message writes none, so an earlier one stands;
 * `{ block: undefined }` when it writes one that does not parse, so none does.
 */
export function blockIn(message: unknown): { block: Record<string, unknown> | undefined } | null {
  const m = message as { type?: unknown; parent_tool_use_id?: unknown; result?: unknown; message?: { content?: unknown } } | null;
  if (m === null || typeof m !== "object" || m.parent_tool_use_id != null) return null;
  const text =
    m.type === "result" && typeof m.result === "string"
      ? m.result
      : m.type === "assistant" && Array.isArray(m.message?.content)
        ? (m.message.content as Array<{ type?: unknown; text?: unknown } | null>).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b!.text as string).join("")
        : "";
  return /<!--\s*AGENT_OUTPUT\s*-->/.test(text) && endsWithEnvelopeBlock(text) ? { block: extractAgentOutputEnvelope(text) } : null;
}
