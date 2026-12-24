-- D#6: the record of a sandbox's saved copies (snapshots).
--
--   * `sandbox_leftover_snapshots`: copies that were proven to be a sandbox's own and could not be removed while it was being replaced. The new sandbox of the same name
--     is younger than they are, so no later cleanup would take them; the reaper's daily pass removes them from this list.
--   * `sandbox_reaps.replace_failures`: how many replacements of this name in a row ended with a failed cleanup. A success sets it to 0.
--   * the ids of removed copies go into the audit log.
--
-- Expand-only: an older deployment writes neither and its reaper functions are unchanged. Lock: one ADD COLUMN with a constant default on sandbox_reaps.

ALTER TABLE sandbox_reaps ADD COLUMN replace_failures int NOT NULL DEFAULT 0;

CREATE TABLE sandbox_leftover_snapshots (
  snapshot_id  text PRIMARY KEY CHECK (snapshot_id ~ '^[A-Za-z0-9_.-]{1,200}$'),
  account_id   uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  sandbox_name text NOT NULL CHECK (sandbox_name ~ '^(ex|rn|pp)-[A-Za-z0-9._-]{1,200}$'),
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  tried_at     timestamptz
);
ALTER TABLE sandbox_leftover_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE sandbox_leftover_snapshots FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sandbox_leftover_snapshots FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON sandbox_leftover_snapshots TO sandbox_reaper;
CREATE POLICY sandbox_reaper_all ON sandbox_leftover_snapshots FOR ALL TO sandbox_reaper USING (true) WITH CHECK (true);
-- 1244: every new table refuses a verification run's write.
SELECT verify_attach_guard('sandbox_leftover_snapshots');

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'sandbox_reaper'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on sandbox_reaper; cannot ALTER FUNCTION ... OWNER TO sandbox_reaper';
    END IF;
    GRANT sandbox_reaper TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO sandbox_reaper;

-- What a cleanup did, told once. p_removed leaves the leftover list and is written to the audit log; p_leftover joins the list. A NULL p_leftover says the ids
-- came off the list, and only those that were still on it are written, so telling the same ones twice leaves one row. p_replaced is NULL outside a
-- replacement, else whether the replacement's cleanup succeeded. The account is the one the name's run rows belong to; a name that belongs to none or to several is
-- recorded nowhere (the removed ids still leave the list). Returns the failures in a row and the item, for the caller's alert.
CREATE FUNCTION sandbox_snapshots_note(p_name text, p_removed text[], p_leftover text[], p_replaced boolean)
RETURNS TABLE (failures int, work_item_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_accounts int;
  v_run record;
  v_failures int := 0;
  v_listed text[];
BEGIN
  IF p_name IS NULL OR p_name !~ '^(ex|rn|pp)-[A-Za-z0-9._-]{1,200}$' OR p_removed IS NULL
     OR cardinality(p_removed) > 2000 OR cardinality(p_leftover) > 2000 THEN
    RAISE EXCEPTION 'sandbox_snapshots_note: bad arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  WITH off AS (DELETE FROM public.sandbox_leftover_snapshots l WHERE l.sandbox_name = p_name AND l.snapshot_id = ANY (p_removed) RETURNING l.snapshot_id)
  SELECT COALESCE(array_agg(off.snapshot_id ORDER BY off.snapshot_id), '{}') INTO v_listed FROM off;
  IF p_leftover IS NULL THEN
    p_removed := v_listed;
    p_leftover := '{}';
  END IF;
  SELECT count(DISTINCT r.account_id) INTO v_accounts FROM public.agent_runs r WHERE r.sandbox_name = p_name;
  IF v_accounts <> 1 THEN RETURN; END IF;
  SELECT r.account_id, r.id, r.work_item_id INTO v_run FROM public.agent_runs r WHERE r.sandbox_name = p_name ORDER BY r.created_at DESC, r.id LIMIT 1;

  INSERT INTO public.sandbox_leftover_snapshots (snapshot_id, account_id, sandbox_name)
  SELECT DISTINCT x, v_run.account_id, p_name FROM unnest(p_leftover) x WHERE x ~ '^[A-Za-z0-9_.-]{1,200}$'
  ON CONFLICT (snapshot_id) DO NOTHING;

  IF cardinality(p_removed) > 0 THEN
    PERFORM public.audit_write_system(v_run.account_id, 'sandbox_reaper', 'sandbox.snapshots_removed',
      jsonb_build_object('sandbox_name', p_name, 'run_id', v_run.id, 'snapshot_ids', to_jsonb(p_removed)));
  END IF;

  IF p_replaced IS FALSE THEN
    -- A row made only to count is 'skipped', which no claim or candidate reads; an existing row keeps its claim as it is.
    INSERT INTO public.sandbox_reaps AS s (sandbox_name, account_id, run_id, reason, state, claimed_at, done_at, replace_failures)
    VALUES (p_name, v_run.account_id, v_run.id, 'replace_failed', 'skipped', now(), now(), 1)
    ON CONFLICT (sandbox_name) DO UPDATE SET replace_failures = s.replace_failures + 1
    RETURNING s.replace_failures INTO v_failures;
  ELSIF p_replaced THEN
    UPDATE public.sandbox_reaps SET replace_failures = 0 WHERE sandbox_name = p_name AND replace_failures <> 0;
  END IF;
  RETURN QUERY SELECT v_failures, v_run.work_item_id;
END $$;

-- The next leftover copies to try, the longest untried first; taking one marks it tried, so one that cannot be removed does not hold the rest up. A second pass
-- close behind takes other rows: rows another statement holds are skipped, and so are rows taken in the last hour.
CREATE FUNCTION sandbox_leftover_due(p_limit int)
RETURNS TABLE (sandbox_name text, snapshot_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'sandbox_leftover_due: limit out of range' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  UPDATE public.sandbox_leftover_snapshots l SET tried_at = now()
   WHERE l.snapshot_id IN (SELECT m.snapshot_id FROM public.sandbox_leftover_snapshots m WHERE m.tried_at IS NULL OR m.tried_at < now() - interval '1 hour'
                           ORDER BY m.tried_at NULLS FIRST, m.recorded_at, m.snapshot_id LIMIT p_limit FOR UPDATE SKIP LOCKED)
  RETURNING l.sandbox_name, l.snapshot_id;
END $$;

REVOKE ALL ON FUNCTION sandbox_snapshots_note(text, text[], text[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION sandbox_leftover_due(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sandbox_snapshots_note(text, text[], text[], boolean) TO agent_run_writer;
GRANT EXECUTE ON FUNCTION sandbox_leftover_due(int) TO agent_run_writer;
ALTER FUNCTION sandbox_snapshots_note(text, text[], text[], boolean) OWNER TO sandbox_reaper;
ALTER FUNCTION sandbox_leftover_due(int) OWNER TO sandbox_reaper;

REVOKE CREATE ON SCHEMA public FROM sandbox_reaper;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE sandbox_reaper FROM CURRENT_USER;
  END IF;
END
$$;

-- account_purge (1185): the new table has an account_id column, so the purge empties it. account_purge_tables() is 1244's list restated whole with that one name
-- added first; 1185's grant loop already ran, so the grants and row policies are added here in its shape.
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['sandbox_leftover_snapshots', 'verify_changes',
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

GRANT SELECT (account_id) ON sandbox_leftover_snapshots TO account_purger;
GRANT DELETE ON sandbox_leftover_snapshots TO account_purger;
CREATE POLICY account_purge_select ON sandbox_leftover_snapshots FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON sandbox_leftover_snapshots FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
