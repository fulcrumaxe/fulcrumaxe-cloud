-- Claude Opus 5.6 as a model a role can be set to (price-table id 'opus-5.6').
--
-- 1. role_settings.model accepts it (the known-model CHECK). The floor CHECK is not touched: a role with a model floor still refuses it,
--    because the floored-role allowlist has no entry for it. Adding that entry needs a migration that widens the floor CHECK too.
-- 2. agent_runs.model accepts it, so a run on it can be recorded.
-- 3. agent_run_runner_claim records it from a runner job's model_hint. The body is 1025's, word for word, plus that one name in the list.
--
-- routing_rows.model is left as it was: no routing table gives a role this model, so no run moves to it unless a person chooses it.
-- Widening a CHECK refuses nothing that was stored before. Rollback: the previous deploy never writes the new id.
ALTER TABLE role_settings DROP CONSTRAINT role_settings_model_known;
ALTER TABLE role_settings
  ADD CONSTRAINT role_settings_model_known
    CHECK (model IS NULL OR model IN ('haiku-4.5', 'sonnet-5', 'opus-5', 'opus-5.6'));
ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_model_check;
ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_model_check
    CHECK (model IS NULL OR model IN ('haiku-4.5', 'sonnet-5', 'opus-5', 'opus-5.6'));

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'runner_lease_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on runner_lease_definer; cannot replace its functions';
    END IF;
    GRANT runner_lease_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION agent_run_runner_claim(
  p_account_id     uuid,
  p_run_id         uuid,
  p_runner_id      uuid,
  p_now            timestamptz,
  p_lease_seconds  integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_generation integer;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'agent_run_runner_claim: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account_id IS NULL
     OR p_account_id IS DISTINCT FROM NULLIF(current_setting('app.account_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'agent_run_runner_claim: account % is not the caller''s tenant context', p_account_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_run_id IS NULL OR p_runner_id IS NULL OR p_now IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'agent_run_runner_claim: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = p_runner_id AND r.account_id = p_account_id AND r.revoked_at IS NULL) THEN
    RETURN NULL;
  END IF;
  UPDATE public.agent_runs
     SET runner_id = p_runner_id,
         lease_generation = lease_generation + 1,
         lease_expires_at = p_now + make_interval(secs => p_lease_seconds),
         model = COALESCE(model, CASE WHEN job_signed #>> '{job,model_hint}' IN ('haiku-4.5', 'sonnet-5', 'opus-5', 'opus-5.6') THEN job_signed #>> '{job,model_hint}' END),
         -- D#6 CHECKFIX-PROTOCOL-AT-CLAIM: the protocol the cloud holds for this runner at this moment (its last verified hello), recorded with the claim.
         runner_protocol_version = (SELECT r.protocol_version FROM public.runners r WHERE r.id = p_runner_id AND r.account_id = p_account_id),
         updated_at = now()
   WHERE account_id = p_account_id AND id = p_run_id
     AND status = 'running' AND runtime = 'runner' AND runner_id IS NULL AND lease_generation = 0
     AND (claimable_after IS NULL OR claimable_after <= p_now)
     -- D#599 PL-2b-1: a job in the cross-side shape goes only to a runner whose stored protocol version has reached the job's minimum.
     AND (min_protocol_version IS NULL
          OR min_protocol_version <= COALESCE((SELECT r.protocol_version FROM public.runners r WHERE r.id = p_runner_id AND r.account_id = p_account_id), 0))
  RETURNING lease_generation INTO v_generation;
  RETURN v_generation;
END;
$$;


DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE runner_lease_definer FROM CURRENT_USER;
  END IF;
END
$$;
