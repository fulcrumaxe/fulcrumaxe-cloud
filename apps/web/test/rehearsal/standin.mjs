#!/usr/bin/env node
// Stands where `claude` would in a dry run: it answers the runner's start-up questions and plays a step, without any model. The words STANDIN:loop (never stops
// taking turns) or STANDIN:hang (never answers) in the item try the limits.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";

const FLAGS = "-p --output-format --verbose --setting-sources --settings --strict-mcp-config --mcp-config --tools --allowedTools --disallowedTools --permission-prompts --disable-slash-commands --model --resume --chrome --no-chrome --json-schema --add-dir";
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("2.1.295 (Claude Code)");
else if (args[0] === "--help") console.log(`${FLAGS.split(" ").map((f) => `  ${f}  x`).join("\n")}\n  --permission-mode <mode>  auto`);
else if (args[0] === "auth") console.log(JSON.stringify({ authMethod: "claude.ai" }));
else {
  const prompt = readFileSync(0, "utf8");
  const say = (message) => console.log(JSON.stringify(message));
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
  const turn = (n) => say({ type: "assistant", session_id: "standin", message: { id: `msg_${n}`, role: "assistant", content: [{ type: "text", text: "working" }], usage } });
  say({ type: "system", subtype: "init", session_id: "standin", apiKeySource: "none", tools: [], mcp_servers: [] });
  for (let n = 1; prompt.includes("STANDIN:loop") && n < 100_000; n += 1) {
    turn(n);
    await new Promise((done) => setTimeout(done, 5));
  }
  if (prompt.includes("STANDIN:hang")) await new Promise((done) => setTimeout(done, 3_600_000));
  turn(1);
  let answer = { verdict: "pass", summary: "ok" };
  // The prompt's own git commands, as it words them: a working copy that cannot run them fails the dry run.
  const git = (...argv) => execFileSync("git", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const fetched = /git fetch --depth 1 origin ([0-9a-f]{40})/.exec(prompt)?.[1];
  const compared = /origin\/main\.\.\.([0-9a-f]{40})/.exec(prompt)?.[1];
  const branched = /git checkout -b (\S+) "\$BASE"/.exec(prompt)?.[1];
  const pushed = /git push origin (\S+)/.exec(prompt)?.[1];
  if (fetched) git("fetch", "-q", "--depth", "1", "origin", fetched);
  if (compared) git("diff", "--stat", `origin/main...${compared}`);
  if (branched) git("checkout", "-q", "-b", branched, fetched);
  if (/You are the project-manager|You are triaging/.test(prompt))
    answer = { category: "small", feasible: true, reason: "", split_proposed: false, summary: "stand-in", spec: "1. A note file exists.\n2. A test pins it.", acceptance_files: ["rehearsal-note.md"] };
  else if (pushed) {
    // Whether the working copy's packages resolve: an outside one, and one of the repository's own from the copy itself.
    const resolves = existsSync("apps/web/node_modules/next/package.json") && realpathSync("apps/web/node_modules/@fx/db") === realpathSync("packages/db");
    writeFileSync("rehearsal-note.md", `written by the stand-in\npackages resolve: ${existsSync("apps") ? resolves : "no real tree"}\n`);
    git("add", "rehearsal-note.md");
    git("-c", "user.name=stand-in", "-c", "user.email=stand-in@example.test", "commit", "-q", "-m", "a note");
    git("push", "-q", "origin", pushed);
    answer = { verdict: "done", summary: "done", files_touched: ["rehearsal-note.md"], tests: "none run" };
  }
  say({ type: "result", subtype: "success", is_error: false, session_id: "standin", num_turns: 1, usage, total_cost_usd: 0, result: `Done.\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->` });
}
