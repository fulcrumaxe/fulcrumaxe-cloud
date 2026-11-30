-- D#845 MC-6a1: park a managed server. A park is a durable job (machine_park_jobs, one unfinished row per server) that a queued worker resumes step by step: the engine stops, the server powers off,
-- a snapshot is taken and verified, the runner is revoked, the server is deleted, and older snapshots are pruned. Each step is written before its side effect, so a killed worker resumes at that step.
--   * managed_servers.status gains `parking`, `parked`, `starting` and `park_failed` (the CHECK is restated here; 1035 is not edited). `parked_from_server_id` keeps the deleted server's provider id once the row is parked.
--     `snapshots_to_keep` (1 to 3, default 1) is the machine's retention.
--   * machine_snapshots: one row per verified snapshot (image id, size), written only after the image is available and non-empty.
--   * audit_write is carried forward whole from 1121 with `machine.park_requested`, `machine.park_completed`, `machine.park_failed` and `machine.park_cancelled` added. Numbered 1133 by the Team Lead (it merges after 1132);
--     re-check main's highest, and that every action of the newest earlier restatement is present, right before merging.
-- One new function: machine_park_start_guard, a BEFORE INSERT trigger on machine_jobs that refuses an engine start for a machine that is being stopped or is stopped (see its section at the end). audit_write's REVOKE and grants are restated after it is replaced.

ALTER TABLE managed_servers DROP CONSTRAINT managed_servers_status_check;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_status_check
  CHECK (status IN ('creating', 'booting', 'installing', 'registering', 'needs_claude_login', 'ready', 'deleting', 'deleted', 'failed', 'orphaned', 'parking', 'parked', 'starting', 'park_failed'));
ALTER TABLE managed_servers ADD COLUMN parked_from_server_id text CONSTRAINT managed_servers_parked_from_check CHECK (parked_from_server_id ~ '^[0-9]{1,20}$');
ALTER TABLE managed_servers ADD COLUMN snapshots_to_keep smallint NOT NULL DEFAULT 1 CONSTRAINT managed_servers_snapshots_to_keep_check CHECK (snapshots_to_keep BETWEEN 1 AND 3);
GRANT UPDATE (parked_from_server_id) ON managed_servers TO app_user;

