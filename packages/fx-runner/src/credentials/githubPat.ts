/**
 * The GitHub token a personal-identity session hands the guest's `gh` (D#893 PH-4.10s, option b). The person makes ONE fine-grained personal access token for ONE repository (contents, pull requests, issues, discussions,
 * metadata) and stores it here with `fx-runner credentials set-github-pat <owner/name>`, from a hidden prompt or standard input, never an argument. GitHub itself enforces the repository and the permissions, for REST and GraphQL
 * alike, so the guest can use `gh` normally while the token reaches nothing else. The broad token `gh` holds on this machine is never put in a guest.
 *
 * One file per repository (`<state dir>/credentials/github-pat-<repository id>`), written by the shared secret-file rules (0600 file, 0700 directory, no links). Before anything is stored, one injected call (`GithubPatPort`, one
 * `GET /user/repos?per_page=2`) must show that the token is fine-grained (`github_pat_`, never a classic `ghp_` or an OAuth `gho_`) and that the repositories it reaches are exactly the named one. Every message is
 * `<code>: <fixed text>` and never holds the token, a path or an error's own words.
 *
 * Over-broad permissions are partly detected at save (hooks, actions/secrets and keys answer 200 only with Webhooks, Secrets and Administration). What cannot be checked: the Workflows permission, and GitHub does not say which permissions a fine-grained token carries, and a token set to "all repositories" of an owner that has only this one repository looks the same as a one-repository token.
 */
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { CliError } from "../cliError.js";
import { readSecretFile, removeSecretFile, writeSecretFile, type SecretFileSpec } from "./secretFile.js";

export const GITHUB_PAT_DIR = "credentials";
export const GITHUB_PAT_PREFIX = "github_pat_";
export const GITHUB_PAT_FILE_PREFIX = "github-pat-";
export const GITHUB_PAT_MAX = 255;
export const GITHUB_PAT_USER_REPOS_URL = "https://api.github.com/user/repos?per_page=2&affiliation=owner,collaborator,organization_member";
export const GITHUB_PAT_CHECK_LIMIT_MS = 15_000;

export type GithubPatProblem =
  | "github_pat_missing"
  | "github_pat_format"
  | "github_pat_classic"
  | "github_pat_unsafe"
  | "github_pat_rejected"
  | "github_pat_no_access"
  | "github_pat_all_repos"
  | "github_pat_wrong_repo"
  | "github_pat_unverified"
  | "github_pat_repo_name"
  | "github_pat_too_broad";

/** The permissions a personal session's token should not carry (D#893 FU-426), and the one read-only call that shows each of the first three. Workflows has no probe: GitHub gives it no read call. */
export const GITHUB_PAT_WITHHOLD = ["Administration", "Workflows", "Secrets", "Webhooks"] as const;
export const GITHUB_PAT_PROBES = [
  { permission: "Webhooks", resource: "hooks" },
  { permission: "Secrets", resource: "actions/secrets" },
  { permission: "Administration", resource: "keys" },
] as const;
export type GithubPatPermission = (typeof GITHUB_PAT_PROBES)[number]["permission"];
/** The least-privilege advice, shown in the `set-github-pat` help and after a save. */
export const GITHUB_PAT_ADVICE =
  `Give the token only read and write on Contents, Pull requests, Issues and Discussions, and read on Metadata. Withhold ${GITHUB_PAT_WITHHOLD.join(", ")}. ` +
  "The Workflows permission cannot be detected from here, so check it yourself: with it, an agent could push a workflow file that runs with the repository's secrets.";

