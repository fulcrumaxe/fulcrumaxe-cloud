import type { PoolClient } from 'pg';
import { compileOverlay } from '@fulcrumaxe/runner-protocol/planePush';

/**
 * A repository paired with a public one has private-only paths, and a paired change never edits them: the public push refuses such a file. So when the approved Spec needs a
 * change there, the public change can pass every review with that part never done. This reads what is left, from the Specs and the pairing on every read.
 *
 * Structure decides, never the wording of a sentence. A change is needed when the Spec's `private_files` or `private_work` list names a path on the private list, when
 * `acceptance_files` does, or when the "Left for a person (private paths ...)" paragraph has any content. A private path the Spec's text names that is in none of those,
 * and not in its `private_mentioned` list, is unclassified: it holds too, and is said to be unclear.
 *
 * A split item is read as a whole: every piece is held for what any of its Spec versions asks. Nothing is kept about which piece does what. The hold ends when a person
 * merges on GitHub, which records who merged and which commit; there is no button that clears it.
 */
export interface PrivateNeeds {
  /** Paths the Spec needs changed. */
  paths: string[];
  /** Paths the Spec names without classifying them. */
  unclear: string[];
  /** The paragraph has content but no private path could be read in it. */
  paragraph?: true;
  /** A Spec version that had to be read could not be. */
  unreadable?: true;
  /** A piece of a split item: what is named is what the whole item asks. */
  split?: true;
}

const MARK = /left for a person \(private paths[^)\n]*\)/i;
const METHOD = /\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)[ \t`*_"'([]+$/;
const TOKEN = /[A-Za-z0-9._@+*[\]/-]+/g;
/** A line that says only that there is nothing. */
const NOTHING = /^[^A-Za-z0-9]*(none|nothing|n\/a)[^A-Za-z0-9]*$/i;

const entries = (value: unknown): string[] => (Array.isArray(value) ? value.filter((e): e is string => typeof e === 'string' && e.trim() !== '') : []);
const clean = (token: string): string => token.trim().replace(/^(\.\/|\/)+/, '').replace(/[./\]]+$/, '');
const base = (path: string): string => path.split('/').pop()!;

/** Markdown that wraps a path in text. A `*` after a `/` or another `*` is a pattern, and stays. */
function unwrap(token: string): string {
  let out = token;
  for (let was = ''; was !== out; ) {
    was = out;
    out = out.replace(/^[[@*]+/, '').replace(/[.\]/]+$/, '').replace(/(?<![/*])\*+$/, '');
  }
  return out;
}

/** A spelling that starts with "/" is a route, unless its last segment has a file extension: then it may be a path written from the repository's root. */
const rooted = (form: string): string => (!form.startsWith('/') ? form : /\.[A-Za-z0-9]+$/.test(base(form)) ? form.replace(/^\/+/, '') : '');

/**
 * Each word of the text that could be a path, as the spellings it may be read as (markdown emphasis taken off one way or another). A word following an HTTP method is
 * a route, and so is one starting with "/" that names no file. Only text is normalised: the pairing's patterns and the Spec's lists are read as they are written.
 */
function tokens(text: string, repos: readonly string[]): string[][] {
  let t = text;
  for (const repo of repos) t = t.replace(new RegExp(`https?://(?:www\\.)?github\\.com/${repo.replace(/[.]/g, '\\.')}/(?:blob|tree)/[^/\\s)\\]]+/`, 'gi'), ' ');
  t = t.replace(/\\([_*[\]])/g, '$1').replace(/\\/g, '/');
  const out: string[][] = [];
  for (const m of t.matchAll(TOKEN)) {
    if (METHOD.test(t.slice(0, m.index))) continue;
    const word = unwrap(m[0].replace(/\/(\.?\/)+/g, '/'));
    // As written first (`_lib/` is a directory), then without emphasis on both sides, then on one.
    const forms = [word, word.replace(/^_+|_+$/g, ''), word.replace(/_+$/, ''), word.replace(/^_+/, '')].map(unwrap);
    const read = forms.map((f) => rooted(f.replace(/^(\.\/)+/, ''))).filter((f) => f !== '');
    if (read.length > 0) out.push([...new Set(read)]);
  }
  return out;
}

/** The lines of every "Left for a person" paragraph: what follows the mark on its line, and each line under it up to the next heading. */
function paragraphLines(body: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of body.split('\n')) {
    const mark = MARK.exec(line);
    let text = line;
    if (mark) {
      inside = true;
      text = line.slice(mark.index + mark[0].length);
    } else if (/^\s*#/.test(line)) inside = false;
    if (inside && /[A-Za-z0-9]/.test(text) && !NOTHING.test(text)) out.push(text);
  }
  return out;
}

