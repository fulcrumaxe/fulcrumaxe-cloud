-- D#6: which commit a runner's check ran on, so that a failed or missing check can be held against that commit.
--
--   * `run_checks.head_sha`: the commit the runner published in the run, recorded only when the cloud found it at the tip of the run's branch and it is not where the run
--     started. NULL: the runner sent none or it could not be confirmed; such a row clears nothing.
--   * `run_checks.command_sha256`: the digest of the check's command in the run's signed job. A pass answers only for the same command.
--   * `run_checks.lease_generation`: which claim of the run reported it.
--   * `agent_runs.check_rules`: 1 on every run made from now on, NULL on the runs that were there before. A newer run whose job carried a check and left no passing row is
--     one whose check did not run; an older run stays as it was.
--
-- Expand-only: an older deployment writes none of these (the last one fills itself). Lock: nullable ADD COLUMNs and one SET DEFAULT, no rewrite.

ALTER TABLE run_checks ADD COLUMN head_sha text CHECK (head_sha IS NULL OR head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$');
ALTER TABLE run_checks ADD COLUMN command_sha256 text CHECK (command_sha256 IS NULL OR command_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE run_checks ADD COLUMN lease_generation int CHECK (lease_generation IS NULL OR lease_generation >= 0);
GRANT INSERT (head_sha, command_sha256, lease_generation) ON run_checks TO agent_run_writer;

ALTER TABLE agent_runs ADD COLUMN check_rules smallint;
ALTER TABLE agent_runs ALTER COLUMN check_rules SET DEFAULT 1;
GRANT SELECT (check_rules) ON agent_runs TO app_user;
