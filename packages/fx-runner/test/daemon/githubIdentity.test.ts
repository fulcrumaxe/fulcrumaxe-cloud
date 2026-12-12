import { GH_UNTRUSTED_LINE } from "../../src/daemon/ghLogin.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GITHUB_SCOPE_NAMES, GithubIdentityMessage } from "@fulcrumaxe/runner-protocol";
import { afterAll, describe, expect, it } from "vitest";
import type { ClaudeLoginHost, LoginChild, LoginSpawnSpec } from "../../src/daemon/claudeLogin.js";
import { createRunnerClient } from "../../src/daemon/client.js";
import { GH_TOKEN_ARGS } from "../../src/daemon/ghLogin.js";
import { createGithubIdentity, scopesOf } from "../../src/daemon/githubIdentity.js";
import { generateRunnerKey } from "../../src/keys.js";

/**
 * D#845 ON-19b2: what the runner tells the cloud about the GitHub account on its machine. The `gh` child is a fake host that answers a token (or none), the GitHub API is a fake fetch that checks what it was asked, and the cloud is a
 * fake fetch behind the real signed client. Nothing here starts a real `gh`, `claude` or `git`, and nothing reaches a real network. The token is a fake sentinel string.
 */
const SENTINEL = "gho_sentinel_machine_token_0123456789abcdef";
const GH_PATH = "/fake/bin/gh";
const dirs: string[] = [];
const stateDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fx-ghid-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fakeHost(answer: { out?: string; status?: number | null; throws?: boolean; hang?: boolean }) {
  const launched: LoginSpawnSpec[] = [];
  const host: ClaudeLoginHost = {
    locateClaude: () => undefined,
    locateGh: () => GH_PATH,
    trustedGhStart: (_gh, needsScript) => ({ ok: true, script: needsScript ? "/opt/fake/tools/script" : undefined, frontDirs: [] }),
    env: () => ({ PATH: "/fake/bin", HOME: "/fake/home" }),
    launch: (spec) => {
      launched.push(spec);
      if (answer.throws === true) throw new Error(`cannot start ${SENTINEL}`);
      let exit: (code: number | null) => void = () => undefined;
      const child: LoginChild = {
        write: () => undefined,
        onOutput: (cb) => void (answer.out !== undefined && queueMicrotask(() => cb(answer.out!))),
        onExit: (cb) => {
          exit = cb;
          if (answer.hang !== true) queueMicrotask(() => cb(answer.status ?? 0));
        },
        kill: () => exit(null),
      };
      return child;
    },
  };
  return { host, launched };
}

interface Api {
  calls: Array<{ url: string; headers: Record<string, string> }>;
  fetchFn: typeof fetch;
}
function fakeApi(reply: { status: number; body?: unknown; scopes?: string | null } | Error): Api {
  const calls: Api["calls"] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.scopes === null || reply.scopes === undefined ? {} : { "x-oauth-scopes": reply.scopes } });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function fakeCloud(status = 200, body: unknown = { recorded: true }) {
  const seen: Array<{ path: string; raw: string }> = [];
  const state = { status };
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ path: new URL(url).pathname, raw: String(init.body) });
    return new Response(JSON.stringify(body), { status: state.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date("2026-11-30T12:00:00Z"), fetchFn });
  return { seen, client, state };
}

const OK_USER = { status: 200, body: { id: 4242, login: "octo-person" }, scopes: "repo, workflow, read:org" };
function make(parts: { host?: ReturnType<typeof fakeHost>; api: Api; cloud?: ReturnType<typeof fakeCloud> }) {
  const host = parts.host ?? fakeHost({ out: `${SENTINEL}\n` });
  const cloud = parts.cloud ?? fakeCloud();
  const logs: string[] = [];
  const dir = stateDir();
  const identity = createGithubIdentity({ host: host.host, client: cloud.client, fetchFn: parts.api.fetchFn, stateDir: dir, uid: undefined, after: () => () => undefined, log: (l) => void logs.push(l) });
  return { identity, host, cloud, api: parts.api, logs, dir };
}
const everything = (m: ReturnType<typeof make>): string => [m.cloud.seen.map((s) => s.raw).join("\n"), m.logs.join("\n")].join("\n");