export interface PrivateInput {
  overlayGlobs: readonly string[];
  body: string;
  acceptanceFiles: unknown;
  /** The Spec's lists of private work: `private_files` and `private_work`. */
  privateFiles: unknown;
  privateMentioned?: unknown;
  /** `owner/name` of the repositories a link to a file may point into. */
  repos?: readonly string[];
}

export function privateOnlyNeeds(input: PrivateInput): PrivateNeeds {
  const overlay = compileOverlay(input.overlayGlobs);
  const lines = paragraphLines(input.body);
  // A private list that cannot be read: nothing can be ruled out, so what the Spec says is left stands.
  if ('error' in overlay) return { paths: entries(input.privateFiles).map(clean), unclear: [], ...(lines.length > 0 ? { paragraph: true as const } : {}) };
  // A directory (with or without its slash) or a pattern is private when what it would hold is.
  const isPrivate = (entry: string) => {
    const at = entry.replace(/\*+/g, 'x');
    return overlay.match(at) || overlay.match(`${at}/x`);
  };
  const words = tokens(input.body, input.repos ?? []);
  const acceptance = entries(input.acceptanceFiles).map(clean).filter(isPrivate);
  const mentioned = entries(input.privateMentioned).map(clean);
  const listedRaw = entries(input.privateFiles);
  // A bare file name stands for the one known private path that ends in it.
  const known = [...input.overlayGlobs, ...acceptance, ...listedRaw.map(clean), ...mentioned, ...words.flat().filter((t) => t.includes('/') && isPrivate(t))]
    .filter((p) => p.includes('/') && !/[\s*[\]]/.test(p));
  const resolve = (forms: readonly string[]): string | null => {
    for (const token of forms) {
      if (!token.includes('/') && token.includes('.')) {
        const full = [...new Set(known.filter((p) => base(p) === token))];
        if (full.length === 1) return full[0]!;
      }
      if ((token.includes('/') || token.includes('.')) && isPrivate(token)) return token;
    }
    return null;
  };
  const found = (list: string[][]) => list.map(resolve).filter((p): p is string => p !== null);
  // A list entry is a path, or words with paths in them. One that names nothing private ("none", a public path) asks for nothing.
  const listed = listedRaw.flatMap((e) => (!/\s/.test(e.trim()) && isPrivate(clean(e)) ? [clean(e)] : found(tokens(e, input.repos ?? []))));
  const covers = (list: readonly string[], path: string) =>
    list.some((c) => {
      if (path === c || path.startsWith(`${c}/`) || (!c.includes('/') && base(path) === c)) return true;
      const pattern = compileOverlay([c]);
      return !('error' in pattern) && pattern.match(path);
    });
  const fromParagraph = lines.flatMap((l) => found(tokens(l, input.repos ?? [])));
  const paths = [...new Set([...listed, ...acceptance, ...fromParagraph])];
  const unclear = [...new Set(found(words))].filter((p) => !covers(paths, p) && !covers(mentioned, p));
  return { paths, unclear, ...(lines.length > 0 && fromParagraph.length === 0 ? { paragraph: true as const } : {}) };
}

const holds = (n: PrivateNeeds): boolean => n.paths.length + n.unclear.length > 0 || n.paragraph === true || n.unreadable === true;

interface VersionRow {
  overlay_globs: string[];
  code_repo: string;
  own_repo: string | null;
  piece: boolean;
  id: string | null;
  readable: boolean;
  chosen: boolean;
  body: string | null;
  acceptance_files: unknown;
  private_files: unknown;
  private_work: unknown;
  private_mentioned: unknown;
}

/**
 * The item's reading: null when its repository is not paired or nothing private is left. The Spec read is the item's own, and for a piece of a split item its parent's:
 * every version the change (any piece's) is pinned to or was built from, and the newest approved one (the newest of all when none is on record), so a later version
 * cannot drop the private work of an earlier one. A piece with no readable version, or a chosen one that was erased, is held.
 */
