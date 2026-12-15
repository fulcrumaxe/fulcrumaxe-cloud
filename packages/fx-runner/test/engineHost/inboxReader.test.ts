/**
 * BUG-26: the host runs the engine's own inbox reader when a command waits in `engine-inbox/` and no turn is running. The stand-in reader here does what
 * `scripts/engine-inbox.py` does for the kinds the host applies: it hard-links the file into `engine-host-inbox/` and unlinks the original (`hand_to_host`), and for
 * `set_dial` and `answer_ask` it applies the command itself and writes the outcome file and moves the command to `done/`. The host never reads `engine-inbox/` itself.
 */
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOST_INBOX_DIR, openHostInbox } from "../../src/engineHost/hostInbox.js";
import { createInboxReader, READER_TIMEOUT_MS, type ProcessSpec, type InboxReader } from "../../src/engineHost/inboxReader.js";
import { createTicker, READER_RETRY_MS, type TickEvent, type Ticker } from "../../src/engineHost/ticks.js";

const uid = process.getuid?.() ?? -1;
const REPO = 4242;
const RUNNER = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
const ISSUER = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
const MIN = 60_000;
const START = Date.parse("2026-12-08T12:00:00.000Z");
let n = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
let seq = 0;

interface World {
  dir: string;
  state: string;
  sent: string[];
  events: TickEvent[];
  t: { now: number };
  readerRuns: number;
  /** What the stand-in reader does when it runs; set per test. */
  readerMode: "engine" | "fail" | "pause" | "locked";
  release: (() => void) | undefined;
  ticker: Ticker;
}
let w: World;
const engineInbox = (): string => path.join(w.state, "engine-inbox");
const doneDir = (): string => path.join(w.state, "engine-inbox", "done");
const jsonIn = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith(".json"));

/** A command as the bridge leaves it. */
function put(kind: string, args: Record<string, unknown> = {}): string {
  const command_seq = ++seq;
  const command_id = uuid();
  const body = { v: 1, purpose: "engine_command_v1", command_id, command_seq, runner_id: RUNNER, repo_gh_id: REPO, issued_by: ISSUER, issued_at: new Date(w.t.now - 1000).toISOString(), expires_at: new Date(w.t.now + 5 * MIN).toISOString(), halt_epoch: 0, kind, args };
  const name = `${command_seq}-${command_id}`;
  writeFileSync(path.join(engineInbox(), `${name}.json`), JSON.stringify(body), { mode: 0o600 });
  return name;
}

/** The engine's reader, as far as the host can see it. */
function runStandIn(): void {
  for (const file of jsonIn(engineInbox())) {
    const body = JSON.parse(readFileSync(path.join(engineInbox(), file), "utf8")) as { kind: string };
    if (body.kind === "set_dial" || body.kind === "answer_ask") {
      // applied (or refused) by the reader itself: its outcome, and the command moves to done/
      writeFileSync(path.join(doneDir(), file.replace(/\.json$/, ".outcome.json")), JSON.stringify({ outcome: "refused", refusal: "operate_off" }), { mode: 0o600 });
      renameSync(path.join(engineInbox(), file), path.join(doneDir(), file));
    } else {
      linkSync(path.join(engineInbox(), file), path.join(w.state, HOST_INBOX_DIR, file)); // hand_to_host: link, then unlink
      unlinkSync(path.join(engineInbox(), file));
    }
  }
}

function setup(): World {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fx-b26x-"));
  const state = path.join(dir, "state");
  mkdirSync(path.join(state, "engine-inbox", "done"), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(state, HOST_INBOX_DIR), { mode: 0o700 });
  const world = { dir, state, sent: [], events: [], t: { now: START }, readerRuns: 0, readerMode: "engine", release: undefined } as unknown as World;
  const reader: InboxReader = {
    pending: () => createInboxReader({ stateDir: state, checkout: dir, uid, env: {}, runProcess: async () => true }).pending(),
    run: async () => {
      world.readerRuns++;
      if (world.readerMode === "fail") return false;
      if (world.readerMode === "locked") return true; // another reader run holds engine-inbox.lock past the wait: exit 0, nothing touched
      if (world.readerMode === "pause") await new Promise<void>((resolve) => (world.release = resolve));
      runStandIn();
      return true;
    },
  };
  world.ticker = createTicker({
    send: (text) => (world.sent.push(text), true),
    touch: () => true,
    emit: (e) => world.events.push(e),
    now: () => world.t.now,
    after: () => () => undefined,
    settings: () => ({}),
    localClock: () => ({ date: "2026-12-08", hhmm: "10:00" }),
    credentialMode: () => "subscription",
    repoGhId: REPO,
    gate: () => undefined,
    inbox: openHostInbox(state, uid),
    reader,
  });
  return world;
}

