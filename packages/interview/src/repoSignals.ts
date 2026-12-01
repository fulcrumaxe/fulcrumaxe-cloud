import { createHash } from 'node:crypto';
import { withTenant } from '@fx/db/src/withTenant.js';
import { answerQuestion, load } from './sessions.js';
import { InterviewValidationError, NotFoundError, SessionNotActiveError, type FinishManifest, type InterviewCtx, type InterviewSession } from './types.js';

/**
 * D#291 PI-6: facts about an existing repository, so the interview does not ask what it already answers. Reads go only through a `preview_read` client of the
 * read-only (`team_readonly`) App, over a fixed list (`assertAllowedRead`). Repository text becomes ENUM facts (every value is a key of a table here); the README is
 * only a suggestion, and reaches a prompt only as an accepted answer. Nothing here logs, and a failed read says nothing of what it read.
 */

export const README_MAX_BYTES = 4096;
const FILE_MAX_BYTES = 65_536;

export const SIGNAL_FILES = ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml'] as const;
export type SignalFile = (typeof SIGNAL_FILES)[number];
const README_NAME = /^README(?:\.(?:md|markdown|txt|rst))?$/i;

export type SignalRead =
  | { kind: 'languages' }
  | { kind: 'root_tree' }
  | { kind: 'file'; name: SignalFile }
  | { kind: 'readme'; name: string };
export interface SignalResults {
  languages: Record<string, unknown> | null;
  root_tree: ReadonlyArray<{ name: string; type: string }> | null;
  file: string | null;
  readme: string | null;
}
/** A read-only GitHub client for one repository. The implementation maps each read to the path `signalPath` names and nothing else. */
export interface SignalReader {
  read<K extends SignalRead['kind']>(op: Extract<SignalRead, { kind: K }>): Promise<SignalResults[K]>;
}
export interface RepoAccess {
  owner: string;
  name: string;
  /** Always the read-only App: the only kind a reader is ever opened for. */
  appKind: 'team_readonly';
  purpose: 'preview_read';
}

export class SignalReadRefusedError extends Error {
  readonly code = 'signal_read_refused';
  constructor() {
    super('signal_read_refused');
    this.name = 'SignalReadRefusedError';
  }
}
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** The one list of what may be read, as a function: a read that is not on it throws before anything is sent. */
export function assertAllowedRead(op: SignalRead): void {
  const ok =
    op.kind === 'languages' || op.kind === 'root_tree' || (op.kind === 'file' && (SIGNAL_FILES as readonly string[]).includes(op.name)) || (op.kind === 'readme' && README_NAME.test(op.name));
  if (!ok) throw new SignalReadRefusedError();
}
/** The GitHub REST path of an allowed read. The reader must send exactly this, GET, no query. */
export function signalPath(op: SignalRead, repo: { owner: string; name: string }): string {
  assertAllowedRead(op);
  if (!OWNER_RE.test(repo.owner) || !NAME_RE.test(repo.name)) throw new SignalReadRefusedError();
  const root = `/repos/${repo.owner}/${repo.name}`;
  return op.kind === 'languages' ? `${root}/languages` : op.kind === 'root_tree' ? `${root}/contents` : `${root}/contents/${op.name}`;
}

