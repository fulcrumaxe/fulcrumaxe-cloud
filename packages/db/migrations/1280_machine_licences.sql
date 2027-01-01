-- D#6 (M4): the licence an account needs for a new Workspaces server.
--
--   machine_licences   one row per licence an account holds: what kind, how many people and servers it includes, where it came from, and when it was given and taken back. Bought once: it does not
--                      lapse. Only a grant made by an operator has an end date. app_user reads its own account's rows and writes none; platform_ops (the operator script, and later the checkout)
--                      adds rows and may change nothing on one but revoked_at. No DELETE for either: a row goes only with its account.
--   managed_servers.licence_id   the licence a server was made under, so that each licence's places are counted by themselves. The foreign key carries account_id: a server can't name another
--                      account's licence. NULL on rows made before this, which take no place.
--
-- Expand-only: one new table, one new column, account_purge_tables() restated with the table's name added.

CREATE TABLE machine_licences (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind              text NOT NULL CONSTRAINT machine_licences_kind_check CHECK (kind IN ('personal', 'business')),
  people_included   integer NOT NULL CONSTRAINT machine_licences_people_check CHECK (people_included >= 1),
  servers_included  integer NOT NULL DEFAULT 1 CONSTRAINT machine_licences_servers_check CHECK (servers_included >= 1),
  -- 'file' is a signed licence file handed in once (not built yet): source_ref is what names the file, and one file serves one account only.
  source            text NOT NULL CONSTRAINT machine_licences_source_check CHECK (source IN ('checkout', 'grant', 'file')),
  source_ref        text NULL,
  granted_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NULL,
  revoked_at        timestamptz NULL,
  CONSTRAINT machine_licences_end_only_for_grants CHECK ((source = 'grant') = (expires_at IS NOT NULL)),
  CONSTRAINT machine_licences_ref_for_bought CHECK (source = 'grant' OR source_ref IS NOT NULL),
  UNIQUE (account_id, id)
);
-- One checkout and one file make one licence, whatever account asks second.
CREATE UNIQUE INDEX machine_licences_source_ref_idx ON machine_licences (source, source_ref) WHERE source_ref IS NOT NULL;

ALTER TABLE machine_licences ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_licences FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_select ON machine_licences FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY platform_ops_read ON machine_licences FOR SELECT TO platform_ops USING (true);
CREATE POLICY platform_ops_insert ON machine_licences FOR INSERT TO platform_ops WITH CHECK (true);
CREATE POLICY platform_ops_update ON machine_licences FOR UPDATE TO platform_ops USING (true) WITH CHECK (true);

REVOKE ALL ON machine_licences FROM PUBLIC;
GRANT SELECT ON machine_licences TO app_user, platform_ops;
GRANT INSERT ON machine_licences TO platform_ops;
GRANT UPDATE (revoked_at) ON machine_licences TO platform_ops;

ALTER TABLE managed_servers ADD COLUMN licence_id uuid NULL;
ALTER TABLE managed_servers ADD CONSTRAINT managed_servers_licence_fk FOREIGN KEY (account_id, licence_id) REFERENCES machine_licences (account_id, id);
GRANT SELECT (licence_id), INSERT (licence_id) ON managed_servers TO app_user;

-- A licence is never part of a verification run: the new table gets the guard every table has (1244).
SELECT verify_attach_guard('machine_licences');

-- account_purge (1185): 1255's list (the newest) restated whole with 'machine_licences' added right after 'managed_servers', whose rows name it. 1185's grant loop already ran, so the grants and row
-- policies are added here in its shape.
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
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_licences', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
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

GRANT SELECT (account_id) ON machine_licences TO account_purger;
GRANT DELETE ON machine_licences TO account_purger;
CREATE POLICY account_purge_select ON machine_licences FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON machine_licences FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
