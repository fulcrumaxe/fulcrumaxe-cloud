import { execFile, execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ProcessSpec } from "../../src/engineHost/inboxReader.js";
import { createTeamLogPoller } from "../../src/engineHost/teamLogPoller.js";

/**
 * D#587 bug 116, with the engine's REAL `engine-team-log-poll.py` (and its `engine_emit.py` and event schema) copied into a layout 2 fixture install:
 * `<checkout>/.fulcrumaxe/engine/{scripts,schemas}` and NO `<checkout>/scripts`, the shape of the cloud-installed engine. The host's poller runs it as a real child process and the test reads the
 * `ask_raised` event it wrote into the state directory. Needs an engine source checkout: set FX_ENGINE_SRC to one (a clone of the engine repo); the test is skipped without it and says so.
 * Faked: only `gh` (a shell script answering the two calls the script makes: the team-log issue lookup and the comment list). Not faked: the poll script, its classifier, the emitter and the schema check.
 * Not faithful: the real GitHub answer shape beyond the fields the script reads (id, node_id, body).
 */
const SRC = process.env["FX_ENGINE_SRC"] === undefined ? undefined : path.resolve(process.env["FX_ENGINE_SRC"]);
const usable = SRC !== undefined && existsSync(path.join(SRC, "scripts", "engine-team-log-poll.py")) && existsSync(path.join(SRC, "schemas", "engine-events.v1.json"));
const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

const COMMENTS = JSON.stringify([[{ id: 5001, node_id: "IC_kwDOreal0001", body: "[10:00] team-lead: needs-boss D#7 the merge of PR #12 is blocked; pick A or B" }, { id: 5002, node_id: "IC_kwDOreal0002", body: "[10:05] team-lead: merged PR #11" }]]);
const FAKE_GH = `#!/bin/sh
case "$*" in
  *"issue list"*) echo 42 ;;
  *"api --paginate --slurp"*) printf '%s' '${COMMENTS}' ;;
  *) echo "unexpected gh call" >&2; exit 1 ;;
esac
`;

const runReal = (spec: ProcessSpec): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, timeout: spec.timeoutMs }, (error) => resolve(error === null));
  });

describe.skipIf(!usable)("the host's team-log poll over a real layout 2 engine install (set FX_ENGINE_SRC to run)", () => {
  const fixture = (): { checkout: string; state: string; env: Record<string, string> } => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fx-b116-"));
    tmp.push(root);
    const checkout = path.join(root, "work");
    const engine = path.join(checkout, ".fulcrumaxe", "engine");
    mkdirSync(engine, { recursive: true });
    cpSync(path.join(SRC as string, "scripts"), path.join(engine, "scripts"), { recursive: true });
    cpSync(path.join(SRC as string, "schemas"), path.join(engine, "schemas"), { recursive: true });
    mkdirSync(path.join(checkout, ".autonomous-team"));
    writeFileSync(path.join(checkout, ".autonomous-team", "engine-install.json"), JSON.stringify({ engine_version: "0.4.9", layout: 2 }), { mode: 0o600 });
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), FAKE_GH);
    chmodSync(path.join(bin, "gh"), 0o755);
    const python = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
    const state = path.join(root, "state");
    return { checkout, state, env: { PATH: `${bin}:${path.dirname(python)}:/usr/bin:/bin`, HOME: root, ENGINE_TEAM_LOG_REPO: "owner/name" } };
  };

  it("finds the poll under .fulcrumaxe/engine/scripts (no <checkout>/scripts exists) and the run writes ask_raised for the needs-boss line", async () => {
    const { checkout, state, env } = fixture();
    expect(existsSync(path.join(checkout, "scripts"))).toBe(false);
    const lines: string[] = [];
    const poller = createTeamLogPoller({ stateDir: state, checkout, env, runProcess: runReal, log: (l) => lines.push(l) });
    expect(await poller.run()).toBe(true);
    expect(lines).toEqual([]);
    const events = readFileSync(path.join(state, "engine-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const asks = events.filter((e) => e["kind"] === "ask_raised");
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ source: "team_log", discussion: 7, pr: 12 });
    expect(events.filter((e) => e["kind"] === "team_log_line")).toHaveLength(2);
  });
});

it("says why the real-script test did not run when there is no engine checkout to copy from", () => {
  if (usable) return;
  // the skip above is silent in the report: this names the reason in the test run's own output
  console.log("teamLogPollerEngine: skipped, FX_ENGINE_SRC is not set to an engine checkout");
  expect(usable).toBe(false);
});
