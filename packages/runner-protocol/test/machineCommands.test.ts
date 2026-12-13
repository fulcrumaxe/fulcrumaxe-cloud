import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JobSignatureError, canonicalJson } from "../src/jobSignature.js";
import { ENGINE_COMMAND_MAX_LIFE_S, MAX_CLOCK_SKEW_S } from "../src/engineCommands.js";
import { CLAUDE_AUTH_URL_PATTERN, MACHINE_COMMAND_MAX_CLOCK_SKEW_S, MACHINE_COMMAND_MAX_LIFE_S, MACHINE_COMMAND_REFUSALS, MachineCommandAck, MachineLoginCode, MachineLoginReport, ClaudeAuthUrl, MACHINE_COMMAND_KINDS, MACHINE_COMMAND_PURPOSE, GH_DEVICE_URL, GH_LOGIN_FAILURE_CODES, GhLoginReport, ghLoginReportPath, MachineCommand, signMachineCommand, verifyMachineCommand, type MachineCommand as Command } from "../src/machineCommands.js";
import { SANDBOX_COMMAND_PURPOSE, signSandboxCommand } from "../src/sandboxCommands.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const keyring = { "job-key-1": publicKey };
const NOW = new Date("2026-11-18T15:00:00Z");
const RUNNER = "0b9b3a52-6c1e-4c53-9d5f-1f3f2a6f7a10";
const ID = "5d0c6f0e-2a54-4f3b-8d1e-7a9c2b3d4e5f";
const at = (s: number): string => new Date(NOW.getTime() + s * 1000).toISOString();
const cmd = (over: Record<string, unknown> = {}): Command => ({ v: 1, purpose: MACHINE_COMMAND_PURPOSE, command_id: ID, runner_id: RUNNER, issued_by: ID, issued_at: at(0), expires_at: at(300), kind: "claude_login_start", args: { request_id: ID }, ...over }) as Command;
/** The logout command names no request; the two sign-in commands name exactly one. */
const ofKind = (kind: (typeof MACHINE_COMMAND_KINDS)[number]): Command => cmd({ kind, args: kind === "claude_logout" || kind === "gh_logout" ? {} : { request_id: ID } });
const failsWith = (run: () => unknown, code: string): void => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(JobSignatureError);
    expect((error as JobSignatureError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
};

describe("bug 93: the sign-in purpose", () => {
  it("only a claude_login_start may carry purpose engine_token; host is the absence of the field", () => {
    expect(MachineCommand.safeParse(cmd({ args: { request_id: ID, purpose: "engine_token" } })).success).toBe(true);
    for (const purpose of ["host", "other", "", 1, null]) expect(MachineCommand.safeParse(cmd({ args: { request_id: ID, purpose } })).success, String(purpose)).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "claude_login_code", args: { request_id: ID, purpose: "engine_token" } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "gh_login_start", args: { request_id: ID, purpose: "engine_token" } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd()).success).toBe(true);
  });
  it("the purpose is signed: changing it breaks the signature", () => {
    const signed = signMachineCommand(cmd({ args: { request_id: ID } }), "job-key-1", privateKey);
    const tampered = { ...signed, command: { ...signed.command, args: { request_id: ID, purpose: "engine_token" } } };
    failsWith(() => verifyMachineCommand(tampered, keyring, RUNNER, NOW), "bad_signature");
  });
});

describe("machine command schema", () => {
  it("has the two sign-in commands, each with a request id and nothing else, the logout with none, and no repo", () => {
    expect([...MACHINE_COMMAND_KINDS]).toEqual(["claude_login_start", "claude_login_code", "claude_logout", "gh_login_start", "gh_logout"]);
    for (const kind of MACHINE_COMMAND_KINDS) expect(MachineCommand.safeParse(ofKind(kind)).success, kind).toBe(true);
    expect(MachineCommand.safeParse(cmd({ kind: "claude_logout" })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "claude_logout", args: { request_id: ID } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ repo_gh_id: 7 })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ args: { request_id: ID, extra: 1 } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ args: {} })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ args: { request_id: "nope" } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "start_day" })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ extra: 1 })).success).toBe(false);
  });
  it("lives at most 600 s", () => {
    expect(MachineCommand.safeParse(cmd({ expires_at: at(600) })).success).toBe(true);
    expect(MachineCommand.safeParse(cmd({ expires_at: at(601) })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ expires_at: at(0) })).success).toBe(false);
  });
});

