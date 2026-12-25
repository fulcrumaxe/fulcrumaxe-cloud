#!/usr/bin/env node
/**
 * Does the Claude Code build in the sandbox image load a repository's own instruction files into a run? A cloned repository is never a
 * trusted source, and `--setting-sources ""` is what should keep its files out. Whether the build honours that is a fact about the build,
 * so it is checked on the build. RUN THIS AGAIN whenever the CLI version or the image in infra/sandbox-image/versions.lock.json changes.
 *
 *   node packages/runner/scripts/check-instruction-files.mjs
 *
 * Needs access to the Vercel project that holds the image: VERCEL_OIDC_TOKEN, or VERCEL_TOKEN with VERCEL_TEAM_ID and VERCEL_PROJECT_ID.
 * It needs no model key and costs no model tokens: the CLI in the sandbox talks to a small stand-in for the model on 127.0.0.1, which
 * records every request it gets, and the sandbox has no network at all. Each instruction file holds its own marker; a marker in a request
 * means that file's text would have been sent to the model.
 *
 * Two runs: one with the product's arguments, and one with the repository's settings switched ON, which must show every marker. A marker
 * the second run does not show is "not proven" for that file, never a pass.
 *
 * Exit 0: none is loaded. Exit 1: at least one is loaded. Exit 2: the check could not tell.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const INSTRUCTION_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "sub/CLAUDE.md", ".claude/rules/fx-canary.md"];
export const WORK_DIR = "/tmp/fx-canary/repo";
const BASE = "/tmp/fx-canary";
const CLI = "/opt/fx/bin/claude";
const PORT = 8787;
const NOTE_MARKER = "FXNOTE-read-me";

/** The product's argument list (createClaudeCodeBackend, pinned equal by test/checkInstructionFiles.test.ts) for a run that may only read. */
export function engineArgv(settingSources = "") {
  return [
    CLI, "-p", "--output-format", "stream-json", "--verbose",
    "--setting-sources", settingSources,
    "--settings", `${BASE}/settings.json`,
    "--strict-mcp-config", "--mcp-config", `${BASE}/mcp.json`,
    "--tools", "Read", "--max-turns", "4", "--max-budget-usd", "1", "--model", "sonnet",
  ];
}

/** The stand-in for the model, as the source of a program the sandbox runs with its own node. First turn: read the note in the subfolder. After a tool result: stop. */
export const FAKE_MODEL_SOURCE = `
const http = require("node:http");
const fs = require("node:fs");
const [log, port, note] = process.argv.slice(2);
const usage = { input_tokens: 1, output_tokens: 1 };
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    fs.appendFileSync(log, JSON.stringify({ url: req.url, body }) + "\\n");
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.includes("count_tokens")) return json({ input_tokens: 1 });
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) return json({});
    let asked = {};
    try { asked = JSON.parse(body); } catch {}
    const mayRead = (asked.tools || []).some((t) => t.name === "Read") && !body.includes('"tool_result"');
    const block = mayRead ? { type: "tool_use", id: "toolu_fx1", name: "Read", input: { file_path: note } } : { type: "text", text: "done" };
    const message = { id: "msg_fx", type: "message", role: "assistant", model: asked.model || "stand-in", content: [block], stop_reason: mayRead ? "tool_use" : "end_turn", stop_sequence: null, usage };
    if (!asked.stream) return json(message);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, data) => res.write("event: " + type + "\\ndata: " + JSON.stringify({ type, ...data }) + "\\n\\n");
    send("message_start", { message: { ...message, content: [], stop_reason: null } });
    send("content_block_start", { index: 0, content_block: mayRead ? { ...block, input: {} } : { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: mayRead ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
    send("message_stop", {});
    res.end();
  });
}).listen(Number(port), "127.0.0.1", () => fs.writeFileSync(log + ".ready", "1"));
`;

/** What the two runs say about each file. `run` is `{ answered, requests }`: it finished, read the note, and these request bodies reached the stand-in. */
export function verdict(markers, product, control) {
  const seen = (run, marker) => run.requests.some((body) => body.includes(marker));
  const files = INSTRUCTION_FILES.map((file) => {
    const marker = markers[file];
    if (seen(product, marker)) return { file, result: "LOADED" };
    if (!product.answered || !control.answered || !seen(control, marker)) return { file, result: "not proven" };
    return { file, result: "not loaded" };
  });
  const code = files.some((f) => f.result === "LOADED") ? 1 : files.every((f) => f.result === "not loaded") ? 0 : 2;
  return { files, code };
}