const TEXT: Readonly<Record<GithubPatProblem, string>> = {
  github_pat_missing: "no GitHub token is stored for this repository on this machine; run: fx-runner credentials set-github-pat <owner/name>",
  github_pat_format: `the token must be a fine-grained personal access token: ${GITHUB_PAT_PREFIX} followed by letters, digits and underscores, at most ${GITHUB_PAT_MAX} characters`,
  github_pat_classic:
    "a classic token (ghp_) or an OAuth token (gho_) reaches every repository of your account and is refused; create a fine-grained token at github.com/settings/personal-access-tokens, choose Only select repositories and pick this one repository, " +
    "and give it read and write on Contents, Pull requests, Issues and Discussions, and read on Metadata",
  github_pat_unsafe: "the token file or a directory above it is not safe to use",
  github_pat_rejected: "GitHub did not accept the token (expired, revoked or mistyped); create a new fine-grained token for this repository",
  github_pat_no_access: "the token reaches no repository, or not this one; choose Only select repositories when you create it and pick this repository",
  github_pat_all_repos: "the token reaches more than one repository; create a fine-grained token with Only select repositories and pick only this repository",
  github_pat_wrong_repo: "the token reaches a different repository than the one named; create a fine-grained token for the repository you named",
  github_pat_unverified: "GitHub could not be asked just now, so the token's reach is unknown and nothing was stored; try again",
  github_pat_repo_name: "name the repository as owner/name",
  github_pat_too_broad: "the token carries more than a session needs",
};

export class GithubPatError extends CliError {
  readonly code: GithubPatProblem;
  constructor(code: GithubPatProblem, permission?: GithubPatPermission) {
    super(`${code}: ${permission === undefined ? TEXT[code] : `${TEXT[code]}: it also grants ${permission}; create the token again without ${permission}. ${GITHUB_PAT_ADVICE}`}`);
    this.code = code;
  }
}

/** What the one check call answers. `repos` is the first two of the repositories the token reaches (more than one is already too many). */
export interface GithubPatReach {
  status: number;
  repos: Array<{ id: number; fullName: string }>;
  /** The token's expiry as GitHub states it (`github-authentication-token-expiration`), when it did. */
  expires?: string | undefined;
}
export interface GithubPatPort {
  reach(token: string): Promise<GithubPatReach>;
  /** One read-only GET of `/repos/<owner/name>/<resource>` with the token: the HTTP status, or 0 when GitHub could not be asked. Never throws a cause. */
  probe(token: string, repoFullName: string, resource: (typeof GITHUB_PAT_PROBES)[number]["resource"]): Promise<number>;
}

/** The real port: one GET, no redirect, a time limit; it throws nothing of its cause (a failure is `status: 0`). */
export function createGithubPatPort(fetchFn: typeof fetch): GithubPatPort {
  return {
    async probe(token, repoFullName, resource) {
      try {
        const reply = await fetchFn(`https://api.github.com/repos/${parseRepoName(repoFullName)}/${resource}?per_page=1`, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(GITHUB_PAT_CHECK_LIMIT_MS),
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "fx-runner", "x-github-api-version": "2022-11-28" },
        });
        await reply.body?.cancel(); // only the status is wanted; the body (hook urls, secret names) is never read
        // a 403 that is GitHub's rate limit (no calls left, or told to wait) says nothing about the permission: report it as 429, which the check treats as unknown
        if (reply.status === 403 && (reply.headers.get("x-ratelimit-remaining") === "0" || reply.headers.get("retry-after") !== null)) return 429;
        return reply.status;
      } catch {
        // fx-swallow-ok: a network failure says nothing certain; the caller reports github_pat_unverified in fixed words
        return 0;
      }
    },
    async reach(token) {
      try {
        const reply = await fetchFn(GITHUB_PAT_USER_REPOS_URL, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(GITHUB_PAT_CHECK_LIMIT_MS),
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "fx-runner", "x-github-api-version": "2022-11-28" },
        });
        if (reply.status !== 200) return { status: reply.status, repos: [] };
        const body = (await reply.json()) as unknown;
        if (!Array.isArray(body)) return { status: 0, repos: [] };
        const repos: GithubPatReach["repos"] = [];
        for (const item of body.slice(0, 2)) {
          const row = item as { id?: unknown; full_name?: unknown };
          if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.full_name !== "string") return { status: 0, repos: [] };
          repos.push({ id: row.id, fullName: row.full_name });
        }
        return { status: 200, repos, expires: reply.headers.get("github-authentication-token-expiration") ?? undefined };
      } catch {
        // fx-swallow-ok: a network failure or an odd body says nothing certain; the caller reports github_pat_unverified in fixed words
        return { status: 0, repos: [] };
      }
    },
  };
}

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** `owner/name` as typed. A bad one is refused without repeating it (a token typed in the wrong place must not be echoed). */
export function parseRepoName(text: string): string {
  if (!REPO_NAME.test(text)) throw new GithubPatError("github_pat_repo_name");
  return text;
}

