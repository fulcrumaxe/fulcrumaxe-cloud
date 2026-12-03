import { describe, expect, it } from "vitest";
import type { RepoTokenResult } from "../../src/daemon/client.js";
import { REPO_TOKEN_FIRST_MS, REPO_TOKEN_MAX_FAILURES, REPO_TOKEN_REFRESH_MS, createRepoTokenRefresher } from "../../src/engineSession/repoToken.js";

/**
 * D#845 ON-19b2: the refresh loop when the cloud says the project acts as the person. The clock is a list of timers fired by hand, the cloud a queue of answers, the guest a function that records what it was given.
 * The sentinels below are fake strings; nothing here reaches a network, a guest or a real `gh`.
 */
const SESSION = "11111111-1111-4111-8111-111111111111";
const GH = 77;
const APP = "ghs_sentinel_app_token_0123456789";
const OWN = "github_pat_sentinel_personal_token_0123456789";
const app = (text = APP): RepoTokenResult => ({ kind: "token", token: text, expiresAt: "2026-11-27T20:00:00.000Z" });
const personal = (text = APP): RepoTokenResult => ({ kind: "token", token: text, expiresAt: "2026-11-27T20:00:00.000Z", identity: "personal" });
const refuse = (code: string): RepoTokenResult => ({ kind: "refused", status: 409, code });