describe("claude auth url", () => {
  const good = (value: unknown): boolean => ClaudeAuthUrl.safeParse(value).success;
  it("takes an https URL on claude.com or claude.ai only", () => {
    expect(good("https://claude.ai/cai/oauth/authorize?code=true&client_id=abc-1&state=x%20y")).toBe(true);
    expect(good("https://console.anthropic.com/cai/oauth/authorize?x=1")).toBe(false);
    expect(good("https://console.anthropic.com/oauth/authorize?x=1")).toBe(false);
    // The real URL (Ruling 52.10, values redacted): claude.com, and a scope parameter that joins its words with `+`.
    expect(good("https://claude.com/cai/oauth/authorize?code=true&client_id=REDACTED&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&code_challenge=REDACTED&code_challenge_method=S256&state=REDACTED")).toBe(true);
    expect(CLAUDE_AUTH_URL_PATTERN.source.startsWith("^https:")).toBe(true);
  });
  it("refuses any other host, scheme, space, control character, quote or length over 2,000", () => {
    const P = "/cai/oauth/authorize?";
    for (const host of ["https://evil.example", "https://claude.ai.evil.example", "https://claude.ai@evil.example", "https://claude.aix", "http://claude.ai", "//claude.ai", "https://CLAUDE.AI", "https://api.claude.ai", "https://claude.com.evil.example", "https://claude.com@evil.example", "https://claude.comx", "https://evilclaude.com", "http://claude.com"]) expect(good(host + P + "x=1"), host).toBe(false);
    for (const url of ["javascript:alert(1)", "https://claude.ai", "https://claude.ai/", "https://claude.ai/x", "https://claude.com/a b"]) expect(good(url), JSON.stringify(url)).toBe(false);
    for (const tail of ["a b", "a\tb", "a\nb", "a\u0000b", "x\n", "a\"b", "a<b", "a#frag", "a:b", "é"]) expect(good("https://claude.com" + P + tail), JSON.stringify(tail)).toBe(false);
    const prefix = "https://claude.ai" + P;
    expect(good(prefix + "a".repeat(2000 - prefix.length))).toBe(true);
    expect(good(prefix + "a".repeat(2001 - prefix.length))).toBe(false);
    expect(good(prefix + "a".repeat(2001))).toBe(false);
    for (const junk of [null, 5, undefined, {}]) expect(good(junk)).toBe(false);
  });
  it("pins the path to /cai/oauth/authorize? (a link on an allowed host at any other path is refused)", () => {
    for (const url of ["https://claude.com/login?x=1", "https://claude.com/cai/oauth/authorizeX?x=1", "https://claude.com/cai/oauth/authorize", "https://claude.com/cai/oauth/authorize?", "https://claude.com/x/cai/oauth/authorize?x=1", "https://claude.com//cai/oauth/authorize?x=1", "https://claude.com/cai/oauth/x?x=1", "https://claude.com/oauth/authorizeX?x=1", "https://claude.ai/login?x=1", "https://console.anthropic.com/login/x", "https://claude.com/cai/oauth/../logout?x=1"]) expect(good(url), url).toBe(false);
    expect(good("https://claude.com/cai/oauth/authorize?x=1")).toBe(true);
    // the newer CLI prints a short link at /oauth/authorize on claude.ai
    expect(good("https://claude.ai/oauth/authorize?z-rpECB7J1WqadidpzgiVRgVtrLhb0uQbeH_z5112A5_8")).toBe(true);
    expect(good("https://claude.com/oauth/authorize?x=1")).toBe(true);
  });
});