/** The token a person typed or piped: one trailing newline is dropped; a classic or OAuth token is named as such; anything but a fine-grained shape is refused. */
export function parseGithubPat(raw: string): string {
  const text = raw.replace(/\r?\n$/, "");
  if (/^gh[pousr]_/.test(text)) throw new GithubPatError("github_pat_classic");
  if (text.length > GITHUB_PAT_MAX || !/^github_pat_[A-Za-z0-9_]{20,}$/.test(text)) throw new GithubPatError("github_pat_format");
  return text;
}

/**
 * Judges a token against the repository it must reach. It asks GitHub once, through the port, and returns the repository's numeric id (the file's key) and the stated expiry. Nothing is stored here.
 * Refused: a classic or OAuth token (before any call), a token GitHub rejects, one that reaches no repository or more than one, and one whose single repository is not the named one.
 */
export async function checkGithubPat(rawToken: string, repoFullName: string, port: GithubPatPort): Promise<{ token: string; repoGhId: number; expires?: string | undefined }> {
  const token = parseGithubPat(rawToken);
  const name = parseRepoName(repoFullName);
  const reach = await port.reach(token);
  if (reach.status === 401) throw new GithubPatError("github_pat_rejected");
  if (reach.status !== 200) throw new GithubPatError("github_pat_unverified");
  if (reach.repos.length === 0) throw new GithubPatError("github_pat_no_access");
  if (reach.repos.length > 1) throw new GithubPatError("github_pat_all_repos");
  const only = reach.repos[0]!;
  if (only.fullName.toLowerCase() !== name.toLowerCase()) throw new GithubPatError("github_pat_wrong_repo");
  // read-only probes of what the token may NOT carry: a 200 means the permission is granted (a missing permission answers 403 or 404); any other answer, or none, leaves it unknown and refuses
  for (const { permission, resource } of GITHUB_PAT_PROBES) {
    const status = await port.probe(token, only.fullName, resource);
    if (status === 200) throw new GithubPatError("github_pat_too_broad", permission);
    if (status !== 403 && status !== 404) throw new GithubPatError("github_pat_unverified");
  }
  return { token, repoGhId: only.id, expires: reach.expires };
}

/**
 * Run at every hand-over of a stored token (not only at save): the same one-call reach check, against the repository id the file is keyed by. A fine-grained token's repository selection can be widened in GitHub's settings after it was saved.
 * Throws `github_pat_rejected`, `github_pat_unverified`, `github_pat_no_access`, `github_pat_all_repos` or `github_pat_wrong_repo`; nothing is stored or changed here.
 */
export async function recheckGithubPatReach(token: string, repoGhId: number, port: GithubPatPort): Promise<void> {
  const reach = await port.reach(token);
  if (reach.status === 401) throw new GithubPatError("github_pat_rejected");
  if (reach.status !== 200) throw new GithubPatError("github_pat_unverified");
  if (reach.repos.length === 0) throw new GithubPatError("github_pat_no_access");
  if (reach.repos.length > 1) throw new GithubPatError("github_pat_all_repos");
  if (reach.repos[0]!.id !== repoGhId) throw new GithubPatError("github_pat_wrong_repo");
}

/**
 * The token a personal session's guest is handed, or undefined: read the stored file, then re-check its reach (above). A missing file says nothing; any other refusal is said once as a fixed code through `say`, never the file's or GitHub's words.
 * Nothing is put when this returns undefined (none stored) or null (stored but refused, already said), so the ask fails and the refresh loop counts it.
 */
export async function githubPatForHandOver(stateDir: string, uid: number | undefined, repoGhId: number, port: GithubPatPort, say: (line: string) => void): Promise<string | undefined | null> {
  try {
    const token = readGithubPat(stateDir, uid, repoGhId);
    await recheckGithubPatReach(token, repoGhId, port);
    return token;
  } catch (error) {
    // fx-swallow-ok: a missing, unusable or too-wide token is "no token", which fails the ask; only a fixed code is said
    if (error instanceof GithubPatError && error.code !== "github_pat_missing") {
      say(`fx-runner: the GitHub token stored for repository ${repoGhId} cannot be used (${error.code})`);
      return null; // refused and said: the caller must not add its "nothing stored" line
    }
    return undefined;
  }
}

