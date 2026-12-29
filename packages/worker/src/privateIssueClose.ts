/**
 * The branch cleanup sweep's third job: close the private issue of a paired item once its public pull request merged.
 *
 * The public pull request cannot close it (it is another repository, and its text names no private issue), so the app does. Which issue: the number on the
 * item's own row, in the item's own repository. Never a title, a body link or a search. The caller decides that the public pull request merged.
 */
import { InstallationHttpError, InstallationTokenError } from "@fx/github";
import { PrCloseError, type PrCloseHttp } from "./privatePrClose.js";

/** Opens the client that reads and closes one issue of this repository (apps/web binds it: `issues: write` on the one repository and those two calls only). */
export type IssueCloseOpen = (target: { repoId: string; owner: string; name: string }) => Promise<PrCloseHttp & { close?(): Promise<void> }>;

export type IssueCloseOutcome = "private_issue_closed" | "private_issue_already_closed" | "private_issue_not_found";

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** GitHub's answer that the app may not have this issue: not passing trouble. Still a `PrCloseError`, so a caller that only retries is unchanged. */
class IssueRefused extends PrCloseError {
  constructor() {
    super("github_unavailable");
  }
}

const RATE_LIMIT_RE = /rate limit/i;
const rateLimited = (body: unknown): boolean => isObj(body) && typeof body.message === "string" && RATE_LIMIT_RE.test(body.message);
const refusal = (res: { status: number; body: unknown }): PrCloseError => ([403, 404, 410].includes(res.status) && !rateLimited(res.body) ? new IssueRefused() : new PrCloseError("github_unavailable"));

/**
 * Whether `closePrivateIssue` failed for a reason that will not pass: GitHub refuses the app this issue, the issue moved, or the app is no longer installed on the
 * repository or lost the right. Everything else (GitHub's 5xx, a rate limit, the network, a slow token) is worth asking again.
 */
export function issueCloseIsFinal(error: unknown): boolean {
  if (error instanceof IssueRefused) return true;
  if (error instanceof InstallationHttpError) return error.reason === "no_installation" || error.reason === "redirect_refused";
  if (!(error instanceof InstallationTokenError)) return false;
  const cause = error.cause as { status?: unknown; ghMessage?: unknown } | undefined;
  return [403, 404, 422].includes(cause?.status as number) && !RATE_LIMIT_RE.test(typeof cause?.ghMessage === "string" ? cause.ghMessage : "");
}

export async function closePrivateIssue(open: IssueCloseOpen, t: { repo: { id: string; owner: string; name: string }; number: number }): Promise<IssueCloseOutcome> {
  if (!OWNER_RE.test(t.repo.owner) || !NAME_RE.test(t.repo.name) || !Number.isSafeInteger(t.number) || t.number <= 0) throw new PrCloseError("malformed");
  const http = await open({ repoId: t.repo.id, owner: t.repo.owner, name: t.repo.name });
  try {
    const path = `/repos/${t.repo.owner}/${t.repo.name}/issues/${t.number}`;
    const got = await http.request({ method: "GET", path });
    // Deleted (410) or never there (404): there is nothing of ours to close. A moved issue (301) never arrives: the client refuses redirects, so it is tried and given up.
    if (got.status === 404 || got.status === 410) return "private_issue_not_found";
    if (got.status !== 200) throw refusal(got);
    if (!isObj(got.body) || got.body.number !== t.number) throw new PrCloseError("malformed");
    // A pull request answers on the issues path too; it is not an issue to close.
    if (got.body.pull_request !== undefined) return "private_issue_not_found";
    if (got.body.state === "closed") return "private_issue_already_closed";
    if (got.body.state !== "open") throw new PrCloseError("malformed");
    const res = await http.request({ method: "PATCH", path, body: { state: "closed", state_reason: "completed" } });
    if (res.status !== 200) throw refusal(res);
    if (!isObj(res.body) || res.body.number !== t.number || res.body.state !== "closed") throw new PrCloseError("malformed");
    return "private_issue_closed";
  } finally {
    // The token lapses at GitHub's own expiry if the revoke fails.
    await http.close?.().catch(() => undefined); // fx-swallow-ok: see above
  }
}