describe("the report states", () => {
  it("ok: the numeric id, the login and the scope names, from one GET /user, with the token only in the Authorization header", async () => {
    const m = make({ api: fakeApi(OK_USER) });
    expect(await m.identity.report()).toBe("recorded");
    expect(m.api.calls).toHaveLength(1);
    expect(m.api.calls[0]!.url).toBe("https://api.github.com/user");
    expect(m.api.calls[0]!.headers["authorization"]).toBe(`Bearer ${SENTINEL}`);
    expect(m.cloud.seen).toHaveLength(1);
    expect(m.cloud.seen[0]!.path).toBe("/api/runner/github-identity");
    expect(JSON.parse(m.cloud.seen[0]!.raw)).toEqual({ state: "ok", github_user_id: 4242, github_login: "octo-person", scopes: ["repo", "workflow", "read:org"] });
    expect(GithubIdentityMessage.safeParse(JSON.parse(m.cloud.seen[0]!.raw)).success).toBe(true);
  });

  it("the gh child is the fixed argument vector with the host's strict environment, no token variable and no shell", async () => {
    const m = make({ api: fakeApi(OK_USER) });
    await m.identity.report();
    const spec = m.host.launched[0]!;
    expect(spec.file).toBe(GH_PATH);
    expect(spec.args).toEqual([...GH_TOKEN_ARGS]);
    expect(Object.keys(spec.env).filter((k) => /TOKEN|GH_HOST/i.test(k))).toEqual([]);
    expect(spec.env["GH_PROMPT_DISABLED"]).toBe("1");
    expect(statSync(spec.cwd).isDirectory()).toBe(true);
  });

  it("invalid: GitHub's 401 sends `invalid` and nothing else", async () => {
    const m = make({ api: fakeApi({ status: 401 }) });
    expect(await m.identity.report()).toBe("recorded");
    expect(JSON.parse(m.cloud.seen[0]!.raw)).toEqual({ state: "invalid" });
  });

  it("signed_out: no account (gh exits 1) sends `signed_out` and asks GitHub nothing", async () => {
    const m = make({ host: fakeHost({ status: 1 }), api: fakeApi(OK_USER) });
    expect(await m.identity.report()).toBe("recorded");
    expect(JSON.parse(m.cloud.seen[0]!.raw)).toEqual({ state: "signed_out" });
    expect(m.api.calls).toHaveLength(0);
  });

  it("a gh that cannot be trusted is never started (CWE-426): the token is not asked for and nothing is reported as signed in", async () => {
    const fake = fakeHost({ out: "gho_x" });
    const m = make({ host: { host: { ...fake.host, trustedGhStart: () => ({ ok: false }) }, launched: fake.launched }, api: fakeApi(OK_USER) });
    await m.identity.report();
    expect(fake.launched).toEqual([]);
    expect(m.cloud.seen.map((c) => JSON.parse(c.raw).state)).not.toContain("ok");
    // the refusal is in the log, in the one fixed path-free line the sign-in uses
    expect(m.logs).toContain(GH_UNTRUSTED_LINE);
  });

  it("a machine with no gh installed is signed out too", async () => {
    const m = make({ host: { host: { ...fakeHost({}).host, locateGh: () => undefined }, launched: [] }, api: fakeApi(OK_USER) });
    await m.identity.report();
    expect(JSON.parse(m.cloud.seen[0]!.raw)).toEqual({ state: "signed_out" });
  });

  it.each([
    ["a 500 from GitHub", { status: 500 }],
    ["a 403 from GitHub", { status: 403 }],
    ["a network error", new Error(`down ${SENTINEL}`)],
    ["a body with no id", { status: 200, body: { login: "octo-person" } }],
    ["a login that is not a login", { status: 200, body: { id: 5, login: "not a login!" } }],
  ])("%s sends nothing, so a bad moment never erases what the cloud knows", async (_name, reply) => {
    const m = make({ api: fakeApi(reply as Parameters<typeof fakeApi>[0]) });
    expect(await m.identity.report()).toBe("unsent");
    expect(m.cloud.seen).toEqual([]);
    expect(everything(m)).not.toContain(SENTINEL);
  });

  it.each([
    ["gh cannot start", fakeHost({ throws: true })],
    ["gh exits 2", fakeHost({ status: 2 })],
    ["gh prints something that is not a token", fakeHost({ out: "no such\ttoken here\n" })],
    ["gh prints far too much", fakeHost({ out: "x".repeat(5000) })],
  ])("%s sends nothing and asks GitHub nothing", async (_name, host) => {
    const m = make({ host, api: fakeApi(OK_USER) });
    expect(await m.identity.report()).toBe("unsent");
    expect(m.cloud.seen).toEqual([]);
    expect(m.api.calls).toEqual([]);
    expect(m.logs.join("\n")).not.toContain(SENTINEL);
  });

  it("a gh that never answers is ended at the limit and sends nothing", async () => {
    const host = fakeHost({ hang: true });
    const fired: Array<() => void> = [];
    const cloud = fakeCloud();
    const identity = createGithubIdentity({ host: host.host, client: cloud.client, fetchFn: fakeApi(OK_USER).fetchFn, stateDir: stateDir(), after: (_ms, fn) => (fired.push(fn), () => undefined), log: () => undefined });
    const pending = identity.report();
    await new Promise<void>((resolve) => setImmediate(resolve));
    fired[0]!();
    expect(await pending).toBe("unsent");
    expect(cloud.seen).toEqual([]);
  });
});

