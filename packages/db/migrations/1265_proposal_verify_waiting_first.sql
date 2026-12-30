-- The claim verifier's list: every waiting proposal, in turns, and no longer cut to ten an account.
--
-- A check that ran into its cost limit is not tried again while the figure is the same, but it stays `check_failed` with attempts left, so it stays listed; a proposal
-- waiting for a daily limit stays too. The database cannot tell either of them (the figures are not in it), so a cut made here lets such rows take the places of
-- proposals that can be checked. The places (per account and per pass, a few of them kept for retries) are now given out by the sweep, only to proposals it can start.
--
-- What is left here is the order: unchecked proposals and retries are counted apart for each account, newest first, and the list takes one of each kind of each account
-- in turn. An unchecked proposal is therefore never behind another account's second, or behind retries of its own.
--
-- Same signature, owner and grants; the largest list goes from 200 to 5000. No table or column changes.

DO $$
DECLARE
  n text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH n IN ARRAY ARRAY['proposal_verify_lister'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = n::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
        RAISE EXCEPTION 'current_user has no ADMIN option on %; cannot ALTER FUNCTION ... OWNER TO %', n, n;
      END IF;
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET TRUE', n);
    END LOOP;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION proposal_verify_list_due(p_limit int)
RETURNS TABLE (account_id uuid, proposal_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'proposal_verify_list_due: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'proposal_verify_list_due: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT d.account_id, d.id
    FROM (
      SELECT p.account_id, p.id, p.created_at,
             row_number() OVER (PARTITION BY p.account_id, p.verification = 'check_failed' ORDER BY p.created_at DESC, p.id) AS rn
        FROM public.proposals p
        JOIN public.accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
        JOIN public.repos r ON r.account_id = p.account_id AND r.id = p.repo_id AND r.execution_mode IN ('sandbox', 'runner_verified', 'runner_local')
       WHERE p.state = 'new' AND p.owner_process = 'product'
         AND (p.verification = 'pending' OR (p.verification = 'check_failed' AND p.verify_attempts < 3))
    ) d
   ORDER BY d.rn, d.created_at DESC, d.id
   LIMIT p_limit;
END $$;

DO $$
DECLARE
  n text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    FOREACH n IN ARRAY ARRAY['proposal_verify_lister'] LOOP
      EXECUTE format('REVOKE %I FROM CURRENT_USER', n);
    END LOOP;
  END IF;
END
$$;
