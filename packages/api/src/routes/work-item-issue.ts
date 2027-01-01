import type { PoolClient } from "pg";
import { z } from "zod";
import { withTenant } from "@fx/db/src/withTenant.js";
import { assertSurfaceOn } from "@fx/features/src/surfaceGuard.js";
import { hasRefusedShape } from "@fulcrumaxe/runner-protocol/redact";
import { SEARCH_LAG_MS, claimOpenedIssue, giveBackLostIssue,issueBodySha, issueText, recordOpenedIssue, releaseOpenedIssue, retextOpenedIssue, storedIssueNumbers } from "@fx/core/src/work-items/openedIssue.js";
import { cleanWorkItemTitle } from "@fx/core/src/work-items/title.js";
import { ApiError } from "../errors.js";
import type { RouteEntry } from "../registry.js";
import { UUID_RE, notFound } from "./run-actions.js";

/**
 * A work item with no GitHub issue gets one when a person asks (migration 1276). GET answers what would be posted and whether the repository is public; POST posts
 * exactly the title and body it is given, once per item. The issue's number lives in its own columns, never in `gh_number`: the item works as before whatever
 * GitHub answers.
 */

interface IssueHttp {
  request(req: { method: "GET" | "POST"; path: string; query?: Record<string, string | number>; body?: unknown }): Promise<{ status: number; body: unknown }>;
  close?(): Promise<void>;
}

/** The seam apps/web's catch-all installs. Without it both routes answer 503. */
export const workItemIssueDeps: {
  open: ((target: { repoId: string; owner: string; name: string }) => Promise<IssueHttp>) | null;
  /** The logins our apps open issues under: the only authors a lost press is looked for by. */
  botLogins: () => Promise<readonly string[]>;
  now: () => Date;
} = { open: null, botLogins: async () => [], now: () => new Date() };

const TITLE_MAX = 256;
const BODY_MAX = 60_000;
const DONE_STAGES: ReadonlySet<string> = new Set(["merged", "closed", "closed_unmerged"]);

const paramsSchema = z.object({ id: z.string() });
const bodySchema = z
  .object({
    title: z.string().min(1).max(TITLE_MAX),
    body: z.string().max(BODY_MAX),
    public: z.boolean().describe("Whether the person was told the repository is public, as the preview said. Refused when GitHub says otherwise."),
  })
  .strict();
const responseSchema = z.object({
  state: z.enum(["offered", "posting", "open", "closed", "not_offered"]).describe("offered: a person can ask for the issue; posting: a press has no answer from GitHub yet; open or closed: the platform opened it; not_offered: the item has its own issue, or is finished, or is a planned part."),
  number: z.number().int().nullable(),
  url: z.string().nullable(),
  public: z.boolean().nullable().describe("Whether the repository is public; null when GitHub did not say, or nothing is offered."),
  title: z.string().nullable(),
  body: z.string(),
});
type Answer = z.infer<typeof responseSchema>;

interface Item {
  repo_id: string | null;
  owner: string | null;
  name: string | null;
  title: string | null;
  stage: string;
  gh_number: string | null;
  planned_pr_key: string | null;
  state: "posting" | "open" | "closed" | null;
  number: number | null;
}

type Ctx = Parameters<RouteEntry["handler"]>[0];

async function readItem(ctx: Ctx, id: string): Promise<Item> {
  if (!UUID_RE.test(id)) throw notFound();
  const row = await withTenant(ctx.pool, ctx.principal.accountId, async (client) => {
    const { rows } = await client.query<Item>(
      `SELECT w.repo_id, r.gh_owner AS owner, r.gh_name AS name, w.title, w.stage, w.gh_number::text AS gh_number, w.planned_pr_key,
              w.opened_issue_state AS state, w.opened_issue_number AS number
         FROM work_items w LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
        WHERE w.account_id = $1 AND w.id = $2`,
      [ctx.principal.accountId, id],
    );
    return rows[0];
  });
  if (!row) throw notFound();
  return row;
}

const offered = (item: Item): item is Item & { repo_id: string; owner: string; name: string } =>
  item.gh_number === null && item.planned_pr_key === null && !DONE_STAGES.has(item.stage) && item.repo_id !== null && item.owner !== null && item.name !== null;

const made = (item: Item & { owner: string | null; name: string | null }): Answer => ({
  state: item.state === "closed" ? "closed" : "open",
  number: item.number,
  url: item.owner && item.name ? `https://github.com/${item.owner}/${item.name}/issues/${item.number}` : null,
  public: null,
  title: null,
  body: "",
});

