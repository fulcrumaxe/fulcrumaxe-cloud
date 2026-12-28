-- D#1013: Close in Pipeline takes an optional reason, kept with the closing together with who closed it.
--
--   work_item_closings  one row per Close that recorded a `to_stage = 'closed'` transition, keyed on that transition's id (so a closing
--                        can never change what it is about, and a keyed repeat of Close never makes a second row). `reason` is the
--                        person's own words, NULL when they left none (empty or whitespace-only is no reason, checked in @fx/core before
--                        anything is written). `closed_by` names who closed it; SET NULL when that user is later removed, so the row and
--                        its reason stand after that. Append-only: app_user holds SELECT and a column-listed INSERT, never UPDATE or
--                        DELETE, so a closing never changes once written.
--
-- Modelled on packages/db/migrations/1242_verify_person_answers.sql (a table of free text written once, read by the tenant, closed to
-- UPDATE/DELETE for app_user) rather than on work_item_corrections: a close reason carries none of a correction's proposed/accepted/applied
-- lifecycle, and a table of its own keeps "never in a prompt" structural (packages/pipeline/src/review/context.ts's `person_request` matches
-- only `request_changes:<correction id>` refs joined to work_item_corrections, so a closing can never reach it).
--
-- Expand-only: one new table, account_purge_tables() restated with its name added. closeWorkItem writes this row in the same transaction
-- as the work_item_transitions row it is about (a recorded table), so a verification run's Close must write it too: verify_recorded_tables()
-- is restated with it added (immediately before work_item_transitions, the child restored before its parent, as work_item_corrections already
-- is for requestChanges), with verify_keeper's grant and policy in 1251's shape.

CREATE TABLE work_item_closings (
  transition_id uuid PRIMARY KEY REFERENCES work_item_transitions (id) ON DELETE CASCADE,
  account_id    uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  work_item_id  uuid NOT NULL,
  reason        text NULL CONSTRAINT work_item_closings_reason_check CHECK (length(reason) <= 500 AND length(btrim(reason, E' \t\r\n')) >= 1),
  closed_by     uuid NULL REFERENCES users (id) ON DELETE SET NULL,
  closed_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, work_item_id) REFERENCES work_items (account_id, id) ON DELETE CASCADE
);
CREATE INDEX work_item_closings_item_idx ON work_item_closings (account_id, work_item_id, closed_at);

ALTER TABLE work_item_closings ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_closings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_select ON work_item_closings FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
-- A closing is about a move to closed of this same account and item: the insert is refused for any other transition.
CREATE POLICY admin_insert ON work_item_closings FOR INSERT TO app_user
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM work_item_transitions t
                           WHERE t.id = work_item_closings.transition_id AND t.account_id = work_item_closings.account_id
                             AND t.work_item_id = work_item_closings.work_item_id AND t.to_stage = 'closed')
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
              AND closed_by = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m
                           WHERE m.account_id = work_item_closings.account_id AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin')));

REVOKE ALL ON work_item_closings FROM PUBLIC;
GRANT SELECT ON work_item_closings TO app_user;
GRANT INSERT (transition_id, account_id, work_item_id, reason, closed_by) ON work_item_closings TO app_user;

-- D#6 (1247): work_item_id is a new key into work_items.id, so it gets the same practice-row guard every other such key has,
-- refusing a practice item's id outside that run's own marked requests and the put-back / purge (verify_keeper, account_purger).
CREATE TRIGGER verify_ref_work_item_id BEFORE INSERT OR UPDATE OF work_item_id ON work_item_closings FOR EACH ROW
  WHEN (NEW.work_item_id IS NOT NULL AND current_user NOT IN ('verify_keeper', 'account_purger'))
  EXECUTE FUNCTION public.verify_refuse_practice_reference('work_item_id');

-- verify_recorded_tables() is 1251's list (the newest) restated whole with 'work_item_closings' added right before 'work_item_transitions':
-- closeWorkItem writes both in the one transaction a verification run's Close presses, so both must be recorded (and so restored) together.
CREATE OR REPLACE FUNCTION verify_recorded_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['account_interview_settings', 'account_notices', 'account_wallpapers', 'context_rules', 'discussion_comments', 'discussion_revisions', 'discussions',
                   'interview_sessions', 'onboarding_tracks', 'work_item_corrections', 'work_item_closings', 'work_item_transitions', 'work_items'] $$;

-- The put-back reads and writes it, one account at a time, in 1251's shape; then the guard (1244: every table either records, passes, or is refused).
DO $$
DECLARE
  own constant text := $q$account_id = NULLIF(current_setting('app.verify_restore_account', true), '')::uuid$q$;
BEGIN
  GRANT SELECT, INSERT, UPDATE, DELETE ON work_item_closings TO verify_keeper;
  EXECUTE format('CREATE POLICY verify_keeper_all ON work_item_closings FOR ALL TO verify_keeper USING (%s) WITH CHECK (%s)', own, own);
END
$$;
SELECT verify_attach_guard('work_item_closings');

-- account_purge (1185): the new table has an account_id column, so the purge empties it, immediately before work_item_transitions
-- (a closing goes with the transition it is about). account_purge_tables() is 1250's list (the newest) restated whole with that one
-- name added; 1185's grant loop already ran, so the grants and row policies are added here in its shape.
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
    'work_item_supersedes', 'work_item_closings', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON work_item_closings TO account_purger;
GRANT DELETE ON work_item_closings TO account_purger;
CREATE POLICY account_purge_select ON work_item_closings FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON work_item_closings FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