function rig(answers: RepoTokenResult[], opts: { host?: () => Promise<string | undefined | null> | undefined; matches?: (token: string) => boolean; report?: () => Promise<unknown> } = {}) {
  const timers: Array<{ ms: number; fn: () => void; live: boolean }> = [];
  const revoked: string[] = [];
  const lines: string[] = [];
  const events: string[] = [];
  const exhausted: number[] = [];
  const stops: number[] = [];
  const hostReads = { n: 0 };
  const refresher = createRepoTokenRefresher({
    client: { engineRepoToken: async () => answers.shift() ?? refuse("session_not_running"), engineRepoTokenStop: async (repo) => (stops.push(repo), { kind: "reported", result: "recorded" }) },
    after: (ms, fn) => {
      const timer = { ms, fn, live: true };
      timers.push(timer);
      return () => void (timer.live = false);
    },
    exhausted: (repo) => void exhausted.push(repo),
    log: (line) => void lines.push(line),
    revoke: async (t) => (revoked.push(t), true),
    hostToken: async () => {
      hostReads.n++;
      return opts.host === undefined ? OWN : opts.host();
    },
    ownMatches: async (token) => (opts.matches ?? (() => true))(token),
    reportIdentity: opts.report ?? (async () => void events.push("report")),
  });
  /** What the redaction list held at the moment each put ran. */
  const redactedAtPut: boolean[] = [];
  const puts: string[][] = [[], []];
  const buffers: Buffer[] = [];
  /** `0` stands for the microVM tier (the channel's `tokenPut(token, "github")`), `1` for the standard tier (`putRepoToken(name, token)`): both reach the loop as the same `put` function. */
  const begin = (tier: 0 | 1 = 0) =>
    refresher.begin(GH, SESSION, async (b) => {
      buffers.push(b);
      redactedAtPut.push(refresher.redactValues().includes(b.toString("latin1")));
      puts[tier]!.push(b.toString("latin1"));
    });
  const fire = async (): Promise<void> => {
    const timer = timers.filter((t) => t.live).at(-1);
    if (timer === undefined) return;
    timer.live = false;
    timer.fn();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const live = () => timers.filter((t) => t.live).map((t) => t.ms);
  return { refresher, begin, fire, live, puts, buffers, revoked, lines, events, exhausted, stops, hostReads, redactedAtPut };
}

describe("personal identity in the repo token loop", () => {
  it("reports the identity when a session's loop begins", () => {
    const r = rig([]);
    r.begin();
    expect(r.events).toEqual(["report"]);
  });

  it.each([0, 1] as const)("a `personal` reply hands the machine's own token over the same put (tier %i), revokes the App's, and never the person's", async (tier) => {
    const r = rig([personal(), personal("ghs_second_app")]);
    r.begin(tier);
    await r.fire();
    expect(r.puts[tier]).toEqual([OWN]);
    expect(r.puts[1 - tier]).toEqual([]);
    expect(r.revoked).toEqual([APP]); // the App token the cloud minted goes unused
    expect(r.buffers.every((b) => b.every((x) => x === 0))).toBe(true);
    expect(r.live()).toEqual([REPO_TOKEN_REFRESH_MS]);
    await r.fire();
    expect(r.puts[tier]).toEqual([OWN, OWN]);
    expect(r.revoked).toEqual([APP, "ghs_second_app"]);
    expect(r.revoked).not.toContain(OWN);
    r.refresher.end(GH);
    expect(r.revoked).not.toContain(OWN); // ending the session never revokes the person's own token
  });

  it("checks exactly the token it puts: one host read per ask, the same string to ownMatches and to the put", async () => {
    // the host answers a different string on every read, so a second read would check one token and put another
    let reads = 0;
    const checked: string[] = [];
    const r = rig([personal(), personal("ghs_second_app")], { host: async () => `github_pat_read_${++reads}_0123456789`, matches: (t) => (checked.push(t), true) });
    r.begin();
    await r.fire();
    expect(r.hostReads.n).toBe(1);
    expect(checked).toEqual(["github_pat_read_1_0123456789"]);
    expect(r.puts[0]).toEqual(checked);
    await r.fire();
    expect(r.hostReads.n).toBe(2); // one more read for the next ask, not two
    expect(checked).toEqual(["github_pat_read_1_0123456789", "github_pat_read_2_0123456789"]);
    expect(r.puts[0]).toEqual(checked);
  });

  it("an App token the guest held is revoked once the person's token replaces it", async () => {
    const r = rig([app(), personal("ghs_next_app")]);
    r.begin();
    await r.fire();
    expect(r.puts[0]).toEqual([APP]);
    await r.fire();
    expect(r.puts[0]).toEqual([APP, OWN]);
    expect(r.revoked).toEqual(["ghs_next_app", APP]);
  });

  it("puts the machine's token only after a `personal` reply: an `app` reply never reads it", async () => {
    const r = rig([app(), app()]);
    r.begin();
    await r.fire();
    await r.fire();
    expect(r.hostReads.n).toBe(0);
    expect(r.puts[0]).toEqual([APP, APP]);
  });

  it.each(["personal_identity_changed", "personal_identity_public_repo", "repo_visibility_unknown", "session_changed"])("a 409 %s puts no token and counts as a failed ask", async (code) => {
    const r = rig([refuse(code), refuse(code), refuse(code)]);
    r.begin();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.hostReads.n).toBe(0);
    await r.fire();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.exhausted).toEqual([GH]); // three in a row end the session, as for any failed ask
    expect(REPO_TOKEN_MAX_FAILURES).toBe(3);
  });

  it("a `personal` reply with no machine token is a failed ask: nothing is put, the App's token is revoked", async () => {
    const r = rig([personal()], { host: async () => undefined });
    r.begin();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.revoked).toEqual([APP]);
    expect(r.exhausted).toEqual([]);
    expect(r.live()).toEqual([60_000]);
  });

  it("a machine-token read that throws is a failed ask, and nothing of it is logged", async () => {
    const r = rig([personal()], { host: () => Promise.reject(new Error(`boom ${OWN}`)) });
    r.begin();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.lines.join("\n")).not.toContain(OWN);
  });

  it("the machine's token joins the redaction list, beside the App's, and a refresher with no host reader puts nothing", async () => {
    const r = rig([personal()]);
    r.begin();
    await r.fire();
    expect(r.refresher.redactValues()).toContain(OWN);
    expect(r.refresher.redactValues()).toContain(APP);
    const bare = createRepoTokenRefresher({ client: { engineRepoToken: async () => personal(), engineRepoTokenStop: async () => ({ kind: "reported", result: "recorded" }) }, after: (ms, fn) => (void ms, void fn, () => undefined), exhausted: () => undefined, log: () => undefined });
    const got: string[] = [];
    bare.begin(GH, SESSION, async (b) => void got.push(b.toString("latin1")));
    expect(got).toEqual([]);
  });

  it("a switch back to the App puts the App's token over the person's, reports again, tells the cloud the stop (token_refresh_failed) and stops the session", async () => {
    const r = rig([personal(), app("ghs_back_to_app")]);
    r.begin();
    await r.fire();
    expect(r.events).toEqual(["report"]);
    expect(r.exhausted).toEqual([]);
    await r.fire();
    expect(r.puts[0]).toEqual([OWN, "ghs_back_to_app"]); // the person's token is replaced, nothing of the person's is revoked
    expect(r.revoked).not.toContain(OWN);
    expect(r.events).toEqual(["report", "report"]);
    expect(r.stops).toEqual([GH]); // the cloud is told first, with the existing stop reason
    expect(r.exhausted).toEqual([GH]); // then the session is stopped
    expect(r.live()).toEqual([]); // the loop is over
    // a plain app session is never stopped
    const plain = rig([app(), app()]);
    plain.begin();
    await plain.fire();
    await plain.fire();
    expect(plain.events).toEqual(["report"]);
    expect(plain.exhausted).toEqual([]);
    expect(plain.stops).toEqual([]);
  });

  it("a host token of another account than the last recorded one puts nothing, counts a failed ask and reports again", async () => {
    const r = rig([personal(), personal()], { matches: () => false });
    r.begin();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.revoked).toEqual([APP]);
    expect(r.events).toEqual(["report", "report"]); // the start's, then the one the mismatch asks for
    expect(r.live()).toEqual([60_000]);
  });

  it("a mid-session account switch: the first ask puts, the next (another account) puts nothing, and three in a row stop the session", async () => {
    let same = true;
    const r = rig([personal(), personal(), personal(), personal()], { matches: () => same });
    r.begin();
    await r.fire();
    expect(r.puts[0]).toEqual([OWN]);
    same = false;
    await r.fire();
    await r.fire();
    await r.fire();
    expect(r.puts[0]).toEqual([OWN]);
    expect(r.exhausted).toEqual([GH]);
  });

  it("a start report that is late puts nothing: the first personal ask waits for it, and with no recorded account the check fails", async () => {
    let settle: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (settle = resolve));
    let recorded = false;
    const r = rig([personal()], { report: () => late.then(() => void (recorded = true)), matches: () => recorded });
    r.begin();
    const asked = r.fire();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(r.hostReads.n).toBe(0); // still waiting for the report: the host token is not even read
    settle();
    await asked;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(r.puts[0]).toEqual([OWN]); // recorded by then: the same account
    const failed = rig([personal()], { report: async () => undefined, matches: () => false }); // the report failed: nothing recorded
    failed.begin();
    await failed.fire();
    expect(failed.puts).toEqual([[], []]);
  });

  it("a refresher with no account check puts nothing for the person", async () => {
    const got: string[] = [];
    const bare = createRepoTokenRefresher({ client: { engineRepoToken: async () => personal(), engineRepoTokenStop: async () => ({ kind: "reported", result: "recorded" }) }, after: (_ms, fn) => { setImmediate(fn); return () => undefined; }, exhausted: () => undefined, log: () => undefined, hostToken: async () => OWN });
    bare.begin(GH, SESSION, async (b) => void got.push(b.toString("latin1")));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    bare.end(GH);
    expect(got).toEqual([]);
  });

  it("the person's token is in the redaction list at the moment it is put, and so is the App's", async () => {
    const r = rig([personal(), app("ghs_later_app")]);
    r.begin();
    await r.fire();
    await r.fire();
    expect(r.puts[0]).toEqual([OWN, "ghs_later_app"]);
    expect(r.redactedAtPut).toEqual([true, true]);
  });

  it("a sentinel never reaches a log line, whatever the answer", async () => {
    const r = rig([personal(), refuse("personal_identity_changed"), app("ghs_other"), refuse("session_changed")]);
    r.begin();
    for (let i = 0; i < 4; i++) await r.fire();
    expect(r.lines.join("\n")).not.toMatch(/sentinel|ghs_other/);
  });
});

