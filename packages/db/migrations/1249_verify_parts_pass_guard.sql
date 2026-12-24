-- D#6: a check made in parts is never `verified` while a stored part holds a failed point, or one the tester saw fail (`reported_fail`). The guard is 1248's, replaced
-- whole, with that one rule added.
--
-- Expand-only and data-free. An older deployment that would write such a pass is refused and ends the row for a person after its usual tries.
-- Lock: replacing a function takes none on the table.

CREATE OR REPLACE FUNCTION verify_rows_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.repo_id IS DISTINCT FROM OLD.repo_id
     OR NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id OR NEW.pr_number IS DISTINCT FROM OLD.pr_number
     OR NEW.merge_sha IS DISTINCT FROM OLD.merge_sha OR NEW.journeys IS DISTINCT FROM OLD.journeys OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'verify_rows: identity and journeys are fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('verified', 'failed', 'unverified') THEN
    IF NEW.status IS DISTINCT FROM OLD.status OR NEW.method IS DISTINCT FROM OLD.method OR NEW.deployed_commit IS DISTINCT FROM OLD.deployed_commit
       OR NEW.result IS DISTINCT FROM OLD.result OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
       OR NEW.deploy_by_order IS DISTINCT FROM OLD.deploy_by_order OR NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.finished_at IS DISTINCT FROM OLD.finished_at
       OR NEW.account_check IS DISTINCT FROM OLD.account_check OR NEW.parts IS DISTINCT FROM OLD.parts OR NEW.part_points IS DISTINCT FROM OLD.part_points THEN
      RAISE EXCEPTION 'verify_rows: a finished row does not change' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NOT ((OLD.status = 'pending' AND NEW.status IN ('pending', 'deploying', 'unverified'))
         OR (OLD.status = 'deploying' AND NEW.status IN ('deploying', 'running', 'unverified'))
         OR (OLD.status = 'running' AND NEW.status IN ('running', 'verified', 'failed', 'unverified'))
         -- D#6 (1248): a failure an earlier part found still fails a row that can run no further part.
         OR (OLD.status IN ('pending', 'deploying') AND NEW.status = 'failed' AND jsonb_array_length(OLD.parts) > 0)
         -- D#749 VERIFY-SIGNIN-EXPIRY (1020): a running check whose sign-in is gone goes back to waiting, with its reason.
         OR (OLD.status = 'running' AND NEW.status = 'pending' AND NEW.hold_reason IS NOT DISTINCT FROM 'needs_sign_in')
         -- D#6 (1248): a check made in parts goes back to waiting when one part is recorded.
         OR (OLD.status = 'running' AND NEW.status = 'pending' AND jsonb_array_length(NEW.parts) = jsonb_array_length(OLD.parts) + 1)) THEN
      RAISE EXCEPTION 'verify_rows: % -> % is not a move', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status NOT IN ('verified', 'failed', 'unverified')
       AND (NEW.result IS DISTINCT FROM OLD.result OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.finished_at IS DISTINCT FROM OLD.finished_at OR NEW.account_check IS DISTINCT FROM OLD.account_check) THEN
      RAISE EXCEPTION 'verify_rows: the verdict is written only by the move that finishes the row' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- D#6 (1248): a finished part is added only by that move, one at a time, and earlier parts never change. The points of the run in flight are set with its start.
  IF NEW.parts IS DISTINCT FROM OLD.parts
     AND NOT (OLD.status = 'running' AND NEW.status = 'pending' AND jsonb_array_length(NEW.parts) = jsonb_array_length(OLD.parts) + 1
              AND NEW.parts - jsonb_array_length(OLD.parts) = OLD.parts) THEN
    RAISE EXCEPTION 'verify_rows: parts are only added, one as a run of a part ends' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.part_points IS DISTINCT FROM OLD.part_points AND OLD.status = NEW.status THEN
    RAISE EXCEPTION 'verify_rows: the points of a part are set only with a move' USING ERRCODE = 'check_violation';
  END IF;
  -- D#6 (1249): a check in parts never passes over a failure a stored part holds, whoever finishes the row (an older deployment asks all points again in one run).
  IF NEW.status = 'verified' AND OLD.status <> 'verified' AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(NEW.parts) p,
                     jsonb_array_elements(CASE WHEN jsonb_typeof(p -> 'result') = 'array' THEN p -> 'result' ELSE '[]'::jsonb END) r
        WHERE r ->> 'result' = 'fail' OR r ->> 'reported_fail' = 'true') THEN
    RAISE EXCEPTION 'verify_rows: a part holds a failure' USING ERRCODE = 'check_violation';
  END IF;
  -- Who gave the deploy order is fixed when the deploy starts.
  IF NEW.deploy_by_order IS DISTINCT FROM OLD.deploy_by_order AND NOT (OLD.status = 'pending' AND NEW.status = 'deploying') THEN
    RAISE EXCEPTION 'verify_rows: deploy_by_order is set only when the deploy starts' USING ERRCODE = 'check_violation';
  END IF;
  -- What drove the run, against which commit, and since when, is fixed when the run starts. A run id may only be cleared afterwards (by the foreign key).
  IF NOT (OLD.status = 'deploying' AND NEW.status = 'running')
     AND (NEW.method IS DISTINCT FROM OLD.method OR NEW.deployed_commit IS DISTINCT FROM OLD.deployed_commit OR NEW.started_at IS DISTINCT FROM OLD.started_at
          OR (NEW.run_id IS DISTINCT FROM OLD.run_id AND NEW.run_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'verify_rows: method, deployed commit, start and run are set only when the run starts' USING ERRCODE = 'check_violation';
  END IF;
  -- A person step is a fact: it only goes up.
  IF OLD.person_step AND NOT NEW.person_step THEN
    RAISE EXCEPTION 'verify_rows: a person step is not taken back' USING ERRCODE = 'check_violation';
  END IF;
  -- The bug item: set once, on a failed row or on a verified row a person answered "broken"; cleared only by the foreign key's own action (a nested trigger), never by a statement.
  IF NEW.bug_item_id IS DISTINCT FROM OLD.bug_item_id THEN
    IF NEW.bug_item_id IS NULL THEN
      IF pg_trigger_depth() < 2 THEN
        RAISE EXCEPTION 'verify_rows: the bug item is not cleared' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.bug_item_id IS NOT NULL
       OR NOT (OLD.status = 'failed' OR (OLD.status = 'verified' AND EXISTS (SELECT 1 FROM verify_person_answers a WHERE a.account_id = OLD.account_id AND a.verify_row_id = OLD.id AND a.answer = 'broken'))) THEN
      RAISE EXCEPTION 'verify_rows: the bug item is set once, on a failed row' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
