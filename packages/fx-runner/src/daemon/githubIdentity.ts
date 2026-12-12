/**
 * D#845 ON-19b2: the runner's side of "acting as you". It reads the GitHub account signed in to `gh` on THIS machine and (1) tells the cloud who it is, so the project setting can check the person clicking is that account, and
 * (2) hands the engine that account's token when, and only when, the cloud's token reply says `personal`.
 *
 * The token is read with `gh auth token` (a fixed argument vector, no shell, the host's strict environment: no token variable, no prompt) and used for exactly one call, `GET /user`, which answers the numeric id, the login and, in
 * `X-OAuth-Scopes`, the scope names. What goes to the cloud is the id, the login and the scope names that are on the protocol's closed list; a name off the list is dropped here, and the message schema refuses one anyway. The token is in no
 * report, no log line and no error: every failure is a fixed word. GitHub's 401 is `invalid`; no account is `signed_out`; anything that says nothing certain (a network error, a 5xx, an odd reply) sends nothing, so a bad moment never
 * erases what the cloud knows. An older cloud's 404 ends reporting for the life of this process.
 */
import path from "node:path";
import { GITHUB_LOGIN_PATTERN, GITHUB_SCOPE_NAMES, type GithubIdentityMessage } from "@fulcrumaxe/runner-protocol";
import type { RunnerClient } from "./client.js";
import { prepareWorkDir, type ClaudeLoginHost, type LoginChild } from "./claudeLogin.js";
import { GH_TOKEN_ARGS, GH_UNTRUSTED_LINE, ghLaunchPlan } from "./ghLogin.js";

export const GITHUB_USER_URL = "https://api.github.com/user";
export const GH_TOKEN_READ_LIMIT_MS = 30_000;
export const GITHUB_USER_LIMIT_MS = 15_000;
const GH_WORK_DIR = "gh-identity-cwd";
/** A GitHub token is printable ASCII and far shorter than this; anything else read from the CLI is not one. */
const TOKEN_SHAPE = /^[\x21-\x7e]{1,512}$/;
const KNOWN_SCOPES: ReadonlySet<string> = new Set(GITHUB_SCOPE_NAMES);

export type HostTokenRead = { kind: "token"; token: string } | { kind: "absent" } | { kind: "error" };
export type IdentityReportOutcome = "recorded" | "unsupported" | "no_facts" | "skipped" | "unsent";

export interface GithubIdentity {
  /** The token `gh` holds for github.com on this machine. `absent` is the CLI saying there is none (exit 1); everything else that is not a token is `error`. */
  readGhHostToken(): Promise<HostTokenRead>;
  /** Reads the account and tells the cloud, once per call; calls that overlap share one. After an older cloud's 404 it does nothing. */
  report(): Promise<IdentityReportOutcome>;
  /** Whether `token` belongs to the account of the last report the cloud answered `recorded` (one `GET /user`, numeric ids compared). False with no such report, with a recorded sign-out, and whenever GitHub says nothing certain: the caller then hands nothing over. */
  matchesRecorded(token: string): Promise<boolean>;
}

/** The scope names GitHub answered, kept only when they are on the closed list (in order, once each). */
export function scopesOf(header: string | null): Array<(typeof GITHUB_SCOPE_NAMES)[number]> {
  const out: Array<(typeof GITHUB_SCOPE_NAMES)[number]> = [];
  for (const raw of (header ?? "").split(",")) {
    const name = raw.trim();
    if (KNOWN_SCOPES.has(name) && !out.includes(name as (typeof GITHUB_SCOPE_NAMES)[number])) out.push(name as (typeof GITHUB_SCOPE_NAMES)[number]);
  }
  return out.slice(0, 40);
}

