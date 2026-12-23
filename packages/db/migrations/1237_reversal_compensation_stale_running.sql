-- A reversal row left `running` by a stopped process was never picked up again: only the finish of the attempt that claimed it ended one, claim and due took
-- `pending` and `failed` rows, and retry takes `failed` ones. Restated from the newest definitions (claim 0933, due 0936):
--
--   * A `running` row untouched for 600 s is due again and claimable while its attempts are below the cap, so the cut-off attempt counts toward the three.
--     600 s is ten times what a live attempt can last: the only caller of the step is the invariant-sweep cron, whose function is ended at 60 s.
--   * One that is stale at the cap is ended `failed` / `tooling_error` by the lister, so a person's Try again (0945) takes it.
--   * reversal_compensation_finish takes the attempt that claimed the row, so a late finish of an earlier attempt changes nothing. The five-argument function is
--     dropped, not kept beside it: the one function has a default, so a five-argument call from the code still running while this is applied lands on it.
--   * The reason_code CHECK gains local_only (the item's code stays local, so its pull request is not closed) and built_since (an automatic retry found a build
--     started after the reversal was asked for), restated from 1236.
--
-- The row lock of the UPDATE makes two claims of one stale row one claim. No table, column or policy change; the access lists end as they were.

ALTER TABLE reversal_compensations DROP CONSTRAINT IF EXISTS reversal_compensations_reason_code_check;
ALTER TABLE reversal_compensations ADD CONSTRAINT reversal_compensations_reason_code_check
  CHECK (reason_code IN ('not_reversible', 'irreversible_effect', 'retraction_unavailable', 'revert_refused', 'rerun_refused', 'state_changed',
                         'head_moved', 'person_managed', 'cap_allowed', 'tooling_error',
                         'no_installation', 'repo_gone', 'rerun_would_overwrite_branch', 'no_person_actor', 'pr_reopened', 'local_only', 'built_since'));

-- Rows left running before this migration: a live attempt is ended at 60 s, so these were cut off. The code still running while this is applied has neither the
-- commit check of a close nor the new retry rules, and must not be handed them by the new claim and lister. They end as a row at the cap does, so only a
-- person's Try again takes them.
UPDATE reversal_compensations SET state = 'failed', reason_code = 'tooling_error', attempts = 3, updated_at = clock_timestamp()
 WHERE state = 'running' AND updated_at < clock_timestamp() - interval '60 seconds';

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO platform_ops;

-- Replacing checks EXECUTE, which 0933 and 0936 took from the creating role; a superuser passes anyway, the hosted owner does not.
GRANT EXECUTE ON FUNCTION reversal_compensation_claim(uuid) TO CURRENT_USER;
CREATE OR REPLACE FUNCTION reversal_compensation_claim(p_id uuid)
RETURNS TABLE (o_id uuid, o_account_id uuid, o_work_item_id uuid, o_reversal_receipt_id uuid, o_kind text, o_attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'reversal_compensation_claim: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  UPDATE public.reversal_compensations c
     SET state = 'running', attempts = c.attempts + 1, updated_at = clock_timestamp()
   WHERE c.id = p_id AND (c.state IN ('pending', 'failed') OR (c.state = 'running' AND c.updated_at < clock_timestamp() - interval '600 seconds'))
     AND c.attempts < 3 AND c.kind IN ('rerun', 'revert_pr')
     AND (SELECT public.account_is_active(c.account_id))
  RETURNING c.id, c.account_id, c.work_item_id, c.reversal_receipt_id, c.kind, c.attempts;
END $$;
REVOKE EXECUTE ON FUNCTION reversal_compensation_claim(uuid) FROM CURRENT_USER;

-- Replacing checks EXECUTE, which 0933 and 0936 took from the creating role; a superuser passes anyway, the hosted owner does not.
GRANT EXECUTE ON FUNCTION reversal_compensation_due(integer) TO CURRENT_USER;
CREATE OR REPLACE FUNCTION reversal_compensation_due(p_limit integer)
RETURNS TABLE (o_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'reversal_compensation_due: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'reversal_compensation_due: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.reversal_compensations c
     SET state = 'failed', reason_code = 'tooling_error', updated_at = clock_timestamp()
   WHERE c.state = 'running' AND c.attempts >= 3 AND c.updated_at < clock_timestamp() - interval '600 seconds'
     AND (SELECT public.account_is_active(c.account_id));
  RETURN QUERY
  SELECT c.id FROM public.reversal_compensations c
   WHERE c.kind IN ('rerun', 'revert_pr') AND c.attempts < 3
     AND (c.state = 'pending' OR (c.state = 'failed' AND c.reason_code = 'tooling_error')
          OR (c.state = 'running' AND c.updated_at < clock_timestamp() - interval '600 seconds'))
     AND (SELECT public.account_is_active(c.account_id))
   ORDER BY c.updated_at, c.id
   LIMIT p_limit;
END $$;
REVOKE EXECUTE ON FUNCTION reversal_compensation_due(integer) FROM CURRENT_USER;

DROP FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid);

CREATE FUNCTION reversal_compensation_finish(p_id uuid, p_state text, p_reason_code text, p_pr_number integer, p_run_action_id uuid, p_attempt integer DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'reversal_compensation_finish: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_id IS NULL OR p_state IS NULL OR p_state NOT IN ('done', 'failed') THEN
    RAISE EXCEPTION 'reversal_compensation_finish: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.reversal_compensations
     SET state = p_state, reason_code = p_reason_code, pr_number = COALESCE(p_pr_number, pr_number), run_action_id = p_run_action_id, updated_at = clock_timestamp()
   WHERE id = p_id AND state = 'running' AND (p_attempt IS NULL OR attempts = p_attempt);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid, integer) FROM PUBLIC, CURRENT_USER;
GRANT EXECUTE ON FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid, integer) TO receipt_writer_invoker;
ALTER FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid, integer) OWNER TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM platform_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