CREATE TABLE machine_park_jobs (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  server_id           uuid        NOT NULL,
  direction           text        NOT NULL CONSTRAINT machine_park_jobs_direction_check CHECK (direction IN ('park', 'unpark')),
  step                text        NOT NULL CONSTRAINT machine_park_jobs_step_check CHECK (step IN ('pausing', 'powering_off', 'snapshotting', 'verifying', 'revoking', 'deleting', 'pruning', 'parked')),
  -- Where inside a step the worker is (the engine's stop or the halt; the ACPI shutdown or the power-off); `step_at` is when the step or sub-step began, which its waits are measured from.
  substep             text        CONSTRAINT machine_park_jobs_substep_check CHECK (substep IN ('stop', 'halt', 'shutdown', 'poweroff')),
  step_at             timestamptz NOT NULL DEFAULT now(),
  attempt             integer     NOT NULL DEFAULT 1 CONSTRAINT machine_park_jobs_attempt_check CHECK (attempt >= 1),
  failed_step         text        CONSTRAINT machine_park_jobs_failed_step_check CHECK (failed_step IN ('pausing', 'powering_off', 'snapshotting', 'verifying', 'revoking', 'deleting', 'pruning')),
  failure_code        text        CONSTRAINT machine_park_jobs_failure_code_check CHECK (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  park_id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  snapshot_image_id   text        CONSTRAINT machine_park_jobs_image_check CHECK (snapshot_image_id ~ '^[0-9]{1,20}$'),
  snapshot_size_bytes bigint      CONSTRAINT machine_park_jobs_size_check CHECK (snapshot_size_bytes > 0),
  prior_status        text        NOT NULL CONSTRAINT machine_park_jobs_prior_check CHECK (prior_status IN ('ready', 'needs_claude_login')),
  halted_repos        uuid[]      NOT NULL DEFAULT '{}',
  cancel_requested_at timestamptz,
  outcome             text        CONSTRAINT machine_park_jobs_outcome_check CHECK (outcome IN ('parked', 'cancelled')),
  finished_at         timestamptz,
  created_by          uuid        NOT NULL REFERENCES users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, server_id) REFERENCES managed_servers (account_id, id) ON DELETE CASCADE,
  CONSTRAINT machine_park_jobs_failure_pair CHECK ((failed_step IS NULL) = (failure_code IS NULL)),
  CONSTRAINT machine_park_jobs_snapshot_pair CHECK ((snapshot_image_id IS NULL) = (snapshot_size_bytes IS NULL)),
  CONSTRAINT machine_park_jobs_finished_pair CHECK ((outcome IS NULL) = (finished_at IS NULL))
);
-- At most one unfinished job per server: a second Stop, or a Stop during a Start, hits this index.
CREATE UNIQUE INDEX machine_park_jobs_one_open ON machine_park_jobs (account_id, server_id) WHERE finished_at IS NULL;

CREATE TABLE machine_snapshots (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  server_id         uuid        NOT NULL,
  park_id           uuid        NOT NULL,
  provider_image_id text        NOT NULL CONSTRAINT machine_snapshots_image_check CHECK (provider_image_id ~ '^[0-9]{1,20}$'),
  size_bytes        bigint      NOT NULL CONSTRAINT machine_snapshots_size_check CHECK (size_bytes > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  FOREIGN KEY (account_id, server_id) REFERENCES managed_servers (account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, provider_image_id),
  UNIQUE (account_id, park_id)
);
CREATE INDEX machine_snapshots_server ON machine_snapshots (account_id, server_id, created_at DESC);

DO $$
DECLARE
  t text;
  acct text := 'account_id = NULLIF(current_setting(''app.account_id'', true), '''')::uuid AND (SELECT account_is_active(NULLIF(current_setting(''app.account_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['machine_park_jobs', 'machine_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO app_user USING (%s) WITH CHECK (%s)', t, acct, acct);
  END LOOP;
END
$$;
-- Identity columns (account, server, direction, park id, who and when) are fixed when a row is made; a snapshot row only ever gets `deleted_at`.
GRANT SELECT, INSERT ON machine_park_jobs, machine_snapshots TO app_user;
GRANT UPDATE (step, substep, step_at, attempt, failed_step, failure_code, snapshot_image_id, snapshot_size_bytes, halted_repos, cancel_requested_at, outcome, finished_at) ON machine_park_jobs TO app_user;
GRANT UPDATE (deleted_at) ON machine_snapshots TO app_user;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION audit_write(p_action text, p_payload jsonb DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct            uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  who             uuid := current_member_user_id();
  ts              timestamptz := clock_timestamp();
  stamped_payload jsonb := p_payload;
  new_id          uuid;
BEGIN
  IF acct IS NULL THEN
    RAISE EXCEPTION 'audit_write: no app.account_id set'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF who IS NULL THEN
    RAISE EXCEPTION 'audit_write: caller is not a verified member of account %', acct
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NOT account_is_active(acct) THEN
    RAISE EXCEPTION 'audit_write: account % is not active', acct
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The 1121 allowlist carried forward whole, plus the four `machine.park_*` actions. NULL fails
  -- closed explicitly (note (b) above) instead of relying on
  -- `NOT (p_action = ANY(...))` evaluating to NULL (falsy for IF) on a
  -- NULL p_action.
  IF p_action IS NULL OR NOT (p_action = ANY (ARRAY[
    'decision_dial_changed', 'model_connection.connect', 'model_connection.replace', 'model_connection.remove',
    'role_settings.mode_changed', 'role_settings.guard_changed', 'role_settings.model_changed', 'run_limits.changed',
    'decision_ask_setting.changed', 'ask_route.changed', 'discovery_setting.changed', 'build_concurrency.changed',
    'envelope.changed', 'autostart_envelope.changed', 'envelope_margin.changed', 'context_rule.saved',
    'context_rule.replaced', 'context_rule.removed', 'vercel_connection.connect', 'vercel_connection.rotate',
    'vercel_connection.remove', 'plan_writeback_setting.changed', 'context_budget.changed', 'verify_settings.changed',
    'engine_bridge.settings_changed', 'engine_bridge.data_deleted', 'engine_command.issued', 'engine_command.acked',
    'engine_command.cancelled', 'engine_decision.recorded', 'engine_decision.answered', 'engine_halt.set',
    'engine_halt.cleared', 'onboarding.track_chosen', 'runner.device_approved', 'runner.device_denied',
    'project.setup_started', 'project.plan_approved', 'project.install_merged', 'project.moved',
    'project.removed', 'engine_session.started', 'engine_session.stopped', 'engine_session.deleted',
    'machine_credential.added', 'machine_credential.removed', 'server.create_confirmed', 'server.deleted',
    'server.orphan_kept', 'server.unsealed', 'machine.login_started', 'machine.linked_notified',
    'machine_server.credential_rebound', 'project.public_survey_consented', 'project.github_identity_changed', 'machine.park_requested',
    'machine.park_completed', 'machine.park_failed', 'machine.park_cancelled'
  ])) THEN
    RAISE EXCEPTION 'audit_write: action % is not on the allowlist', p_action
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'audit_write: payload must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Note (c) above: bounds a single payload's serialized size, and
  -- (D#97 fix round 1) fails closed on any TOAST-compressed argument
  -- regardless of its compressed size.
  IF p_payload IS NOT NULL AND (
    pg_column_compression(p_payload) IS NOT NULL OR pg_column_size(p_payload) > 65536
  ) THEN
    RAISE EXCEPTION 'audit_write: payload exceeds 65536 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Decision (c)/note (a): a caller-supplied `actor`, `account_id` or
  -- `created_at` key inside the payload is overwritten with the stamped
  -- value, never trusted. Every other key (including nested ones) is
  -- stored exactly as sent.
  IF stamped_payload ? 'actor' THEN
    stamped_payload := stamped_payload || jsonb_build_object('actor', to_jsonb(who::text));
  END IF;
  IF stamped_payload ? 'account_id' THEN
    stamped_payload := stamped_payload || jsonb_build_object('account_id', to_jsonb(acct::text));
  END IF;
  IF stamped_payload ? 'created_at' THEN
    stamped_payload := stamped_payload || jsonb_build_object('created_at', to_jsonb(ts));
  END IF;

  INSERT INTO audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, who::text, p_action, stamped_payload, ts)
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

-- CREATE OR REPLACE preserves the owner and grants on an unchanged signature; re-run because they are idempotent (0651's pattern).
REVOKE ALL ON FUNCTION audit_write(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO app_user;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO context_rules_definer;
GRANT EXECUTE ON FUNCTION audit_write(text, jsonb) TO repo_context_settings_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;


-- ---- the start guard: no engine start for a machine that is being stopped or is stopped ----------------------------------------------------------------------------------------
-- A park stops the engine at a safe point and then powers the server off, so a start issued after that point would be killed by the power-off, and a state carry would have been consumed for nothing. Every start (the person's,
-- the four system causes, a move's) is one insert into machine_jobs, so the refusal is a BEFORE INSERT trigger there, built like 1123's state_carry_start_guard: SECURITY DEFINER, pinned search_path, owned by engine_start_definer,
-- which gets a column-only read of managed_servers (id, account_id, runner_id, status) through its own policy. The person's issuers also read the same fact first and answer 409 `machine_parking`.
GRANT SELECT (id, account_id, runner_id, status) ON managed_servers TO engine_start_definer;
CREATE POLICY engine_start_definer_read ON managed_servers FOR SELECT TO engine_start_definer USING (true);

DO $$
DECLARE
  super boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
  IF NOT super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'engine_start_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_start_definer; cannot create the machine park start guard';
    END IF;
    EXECUTE 'GRANT engine_start_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE';
  END IF;
  EXECUTE 'GRANT CREATE ON SCHEMA public TO engine_start_definer';

  CREATE FUNCTION public.machine_park_start_guard() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $f$
  BEGIN
    IF EXISTS (SELECT 1 FROM public.managed_servers s WHERE s.account_id = NEW.account_id AND s.runner_id = NEW.runner_id AND s.status IN ('parking', 'park_failed', 'parked', 'starting')) THEN
      RAISE EXCEPTION 'machine_park_start_guard: the machine is being stopped' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    RETURN NEW;
  END;
  $f$;
  CREATE TRIGGER machine_park_start_guard BEFORE INSERT ON public.machine_jobs FOR EACH ROW WHEN (NEW.kind = 'engine_session_start') EXECUTE FUNCTION public.machine_park_start_guard();
  REVOKE ALL ON FUNCTION public.machine_park_start_guard() FROM PUBLIC;
  ALTER FUNCTION public.machine_park_start_guard() OWNER TO engine_start_definer;
  GRANT EXECUTE ON FUNCTION public.machine_park_start_guard() TO app_user;

  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM engine_start_definer';
  IF NOT super THEN
    EXECUTE 'REVOKE engine_start_definer FROM CURRENT_USER';
  END IF;
END
$$;