// The closed tables. Every fact is a key here; the words shown for it are written here, never taken from a repository.
const LANGUAGES = { typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python', go: 'Go', rust: 'Rust', java: 'Java', ruby: 'Ruby', php: 'PHP', csharp: 'C#', other: 'another language' } as const;
const PACKAGE_MANAGERS = { npm: 'npm', pnpm: 'pnpm', yarn: 'Yarn', bun: 'Bun', pip: 'pip', poetry: 'Poetry', uv: 'uv', go_modules: 'Go modules', cargo: 'Cargo' } as const;
const FRAMEWORKS = { next: 'Next.js', react: 'React', vue: 'Vue', svelte: 'Svelte', express: 'Express', nestjs: 'NestJS', django: 'Django', flask: 'Flask', fastapi: 'FastAPI', gin: 'Gin', axum: 'Axum', actix: 'Actix' } as const;
const TEST_RUNNERS = { vitest: 'Vitest', jest: 'Jest', mocha: 'Mocha', pytest: 'pytest', go_test: 'go test', cargo_test: 'cargo test' } as const;
export type Language = keyof typeof LANGUAGES;
export type PackageManager = keyof typeof PACKAGE_MANAGERS;
export type Framework = keyof typeof FRAMEWORKS;
export type TestRunner = keyof typeof TEST_RUNNERS;
export interface RepoFacts {
  language: Language | null;
  packageManager: PackageManager | null;
  frameworks: Framework[];
  testRunners: TestRunner[];
}
const GITHUB_LANGUAGE: Record<string, Language> = { TypeScript: 'typescript', JavaScript: 'javascript', Python: 'python', Go: 'go', Rust: 'rust', Java: 'java', Ruby: 'ruby', PHP: 'php', 'C#': 'csharp' };
const LOCKFILES: Record<string, PackageManager> = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lockb': 'bun', 'bun.lock': 'bun', 'package-lock.json': 'npm', 'poetry.lock': 'poetry', 'uv.lock': 'uv', 'Cargo.lock': 'cargo', 'go.sum': 'go_modules' };
const NODE_FRAMEWORK: Record<string, Framework> = { next: 'next', react: 'react', vue: 'vue', svelte: 'svelte', express: 'express', '@nestjs/core': 'nestjs' };
const NODE_TEST: Record<string, TestRunner> = { vitest: 'vitest', jest: 'jest', mocha: 'mocha' };
const has = (t: object, k: string): boolean => Object.hasOwn(t, k);

function nodeDeps(pkg: string | null): { json: Record<string, unknown> | null; deps: Set<string> } {
  let json: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(pkg ?? 'null');
    json = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // fx-swallow-ok: a manifest that does not parse is "no facts from it", never an error that carries its text
    json = null;
  }
  const deps = new Set<string>();
  for (const key of ['dependencies', 'devDependencies']) {
    const o = json?.[key];
    if (o !== null && typeof o === 'object' && !Array.isArray(o)) for (const d of Object.keys(o)) deps.add(d);
  }
  return { json, deps };
}

/** True when some line starts (after spaces and tabs only) with `key`, then optional spaces and tabs, then `=`. Plain string checks per line: no backtracking, linear in the text. */
function tomlHasKey(text: string, key: string): boolean {
  for (const line of text.split('\n')) {
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (!line.startsWith(key, i)) continue;
    i += key.length;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (line[i] === '=') return true;
  }
  return false;
}

