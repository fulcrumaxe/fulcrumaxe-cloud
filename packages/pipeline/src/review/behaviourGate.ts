/**
 * What a review round does with the tester's list of behaviours: what GitHub says about the reviewed commit, what the list does not show, and whether this is the
 * item's one time to send it to a fix round. A GitHub read that fails says nothing: it is never a gap.
 */
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { classifyCriteria } from "@fx/core/src/verify/criteria.js";
import { parseSpecCriteria } from "@fx/core/src/verify/journeys.js";
import { BEHAVIOUR_GAPS_CODE, BEHAVIOURS_ASKED_KEY, DOC_PATH, findGaps, readBehaviours, TEST_PATH, type Gap } from "@fx/core/src/work-items/behaviourList.js";
import { specOfItemSql } from "@fx/core/src/work-items/stages.js";
import type { GitHubHttp } from "../build/githubMergePort.js";
import { listChangedFiles } from "./githubReads.js";
import type { GatheredVerdict } from "./verdicts.js";

export interface BehaviourFacts {
  /** A path's text, false when the commit has no such file. A path that is absent here, or null, could not be read. */
  files: ReadonlyMap<string, string | false | null>;
  hasTests: boolean;
  docsOnly: boolean;
}

export interface BehaviourSource {
  read(input: { accountId: string; workItemId: string; prNumber: number; headSha: string; paths: readonly string[] }): Promise<BehaviourFacts>;
}


/** How long the reads of one round may take together. What is not answered by then is "not known". */
const READS_MAX_MS = 60_000;

/** The reads, on a client already opened for the item's repository. */
export async function readBehaviourFacts(http: GitHubHttp, repo: { owner: string; name: string }, input: { prNumber: number; headSha: string; paths: readonly string[] }, maxMs = READS_MAX_MS): Promise<BehaviourFacts> {
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const deadline = Date.now() + maxMs;
  // `path` is built inside the guard: a name with a broken character cannot be encoded, and says nothing about the other reads.
  const get = async (path: () => string, query: Record<string, string | number>) => {
    const leftMs = deadline - Date.now();
    if (leftMs <= 0) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), leftMs)));
      return await Promise.race([http.request({ method: "GET", path: `${base}${path()}`, query }), late]);
    } catch {
      // fx-swallow-ok: a read that fails is "not known", and nothing is said about what it would have answered
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const changed = await listChangedFiles(http, { ...repo, pr: input.prNumber }).catch(() => null);
  const paths = changed?.ok ? changed.files.map((f) => f.path) : [];
  const docsOnly = changed?.ok === true && !changed.truncated && paths.length > 0 && paths.every((p) => DOC_PATH.test(p));
  let hasTests = paths.some((p) => TEST_PATH.test(p));
  // The commit's file names, read once and only where needed; null where they could not be read.
  let listing: Promise<{ paths: string[]; whole: boolean } | null> | undefined;
  const tree = () =>
    (listing ??= (async () => {
      const res = await get(() => `/git/trees/${input.headSha}`, { recursive: 1 });
      const body = res?.status === 200 ? (res.body as { tree?: unknown; truncated?: unknown }) : undefined;
      if (!Array.isArray(body?.tree)) return null;
      const names = body.tree.flatMap((e: { path?: unknown; type?: unknown }) => (e?.type !== "tree" && typeof e?.path === "string" ? [e.path] : []));
      return { paths: names, whole: body.truncated !== true };
    })());
  if (!hasTests && !docsOnly) hasTests = (await tree())?.paths.some((p) => TEST_PATH.test(p)) === true;
  const fileAt = async (path: string): Promise<string | false | null> => {
    const res = await get(() => `/contents/${path.split("/").map(encodeURIComponent).join("/")}`, { ref: input.headSha });
    const body = res?.status === 200 ? (res.body as { type?: unknown; content?: unknown; encoding?: unknown }) : null;
    if (res?.status === 404 || (body !== null && (Array.isArray(body) || body.type !== "file"))) return false;
    // A file too large to be sent carries no content: it exists, and its text is not known.
    return body !== null && body.encoding === "base64" && typeof body.content === "string" ? Buffer.from(body.content, "base64").toString("utf8") : null;
  };
  const files = new Map<string, string | false | null>();
  for (const path of new Set(input.paths)) {
    let found = await fileAt(path);
    // In a repository of several packages a path is often written from the package: the one file that ends in it is meant. Missing only where the whole tree has
    // none; several, or a tree that is not whole, is not known.
    if (found === false) {
      const all = await tree();
      const ending = all?.paths.filter((p) => p.endsWith(`/${path}`)) ?? [];
      if (all === null || !all.whole || ending.length > 1) found = null;
      else if (ending.length === 1) found = await fileAt(ending[0]!);
    }
    files.set(path, found);
  }
  return { files, hasTests, docsOnly };
}

