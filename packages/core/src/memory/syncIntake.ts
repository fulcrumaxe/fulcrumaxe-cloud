import type { Pool, PoolClient } from 'pg';
import { MEMORY_SYNC_RESULTS } from '@fulcrumaxe/runner-protocol';
import { withTenant } from '../tenancy/withTenant.js';
import type { LiveSecretsSource, MemoryKind } from './index.js';
import { ingestOne, lockMemoryIntake } from './intake.js';

/**
 * D#601 memory sync: the memory files a runner found on its machine become `proposed` cards. This is a thin layer over the proposal intake (`ingestOne` in intake.ts, the same function the run intake
 * uses), so the rules are not copied: the secret scan against the live tokens, the 1 KiB body, the kinds, the duplicate check against approved and unexpired proposed entries and the 20-pending cap are
 * the intake's own. What is added is only what a file needs:
 *   - the scope is always `repo`, and its key comes from `resolveRepoScopeRef` (the cloud's own placement rows), never from the files;
 *   - the author kind is `runner_agent`, fixed here: a person opens each card before a batch approval can take it, and nothing is auto-approved;
 *   - provenance names the file (file name and sha256 of its bytes), never a run, a directory or the text;
 *   - the same words a person rejected in this repository in the last 90 days are refused `previously_rejected`.
 * No run event is written (there is no run). `memory_propose` writes its own audit row with fixed keys, which hold no text. The result names each file and a fixed word, never a byte of its text.
 */
export interface MemorySyncFileInput {
  name: string;
  sha256: string;
  kind: MemoryKind;
  body: string;
  why: string | null;
}

export type MemorySyncResult = (typeof MEMORY_SYNC_RESULTS)[number];
export interface MemorySyncFileOutcome {
  name: string;
  result: MemorySyncResult;
  /** The new card, for a `stored` file. */
  id?: string;
}

export interface IngestMemorySyncInput {
  pool: Pool;
  accountId: string;
  files: readonly MemorySyncFileInput[];
  /** The runner the files came from: the verified signature's, never a message's. Written into each card's provenance. */
  runnerId: string;
  liveSecrets: LiveSecretsSource;
  /** The scope reference of the repository placed on the runner (`repoScopeRef`), or null when it cannot be named: every file is then `scope_unresolved`. */
  resolveRepoScopeRef: (client: PoolClient) => Promise<string | null>;
}

export interface IngestMemorySyncResult {
  files: MemorySyncFileOutcome[];
  stored: number;
  /** `duplicate` and `previously_rejected`: already known, not an error. */
  alreadyKnown: number;
  /** Every other refusal, `pending_full` included. */
  refused: number;
}

const KNOWN_RESULT = new Set<string>(MEMORY_SYNC_RESULTS);

export async function ingestMemorySync(input: IngestMemorySyncInput): Promise<IngestMemorySyncResult> {
  const secrets = await input.liveSecrets();
  return withTenant(input.pool, input.accountId, async (client) => {
    // One intake at a time per account: the pending count and the duplicate check must see each other's rows (the run intake takes the same lock).
    await lockMemoryIntake(client, input.accountId);
    let repoRef: string | null | undefined;
    const resolveRef = async (): Promise<string | null> => (repoRef === undefined ? (repoRef = await input.resolveRepoScopeRef(client)) : repoRef);
    const out: MemorySyncFileOutcome[] = [];
    for (const file of input.files) {
      const outcome = await ingestOne(
        client,
        {
          accountId: input.accountId,
          runId: '',
          workItemId: null,
          role: '',
          source: 'runner_agent',
          envelope: null,
          liveSecrets: input.liveSecrets,
          recordEvent: async () => undefined,
          syncFile: { name: file.name, sha256: file.sha256, runnerId: input.runnerId },
        },
        secrets,
        { scope: 'repo', kind: file.kind, body: file.body, why: file.why },
        resolveRef,
        async () => ({ raised: false }),
      );
      if ('reason' in outcome) out.push({ name: file.name, result: KNOWN_RESULT.has(outcome.reason) ? (outcome.reason as MemorySyncResult) : 'invalid_proposal' });
      else out.push({ name: file.name, result: 'stored', id: outcome.id });
    }
    const count = (f: (r: MemorySyncResult) => boolean): number => out.filter((o) => f(o.result)).length;
    return {
      files: out,
      stored: count((r) => r === 'stored'),
      alreadyKnown: count((r) => r === 'duplicate' || r === 'previously_rejected'),
      refused: count((r) => r !== 'stored' && r !== 'duplicate' && r !== 'previously_rejected'),
    };
  });
}