describe("verifyMachineCommand", () => {
  const signed = (command: Command = cmd()) => signMachineCommand(command, "job-key-1", privateKey);
  it("returns what it signed", () => {
    for (const kind of MACHINE_COMMAND_KINDS) expect(verifyMachineCommand(signed(ofKind(kind)), keyring, RUNNER, NOW)).toEqual(ofKind(kind));
  });
  it("rejects a flipped byte, another key, another runner, an expired or future command", () => {
    const s = signed();
    failsWith(() => verifyMachineCommand({ ...s, command: { ...s.command, args: { request_id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d" } } }, keyring, RUNNER, NOW), "bad_signature");
    failsWith(() => verifyMachineCommand({ ...s, command: { ...s.command, kind: "claude_login_code" } }, keyring, RUNNER, NOW), "bad_signature");
    failsWith(() => verifyMachineCommand(signMachineCommand(cmd(), "job-key-1", other.privateKey), keyring, RUNNER, NOW), "bad_signature");
    failsWith(() => verifyMachineCommand(s, keyring, "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d", NOW), "bad_signature");
    failsWith(() => verifyMachineCommand(s, keyring, RUNNER, new Date(NOW.getTime() + 301_000)), "expired");
    failsWith(() => verifyMachineCommand(signed(cmd({ issued_at: at(120), expires_at: at(400) })), keyring, RUNNER, NOW), "expired");
    failsWith(() => verifyMachineCommand(s, { "other-key": publicKey }, RUNNER, NOW), "unknown_key_id");
    failsWith(() => verifyMachineCommand({ command: s.command, key_id: s.key_id }, keyring, RUNNER, NOW), "missing_signature");
    for (const junk of [null, 5, [], "x"]) failsWith(() => verifyMachineCommand(junk, keyring, RUNNER, NOW), "malformed");
  });
  it("never verifies a signature made over another purpose, and another purpose never verifies as this one", () => {
    const sandbox = signSandboxCommand({ purpose: SANDBOX_COMMAND_PURPOSE, runner_id: RUNNER, kind: "reap_sandboxes", nonce: ID, exp: at(300) }, "job-key-1", privateKey);
    failsWith(() => verifyMachineCommand(sandbox, keyring, RUNNER, NOW), "malformed");
    const body = cmd({ purpose: "engine_command_v1" });
    const signature = sign(null, Buffer.from(canonicalJson(body), "utf8"), privateKey).toString("base64url");
    failsWith(() => verifyMachineCommand({ command: body, key_id: "job-key-1", signature }, keyring, RUNNER, NOW), "malformed");
  });
});

describe("the bounds, the ack, the report and the code", () => {
  it("hold the same life and clock skew as the engine commands (the two cannot import each other)", () => {
    expect([MACHINE_COMMAND_MAX_LIFE_S, MACHINE_COMMAND_MAX_CLOCK_SKEW_S]).toEqual([ENGINE_COMMAND_MAX_LIFE_S, MAX_CLOCK_SKEW_S]);
  });
  it("an ack names a reason exactly when it refused", () => {
    expect(MachineCommandAck.safeParse({ command_id: ID, outcome: "applied" }).success).toBe(true);
    for (const refusal of MACHINE_COMMAND_REFUSALS) expect(MachineCommandAck.safeParse({ command_id: ID, outcome: "refused", refusal }).success).toBe(true);
    expect(MachineCommandAck.safeParse({ command_id: ID, outcome: "refused" }).success).toBe(false);
    expect(MachineCommandAck.safeParse({ command_id: ID, outcome: "applied", refusal: "failed" }).success).toBe(false);
    expect(MachineCommandAck.safeParse({ command_id: ID, outcome: "applied", extra: 1 }).success).toBe(false);
  });
  it("a report carries the link with awaiting_code and with nothing else, and a failure word only with failed", () => {
    const url = "https://claude.com/cai/oauth/authorize?scope=a+b";
    expect(MachineLoginReport.safeParse({ state: "awaiting_code", auth_url: url }).success).toBe(true);
    expect(MachineLoginReport.safeParse({ state: "done" }).success).toBe(true);
    expect(MachineLoginReport.safeParse({ state: "failed", failure_code: "login_timeout" }).success).toBe(true);
    for (const bad of [{ state: "awaiting_code" }, { state: "done", auth_url: url }, { state: "awaiting_code", auth_url: "https://evil.example/x" }, { state: "done", failure_code: "x" }, { state: "failed", failure_code: "Not A Word" }, { state: "pending" }, { state: "done", extra: 1 }]) expect(MachineLoginReport.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("a code is a short run of the characters a code page shows", () => {
    for (const ok of ["abc123", "Ab-9_x.y~z+/=#"]) expect(MachineLoginCode.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["", " ", "a b", "a\nb", "a\u0000b", "x".repeat(513), 5, null]) expect(MachineLoginCode.safeParse(bad).success, String(bad)).toBe(false);
  });
});

/** D#845 ON-19c: the GitHub sign-in relay's two commands and its report, which holds the relayed values to their exact shapes. */
describe("the GitHub sign-in relay", () => {
  const ok = { state: "awaiting_code", device_url: GH_DEVICE_URL, user_code: "AB12-CD34" };
  it("names no request on gh_logout and exactly one on gh_login_start, and a stray argument is refused", () => {
    expect(MachineCommand.safeParse(cmd({ kind: "gh_logout", args: { request_id: ID } })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "gh_login_start", args: {} })).success).toBe(false);
    expect(MachineCommand.safeParse(cmd({ kind: "gh_login_start", args: { request_id: ID, code: "AB12-CD34" } })).success).toBe(false);
  });
  it("takes the address and the code together with awaiting_code, and nothing else with it", () => {
    expect(GhLoginReport.safeParse(ok).success).toBe(true);
    expect(GhLoginReport.safeParse({ state: "done" }).success).toBe(true);
    expect(GhLoginReport.safeParse({ state: "failed", failure_code: "login_failed" }).success).toBe(true);
    for (const bad of [
      { state: "awaiting_code" }, { state: "awaiting_code", device_url: GH_DEVICE_URL }, { state: "awaiting_code", user_code: "AB12-CD34" },
      { state: "done", state2: 1 }, { ...ok, state: "done" }, { ...ok, state: "failed" }, { state: "done", failure_code: "x" },
      { ...ok, extra: ["gho", "16C7e42F292c6912E7710c838347Ae178B4a"].join("_") }, { ...ok, token: "x" },
    ]) expect(GhLoginReport.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it.each(["http://github.com/login/device", "https://github.com/login/device/", "https://github.com/login/device?x=1", "https://github.com.evil.test/login/device", "https://evil.test/login/device", "https://user@github.com/login/device", "https://github.com/login/device\n", " https://github.com/login/device", "javascript:alert(1)", "https://github.com/login/oauth/authorize"])(
    "refuses the address %j",
    (device_url) => expect(GhLoginReport.safeParse({ ...ok, device_url }).success).toBe(false),
  );
  it.each(["ab12-cd34", "AB12CD34", "AB12-CD345", "AB1-CD34", "AB12-CD3 ", "AB12-CD3!", "AB12_CD34", "AB12-CD34\n", ["gho", "16C7e42F292c6912E7710c838347Ae178B4a"].join("_"), "", "A".repeat(500)])("refuses the code %j", (user_code) => expect(GhLoginReport.safeParse({ ...ok, user_code }).success).toBe(false));
  it("fails only with a word from the closed list, already_signed_in and signout_failed among them", () => {
    for (const failure_code of GH_LOGIN_FAILURE_CODES) expect(GhLoginReport.safeParse({ state: "failed", failure_code }).success, failure_code).toBe(true);
    expect(GH_LOGIN_FAILURE_CODES).toEqual(expect.arrayContaining(["already_signed_in", "signout_failed", "gh_untrusted"]));
    for (const bad of ["", "x", "Already_Signed_In", "already signed in", "login_failed ", "gho_x", "unable_to_determine_which_account_to_log_out_of_xxxxxxxx"]) expect(GhLoginReport.safeParse({ state: "failed", failure_code: bad }).success, bad).toBe(false);
  });
  it("has its own report path, under the request", () => expect(ghLoginReportPath(ID)).toBe(`/api/runner/machine-login/${ID}/gh-report`));
});