/** Maps what was read to enum facts. The inputs are untrusted text and are only ever compared against the tables above. */
export function parseFacts(input: { languages: Record<string, unknown> | null; tree: ReadonlyArray<{ name: string; type: string }>; files: Partial<Record<SignalFile, string>> }): RepoFacts {
  const ranked = Object.entries(input.languages ?? {})
    .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
    .sort((a, b) => b[1] - a[1]);
  const top = ranked[0]?.[0];
  const language: Language | null = top === undefined ? null : has(GITHUB_LANGUAGE, top) ? GITHUB_LANGUAGE[top]! : 'other';

  const rootFiles = new Set(input.tree.filter((e) => e.type === 'file').map((e) => e.name));
  const f = input.files;
  const node = nodeDeps(f['package.json'] ?? null);
  const declared = typeof node.json?.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(node.json.packageManager)?.[1] : undefined;
  const lock = Object.keys(LOCKFILES).find((n) => rootFiles.has(n));
  const py = f['pyproject.toml'];
  const packageManager: PackageManager | null =
    (lock ? LOCKFILES[lock]! : undefined) ??
    (declared as PackageManager | undefined) ??
    (py !== undefined ? (/^\[tool\.poetry\]/m.test(py) ? 'poetry' : /^\[tool\.uv\]/m.test(py) ? 'uv' : 'pip') : undefined) ??
    (f['go.mod'] !== undefined ? 'go_modules' : undefined) ??
    (f['Cargo.toml'] !== undefined ? 'cargo' : undefined) ??
    (f['package.json'] !== undefined ? 'npm' : null);

  const frameworks = new Set<Framework>();
  const testRunners = new Set<TestRunner>();
  for (const d of node.deps) {
    if (has(NODE_FRAMEWORK, d)) frameworks.add(NODE_FRAMEWORK[d]!);
    if (has(NODE_TEST, d)) testRunners.add(NODE_TEST[d]!);
  }
  const py2 = (py ?? '').toLowerCase();
  for (const n of ['django', 'flask', 'fastapi'] as const) if (new RegExp(`(?:^|["'\\s,])${n}(?=[\\s"'<>=~!;,\\[\\]]|$)`, 'm').test(py2)) frameworks.add(n);
  if (/(?:^|["'\s,])pytest(?=[\s"'<>=~!;,[\]]|$)/m.test(py2)) testRunners.add('pytest');
  if (f['go.mod'] !== undefined) {
    testRunners.add('go_test');
    if (f['go.mod'].includes('github.com/gin-gonic/gin')) frameworks.add('gin');
  }
  if (f['Cargo.toml'] !== undefined) {
    testRunners.add('cargo_test');
    if (tomlHasKey(f['Cargo.toml'], 'axum')) frameworks.add('axum');
    if (tomlHasKey(f['Cargo.toml'], 'actix-web')) frameworks.add('actix');
  }
  return { language, packageManager, frameworks: [...frameworks].sort(), testRunners: [...testRunners].sort() };
}

function label<T extends Record<string, string>>(table: T, v: unknown): string | null {
  return typeof v === 'string' && has(table, v) ? table[v]! : null;
}
/** The detected facts as short fixed phrases. Every word comes from a table here: a value outside a table (whatever its type says) is dropped, so a string cannot ride in. */
export function factPhrases(facts: RepoFacts): string[] {
  const list = (t: Record<string, string>, vs: unknown): string | null => {
    const out = (Array.isArray(vs) ? vs : []).slice(0, 12).flatMap((v) => label(t, v) ?? []);
    return out.length > 0 ? out.join(', ') : null;
  };
  return [
    ['Language', label(LANGUAGES, facts.language)],
    ['Package manager', label(PACKAGE_MANAGERS, facts.packageManager)],
    ['Frameworks', list(FRAMEWORKS, facts.frameworks)],
    ['Test runners', list(TEST_RUNNERS, facts.testRunners)],
  ].flatMap(([k, v]) => (v ? [`${k}: ${v}`] : []));
}
/** More than the largest block `factsPromptBlock` can make (every table value at its cap, plus its two-line break); a test pins that. A follow-up's hold reserves this much for facts it has not read yet. */
export const FACTS_PROMPT_MAX_BYTES = 1024;
/** What a prompt may say about the repository: the phrases above and nothing else. Empty when nothing was detected. */
export function factsPromptBlock(facts: RepoFacts | undefined): string {
  const p = facts ? factPhrases(facts) : [];
  return p.length > 0 ? `Detected in the person's repository (fixed labels): ${p.join('; ')}.` : '';
}

export interface QuestionRef {
  sectionId: string;
  questionId: string;
}
/** Which questions the template lets a signal prefill. The template is private, so the caller names them; one the pinned manifest does not hold is dropped. */
export interface SignalTargets {
  facts?: QuestionRef;
  readme?: QuestionRef;
}
export interface Suggestion extends QuestionRef {
  /** Names this one suggestion for this session and question (a digest that binds the session, question, kind and text); the client sends it back to accept, never the text. */
  id: string;
  kind: 'facts' | 'readme';
  /** Shown to the person with `textContent`, editable, and written only when they accept. */
  text: string;
  source: 'repo_signal';
}

function clampBytes(s: string, max: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= max) return s;
  // A cut inside a character leaves replacement characters at the end; drop them with a loop (a `+$` regex is quadratic on a long run followed by other text).
  let out = b.subarray(0, max).toString('utf8');
  let end = out.length;
  while (end > 0 && out.charCodeAt(end - 1) === 0xfffd) end--;
  out = out.slice(0, end);
  return out;
}
// Controls other than tab and newline (C0 and C1), the bidirectional marks, embeddings, overrides and isolates, and the line and paragraph separators never reach a screen.
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const suggestionId = (sessionId: string, kind: Suggestion['kind'], r: QuestionRef, text: string): string =>
  `${kind}:${createHash('sha256').update(JSON.stringify([sessionId, kind, r.sectionId, r.questionId, text])).digest('hex').slice(0, 32)}`;
export function buildSuggestions(manifest: FinishManifest, facts: RepoFacts, readme: string | null, targets: SignalTargets, sessionId = ''): Suggestion[] {
  const limit = (r: QuestionRef): number | undefined => manifest.sections.find((s) => s.id === r.sectionId)?.questions.find((q) => q.id === r.questionId)?.max_bytes;
  const out: Suggestion[] = [];
  const phrases = factPhrases(facts);
  const fMax = targets.facts ? limit(targets.facts) : undefined;
  if (targets.facts && fMax !== undefined && phrases.length > 0) {
    const text = clampBytes(`${phrases.join('. ')}.`, fMax);
    out.push({ id: suggestionId(sessionId, 'facts', targets.facts, text), kind: 'facts', ...targets.facts, text, source: 'repo_signal' });
  }
  const rMax = targets.readme ? limit(targets.readme) : undefined;
  const excerpt = clampBytes((readme ?? '').replace(UNSAFE_CHARS, ''), Math.min(README_MAX_BYTES, rMax ?? 0)).trim();
  if (targets.readme && rMax !== undefined && excerpt !== '') out.push({ id: suggestionId(sessionId, 'readme', targets.readme, excerpt), kind: 'readme', ...targets.readme, text: excerpt, source: 'repo_signal' });
  return out;
}

export interface SignalsCtx extends InterviewCtx {
  manifests: (id: string, version: string) => FinishManifest | undefined;
  /** Opens a read-only client for one repository, minted with the `preview_read` purpose. Called only for a repository on the read-only App. */
  openReader: (access: RepoAccess) => Promise<SignalReader & { close?: () => void | Promise<void> }>;
}
export type SkipReason = 'no_repo' | 'not_connected' | 'write_app_only' | 'unreadable';
const NOTES: Record<SkipReason, string> = {
  no_repo: 'This interview has no repository, so there is nothing to suggest from.',
  not_connected: 'This repository is no longer connected, so there are no suggestions from it.',
  write_app_only: 'This repository is connected with write access only, so we skip suggestions from it.',
  unreadable: 'We could not read this repository just now, so there are no suggestions.',
};
export type SignalsResult = { kind: 'inferred'; facts: RepoFacts; suggestions: Suggestion[] } | { kind: 'skipped'; reason: SkipReason; note: string };
const skipped = (reason: SkipReason): SignalsResult => ({ kind: 'skipped', reason, note: NOTES[reason] });

/** The caller's own session and that session's repository, both named with the caller's account. Another account's or member's: nothing. */
async function sessionAndAccess(ctx: SignalsCtx, sessionId: string): Promise<{ s: InterviewSession; access: { owner: string; name: string; appKind: string } | null }> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const s = await load(client, ctx, sessionId, true);
    if (!s) throw new NotFoundError(`interview_sessions: no session ${sessionId}`);
    if (s.status !== 'active' && s.status !== 'capped') throw new SessionNotActiveError(s.status);
    if (s.repoId === null) return { s, access: null };
    const { rows } = await client.query<{ gh_owner: string | null; gh_name: string | null; app_kind: string }>(
      `SELECT r.gh_owner, r.gh_name, i.app_kind FROM repos r JOIN installations i ON i.account_id = r.account_id AND i.id = r.installation_id
        WHERE r.id = $1 AND r.account_id = $2 AND i.account_id = $2`,
      [s.repoId, accountId],
    );
    const r = rows[0];
    return { s, access: r ? { owner: r.gh_owner ?? '', name: r.gh_name ?? '', appKind: r.app_kind } : null };
  });
}

