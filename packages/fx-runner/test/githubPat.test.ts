import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError } from "../src/cliError.js";
import { credentialsCommand } from "../src/commands/credentials.js";
import type { CommandContext } from "../src/context.js";
import { mkdirSync } from "node:fs";
import { runCli } from "../src/cli.js";
import {
  GITHUB_PAT_ADVICE,
  GITHUB_PAT_PROBES,
  GITHUB_PAT_USER_REPOS_URL,
  recheckGithubPatReach,
  githubPatForHandOver,
  createGithubPatHostToken,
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
function port(reach: GithubPatReach, probes: Record<string, number> = {}): GithubPatPort & { asked: string[]; probed: string[] } {
  const asked: string[] = [];
  const probed: string[] = [];
  return {
    asked,
    probed,
    reach: async (token) => (asked.push(token), reach),
    probe: async (_token, repo, resource) => (probed.push(`${repo}/${resource}`), probes[resource] ?? 404),
  };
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

/** A fake fetch that answers by path: the listing for /user/repos, and 404 for any probe unless a status is given for it. */
function routed(bodies: Record<string, unknown>, probeStatus: Record<string, number> = {}): typeof fetch {
  return (async (url: string) => {
    const u = new URL(url);
    for (const [pathPart, body] of Object.entries(bodies)) if (u.pathname === pathPart) return new Response(JSON.stringify(body), { status: 200 });
    for (const [resource, status] of Object.entries(probeStatus)) if (u.pathname.endsWith(`/${resource}`)) return new Response("[]", { status });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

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
    expect(p.asked).toEqual([PAT]); // one reach call
    expect(p.probed).toEqual([`Acme-Fake/Widgets-Fake/hooks`, `Acme-Fake/Widgets-Fake/actions/secrets`, `Acme-Fake/Widgets-Fake/keys`]); // then the three read-only probes, nothing else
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
  const fetchFor = (body: unknown, status = 200): typeof fetch => (async (url: string) => (new URL(url).pathname === "/user/repos" ? new Response(JSON.stringify(body), { status }) : new Response("{}", { status: 404 }))) as unknown as typeof fetch;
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
  it("refuses a token whose probe answers 200, with github_pat_too_broad, storing nothing", async () => {
    const ctx = ctxWith(routed({ "/user/repos": [{ id: ID, full_name: REPO }] }, { hooks: 200 }));
    expect(await failure(() => credentialsCommand(["set-github-pat", REPO], ctx, undefined, undefined, reader(PAT)))).toMatch(/^github_pat_too_broad: .*Webhooks/);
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

describe("FU-426: over-broad permissions are refused at save (a 200 on a read-only probe means the permission is granted)", () => {
  it.each([
    ["hooks", "Webhooks"],
    ["actions/secrets", "Secrets"],
    ["keys", "Administration"],
  ])("a 200 on %s refuses the token as github_pat_too_broad, naming %s, and the message holds no token", async (resource, permission) => {
    let message = "";
    const code = await codeOf(async () => {
      try {
        await checkGithubPat(PAT, REPO, port(only(), { [resource]: 200 }));
      } catch (error) {
        message = (error as Error).message;
        throw error;
      }
    });
    expect(code).toBe("github_pat_too_broad");
    expect(message).toContain(permission);
    expect(message).not.toContain(PAT);
  });
  it.each([403, 404])("a %i on every probe is fine", async (status) => {
    expect((await checkGithubPat(PAT, REPO, port(only(), { hooks: status, "actions/secrets": status, keys: status }))).repoGhId).toBe(ID);
  });
  it.each([0, 401, 500, 429])("a probe answering %i leaves the permission unknown and refuses (nothing certain)", async (status) => {
    expect(await codeOf(() => checkGithubPat(PAT, REPO, port(only(), { keys: status })))).toBe("github_pat_unverified");
  });
  it("stores nothing when a probe refuses", async () => {
    expect(await codeOf(() => storeGithubPat(state, UID, PAT, REPO, port(only(), { hooks: 200 })))).toBe("github_pat_too_broad");
    expect(files()).toEqual([]);
  });
  it("the real port probes the exact read-only urls with GET, no redirect, the bearer token, and reads no body", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    let cancelled = false;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      const reply = new Response("[]", { status: 200 });
      const body = reply.body!;
      const original = body.cancel.bind(body);
      Object.defineProperty(reply, "body", { value: { cancel: async () => ((cancelled = true), original()) } });
      return reply;
    }) as unknown as typeof fetch;
    const real = createGithubPatPort(fetchFn);
    for (const { resource } of GITHUB_PAT_PROBES) expect(await real.probe(PAT, REPO, resource)).toBe(200);
    expect(seen.map((x) => x.url)).toEqual([
      `https://api.github.com/repos/${REPO}/hooks?per_page=1`,
      `https://api.github.com/repos/${REPO}/actions/secrets?per_page=1`,
      `https://api.github.com/repos/${REPO}/keys?per_page=1`,
    ]);
    for (const x of seen) {
      expect(x.init.method).toBe("GET");
      expect(x.init.redirect).toBe("error");
      expect((x.init.headers as Record<string, string>).authorization).toBe(`Bearer ${PAT}`);
    }
    expect(cancelled).toBe(true);
    const boom = (async () => {
      throw new Error(`down ${PAT}`);
    }) as unknown as typeof fetch;
    expect(await createGithubPatPort(boom).probe(PAT, REPO, "hooks")).toBe(0);
    expect(await createGithubPatPort(boom).probe(PAT, "not a repo", "hooks")).toBe(0);
  });
});

describe("FU-426: the one-repository reach is checked again at every hand-over", () => {
  it("passes when the token still reaches only the repository with that id", async () => {
    await recheckGithubPatReach(PAT, ID, port(only()));
  });
  it.each([
    ["it now reaches more repositories", { status: 200, repos: [{ id: ID, fullName: REPO }, { id: 7, fullName: "acme-fake/other-fake" }] } as GithubPatReach, "github_pat_all_repos"],
    ["it reaches another repository", only("acme-fake/else-fake", 9), "github_pat_wrong_repo"],
    ["it reaches nothing", { status: 200, repos: [] } as GithubPatReach, "github_pat_no_access"],
    ["GitHub rejects it", { status: 401, repos: [] } as GithubPatReach, "github_pat_rejected"],
    ["GitHub cannot be asked", { status: 0, repos: [] } as GithubPatReach, "github_pat_unverified"],
    ["GitHub answers 500", { status: 500, repos: [] } as GithubPatReach, "github_pat_unverified"],
  ])("refuses when %s", async (_name, reach, code) => {
    expect(await codeOf(() => recheckGithubPatReach(PAT, ID, port(reach)))).toBe(code);
  });
  it("matches by the repository's id, so a rename does not refuse", async () => {
    await recheckGithubPatReach(PAT, ID, port(only("acme-fake/renamed-fake", ID)));
  });
  it("makes exactly one call and no probe", async () => {
    const p = port(only());
    await recheckGithubPatReach(PAT, ID, p);
    expect(p.asked).toEqual([PAT]);
    expect(p.probed).toEqual([]);
  });
});

describe("FU-426: each hand-over reads the file and re-checks the reach, and refuses with a fixed code", () => {
  const stored = async (): Promise<void> => void (await storeGithubPat(state, UID, PAT, REPO, port(only())));
  it("hands over the token when it still reaches only that repository", async () => {
    await stored();
    const said: string[] = [];
    expect(await githubPatForHandOver(state, UID, ID, port(only()), (l) => said.push(l))).toBe(PAT);
    expect(said).toEqual([]);
  });
  it("hands over nothing and says the code once when the token now reaches more repositories", async () => {
    await stored();
    const said: string[] = [];
    const wide: GithubPatReach = { status: 200, repos: [{ id: ID, fullName: REPO }, { id: 7, fullName: "acme-fake/other-fake" }] };
    expect(await githubPatForHandOver(state, UID, ID, port(wide), (l) => said.push(l))).toBeNull();
    expect(said).toEqual([`fx-runner: the GitHub token stored for repository ${ID} cannot be used (github_pat_all_repos)`]);
    expect(said.join("")).not.toContain(PAT);
  });
  it("says nothing for a missing file, and makes no call to GitHub", async () => {
    const said: string[] = [];
    const p = port(only());
    expect(await githubPatForHandOver(state, UID, ID, p, (l) => said.push(l))).toBeUndefined();
    expect(said).toEqual([]);
    expect(p.asked).toEqual([]);
  });
});

describe("FU-426: the hostToken the run command is given (createGithubPatHostToken) re-checks the reach through the real port", () => {
  it("a stored token whose /user/repos now lists two repositories gets nothing put and logs exactly github_pat_all_repos", async () => {
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    const said: string[] = [];
    const wide = routed({ "/user/repos": [{ id: ID, full_name: REPO }, { id: 7, full_name: "acme-fake/other-fake" }] });
    const hostToken = createGithubPatHostToken({ stateDir: state, uid: UID, fetchFn: wide, say: (l) => said.push(l) });
    expect(await hostToken(ID)).toBeNull();
    expect(said).toEqual([`fx-runner: the GitHub token stored for repository ${ID} cannot be used (github_pat_all_repos)`]);
  });
  it("hands the token over while it still reaches only its repository", async () => {
    await storeGithubPat(state, UID, PAT, REPO, port(only()));
    const hostToken = createGithubPatHostToken({ stateDir: state, uid: UID, fetchFn: routed({ "/user/repos": [{ id: ID, full_name: REPO }] }), say: () => undefined });
    expect(await hostToken(ID)).toBe(PAT);
  });
  it("no file stored answers undefined and says nothing (the refresh loop explains it)", async () => {
    const said: string[] = [];
    const hostToken = createGithubPatHostToken({ stateDir: state, uid: UID, fetchFn: routed({}), say: (l) => said.push(l) });
    expect(await hostToken(ID)).toBeUndefined();
    expect(said).toEqual([]);
  });
});

describe("FU-426: a rate-limited 403 is not 'permission absent'", () => {
  const limited = (headers: Record<string, string>): typeof fetch => (async () => new Response("{}", { status: 403, headers })) as unknown as typeof fetch;
  it.each([
    ["x-ratelimit-remaining: 0", { "x-ratelimit-remaining": "0" }],
    ["retry-after", { "retry-after": "30" }],
  ])("a 403 with %s is reported as unknown (429), and the save is refused as github_pat_unverified", async (_n, headers) => {
    expect(await createGithubPatPort(limited(headers)).probe(PAT, REPO, "hooks")).toBe(429);
    const real = createGithubPatPort(async (url: string | URL | Request) => (String(url).includes("/user/repos") ? new Response(JSON.stringify([{ id: ID, full_name: REPO }]), { status: 200 }) : limited(headers)(url)) as never);
    expect(await codeOf(() => checkGithubPat(PAT, REPO, real))).toBe("github_pat_unverified");
  });
  it("a plain 403 (no limit signs, or calls left) still means the permission is absent", async () => {
    expect(await createGithubPatPort(limited({})).probe(PAT, REPO, "hooks")).toBe(403);
    expect(await createGithubPatPort(limited({ "x-ratelimit-remaining": "4999" })).probe(PAT, REPO, "hooks")).toBe(403);
  });
});

describe("FU-426: githubPatStatus skips entries that vanished between the listing and the stat", () => {
  it("returns the others instead of throwing", () => {
    const dir = path.join(state, "credentials");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "github-pat-5"), "x");
    writeFileSync(path.join(dir, "github-pat-6"), "x");
    const racing = { readdirSync, lstatSync: ((p: string) => (p.endsWith("github-pat-5") ? (rmSync(p), lstatSync(p)) : lstatSync(p))) as typeof lstatSync };
    expect(githubPatStatus(state, Date.now(), racing).map((r) => r.repoGhId)).toEqual([6]);
  });
  it("still throws nothing for a directory that is gone, and lists what is there without the hook", () => {
    expect(githubPatStatus(state)).toEqual([]);
    mkdirSync(path.join(state, "credentials"), { recursive: true });
    writeFileSync(path.join(state, "credentials", "github-pat-8"), "x");
    expect(githubPatStatus(state).map((r) => r.repoGhId)).toEqual([8]);
  });
});

describe("FU-426: least-privilege advice", () => {
  it("names what to withhold and says Workflows cannot be detected", () => {
    for (const word of ["Administration", "Workflows", "Secrets", "Webhooks"]) expect(GITHUB_PAT_ADVICE).toContain(word);
    expect(GITHUB_PAT_ADVICE).toMatch(/Workflows[^.]*cannot be detected|cannot be detected[^.]*Workflows/);
  });
  it("is in the set-github-pat help", async () => {
    let text = "";
    expect(await runCli({ argv: ["--help"], home: undefined, stdout: (t) => (text += t), stderr: () => undefined })).toBe(0);
    const entry = text.slice(text.indexOf("credentials set-github-pat"), text.indexOf("credentials set-vm-token"));
    expect(entry).toContain(GITHUB_PAT_ADVICE);
    expect(entry).toMatch(/Webhooks, Secrets or Administration/);
  });
  it("is shown after a successful save", async () => {
    const out: string[] = [];
    const ctx = { stateDir: state, uid: UID, out: (l: string) => out.push(l), err: () => undefined, fetchFn: routed({ "/user/repos": [{ id: ID, full_name: REPO }] }) } as unknown as CommandContext;
    expect(await credentialsCommand(["set-github-pat", REPO], ctx, undefined, undefined, async () => PAT)).toBe(0);
    expect(out.join("\n")).toContain(GITHUB_PAT_ADVICE);
  });
});
