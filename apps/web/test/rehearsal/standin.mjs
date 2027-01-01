#!/usr/bin/env node
// Stands where `claude` would in a dry run: it answers the runner's start-up questions and plays a step, without any model. The words STANDIN:loop (never stops
// taking turns) or STANDIN:hang (never answers) in the item try the limits; STANDIN:slow makes the first build take longer than the three minutes a start is given;
// STANDIN:small has the item sorted as small, with no panel.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";

const FLAGS = "-p --output-format --verbose --setting-sources --settings --strict-mcp-config --mcp-config --tools --allowedTools --disallowedTools --permission-prompts --disable-slash-commands --model --resume --chrome --no-chrome --json-schema --add-dir";
const FIXED = "fixed after review";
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
  // A fix round names its branch another way.
  const refreshed = /git fetch origin "(\+refs\/heads\/[^"]+)"/.exec(prompt)?.[1];
  const reset = /git checkout -B (\S+) (origin\/\S+)/.exec(prompt);
  if (fetched) git("fetch", "-q", "--depth", "1", "origin", fetched);
  if (refreshed) git("fetch", "-q", "origin", refreshed);
  if (branched) git("checkout", "-q", "-b", branched, fetched);
  if (reset) git("checkout", "-q", "-B", reset[1], reset[2]);
  // The history a builder or reviewer reads before doing anything.
  git("log", "--oneline", "-n", "20");
  git("show", "--stat", "HEAD");
  if (compared) {
    git("log", "--format=%B", `origin/main..${compared}`);
    git("diff", `origin/main...${compared}`);
  }
  // A feature item by default, so that the dry run goes the long way a real item goes: a panel, a Spec a person approves, then the build. STANDIN:small skips it.
  const seat = /You are the ([a-z-]+) on a consensus panel/.exec(prompt)?.[1];
  if (seat) answer = { comment: `stand-in: the ${seat} sees no obstacle`, stance: "agree", challenge: false };
  else if (/You are the project-manager|You are triaging/.test(prompt))
    answer = { category: prompt.includes("STANDIN:small") ? "small" : "feature", feasible: true, reason: "", split_proposed: false, summary: "stand-in", spec: `1. A note file exists.\n2. A test pins it.${prompt.includes("STANDIN:slow") ? "\n3. STANDIN:slow" : ""}`, acceptance_files: ["rehearsal-note.md"] };
  else if (pushed) {
    if (prompt.includes("STANDIN:slow") && !reset) await new Promise((done) => setTimeout(done, 200_000));
    // Whether the working copy's packages resolve: an outside one, and one of the repository's own from the copy itself.
    const resolves = existsSync("apps/web/node_modules/next/package.json") && realpathSync("apps/web/node_modules/@fx/db") === realpathSync("packages/db");
    const commit = (file, text, message) => {
      writeFileSync(file, text);
      git("add", file);
      git("-c", "user.name=stand-in", "-c", "user.email=stand-in@example.test", "commit", "-q", "-m", message);
    };
    const note = `written by the stand-in\npackages resolve: ${existsSync("apps") ? resolves : "no real tree"}\n`;
    const files = ["rehearsal-note.md"];
    if (reset) commit("rehearsal-note.md", `${readFileSync("rehearsal-note.md", "utf8")}${FIXED}\n`, "fix what the reviewer asked for");
    else {
      commit("rehearsal-note.md", note, "a note");
      // One file outside the Spec's list, with the reason line the reviewers look for.
      files.push("rehearsal-extra.md");
      commit("rehearsal-extra.md", "an extra file\n", "an extra file\n\nOutside the Spec's list: rehearsal-extra.md: the dry run shows that a reason reaches the reviewers");
    }
    git("diff", "--stat", "HEAD~1", "HEAD");
    git("push", "-q", "origin", pushed);
    answer = { verdict: "done", summary: "done", files_touched: files, tests: "none run" };
  } else if (/You are the code reviewer/.test(prompt) && compared && !git("show", `${compared}:rehearsal-note.md`).includes(FIXED))
    // Asks for one change, once: the fix round's commit is what satisfies it.
    answer = { verdict: "needs-fix", summary: "one change wanted", issues: [{ file: "rehearsal-note.md", line: 1, severity: "high", description: `the note does not say "${FIXED}"`, fix: "say it" }] };
  say({ type: "result", subtype: "success", is_error: false, session_id: "standin", num_turns: 1, usage, total_cost_usd: 0, result: `Done.\n<!-- AGENT_OUTPUT -->\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n<!-- /AGENT_OUTPUT -->` });
}
