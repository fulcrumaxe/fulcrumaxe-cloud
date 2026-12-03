import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError } from "../src/cliError.js";
import { credentialsCommand } from "../src/commands/credentials.js";
import type { CommandContext } from "../src/context.js";
import {
  GITHUB_PAT_USER_REPOS_URL,
  GithubPatError,
  checkGithubPat,
  clearGithubPat,
  createGithubPatPort,
  githubPatSpec,
  githubPatStatus,
  parseGithubPat,
  readGithubPat,
  storeGithubPat,
  type GithubPatPort,
  type GithubPatReach,
} from "../src/credentials/githubPat.js";
import { readSecretFile } from "../src/credentials/secretFile.js";
import { TELEMETRY_SHAPES } from "@fulcrumaxe/runner-protocol";

/**
 * D#893 PH-4.10s: the fine-grained token a personal session hands the guest. No test here reaches GitHub: the one check call is a fake port (or a fake `fetch`), and every token is assembled from fragments so no token-shaped literal sits in the source.
 */
const PAT = ["github_pat_", "11FAKE0TOKEN", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const PAT2 = ["github_pat_", "11FAKE1OTHER", "_zyxwvutsrqponmlkjihgfedcba9876543210"].join("");
const CLASSIC = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const OAUTH = ["gh", "o_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const UID = process.getuid!();
const REPO = "acme-fake/widgets-fake";
const ID = 424242;

let state: string;
beforeEach(() => {
  state = path.join(mkdtempSync(path.join(tmpdir(), "pr1444b-pat-")), "state");
});
afterEach(() => rmSync(path.dirname(state), { recursive: true, force: true }));

/** A port that answers a fixed reach and records every token it was asked about. */
function port(reach: GithubPatReach): GithubPatPort & { asked: string[] } {
  const asked: string[] = [];
  return { asked, reach: async (token) => (asked.push(token), reach) };
}
const only = (fullName = REPO, id = ID): GithubPatReach => ({ status: 200, repos: [{ id, fullName }], expires: "2027-01-01 00:00:00 UTC" });
const codeOf = async (run: () => Promise<unknown> | unknown): Promise<string | undefined> => {
  try {
    await run();
  } catch (error) {
    return error instanceof GithubPatError ? error.code : `not a GithubPatError: ${String(error)}`;
  }
  return undefined;
};
const files = (): string[] => {
  try {
    return readdirSync(path.join(state, "credentials"));
  } catch {
    return [];
  }
};

describe("what a token may be (classic and OAuth tokens are refused)", () => {
  it("takes a fine-grained token with one trailing newline", () => {
    expect(parseGithubPat(`${PAT}\n`)).toBe(PAT);
    expect(parseGithubPat(`${PAT}\r\n`)).toBe(PAT);
  });
  it.each([
    ["a classic token", CLASSIC, "github_pat_classic"],
    ["an OAuth token", OAUTH, "github_pat_classic"],
    ["an App user token", ["gh", "u_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""), "github_pat_classic"],
    ["an App installation token", ["gh", "s_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""), "github_pat_classic"],
    ["empty", "", "github_pat_format"],
    ["only the prefix", "github_pat_", "github_pat_format"],
    ["a space", `${PAT} x`, "github_pat_format"],
    ["a second line", `${PAT}\nmore`, "github_pat_format"],
    ["over 255 characters", `github_pat_${"a".repeat(260)}`, "github_pat_format"],
  ])("refuses %s with a code, and the message holds no part of the value", async (_name, value, code) => {
    let message = "";
    try {
      parseGithubPat(value);
    } catch (error) {
      expect((error as GithubPatError).code).toBe(code);
      message = (error as Error).message;
    }
    expect(message).toMatch(new RegExp(`^${code}: `));
    for (const piece of [CLASSIC, OAUTH, "abcdefghijklmnop", "aaaaaaaaaa"]) expect(message).not.toContain(piece);
  });
  it("refuses a classic token before any call to GitHub", async () => {
    const p = port(only());
    expect(await codeOf(() => checkGithubPat(CLASSIC, REPO, p))).toBe("github_pat_classic");
    expect(await codeOf(() => checkGithubPat(OAUTH, REPO, p))).toBe("github_pat_classic");
    expect(p.asked).toEqual([]);
  });
});

describe("the scope check: exactly the session's repository", () => {
  it("accepts a token that reaches only the named repository, case-insensitively, and returns its id and expiry", async () => {
    const p = port(only("Acme-Fake/Widgets-Fake"));
    expect(await checkGithubPat(PAT, REPO, p)).toEqual({ token: PAT, repoGhId: ID, expires: "2027-01-01 00:00:00 UTC" });
    expect(p.asked).toEqual([PAT]); // one call
  });
  it("refuses an all-repositories token (it reaches more than one repository)", async () => {
    const reach: GithubPatReach = { status: 200, repos: [{ id: ID, fullName: REPO }, { id: 7, fullName: "acme-fake/other-fake" }] };
    expect(await codeOf(() => checkGithubPat(PAT, REPO, port(reach)))).toBe("github_pat_all_repos");
  });
  it("refuses a token whose single repository is another one", async () => {
    expect(await codeOf(() => checkGithubPat(PAT, REPO, port(only("acme-fake/else-fake", 9))))).toBe("github_pat_wrong_repo");
  });
  it("refuses a token that reaches nothing", async () => {
    expect(await codeOf(() => checkGithubPat(PAT, REPO, port({ status: 200, repos: [] })))).toBe("github_pat_no_access");
  });
  it("refuses a token GitHub rejects, and says nothing certain when GitHub could not be asked", async () => {
    expect(await codeOf(() => checkGithubPat(PAT, REPO, port({ status: 401, repos: [] })))).toBe("github_pat_rejected");
    for (const status of [0, 403, 500, 502]) expect(await codeOf(() => checkGithubPat(PAT, REPO, port({ status, repos: [] })))).toBe("github_pat_unverified");
  });
  it("refuses a badly named repository without repeating it", async () => {
    const message = await (async () => {
      try {
        await checkGithubPat(PAT, "not a repo", port(only()));
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    })();
    expect(message).toMatch(/^github_pat_repo_name: /);
    expect(message).not.toContain("not a repo");
  });
});

describe("the real port, through a fake fetch", () => {
  it("asks once, for two repositories at most, with the token as a bearer, no redirect, and reads the expiry header", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify([{ id: ID, full_name: REPO, private: true }]), { status: 200, headers: { "github-authentication-token-expiration": "2027-02-02 00:00:00 UTC" } });
    }) as unknown as typeof fetch;
    const reach = await createGithubPatPort(fetchFn).reach(PAT);
    expect(reach).toEqual({ status: 200, repos: [{ id: ID, fullName: REPO }], expires: "2027-02-02 00:00:00 UTC" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GITHUB_PAT_USER_REPOS_URL);
    expect(seen[0]!.url).toContain("per_page=2");
    expect(seen[0]!.init.redirect).toBe("error");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${PAT}`);
  });
  it("turns a network failure, an odd body and a non-200 into a status that stores nothing, never throwing a cause", async () => {
    const boom = (async () => {
      throw new Error(`network down ${PAT}`);
    }) as unknown as typeof fetch;
    expect(await createGithubPatPort(boom).reach(PAT)).toEqual({ status: 0, repos: [] });
    const odd = (async () => new Response(JSON.stringify({ not: "a list" }), { status: 200 })) as unknown as typeof fetch;
    expect((await createGithubPatPort(odd).reach(PAT)).status).toBe(0);
    const badRow = (async () => new Response(JSON.stringify([{ id: "x", full_name: 1 }]), { status: 200 })) as unknown as typeof fetch;
    expect((await createGithubPatPort(badRow).reach(PAT)).status).toBe(0);
    const unauth = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    expect(await createGithubPatPort(unauth).reach(PAT)).toEqual({ status: 401, repos: [] });
  });
});

describe("storing and reading the token", () => {
  it("stores a checked token at mode 0600 in a 0700 directory, keyed by the repository's id, and reads it back", async () => {
    const stored = await storeGithubPat(state, UID, `${PAT}\n`, REPO, port(only()));
    expect(stored.repoGhId).toBe(ID);
    expect(files()).toEqual([`github-pat-${ID}`]);
    expect(lstatSync(path.join(state, "credentials", `github-pat-${ID}`)).mode & 0o777).toBe(0o600);
    expect(lstatSync(path.join(state, "credentials")).mode & 0o777).toBe(0o700);
    expect(readGithubPat(state, UID, ID)).toBe(PAT);
    expect(githubPatStatus(state).map((r) => r.repoGhId)).toEqual([ID]);
  });
  it.each([
    ["classic", CLASSIC, only()],
    ["all repositories", PAT, { status: 200, repos: [{ id: 1, fullName: REPO }, { id: 2, fullName: "a/b" }] } satisfies GithubPatReach],
    ["another repository", PAT, only("acme-fake/else-fake", 9)],
    ["rejected", PAT, { status: 401, repos: [] } satisfies GithubPatReach],
  ])("a %s token is refused and nothing is written", async (_name, token, reach) => {
    expect(await codeOf(() => storeGithubPat(state, UID, token, REPO, port(reach)))).toMatch(/^github_pat_/);
    expect(files()).toEqual([]);
  });
  it("a second token for the same repository replaces the first; another repository gets its own file", async () => {
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    await storeGithubPat(state, UID, PAT2, REPO, port(only()));
    expect(readGithubPat(state, UID, ID)).toBe(PAT2);
    await storeGithubPat(state, UID, PAT, "acme-fake/second-fake", port(only("acme-fake/second-fake", 5)));
    expect(files().sort()).toEqual([`github-pat-${ID}`, "github-pat-5"].sort());
    expect(readGithubPat(state, UID, 5)).toBe(PAT);
  });
  it("a missing file is github_pat_missing; a file that is a link, or holds a classic token, is github_pat_unsafe and never handed on", async () => {
    expect(await codeOf(() => readGithubPat(state, UID, ID))).toBe("github_pat_missing");
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    const target = path.join(state, "credentials", `github-pat-${ID}`);
    const real = readFileSync(target, "utf8");
    rmSync(target);
    symlinkSync(path.join(state, "elsewhere"), target);
    expect(await codeOf(() => readGithubPat(state, UID, ID))).toBe("github_pat_unsafe");
    rmSync(target);
    // a file written around the check, holding a classic token, is refused when read
    writeFileSync(target, CLASSIC, { mode: 0o600 });
    expect(await codeOf(() => readGithubPat(state, UID, ID))).toBe("github_pat_unsafe");
    expect(real).toBe(PAT);
  });
  it("clear removes the file; a repository id that is not a positive integer is refused", async () => {
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    expect(clearGithubPat(state, UID, ID)).toBe(true);
    expect(clearGithubPat(state, UID, ID)).toBe(false);
    expect(files()).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => githubPatSpec(bad)).toThrow(GithubPatError);
  });
  it("the file is readable with the shared secret-file rules only through its own spec", async () => {
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    const bytes = readSecretFile(githubPatSpec(ID), state, UID);
    expect(bytes.toString("utf8")).toBe(PAT);
    bytes.fill(0);
  });
});

describe("redaction: the token is never in a message, and the engine's shape redaction covers it", () => {
  it("no error message of any refusal holds the token", async () => {
    const attempts: Array<() => Promise<unknown>> = [
      () => checkGithubPat(PAT, REPO, port({ status: 200, repos: [{ id: 1, fullName: REPO }, { id: 2, fullName: "a/b" }] })),
      () => checkGithubPat(PAT, REPO, port(only("x/y", 3))),
      () => checkGithubPat(PAT, REPO, port({ status: 401, repos: [] })),
      () => checkGithubPat(PAT, REPO, port({ status: 0, repos: [] })),
      () => checkGithubPat(PAT, REPO, port({ status: 200, repos: [] })),
    ];
    for (const attempt of attempts) {
      try {
        await attempt();
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).not.toContain(PAT);
        expect((error as Error).message).not.toContain("11FAKE0TOKEN");
      }
    }
  });
  it("a token-shaped fine-grained value in the engine's text is redacted by shape", () => {
    const shape = TELEMETRY_SHAPES.find((s) => s.name === "github_pat")!;
    const redacted = `token ${PAT} end`.replace(new RegExp(shape.source, shape.flags), shape.replacement);
    expect(redacted).not.toContain("11FAKE0TOKEN");
  });
});

describe("`credentials set-github-pat | clear-github-pat | github-pat-status`", () => {
  const out: string[] = [];
  const fetchFor = (body: unknown, status = 200): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const ctxWith = (fetchFn: typeof fetch): CommandContext => ({ stateDir: state, uid: UID, out: (line: string) => out.push(line), err: (line: string) => out.push(line), fetchFn }) as unknown as CommandContext;
  const reader = (text: string) => async () => text;
  const failure = async (run: () => Promise<number>): Promise<string> => {
    try {
      await run();
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      return (error as Error).message;
    }
    return "";
  };
  beforeEach(() => void (out.length = 0));

  it("stores a one-repository token, says the repository's id and the expiry, and never prints the token", async () => {
    const ctx = ctxWith(fetchFor([{ id: ID, full_name: REPO }]));
    expect(await credentialsCommand(["set-github-pat", REPO], ctx, undefined, undefined, reader(`${PAT}\n`))).toBe(0);
    expect(out.join("\n")).toContain(`repository ${ID}`);
    expect(out.join("\n")).not.toContain(PAT);
    expect(readGithubPat(state, UID, ID)).toBe(PAT);
    await credentialsCommand(["github-pat-status"], ctx, undefined);
    expect(out.at(-1)).toMatch(new RegExp(`^repository ${ID}: present, set 0 days ago$`));
    expect(await credentialsCommand(["clear-github-pat", String(ID)], ctx, undefined)).toBe(0);
    await credentialsCommand(["github-pat-status"], ctx, undefined);
    expect(out.at(-1)).toBe("none");
  });
  it("refuses a classic token and an all-repositories token with their codes, storing nothing", async () => {
    const many = ctxWith(fetchFor([{ id: 1, full_name: REPO }, { id: 2, full_name: "a/b" }]));
    expect(await failure(() => credentialsCommand(["set-github-pat", REPO], many, undefined, undefined, reader(CLASSIC)))).toMatch(/^github_pat_classic: /);
    expect(await failure(() => credentialsCommand(["set-github-pat", REPO], many, undefined, undefined, reader(PAT)))).toMatch(/^github_pat_all_repos: /);
    expect(files()).toEqual([]);
  });
  it("takes no token as an argument: a second word is refused, and a bad name is refused, neither repeated", async () => {
    const ctx = ctxWith(fetchFor([]));
    const twoWords = await failure(() => credentialsCommand(["set-github-pat", REPO, PAT], ctx, undefined, undefined, reader(PAT)));
    expect(twoWords).not.toContain(PAT);
    const asName = await failure(() => credentialsCommand(["set-github-pat", PAT], ctx, undefined, undefined, reader(PAT)));
    expect(asName).toMatch(/^github_pat_repo_name: /);
    expect(asName).not.toContain(PAT);
    expect(files()).toEqual([]);
  });
});
