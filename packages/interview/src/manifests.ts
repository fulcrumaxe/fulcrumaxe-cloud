import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { InterviewUnconfiguredError, type FinishManifest, type FinishManifestLookup } from './types.js';

/** Names the JSON file the deploy puts the templates in. The templates are private, so no file of this repository holds their text: the deploy writes it next to the build. */
export const MANIFEST_BUNDLE_ENV = 'FX_INTERVIEW_MANIFESTS_FILE';
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Manifest text is rendered raw into the PRD, so it is one non-empty line: no character `escapeAnswer` folds into a line break either. */
const line = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !/[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]/.test(v);
const bad = (): never => {
  throw new InterviewUnconfiguredError('the manifest bundle is not valid');
};

function parseManifest(raw: unknown): FinishManifest {
  if (!isObj(raw) || typeof raw.id !== 'string' || !ID.test(raw.id) || typeof raw.version !== 'string' || !ID.test(raw.version) || !Array.isArray(raw.sections) || raw.sections.length === 0) return bad();
  const seen = new Set<string>();
  const unique = (id: unknown): string => (typeof id === 'string' && id !== '' && !seen.has(id) ? (seen.add(id), id) : bad());
  const sections = raw.sections.map((s: unknown) => {
    if (!isObj(s) || !line(s.heading) || typeof s.required !== 'boolean' || !Array.isArray(s.questions) || s.questions.length === 0) return bad();
    const id = unique(s.id);
    const questions = s.questions.map((q: unknown) => {
      if (!isObj(q) || !line(q.prompt) || typeof q.max_bytes !== 'number' || !Number.isInteger(q.max_bytes) || q.max_bytes <= 0) return bad();
      if (q.why !== undefined && !line(q.why)) return bad();
      return { id: unique(q.id), prompt: q.prompt, ...(q.why === undefined ? {} : { why: q.why }), max_bytes: q.max_bytes };
    });
    return { id, heading: s.heading, required: s.required, questions };
  });
  if (raw.title !== undefined && !line(raw.title)) return bad();
  return { id: raw.id, version: raw.version, ...(raw.title === undefined ? {} : { title: raw.title }), sections };
}

/**
 * Reads the deploy-time manifest bundle: a JSON array of manifests (or `{ "manifests": [...] }`) at the path in FX_INTERVIEW_MANIFESTS_FILE.
 * Nothing is baked into the build, so it works from built output moved to another directory. With no path, no readable regular file, or a bundle that
 * does not parse, it throws InterviewUnconfiguredError, and its message never carries the file's content (the app says so in plain words).
 * The path is opened without following a symlink, and a file over 4 MiB is refused.
 */
export function loadManifests(env: Record<string, string | undefined> = process.env): FinishManifestLookup {
  const byKey = readBundle(env);
  return (id, version) => byKey.get(`${id}@${version}`);
}

/** One template as the start screen lists it: which one it is and its name, and none of its questions or sections. */
export interface ManifestSummary {
  id: string;
  version: string;
  title: string;
}

/** The deploy's templates by name, for a person choosing which interview to start. The same bundle and the same refusals as `loadManifests`; no template text but the title. */
export function listManifests(env: Record<string, string | undefined> = process.env): ManifestSummary[] {
  return [...readBundle(env).values()]
    .map((m) => ({ id: m.id, version: m.version, title: m.title ?? m.id }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
}

/**
 * Where a configured path is tried. An absolute path is used as it is. A relative one (the deploy passes `interview-bundle.json`, which Next's output
 * tracing packs next to the web app) is tried against the process directory first and then against `apps/web` under it: a function's working directory is
 * the monorepo root in some layouts and the app directory in others, and a path must not depend on which.
 */
export function bundleCandidates(path: string, cwd: string = process.cwd()): string[] {
  return isAbsolute(path) ? [path] : [join(cwd, path), join(cwd, 'apps', 'web', path)];
}

function openFirst(candidates: string[]): number {
  let last: unknown;
  for (const candidate of candidates) {
    try {
      // O_NONBLOCK so a pipe at the path cannot hold the open; the read is bounded by the cap whatever the file grows to.
      return openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      last = e;
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  throw last;
}

function readBundle(env: Record<string, string | undefined>): Map<string, FinishManifest> {
  const path = env[MANIFEST_BUNDLE_ENV];
  if (!path) throw new InterviewUnconfiguredError('no manifest bundle is configured');
  let text: string;
  let fd: number | undefined;
  try {
    fd = openFirst(bundleCandidates(path));
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    const buf = Buffer.alloc(MAX_BUNDLE_BYTES + 1);
    let n = 0;
    for (let r = 1; r > 0 && n <= MAX_BUNDLE_BYTES; n += r) r = readSync(fd, buf, n, MAX_BUNDLE_BYTES + 1 - n, null);
    if (n > MAX_BUNDLE_BYTES) throw new Error('over the cap');
    text = buf.toString('utf8', 0, n);
  } catch {
    throw new InterviewUnconfiguredError('the manifest bundle cannot be read');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new InterviewUnconfiguredError('the manifest bundle is not valid');
  }
  const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.manifests) ? json.manifests : bad();
  const byKey = new Map<string, FinishManifest>();
  for (const raw of list) {
    const m = parseManifest(raw);
    if (byKey.has(`${m.id}@${m.version}`)) bad();
    byKey.set(`${m.id}@${m.version}`, m);
  }
  return byKey;
}
