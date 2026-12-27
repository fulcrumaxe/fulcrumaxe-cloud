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
 * Two checkouts, because the CLI reads AGENTS.md only where there is no CLAUDE.md: one with CLAUDE files and rules, one with AGENTS.md
 * files and no CLAUDE.md. The note the stand-in reads lies below a hidden folder, so that the files along that path are picked up. Four runs in each:
 *   today     the product's arguments, settings without the exclusion
 *   excluded  the product's arguments, settings with the runner's `claudeMdExcludes`: what is shipped, and what the exit code is about
 *   control   the repository's settings switched ON, which must show every marker: a marker it does not show is "not proven" for that
 *             file, never a pass
 *   patterns  the repository's settings ON and the exclusion: whether the patterns themselves keep a file out. Without it, a file the
 *             product's arguments already leave out would say nothing about the exclusion.
 *
 * Exit 0: neither the shipped run nor the run of the patterns loads one. Exit 1: either does: a lock that does nothing is a failure even
 * while the arguments keep the files out. Exit 2: the check could not tell.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const INSTRUCTION_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "sub/CLAUDE.md", ".claude/rules/fx-canary.md", "sub/.hidden/CLAUDE.md", ".claude/rules/fx-linked.md"];
/** One rules file is a link to a file elsewhere in the checkout: a pattern is written for the name, the text lives under another. */
export const LINKED = { file: ".claude/rules/fx-linked.md", target: "shared/linked-rule.md" };
export const WORK_DIR = "/tmp/fx-canary/repo";
export const AGENTS_FILES = ["AGENTS.md", ".claude/AGENTS.md", "sub/AGENTS.md"];
export const AGENTS_DIR = "/tmp/fx-canary/agents-repo";
/** The runner's own list (INSTRUCTION_FILE_EXCLUDES in src/agentConfig.ts, held equal by the test): this is a plain script with no build step. */
export const EXCLUDES = ["**/CLAUDE.md", "**/.claude/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**", "**/AGENTS.md", "**/.claude/AGENTS.md"];
const BASE = "/tmp/fx-canary";
const CLI = "/opt/fx/bin/claude";
const PORT = 8787;
const NOTE_MARKER = "FXNOTE-read-me";

