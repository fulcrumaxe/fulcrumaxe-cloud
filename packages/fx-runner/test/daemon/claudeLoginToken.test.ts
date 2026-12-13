import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MachineLoginReport } from "@fulcrumaxe/runner-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeLoginRunner, loginArgsFor, WIDE_TERMINAL_STTY, type ClaudeLoginHost, type LoginChild, type LoginSpawnSpec, type TokenStore } from "../../src/daemon/claudeLogin.js";
import { VM_TOKEN_DIR, VM_TOKEN_FILE, clearVmToken, readVmToken, vmTokenLine, vmTokenStatus, writeVmToken } from "../../src/credentials/vmToken.js";
import { acceptAllTrust } from "../helpers/userTrust.js";

/**
 * Bug 93: the app's Claude sign-in on a machine whose model credential is the stored relay token runs the CLI's token command and stores what it prints through the real `writeVmToken` (the real file, its real
 * modes). The CLI itself is a fake: what is recorded for 2.1.339 is only `setup-token --help` (test/fixtures); the interactive transcript is not. So the link line below is the shape the recorded `auth login`
 * printed (the same link rules apply to both), the code prompt is the one the relay already answers, and the token line is a synthetic token-shaped value on a line of its own. See the PR's "Not run for real".
 */
const LINK = "https://claude.com/cai/oauth/authorize?code=REDACTED&client_id=REDACTED&response_type=REDACTED&redirect_uri=REDACTED&scope=REDACTED&code_challenge=REDACTED&code_challenge_method=REDACTED&state=REDACTED";
const REQ = "33333333-3333-4333-8333-333333333333";
const CODE = "SENTINEL-code-4d2b-do-not-leak";
// Assembled from fragments so no token-shaped literal sits in the source.
const TOKEN = ["sk-ant-", "oat01-", "SETUPTOKENFAKE0123456789abcdef"].join("");

class FakeCli implements LoginChild {
  written: string[] = [];
  killed = 0;
  private out: Array<(t: string) => void> = [];
  private exit: Array<(c: number | null) => void> = [];
  constructor(readonly spec: LoginSpawnSpec) {}
  write(text: string): void {
    this.written.push(text);
  }
  onOutput(cb: (t: string) => void): void {
    this.out.push(cb);
  }
  onExit(cb: (c: number | null) => void): void {
    this.exit.push(cb);
  }
  kill(): void {
    this.killed++;
  }
  print(text: string): void {
    for (const cb of this.out) cb(text);
  }
  end(code: number | null): void {
    for (const cb of this.exit) cb(code);
  }
}

let dir: string;
let children: FakeCli[];
let reports: Array<{ id: string; report: MachineLoginReport }>;
let logLines: string[];
let timers: Array<{ ms: number; fn: () => void; live: boolean }>;
/** Fires the live timers set for `ms`. */
const fire = (ms: number): void => {
  for (const t of [...timers]) if (t.live && t.ms === ms) {
    t.live = false;
    t.fn();
  }
};
/** The machine's own model credential is the stored token (the microVM engine): a host sign-in there also produces the token. */
let tokenMachine: boolean;
const UID = process.getuid!();

const host = (): ClaudeLoginHost => ({
  locateClaude: () => "/opt/claude/bin/claude",
  trust: acceptAllTrust(),
  env: () => ({ HOME: "/home/fx", PATH: "/usr/bin", TERM: "xterm" }),
  trustedStart: (_c, needsScript) => ({ ok: true, script: needsScript ? "/usr/bin/script" : undefined, frontDirs: [] }),
  launch: (spec) => {
    const c = new FakeCli(spec);
    children.push(c);
    return c;
  },
});

const realStore = (): TokenStore => ({ active: () => tokenMachine, write: (t) => writeVmToken(dir, UID, t), clear: () => clearVmToken(dir, UID) });