export interface RoundGaps {
  runId: string;
  gaps: Gap[];
  /** The list was asked for after the answer: its gaps never cost a fix round. */
  asked: boolean;
}

/** What the tester's list of this round does not show; with no list, no gaps (the person is only told). Null where there is nothing to say (no tester verdict, a documents-only change, or nothing missing). */
export async function readRoundGaps(
  pool: Pool,
  source: BehaviourSource,
  input: { accountId: string; workItemId: string; prNumber: number; headSha: string; verdicts: readonly GatheredVerdict[] },
  /** Criterion numbers the tester left to another planned part (partContext.ts): no test of them is asked of this one. */
  leftToParts: ReadonlySet<number> = new Set(),
): Promise<RoundGaps | null> {
  const tester = input.verdicts.find((v) => v.role === "acceptance-tester" && !v.unverifiable && !v.noVerdict && !v.incomplete && !v.environmentFailure && (v.verdict === "pass" || v.verdict === "needs-fix"));
  if (tester === undefined) return null;
  const read = await withTenant(pool, input.accountId, async (client) => {
    const run = await client.query<{ envelope: Record<string, unknown> | null }>("SELECT envelope FROM agent_runs WHERE account_id = $1 AND id = $2", [input.accountId, tester.runId]);
    const spec = await client.query<{ body: string }>(
      `SELECT sv.body FROM work_items w JOIN spec_versions sv ON sv.account_id = w.account_id AND sv.erased_at IS NULL AND ${specOfItemSql("sv", "w")}
        WHERE w.id = $2 AND w.account_id = $1 ORDER BY sv.version DESC LIMIT 1`,
      [input.accountId, input.workItemId],
    );
    return { envelope: run.rows[0]?.envelope ?? null, spec: spec.rows[0]?.body ?? null };
  });
  const list = readBehaviours(read.envelope);
  const paths = (list ?? []).flatMap((b) => (b.test !== null && !b.test.file.startsWith("/") && !b.test.file.split("/").includes("..") ? [b.test.file] : []));
  const facts = await source.read({ accountId: input.accountId, workItemId: input.workItemId, prNumber: input.prNumber, headSha: input.headSha, paths }).catch((): BehaviourFacts => ({ files: new Map(), hasTests: false, docsOnly: false }));
  if (facts.docsOnly) return null;
  const criteria = parseSpecCriteria(read.spec);
  const gaps = findGaps({
    list,
    criteria: criteria.length,
    screenCriteria: new Set(classifyCriteria(criteria).filter((c) => c.kind === "visible").map((c) => c.n)),
    hasTests: facts.hasTests,
    file: (path) => facts.files.get(path) ?? null,
  }).filter((g) => g.criterion === null || !leftToParts.has(g.criterion));
  return gaps.length > 0 || list === null ? { runId: tester.runId, gaps, asked: read.envelope?.[BEHAVIOURS_ASKED_KEY] === true } : null;
}

/**
 * The item's one time: "open", "taken" by another run, or "this" where this same run on this same commit took it, with the gaps stored then. A replayed step must
 * then turn the pass again from those, whatever rounds are left and whatever can be read by now: the merge gate reads the same record.
 */
export async function onceForItem(pool: Pool, accountId: string, workItemId: string, headSha: string, runId: string): Promise<{ state: "open" | "taken" } | { state: "this"; codes: string[] }> {
  return withTenant(pool, accountId, async (client: PoolClient) => {
    const { rows } = await client.query<{ head_sha: string | null; run_id: string | null; reasons: string[] }>(
      "SELECT head_sha, run_id, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_verdicts' AND dedupe_key = $3",
      [accountId, workItemId, BEHAVIOUR_GAPS_CODE],
    );
    if (rows.length === 0) return { state: "open" };
    return rows[0]!.head_sha === headSha && rows[0]!.run_id === runId ? { state: "this", codes: rows[0]!.reasons } : { state: "taken" };
  });
}