const nothing = (): Answer => ({ state: "not_offered", number: null, url: null, public: null, title: null, body: "" });

const unanswered = () => new ApiError(502, "github_unavailable", "GitHub did not answer. Nothing is posted twice: press again in a few minutes and the issue is looked for first.");

/** Whether the repository is public, as GitHub says now; null when it did not say. */
async function isPublic(http: IssueHttp, owner: string, name: string): Promise<boolean | null> {
  try {
    const res = await http.request({ method: "GET", path: `/repos/${owner}/${name}` });
    const hidden = (res.body as { private?: unknown } | null)?.private;
    return res.status === 200 && typeof hidden === "boolean" ? !hidden : null;
  } catch {
    // fx-swallow-ok: not knowing is an answer here; nothing is posted without it.
    return null;
  }
}

/** The issues that could be that of a press that never got its answer: opened by one of our apps, with the text of that press. */
async function findLost(http: IssueHttp, owner: string, name: string, lost: { since: Date; title: string; bodySha: string }): Promise<number[]> {
  // Five minutes of clock difference between GitHub and us.
  const since = new Date(lost.since.getTime() - 5 * 60_000).toISOString();
  const logins = await workItemIssueDeps.botLogins();
  if (logins.length === 0) throw unanswered();
  const found: number[] = [];
  for (const creator of logins) {
    const res = await http.request({ method: "GET", path: `/repos/${owner}/${name}/issues`, query: { state: "all", creator, since, per_page: 100 } });
    if (res.status !== 200 || !Array.isArray(res.body)) throw unanswered();
    for (const issue of res.body as { number?: unknown; title?: unknown; body?: unknown; pull_request?: unknown }[]) {
      if (issue.pull_request != null || !Number.isSafeInteger(issue.number)) continue;
      if (issueText(String(issue.title ?? "")) === lost.title && issueBodySha(typeof issue.body === "string" ? issue.body : "") === lost.bodySha) found.push(issue.number as number);
    }
  }
  return found;
}

async function press(ctx: Ctx, id: string, input: z.infer<typeof bodySchema>): Promise<Answer> {
  const accountId = ctx.principal.accountId;
  const item = await readItem(ctx, id);
  if (item.number !== null) return made(item);
  if (!offered(item)) throw new ApiError(409, "issue_not_offered", "this item can't get a GitHub issue of its own");
  if (workItemIssueDeps.open === null) throw new ApiError(503, "github_unavailable", "GitHub is not available here");

  const text = { title: issueText(input.title), body: issueText(input.body) };
  if (text.title === "" || text.title.includes("\n")) throw new ApiError(422, "validation_failed", "request failed validation", [{ path: "title", code: "invalid" }]);
  await assertSurfaceOn(ctx.pool, accountId, "pipeline", "work_item_issue_open");

  const tx = <T>(fn: (client: PoolClient) => Promise<T>) => withTenant(ctx.pool, accountId, fn);
  const http = await workItemIssueDeps.open({ repoId: item.repo_id, owner: item.owner, name: item.name }).catch(() => {
    throw unanswered();
  });
  try {
    const visible = await isPublic(http, item.owner, item.name);
    if (visible === null) throw unanswered();
    if (visible !== input.public) throw new ApiError(409, "issue_visibility_changed", visible ? "the repository is public: read the text again, knowing anyone can see it" : "the repository is no longer public: read the text again");
    if (visible && (hasRefusedShape(text.title) || hasRefusedShape(text.body))) {
      throw new ApiError(422, "issue_text_refused", "the text looks like it holds a password, key or token, and the repository is public: take it out and try again");
    }

    const now = workItemIssueDeps.now();
    const claim = await tx((client) => claimOpenedIssue(client, accountId, id, text, now));
    if (claim.outcome === "exists") return made(await readItem(ctx, id));
    if (claim.outcome === "busy") throw new ApiError(409, "issue_busy", "this issue is being opened now");
    if (claim.outcome === "not_offered") throw new ApiError(409, "issue_not_offered", "this item can't get a GitHub issue of its own");
    if (claim.outcome === "lost") {
      const matching = await findLost(http, item.owner, item.name, claim).catch(async () => {
        await tx((client) => giveBackLostIssue(client, accountId, id, now));
        throw unanswered();
      });
      // Another item may have been asked for with the same words: its issue is its own.
      const taken = await tx((client) => storedIssueNumbers(client, accountId, item.repo_id, matching));
      const found = matching.find((n) => !taken.has(n));
      if (found !== undefined) {
        await tx((client) => recordOpenedIssue(client, accountId, id, found));
        return made(await readItem(ctx, id));
      }
      if (now.getTime() - claim.since.getTime() < SEARCH_LAG_MS) {
        await tx((client) => giveBackLostIssue(client, accountId, id, now));
        throw new ApiError(409, "issue_not_listed_yet", "GitHub may not list the first issue yet, so nothing was posted: try again ten minutes after the first try");
      }
      // The first issue's delivery may have stored its number while GitHub was being searched: then there is nothing to post.
      if (!(await tx((client) => retextOpenedIssue(client, accountId, id, text, now)))) return made(await readItem(ctx, id));
    }

    // From here the press stays held unless GitHub says no: an answer that never came may still have made the issue.
    const res = await http.request({ method: "POST", path: `/repos/${item.owner}/${item.name}/issues`, body: text }).catch(() => {
      throw unanswered();
    });
    const number = (res.body as { number?: unknown } | null)?.number;
    if (res.status === 201 && Number.isSafeInteger(number)) {
      await tx((client) => recordOpenedIssue(client, accountId, id, number as number));
      return made(await readItem(ctx, id));
    }
    if (res.status >= 400 && res.status < 500) {
      await tx((client) => releaseOpenedIssue(client, accountId, id));
      throw new ApiError(409, "github_refused", "GitHub refused to open the issue: check that issues are turned on for the repository and that the app may write them. The item is as before.");
    }
    throw unanswered();
  } finally {
    await http.close?.();
  }
}