function make(tokens: TokenStore | "none" = realStore()) {
  return createClaudeLoginRunner({
    host: host(),
    platform: "linux",
    stateDir: dir,
    uid: UID,
    managed: () => true,
    log: (l) => logLines.push(l),
    after: (ms, fn) => {
      const t = { ms, fn, live: true };
      timers.push(t);
      return () => void (t.live = false);
    },
    cloud: {
      report: async (id, report) => {
        reports.push({ id, report });
        return { kind: "recorded" };
      },
      takeCode: async () => ({ kind: "code", code: CODE }),
    },
    ...(tokens === "none" ? {} : { tokens }),
  });
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const stored = (): string => {
  const b = readVmToken(dir, UID, () => undefined);
  try {
    return b.toString("utf8");
  } finally {
    b.fill(0);
  }
};
async function toCode(runner = make(), purpose: "engine_token" | undefined = "engine_token") {
  const started = runner.start(REQ, purpose);
  await settle();
  children[0]!.print(`Opening browser to sign in…\r\nVisit: ${LINK}\r\nPaste code here if prompted > `);
  expect(await started).toEqual({ ok: true });
  expect(await runner.code(REQ)).toEqual({ ok: true });
  return runner;
}
const statSyncOrNull = (f: string): ReturnType<typeof statSync> | null => statSync(f, { throwIfNoEntry: false }) ?? null;
const allFiles = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fx-claude-token-"));
  chmodSync(dir, 0o700);
  children = [];
  reports = [];
  logLines = [];
  timers = [];
  tokenMachine = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("which sign-in runs the token command", () => {
  it("an engine_token request does, on a machine whose credential is the host login (the standard tier)", async () => {
    tokenMachine = false;
    await toCode(make(), "engine_token");
    expect(children[0]!.spec.args[3]).toBe("stty cols 1000 rows 50; '/opt/claude/bin/claude' setup-token");
  });
  it("a host request on a machine whose credential IS the stored token (microVM) does too: a plain sign-in there would produce nothing the machine uses", async () => {
    tokenMachine = true;
    await toCode(make(), undefined);
    expect(children[0]!.spec.args[3]).toBe("stty cols 1000 rows 50; '/opt/claude/bin/claude' setup-token");
  });
  it("a host request on a standard machine runs the CLI's own sign-in, exactly as before", async () => {
    tokenMachine = false;
    void make().start(REQ);
    await settle();
    expect(children[0]!.spec.args[3]).toBe("'/opt/claude/bin/claude' auth login --claudeai");
  });
  it("an engine_token request with no token store wired is refused unsupported and reported token_unavailable; nothing starts", async () => {
    const out = await make("none").start(REQ, "engine_token");
    expect(out).toEqual({ ok: false, refusal: "unsupported" });
    expect(reports).toEqual([{ id: REQ, report: { state: "failed", failure_code: "token_unavailable" } }]);
    expect(children).toHaveLength(0);
  });
  it("the token command is started with a very wide terminal: the pty is widened by stty INSIDE the script command before the CLI (the width the CLI reads), and the environment asks for it too; the host sign-in is untouched", async () => {
    await toCode();
    const command = children[0]!.spec.args[3]!;
    expect(command.startsWith(`${WIDE_TERMINAL_STTY} `)).toBe(true);
    expect(command.indexOf("stty cols 1000 rows 50;")).toBeLessThan(command.indexOf("setup-token"));
    expect(children[0]!.spec.env["COLUMNS"]).toBe("1000");
    expect(children[0]!.spec.env["LINES"]).toBe("50");
    children.length = 0;
    void make().start("44444444-4444-4444-8444-444444444444");
    await settle();
    expect(children[0]!.spec.env["COLUMNS"]).toBeUndefined();
    expect(children[0]!.spec.args[3]).not.toContain("stty");
  });
});

describe("a token that may have been wrapped is never stored", () => {
  it("a token hard-wrapped at 80 columns (80 + the rest on the next line): token_format, nothing stored", async () => {
    await toCode();
    const wrapped = `${TOKEN.slice(0, 20)}${"A".repeat(60)}`;
    expect(wrapped).toHaveLength(80);
    children[0]!.print(`${CODE}\r\n${wrapped}\r\n${"B".repeat(28)}\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });
  it("a wrap that arrives in a later chunk is caught too", async () => {
    await toCode();
    children[0]!.print(`${TOKEN}\r\n`);
    children[0]!.print("CONTINUATIONOFTHETOKEN\r\n");
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
  });
  it("a line holding the token prefix twice (two tokens run together, or a token and its wrapped copy) is token_format, nothing stored", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}${TOKEN}\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });
  it("a second line that carries the prefix after the token line is refused too", async () => {
    await toCode();
    children[0]!.print(`${TOKEN}\r\n\r\n${TOKEN}\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });
  it("a token followed by a blank line and then a bare word is not a wrap", async () => {
    await toCode();
    children[0]!.print(`${TOKEN}\r\n\r\nDone\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
  });
});

describe("the code's Enter and a CLI that lingers after the token", () => {
  const afterToken = async (): Promise<ReturnType<typeof make>> => {
    const runner = await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}\r\n`);
    return runner;
  };
  it("the code is written alone and its Enter is a separate write 300 ms later", async () => {
    await toCode();
    expect(children[0]!.written).toEqual([CODE]);
    fire(300);
    expect(children[0]!.written).toEqual([CODE, "\r"]);
  });
  it("a finished sign-in sends no late Enter", async () => {
    await toCode();
    children[0]!.end(1);
    await settle();
    fire(300);
    expect(children[0]!.written).toEqual([CODE]);
  });
  it("a token held and the CLI exiting by itself: stored, no extra Enter sent", async () => {
    await afterToken();
    children[0]!.print("Login successful.\r\n");
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
    fire(20_000);
    expect(children[0]!.written).toEqual([CODE]);
  });
  it("a token held and the CLI still running after 20 s: one Enter; it then exits and the token is stored", async () => {
    await afterToken();
    fire(20_000);
    expect(children[0]!.written).toEqual([CODE, "\r"]);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
  });
  it("still running 20 s after that, with the success phrase seen: the CLI is ended and the token stored", async () => {
    await afterToken();
    children[0]!.print("Login successful.\r\n");
    fire(20_000);
    fire(20_000);
    await settle();
    expect(children[0]!.killed).toBe(1);
    expect(children[0]!.written.filter((w) => w === "\r")).toHaveLength(1);
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
  });
  it("still running with NO success phrase: no_exit, nothing stored, the CLI ended", async () => {
    await afterToken();
    fire(20_000);
    fire(20_000);
    await settle();
    expect(children[0]!.killed).toBe(1);
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_exit" });
    expect(statSyncOrNull(path.join(dir, VM_TOKEN_DIR, VM_TOKEN_FILE))).toBeNull();
  });
  it("still running with the success phrase but an ambiguous token (a wrapped second line): no_exit, nothing stored", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}\r\n${"B".repeat(28)}\r\nLogin successful.\r\n`);
    fire(20_000);
    fire(20_000);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_exit" });
    expect(statSyncOrNull(path.join(dir, VM_TOKEN_DIR, VM_TOKEN_FILE))).toBeNull();
  });
  it("the forced end flushes the unfinished last line: a token with no final newline and the success phrase is stored", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\nLogin successful.\r\n${TOKEN}`);
    fire(20_000);
    fire(20_000);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
  });
  it("the forced end flushes the unfinished last line: an unfinished continuation after the token makes it ambiguous, so no_exit and nothing stored", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\nLogin successful.\r\n${TOKEN}\r\n${"B".repeat(28)}`);
    fire(20_000);
    fire(20_000);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_exit" });
    expect(statSyncOrNull(path.join(dir, VM_TOKEN_DIR, VM_TOKEN_FILE))).toBeNull();
  });
  it("no token printed: no grace timer starts, so a silent CLI is left to the ten-minute limit", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\nWorking...\r\n`);
    expect(timers.filter((t) => t.live && t.ms === 20_000)).toHaveLength(0);
  });
  it("an invalid code is refused at once as invalid_code, and the lingering watch never starts", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\nInvalid code. Please make sure the full code was copied.\r\n`);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "invalid_code" });
    expect(timers.filter((t) => t.live && t.ms === 20_000)).toHaveLength(0);
    expect(statSyncOrNull(path.join(dir, VM_TOKEN_DIR, VM_TOKEN_FILE))).toBeNull();
  });
  it("neither the token nor the code reaches a report or the journal on the linger paths", async () => {
    await afterToken();
    children[0]!.print("Login successful.\r\n");
    fire(20_000);
    fire(20_000);
    await settle();
    const everything = JSON.stringify({ reports, logLines });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(CODE);
  });
});

describe("the token flow on a machine whose credential is the stored token", () => {
  it("runs the token command (one bare argument, behind script, by absolute path) and relays its link", async () => {
    await toCode();
    expect(children[0]!.spec.file).toBe("/usr/bin/script");
    expect(children[0]!.spec.args).toEqual(["-q", "-e", "-c", "stty cols 1000 rows 50; '/opt/claude/bin/claude' setup-token", "/dev/null"]);
    expect(reports).toEqual([{ id: REQ, report: { state: "awaiting_code", auth_url: LINK } }]);
    expect(children[0]!.written).toEqual([CODE]);
  });

  it("stores the printed token through the real writer (0600 file, 0700 directory), reports done, and the doctor's engine-session condition is met", async () => {
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
    const runner = await toCode();
    // A pty echoes the code; then the CLI prints the token on a line of its own, with escapes around it.
    children[0]!.print(`${CODE}\r\n\x1b[32m✓ Long-lived token created\x1b[0m\r\n`);
    children[0]!.print(`\x1b[1m${TOKEN.slice(0, 20)}`);
    children[0]!.print(`${TOKEN.slice(20)}\x1b[0m\r\nStore it somewhere safe.\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.map((r) => r.report)).toEqual([{ state: "awaiting_code", auth_url: LINK }, { state: "done" }]);
    expect(stored()).toBe(TOKEN);
    expect(lstatSync(path.join(dir, VM_TOKEN_DIR, VM_TOKEN_FILE)).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(dir, VM_TOKEN_DIR)).mode & 0o777).toBe(0o700);
    const status = vmTokenStatus(dir, UID);
    expect(status.state).toBe("present");
    expect(vmTokenLine(status, false).level).toBe("PASS");
    await runner.idle();
  });

  it("a token printed without a final newline before the CLI exits is still taken", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(stored()).toBe(TOKEN);
  });

  it("the token is in no report, journal line, launch spec or file but the one credential file", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}\r\n`);
    children[0]!.end(0);
    await settle();
    const everything = JSON.stringify({ reports, logLines, specs: children.map((c) => c.spec) });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(CODE);
    // The code goes to the CLI's input and nowhere else; the token is never written to it.
    expect(children[0]!.written).toEqual([CODE]);
    for (const f of allFiles(dir)) {
      const text = readFileSync(f, "utf8");
      if (f.endsWith(path.join(VM_TOKEN_DIR, VM_TOKEN_FILE))) continue;
      expect(text, f).not.toContain(TOKEN);
      expect(text, f).not.toContain(CODE);
    }
  });

  it("exit 0 with no token line: no_token, nothing stored", async () => {
    await toCode();
    children[0]!.print(`${CODE}\r\nDone.\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_token" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });

  it("a token line of the wrong shape (too short) is token_format, nothing stored", async () => {
    await toCode();
    children[0]!.print("sk-ant-oat01-short\r\n");
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });

  it("a token that is mentioned inside a longer sentence is not taken", async () => {
    await toCode();
    children[0]!.print(`Your token is ${TOKEN} keep it\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_token" });
  });

  it("a credential file that cannot be written: token_unsaved, and the error's words are not in the journal", async () => {
    await toCode(make({ active: () => true, write: () => { throw new Error("EACCES /secret/path"); }, clear: () => false }));
    children[0]!.print(`${TOKEN}\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_unsaved" });
    expect(JSON.stringify(logLines)).not.toMatch(/EACCES|secret/);
  });

  it("a failing exit after the code: login_failed, and a token line printed before it is not stored", async () => {
    await toCode();
    children[0]!.print(`${TOKEN}\r\n`);
    children[0]!.end(1);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "login_failed" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });

  it("the CLI refusing the code ends the sign-in invalid_code", async () => {
    await toCode();
    children[0]!.print("Invalid code. Please try again.\r\n");
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "invalid_code" });
  });

  it("a second sign-in replaces the stored token", async () => {
    writeVmToken(dir, UID, ["sk-ant-", "oat01-", "OLDTOKENFAKE0123456789abcdefgh"].join(""));
    await toCode();
    children[0]!.print(`${TOKEN}\r\n`);
    children[0]!.end(0);
    await settle();
    expect(stored()).toBe(TOKEN);
  });
});

