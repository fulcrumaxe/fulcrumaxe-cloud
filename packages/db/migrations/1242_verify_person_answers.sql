-- D#6: a person answers the points a post-merge check left to a person, on the item card, and the answer counts.
--
--   verify_rows.person_points  the text of each point left to a person, written when the row is opened: [{"n": 7, "text": "..."}]. A criterion past the ones the
--                              check reads is listed too when there are few enough of them; otherwise those are judged with one answer (point 0). A row opened
--                              before this column has NULL and cannot be judged: "Verify again" opens one that can. Never updated (no UPDATE grant).
--   verify_person_answers      one answer per (row, point): works or broken, an optional short note, who and when. It names the merge commit the person was
--                              looking at. Only an owner or admin of the account writes (the policies join account_members on the session's user), only for a
--                              finished `verified` row of that commit, and the last answer to a point stands. The note is a person's free text: it is shown as
--                              text and is never part of a prompt.
--
-- A finished verify row still does not change. The one addition: its bug item may be set once on a `verified` row that holds a `broken` answer, as on a failed row
-- (a person's click files it, never the platform by itself). verify_rows_guard is replaced whole from 1020 (the newest definition) with that one rule widened.
-- audit_write_work_item_action is replaced whole from 0713, adding only 'work_item.verify_judged'.
--
-- Expand-only: one nullable column, one table, two replaced functions. Numbered 1242: merges after 1241.

ALTER TABLE verify_rows
  ADD COLUMN person_points jsonb NULL
    CONSTRAINT verify_rows_person_points_check CHECK (person_points IS NULL OR (jsonb_typeof(person_points) = 'array' AND jsonb_array_length(person_points) <= 90 AND octet_length(person_points::text) <= 262144));
GRANT INSERT (person_points) ON verify_rows TO app_user;

CREATE TABLE verify_person_answers (
  account_id     uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  verify_row_id  uuid NOT NULL,
  -- The criterion's number in the Spec; 0 is the one answer for every criterion past the ones the check reads.
  point          integer NOT NULL CONSTRAINT verify_person_answers_point_check CHECK (point BETWEEN 0 AND 999),
  merge_sha      text NOT NULL CONSTRAINT verify_person_answers_merge_sha_check CHECK (merge_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  answer         text NOT NULL CONSTRAINT verify_person_answers_answer_check CHECK (answer IN ('works', 'broken')),
  note           text NULL CONSTRAINT verify_person_answers_note_check CHECK (length(note) BETWEEN 1 AND 500),
  answered_by    uuid NULL REFERENCES users (id) ON DELETE SET NULL,
  answered_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (verify_row_id, point),
  FOREIGN KEY (account_id, verify_row_id) REFERENCES verify_rows (account_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_verify_person_answers_row ON verify_person_answers (account_id, verify_row_id);

-- An answer is for a finished, verified row and for the commit that row checked. Not SECURITY DEFINER: it reads what the writer can read.
CREATE FUNCTION verify_person_answers_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.verify_row_id IS DISTINCT FROM OLD.verify_row_id OR NEW.point IS DISTINCT FROM OLD.point OR NEW.merge_sha IS DISTINCT FROM OLD.merge_sha THEN
      RAISE EXCEPTION 'verify_person_answers: what an answer is about is fixed' USING ERRCODE = 'check_violation';
    END IF;
    -- A deleted user's answers stay, without the name (the foreign key's own update).
    IF NEW.answer IS NOT DISTINCT FROM OLD.answer AND NEW.note IS NOT DISTINCT FROM OLD.note AND NEW.answered_at IS NOT DISTINCT FROM OLD.answered_at AND NEW.answered_by IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM verify_rows r WHERE r.id = NEW.verify_row_id AND r.account_id = NEW.account_id AND r.merge_sha = NEW.merge_sha AND r.status = 'verified') THEN
    RAISE EXCEPTION 'verify_person_answers: only a verified row of this commit is answered' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER verify_person_answers_guard BEFORE INSERT OR UPDATE ON verify_person_answers FOR EACH ROW EXECUTE FUNCTION verify_person_answers_guard();

ALTER TABLE verify_person_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE verify_person_answers FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_select ON verify_person_answers FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY admin_insert ON verify_person_answers FOR INSERT TO app_user
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
              AND answered_by = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m
                           WHERE m.account_id = verify_person_answers.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));
CREATE POLICY admin_update ON verify_person_answers FOR UPDATE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
         AND EXISTS (SELECT 1 FROM account_members m
                      WHERE m.account_id = verify_person_answers.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
              AND answered_by = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m
                           WHERE m.account_id = verify_person_answers.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));