export function createGithubIdentity(config: {
  host: ClaudeLoginHost | undefined;
  client: Pick<RunnerClient, "githubIdentity">;
  fetchFn: typeof fetch;
  stateDir: string;
  uid?: number | undefined;
  after: (ms: number, fn: () => void) => () => void;
  log: (line: string) => void;
}): GithubIdentity {
  let unsupported = false;
  let inflight: Promise<IdentityReportOutcome> | undefined;
  /** The numeric id of the account the cloud last recorded; undefined when none was recorded yet or the last recorded report said nobody is signed in. */
  let recordedId: number | undefined;

  const readGhHostToken = async (): Promise<HostTokenRead> => {
    const host = config.host;
    const gh = host?.locateGh?.();
    if (host === undefined || gh === undefined) return { kind: "absent" };
    // CWE-426: the CLI that is asked for the token is the trusted one, started with only trusted directories in front of its PATH; anything else is "could not be asked" and nothing is started.
    const plan = ghLaunchPlan(host, gh, false);
    if (plan === undefined) {
      config.log(GH_UNTRUSTED_LINE);
      return { kind: "error" };
    }
    let child: LoginChild;
    try {
      child = host.launch({ file: gh, args: [...GH_TOKEN_ARGS], cwd: prepareWorkDir(path.join(config.stateDir, GH_WORK_DIR), config.uid), env: plan.env });
    } catch {
      // fx-swallow-ok: a start that throws is "could not be asked", in fixed words
      return { kind: "error" };
    }
    let text = "";
    child.onOutput((chunk) => {
      if (text.length <= 1024) text += chunk; // a longer answer is not a token; it is kept only far enough to be refused
    });
    return await new Promise<HostTokenRead>((resolve) => {
      const cancel = config.after(GH_TOKEN_READ_LIMIT_MS, () => {
        child.kill();
        resolve({ kind: "error" });
      });
      child.onExit((status) => {
        cancel();
        const token = text.trim();
        text = "";
        if (status === 1) resolve({ kind: "absent" });
        else resolve(status === 0 && TOKEN_SHAPE.test(token) ? { kind: "token", token } : { kind: "error" });
      });
    });
  };

  /** One GET /user. `undefined` says nothing certain happened (the caller sends nothing). */
  const ask = async (token: string): Promise<GithubIdentityMessage | undefined> => {
    const controller = new AbortController();
    const cancel = config.after(GITHUB_USER_LIMIT_MS, () => controller.abort());
    try {
      const reply = await config.fetchFn(GITHUB_USER_URL, { method: "GET", redirect: "error", signal: controller.signal, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "fx-runner", "x-github-api-version": "2022-11-28" } });
      if (reply.status === 401) return { state: "invalid" };
      if (reply.status !== 200) return undefined;
      const body = (await reply.json()) as { id?: unknown; login?: unknown };
      if (typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1 || typeof body.login !== "string" || !GITHUB_LOGIN_PATTERN.test(body.login)) return undefined;
      return { state: "ok", github_user_id: body.id, github_login: body.login, scopes: scopesOf(reply.headers.get("x-oauth-scopes")) };
    } catch {
      // fx-swallow-ok: a network failure or an odd body says nothing certain; nothing of it is kept or logged
      return undefined;
    } finally {
      cancel();
    }
  };

  const once = async (): Promise<IdentityReportOutcome> => {
    if (unsupported) return "skipped";
    const read = await readGhHostToken();
    if (read.kind === "error") return "unsent";
    const message = read.kind === "absent" ? ({ state: "signed_out" } as const) : await ask(read.token);
    if (message === undefined) return "unsent";
    const sent = await config.client.githubIdentity(message);
    if (sent.kind === "unsupported") {
      unsupported = true;
      config.log("fx-runner: the cloud takes no GitHub identity report (github_identity_unsupported); not reporting again");
      return "unsupported";
    }
    if (sent.kind === "recorded") recordedId = message.state === "ok" ? message.github_user_id : undefined;
    if (sent.kind === "recorded" || sent.kind === "no_facts") return sent.kind;
    // The report went out and no answer confirmed it (lost answer, timeout, 5xx): the cloud may hold the new account or the old one, so the id kept from an earlier report is no longer known to match it.
    recordedId = undefined;
    return "unsent";
  };

  return {
    readGhHostToken,
    report: () => (inflight ??= once().finally(() => (inflight = undefined))),
    matchesRecorded: async (token) => {
      const known = recordedId;
      if (known === undefined) return false;
      const now = await ask(token);
      return now !== undefined && now.state === "ok" && now.github_user_id === known;
    },
  };
}