describe("an ended sign-in holds nothing of what the CLI printed", () => {
  it("measures nothing before any sign-in has ended", () => {
    expect(make().endedHeld!()).toBeUndefined();
  });
  it("a failing exit after the code, with the token line, an unfinished line and output all held: the token, the line buffer, the tail and the pending line are all emptied", async () => {
    const runner = await toCode();
    children[0]!.print(`${CODE}\r\n${TOKEN}\r\nan unfinished line with no newline`);
    expect(runner.endedHeld!()).toBeUndefined(); // still running
    children[0]!.end(1);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "login_failed" });
    expect(runner.endedHeld!()).toEqual({ token: 0, lineBuf: 0, tail: 0, pending: 0 });
  });
  it("a sign-in that ends before its link, with a half line held, empties the pending line", async () => {
    const runner = make();
    void runner.start(REQ, "engine_token");
    await settle();
    children[0]!.print("Opening browser to sign in with a half line");
    children[0]!.end(1);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "no_link" });
    expect(runner.endedHeld!()).toEqual({ token: 0, lineBuf: 0, tail: 0, pending: 0 });
  });
  it("a wrapped (refused) token leaves nothing behind either", async () => {
    const runner = await toCode();
    children[0]!.print(`${TOKEN}\r\nCONTINUATION\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "failed", failure_code: "token_format" });
    expect(runner.endedHeld!()).toEqual({ token: 0, lineBuf: 0, tail: 0, pending: 0 });
  });
});

describe("a machine whose credential is the CLI's own login keeps the old flow", () => {
  it("runs the sign-in command, stores nothing, and a token-looking line is ignored", async () => {
    tokenMachine = false;
    const runner = make();
    const started = runner.start(REQ);
    await settle();
    expect(children[0]!.spec.args).toEqual([...loginArgsFor("'/opt/claude/bin/claude'")]);
    expect(children[0]!.spec.args[3]).toBe("'/opt/claude/bin/claude' auth login --claudeai");
    children[0]!.print(`Visit: ${LINK}\r\n`);
    await started;
    await runner.code(REQ);
    children[0]!.print(`${TOKEN}\r\nLogin successful.\r\n`);
    children[0]!.end(0);
    await settle();
    expect(reports.at(-1)!.report).toEqual({ state: "done" });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
  });

  it("no token store wired at all (an older entry point or a test): the old flow", async () => {
    const runner = make("none");
    void runner.start(REQ);
    await settle();
    expect(children[0]!.spec.args[3]).toBe("'/opt/claude/bin/claude' auth login --claudeai");
  });
});

describe("sign out removes the stored token too", () => {
  it("removes the file, then runs the CLI's own sign-out; ok on exit 0", async () => {
    writeVmToken(dir, UID, TOKEN);
    tokenMachine = false;
    const runner = make();
    const out = runner.logout();
    await settle();
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
    expect(children[0]!.spec.file).toBe("/opt/claude/bin/claude");
    children[0]!.end(0);
    expect(await out).toEqual({ ok: true });
  });

  it("on a token machine the removal decides: the CLI's sign-out failing (nothing to sign out of) is still applied, and says so in the journal", async () => {
    writeVmToken(dir, UID, TOKEN);
    tokenMachine = true;
    const runner = make();
    const out = runner.logout();
    await settle();
    children[0]!.end(1);
    expect(await out).toEqual({ ok: true });
    expect(vmTokenStatus(dir, UID).state).toBe("missing");
    expect(logLines.join("\n")).toContain("the stored token is removed");
  });

  it("with no token stored it is a no-op for the token and the CLI's sign-out decides on a non-token machine", async () => {
    tokenMachine = false;
    const runner = make();
    const out = runner.logout();
    await settle();
    children[0]!.end(1);
    expect(await out).toEqual({ ok: false, refusal: "failed" });
  });

  it("a token file that cannot be removed (unsafe) fails the sign-out and starts no CLI", async () => {
    writeVmToken(dir, UID, TOKEN);
    const real = path.join(dir, VM_TOKEN_DIR);
    renameSync(real, `${real}-elsewhere`);
    symlinkSync(`${real}-elsewhere`, real);
    const out = await make().logout();
    expect(out).toEqual({ ok: false, refusal: "failed" });
    expect(children).toHaveLength(0);
    expect(logLines.join("\n")).toContain("could not be removed");
    expect(logLines.join("\n")).not.toContain(TOKEN);
  });
});