export const workItemIssueRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/work-items/{id}/github-issue",
    operationId: "getWorkItemGithubIssue",
    summary: "What a GitHub issue for a work item would say",
    description:
      "Session only, owner or admin. For an item with no GitHub issue: the suggested title (the item's own), an empty body, and whether the repository is public. For one the platform already opened an issue for: its number and link. 404 for an unknown item.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    paramsSchema,
    responseSchema,
    extraResponses: { "403": "Error `insufficient_role` (owner or admin only).", "404": "No such work item in this account." },
    async handler(ctx, input) {
      const item = await readItem(ctx, input.params.id!);
      if (item.number !== null) return made(item);
      if (!offered(item)) return nothing();
      let visible: boolean | null = null;
      if (workItemIssueDeps.open !== null) {
        const http = await workItemIssueDeps.open({ repoId: item.repo_id, owner: item.owner, name: item.name }).catch(() => null);
        if (http !== null) {
          try {
            visible = await isPublic(http, item.owner, item.name);
          } finally {
            await http.close?.();
          }
        }
      }
      // A press still waiting for GitHub is said as such; pressing again looks for its issue first.
      return { state: item.state === "posting" ? ("posting" as const) : ("offered" as const), number: null, url: null, public: visible, title: cleanWorkItemTitle(item.title), body: "" };
    },
  },
  {
    method: "POST",
    path: "/api/v1/work-items/{id}/github-issue",
    operationId: "openWorkItemGithubIssue",
    summary: "Open a GitHub issue for a work item that has none",
    description:
      "Session only, owner or admin; a token is refused. Posts exactly `title` and `body` (line endings as `\\n`, outer space cut). One issue per item: two presses at once, or a second press, never make two. " +
      "A press whose answer from GitHub never came is held for two minutes (`issue_busy`); the next press looks for that issue before posting, and where it finds none within ten minutes of the first post it posts nothing (`issue_not_listed_yet`). " +
      "409 `issue_not_offered`, `issue_busy`, `issue_not_listed_yet`, `issue_visibility_changed` or `github_refused` (the item is as before);422 `issue_text_refused` (a public repository and a secret-shaped text) or `validation_failed`; 502 or 503 `github_unavailable`.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "optional",
    rateClass: "write",
    paramsSchema,
    bodySchema,
    responseSchema,
    extraResponses: {
      "403": "Error `insufficient_role` (owner or admin only).",
      "404": "No such work item in this account.",
      "409": "Error `issue_not_offered`, `issue_busy`, `issue_not_listed_yet`, `issue_visibility_changed` or `github_refused`.",
      "422": "Error `issue_text_refused` or `validation_failed`.",
      "502": "Error `github_unavailable`.",
      "503": "Error `github_unavailable`.",
    },
    async handler(ctx, input) {
      return press(ctx, input.params.id!, input.body as z.infer<typeof bodySchema>);
    },
  },
];
