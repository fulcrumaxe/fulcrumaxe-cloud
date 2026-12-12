import type { Pool } from "pg";
import { validateBundle, type AppManifest } from "@fx/app-manifest";
import { AppCatalog, appCatalogCode } from "@fx/db/src/appCatalog.js";
import { PgBundleStore } from "@fx/db/src/appBlobs.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { readAppBundleAtCommit, type RepoTreeSource } from "@fx/github";
import { readAppLimitAccount } from "@fx/core/src/onboarding/engineBilling.js";
import { customAppLimitFor } from "@fx/spend";

/**
 * D#473 FA-10b1: the worker's half of a runner-signed app publish. The route (FA-10b2) has verified the signature and the message; the account and runner it passes are
 * the verified ones. This reads the app folder at the exact commit through the account's own repository (so the repository must be one of this account's: a row the
 * database checks again), validates the bundle, stores the blobs and makes a PENDING version through `app_publish_from_runner` (migration 1175) in one transaction, so a
 * refusal leaves nothing behind. Nothing here approves, installs or changes scopes; that is the owner's, in the shell.
 *
 * Refusals are named and carry no file content: the reader's and the bundle's codes, plus the database's (`repo_not_connected`, `runner_owner_inactive`,
 * `app_limit_reached`, ...) and `runner_refused` for an unknown, revoked or foreign runner.
 */
export interface RunnerAppPublishInput {
  accountId: string;
  runnerId: string;
  repoId: string;
  commitSha: string;
  appPath: string;
}
export type RunnerAppPublishResult =
  | { kind: "published"; appId: string; versionId: string; created: boolean; versionHash: string }
  | { kind: "refused"; code: string };

export interface RunnerAppPublishDeps {
  /** The app_user pool: every call runs as a tenant, as any account member's would. */
  pool: Pool;
  /** The connected repository's code-host name, or null when the account has no such repository. */
  resolveRepo(accountId: string, repoId: string): Promise<{ owner: string; name: string } | null>;
  /** A `repo_map` tree source for that repository (contents:read, one repository). */
  openTree(repo: { accountId: string; repoId: string; owner: string; name: string }): Promise<Pick<RepoTreeSource, "treeChecked" | "blobBytes">>;
  /** The plan limit on apps. The one seam over `customAppLimitFor`; it reads the account through `readAppLimitAccount`, the same read the backend routes use (FU-571: an Engine-only account reads the entry tier's figure). */
  limitFor(accountId: string): Promise<number>;
}

/** The default limit: the account's plan figure, 0 unless it carries a paid hosted plan or a paying Engine plan (`customAppLimitFor`). */
export const appLimitFromAccount = (pool: Pick<Pool, "connect">) => async (accountId: string): Promise<number> =>
  withTenant(pool as Pool, accountId, async (client) => {
    const account = await readAppLimitAccount(client, accountId);
    return account ? customAppLimitFor(account) : 0;
  });

export async function publishAppFromRunner(deps: RunnerAppPublishDeps, input: RunnerAppPublishInput): Promise<RunnerAppPublishResult> {
  const refused = (code: string): RunnerAppPublishResult => ({ kind: "refused", code });
  const repo = await deps.resolveRepo(input.accountId, input.repoId);
  if (!repo) return refused("repo_not_connected");
  const source = await deps.openTree({ accountId: input.accountId, repoId: input.repoId, ...repo });
  const read = await readAppBundleAtCommit(source, input.commitSha, input.appPath);
  if (!read.ok) return refused(read.code);
  const checked = validateBundle(read.manifest, read.files);
  if (!checked.ok) return refused(checked.code);
  const limit = await deps.limitFor(input.accountId);
  const bytes = new Map(read.files.map((f) => [f.path, f.bytes]));
  try {
    const out = await withTenant(deps.pool, input.accountId, async (client) => {
      await client.query("SELECT set_config('app.runner_id', $1, true)", [input.runnerId]);
      const store = new PgBundleStore(client);
      for (const f of checked.files) await store.put(bytes.get(f.path)!, f.contentType);
      return await new AppCatalog(client).publishFromRunner({ repoId: input.repoId, path: input.appPath, commit: input.commitSha, manifest: checked.manifest as AppManifest, bundleSha256: checked.versionHash, files: checked.files, limit });
    });
    return { kind: "published", ...out, versionHash: checked.versionHash };
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === "42501") return refused("runner_refused");
    const code = appCatalogCode(e);
    if (code) return refused(code);
    throw e;
  }
}

/** The worker method behind `POST /api/runner/app-publish`. One method; the runner login's pool is captured here and never exposed. */
export interface RunnerAppPublishFacade {
  /** False when no tree reader was supplied: the route answers 503 BEFORE it spends the account's hourly slot. */
  appPublishReady(): boolean;
  appPublish(input: RunnerAppPublishInput): Promise<RunnerAppPublishResult>;
}

/**
 * `openTree` is the one outside dependency (apps/web supplies the live `repo_map` reader). Without it every publish is refused `not_configured`, which the route answers 503: nothing is read or written.
 * The repository's name is read from the account's own row, so a repository id of another account resolves to nothing.
 */
export function createRunnerAppPublishFacade(runnerPool: Pool, openTree?: RunnerAppPublishDeps["openTree"]): RunnerAppPublishFacade {
  return {
    appPublishReady: () => openTree !== undefined,
    appPublish: async (input) => {
      if (!openTree) return { kind: "refused", code: "not_configured" };
      return publishAppFromRunner(
        {
          pool: runnerPool,
          openTree,
          limitFor: appLimitFromAccount(runnerPool),
          resolveRepo: (accountId, repoId) =>
            withTenant(runnerPool, accountId, async (client) => {
              const { rows } = await client.query<{ gh_owner: string | null; gh_name: string | null }>("SELECT gh_owner, gh_name FROM repos WHERE id = $1 AND account_id = $2", [repoId, accountId]);
              const r = rows[0];
              return r?.gh_owner && r.gh_name ? { owner: r.gh_owner, name: r.gh_name } : null;
            }),
        },
        input,
      );
    },
  };
}