const outcome = (name: string): unknown => {
  const file = path.join(doneDir(), `${name}.outcome.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
};
const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

beforeEach(() => {
  seq = 0;
  w = setup();
});
afterEach(() => {
  w.ticker.close();
  rmSync(w.dir, { recursive: true, force: true });
});

describe("the host runs the engine's reader for a command waiting in engine-inbox", () => {
  it("a pending start_day with no turn running: the reader runs once, the host claims what it handed over, sends it and acks applied exactly once", async () => {
    const name = put("start_day");
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    expect(w.sent).toHaveLength(1);
    expect(jsonIn(engineInbox())).toEqual([]);
    expect(outcome(name)).toBeUndefined();
    w.ticker.onTurn({ ok: true });
    expect(outcome(name)).toEqual({ outcome: "applied" });
    w.t.now += READER_RETRY_MS + 1;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1); // nothing pending: not run again
    expect(w.sent).toHaveLength(1);
    expect(readdirSync(doneDir()).filter((f) => f.endsWith(".outcome.json"))).toEqual([`${name}.outcome.json`]);
  });

  it("set_dial and answer_ask are applied by the reader and never claimed or sent by the host", async () => {
    const dial = put("set_dial", { dial_class: "x", level: 1, ttl: "none" });
    const ask = put("answer_ask", { ask_id: "0123456789abcdef", choice: "decline" });
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    expect(w.sent).toEqual([]);
    expect(outcome(dial)).toEqual({ outcome: "refused", refusal: "operate_off" });
    expect(outcome(ask)).toEqual({ outcome: "refused", refusal: "operate_off" });
    expect(existsSync(path.join(w.state, HOST_INBOX_DIR, "claimed", `${dial}.json`))).toBe(false);
    expect(existsSync(path.join(w.state, HOST_INBOX_DIR, "claimed", `${ask}.json`))).toBe(false);
  });

  it("the host never reads engine-inbox itself: a start_day the reader does not take stays there, unclaimed and unanswered", async () => {
    w.readerMode = "fail";
    const name = put("start_day");
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    expect(w.sent).toEqual([]);
    expect(jsonIn(engineInbox())).toEqual([`${name}.json`]);
    expect(outcome(name)).toBeUndefined();
    expect(readdirSync(path.join(w.state, HOST_INBOX_DIR, "claimed"))).toEqual([]);
  });

  it("lock busy: the reader exits 0 having touched nothing, so nothing is claimed or sent, and the next run after the retry wait hands the command over", async () => {
    w.readerMode = "locked";
    const name = put("start_day");
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    expect(w.sent).toEqual([]);
    expect(jsonIn(engineInbox())).toEqual([`${name}.json`]);
    expect(outcome(name)).toBeUndefined();
    expect(readdirSync(path.join(w.state, HOST_INBOX_DIR, "claimed"))).toEqual([]);
    w.t.now += 5_000;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1); // not started again before the retry wait
    w.readerMode = "engine";
    w.t.now += READER_RETRY_MS;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(2);
    expect(w.sent).toHaveLength(1);
    expect(jsonIn(engineInbox())).toEqual([]);
    w.ticker.onTurn({ ok: true });
    expect(outcome(name)).toEqual({ outcome: "applied" });
  });

  it("a reader that fails is not started again before the retry wait, then is", async () => {
    w.readerMode = "fail";
    put("start_day");
    w.ticker.poll();
    await settle();
    w.t.now += 5_000;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    w.readerMode = "engine";
    w.t.now += READER_RETRY_MS;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(2);
    expect(w.sent).toHaveLength(1);
  });

  it("no reader runs while a turn is in flight, and none after the turn ends until a command is pending", async () => {
    put("start_day");
    w.ticker.poll(); // reader runs, hands start_day over, the host sends it: a turn is in flight
    await settle();
    expect(w.readerRuns).toBe(1);
    expect(w.sent).toHaveLength(1);
    const second = put("start_day");
    w.t.now += READER_RETRY_MS + 1;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1); // the turn's own tick runs the reader; the host does not
    expect(jsonIn(engineInbox())).toEqual([`${second}.json`]);
    w.ticker.onTurn({ ok: true });
    w.t.now += 1;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(2);
  });

  it("no turn is sent while the reader runs, and the host sends after it ends", async () => {
    w.readerMode = "pause";
    put("start_day");
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(1);
    w.ticker.onCompaction(); // a re-orient tick is queued while the reader runs
    expect(w.sent).toEqual([]);
    w.ticker.poll();
    expect(w.sent).toEqual([]);
    w.release?.();
    await settle();
    expect(w.sent.length).toBeGreaterThan(0);
  });

  it("a replayed command is not applied twice: the reader hands it over again and the claimed copy wins", async () => {
    const name = put("start_day");
    w.ticker.poll();
    await settle();
    w.ticker.onTurn({ ok: true });
    expect(outcome(name)).toEqual({ outcome: "applied" });
    const sent = w.sent.length;
    writeFileSync(path.join(engineInbox(), `${name}.json`), "{}", { mode: 0o600 });
    w.t.now += READER_RETRY_MS + 1;
    w.ticker.poll();
    await settle();
    expect(w.readerRuns).toBe(2);
    expect(w.sent).toHaveLength(sent);
    expect(readdirSync(doneDir()).filter((f) => f.endsWith(".outcome.json"))).toEqual([`${name}.outcome.json`]);
    expect(outcome(name)).toEqual({ outcome: "applied" });
  });
});

describe("createInboxReader", () => {
  const dirs: string[] = [];
  const make = (extra: Partial<Parameters<typeof createInboxReader>[0]> = {}): { reader: InboxReader; state: string; specs: ProcessSpec[]; lines: string[] } => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-b26x-r-"));
    dirs.push(dir);
    const state = path.join(dir, "state");
    mkdirSync(path.join(state, "engine-inbox"), { recursive: true, mode: 0o700 });
    const specs: ProcessSpec[] = [];
    const lines: string[] = [];
    const reader = createInboxReader({ stateDir: state, checkout: "/work/engine", uid, env: { PATH: "/bin", HOME: "/h" }, runProcess: async (s) => (specs.push(s), true), scriptExists: (f) => f === "/work/engine/scripts/engine-inbox.py", layout: () => 1, scriptHasLock: () => true, log: (l) => lines.push(l), ...extra });
    return { reader, state, specs, lines };
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("runs `python3 <checkout>/scripts/engine-inbox.py run` with the host's environment, the state directory and the lock wait plus the loop tick's 60 s limit", async () => {
    const { reader, state, specs } = make();
    expect(await reader.run()).toBe(true);
    expect(specs).toEqual([{ file: "python3", args: ["/work/engine/scripts/engine-inbox.py", "run"], cwd: "/work/engine", env: { PATH: "/bin", HOME: "/h", AUTONOMOUS_TEAM_STATE_DIR: state }, timeoutMs: READER_TIMEOUT_MS }]);
    expect(READER_TIMEOUT_MS).toBe(105_000); // the engine's 45 s lock wait plus the loop tick's 60 s pass
  });
  // D#587 bug 116: a cloud-installed engine (layout 2) keeps the reader under .fulcrumaxe/engine/scripts; there is no <checkout>/scripts.
  it("layout 2: runs the reader from <checkout>/.fulcrumaxe/engine/scripts, reading the lock marker from there too", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-b116-r-"));
    dirs.push(dir);
    mkdirSync(path.join(dir, ".fulcrumaxe", "engine", "scripts"), { recursive: true });
    const script = path.join(dir, ".fulcrumaxe", "engine", "scripts", "engine-inbox.py");
    writeFileSync(script, "LOCK = 'engine-inbox.lock'\n");
    const specs: ProcessSpec[] = [];
    const lines: string[] = [];
    mkdirSync(path.join(dir, ".autonomous-team"));
    writeFileSync(path.join(dir, ".autonomous-team", "engine-install.json"), '{"layout":2}', { mode: 0o600 });
    const reader = createInboxReader({ stateDir: dir, checkout: dir, uid, env: {}, runProcess: async (s) => (specs.push(s), true), log: (l) => lines.push(l) });
    expect(await reader.run()).toBe(true);
    expect(specs[0]?.args).toEqual([script, "run"]);
    expect(lines).toEqual([]); // found, with its lock: nothing to say
  });
  it("an engine reader without the lock is logged once, in fixed words, and is still run", async () => {
    const { reader, specs, lines } = make({ scriptHasLock: () => false });
    expect(await reader.run()).toBe(true);
    expect(await reader.run()).toBe(true);
    expect(specs).toHaveLength(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no lock");
    const locked = make();
    await locked.reader.run();
    expect(locked.lines).toEqual([]);
  });
  it("the default lock check reads the script text for the lock file's name", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "fx-b26x-s-"));
    dirs.push(dir);
    mkdirSync(path.join(dir, "scripts"));
    mkdirSync(path.join(dir, ".autonomous-team"));
    writeFileSync(path.join(dir, ".autonomous-team", "engine-install.json"), '{"layout":1}', { mode: 0o600 });
    const script = path.join(dir, "scripts", "engine-inbox.py");
    const run = async (text: string): Promise<string[]> => {
      writeFileSync(script, text);
      const lines: string[] = [];
      await createInboxReader({ stateDir: dir, checkout: dir, uid, env: {}, runProcess: async () => true, log: (l) => lines.push(l) }).run();
      return lines;
    };
    expect(await run("LOCK = 'engine-inbox.lock'\n")).toEqual([]);
    expect(await run("print('old')\n")).toHaveLength(1);
  });
  it("a missing script, a failing or throwing run and a timeout apply nothing: false, one fixed line, no error out", async () => {
    const missing = make({ scriptExists: () => false });
    expect(await missing.reader.run()).toBe(false);
    expect(missing.specs).toEqual([]);
    expect(missing.lines).toHaveLength(1);
    expect(missing.lines[0]).toContain("recorded engine layout uses");
    expect(missing.lines[0]).not.toContain(" or scripts;");
    const failing = make({ runProcess: async () => false });
    expect(await failing.reader.run()).toBe(false);
    const throwing = make({ runProcess: async () => { throw new Error("/secret/path"); } });
    expect(await throwing.reader.run()).toBe(false);
    expect(throwing.lines.join()).not.toContain("secret");
    const noCheckout = make({ checkout: "" });
    expect(await noCheckout.reader.run()).toBe(false);
  });
  it("pending is true only for a command file in a safe engine-inbox", () => {
    const { reader, state } = make();
    expect(reader.pending()).toBe(false);
    writeFileSync(path.join(state, "engine-inbox", "notes.txt"), "x");
    mkdirSync(path.join(state, "engine-inbox", "done"));
    expect(reader.pending()).toBe(false);
    writeFileSync(path.join(state, "engine-inbox", "7-00000000-0000-4000-8000-0000000000a1.json"), "{}", { mode: 0o600 });
    expect(reader.pending()).toBe(true);
  });
  it("pending is false for a missing, linked or open-to-others engine-inbox", () => {
    const { reader, state } = make();
    writeFileSync(path.join(state, "engine-inbox", "7-00000000-0000-4000-8000-0000000000a1.json"), "{}", { mode: 0o600 });
    rmSync(path.join(state, "engine-inbox"), { recursive: true });
    expect(reader.pending()).toBe(false);
    mkdirSync(path.join(state, "elsewhere"), { mode: 0o700 });
    writeFileSync(path.join(state, "elsewhere", "7-00000000-0000-4000-8000-0000000000a1.json"), "{}", { mode: 0o600 });
    symlinkSync(path.join(state, "elsewhere"), path.join(state, "engine-inbox"));
    expect(reader.pending()).toBe(false);
    rmSync(path.join(state, "engine-inbox"));
    mkdirSync(path.join(state, "engine-inbox"), { mode: 0o755 });
    writeFileSync(path.join(state, "engine-inbox", "7-00000000-0000-4000-8000-0000000000a1.json"), "{}", { mode: 0o600 });
    expect(statSync(path.join(state, "engine-inbox")).mode & 0o077).not.toBe(0);
    expect(reader.pending()).toBe(false);
  });
});