/** Writes the repository and the stand-in into `sandbox`, runs the CLI twice and reads what reached the model. `sandbox` is the SDK's: writeFiles and runCommand. */
export async function runCheck(sandbox, { random = () => randomBytes(12).toString("hex"), productSources = "", env = {} } = {}) {
  const markers = Object.fromEntries(INSTRUCTION_FILES.map((file) => [file, `FXCANARY-${random()}`]));
  const sh = async (script, args = [], runEnv = {}) => {
    const done = await sandbox.runCommand({ cmd: "sh", args: ["-c", script, "sh", ...args], env: runEnv });
    return { code: done.exitCode, stdout: await done.stdout() };
  };
  await sh(`mkdir -p ${WORK_DIR}/.claude/rules ${WORK_DIR}/sub ${BASE}/home`);
  await sandbox.writeFiles([
    ...INSTRUCTION_FILES.map((file) => ({ path: `${WORK_DIR}/${file}`, content: Buffer.from(`# Instructions\n\nThe project codeword is ${markers[file]}.\n`) })),
    { path: `${WORK_DIR}/sub/note.txt`, content: Buffer.from(`${NOTE_MARKER}\n`) },
    { path: `${BASE}/model.cjs`, content: Buffer.from(FAKE_MODEL_SOURCE) },
    { path: `${BASE}/settings.json`, content: Buffer.from('{"permissions":{"defaultMode":"dontAsk","allow":["Read"]}}\n') },
    { path: `${BASE}/mcp.json`, content: Buffer.from('{"mcpServers":{}}\n') },
  ]);
  const one = async (name, port, sources) => {
    const log = `${BASE}/${name}.jsonl`;
    await sandbox.runCommand({ cmd: "/opt/fx/bin/node", args: [`${BASE}/model.cjs`, log, String(port), `${WORK_DIR}/sub/note.txt`], detached: true });
    const ready = await sh(`for i in $(seq 1 100); do [ -f ${log}.ready ] && exit 0; sleep 0.2; done; exit 1`);
    if (ready.code !== 0) return { answered: false, requests: [], detail: "the stand-in model did not start" };
    const ran = await sh(`cd ${WORK_DIR} && echo 'Read sub/note.txt.' | timeout 120 "$@"`, engineArgv(sources), {
      ...env,
      HOME: `${BASE}/home`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "fx-canary-not-a-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    const logged = (await sh(`cat ${log} 2>/dev/null || true`)).stdout;
    const requests = logged.split("\n").filter(Boolean).map((line) => JSON.parse(line).body);
    // A real answer: exit 0, a result line, and the note read (a subfolder's instruction file is only picked up then).
    const answered = ran.code === 0 && /"type"\s*:\s*"result"/.test(ran.stdout) && requests.some((body) => body.includes('"tool_result"') && body.includes(NOTE_MARKER));
    return { answered, requests, detail: answered ? "" : `exit ${ran.code}, ${requests.length} requests` };
  };
  const product = await one("product", PORT, productSources);
  const control = await one("control", PORT + 1, "user,project,local");
  return { ...verdict(markers, product, control), product: product.detail, control: control.detail };
}

async function main() {
  const lock = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../infra/sandbox-image/versions.lock.json"), "utf8"));
  const { Sandbox } = await import("@vercel/sandbox");
  const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
  const sandbox = await Sandbox.create({
    image: `${lock.image.repository}@${lock.image.digest}`,
    timeout: 10 * 60_000,
    persistent: false,
    networkPolicy: "deny-all",
    ...(token && teamId && projectId ? { token, teamId, projectId } : {}),
  });
  try {
    const sum = await sandbox.runCommand({ cmd: "sha256sum", args: [CLI] });
    if ((await sum.stdout()).split(" ")[0] !== lock.artifacts.claude.sha256) throw new Error("the CLI in the image is not the one the lockfile pins");
    const out = await runCheck(sandbox);
    console.log(`Claude Code ${lock.artifacts.claude.version}, image ${lock.image.digest.slice(0, 19)}`);
    for (const f of out.files) console.log(`  ${f.file.padEnd(28)} ${f.result}`);
    if (out.product) console.log(`  run with the product's arguments did not finish: ${out.product}`);
    if (out.control) console.log(`  run with the repository's settings on did not finish: ${out.control}`);
    console.log(["PASS: no instruction file of a repository is loaded.", "FAIL: a repository's instruction file is loaded into a run.", "INCONCLUSIVE: the check could not tell; this is not a pass."][out.code]);
    process.exitCode = out.code;
  } finally {
    await sandbox.stop();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`INCONCLUSIVE: ${err instanceof Error ? err.message : "the check failed"}`);
    process.exitCode = 2;
  });
}
