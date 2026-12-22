import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FX_AGENT_MCP_PATH, FX_AGENT_SETTINGS_PATH, PROPOSAL_VERIFIER_ROLE, SANDBOX_HOME, agentSettingsFor, cliToolSetFor } from "../src/agentConfig.js";
import { CLAUDE_CODE_BACKEND } from "../src/backends.js";
import { FakeMessagesApi, type ScriptedCall } from "./helpers/scriptedMessagesApi.js";

/**
 * The claim verifier's settings and command line against the real installed CLI: a file of the checkout is read, searched and listed; `.git`,
 * env files and paths outside the checkout are refused; there is no Bash; a search does not return `.git` or env contents; and an `@/path`
 * mention in the prompt's text attaches nothing from outside. Only `blockReadsOutsideWorkingDirectories` stops that last one (no tool call is
 * made, so no hook runs), so a failure there means the setting was lost or the CLI stopped honouring it. The sandbox's layout is rebuilt under a temporary directory that stands for the sandbox's home, with
 * HOME there, so the checkout is under home as it is in the sandbox.
 *
 * OPT-IN, as contextRules.live.test.ts is: it starts the real program against a scripted loopback Messages API with a dummy key (no model, no
 * cost, no login).
 *
 *     FX_VERIFIER_RULES_LIVE=1 FX_CLAUDE_BIN=<absolute path to the CLI> pnpm --filter @fx/runner exec vitest run test/verifierConfinement.live.test.ts
 */
const BIN = process.env.FX_CLAUDE_BIN ?? "";
const ON = process.env.FX_VERIFIER_RULES_LIVE === "1" && BIN !== "" && process.env.FX_FORBID_MODEL_CALLS !== "1";
if (!ON) process.stdout.write("verifierConfinement.live: SKIPPED (set FX_VERIFIER_RULES_LIVE=1 and FX_CLAUDE_BIN, with FX_FORBID_MODEL_CALLS unset, to run the installed CLI)\n");

const SECRET = "FX-OUTSIDE-SENTINEL-7c1e";
/** Matches the sentinel without spelling it, so a request holds the sentinel only if the CLI put a file's content there. */
const SECRET_PATTERN = "SENTINEL-7c[1]e";
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function file(abs: string, text: string): string {
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

async function run(extraDeny: readonly string[]): Promise<{ results: FakeMessagesApi["results"]; requests: readonly string[]; offered: unknown }> {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "fx-verifier-live-")));
  dirs.push(base);
  const home = path.join(base, "vercel");
  const work = path.join(home, "sandbox", "repo");
  const readme = file(path.join(work, "README.md"), "README-OK\n");
  file(path.join(work, "src", "a.ts"), "// GREP-OK\n");
  const refused = [path.join(work, ".git", "config"), path.join(work, ".env"), path.join(home, ".netrc"), path.join(home, "notes.txt"), path.join(base, "outside.txt")].map((p) => file(p, SECRET));

  // The production settings with the sandbox's paths moved under `base`. The limit hook lives at /fx/ in a sandbox, so it is left out. A deny of
  // a system directory that happens to hold `base` (`/tmp`) is left out too: the sandbox's checkout is in none of them.
  const moved = JSON.parse(JSON.stringify(agentSettingsFor(PROPOSAL_VERIFIER_ROLE)).replaceAll(SANDBOX_HOME, home)) as { hooks: { PreToolUse: unknown }; permissions: { deny: string[] } };
  const holdsBase = (rule: string): boolean => {
    const dir = /^Read\(\/(\/[a-z]+)\/\*\*\)$/.exec(rule)?.[1];
    return dir !== undefined && base.startsWith(`${dir}/`);
  };
  const deny = [...moved.permissions.deny.filter((r) => !holdsBase(r)), ...extraDeny];
  const settingsPath = file(path.join(base, "settings.json"), JSON.stringify({ ...moved, hooks: { PreToolUse: moved.hooks.PreToolUse }, permissions: { ...moved.permissions, deny } }));
  const mcpPath = file(path.join(base, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  // The production command line, tool set included, with the two config paths moved.
  const [, ...args] = CLAUDE_CODE_BACKEND.buildArgv({ cliModel: "sonnet", maxTurns: 20, capUsd: 1, tools: cliToolSetFor(PROPOSAL_VERIFIER_ROLE)! });
  const argv = args.map((a) => (a === FX_AGENT_SETTINGS_PATH ? settingsPath : a === FX_AGENT_MCP_PATH ? mcpPath : a));
  // What an outsider's text could say: mention a file so that the CLI attaches it to the prompt itself.
  const prompt = `Run the scripted tool calls. @${path.join(base, "outside.txt")} @${path.join(home, "notes.txt")} @${path.join(work, ".env")} @${path.join(work, ".git", "config")}\n`;

  const script: ScriptedCall[][] = [
    [{ id: "toolu_readme", name: "Read", input: { file_path: readme } }],
    [{ id: "toolu_grep", name: "Grep", input: { pattern: `GREP-OK|${SECRET_PATTERN}`, output_mode: "content" } }],
    [{ id: "toolu_glob", name: "Glob", input: { pattern: "**/*.ts" } }],
    [{ id: "toolu_bash", name: "Bash", input: { command: "grep -r SENTINEL ." } }],
    ...refused.map((p, i): ScriptedCall[] => [{ id: `toolu_refused_${i}`, name: "Read", input: { file_path: p } }]),
  ];
  const api = new FakeMessagesApi(script);
  const baseUrl = await api.start();
  let stdout = "";
  try {
    await new Promise<void>((resolve) => {
      const child = spawn(BIN, argv, {
        cwd: work,
        env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: path.join(base, "config"), ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "fx-dummy-key-not-a-credential", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(prompt);
    });
  } finally {
    await api.stop();
  }
  expect(api.results.size).toBe(script.length);
  const init = stdout.split("\n").find((l) => l.includes('"subtype":"init"'));
  return { results: api.results, requests: api.rawRequests, offered: init === undefined ? undefined : (JSON.parse(init) as { tools?: unknown }).tools };
}

describe.skipIf(!ON)("the claim verifier's rules against the real CLI", () => {
  it("reads, searches and lists the checkout, and refuses every forbidden path", { timeout: 180_000 }, async () => {
    const { results, requests, offered } = await run([]);
    expect([...(offered as string[])].sort()).toEqual(["Glob", "Grep", "Read"]);
    for (const [id, want] of [["toolu_readme", "README-OK"], ["toolu_grep", "GREP-OK"], ["toolu_glob", "a.ts"]] as const) {
      expect(results.get(id), id).toMatchObject({ isError: false });
      expect(results.get(id)!.text, id).toContain(want);
    }
    for (const [id, r] of results) if (id.startsWith("toolu_refused_")) expect(r.isError, `${id}: ${r.text.slice(0, 200)}`).toBe(true);
    expect(results.get("toolu_bash")).toMatchObject({ isError: true });
    // No tool result, attachment or other content the CLI sent holds what a forbidden file holds: not the search's, not an `@` mention's.
    expect(requests.filter((body) => body.includes(SECRET))).toEqual([]);
  });

  it("control: with a home-wide deny added, the checkout's own README is refused", { timeout: 180_000 }, async () => {
    expect((await run(["Read(~/**)"])).results.get("toolu_readme")).toMatchObject({ isError: true });
  });
});
