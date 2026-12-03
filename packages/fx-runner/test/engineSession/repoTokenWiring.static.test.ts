import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The redaction list of the repository tokens only protects anything if it reaches the bridge's secrets: these read the source that wires it, so a refactor that drops the list from the bridge (and so lets a token through an event or an
 * ack) fails here, not in a review. They check the text of the three places that carry the secrets; the behaviour of each is covered by its own test.
 */
const src = (rel: string): string => readFileSync(path.join(__dirname, "..", "..", "src", rel), "utf8");

describe("the repo token redaction list is wired into everything the bridge sends", () => {
  it("run.ts hands redactValues() of the one refresher into the bridge's secrets", () => {
    const run = src("commands/run.ts");
    const created = /const (\w+) = createRepoTokenRefresher\(/.exec(run);
    expect(created, "run.ts makes the refresher").not.toBeNull();
    const name = created![1]!;
    const bridge = run.slice(run.indexOf("startEngineBridge({"));
    expect(run.indexOf("startEngineBridge({"), "run.ts starts the bridge").toBeGreaterThanOrEqual(0);
    const secrets = /\n\s*secrets: (\(\) => [^\n]*),\n/.exec(bridge);
    expect(secrets, "the bridge is given a secrets list").not.toBeNull();
    expect(secrets![1]).toContain(`...${name}.redactValues()`);
  });

  it("PH-4.1 F7: run.ts gives the engine session handlers of BOTH tiers a log (through sessionCommon) and the stop line says how many carry files were left out", () => {
    const run = src("commands/run.ts");
    const common = run.slice(run.indexOf("const sessionCommon ="), run.indexOf("const microvmSessions ="));
    expect(common).toMatch(/\n\s*log: \(line: string\) => ctx\.out\(`fx-runner: \$\{line\}`\),/);
    const tiers = run.match(/createEngineSessionHandlers\(\{[^\n]*\n?[\s\S]*?\.\.\.sessionCommon/g) ?? [];
    expect(tiers.length).toBeGreaterThanOrEqual(2);
    expect(run).toMatch(/stopped: \(r\) => ctx\.out\([^\n]*r\.carryDropped/);
  });

  it("the session unit gives the same secrets to both channel tails and to the command inbox", () => {
    const unit = src("engineBridge/sessionUnit.ts");
    expect(unit.match(/createChannelTail\(\{[^\n]*secrets: deps\.secrets/g)).toHaveLength(2);
    expect(unit).toMatch(/createChannelInbox\(\{[^\n]*secrets: deps\.secrets/);
  });

  it("the bridge daemon gives the same secrets to the host-repo tails", () => {
    expect(src("engineBridge/daemon.ts")).toMatch(/createBridgeTails\(\{[^\n]*secrets: deps\.secrets/);
  });

  it("the bridge daemon hands the same secrets to every session unit it creates", () => {
    const calls = src("engineBridge/daemon.ts").match(/createSessionUnit\(\{[^\n]*\}, entry, engineVersion\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toMatch(/secrets: deps\.secrets/);
  });
});

describe("the personal token hand-over is the checked one (FU-453)", () => {
  /** The code of run.ts without its `//` comments, so a word in a comment never satisfies or breaks a pin. */
  const code = (): string => src("commands/run.ts").split("\n").map((line) => line.replace(/(^|\s)\/\/.*$/, "$1")).join("\n");

  it("the refresher's hostToken is createGithubPatHostToken over this machine's state, uid, fetch and say, and nothing else", () => {
    const run = code();
    const made = run.slice(run.indexOf("createRepoTokenRefresher({"));
    expect(run.indexOf("createRepoTokenRefresher({"), "run.ts makes the refresher").toBeGreaterThanOrEqual(0);
    const tokens = made.match(/\bhostToken:[^\n]*/g) ?? [];
    expect(tokens, "one hostToken, in the refresher's options").toHaveLength(1);
    const hand = /^hostToken: createGithubPatHostToken\(\{ ([^}]*) \}\),?\s*$/.exec(tokens[0]!);
    expect(hand, "hostToken is built by createGithubPatHostToken").not.toBeNull();
    const given = hand![1]!.split(",").map((part) => part.trim());
    expect(given).toEqual(["stateDir", "uid: ctx.uid", "fetchFn: ctx.fetchFn", "say: ctx.out"]);
  });

  it("run.ts takes createGithubPatHostToken from the PAT module and never reads a stored token itself (a plain read skips the reach check)", () => {
    const run = code();
    expect(run).toMatch(/import \{[^}]*\bcreateGithubPatHostToken\b[^}]*\} from "\.\.\/credentials\/githubPat\.js";/);
    expect(run).not.toMatch(/\breadGithubPat\b/);
  });
});