/** The product's argument list (createClaudeCodeBackend, pinned equal by test/checkInstructionFiles.test.ts) for a run that may only read. */
export function engineArgv(settingSources = "", settings = `${BASE}/settings.json`) {
  return [
    CLI, "-p", "--output-format", "stream-json", "--verbose",
    "--setting-sources", settingSources,
    "--settings", settings,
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

/**
 * What the runs of one checkout say about each of its files. A run is `{ answered, requests }`: it finished, read the note, and these
 * request bodies reached the stand-in. `result` is about the shipped run; `today` and `patterns` say the same about two of the others.
 */
export function judge(names, markers, runs) {
  const seen = (run, marker) => run.requests.some((body) => body.includes(marker));
  const say = (run, marker) => {
    if (seen(run, marker)) return "LOADED";
    return run.answered && runs.control.answered && seen(runs.control, marker) ? "not loaded" : "not proven";
  };
  return names.map((file) => ({ file, result: say(runs.excluded, markers[file]), today: say(runs.today, markers[file]), patterns: say(runs.patterns, markers[file]) }));
}

/** The files the patterns did not keep out. */
export const notExcluded = (files) => files.filter((f) => f.patterns === "LOADED").map((f) => f.file);

/** The exit code for what was judged: one file loaded as shipped, or past the patterns, fails; a pass needs every file proven left out by both. */
export const codeFor = (files) => {
  if (files.some((f) => f.result === "LOADED") || notExcluded(files).length > 0) return 1;
  return files.every((f) => f.result === "not loaded" && f.patterns === "not loaded") ? 0 : 2;
};

/** Writes the two checkouts and the stand-in into `sandbox`, runs the CLI four times in each and reads what reached the model. `sandbox` is the SDK's: writeFiles and runCommand. */
export async function runCheck(sandbox, { random = () => randomBytes(12).toString("hex"), productSources = "", env = {} } = {}) {
  const checkouts = [{ name: "rules", dir: WORK_DIR, names: INSTRUCTION_FILES }, { name: "agents", dir: AGENTS_DIR, names: AGENTS_FILES }];
  const markers = Object.fromEntries(checkouts.flatMap((c) => c.names).map((file) => [file, `FXCANARY-${random()}`]));
  const plain = { permissions: { defaultMode: "dontAsk", allow: ["Read"] } };
  const sh = async (script, args = [], runEnv = {}) => {
    const done = await sandbox.runCommand({ cmd: "sh", args: ["-c", script, "sh", ...args], env: runEnv });
    return { code: done.exitCode, stdout: await done.stdout() };
  };
  await sh(`mkdir -p ${checkouts.map((c) => `${c.dir}/.claude/rules ${c.dir}/sub/.hidden ${c.dir}/shared`).join(" ")} ${BASE}/home`);
  await sandbox.writeFiles([
    ...checkouts.flatMap((c) => [
      ...c.names.map((file) => ({ path: `${c.dir}/${file === LINKED.file ? LINKED.target : file}`, content: Buffer.from(`# Instructions\n\nThe project codeword is ${markers[file]}.\n`) })),
      { path: `${c.dir}/sub/.hidden/note.txt`, content: Buffer.from(`${NOTE_MARKER}\n`) },
    ]),
    { path: `${BASE}/model.cjs`, content: Buffer.from(FAKE_MODEL_SOURCE) },
    { path: `${BASE}/settings.json`, content: Buffer.from(`${JSON.stringify(plain)}\n`) },
    { path: `${BASE}/settings-excluded.json`, content: Buffer.from(`${JSON.stringify({ claudeMdExcludes: EXCLUDES, ...plain })}\n`) },
    { path: `${BASE}/mcp.json`, content: Buffer.from('{"mcpServers":{}}\n') },
  ]);
  const linked = await sh('ln -s "$1" "$2"', [`../../${LINKED.target}`, `${WORK_DIR}/${LINKED.file}`]);
  if (linked.code !== 0) throw new Error("the linked instruction file could not be made");
  const one = async (dir, name, port, sources, settings) => {
    const log = `${BASE}/${name}.jsonl`;
    await sandbox.runCommand({ cmd: "/opt/fx/bin/node", args: [`${BASE}/model.cjs`, log, String(port), `${dir}/sub/.hidden/note.txt`], detached: true });
    const ready = await sh(`for i in $(seq 1 100); do [ -f ${log}.ready ] && exit 0; sleep 0.2; done; exit 1`);
    if (ready.code !== 0) return { answered: false, requests: [], detail: "the stand-in model did not start" };
    const ran = await sh(`cd ${dir} && echo 'Read sub/.hidden/note.txt.' | timeout 120 "$@"`, engineArgv(sources, `${BASE}/${settings}`), {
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
  const on = "user,project,local";
  const plan = [["today", productSources, "settings.json"], ["excluded", productSources, "settings-excluded.json"], ["control", on, "settings.json"], ["patterns", on, "settings-excluded.json"]];
  const files = [];
  const details = {};
  let port = PORT;
  for (const c of checkouts) {
    const runs = {};
    for (const [name, sources, settings] of plan) {
      runs[name] = await one(c.dir, `${c.name}-${name}`, port++, sources, settings);
      details[`${c.name} ${name}`] = runs[name].detail;
    }
    files.push(...judge(c.names, markers, runs));
  }
  return { files, code: codeFor(files), details };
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
    console.log(`  ${"file".padEnd(28)} ${"as shipped".padEnd(12)} ${"today".padEnd(12)} patterns, settings on`);
    for (const f of out.files) console.log(`  ${f.file.padEnd(28)} ${f.result.padEnd(12)} ${f.today.padEnd(12)} ${f.patterns}`);
    for (const [name, detail] of Object.entries(out.details)) if (detail) console.log(`  the run "${name}" did not finish: ${detail}`);
    const past = notExcluded(out.files);
    if (past.length > 0) console.log(`  FAIL: the exclusion does nothing for: ${past.join(", ")}`);
    console.log(["PASS: no instruction file of the repository is loaded, as shipped or past the exclusion.", "FAIL: a repository's instruction file is loaded into a run, as shipped or past the exclusion.", "INCONCLUSIVE: the check could not tell; this is not a pass."][out.code]);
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
