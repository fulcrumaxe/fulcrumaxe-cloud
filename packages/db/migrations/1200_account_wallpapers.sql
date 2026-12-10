-- D#955 PR1: AI-generated desktop wallpapers, per-account storage. Numbered 1200 by the Team Lead (claimed 12-09); re-check against main's highest right before merging.
--
--   account_wallpapers          one generated image per row, the bytes in a bytea column: a PNG, JPEG or WebP the route sniffed and measured (256 to 4096 px a side, at most 8 MiB), the prompt that made it
--                               (at most 500 characters), whether it was typed or a Surprise, the model, and the token counts the gateway reported when it reported them. Rows are immutable: no UPDATE
--                               is granted. The library cap (10) is the route's, taken under the account's advisory lock.
--   account_wallpaper_attempts  one row per generation attempt (the route's guard rows and its audit record: outcome, token counts, the estimated micro-USD, the model and the provider pinned). Never the prompt,
--                               the key or the bytes. A row with finished_at NULL and started_at within 150 s is the one in-flight generation; a crashed request frees itself by age.
--   Both tables: row security enabled and forced, one policy on account_id (and an active account). app_user reads, inserts by column and updates the attempt's closing columns; the image row is deleted by its owner.
--   account_purge_tables() is restated (1193's list, the newest, with these two tables; same attributes) and account_purger gets the same grants and the same two row policies 1185 gave every other table, so the purge empties them.
-- Expand-only. Rollback: DROP TABLE account_wallpapers, account_wallpaper_attempts; restate account_purge_tables() from 1193.

CREATE TABLE account_wallpapers (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  image         bytea       NOT NULL,
  content_type  text        NOT NULL CONSTRAINT account_wallpapers_type_check CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  width         integer     NOT NULL CONSTRAINT account_wallpapers_width_check CHECK (width BETWEEN 256 AND 4096),
  height        integer     NOT NULL CONSTRAINT account_wallpapers_height_check CHECK (height BETWEEN 256 AND 4096),
  byte_length   integer     NOT NULL CONSTRAINT account_wallpapers_bytes_check CHECK (byte_length BETWEEN 1 AND 8388608),
  sha256        bytea       NOT NULL CONSTRAINT account_wallpapers_sha_check CHECK (octet_length(sha256) = 32),
  prompt        text        NOT NULL CONSTRAINT account_wallpapers_prompt_check CHECK (char_length(prompt) BETWEEN 1 AND 500),
  prompt_source text        NOT NULL CONSTRAINT account_wallpapers_source_check CHECK (prompt_source IN ('typed', 'surprise')),
  model         text        NOT NULL,
  input_tokens  integer     CONSTRAINT account_wallpapers_in_check CHECK (input_tokens >= 0),
  output_tokens integer     CONSTRAINT account_wallpapers_out_check CHECK (output_tokens >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_wallpapers_length_matches CHECK (octet_length(image) = byte_length)
);
CREATE INDEX account_wallpapers_account_idx ON account_wallpapers (account_id, created_at DESC);

CREATE TABLE account_wallpaper_attempts (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  outcome           text        CONSTRAINT account_wallpaper_attempts_outcome_check CHECK (outcome IN
    ('ok', 'timeout', 'storage_failed', 'refused', 'invalid_image', 'zdr_unavailable', 'key_rejected', 'credits_exhausted', 'failed')),
  est_cost_micro_usd bigint     NOT NULL CONSTRAINT account_wallpaper_attempts_cost_check CHECK (est_cost_micro_usd >= 0),
  input_tokens      integer     CONSTRAINT account_wallpaper_attempts_in_check CHECK (input_tokens >= 0),
  output_tokens     integer     CONSTRAINT account_wallpaper_attempts_out_check CHECK (output_tokens >= 0),
  model             text        NOT NULL,
  provider          text        NOT NULL,
  CONSTRAINT account_wallpaper_attempts_closed_check CHECK ((finished_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX account_wallpaper_attempts_account_idx ON account_wallpaper_attempts (account_id, started_at DESC);

ALTER TABLE account_wallpapers ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_wallpapers FORCE ROW LEVEL SECURITY;
ALTER TABLE account_wallpaper_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_wallpaper_attempts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON account_wallpapers, account_wallpaper_attempts FROM PUBLIC;

CREATE POLICY tenant_isolation ON account_wallpapers TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY tenant_isolation ON account_wallpaper_attempts TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));

GRANT SELECT, DELETE ON account_wallpapers TO app_user;
GRANT INSERT (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model, input_tokens, output_tokens) ON account_wallpapers TO app_user;
GRANT SELECT ON account_wallpaper_attempts TO app_user;
GRANT INSERT (account_id, est_cost_micro_usd, model, provider) ON account_wallpaper_attempts TO app_user;
GRANT UPDATE (finished_at, outcome, est_cost_micro_usd, input_tokens, output_tokens) ON account_wallpaper_attempts TO app_user;

-- ---- the purge (the list as 1193 last restated it, with the two tables added; same attributes) -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY[
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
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
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

DO $$
DECLARE
  t   text;
  own text := $q$account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid$q$;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_wallpapers', 'account_wallpaper_attempts'] LOOP
    EXECUTE format('GRANT SELECT (account_id) ON public.%I TO account_purger', t);
    EXECUTE format('GRANT DELETE ON public.%I TO account_purger', t);
    EXECUTE format('CREATE POLICY account_purge_select ON public.%I FOR SELECT TO account_purger USING (%s)', t, own);
    EXECUTE format('CREATE POLICY account_purge_delete ON public.%I FOR DELETE TO account_purger USING (%s)', t, own);
  END LOOP;
END
$$;