export async function readPrivateOnlyNeeds(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<PrivateNeeds | null> {
  const { rows } = await client.query<VersionRow>(
    `WITH item AS (
       SELECT id, account_id, repo_id, parent_id, (planned_pr_key IS NOT NULL AND follow_up_id IS NULL AND parent_id IS NOT NULL) AS piece
         FROM work_items WHERE account_id = $1 AND id = $2
     ), member AS (
       SELECT k.id, k.planned_pr_spec_version_id AS pinned FROM item i JOIN work_items k ON k.account_id = i.account_id
          AND (k.id = i.id OR (i.piece AND k.parent_id = i.parent_id AND k.planned_pr_key IS NOT NULL AND k.follow_up_id IS NULL))
     )
     SELECT rp.overlay_globs, rp.code_repo, r.gh_owner || '/' || r.gh_name AS own_repo, i.piece, sv.id, (sv.erased_at IS NULL) AS readable,
            coalesce(sv.id IN (SELECT pinned FROM member WHERE pinned IS NOT NULL)
              OR sv.id IN (SELECT a.spec_version_id FROM agent_runs a WHERE a.account_id = i.account_id AND a.work_item_id IN (SELECT id FROM member)
                                                               AND a.role = 'executor' AND a.status = 'succeeded' AND a.spec_version_id IS NOT NULL)
              OR sv.id = (SELECT p.spec_version_id FROM work_item_approvals p WHERE p.account_id = i.account_id AND p.spec_version_id IS NOT NULL
                             AND (p.work_item_id = i.parent_id OR p.work_item_id IN (SELECT id FROM member)) ORDER BY p.created_at DESC, p.id LIMIT 1), false) AS chosen,
            sv.body, sv.frontmatter -> 'acceptance_files' AS acceptance_files, sv.frontmatter -> 'private_files' AS private_files,
            sv.frontmatter -> 'private_work' AS private_work, sv.frontmatter -> 'private_mentioned' AS private_mentioned
       FROM item i
       JOIN repo_pairing rp ON rp.account_id = i.account_id AND rp.repo_id = i.repo_id
       JOIN repos r ON r.id = i.repo_id
       LEFT JOIN spec_versions sv ON sv.account_id = i.account_id AND sv.work_item_id = CASE WHEN i.piece THEN i.parent_id ELSE i.id END
      ORDER BY chosen DESC, sv.version DESC LIMIT 50`,
    [accountId, workItemId],
  );
  const first = rows[0];
  if (!first || (first.id === null && !first.piece)) return null;
  const chosen = rows.filter((r) => r.chosen);
  const read = chosen.length > 0 ? chosen : [first];
  const needs = read
    .filter((r) => r.id !== null && r.readable)
    .map((r) => privateOnlyNeeds({
      overlayGlobs: r.overlay_globs,
      body: r.body ?? '',
      acceptanceFiles: r.acceptance_files,
      privateFiles: [...entries(r.private_files), ...entries(r.private_work)],
      privateMentioned: r.private_mentioned,
      repos: [r.code_repo, ...(r.own_repo === null ? [] : [r.own_repo])],
    }));
  const paths = [...new Set(needs.flatMap((n) => n.paths))];
  const all: PrivateNeeds = {
    paths,
    unclear: [...new Set(needs.flatMap((n) => n.unclear))].filter((p) => !paths.includes(p)),
    ...(needs.some((n) => n.paragraph) ? { paragraph: true as const } : {}),
    ...(needs.length < read.length ? { unreadable: true as const } : {}),
  };
  if (!holds(all)) return null;
  return first.piece ? { ...all, split: true } : all;
}

/** The card's sentence, or null. */
export async function readPrivateHold(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<string | null> {
  const needs = await readPrivateOnlyNeeds(client, accountId, workItemId);
  if (!needs) return null;
  const { rows } = await client.query<{ code: string }>("SELECT code FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_status' ORDER BY seq DESC LIMIT 1", [accountId, workItemId]);
  return privateNeedsSentence(needs, { armed: rows[0]?.code === 'held_armed' });
}

const NAMED_MAX = 8;
/** Only the characters of a path are drawn; the list is cut with a count. */
function named(paths: readonly string[]): string {
  const safe = paths.map((p) => p.replace(/[^A-Za-z0-9._@+*[\]/-]/g, '?').slice(0, 200));
  return safe.length > NAMED_MAX ? `${safe.slice(0, NAMED_MAX).join(', ')} and ${safe.length - NAMED_MAX} more` : safe.join(', ');
}

/** The card's words. `armed`: the app left the merge status unset because GitHub's own auto-merge was on when it last looked. */
export function privateNeedsSentence(needs: PrivateNeeds, state: { armed?: boolean } = {}): string {
  const parts = ['Do not count this as finished yet.'];
  if (needs.paths.length > 0) parts.push(`The approved Spec also asks for changes to ${named(needs.paths)} in the private repository, which this change does not make.`);
  if (needs.paragraph) parts.push('The approved Spec leaves work for a person in the private repository, which this change does not make.');
  if (needs.unclear.length > 0) parts.push(`The Spec names ${named(needs.unclear)}, which only the private repository holds, and it is unclear whether a change is needed there.`);
  if (needs.unreadable) parts.push('A version of the Spec could not be read, so it cannot be ruled out that private work is left.');
  if (needs.split) parts.push('This is what the whole split item asks: an earlier piece may already have done it.');
  parts.push('Make any change still needed there, then merge on GitHub. A person merging there is how this ends: GitHub records who merged and which commit. There is no button to clear it, on purpose.');
  if (state.armed) parts.push("GitHub's auto-merge was on for this pull request when the app last checked, so the app did not set its merge status. Turn auto-merge off, then merge by hand.");
  return parts.join(' ');
}
