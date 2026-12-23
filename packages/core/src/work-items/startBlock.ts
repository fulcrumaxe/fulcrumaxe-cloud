import type { PoolClient } from 'pg';

/** Why the product may not start anything on an item (migration 1239, which refuses the run itself): a person pressed stop, or a planned PR's parent will not be built. */
export type StartBlock = 'stopped_by_person' | 'parent_halted' | 'parent_ended';

/** The same rule the run's create transaction applies, read without locks: for a starter that would otherwise claim, ask or report a start the database will refuse. Must run in a `withTenant` transaction. */
export async function readStartBlock(client: PoolClient, workItemId: string): Promise<StartBlock | null> {
  const { rows } = await client.query<{ block: StartBlock | null }>('SELECT work_item_start_block($1::uuid) AS block', [workItemId]);
  return rows[0]?.block ?? null;
}