/**
 * The reads themselves, for a repository already known to be on the read-only App. Returns facts and suggestions, or a fixed note when a read fails.
 * Writes nothing and calls no model.
 */
export async function readRepoSignals(
  deps: Pick<SignalsCtx, 'openReader'>,
  repo: { owner: string; name: string; appKind: string },
  manifest: FinishManifest | undefined,
  targets: SignalTargets = {},
  sessionId = '',
): Promise<SignalsResult> {
  let reader: Awaited<ReturnType<SignalsCtx['openReader']>> | undefined;
  try {
    // Re-checked here, not trusted from the caller: only the read-only App is ever read through.
    if (repo.appKind !== 'team_readonly') return skipped('write_app_only');
    if (!OWNER_RE.test(repo.owner) || !NAME_RE.test(repo.name)) return skipped('unreadable');
    reader = await deps.openReader({ owner: repo.owner, name: repo.name, appKind: 'team_readonly', purpose: 'preview_read' });
    const go = <K extends SignalRead['kind']>(op: Extract<SignalRead, { kind: K }>): Promise<SignalResults[K]> => {
      assertAllowedRead(op);
      return reader!.read(op);
    };
    const languages = await go({ kind: 'languages' });
    const tree = (await go({ kind: 'root_tree' })) ?? [];
    const names = new Set(tree.filter((e) => e.type === 'file').map((e) => e.name));
    const files: Partial<Record<SignalFile, string>> = {};
    for (const name of SIGNAL_FILES) {
      if (!names.has(name)) continue;
      const text = await go({ kind: 'file', name });
      if (text !== null) files[name] = clampBytes(text, FILE_MAX_BYTES);
    }
    // The README is read only when a target will use it: the follow-up path names none and never needs it.
    const readmeName = targets.readme === undefined ? undefined : tree.find((e) => e.type === 'file' && README_NAME.test(e.name))?.name;
    const readme = readmeName === undefined ? null : await go({ kind: 'readme', name: readmeName });
    const facts = parseFacts({ languages, tree, files });
    return { kind: 'inferred', facts, suggestions: manifest ? buildSuggestions(manifest, facts, readme === null ? null : clampBytes(readme, README_MAX_BYTES), targets, sessionId) : [] };
  } catch {
    // fx-swallow-ok: a failed read answers with a fixed note; the error may carry repository text, so it is neither kept nor logged
    return skipped('unreadable');
  } finally {
    try {
      await reader?.close?.();
    } catch {
      // fx-swallow-ok: closing a read-only client has nothing to report
    }
  }
}