describe("scope filtering", () => {
  it("keeps only names on the protocol's closed list, once each, in order", () => {
    expect(scopesOf("repo, workflow, made_up_scope, repo, <script>, read:org")).toEqual(["repo", "workflow", "read:org"]);
    expect(scopesOf(null)).toEqual([]);
    expect(scopesOf("")).toEqual([]);
  });

  it("an unknown scope never reaches the cloud, and an empty list is sent as is", async () => {
    const m = make({ api: fakeApi({ ...OK_USER, scopes: "repo, admin:everything, workflow" }) });
    await m.identity.report();
    expect(JSON.parse(m.cloud.seen[0]!.raw).scopes).toEqual(["repo", "workflow"]);
    const none = make({ api: fakeApi({ ...OK_USER, scopes: null }) });
    await none.identity.report();
    expect(JSON.parse(none.cloud.seen[0]!.raw).scopes).toEqual([]);
  });

  it("every name that is sent is on the list, and the list stays under the protocol's cap of 40", async () => {
    const all = [...GITHUB_SCOPE_NAMES].join(", ");
    const m = make({ api: fakeApi({ ...OK_USER, scopes: all }) });
    await m.identity.report();
    const sent = JSON.parse(m.cloud.seen[0]!.raw).scopes as string[];
    expect(sent.length).toBeLessThanOrEqual(40);
    expect(sent.every((s) => (GITHUB_SCOPE_NAMES as readonly string[]).includes(s))).toBe(true);
  });
});

describe("the cloud's answers", () => {
  it("a 404 is an older cloud: reporting stops quietly for the life of the process", async () => {
    const m = make({ api: fakeApi(OK_USER), cloud: fakeCloud(404, { error: { code: "not_found", message: "x" } }) });
    expect(await m.identity.report()).toBe("unsupported");
    expect(await m.identity.report()).toBe("skipped");
    expect(m.cloud.seen).toHaveLength(1);
    expect(m.api.calls).toHaveLength(1);
    expect(m.logs).toHaveLength(1);
  });

  it("a 409 no_facts means hello first, and the next report goes through", async () => {
    const m = make({ api: fakeApi(OK_USER), cloud: fakeCloud(409, { error: { code: "no_facts", message: "x" } }) });
    expect(await m.identity.report()).toBe("no_facts");
    expect(await m.identity.report()).toBe("no_facts");
    expect(m.cloud.seen).toHaveLength(2);
  });

  it("any other refusal or error is unsent, with no word of it logged", async () => {
    const m = make({ api: fakeApi(OK_USER), cloud: fakeCloud(500, { error: { code: "boom", message: SENTINEL } }) });
    expect(await m.identity.report()).toBe("unsent");
    expect(m.logs.join("\n")).not.toContain(SENTINEL);
  });

  it("overlapping reports share one read", async () => {
    const m = make({ api: fakeApi(OK_USER) });
    await Promise.all([m.identity.report(), m.identity.report()]);
    expect(m.host.launched).toHaveLength(1);
  });
});

