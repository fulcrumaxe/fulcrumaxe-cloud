import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, openSync, writeSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { LOOP_PAUSED_FILE } from "../../src/engineHost/loopPause.js";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeLaunchRuntime, fakeSpawnArgs } from "./fakeSpawnArgs.js";
import { guestRuntime, runEngineSupervise } from "../../scripts/engine-supervise-host.mjs";
import { CHANNEL_OPS, CHANNEL_SOCKET, ENGINE_STATE_SUBDIR, SESSION_READY_LINE, createGuestSession, writeAll, EVENTS_READ_MAX, FRAME_MAX, SESSION_CONFIG_FILE, TOKEN_MAX, type ChannelReply, type GuestRuntime, type GuestSession } from "../../src/engineHost/guestSession.js";
import { EngineCommand, signEngineCommand } from "@fulcrumaxe/runner-protocol";
import { originHash, type PinnedKeyrings } from "../../src/keyring.js";
import { renderPrompt } from "../../src/engineHost/prompts.js";
import { HOST_LOG_FILE, HOST_LOG_MAX_BYTES } from "../../src/engineHost/hostFiles.js";
import { SPOOL_FILE } from "../../src/engineHost/hostFeeds.js";
import { BACKOFF_MS, CRASH_LIMIT, FILE_BEAT_MS } from "../../src/engineHost/supervisor.js";
import { hostArgsFor, type HostPermissionInput } from "../../src/engineHost/hostPermissions.js";
import { unixSocketsRefused } from "../helpers/needsHostSockets.js";
import { socketTmpRoot } from "../helpers/tmpRoot.js";
import { tempDir } from "../helpers/tempTree.js";
import { scratchTrust } from "../helpers/userTrust.js";
import { connectToSocket } from "../../src/unixSocketPath.js";

/**
 * D#845 ON-13b1: the engine session's supervisor and its channel, with a stand-in for the model CLI (no model is ever called). The stand-in is a node script that speaks the stream-json contract; it runs with a PRIVATE PATH
 * (a directory of its own and nothing that holds a `claude`, `gh` or git credential helper), and the supervisor module is the real one over the real spawn (`scripts/engine-supervise-host.mjs`).
 */
const TOKEN = `fake-synthetic-${"x".repeat(24)}`;
const SID = "e6a767e1-7e3f-44a4-bfb1-3c331803d4ee";

