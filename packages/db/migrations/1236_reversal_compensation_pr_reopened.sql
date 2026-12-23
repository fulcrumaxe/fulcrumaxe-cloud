-- The reason_code CHECK on reversal_compensations gains one code, restated from 0936 (the newest definition), so the fourteen codes before it stay:
--   pr_reopened: an automatic retry of a re-run found open a pull request this reversal had already asked to close (a person opened it again, or the close did not
--     go through). It is left open and no build is filed. Unlike tooling_error the row is not due again: only a person's Try again closes it.
-- reversal_compensation_finish, restated from 0933 (its only definition), keeps a number the row already has when the attempt names none: the number is what tells a
--   later attempt that a close was asked for, and an attempt that could not read that record must not erase it.
-- Widening only: every row accepted before is still accepted, no data changes, and code that does not write the new value behaves as before. Expand-only.
ALTER TABLE reversal_compensations DROP CONSTRAINT IF EXISTS reversal_compensations_reason_code_check;
ALTER TABLE reversal_compensations ADD CONSTRAINT reversal_compensations_reason_code_check
  CHECK (reason_code IN ('not_reversible', 'irreversible_effect', 'retraction_unavailable', 'revert_refused', 'rerun_refused', 'state_changed',
                         'head_moved', 'person_managed', 'cap_allowed', 'tooling_error',
                         'no_installation', 'repo_gone', 'rerun_would_overwrite_branch', 'no_person_actor', 'pr_reopened'));

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO platform_ops;

-- Replacing a function checks EXECUTE, and 0933 took the creating role's away before it handed the function over: a superuser passes anyway, the hosted owner does not.
GRANT EXECUTE ON FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid) TO CURRENT_USER;

CREATE OR REPLACE FUNCTION reversal_compensation_finish(p_id uuid, p_state text, p_reason_code text, p_pr_number integer, p_run_action_id uuid)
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
   WHERE id = p_id AND state = 'running';
  RETURN FOUND;
END $$;

REVOKE EXECUTE ON FUNCTION reversal_compensation_finish(uuid, text, text, integer, uuid) FROM CURRENT_USER;

REVOKE CREATE ON SCHEMA public FROM platform_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