describe("matchesRecorded", () => {
  it("is false until a report was recorded, true for the same numeric id after", async () => {
    const m = make({ api: fakeApi(OK_USER) });
    expect(await m.identity.matchesRecorded(SENTINEL)).toBe(false); // nothing recorded yet: GitHub is not even asked
    expect(m.api.calls).toHaveLength(0);
    expect(await m.identity.report()).toBe("recorded");
    expect(await m.identity.matchesRecorded(SENTINEL)).toBe(true);
    expect(m.api.calls.at(-1)!.headers["authorization"]).toBe(`Bearer ${SENTINEL}`);
  });

  it("is false when the last recorded report was a sign-out", async () => {
    const signedOut = make({ host: fakeHost({ status: 1 }), api: fakeApi(OK_USER) });
    expect(await signedOut.identity.report()).toBe("recorded");
    expect(await signedOut.identity.matchesRecorded(SENTINEL)).toBe(false);
  });

  it("a mid-session switch: the recorded id is 4242, GET /user now answers 9999, so it is false", async () => {
    let id = 4242;
    const fetchFn = (async () => new Response(JSON.stringify({ id, login: "octo-person" }), { status: 200, headers: { "x-oauth-scopes": "repo" } })) as unknown as typeof fetch;
    const m = make({ api: { calls: [], fetchFn } });
    expect(await m.identity.report()).toBe("recorded");
    expect(await m.identity.matchesRecorded(SENTINEL)).toBe(true);
    id = 9999;
    expect(await m.identity.matchesRecorded(SENTINEL)).toBe(false);
    id = 4242;
    expect(await m.identity.matchesRecorded(SENTINEL)).toBe(true);
  });

  it("a later report that goes out and is not confirmed forgets the recorded id: a lost answer or a 5xx leaves nothing to match", async () => {
    for (const status of [500, 502, 503]) {
      const m = make({ api: fakeApi(OK_USER) });
      expect(await m.identity.report()).toBe("recorded");
      expect(await m.identity.matchesRecorded(SENTINEL)).toBe(true);
      m.cloud.state.status = status;
      expect(await m.identity.report()).toBe("unsent");
      expect(await m.identity.matchesRecorded(SENTINEL)).toBe(false);
      m.cloud.state.status = 200; // the cloud is back, and the next confirmed report records again
      expect(await m.identity.report()).toBe("recorded");
      expect(await m.identity.matchesRecorded(SENTINEL)).toBe(true);
    }
  });

  it("a GET /user that fails or answers 401 or an odd body is false, with no word of it logged", async () => {
    for (const bad of [new Error(`down ${SENTINEL}`), { status: 401 }, { status: 502 }, { status: 200, body: { id: "4242", login: "x" } }]) {
      let phase = 0;
      const good = fakeApi(OK_USER);
      const fetchFn = (async (url: string, init: RequestInit) => {
        if (phase++ === 0) return good.fetchFn(url, init);
        return fakeApi(bad as never).fetchFn(url, init);
      }) as unknown as typeof fetch;
      const m = make({ api: { calls: [], fetchFn } });
      await m.identity.report();
      expect(await m.identity.matchesRecorded(SENTINEL)).toBe(false);
      expect(m.logs.join("\n")).not.toContain(SENTINEL);
    }
  });
});

describe("sentinels", () => {
  it("the token is in no report body, no log line and no file under the state directory, whatever the outcome", async () => {
    const cases: Array<ReturnType<typeof make>> = [
      make({ api: fakeApi(OK_USER) }),
      make({ api: fakeApi({ status: 401 }) }),
      make({ api: fakeApi(new Error(SENTINEL)) }),
      make({ api: fakeApi(OK_USER), cloud: fakeCloud(404, {}) }),
    ];
    for (const m of cases) {
      await m.identity.report();
      expect(everything(m)).not.toContain(SENTINEL);
      for (const name of readdirSync(m.dir, { recursive: true, encoding: "utf8" })) {
        const file = path.join(m.dir, name);
        if (statSync(file).isFile()) expect(readFileSync(file, "utf8")).not.toContain(SENTINEL);
      }
    }
  });

  it("readGhHostToken hands the token back and nothing else keeps it", async () => {
    const m = make({ api: fakeApi(OK_USER) });
    expect(await m.identity.readGhHostToken()).toEqual({ kind: "token", token: SENTINEL });
    expect(everything(m)).not.toContain(SENTINEL);
  });
});