/**
 * Reads the caller's own session's repository and returns facts and suggestions, or a one-line note on why not.
 * A repository that is not on the read-only App is skipped before a client is opened (the write App has no read purpose here).
 */
export async function inferRepoSignals(ctx: SignalsCtx, input: { sessionId: string; targets?: SignalTargets }): Promise<SignalsResult> {
  const { s, access } = await sessionAndAccess(ctx, input.sessionId);
  if (s.repoId === null) return skipped('no_repo');
  // No installation row: the App was removed (`repos.installation_id` is set to NULL), which is not the same as a write-only connection.
  if (access === null) return skipped('not_connected');
  if (access.appKind !== 'team_readonly') return skipped('write_app_only');
  return readRepoSignals(ctx, access, ctx.manifests(s.manifestId, s.manifestVersion), input.targets, s.id);
}

/**
 * The person accepted a suggestion. The client names it by `suggestionId`, never by text: the suggestions are not stored, so they are read again here for this session and this one question, and only
 * an exact match is written, with the server's own text. An unknown, stale or other question's or session's id writes nothing. The answer is theirs from then on, recorded as coming from the repository.
 */
export async function acceptSuggestion(ctx: SignalsCtx, input: { sessionId: string; rev: number } & QuestionRef & { suggestionId: string }): Promise<InterviewSession> {
  const ref = { sectionId: input.sectionId, questionId: input.questionId };
  // Only an id of the exact `<kind>:<32 hex>` shape can match; anything else is refused before the repository is read.
  const m = /^(facts|readme):[0-9a-f]{32}$/.exec(input.suggestionId);
  if (!m) throw new InterviewValidationError('unknown_suggestion');
  const targets: SignalTargets = m[1] === 'facts' ? { facts: ref } : { readme: ref };
  const r = await inferRepoSignals(ctx, { sessionId: input.sessionId, targets });
  const hit = r.kind === 'inferred' ? r.suggestions.find((x) => x.id === input.suggestionId) : undefined;
  if (!hit) throw new InterviewValidationError('unknown_suggestion');
  return answerQuestion(ctx, { sessionId: input.sessionId, rev: input.rev, ...ref, text: hit.text, source: 'repo_signal', replace: true });
}
