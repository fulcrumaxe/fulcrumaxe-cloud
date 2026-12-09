-- AR-06 (D#934): "Sign in with Vercel" as a second way to fill the SAME account connection (0885), not a second connection.
--
-- vercel_connections gains:
--   method                 'token' (a pasted API token, every existing row) or 'oauth' (the customer signed in with Vercel).
--   expires_at             when the sealed access token stops working; NULL for a pasted token, which has no known expiry.
--   refresh_ciphertext/_nonce/_wrapped_dek   the sealed refresh token, same envelope as the access token with its own AAD purpose
--                          ('vercel_refresh'); NULL for a pasted token and for a sign-in that was granted no refresh token.
-- The shape check ties them together: an oauth row always has an expiry, and the three refresh columns are all set or all NULL.
-- The access token keeps token_ciphertext/_nonce/_wrapped_dek (purpose 'vercel_token'), so the one resolver and the one rotation path still apply.
--
-- vercel_oauth_states: one row per sign-in the customer has started and not finished. The row holds only the SHA-256 of the state (the state itself
-- goes to the browser, never to the database) and the PKCE verifier sealed under the platform key. It is bound to the account AND the user who
-- started it, lives 15 minutes at most, and the callback deletes it as it reads it, so a state works once.
--
-- No definer function is added or replaced (audit_write is untouched: sign-in connects reuse 'vercel_connection.connect' and '.rotate').
-- account_purge_tables() (1185, restated by 1191 with app_model_limits) is restated whole at the end of the file with vercel_oauth_states added, and account_purger gets its
-- account_id read, DELETE and the two account_purge_* policies on the new table (the inventory test fails for an account_id table the purge does not name).
--
-- Expand-only. Rollback: restate account_purge_tables() as 1191 left it (without vercel_oauth_states); DROP TABLE vercel_oauth_states; ALTER TABLE vercel_connections DROP CONSTRAINT vercel_connections_method_shape, then DROP the four columns and method.
ALTER TABLE vercel_connections
  ADD COLUMN method text NOT NULL DEFAULT 'token' CHECK (method IN ('token', 'oauth')),
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN refresh_ciphertext bytea,
  ADD COLUMN refresh_nonce bytea,
  ADD COLUMN refresh_wrapped_dek bytea;

ALTER TABLE vercel_connections ADD CONSTRAINT vercel_connections_method_shape CHECK (
  (method = 'token' AND expires_at IS NULL AND refresh_ciphertext IS NULL AND refresh_nonce IS NULL AND refresh_wrapped_dek IS NULL)
  OR (method = 'oauth' AND expires_at IS NOT NULL
      AND ((refresh_ciphertext IS NULL AND refresh_nonce IS NULL AND refresh_wrapped_dek IS NULL)
        OR (refresh_ciphertext IS NOT NULL AND refresh_nonce IS NOT NULL AND refresh_wrapped_dek IS NOT NULL)))
);

CREATE TABLE vercel_oauth_states (
  state_hash           bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
  account_id           uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  user_id              uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  verifier_ciphertext  bytea NOT NULL,
  verifier_nonce       bytea NOT NULL,
  verifier_wrapped_dek bytea NOT NULL,
  kek_version          integer NOT NULL CHECK (kek_version >= 1),
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  CONSTRAINT vercel_oauth_states_lifetime CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX vercel_oauth_states_owner_idx ON vercel_oauth_states (account_id, user_id);

ALTER TABLE vercel_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE vercel_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vercel_oauth_states TO app_user
  USING (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = vercel_oauth_states.account_id AND m.user_id = vercel_oauth_states.user_id)
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  )
  WITH CHECK (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = vercel_oauth_states.account_id AND m.user_id = vercel_oauth_states.user_id)
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  );
-- An owner or admin of the account may also see and DELETE any pending sign-in row of the account (and nothing else on it): disconnecting Vercel clears
-- every pending sign-in so one started before cannot reconnect, and starting a sign-in sweeps the account's expired ones. The SELECT arm is needed
-- because Postgres applies the SELECT policies to a DELETE whose WHERE reads a column; a row holds only a hash and a sealed verifier that opens only with
-- the platform key. Permissive policies OR together, so this adds read and delete reach inside the account; INSERT and UPDATE stay own-row. Consuming a
-- state is still bound to the person by the consuming query itself (state_hash AND account AND user), which a test pins with a second admin.
CREATE POLICY admin_clear_select ON vercel_oauth_states FOR SELECT TO app_user
  USING (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = vercel_oauth_states.account_id
                  AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  );
CREATE POLICY admin_clear ON vercel_oauth_states FOR DELETE TO app_user
  USING (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = vercel_oauth_states.account_id
                  AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND m.role IN ('owner', 'admin'))
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON vercel_oauth_states TO app_user;

-- ---- the account purge (1185) must empty the new tables ----------------------------------------------------------------------------------------------
-- Restated whole from 1191's body (1185's list plus app_model_limits; nothing between 1185 and this file changes it other than 1191), with vercel_oauth_states added next to vercel_connections (its foreign keys cascade, but the purge names every account_id table). The inventory test fails for an account_id table the purge does not name; account_purger gets its account_id read, DELETE and the two account_purge_* policies on the table, so a purge also removes a pending sign-in.
-- The owner and ACL of the function stay as 1185 left them (CREATE OR REPLACE keeps both).
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON vercel_oauth_states TO account_purger;
GRANT DELETE ON vercel_oauth_states TO account_purger;
CREATE POLICY account_purge_select ON vercel_oauth_states FOR SELECT TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON vercel_oauth_states FOR DELETE TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
