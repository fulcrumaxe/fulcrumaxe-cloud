/**
 * D#6 P4b: the tester's answer as the cloud takes it out of a deploy-verifier sandbox. The only source is the file the browser server writes at
 * `FX_VERIFY_ANSWER_PATH`; nothing the model says is read. The model cannot write that file: the role has no built-in tool at all (`cliToolSetFor`), only the
 * browser server's own tools, and none of those writes anything but the one checked answer. The file is read by a short command of ours, which follows no link
 * and reads at most one byte more than the bound, and what is stored for the run is that answer inside a record naming this run and the app it was pinned to.
 */
import { FX_AGENT_MCP_PATH } from "./agentConfig.js";
import { FX_VERIFY_ANSWER_PATH } from "./sandboxVerify.js";

/** The same bound the answer's parser holds (`MAX_ENVELOPE_BYTES` in the pipeline). */
export const VERIFY_ANSWER_MAX_BYTES = 1_048_576;
const CONFIG_MAX_BYTES = 16_384;
/** All the read command may print: the status, the origin and the answer in base64. */
export const VERIFY_ANSWER_MAX_OUTPUT_CHARS = Math.ceil(VERIFY_ANSWER_MAX_BYTES / 3) * 4 + 4_096;
export const VERIFY_ANSWER_TIMEOUT_MS = 15_000;
export const SANDBOX_ANSWER_VERSION = 1;
export const SANDBOX_ANSWER_KEY = "fx_sandbox_answer";
/** The `schema` the browser server writes into answer.json (fx-runner `ANSWER_SCHEMA`; a test there holds the two together). */
export const SANDBOX_ANSWER_SCHEMA = 1;

/** Why there is no answer. Our own words; nothing from a page or the model. */
export const VERIFY_ANSWER_PROBLEMS = ["missing", "too_large", "link", "not_file", "unreadable", "malformed", "sandbox_stopped", "unavailable"] as const;
export type VerifyAnswerProblem = (typeof VERIFY_ANSWER_PROBLEMS)[number];

/** `origin` is the address the sandbox's browser server was started with, read from the configuration our port wrote there. */
export type VerifyAnswerRead = { ok: true; origin: string; answer: Record<string, unknown> } | { ok: false; reason: VerifyAnswerProblem };

/** What is stored as the run's envelope. */
export type SandboxAnswerRecord = { v: typeof SANDBOX_ANSWER_VERSION; run_id: string } & ({ origin: string; answer: Record<string, unknown> } | { problem: VerifyAnswerProblem });

/**
 * Arguments: the answer file, its bound, the browser server's MCP file. Prints `ok <origin> <base64>` or one problem word. The directory must be the real one (no link
 * on the way), the file is opened without following a link and without blocking on a pipe, and it must be a regular file with one name.
 */
export const VERIFY_ANSWER_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
const [file, max, config] = process.argv.slice(1);
const fail = (word) => { throw { word }; };
function read(p, limit) {
  if (fs.realpathSync(path.dirname(p)) !== path.dirname(p)) fail("link");
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const st = fs.fstatSync(fd);
  if (!st.isFile()) fail("not_file");
  if (st.nlink !== 1) fail("link");
  const buf = Buffer.alloc(limit + 1);
  let n = 0;
  for (let got = 1; got > 0 && n < buf.length; n += got) got = fs.readSync(fd, buf, n, buf.length - n, null);
  if (n > limit) fail("too_large");
  return buf.subarray(0, n);
}
try {
  const answer = read(file, Number(max));
  const args = JSON.parse(read(config, ${CONFIG_MAX_BYTES}).toString("utf8")).mcpServers.fxverify.args;
  process.stdout.write("ok " + args[args.indexOf("--base-url") + 1] + " " + answer.toString("base64"));
} catch (e) {
  process.stdout.write(e && e.word ? e.word : e && e.code === "ENOENT" ? "missing" : e && e.code === "ELOOP" ? "link" : "unreadable");
}
`;

export function verifyAnswerCommand(): { cmd: string; args: string[] } {
  return { cmd: "/opt/fx/bin/node", args: ["-e", VERIFY_ANSWER_SCRIPT, FX_VERIFY_ANSWER_PATH, String(VERIFY_ANSWER_MAX_BYTES), FX_AGENT_MCP_PATH] };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const refused = (reason: VerifyAnswerProblem): VerifyAnswerRead => ({ ok: false, reason });

/** The command's output, checked again here: it is bytes from a sandbox. */
export function parseVerifyAnswerOutput(output: string): VerifyAnswerRead {
  if (output.length > VERIFY_ANSWER_MAX_OUTPUT_CHARS) return refused("too_large");
  const word = VERIFY_ANSWER_PROBLEMS.find((p) => p === output);
  if (word !== undefined) return refused(word);
  const [ok, origin, body, ...rest] = output.split(" ");
  if (ok !== "ok" || !origin || !body || rest.length > 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return refused("unreadable");
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > VERIFY_ANSWER_MAX_BYTES) return refused("too_large");
  try {
    if (new URL(origin).origin !== origin || !origin.startsWith("https://")) return refused("unreadable");
    const answer: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isObject(answer) || !Array.isArray(answer.journeys)) return refused("malformed");
    return { ok: true, origin, answer };
  } catch {
    // fx-swallow-ok: an answer or address that does not parse is refused with a closed word; its text is not echoed
    return refused("malformed");
  }
}

/** No answer of ours is nested deeper than this. */
const ANSWER_MAX_DEPTH = 32;

/** The answer as `jsonb` can hold it: the NUL character and half characters are replaced, in texts and in names. Throws past the depth. */
function storable(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.replace(/\u0000|\p{Surrogate}/gu, "\ufffd");
  if (value === null || typeof value !== "object") return value;
  if (depth >= ANSWER_MAX_DEPTH) throw new Error("answer nested too deeply");
  if (Array.isArray(value)) return value.map((v) => storable(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k) as string, storable(v, depth + 1)]));
}

export function sandboxAnswerEnvelope(runId: string, read: VerifyAnswerRead): Record<string, unknown> {
  const head = { v: SANDBOX_ANSWER_VERSION, run_id: runId } as const;
  let record: SandboxAnswerRecord;
  try {
    record = read.ok ? { ...head, origin: read.origin, answer: storable(read.answer) as Record<string, unknown> } : { ...head, problem: read.reason };
  } catch {
    // fx-swallow-ok: an answer that cannot be stored is refused with a closed word; its text is not echoed
    record = { ...head, problem: "malformed" };
  }
  return { [SANDBOX_ANSWER_KEY]: record };
}