const FAKE = `#!${process.execPath}
const fs = require("fs");
const rec = process.env.FAKE_RECORD, mode = process.env.FAKE_MODE;
const log = (o) => fs.appendFileSync(rec, JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const repoFile = process.env.FX_ENGINE_REPO_TOKEN_FILE;
const repoText = repoFile && fs.existsSync(repoFile) ? fs.readFileSync(repoFile, "utf8") : null;
log({ event: "start", pathEnv: process.env.PATH || null, stateDir: process.env.AUTONOMOUS_TEAM_STATE_DIR || null, repoFile: repoFile || null, repoText, repoInEnv: Object.values(process.env).some((v) => typeof v === "string" && v.includes("ghs_sentinel_repo")), pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), tokenSeen: token === ${JSON.stringify(TOKEN)}, tokenEnvSet: token !== undefined });
out({ type: "system", subtype: "init", session_id: "${SID}", permissionMode: "auto", apiKeySource: "none" });
if (mode === "echo") {
  // a tool output that echoes the credential: whole on stdout, split across two writes, and on stderr
  process.stdout.write("tool said " + token + " done\\n");
  process.stdout.write("split " + token.slice(0, 20));
  setTimeout(() => process.stdout.write(token.slice(20) + " end\\n"), 150);
  process.stderr.write("err " + token + "\\n");
}
if (mode === "crash") process.exit(3);
if (mode === "late") {
  // the host leaves, and a process it started (sharing its stdout) writes the credential after the exit: that output must still be redacted and kept, including its held-back tail
  require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write('late ' + process.env.CLAUDE_CODE_OAUTH_TOKEN + ' end' + String.fromCharCode(10)), 300)"], { stdio: ["ignore", "inherit", "inherit"], env: process.env });
  process.exit(0);
}
const result = (extra) => out({ type: "result", subtype: "success", is_error: false, session_id: "${SID}", usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 }, modelUsage: { [process.env.FAKE_MODEL || "claude-haiku-4-5"]: {} }, ...extra });
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    log({ event: "user", role: m.message.role, content: m.message.content });
    if (mode === "flood") { const line = JSON.stringify({ type: "assistant", pad: "x".repeat(1000) }) + "\\n"; for (let n = 0; n < 21 * 1024; n++) process.stdout.write(line); }
    if (mode === "repoecho") {
      // a tool output that echoes the repository token as it is NOW (the token is put after the launch and replaced while the host runs)
      const now = fs.existsSync(repoFile) ? fs.readFileSync(repoFile, "utf8") : "none";
      process.stdout.write("repo said " + now + " done\\n");
    }
    if (mode === "hold") continue; // a turn that never ends (single flight)
    if (mode === "nousage") out({ type: "result", subtype: "error_max_turns", is_error: true });
    else if (mode === "echo") setTimeout(result, 400); // after the split write has completed its line
    else if (mode === "askreply") result({ result: "needs-boss: Should the Team Lead merge PR 5, yes or no?" });
    else result();
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * Polls `cond` until it holds. The bound is wall time, not a count of sleeps: a loop of N sleeps stretches with a starved event loop, but the thing waited on (a stand-in
 * host process booting node, the supervisor's async restart) is paced by the same starved CPU, so a count tuned on an idle host is not a bound at all under load.
 * The default is the production restart's shortest back-off (`BACKOFF_MS[0]`, 60 s): a restart that has not been seen by then has not merely been slow, it is lost.
 * A caller that passes `tries` keeps its own bound of `tries` x 25 ms.
 */
const until = async (cond: () => boolean | Promise<boolean>, what: string, tries?: number): Promise<void> => {
  const deadline = Date.now() + (tries === undefined ? (BACKOFF_MS[0] as number) : tries * 25);
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

interface Rig {
  dir: string;
  scratch: string;
  record: string;
  session: GuestSession;
  /** D#587 bug 102: a second supervisor over the same state directory and runtime, as after a runner restart and a resumed start (the first must have stopped). */
  restart: () => Rig;
  ask: (header: unknown, body?: Buffer) => Promise<ChannelReply>;
  starts: () => Array<{ pid: number; argv: string[]; cwd: string; tokenSeen: boolean; tokenEnvSet: boolean }>;
  users: () => string[];
  events: () => Array<Record<string, unknown>>;
}

/**
 * The stand-in and the supervisor append one JSON line at a time to files this test reads while they are still being written (a poll in `until`). A read can land between the
 * start of an append and its end and see a last line without its newline; parsing it threw "Unterminated string in JSON" and failed the case on a loaded CI host. Only lines that
 * ended with a newline are whole, so the unterminated tail is left for the next poll.
 */
const completeLines = (text: string): string => text.slice(0, text.lastIndexOf("\n") + 1);

const rigs: Rig[] = [];
/** A session over a fresh state directory, a checkout, the stand-in CLI and a PRIVATE PATH. `tune` may replace the clock and the timers. */
function rig(mode: string, tune: (rt: GuestRuntime) => GuestRuntime = (rt) => rt, config = true, model?: string, extra: { keyrings?: PinnedKeyrings; session?: Record<string, unknown> } = {}): Rig {
  const scratch = tempDir("fx-gs-");
  const bin = path.join(scratch, "bin");
  mkdirSync(bin);
  const claude = path.join(bin, "host-standin");
  writeFileSync(claude, FAKE);
  chmodSync(claude, 0o755);
  const checkout = path.join(scratch, "checkout");
  mkdirSync(checkout);
  const dir = path.join(scratch, "state");
  const record = path.join(scratch, "record.jsonl");
  const priv = path.join(scratch, "path");
  mkdirSync(priv);
  // the child's whole PATH is this empty directory: the real claude, gh and a credential helper are unreachable (asserted in the first test)
  const runtime = tune(fakeLaunchRuntime(guestRuntime({ claudePath: claude, env: { PATH: priv, HOME: scratch, FAKE_MODE: mode, FAKE_RECORD: record, ...(model === undefined ? {} : { FAKE_MODEL: model }) } })));
  const make = (): GuestSession => createGuestSession({ dir, runtime, ...(extra.keyrings === undefined ? {} : { keyrings: extra.keyrings }) });
  const session = make();
  if (config) {
    writeFileSync(path.join(dir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "424242", repo_checkout: checkout, ...extra.session }), { mode: 0o600 });
  }
  const read = (file: string): string => completeLines(existsSync(file) ? readFileSync(file, "utf8") : "");
  const r: Rig = {
    dir,
    scratch,
    record,
    session,
    restart: () => {
      const next = make();
      const again: Rig = { ...r, session: next, ask: (header, body) => next.request(header, body) };
      rigs.push(again);
      return again;
    },
    ask: (header, body) => session.request(header, body),
    starts: () => read(record).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((o) => o["event"] === "start") as ReturnType<Rig["starts"]>,
    users: () => read(record).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((o) => o["event"] === "user").map((o) => String(o["content"])),
    events: () => read(path.join(dir, SPOOL_FILE)).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
  };
  rigs.push(r);
  return r;
}
/** What the guest supervisor builds its permission settings from: the checkout of the session config, the `team` subdirectory, the session directory and the guest's HOME. */
const inputOf = (r: Rig): HostPermissionInput => ({ checkout: path.join(r.scratch, "checkout"), engineStateDir: path.join(r.dir, "team"), supervisorStateDir: r.dir, home: r.scratch });
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.ask({ op: "stop" }).catch(() => undefined); // fx-swallow-ok: a session that already ended has nothing more to stop
});

const tokenBody = (t = TOKEN): Buffer => Buffer.from(t, "latin1");

describe("reading a file that is still being appended to", () => {
  it("leaves an unterminated last line for the next poll and keeps every whole line", () => {
    const whole = `${JSON.stringify({ event: "user", content: "a" })}\n`;
    const torn = JSON.stringify({ event: "user", content: "second" }).slice(0, 20);
    expect(completeLines(whole + torn)).toBe(whole);
    expect(completeLines(torn)).toBe("");
    expect(completeLines("")).toBe("");
    expect(completeLines(whole)).toBe(whole);
  });
});

describe("the stand-in's isolation", () => {
  it("runs with a private PATH that reaches no claude, gh or git credential helper", () => {
    const r = rig("ok");
    const priv = path.join(r.scratch, "path");
    expect(readdirSync(priv)).toEqual([]);
    for (const name of ["claude", "gh"]) expect(existsSync(path.join(priv, name))).toBe(false);
    expect(readdirSync(priv).filter((n) => n.startsWith("git-credential"))).toEqual([]);
  });
});

describe("the channel's closed messages", () => {
  it("the operations are exactly tick, command, stop, events_read and token_put", () => {
    expect([...CHANNEL_OPS]).toEqual(["tick", "command", "stop", "events_read", "token_put"]);
  });

  it("refuses anything that is not one of them, or carries a key outside its shape", async () => {
    const r = rig("ok");
    for (const bad of [null, [], "tick", 7, {}, { op: "exec", text: "x" }, { op: "tick" }, { op: "tick", text: "free text" }, { op: "tick", kind: "nap" }, { op: "tick", kind: "loop", name: "x" }, { op: "tick", kind: "checkin" }, { op: "tick", kind: "checkin", name: "Bad Name" }, { op: "tick", kind: "loop", extra: 1 }, { op: "stop", reason: "weekend" }, { op: "events_read", after: -1 }, { op: "events_read", after: 1.5 }, { op: "events_read" }, { op: "events_read", after: 0, stream: "x" }, { op: "command", command: {}, x: 1 }]) {
      expect(await r.ask(bad), JSON.stringify(bad)).toEqual({ ok: false, code: "bad_request" });
    }
    expect(r.starts()).toEqual([]);
  });

  it("tick answers no_session_config before the config exists, and starts nothing", async () => {
    const r = rig("ok", (rt) => rt, false);
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: false, code: "no_session_config" });
    expect(r.starts()).toEqual([]);
  });

  it("tick starts the host on the first message and sends each tick as one stream-json user message with the fixed argument vector", async () => {
    const r = rig("ok");
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: true, started: true });
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: true, started: false });
    await until(() => r.users().length === 2, "both messages");
    expect(r.users()).toEqual([renderPrompt("loop"), renderPrompt("loop")]);
    const [start, ...more] = r.starts();
    expect(more).toEqual([]);
    expect(start?.argv).toEqual(fakeSpawnArgs(hostArgsFor(inputOf(r))));
    // the engine's state is the session's `team` subdirectory; the supervisor's own files stay in the session directory, and both are denied to the host's file tools
    expect(start?.argv[start.argv.indexOf("--add-dir") + 1]).toBe(path.join(r.dir, "team"));
    expect(start?.argv.join(" ")).not.toMatch(/--dangerously|--mcp-config|--allowedTools|--permission-mode bypass/i);
    expect(start?.cwd).toBe(path.join(r.scratch, "checkout"));
    expect(start?.tokenEnvSet).toBe(false);
  });

});

describe("usage_tick", () => {
  it("each result with all four totals is one usage_tick event of raw counts, with the model and a window", async () => {
    const r = rig("ok");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.events().some((e) => e["kind"] === "usage_tick"), "a usage_tick");
    const tick = r.events().find((e) => e["kind"] === "usage_tick");
    expect(tick).toMatchObject({ v: 1, kind: "usage_tick", model_tier: "claude-haiku-4-5", input_tokens: 11, output_tokens: 22, cache_read_tokens: 33, cache_write_tokens: 44 });
    expect(typeof tick?.["window_s"]).toBe("number");
    expect(Object.keys(tick ?? {}).sort()).toEqual(["cache_read_tokens", "cache_write_tokens", "engine_instance_id", "input_tokens", "kind", "model_tier", "output_tokens", "seq", "ts", "v", "window_s"]);
  });

  it("a model the tier pattern does not accept is 'unknown', and a result with no usage is not a tick at all", async () => {
    const odd = rig("ok", (rt) => rt, true, "Not A Model");
    await odd.ask({ op: "tick", kind: "loop" });
    await until(() => odd.events().some((e) => e["kind"] === "usage_tick"), "a usage_tick");
    expect(odd.events().find((e) => e["kind"] === "usage_tick")?.["model_tier"]).toBe("unknown");
    const none = rig("nousage");
    await none.ask({ op: "tick", kind: "loop" });
    await until(() => none.users().length === 1, "the message");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(none.events().filter((e) => e["kind"] === "usage_tick")).toEqual([]);
  });
});

describe("events_read", () => {
  it("returns whole lines from a byte offset, continues from `next`, and answers reset when the file is shorter than the offset", async () => {
    const r = rig("ok");
    expect(await r.ask({ op: "events_read", after: 0 })).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.events().some((e) => e["kind"] === "usage_tick"), "a usage_tick");
    const first = (await r.ask({ op: "events_read", after: 0 })) as unknown as { lines: string[]; next: number; reset: boolean };
    expect(first.reset).toBe(false);
    expect(first.lines.length).toBeGreaterThanOrEqual(2);
    expect(first.lines.map((l) => (JSON.parse(l) as { kind: string }).kind)).toContain("host_started");
    expect(first.next).toBe(statSync(path.join(r.dir, SPOOL_FILE)).size);
    expect(await r.ask({ op: "events_read", after: first.next })).toEqual({ ok: true, lines: [], ends: [], next: first.next, reset: false });
    const past = (await r.ask({ op: "events_read", after: first.next + 100000 })) as unknown as { lines: string[]; reset: boolean };
    expect(past.reset).toBe(true);
    expect(past.lines).toEqual(first.lines);
  });

  it("`engine` reads the engine's own events file inside the guest, with the exact end of each line, and no other stream reads it", async () => {
    const r = rig("ok");
    const file = path.join(r.dir, ENGINE_STATE_SUBDIR, "engine-events.jsonl");
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
    // D#587 bug 119: the engine writes into its state directory (AUTONOMOUS_TEAM_STATE_DIR), so a file of that name beside the supervisor's own files is not the engine's and reads as nothing
    writeFileSync(path.join(r.dir, "engine-events.jsonl"), `{"wrong":1}\n`, { mode: 0o600 });
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
    writeFileSync(file, `{"a":1}\n{"é":2}\npartial`, { mode: 0o600 });
    const second = 8 + Buffer.byteLength('{"é":2}') + 1;
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual({ ok: true, lines: ['{"a":1}', '{"é":2}'], ends: [8, second], next: second, reset: false });
    expect(await r.ask({ op: "events_read", after: 8, stream: "engine" })).toMatchObject({ lines: ['{"é":2}'], ends: [second] });
    expect(await r.ask({ op: "events_read", after: second + 100, stream: "engine" })).toMatchObject({ reset: true, ends: [8, second] });
    // the host's own stream and the outcomes are other files
    expect(await r.ask({ op: "events_read", after: 0 })).toMatchObject({ lines: [] });
    expect(await r.ask({ op: "events_read", after: 0, stream: "outcomes" })).toMatchObject({ lines: [] });
    // a file open to others reads as nothing, as the other streams' do
    chmodSync(file, 0o666);
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
  });

  it("D#587 bug 119: the engine stream refuses a symlink, a FIFO and a directory at the engine's file name (no-follow, regular files only, and the open never blocks)", async () => {
    const r = rig("ok");
    const target = path.join(r.dir, ENGINE_STATE_SUBDIR, "engine-events.jsonl");
    const empty = { ok: true, lines: [], ends: [], next: 0, reset: false };
    const real = path.join(r.scratch, "elsewhere.jsonl");
    writeFileSync(real, `{"a":1}\n`, { mode: 0o600 });
    symlinkSync(real, target);
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual(empty);
    rmSync(target);
    execFileSync("mkfifo", [target]);
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual(empty);
    // a FIFO with a writer and a line waiting is still not a file to read events from
    const writer = openSync(target, constants.O_RDWR);
    try {
      writeSync(writer, `{"a":1}\n`);
      expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual(empty);
    } finally {
      closeSync(writer);
    }
    rmSync(target);
    mkdirSync(target);
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual(empty);
  });

  it("keeps the true byte end of a line that is not valid UTF-8, and hands over a window with no line end as one junk line", async () => {
    const r = rig("ok");
    const file = path.join(r.dir, ENGINE_STATE_SUBDIR, "engine-events.jsonl");
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from("ok\n")]), { mode: 0o600 });
    const got = (await r.ask({ op: "events_read", after: 0, stream: "engine" })) as unknown as { lines: string[]; ends: number[]; next: number };
    expect(got.ends).toEqual([3, 6]);
    expect(got.next).toBe(6);
    writeFileSync(file, "x".repeat(EVENTS_READ_MAX + 10), { mode: 0o600 });
    expect(await r.ask({ op: "events_read", after: 0, stream: "engine" })).toEqual({ ok: true, lines: ["#"], ends: [EVENTS_READ_MAX], next: EVENTS_READ_MAX, reset: false });
  });

  it("never returns more than EVENTS_READ_MAX bytes at a time and never a partial line", async () => {
    const r = rig("ok");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.events().length >= 2, "events");
    writeFileSync(path.join(r.dir, SPOOL_FILE), `${"a".repeat(1000)}\n`.repeat(200) + "partial", { mode: 0o600 });
    const got = (await r.ask({ op: "events_read", after: 0 })) as unknown as { lines: string[]; next: number };
    expect(got.next).toBeLessThanOrEqual(EVENTS_READ_MAX);
    expect(got.lines.every((l) => l === "a".repeat(1000))).toBe(true);
    expect(got.next).toBe(got.lines.length * 1001);
  });
});

/** D#587 bug 101: a gh stand-in that reads only `$GH_CONFIG_DIR/hosts.yml` (shell builtins only), as the real gh does: it prints the token it finds there, or `no-login`. */
const PLAIN_GH = '#!/bin/sh\nt=""\nf="${GH_CONFIG_DIR:-/nonexistent}/hosts.yml"\nif [ -f "$f" ]; then while IFS= read -r line; do case "$line" in "    oauth_token: "*) t="${line#    oauth_token: }"; t="${t#\\"}"; t="${t%\\"}";; esac; done < "$f"; fi\nprintf "%s" "${t:-no-login}"\n';

/** D#845 ON-18: `token_put github` keeps the repository token in ONE 0600 file on a tmpfs (a test's own directory here), never in the host's environment, replaced whole, zeroed and removed by every stop. */
describe("token_put github (the repository token file)", () => {
  const REPO_TOKEN = "ghs_sentinel_repo_token_0123456789";
  const github = (text = REPO_TOKEN) => [{ op: "token_put", name: "github", size: text.length }, tokenBody(text)] as const;
  const withFile = (mode = "ok") => {
    const dir = tempDir("fx-gs-repotoken-");
    const file = path.join(dir, "repo-token");
    return { dir, file, r: rig(mode, (rt) => ({ ...rt, repoTokenFile: file })) };
  };
  const hostStarts = (r: Rig) => r.starts() as unknown as Array<{ repoFile: string | null; repoText: string | null; repoInEnv: boolean }>;

  it("a guest with no token file refuses it, and nothing is written anywhere", async () => {
    const r = rig("ok");
    expect(await r.ask(...github())).toEqual({ ok: false, code: "refused" });
    expect(readdirSync(r.scratch).sort()).toEqual(["bin", "checkout", "path", "state"]);
  });

  it("writes the token whole to a 0600 file, replaces it whole on the next put and leaves no temporary file", async () => {
    const { dir, file, r } = withFile();
    expect(await r.ask(...github())).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await r.ask(...github("ghs_sentinel_repo_second"))).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe("ghs_sentinel_repo_second");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(["repo-token", "repo-token.gh"]);
  });

  it("D#587 bug 98: the host's PATH starts with a gh that signs in with the file, and the token is not in the host's environment", async () => {
    const dir = tempDir("fx-gs-ghshim-");
    const file = path.join(dir, "repo-token");
    const r = rig("ok", (rt) => {
      writeFileSync(path.join(rt.env["PATH"] as string, "gh"), '#!/bin/sh\nprintf "%s" "${GH_TOKEN-unset}"\n', { mode: 0o755 });
      return { ...rt, repoTokenFile: file };
    });
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask(...github());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host to start");
    const started = r.starts()[0] as unknown as { pathEnv: string; repoInEnv: boolean };
    expect(started.repoInEnv).toBe(false);
    expect(started.pathEnv.split(":")[0]).toBe(path.join(r.dir, "gh-shim"));
    const env = { PATH: started.pathEnv, FX_ENGINE_REPO_TOKEN_FILE: file };
    expect(execFileSync("gh", [], { env, encoding: "utf8" })).toBe(REPO_TOKEN);
    await r.ask(...github("ghs_sentinel_repo_second"));
    expect(execFileSync("gh", [], { env, encoding: "utf8" })).toBe("ghs_sentinel_repo_second");
    await r.ask({ op: "stop" });
    expect(execFileSync("gh", [], { env, encoding: "utf8" })).toBe("unset"); // a stopped session's file is gone: no login
    expect(readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1")).not.toContain(REPO_TOKEN);
  });

  it("D#587 bug 99: a session given no PATH makes no shim and says so in its log (the skip was silent, and a live session ran on a gh with no login)", async () => {
    const dir = tempDir("fx-gs-nopath-");
    const r = rig("ok", (rt) => {
      const { PATH: _gone, ...env } = rt.env;
      return { ...rt, env, repoTokenFile: path.join(dir, "repo-token") };
    });
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host to start");
    expect(existsSync(path.join(r.dir, "gh-shim"))).toBe(false);
    expect(readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1")).toContain("gh_shim_skipped (the session has no PATH)");
  });

  it("D#587 bug 101: the host's GH_CONFIG_DIR is gh's own config beside the token file, so a gh reached through a PATH without the shim reads the token; refreshed at every put, emptied at stop", async () => {
    const dir = tempDir("fx-gs-ghcfg-");
    const file = path.join(dir, "repo-token");
    // a gh stand-in in a directory of its own that knows nothing of the shim: it says whether $GH_CONFIG_DIR/hosts.yml names a token, and which one
    const plain = tempDir("fx-gs-plaingh-");
    writeFileSync(path.join(plain, "gh"), PLAIN_GH, { mode: 0o755 });
    const r = rig("ok", (rt) => ({ ...rt, env: { ...rt.env, GH_CONFIG_DIR: "/somewhere/else" }, repoTokenFile: file }));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask(...github());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host to start");
    const configDir = `${file}.gh`;
    expect(lstatSync(configDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.join(configDir, "hosts.yml")).mode & 0o777).toBe(0o600);
    expect(readdirSync(configDir)).toEqual(["hosts.yml"]);
    // the engine's habit: it sets its own PATH, with no shim on it, and calls gh; GH_CONFIG_DIR is the one the host was given
    const env = { PATH: `${path.join(r.dir, "gh-shim")}:${plain}`, GH_CONFIG_DIR: configDir };
    expect(execFileSync("sh", ["-c", `export PATH=${plain}; gh`], { env: { ...env, PATH: process.env["PATH"] ?? "" }, encoding: "utf8" })).toBe(REPO_TOKEN);
    const plainGh = (): string => execFileSync(path.join(plain, "gh"), [], { env, encoding: "utf8" });
    await r.ask(...github("ghs_sentinel_repo_second"));
    expect(plainGh()).toBe("ghs_sentinel_repo_second");
    await r.ask({ op: "stop" });
    expect(plainGh()).toBe("no-login");
    expect(existsSync(path.join(configDir, "hosts.yml"))).toBe(false);
    expect(readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1")).not.toContain("ghs_sentinel_repo");
  });

  it("D#587 bug 101: the host's environment names GH_CONFIG_DIR (the session's own) and no token; a session with no token file sets no GH_CONFIG_DIR", async () => {
    const dir = tempDir("fx-gs-ghenv-");
    const file = path.join(dir, "repo-token");
    const seen: Array<Record<string, string>> = [];
    const r = rig("ok", (rt) => ({ ...rt, env: { ...rt.env, GH_CONFIG_DIR: "/somewhere/else" }, repoTokenFile: file, launch: (spec) => (seen.push({ ...spec.env }), rt.launch(spec)) }));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask(...github());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host to start");
    expect(seen[0]?.["GH_CONFIG_DIR"]).toBe(`${file}.gh`);
    expect(Object.values(seen[0] ?? {}).some((v) => v.includes(REPO_TOKEN))).toBe(false);
    await r.ask({ op: "stop" });

    const none: Array<Record<string, string>> = [];
    const plain = rig("ok", (rt) => ({ ...rt, launch: (spec) => (none.push({ ...spec.env }), rt.launch(spec)) }));
    await plain.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await plain.ask({ op: "tick", kind: "loop" });
    await until(() => plain.starts().length === 1, "the host to start");
    expect(Object.hasOwn(none[0] ?? {}, "GH_CONFIG_DIR")).toBe(false);
    await plain.ask({ op: "stop" });
  });

  it("D#587 bug 101: a link planted at hosts.yml or at the config directory is replaced, never written through; a config that cannot be written is logged and the put still stands", async () => {
    const { dir, file, r } = withFile();
    const decoyDir = path.join(dir, "decoy-dir");
    mkdirSync(decoyDir);
    const decoy = path.join(dir, "decoy");
    writeFileSync(decoy, "untouched");
    symlinkSync(decoyDir, `${file}.gh`);
    expect(await r.ask(...github())).toEqual({ ok: true });
    expect(lstatSync(`${file}.gh`).isDirectory()).toBe(true);
    expect(readdirSync(decoyDir)).toEqual([]);
    rmSync(path.join(`${file}.gh`, "hosts.yml"));
    symlinkSync(decoy, path.join(`${file}.gh`, "hosts.yml"));
    symlinkSync(decoy, path.join(`${file}.gh`, "hosts.yml.new"));
    expect(await r.ask(...github("ghs_sentinel_repo_second"))).toEqual({ ok: true });
    expect(lstatSync(path.join(`${file}.gh`, "hosts.yml")).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(`${file}.gh`, "hosts.yml"), "utf8")).toContain("ghs_sentinel_repo_second");
    expect(readFileSync(decoy, "utf8")).toBe("untouched");
    // a directory at hosts.yml's temporary name with content cannot be cleared by the no-follow wipe: the gh config fails, the token file is still put
    mkdirSync(path.join(`${file}.gh`, "hosts.yml.new", "x"), { recursive: true });
    expect(await r.ask(...github("ghs_sentinel_repo_third"))).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe("ghs_sentinel_repo_third");
    expect(readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1")).toContain("gh_config_failed");
    expect(readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1")).not.toContain("ghs_sentinel_repo");
  });

  it("refuses a bad body (size mismatch, a space, too long) and leaves the file as it was", async () => {
    const { file, r } = withFile();
    await r.ask(...github());
    for (const [header, body] of [
      [{ op: "token_put", name: "github", size: 5 }, tokenBody("abc")],
      [{ op: "token_put", name: "github", size: 4 }, Buffer.from([0x61, 0x20, 0x62, 0x63])],
      [{ op: "token_put", name: "github", size: TOKEN_MAX + 1 }, Buffer.alloc(TOKEN_MAX + 1, 0x61)],
      [{ op: "token_put", name: "github", size: 3, path: "/x" }, tokenBody("abc")],
      [{ op: "token_put", name: "github", size: 3 }, undefined],
    ] as Array<[Record<string, unknown>, Buffer | undefined]>) {
      expect(await r.ask(header, body), JSON.stringify(header)).toEqual({ ok: false, code: "bad_request" });
    }
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
  });

  it("never follows a link: a link at the file's name or at its temporary name is replaced, and what it pointed at is untouched", async () => {
    const { dir, file, r } = withFile();
    const decoy = path.join(dir, "decoy");
    writeFileSync(decoy, "untouched");
    symlinkSync(decoy, file);
    symlinkSync(decoy, `${file}.new`);
    expect(await r.ask(...github())).toEqual({ ok: true });
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
    expect(readFileSync(decoy, "utf8")).toBe("untouched");
  });

  it("a put whose rename fails (the engine put a directory at the token path) leaves no token anywhere, answers with the fixed code and takes the next put once the way is clear", async () => {
    const { dir, file, r } = withFile();
    mkdirSync(file);
    expect(await r.ask(...github())).toEqual({ ok: false, code: "internal" });
    expect(readdirSync(dir)).toEqual(["repo-token"]); // the gh config is written only after the token file is in place
    expect(readdirSync(file)).toEqual([]);
    rmSync(file, { recursive: true });
    expect(await r.ask(...github())).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
  });

  it("a stop removes a temporary file a crash left, zeroing it in place first", async () => {
    const { dir, file, r } = withFile();
    const stale = `${file}.new`;
    writeFileSync(stale, REPO_TOKEN);
    const keep = path.join(dir, "keep");
    linkSync(stale, keep);
    await r.ask({ op: "stop", reason: "stopped_by_person" });
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(keep).every((b) => b === 0)).toBe(true);
  });

  it("a put replaces a leftover regular temporary file instead of failing on it", async () => {
    const { dir, file, r } = withFile();
    writeFileSync(`${file}.new`, "old");
    expect(await r.ask(...github())).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
    expect(readdirSync(dir).sort()).toEqual(["repo-token", "repo-token.gh"]);
  });

  it("writeAll keeps writing until every byte is out, and refuses a write that takes nothing", () => {
    const got: string[] = [];
    const slow = (_fd: number, b: Buffer, offset: number, length: number): number => {
      const n = Math.min(3, length);
      got.push(b.subarray(offset, offset + n).toString("latin1"));
      return n;
    };
    writeAll(9, Buffer.from("ghs_0123456789"), slow);
    expect(got.join("")).toBe("ghs_0123456789");
    expect(got.length).toBeGreaterThan(1);
    expect(() => writeAll(9, Buffer.from("abc"), () => 0)).toThrow("short_write");
  });

  it("the host gets the PATH of the file in its environment and reads the token from it, and the token is in no environment variable", async () => {
    const { file, r } = withFile();
    await r.ask(...github());
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => hostStarts(r).length === 1, "the host to start");
    expect(hostStarts(r)[0]).toMatchObject({ repoFile: file, repoText: REPO_TOKEN, repoInEnv: false });
    expect(r.starts()[0]?.tokenSeen).toBe(true);
  });

  it("D#845 MC-9b2: the host's state directory is pinned to <dir>/team (0700, made when the session is made)", async () => {
    const plain = rig("ok");
    await plain.ask({ op: "tick", kind: "loop" });
    await until(() => plain.starts().length === 1, "the host to start");
    const pinned = path.join(plain.dir, ENGINE_STATE_SUBDIR);
    expect(hostStarts(plain)[0]).toMatchObject({ stateDir: pinned });
    expect(statSync(pinned).isDirectory()).toBe(true);
    expect(statSync(pinned).mode & 0o777).toBe(0o700);
  });

  it("a guest with no token file starts a host with no such variable, and a claude put leaves the repository file alone (and the other way round)", async () => {
    const plain = rig("ok");
    await plain.ask({ op: "tick", kind: "loop" });
    await until(() => plain.starts().length === 1, "the host to start");
    expect(hostStarts(plain)[0]?.repoFile).toBeNull();
    const { file, r } = withFile();
    await r.ask(...github());
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    expect(readFileSync(file, "utf8")).toBe(REPO_TOKEN);
    await r.ask({ op: "stop" });
    expect(existsSync(file)).toBe(false);
  });

  it("a stop zeroes the file's own bytes (a second name for it sees zeros) and removes it, and no put is taken after it", async () => {
    const { dir, file, r } = withFile();
    await r.ask(...github());
    const keep = path.join(dir, "keep");
    linkSync(file, keep);
    const reply = await r.ask({ op: "stop", reason: "stopped_by_person" });
    expect(reply).toMatchObject({ ok: true, token_wiped: true });
    expect(existsSync(file)).toBe(false);
    const left = readFileSync(keep);
    expect(left.length).toBe(REPO_TOKEN.length);
    expect(left.every((b) => b === 0)).toBe(true);
    expect(await r.ask(...github())).toEqual({ ok: false, code: "stopped" });
    expect(existsSync(file)).toBe(false);
  });

  it("the token is in no reply, log, spool or event", async () => {
    const { r } = withFile();
    const replies = [await r.ask(...github()), await r.ask({ op: "tick", kind: "loop" })];
    await until(() => r.users().length === 1, "the message");
    replies.push(await r.ask({ op: "stop" }));
    const seen = [JSON.stringify(replies), ...readdirSync(r.dir).filter((n) => n !== CHANNEL_SOCKET && n !== ENGINE_STATE_SUBDIR).map((n) => readFileSync(path.join(r.dir, n), "latin1"))].join("\n");
    expect(seen).not.toContain(REPO_TOKEN);
  });
});

describe("token_put and the wipe", () => {
  it("refuses a token that is not 1..4096 printable ASCII bytes of the stated size, or not named claude", async () => {
    const r = rig("ok");
    for (const [header, body] of [
      [{ op: "token_put", name: "claude", size: 5 }, tokenBody("abc")],
      [{ op: "token_put", name: "claude", size: 3 }, tokenBody("abcde")],
      [{ op: "token_put", name: "claude", size: 0 }, Buffer.alloc(0)],
      [{ op: "token_put", name: "claude", size: TOKEN_MAX + 1 }, Buffer.alloc(TOKEN_MAX + 1, 0x61)],
      [{ op: "token_put", name: "claude", size: 4 }, Buffer.from([0x61, 0x20, 0x62, 0x63])],
      [{ op: "token_put", name: "claude", size: 4 }, Buffer.from([0x61, 0x0a, 0x62, 0x63])],
      [{ op: "token_put", name: "github2", size: 3 }, tokenBody("abc")],
      [{ op: "token_put", name: "claude", size: 3, token: "abc" }, tokenBody("abc")],
      [{ op: "token_put", name: "claude", size: 3 }, undefined],
    ] as Array<[Record<string, unknown>, Buffer | undefined]>) {
      expect(await r.ask(header, body), JSON.stringify(header)).toEqual({ ok: false, code: "bad_request" });
    }
  });

  it("a token reaches the host's environment at launch only, and is in no reply, log, spool or event", async () => {
    const r = rig("ok");
    const replies: ChannelReply[] = [await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody())];
    replies.push(await r.ask({ op: "tick", kind: "loop" }));
    await until(() => r.events().some((e) => e["kind"] === "usage_tick"), "a usage_tick");
    replies.push(await r.ask({ op: "events_read", after: 0 }));
    expect(r.starts()[0]?.tokenSeen).toBe(true);
    replies.push(await r.ask({ op: "stop" }));
    expect(JSON.stringify(replies)).not.toContain(TOKEN);
    const all = (d: string): string[] => readdirSync(d).filter((f) => f !== ENGINE_STATE_SUBDIR).map((f) => path.join(d, f));
    for (const file of all(r.dir)) expect(readFileSync(file, "latin1"), file).not.toContain(TOKEN);
  });

  it("stop wipes first: the reply says so, the host process is gone, and nothing more is accepted or started", async () => {
    const r = rig("ok");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the message");
    const pid = r.starts()[0]?.pid ?? -1;
    expect(alive(pid)).toBe(true);
    expect(await r.ask({ op: "stop", reason: "machine_shutdown" })).toEqual({ ok: true, survivors: 0, token_wiped: true, pid: process.pid });
    await until(() => !alive(pid), "the host to be gone");
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: false, code: "stopped" });
    expect(await r.ask({ op: "token_put", name: "claude", size: 3 }, tokenBody("abc"))).toEqual({ ok: false, code: "stopped" });
    expect(r.events().map((e) => e["kind"])).toContain("host_stopped");
    expect(r.events().find((e) => e["kind"] === "host_stopped")?.["reason"]).toBe("machine_shutdown");
  });

  it("a second token_put replaces the first, and a host started afterwards carries only the second", async () => {
    const r = rig("ok");
    await r.ask({ op: "token_put", name: "claude", size: 3 }, tokenBody("one"));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the start");
    expect(r.starts()[0]?.tokenSeen).toBe(true);
  });

  it("stop without a start still wipes and answers", async () => {
    const r = rig("ok");
    await r.ask({ op: "token_put", name: "claude", size: 3 }, tokenBody("abc"));
    expect(await r.ask({ op: "stop" })).toEqual({ ok: true, survivors: 0, token_wiped: true, pid: process.pid });
    expect(r.starts()).toEqual([]);
  });
});

describe("restarts and crash_loop", () => {
  it("a crashing host restarts after 1, 2, then 5 minutes (with --resume), and the sixth crash is crash_loop: the session ends and takes no more ticks", async () => {
    const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
    let clock = Date.parse("2026-11-26T12:00:00Z");
    const r = rig("crash", (rt) => ({
      ...rt,
      now: () => clock,
      after: (ms, fn) => {
        const t = { ms, fn, cancelled: false };
        timers.push(t);
        return () => void (t.cancelled = true);
      },
    }));
    expect(await r.ask({ op: "tick", kind: "loop" })).toMatchObject({ ok: true, started: true });
    const waits: number[] = [];
    for (let crash = 1; crash < CRASH_LIMIT; crash++) {
      // the dead host's own 15 s file beat is cancelled when its exit is seen: only then is the one live timer the back-off
      await until(() => !timers.some((t) => !t.cancelled && t.ms === FILE_BEAT_MS) && timers.some((t) => !t.cancelled && (BACKOFF_MS as readonly number[]).includes(t.ms)), `back-off ${crash}`);
      const t = timers.find((x) => !x.cancelled && (BACKOFF_MS as readonly number[]).includes(x.ms)) as { ms: number; fn: () => void; cancelled: boolean };
      waits.push(t.ms);
      t.cancelled = true;
      clock += t.ms;
      t.fn();
      await until(() => r.starts().length === crash + 1, `restart ${crash}`);
    }
    expect(waits).toEqual([60_000, 120_000, 300_000, 300_000, 300_000]);
    await until(() => r.session.ended() === "crash_loop", "crash_loop");
    expect(r.starts().length).toBe(CRASH_LIMIT);
    expect(r.starts()[0]?.argv).toEqual(fakeSpawnArgs(hostArgsFor(inputOf(r))));
    expect(r.starts()[1]?.argv).toEqual(fakeSpawnArgs(hostArgsFor(inputOf(r), SID)));
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: false, code: "host_ended", reason: "crash_loop" });
    const stopped = r.events().filter((e) => e["kind"] === "host_stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.["reason"]).toBe("crash_loop");
  }, 600_000); // each of the 5 restarts may wait up to the `until` bound under load
});

describe("the 20 MB rotating guest log", () => {
  it("is the host log's own default size and rotates to .1 when the host's stream passes it, never growing past it", async () => {
    expect(HOST_LOG_MAX_BYTES).toBe(20 * 1024 * 1024);
    const r = rig("flood");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => existsSync(path.join(r.dir, `${HOST_LOG_FILE}.1`)), "the log to rotate", 800);
    await until(() => r.events().some((e) => e["kind"] === "usage_tick"), "the turn to end", 800);
    expect(statSync(path.join(r.dir, HOST_LOG_FILE)).size).toBeLessThanOrEqual(HOST_LOG_MAX_BYTES);
    expect(statSync(path.join(r.dir, `${HOST_LOG_FILE}.1`)).size).toBeLessThanOrEqual(HOST_LOG_MAX_BYTES);
    expect(statSync(path.join(r.dir, HOST_LOG_FILE)).mode & 0o077).toBe(0);
  }, 60_000);
});

/** The socket framing, over a real unix socket: one request per connection. */
const sockets = unixSocketsRefused();
describe.skipIf(sockets)("the socket", () => {
  const ask = (file: string, parts: Buffer[]): Promise<ChannelReply | undefined> =>
    new Promise((resolve) => {
      const c = connectToSocket(file);
      const got: Buffer[] = [];
      c.on("error", () => resolve(undefined));
      c.on("data", (d) => got.push(d));
      c.on("close", () => {
        const all = Buffer.concat(got);
        resolve(all.length < 4 ? undefined : (JSON.parse(all.subarray(4, 4 + all.readUInt32BE(0)).toString("utf8")) as ChannelReply));
      });
      for (const p of parts) c.write(p);
    });
  const frame = (o: unknown): Buffer => {
    const body = Buffer.from(JSON.stringify(o));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    return Buffer.concat([head, body]);
  };

  it("answers one framed request per connection, takes the token's raw bytes after the frame, and refuses an oversize or unparseable frame", async () => {
    const r = rig("ok");
    const sockDir = tempDir("fxs-", socketTmpRoot());
    const file = path.join(sockDir, CHANNEL_SOCKET);
    const listening = await r.session.serve(file);
    try {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(await ask(file, [frame({ op: "events_read", after: 0 })])).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
      expect(await ask(file, [frame({ op: "token_put", name: "claude", size: TOKEN.length }), tokenBody()])).toEqual({ ok: true });
      // the frame and the token split across writes, the way a vsock bridge delivers them
      const split = Buffer.concat([frame({ op: "token_put", name: "claude", size: 3 }), tokenBody("abc")]);
      expect(await ask(file, [split.subarray(0, 3), split.subarray(3, 9), split.subarray(9)])).toEqual({ ok: true });
      const head = Buffer.alloc(4);
      head.writeUInt32BE(FRAME_MAX + 1, 0);
      expect(await ask(file, [head])).toEqual({ ok: false, code: "bad_request" });
      expect(await ask(file, [Buffer.from([0, 0, 0, 3]), Buffer.from("{x}")])).toEqual({ ok: false, code: "bad_request" });
      expect(await ask(file, [frame({ op: "tick", kind: "loop" })])).toEqual({ ok: true, started: true });
      await until(() => r.users().length === 1, "the message");
    } finally {
      await listening.close();
    }
  });

  it("serves a channel whose name is over sun_path (a long home directory): the socket is at the real name, 0600, answers, and is removed on close", async () => {
    const r = rig("ok");
    let dir = tempDir("fxs-", socketTmpRoot());
    while (Buffer.byteLength(path.join(dir, CHANNEL_SOCKET)) < 140) dir = path.join(dir, "a-long-home-directory-name");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, CHANNEL_SOCKET);
    const listening = await r.session.serve(file);
    try {
      expect(lstatSync(file).isSocket()).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(await ask(file, [frame({ op: "events_read", after: 0 })])).toEqual({ ok: true, lines: [], ends: [], next: 0, reset: false });
    } finally {
      await listening.close();
    }
    expect(existsSync(file)).toBe(false);
  });

  it("replaces a socket a dead supervisor left, and refuses a name that is a file", async () => {
    const r = rig("ok");
    const sockDir = tempDir("fxs-", socketTmpRoot());
    const file = path.join(sockDir, CHANNEL_SOCKET);
    const first = await r.session.serve(file);
    await first.close();
    const again = await r.session.serve(file);
    await again.close();
    const plain = path.join(sockDir, "plain");
    writeFileSync(plain, "x");
    await expect(r.session.serve(plain)).rejects.toBeDefined();
  });
});

/** The tests that need to see the secret's own buffer: every buffer made while the token was handed in that holds the token's bytes (the copy the session keeps). */
function secretCopies(): { copies: Buffer[]; stop: () => void } {
  const real = Buffer.from.bind(Buffer);
  const copies: Buffer[] = [];
  const spy = vi.spyOn(Buffer, "from").mockImplementation(((...args: unknown[]) => {
    const made = (real as (...a: unknown[]) => Buffer)(...args);
    if (made.length === TOKEN.length && made.toString("latin1") === TOKEN && typeof args[0] !== "string") copies.push(made);
    return made;
  }) as typeof Buffer.from);
  return { copies, stop: () => spy.mockRestore() };
}
const zeroed = (b: Buffer): boolean => b.every((x) => x === 0);

describe("the wipe zeroes the buffer itself", () => {
  it("a channel stop leaves no byte of the token in the buffer the session held (a wipe that only drops the reference fails)", async () => {
    const r = rig("ok");
    const body = tokenBody();
    const seen = secretCopies();
    try {
      expect(await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, body)).toEqual({ ok: true });
    } finally {
      seen.stop();
    }
    const held = seen.copies.filter((b) => b !== body);
    expect(held.length, "the session's copy was seen").toBeGreaterThanOrEqual(1);
    expect(
      held.some((b) => !zeroed(b)),
      "control: the copy holds the token until the stop",
    ).toBe(true);
    expect(await r.ask({ op: "stop" })).toMatchObject({ ok: true, token_wiped: true });
    expect(held.every(zeroed)).toBe(true);
  });

  it("a second token_put zeroes the first copy", async () => {
    const r = rig("ok");
    const body = tokenBody();
    const seen = secretCopies();
    try {
      await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, body);
    } finally {
      seen.stop();
    }
    const first = seen.copies.filter((b) => b !== body);
    expect(first.length).toBeGreaterThanOrEqual(1);
    await r.ask({ op: "token_put", name: "claude", size: 3 }, tokenBody("abc"));
    expect(first.every(zeroed)).toBe(true);
  });
});

/** Fake timers and clock for a crashing host: `drive` walks it through its back-offs until the supervisor gives up (the sixth crash). */
function crashTimers(): { tune: (rt: GuestRuntime) => GuestRuntime; drive: (starts: () => number) => Promise<void> } {
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  let clock = Date.parse("2026-11-26T12:00:00Z");
  return {
    tune: (rt) => ({
      ...rt,
      now: () => clock,
      after: (ms, fn) => {
        const t = { ms, fn, cancelled: false };
        timers.push(t);
        return () => void (t.cancelled = true);
      },
    }),
    drive: async (starts) => {
      for (let crash = 1; crash < CRASH_LIMIT; crash++) {
        await until(() => !timers.some((t) => !t.cancelled && t.ms === FILE_BEAT_MS) && timers.some((t) => !t.cancelled && (BACKOFF_MS as readonly number[]).includes(t.ms)), `back-off ${crash}`);
        const t = timers.find((x) => !x.cancelled && (BACKOFF_MS as readonly number[]).includes(x.ms)) as { ms: number; fn: () => void; cancelled: boolean };
        t.cancelled = true;
        clock += t.ms;
        t.fn();
        await until(() => starts() === crash + 1, `restart ${crash}`);
      }
    },
  };
}

describe("crash_loop wipes the credential and ends the program", () => {
  it("after crash_loop the token buffer is zeroed WITHOUT any stop, and finished() settles (a supervisor that ends on its own must not keep the credential)", async () => {
    const crash = crashTimers();
    const r = rig("crash", crash.tune);
    const body = tokenBody();
    const seen = secretCopies();
    try {
      await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, body);
    } finally {
      seen.stop();
    }
    const held = seen.copies.filter((b) => b !== body);
    expect(held.length).toBeGreaterThanOrEqual(1);
    expect(
      held.some((b) => !zeroed(b)),
      "control: the copy holds the token before the loop ends",
    ).toBe(true);
    expect(await r.ask({ op: "tick", kind: "loop" })).toMatchObject({ ok: true, started: true });
    let settled = false;
    void r.session.finished().then(() => void (settled = true));
    await crash.drive(() => r.starts().length);
    await until(() => r.session.ended() === "crash_loop", "crash_loop");
    await until(() => settled, "finished() to settle");
    expect(held.every(zeroed)).toBe(true);
  }, 600_000);
});

describe("finished()", () => {
  it("settles after a channel stop and not before", async () => {
    const r = rig("ok");
    let settled = false;
    void r.session.finished().then(() => void (settled = true));
    await r.ask({ op: "token_put", name: "claude", size: 3 }, tokenBody("abc"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    await r.ask({ op: "stop" });
    await until(() => settled, "finished()");
  });
});

describe("the host log never keeps the credential", () => {
  it("redacts every exact copy of the token an echoing host writes, on stdout, stderr and split across two chunks, and keeps the rest of the text", async () => {
    const r = rig("echo");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.events().some((e) => e["kind"] === "usage_tick"), "the turn to end");
    await new Promise((resolve) => setTimeout(resolve, 400)); // the split write arrives
    await r.ask({ op: "stop" });
    await until(() => r.events().some((e) => e["kind"] === "host_stopped"), "the host to stop");
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(TOKEN.slice(0, 16));
    expect(log).not.toContain(TOKEN.slice(20));
    expect(log).toContain("tool said [redacted] done");
    expect(log).toContain("split [redacted] end");
    expect(log).toContain("err [redacted]");
  });
});

describe("the host log never keeps the repository token", () => {
  const FIRST = "ghs_sentinel_repo_first_0123456789";
  const SECOND = "ghs_sentinel_repo_second_9876543210";
  const turns = (r: Rig): number => r.events().filter((e) => e["kind"] === "usage_tick").length;
  it("redacts a token put after the host started, and the next one that replaces it, in what the host writes", async () => {
    const dir = tempDir("fx-gs-repolog-");
    const r = rig("repoecho", (rt) => ({ ...rt, repoTokenFile: path.join(dir, "repo-token"), repoTokenWaitMs: 0 }));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => turns(r) === 1, "the first turn");
    await r.ask({ op: "token_put", name: "github", size: FIRST.length }, tokenBody(FIRST));
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => turns(r) === 2, "the second turn");
    await r.ask({ op: "token_put", name: "github", size: SECOND.length }, tokenBody(SECOND));
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => turns(r) === 3, "the third turn");
    await r.ask({ op: "stop" });
    await until(() => r.events().some((e) => e["kind"] === "host_stopped"), "the host to stop");
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).toContain("repo said none done");
    expect(log).not.toContain(FIRST);
    expect(log).not.toContain(SECOND);
    expect(log.split("repo said [redacted] done").length - 1).toBe(2);
  });
});

describe("a tick waits for the repository token (D#587 bugs 107 and 114)", () => {
  const FIRST = "ghs_sentinel_repo_first_0123456789";
  const turns = (r: Rig): number => r.events().filter((e) => e["kind"] === "usage_tick").length;

  it("the first tick's turn is not sent while the token file is empty, and goes once `token_put github` has written it", async () => {
    const dir = tempDir("fx-gs-gate-");
    const r = rig("repoecho", (rt) => ({ ...rt, repoTokenFile: path.join(dir, "repo-token") }));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: true, started: true });
    await until(() => r.starts().length === 1, "the host to start");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(turns(r)).toBe(0); // held: no turn ran with an empty token
    await r.ask({ op: "token_put", name: "github", size: FIRST.length }, tokenBody(FIRST));
    await until(() => turns(r) === 1, "the held turn to go");
    await r.ask({ op: "stop" });
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).toContain("repo said [redacted] done"); // the turn saw the token
    expect(log).not.toContain("repo_token_missing_at_tick");
  });

  it("with no token ever, the bounded wait ends and the turn goes, with one clear line in the log", async () => {
    const dir = tempDir("fx-gs-gate-none-");
    const r = rig("repoecho", (rt) => ({ ...rt, repoTokenFile: path.join(dir, "repo-token"), repoTokenWaitMs: 100 }));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => turns(r) === 1, "the turn to go after the wait");
    await r.ask({ op: "stop" });
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log.split("repo_token_missing_at_tick").length - 1).toBe(1);
    expect(log).toContain("repo said none done");
  });
});

describe("output that arrives after the host has exited", () => {
  it("is still redacted and written to the host log (the held-back tail is flushed when the streams close, not when the process exits)", async () => {
    const r = rig("late");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1").includes("late [redacted] end"), "the late output in the host log");
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(TOKEN.slice(0, 16));
    await r.ask({ op: "stop" });
  });
});

/** The program itself ends: `runEngineSupervise` is what `fx-engine-supervisor` and `__engine-supervise` run, and its promise settling (the callers then `process.exit`) is the program's end. */
describe.skipIf(sockets)("the program exits", () => {
  const ask = (file: string, header: unknown): Promise<ChannelReply | undefined> =>
    new Promise((resolve) => {
      const c = net.connect(file);
      const got: Buffer[] = [];
      c.on("error", () => resolve(undefined));
      c.on("data", (d) => got.push(d));
      c.on("close", () => {
        const all = Buffer.concat(got);
        resolve(all.length < 4 ? undefined : (JSON.parse(all.subarray(4, 4 + all.readUInt32BE(0)).toString("utf8")) as ChannelReply));
      });
      const body = Buffer.from(JSON.stringify(header));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.length, 0);
      c.write(Buffer.concat([head, body]));
    });
  function program(mode: string, tune?: (rt: GuestRuntime) => GuestRuntime): { scratch: string; dir: string; socket: string; checkout: string; lines: string[]; done: Promise<number> } {
    const scratch = tempDir("fx-gs-exit-");
    const bin = path.join(scratch, "bin");
    mkdirSync(bin);
    const standin = path.join(bin, "host-standin");
    writeFileSync(standin, FAKE);
    chmodSync(standin, 0o755);
    const priv = path.join(scratch, "path");
    mkdirSync(priv);
    const checkout = path.join(scratch, "checkout");
    mkdirSync(checkout);
    const socket = path.join(tempDir("fxs-", socketTmpRoot()), CHANNEL_SOCKET);
    const dir = path.join(scratch, "state");
    const lines: string[] = [];
    const done = runEngineSupervise({ dir, socket, claudePath: standin, env: { PATH: priv, HOME: scratch, FAKE_MODE: mode, FAKE_RECORD: path.join(scratch, "rec.jsonl") }, out: (l) => lines.push(l) > 0, tune: (rt) => (tune === undefined ? fakeLaunchRuntime(rt) : tune(fakeLaunchRuntime(rt))) });
    return { scratch, dir, socket, checkout, lines, done };
  }
  const settled = (p: Promise<number>): Promise<number | "still running"> => Promise.race([p, new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), 8000))]);

  it("after a channel stop the program ends (exit code 0) and its socket answers no more, with no signal sent", async () => {
    const p = program("ok");
    await until(() => p.lines.includes(SESSION_READY_LINE), "the ready line");
    await until(() => existsSync(p.socket), "the socket");
    expect(await ask(p.socket, { op: "stop" })).toMatchObject({ ok: true, token_wiped: true });
    expect(await settled(p.done)).toBe(0);
    expect(await ask(p.socket, { op: "events_read", after: 0 })).toBeUndefined();
  }, 30_000);

  it("after crash_loop the program ends by itself (no stop, no signal)", async () => {
    const crash = crashTimers();
    const p = program("crash", crash.tune);
    await until(() => p.lines.includes(SESSION_READY_LINE), "the ready line");
    writeFileSync(path.join(p.dir, SESSION_CONFIG_FILE), JSON.stringify({ repo_gh_id: "424242", repo_checkout: p.checkout }), { mode: 0o600 });
    expect(await ask(p.socket, { op: "tick", kind: "loop" })).toMatchObject({ ok: true, started: true });
    const record = path.join(p.scratch, "rec.jsonl");
    const starts = (): number => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter((l) => l.includes('"start"')).length : 0);
    await crash.drive(starts);
    expect(await settled(p.done)).toBe(0);
  }, 600_000);
});

/** ON-13b2: ticks and signed commands, with the stand-in host. Commands are signed with a key made here, pinned under a fictional cloud address through the session's `keyrings`. */
const ORIGIN = "https://cloud.fictional.invalid";
const RUNNER = randomUUID();
const REPO = 424242;
const keys = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const pinned: PinnedKeyrings = { [originHash(ORIGIN) as string]: { "job-key-1": keys.publicKey } };
const sessionExtra = { keyrings: pinned, session: { runner_id: RUNNER, cloud_origin: ORIGIN } };
const signedCommand = (over: Record<string, unknown> = {}, key = keys.privateKey): unknown =>
  signEngineCommand(
    EngineCommand.parse({ v: 1, purpose: "engine_command_v1", command_id: randomUUID(), command_seq: 1, runner_id: RUNNER, repo_gh_id: REPO, kind: "start_day", args: {}, issued_by: randomUUID(), issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), halt_epoch: 0, ...over }),
    "job-key-1",
    key,
  );
const outcomes = async (r: Rig): Promise<Array<{ name: string; ack: { outcome: string; refusal?: string } }>> => {
  const reply = (await r.ask({ op: "events_read", after: 0, stream: "outcomes" })) as unknown as { lines: string[] };
  return reply.lines.map((l) => JSON.parse(l) as { name: string; ack: { outcome: string } });
};

describe("ticks (EB-12b's rules over the channel)", () => {
  it("each kind is its fixed template, and no text of the peer's is ever sent", async () => {
    const r = rig("ok");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the loop tick");
    await r.ask({ op: "tick", kind: "checkin", name: "pm-sweep" });
    await r.ask({ op: "tick", kind: "start_day" });
    await until(() => r.users().length === 3, "all three ticks");
    expect(r.users()).toEqual([renderPrompt("loop"), renderPrompt("checkin", { name: "pm-sweep" }), renderPrompt("start_day_scheduled")]);
    await until(() => r.events().filter((e) => e["kind"] === "tick_ended").length === 3, "three tick_ended events");
    expect(r.events().filter((e) => e["kind"] === "tick_started").map((e) => e["tick_kind"])).toEqual(["loop", "checkin", "start_day"]);
  });

  it("single flight: while a turn has not ended the next tick waits, and a second of a kind that is already queued is dropped", async () => {
    const r = rig("hold");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first message");
    for (const kind of ["loop", "loop", "loop"]) await r.ask({ op: "tick", kind });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.users()).toEqual([renderPrompt("loop")]); // nothing else went out, and the three requests were one queued tick
    expect(r.events().filter((e) => e["kind"] === "tick_started")).toHaveLength(1);
  });

  it("a verified pause_loop stops loop ticks and resume_loop lets them go on", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    expect(await r.ask({ op: "command", command: signedCommand({ kind: "pause_loop", command_seq: 1 }) })).toMatchObject({ ok: true });
    await until(async () => (await outcomes(r)).some((o) => o.ack.outcome === "applied"), "pause_loop applied");
    await r.ask({ op: "tick", kind: "loop" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.users()).toHaveLength(1);
    expect(await r.ask({ op: "command", command: signedCommand({ kind: "resume_loop", command_seq: 2 }) })).toMatchObject({ ok: true });
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 2, "the loop tick after resume");
  });

  it("D#587 bug 102: a pause outlives the supervisor: a new one over the same session directory (a runner restart, then a resumed start) keeps the loop paused until resume_loop", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    expect(await r.ask({ op: "command", command: signedCommand({ kind: "pause_loop", command_seq: 1 }) })).toMatchObject({ ok: true });
    await until(async () => (await outcomes(r)).some((o) => o.ack.outcome === "applied"), "pause_loop applied");
    expect(JSON.parse(readFileSync(path.join(r.dir, LOOP_PAUSED_FILE), "utf8"))).toEqual({ paused: true });
    expect(statSync(path.join(r.dir, LOOP_PAUSED_FILE)).mode & 0o777).toBe(0o600);
    expect(await r.ask({ op: "stop" })).toMatchObject({ ok: true });

    const again = r.restart();
    await again.ask({ op: "tick", kind: "start_day" }); // starts the host; a start_day is never held by a pause
    await until(() => again.users().length === 2, "the host after the restart");
    await again.ask({ op: "tick", kind: "loop" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(again.users()).toHaveLength(2); // the loop tick was not sent: still paused
    expect(await again.ask({ op: "command", command: signedCommand({ kind: "resume_loop", command_seq: 2 }) })).toMatchObject({ ok: true });
    await until(() => JSON.parse(readFileSync(path.join(r.dir, LOOP_PAUSED_FILE), "utf8")).paused === false, "the resume saved");
    await again.ask({ op: "tick", kind: "loop" });
    await until(() => again.users().length === 3, "the loop tick after resume");
  });
});

describe("signed commands, checked again in the guest", () => {
  it("a command the pinned key signed is applied by the ticker, answered once, and its outcome is read back", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    expect(await r.ask({ op: "command", command: signedCommand({ command_seq: 7 }) })).toEqual({ ok: false, code: "host_not_running" }); // verified, but no host yet: nothing is applied
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    const reply = await r.ask({ op: "command", command: signedCommand({ kind: "start_day", command_seq: 8 }) });
    expect(reply).toMatchObject({ ok: true, name: expect.stringMatching(/^8-[0-9a-f-]{36}$/) as unknown });
    await until(async () => (await outcomes(r)).length === 1, "the outcome");
    expect(await outcomes(r)).toEqual([{ name: (reply as unknown as { name: string }).name, ack: { outcome: "applied" } }]);
    expect(r.users()).toHaveLength(2);
  });

  const spawnCommand = (): unknown => signedCommand({ kind: "request_spawn", args: { role: "executor", discussion: 1 }, command_seq: 3 });
  const startedLine = (seq: number): string => `${JSON.stringify({ v: 1, engine_instance_id: "533e14ff-9177-4b3f-ab42-28b554f2aca4", seq, ts: new Date().toISOString(), kind: "agent_started", spawn_id: `toolu_${seq}`, role: "executor", discussion: 1, background: true, isolation: "worktree" })}\n`;

  it("D#587 bug 119: an agent_started line in the engine's state directory settles a pending spawn command as applied", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    const file = path.join(r.dir, ENGINE_STATE_SUBDIR, "engine-events.jsonl");
    writeFileSync(file, "", { mode: 0o600 });
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    expect(await r.ask({ op: "command", command: spawnCommand() })).toMatchObject({ ok: true });
    // the feed's first look only finds the end of the file, so a line is written until the spawn settles
    let seq = 0;
    await until(async () => {
      appendFileSync(file, startedLine(seq++));
      return (await outcomes(r)).length === 1;
    }, "the spawn outcome", 800);
    expect((await outcomes(r))[0]?.ack).toEqual({ outcome: "applied" });
  }, 40_000);

  it("D#587 bug 119: the same line in the supervisor's own directory is not the engine's and settles nothing", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    const decoy = path.join(r.dir, "engine-events.jsonl");
    writeFileSync(decoy, "", { mode: 0o600 });
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    expect(await r.ask({ op: "command", command: spawnCommand() })).toMatchObject({ ok: true });
    for (let seq = 0; seq < 14; seq++) {
      appendFileSync(decoy, startedLine(seq));
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect((await outcomes(r)).filter((o) => o.ack.outcome === "applied")).toEqual([]);
  }, 40_000);

  it("a forged signature, a tampered body, a stranger's key, an unsigned or expired command, another runner's or repository's, and a bridge kind are all command_unverified and reach nothing", async () => {
    const r = rig("ok", (rt) => rt, true, undefined, sessionExtra);
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.users().length === 1, "the first tick");
    const good = signedCommand({ kind: "start_day" }) as { command: Record<string, unknown>; key_id: string; signature: string };
    const forged = { ...good, signature: Buffer.alloc(64, 1).toString("base64url") };
    const tampered = { ...good, command: { ...good.command, kind: "request_spawn", args: { role: "executor", discussion: 1 } } };
    const unsigned = { command: good.command, key_id: good.key_id };
    const cases: Array<[string, unknown]> = [
      ["forged signature", forged],
      ["tampered body", tampered],
      ["another key", signedCommand({}, stranger.privateKey)],
      ["unsigned", unsigned],
      ["unknown key id", { ...good, key_id: "job-key-9" }],
      ["expired", signedCommand({ issued_at: new Date(Date.now() - 120_000).toISOString(), expires_at: new Date(Date.now() - 60_000).toISOString() })],
      ["another runner", signedCommand({ runner_id: randomUUID() })],
      ["another repository", signedCommand({ repo_gh_id: REPO + 1 })],
      ["a bridge kind", signedCommand({ kind: "bridge_enable", args: {} })],
      ["not an object", "start_day"],
    ];
    for (const [what, command] of cases) expect(await r.ask({ op: "command", command }), what).toEqual({ ok: false, code: "command_unverified" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.users()).toHaveLength(1);
    expect(await outcomes(r)).toEqual([]);
  });

  it("a session whose config names no pinned cloud (or no runner) verifies nothing, whatever is signed", async () => {
    const none = rig("ok", (rt) => rt, true, undefined, { keyrings: pinned, session: { runner_id: RUNNER, cloud_origin: "https://other.fictional.invalid" } });
    await none.ask({ op: "tick", kind: "loop" });
    expect(await none.ask({ op: "command", command: signedCommand() })).toEqual({ ok: false, code: "command_unverified" });
    const noRunner = rig("ok", (rt) => rt, true, undefined, { keyrings: pinned, session: { cloud_origin: ORIGIN } });
    await noRunner.ask({ op: "tick", kind: "loop" });
    expect(await noRunner.ask({ op: "command", command: signedCommand() })).toEqual({ ok: false, code: "command_unverified" });
    const plain = rig("ok");
    expect(await plain.ask({ op: "command", command: signedCommand() })).toEqual({ ok: false, code: "command_unverified" });
  });
});

describe("halt", () => {
  it("a channel stop with reason halted wipes the credential, ends the host with no survivor and says halted in the host's own event", async () => {
    const r = rig("ok");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host");
    const pid = r.starts()[0]?.pid as number;
    expect(await r.ask({ op: "stop", reason: "halted" })).toEqual({ ok: true, survivors: 0, token_wiped: true, pid: process.pid });
    await until(() => !alive(pid), "the host to be gone");
    await until(() => r.events().some((e) => e["kind"] === "host_stopped"), "host_stopped");
    expect(r.events().find((e) => e["kind"] === "host_stopped")).toMatchObject({ reason: "halted" });
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: false, code: "stopped" });
  });
});

describe("D#587 bug 23: the guest's host runs under the runner's permission settings too", () => {
  it("refuses to start, and starts nothing, when the guest's environment carries the subprocess scrub (the CLI would fall back to default mode)", async () => {
    const r = rig("ok", (rt) => ({ ...rt, env: { ...rt.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } }));
    expect(await r.ask({ op: "tick", kind: "loop" })).toEqual({ ok: false, code: "refused", reason: "permissions_unconfigured" });
    expect(r.starts()).toEqual([]);
  });
  it("hands the host the session's `team` subdirectory as its one added directory and denies the supervisor's own files in the session directory as well", async () => {
    const r = rig("ok");
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => r.starts().length === 1, "the host to start");
    const argv = r.starts()[0]?.argv ?? [];
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1] ?? "{}") as { permissions: { deny: string[] } };
    expect(argv.filter((a) => a === "--add-dir")).toHaveLength(1);
    for (const dir of [path.join(r.dir, "team"), r.dir]) expect(settings.permissions.deny).toContain(`Edit(/${dir}/${SPOOL_FILE})`);
  });
});

/** D#587 bug 98b: a session has the same two ways to an Inbox ask the machine engine host has: the engine's team-log poll, and the host's net for a question left in a reply. The process runner is a recorder here (the engine's real scripts are not run). */
describe("needs-boss asks in an engine session", () => {
  type Spec = { file: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number };
  const withRunner = (mode: string, session: Record<string, unknown> = {}) => {
    const specs: Spec[] = [];
    const r = rig(mode, (rt) => {
      writeFileSync(path.join(rt.env["PATH"] as string, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      return { ...rt, trust: scratchTrust(path.dirname(rt.env["PATH"] as string)), repoTokenFile: path.join(tempDir("fx-gs-ask-"), "repo-token"), repoTokenWaitMs: 0, runProcess: (spec: Spec) => (specs.push(spec), Promise.resolve(true)) };
    }, true, undefined, { session });
    mkdirSync(path.join(r.scratch, "checkout", ".autonomous-team"), { recursive: true });
    writeFileSync(path.join(r.scratch, "checkout", ".autonomous-team", "engine-install.json"), "{\"layout\":1}", { mode: 0o600 });
    mkdirSync(path.join(r.scratch, "checkout", "scripts"), { recursive: true });
    writeFileSync(path.join(r.scratch, "checkout", "scripts", "engine-team-log-poll.py"), "# stand-in\n");
    return { r, specs };
  };

  it("runs the engine's team-log poll in the session's checkout with the state directory and the gh shim's PATH", async () => {
    const { r, specs } = withRunner("ok");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => specs.some((s) => s.args[0]?.endsWith("engine-team-log-poll.py")), "the team-log poll");
    const poll = specs.find((s) => s.args[0]?.endsWith("engine-team-log-poll.py")) as Spec;
    expect(poll.file).toBe("python3");
    expect(poll.cwd).toBe(path.join(r.scratch, "checkout"));
    expect(poll.env["AUTONOMOUS_TEAM_STATE_DIR"]).toBe(path.join(r.dir, "team"));
    expect(poll.env["PATH"]?.split(":")[0]).toBe(path.join(r.dir, "gh-shim"));
    expect(poll.env["GH_TOKEN"]).toBeUndefined(); // the token is read by the shim at the call, never put in an environment
  });

  it("D#587 bug 118: the poll and the ask script get the repository name (AUTONOMOUS_TEAM_REPO, the runner's validated slug), because a layout 2 engine root holds no config.json; a bad or missing slug sets nothing", async () => {
    const { r, specs } = withRunner("ok", { repo_slug: "acme/widgets" });
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => specs.some((s) => s.args[0]?.endsWith("engine-team-log-poll.py")), "the team-log poll");
    expect((specs.find((s) => s.args[0]?.endsWith("engine-team-log-poll.py")) as Spec).env["AUTONOMOUS_TEAM_REPO"]).toBe("acme/widgets");
    for (const session of [{}, { repo_slug: "../evil" }, { repo_slug: "a/b/c" }, { repo_slug: 5 }]) {
      const bad = withRunner("ok", session);
      await bad.r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
      await bad.r.ask({ op: "tick", kind: "loop" });
      await until(() => bad.specs.some((s) => s.args[0]?.endsWith("engine-team-log-poll.py")), "the team-log poll");
      expect((bad.specs.find((s) => s.args[0]?.endsWith("engine-team-log-poll.py")) as Spec).env["AUTONOMOUS_TEAM_REPO"]).toBeUndefined();
    }
  });

  it("D#587 bug 118: a poll that fails logs how it ended and the redacted last of its error output; no token of the session appears", async () => {
    const REPO = "plainsentinelrepotoken0123456789"; // NO known prefix: only the session's own token list can remove it
    const specs: Spec[] = [];
    const r = rig("ok", (rt) => {
      writeFileSync(path.join(rt.env["PATH"] as string, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      type Reporting = Spec & { report?: (x: { code: number | null; timedOut: boolean; stderr: string }) => void };
      return {
        ...rt,
        trust: scratchTrust(path.dirname(rt.env["PATH"] as string)),
        repoTokenFile: path.join(tempDir("fx-gs-ask-"), "repo-token"),
        repoTokenWaitMs: 0,
        runProcess: (spec: Reporting) => (specs.push(spec), spec.report?.({ code: 1, timedOut: false, stderr: `boom ${REPO} and tok_plain_secret_77\nsecond line` }), Promise.resolve(false)),
      };
    });
    mkdirSync(path.join(r.scratch, "checkout", ".autonomous-team"), { recursive: true });
    writeFileSync(path.join(r.scratch, "checkout", ".autonomous-team", "engine-install.json"), "{\"layout\":1}", { mode: 0o600 });
    mkdirSync(path.join(r.scratch, "checkout", "scripts"), { recursive: true });
    writeFileSync(path.join(r.scratch, "checkout", "scripts", "engine-team-log-poll.py"), "# stand-in\n");
    await r.ask({ op: "token_put", name: "github", size: REPO.length }, tokenBody(REPO));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1").includes("team-log poll"), "the poll's failure line");
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).toContain("engine session team-log poll: the engine's team-log poll failed or timed out (it exited with code 1; its error output: boom [redacted] and tok_plain_secret_77 second line); it is tried again later");
    expect(log).not.toContain(REPO);
  });

  it("raises an ask through the engine's own script for a reply that holds a needs-boss question and posted none", async () => {
    const { r, specs } = withRunner("askreply");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => specs.some((s) => s.args[0] === "scripts/rotate-team-log.sh"), "the host's ask");
    const ask = specs.find((s) => s.args[0] === "scripts/rotate-team-log.sh") as Spec;
    expect(ask.file).toBe("bash");
    expect(ask.args[1]).toBe("comment");
    expect(ask.args[2]).toMatch(/needs-boss .*merge PR 5/);
    expect(ask.cwd).toBe(path.join(r.scratch, "checkout"));
  });

  it("puts the checkout's .venv/bin first on the PATH of the poll and the ask, and leaves the PATH alone with no venv or a link out of the checkout", async () => {
    const venvFirst = async (prepare: (checkout: string, outside: string) => void) => {
      const { r, specs } = withRunner("askreply");
      const checkout = path.join(r.scratch, "checkout");
      prepare(checkout, path.join(r.scratch, "outside"));
      await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
      await r.ask({ op: "tick", kind: "loop" });
      await until(() => specs.some((s) => s.args[0] === "scripts/rotate-team-log.sh") && specs.some((s) => s.args[0]?.endsWith("engine-team-log-poll.py")), "the poll and the ask");
      const poll = specs.find((s) => s.args[0]?.endsWith("engine-team-log-poll.py")) as Spec;
      const ask = specs.find((s) => s.args[0] === "scripts/rotate-team-log.sh") as Spec;
      expect(poll.env["PATH"]).toBe(ask.env["PATH"]);
      return { path: poll.env["PATH"] as string, shim: path.join(r.dir, "gh-shim"), checkout };
    };
    const withVenv = await venvFirst((checkout) => mkdirSync(path.join(checkout, ".venv", "bin"), { recursive: true }));
    expect(withVenv.path.split(":").slice(0, 2)).toEqual([path.join(withVenv.checkout, ".venv", "bin"), withVenv.shim]);
    const none = await venvFirst(() => undefined);
    expect(none.path.split(":")[0]).toBe(none.shim);
    expect(none.path).not.toContain(".venv");
    const linked = await venvFirst((checkout, outside) => {
      mkdirSync(path.join(outside, "bin"), { recursive: true });
      mkdirSync(path.join(checkout, ".venv"), { recursive: true });
      symlinkSync(path.join(outside, "bin"), path.join(checkout, ".venv", "bin"));
    });
    expect(linked.path).not.toContain(".venv");
  });

  it("guestTicks passes both routes to the ticker, and the session builds both", () => {
    const ticks = readFileSync(path.join(__dirname, "../../src/engineHost/guestTicks.ts"), "utf8");
    expect(ticks).toMatch(/createTicker\(\{[^\n]*teamLogPoller: deps\.teamLogPoller[^\n]*raiseHostAsk: deps\.raiseHostAsk/);
    const session = readFileSync(path.join(__dirname, "../../src/engineHost/guestSession.ts"), "utf8");
    expect(session).toMatch(/teamLogPoller: sessionPoller\(/);
    expect(session).toMatch(/createTeamLogPoller\(/);
    expect(session).toMatch(/raiseHostAsk: \(excerpt/);
  });
});

/** D#587 bug 113: before the host starts, the session gives its checkout `origin` (checkoutOrigin.ts), then fetches the history in the background. The process runner is a recorder here; the real scripts run in checkoutOrigin.test.ts and the real-sandbox test. */
describe("the checkout's origin in an engine session", () => {
  type Spec = { file: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number; report?: (x: { code: number | null; timedOut: boolean; stderr: string }) => void };
  // `repoTokenWaitMs: 0`: the history fetch does not wait for the repository token (the older tests' shape); a test of the wait passes its own
  const withOrigin = (session: Record<string, unknown>, answer: (spec: Spec) => boolean = () => true, tune: Partial<GuestRuntime> = {}) => {
    const specs: Spec[] = [];
    const r = rig("ok", (rt) => ({ ...rt, repoTokenFile: path.join(tempDir("fx-gs-origin-"), "repo-token"), repoTokenWaitMs: 0, runProcess: (spec: Spec) => (specs.push(spec), Promise.resolve(answer(spec))), ...tune }), true, undefined, { session });
    return { r, specs };
  };
  const origin = (specs: Spec[]) => specs.filter((s) => s.args[2] === "fx-origin");
  const fetches = (specs: Spec[]) => specs.filter((s) => s.args[2] === "fx-fetch");

  it("runs the origin script in the checkout with the URL built from the slug, before the host starts, then the history fetch", async () => {
    const { r, specs } = withOrigin({ repo_slug: "acme/widgets" });
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => fetches(specs).length > 0, "the history fetch");
    expect(origin(specs)).toHaveLength(1);
    const o = origin(specs)[0] as Spec;
    expect(o.file).toBe("sh");
    expect(o.args[3]).toBe("https://github.com/acme/widgets.git");
    expect(o.cwd).toBe(path.join(r.scratch, "checkout"));
    expect(o.env["FX_ENGINE_REPO_TOKEN_FILE"]).toBeDefined(); // the helper reads the file named here, at each call
    expect(JSON.stringify(specs)).not.toContain(TOKEN);
    expect(specs.indexOf(o)).toBeLessThan(specs.indexOf(fetches(specs)[0] as Spec));
    await until(() => r.starts().length > 0, "the host start");
  });

  it("D#587 bug 118: the history fetch waits for the repository token (the runner's first token_put comes after the start) and runs only once the file holds one", async () => {
    const { r, specs } = withOrigin({ repo_slug: "acme/widgets" }, () => true, { repoTokenWaitMs: 30_000 });
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => origin(specs).length > 0, "the origin script");
    await new Promise((resolve) => setTimeout(resolve, 1500)); // longer than the fetch's own look-again interval
    expect(fetches(specs)).toEqual([]); // no token yet: the credential helper would have found an empty file
    const repoToken = "ghs_sentinel_repo_token_0123456789";
    await r.ask({ op: "token_put", name: "github", size: repoToken.length }, tokenBody(repoToken));
    await until(() => fetches(specs).length > 0, "the history fetch after the token", 5000);
    await until(() => r.starts().length > 0, "the host start"); // the wait never held the host's start back
  });

  it("D#587 bug 118: a history fetch that fails says how it ended and the redacted last of the tool's error output, then is tried again, three times in all", async () => {
    const { r, specs } = withOrigin(
      { repo_slug: "acme/widgets" },
      (spec) => {
        if (spec.args[2] === "fx-fetch") spec.report?.({ code: 128, timedOut: false, stderr: "fatal: could not read Password for 'https://x-access-token:ghs_sentinel_repo_token_0123456789@github.com' with plainfetchsentineltoken98765\nsecond" });
        return spec.args[2] !== "fx-fetch";
      },
      { historyRetryMs: 20 },
    );
    const plain = "plainfetchsentineltoken98765"; // no known prefix
    await r.ask({ op: "token_put", name: "github", size: plain.length }, tokenBody(plain));
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    await r.ask({ op: "tick", kind: "loop" });
    await until(() => fetches(specs).length === 3, "three fetch tries");
    await until(() => readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1").includes("attempt 3 of 3"), "the last failure line");
    const log = readFileSync(path.join(r.dir, HOST_LOG_FILE), "latin1");
    expect(log).toContain("engine session origin: history fetch failed (it exited with code 128; its error output: fatal: could not read Password for 'https://[redacted]@github.com' with [redacted] second); attempt 1 of 3");
    expect(log).not.toContain("ghs_sentinel_repo");
    expect(log).not.toContain("plainfetchsentineltoken");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetches(specs)).toHaveLength(3);
  });

  it("a slug that is not a plain owner/name (or none) sets no origin and still starts the host", async () => {
    for (const session of [{}, { repo_slug: "../evil" }, { repo_slug: "a/b/c" }, { repo_slug: 5 }]) {
      const { r, specs } = withOrigin(session);
      await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
      expect((await r.ask({ op: "tick", kind: "loop" })).ok).toBe(true);
      expect(origin(specs)).toEqual([]);
      expect(fetches(specs)).toEqual([]);
      await until(() => r.starts().length > 0, "the host start");
    }
  });

  it("an origin script that fails skips the fetch and does not stop the host from starting", async () => {
    const { r, specs } = withOrigin({ repo_slug: "acme/widgets" }, (spec) => spec.args[2] !== "fx-origin");
    await r.ask({ op: "token_put", name: "claude", size: TOKEN.length }, tokenBody());
    expect((await r.ask({ op: "tick", kind: "loop" })).ok).toBe(true);
    expect(origin(specs)).toHaveLength(1);
    expect(fetches(specs)).toEqual([]);
    await until(() => r.starts().length > 0, "the host start");
  });
});