describe("the personal token is the person's fine-grained token for this repository (D#893 PH-4.10s)", () => {
  const CLASSIC = "ghp_sentinel_classic_token_0123456789abcdef";
  const OAUTH = "gho_sentinel_oauth_token_0123456789abcdef";

  it("asks for the token of the session's own repository, and hands it to the guest only after a `personal` reply", async () => {
    const asked: number[] = [];
    const r = rig([app(), personal()], { host: async () => (asked.push(GH), OWN) });
    r.begin();
    await r.fire();
    expect(asked).toEqual([]); // an `app` reply (hosted or App mode) never reads a personal token
    expect(r.puts[0]).toEqual([APP]);
    await r.fire();
    expect(asked).toEqual([GH]);
    expect(r.puts[0]).toEqual([APP, OWN]);
  });

  it.each([
    ["a classic token", CLASSIC],
    ["an OAuth token", OAUTH],
    ["an App installation token", "ghs_sentinel_app_like_0123456789abcdef"],
    ["text of no known shape", "not-a-token"],
  ])("%s is never put in a guest: the ask fails, the cloud's App token is revoked and the line names a code only", async (_name, token) => {
    const r = rig([personal(), personal(), personal()], { host: async () => token });
    r.begin();
    await r.fire();
    await r.fire();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.refresher.redactValues()).not.toContain(token); // nothing was handed over, so nothing joins the list
    expect(r.exhausted).toEqual([GH]); // three failed asks end the session, as for any failed ask
    expect(r.lines.join("\n")).toContain("github_pat_missing");
    expect(r.lines.join("\n")).not.toContain(token);
  });

  it("FU-426: a token refused at hand-over (null: already said by the source) puts nothing and adds no second 'nothing stored' line", async () => {
    const r = rig([personal(), personal(), personal()], { host: async () => null });
    r.begin();
    await r.fire();
    await r.fire();
    await r.fire();
    expect(r.puts).toEqual([[], []]);
    expect(r.exhausted).toEqual([GH]);
    expect(r.lines.join("\n")).not.toContain("github_pat_missing");
    // and a token that is simply not stored still gets the one explanatory line
    const none = rig([personal()], { host: async () => undefined });
    none.begin();
    await none.fire();
    expect(none.lines.filter((l) => l.includes("github_pat_missing"))).toHaveLength(1);
  });

  it("the token is redacted from the engine's lines from the moment it is put, and never appears in a log line", async () => {
    const r = rig([personal()]);
    r.begin();
    await r.fire();
    expect(r.redactedAtPut).toEqual([true]);
    expect(r.refresher.redactValues()).toContain(OWN);
    expect(r.lines.join("\n")).not.toContain(OWN);
  });
});
void REPO_TOKEN_FIRST_MS;
