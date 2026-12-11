-- migrate: no-transaction
-- D#587 live bug 65: a partial index for the machine host's own words.
--
-- The Team page reads, per repo, the newest host_started / host_stopped / host_resumed event of any of the repo's sessions (sessionFacts.ts, a LEFT JOIN LATERAL over engine_events). Without an index on kind that reads every
-- event of every session of the repo, including a host_heartbeat each minute that nothing prunes, and sorts them on each read. The index holds only the three host words, so it stays small however many heartbeats pile up, and
-- its order (received_at DESC, seq DESC) is the order the read wants its newest row in. Modelled on engine_events_log (1027).
--
-- engine_events is a hot table, so the build is CONCURRENTLY in this no-transaction file (the guard in packages/db/test/hot-table-index-guard.test.ts). It is one statement: a file with two would run in an implicit
-- transaction block, where CONCURRENTLY is refused. A build that fails part way leaves an INVALID index of this name, and IF NOT EXISTS would then skip it: drop it by hand
-- (DROP INDEX CONCURRENTLY IF EXISTS engine_events_host_words) and apply the file again.
--
-- Numbered 1211 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.

CREATE INDEX CONCURRENTLY IF NOT EXISTS engine_events_host_words ON engine_events (session_id, received_at DESC, seq DESC) WHERE kind IN ('host_started', 'host_stopped', 'host_resumed');
