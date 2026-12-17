-- migrate: no-transaction
-- D#31 API-3a follow-up: GET /api/v1/runs/export (and GET /api/v1/runs, which already pages on the same order)
-- both page on (account_id, created_at DESC, id DESC). No existing index on agent_runs serves that order -- 0623's
-- is (account_id, work_item_id), 0785's is partial, 0776's is (ended_at) only -- so every page has read a
-- sequential scan. The export is the first caller to read 1,000 rows at a time up to 10,000, so paying for one
-- small index kept current on every run write is cheaper than shipping that scan to a caller doing it 400x in a row.
--
-- agent_runs is a hot table, so the build is CONCURRENTLY in this no-transaction file (the guard in
-- packages/db/test/hot-table-index-guard.test.ts). It is one statement: a file with two would run in an implicit
-- transaction block, where CONCURRENTLY is refused. A build that fails part way leaves an INVALID index of this
-- name, and IF NOT EXISTS would then skip it: drop it by hand
-- (DROP INDEX CONCURRENTLY IF EXISTS agent_runs_account_created_idx) and apply the file again.
--
-- Re-check against main right before merging and renumber to stay above its highest.

CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_runs_account_created_idx ON agent_runs (account_id, created_at DESC, id DESC);