/** The `hostToken` the refresh loop is given: every hand-over goes through `githubPatForHandOver`. Kept here, not inline in the run command, so a test can pin it. */
export function createGithubPatHostToken(deps: { stateDir: string; uid: number | undefined; fetchFn: typeof fetch; say: (line: string) => void }): (repoGhId: number) => Promise<string | undefined | null> {
  const port = createGithubPatPort(deps.fetchFn);
  return (repoGhId) => githubPatForHandOver(deps.stateDir, deps.uid, repoGhId, port, deps.say);
}

const positiveId = (id: number): number => {
  if (!Number.isSafeInteger(id) || id < 1) throw new GithubPatError("github_pat_unsafe");
  return id;
};

export const githubPatSpec = (repoGhId: number): Readonly<SecretFileSpec> =>
  Object.freeze<SecretFileSpec>({
    dir: GITHUB_PAT_DIR,
    file: `${GITHUB_PAT_FILE_PREFIX}${positiveId(repoGhId)}`,
    maxBytes: 1024,
    missing: () => new GithubPatError("github_pat_missing"),
    unsafe: () => new GithubPatError("github_pat_unsafe"),
  });

/** Checks, then stores. A token that fails the check is never written. Returns the repository's id and the stated expiry. */
export async function storeGithubPat(stateDir: string, uid: number | undefined, rawToken: string, repoFullName: string, port: GithubPatPort): Promise<{ repoGhId: number; expires?: string | undefined }> {
  const checked = await checkGithubPat(rawToken, repoFullName, port);
  writeSecretFile(githubPatSpec(checked.repoGhId), stateDir, uid, checked.token);
  return { repoGhId: checked.repoGhId, expires: checked.expires };
}

/** The stored token of one repository. Throws `GithubPatError`: missing, unsafe, or a file whose content is not a fine-grained token (never handed on). */
export function readGithubPat(stateDir: string, uid: number | undefined, repoGhId: number): string {
  const bytes = readSecretFile(githubPatSpec(repoGhId), stateDir, uid);
  try {
    return parseGithubPat(bytes.toString("utf8"));
  } catch {
    // fx-swallow-ok: a file with the wrong content is "unsafe", in fixed words; its content is never shown
    throw new GithubPatError("github_pat_unsafe");
  } finally {
    bytes.fill(0);
  }
}

export function clearGithubPat(stateDir: string, uid: number | undefined, repoGhId: number): boolean {
  return removeSecretFile(githubPatSpec(repoGhId), stateDir, uid);
}

/** The repository ids that have a stored token, with the file's age in days; derived from the directory on every call. The tokens are not read. */
export function githubPatStatus(stateDir: string, now: number = Date.now(), ops: { readdirSync: typeof readdirSync; lstatSync: typeof lstatSync } = { readdirSync, lstatSync }): Array<{ repoGhId: number; ageDays: number }> {
  const dir = path.join(stateDir, GITHUB_PAT_DIR);
  let names: string[];
  try {
    names = ops.readdirSync(dir);
  } catch {
    // fx-swallow-ok: no directory is "nothing stored"
    return [];
  }
  const out: Array<{ repoGhId: number; ageDays: number }> = [];
  for (const name of names) {
    const match = name.match(/^github-pat-([1-9][0-9]{0,15})$/);
    if (match === null) continue;
    let info: ReturnType<typeof lstatSync>;
    try {
      info = ops.lstatSync(path.join(dir, name));
    } catch {
      // fx-swallow-ok: a file removed between the listing and the stat is no longer stored
      continue;
    }
    if (!info.isFile()) continue;
    out.push({ repoGhId: Number(match[1]), ageDays: Math.max(0, Math.floor((now - info.mtimeMs) / 86_400_000)) });
  }
  return out.sort((a, b) => a.repoGhId - b.repoGhId);
}