REVOKE ALL ON verify_person_answers FROM PUBLIC;
GRANT SELECT ON verify_person_answers TO app_user;
GRANT INSERT (account_id, verify_row_id, point, merge_sha, answer, note, answered_by) ON verify_person_answers TO app_user;
GRANT UPDATE (answer, note, answered_by, answered_at) ON verify_person_answers TO app_user;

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
       OR NEW.account_check IS DISTINCT FROM OLD.account_check THEN
      RAISE EXCEPTION 'verify_rows: a finished row does not change' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NOT ((OLD.status = 'pending' AND NEW.status IN ('pending', 'deploying', 'unverified'))
         OR (OLD.status = 'deploying' AND NEW.status IN ('deploying', 'running', 'unverified'))
         OR (OLD.status = 'running' AND NEW.status IN ('running', 'verified', 'failed', 'unverified'))
         -- D#749 VERIFY-SIGNIN-EXPIRY (1020): a running check whose sign-in is gone goes back to waiting, with its reason.
         OR (OLD.status = 'running' AND NEW.status = 'pending' AND NEW.hold_reason IS NOT DISTINCT FROM 'needs_sign_in')) THEN
      RAISE EXCEPTION 'verify_rows: % -> % is not a move', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status NOT IN ('verified', 'failed', 'unverified')
       AND (NEW.result IS DISTINCT FROM OLD.result OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.finished_at IS DISTINCT FROM OLD.finished_at OR NEW.account_check IS DISTINCT FROM OLD.account_check) THEN
      RAISE EXCEPTION 'verify_rows: the verdict is written only by the move that finishes the row' USING ERRCODE = 'check_violation';
    END IF;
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

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION audit_write_work_item_action(p_action text, p_payload jsonb)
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
    RAISE EXCEPTION 'audit_write_work_item_action: no app.account_id set'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF who IS NULL OR NOT account_is_active(acct) THEN
    RAISE EXCEPTION 'audit_write_work_item_action: caller is not a verified member of an active account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF current_member_role() IS DISTINCT FROM 'owner' AND current_member_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'audit_write_work_item_action: caller is not an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('work_item.kind_changed', 'work_item.closed', 'work_item.sent_back', 'work_item.verify_judged') THEN
    RAISE EXCEPTION 'audit_write_work_item_action: action is not allowed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'audit_write_work_item_action: payload must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_payload IS NOT NULL AND (
    pg_column_compression(p_payload) IS NOT NULL OR pg_column_size(p_payload) > 65536
  ) THEN
    RAISE EXCEPTION 'audit_write_work_item_action: payload exceeds 65536 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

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

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

-- account_purge (1185): verify_person_answers has an account_id column, so the purge empties it, before verify_rows. account_purge_tables() is 1233's list (the newest)
-- restated whole with that one name added; 1185's grant loop already ran, so the grants and row policies are added here in its shape.
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_submissions', 'app_listings', 'publisher_terms_acceptances', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_update_auto_apply', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'twin_create_requests', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'receipt_reviews', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_person_answers', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON verify_person_answers TO account_purger;
GRANT DELETE ON verify_person_answers TO account_purger;
CREATE POLICY account_purge_select ON verify_person_answers FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON verify_person_answers FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
