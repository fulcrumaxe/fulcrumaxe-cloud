import type { PoolClient } from 'pg';
import { NotFoundError } from '../tenancy/errors.js';
import { assertUuid, inSession, type MemoryCtx } from './index.js';
import { formatMemoryAge, formatMemoryTitle } from './format.js';

/**
 * D#601 memory sync: what the Memory app shows about the machines that sync memories. Three reads and one write, all named by the account of the session (on top of row security):
 *  - `serverNamesOf`: the name of a server as the Machines app shows it (`runner_settings.name`, else "Unnamed machine (<first 8 of the id>)"), resolved NOW, never stored on a card. A runner that is gone or revoked is "Removed server".
 *  - `memorySyncStatus`: the per-runner notices (file name and a fixed reason, never text) and the approved cards whose file was deleted on the machine. An owner or admin reads it (the route's gate and the table's policy).
 *  - `keepLocallyDeleted`: "Keep", which clears the flag and changes nothing else. "Retire" is the existing retire route.
 */
export const MEMORY_SYNC_STATUS_MAX = 100;
export const REMOVED_SERVER_NAME = 'Removed server';

export async function serverNamesOf(client: PoolClient, accountId: string, runnerIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(runnerIds.map((i) => i.toLowerCase()))];
  if (ids.length === 0) return out;
  const { rows } = await client.query<{ id: string; name: string | null; revoked: boolean }>(
    `SELECT rn.id, st.name, (rn.revoked_at IS NOT NULL) AS revoked
       FROM runners rn LEFT JOIN runner_settings st ON st.account_id = rn.account_id AND st.runner_id = rn.id
      WHERE rn.account_id = $1 AND rn.id = ANY($2::uuid[])`,
    [accountId, ids],
  );
  for (const r of rows) out.set(r.id, r.revoked ? REMOVED_SERVER_NAME : (r.name ?? '').trim() === '' ? `Unnamed machine (${r.id.slice(0, 8)})` : r.name!.trim());
  for (const id of ids) if (!out.has(id)) out.set(id, REMOVED_SERVER_NAME);
  return out;
}

export interface MemorySyncNotice {
  runnerId: string;
  serverName: string;
  fileName: string;
  reason: 'refused_secret' | 'too_large';
  /** The fixed sentence the screen shows; it names no text of the file. */
  message: string;
  age: string;
}
export interface MemoryRemovedOnServer {
  entryId: string;
  title: string;
  runnerId: string;
  serverName: string;
  age: string;
}
export interface MemorySyncStatus {
  notices: MemorySyncNotice[];
  removed: MemoryRemovedOnServer[];
  truncated: boolean;
}

export const NOTICE_MESSAGE = {
  refused_secret: 'A memory on your server looks like it holds a secret and was not saved.',
  too_large: 'A memory on your server is too long to save; shorten it to under 1 KB.',
} as const;

export async function memorySyncStatus(ctx: Pick<MemoryCtx, 'pool' | 'principal'>, filter: { repoId?: string } = {}, now: Date = new Date()): Promise<MemorySyncStatus> {
  if (filter.repoId !== undefined) assertUuid('repo', filter.repoId);
  const { accountId } = ctx.principal;
  return inSession(ctx, async (client) => {
    // A repository that is not this account's does not exist here (row security): 404, the same as any other memory route.
    if (filter.repoId !== undefined && (await client.query('SELECT 1 FROM repos WHERE id = $1 AND account_id = $2', [filter.repoId, accountId])).rowCount !== 1) throw new NotFoundError(`repo ${filter.repoId} not found`);
    // Only the machines this repository is placed on (the same account's rows), when a repository is named.
    const onRepo = filter.repoId === undefined ? '' : `AND EXISTS (SELECT 1 FROM project_placements p WHERE p.account_id = n.account_id AND p.runner_id = n.runner_id AND p.repo_id = $2::uuid)`;
    const params: unknown[] = filter.repoId === undefined ? [accountId] : [accountId, filter.repoId];
    const notices = await client.query<{ runner_id: string; file_name: string; reason: 'refused_secret' | 'too_large'; noted_at: Date }>(
      `SELECT n.runner_id, n.file_name, n.reason, n.noted_at FROM memory_sync_notices n WHERE n.account_id = $1 ${onRepo} ORDER BY n.noted_at DESC, n.file_name LIMIT ${MEMORY_SYNC_STATUS_MAX + 1}`,
      params,
    );
    const onRepoD = onRepo.replace(/n\./g, 'd.');
    const removed = await client.query<{ entry_id: string; runner_id: string; body: string; scope: 'repo'; kind: string; reported_at: Date }>(
      `SELECT d.entry_id, d.runner_id, m.body, m.scope, m.kind, d.reported_at
         FROM memory_entry_local_deletes d JOIN memory_entries m ON m.account_id = d.account_id AND m.id = d.entry_id AND m.status = 'approved'
        WHERE d.account_id = $1 ${onRepoD} ORDER BY d.reported_at DESC, d.entry_id LIMIT ${MEMORY_SYNC_STATUS_MAX + 1}`,
      params,
    );
    const names = await serverNamesOf(client, accountId, [...notices.rows, ...removed.rows].map((r) => r.runner_id));
    const truncated = notices.rows.length > MEMORY_SYNC_STATUS_MAX || removed.rows.length > MEMORY_SYNC_STATUS_MAX;
    return {
      notices: notices.rows.slice(0, MEMORY_SYNC_STATUS_MAX).map((r) => ({
        runnerId: r.runner_id,
        serverName: names.get(r.runner_id) ?? REMOVED_SERVER_NAME,
        fileName: r.file_name,
        reason: r.reason,
        message: NOTICE_MESSAGE[r.reason],
        age: formatMemoryAge(r.noted_at, now),
      })),
      removed: removed.rows.slice(0, MEMORY_SYNC_STATUS_MAX).map((r) => ({
        entryId: r.entry_id,
        title: formatMemoryTitle(r.body, r.scope, r.kind as never),
        runnerId: r.runner_id,
        serverName: names.get(r.runner_id) ?? REMOVED_SERVER_NAME,
        age: formatMemoryAge(r.reported_at, now),
      })),
      truncated,
    };
  });
}

/** "Keep": clears the "removed on the server" flag of one card. The card is not touched (the next restore writes its file back). 404 for a card with no flag in this account; only an owner or admin's session deletes (the table's policy). */
export async function keepLocallyDeleted(ctx: Pick<MemoryCtx, 'pool' | 'principal'>, entryId: string): Promise<{ kept: true }> {
  assertUuid('memory entry', entryId);
  return inSession(ctx, async (client) => {
    const { rowCount } = await client.query('DELETE FROM memory_entry_local_deletes WHERE account_id = $1 AND entry_id = $2::uuid', [ctx.principal.accountId, entryId]);
    if (rowCount !== 1) throw new NotFoundError(`memory ${entryId} is not marked as removed on a server`);
    return { kept: true as const };
  });
}
