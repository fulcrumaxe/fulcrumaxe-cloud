-- D#7 part 1 of 2: a review records that a person looked at a class 2 receipt (`class = 'human_over_the_loop'`). Reviewing is any active
-- member of the account -- a review destroys nothing and only names who looked, unlike a reversal (owner or admin only, `receipts.ts`
-- `minRole: "admin"`). The press is recorded once, for good, in `receipt_reviews`, written only by `receipt_review_mark`, a SECURITY
-- DEFINER function in the shape of `work_item_correction_definer` (migration 0780). Part 2 (the periodic digest and its one allowed
-- interruption) reads `countUnreviewedClass2`, shipped here with no caller yet -- intentional, see packages/db/src/receiptReviews.ts.
--
-- Who may mark: any active member of the session's account (no owner/admin gate, unlike a reversal -- a review only records that a
-- person looked). The account and the user come from the session only; the function's signature takes neither.
--
-- Idempotent and race-free: `receipt_review_mark` takes a per-(account, receipt) advisory lock (0931's shape), then
-- `INSERT ... ON CONFLICT (receipt_id) DO NOTHING RETURNING ...`, and only when that returns no row, reads the row already there. A
-- second call -- by the same member or a different one -- changes nothing and answers the first call's `reviewed_at`/`reviewed_by`.
--
-- Audit: one `audit_log` row, action `receipt.reviewed`, on the first insert only; a replay writes none. The role's own INSERT policy on
-- `audit_log` names that one action, the same shape as 0780's.
--
-- Structural touches on `decision_receipts`: exactly two, both additive --
--   * `decision_receipts_account_id_id_key`: `0400_decisions.sql` declares `id` PRIMARY KEY only, so `receipt_reviews`'s composite FK
--     below (account_id, receipt_id) has no referenced key to point at without this UNIQUE first.
--   * `decision_receipts_class2_by_account`: a partial index on the account's class 2 receipts, for `countUnreviewedClass2`'s per-account
--     window (0780's own unapplied-notes partial index is the shape this copies).
-- The only privilege touch on `decision_receipts` is the new role's own column-level SELECT below; no UPDATE, no new grant to app_user,
-- no change to the receipt writer or the reversal routes.
--
-- account_purge_tables() (1217's list, the newest on main) is restated whole with `receipt_reviews` added before `decision_receipts` --
-- it has an account_id column, so the purge must empty it, and its FK onto `decision_receipts` is ON DELETE NO ACTION, so it has to go
-- first; account_purger gets the same grants and the same two row policies 1185 gave every other table.
--
-- Numbered above the highest migration on the code plane. Re-checked against main right before merging and renumbered to stay above it.

ALTER TABLE decision_receipts ADD CONSTRAINT decision_receipts_account_id_id_key UNIQUE (account_id, id);

CREATE INDEX decision_receipts_class2_by_account ON decision_receipts (account_id, created_at DESC) WHERE class = 'human_over_the_loop';

DO $$
DECLARE
  n text := 'receipt_review_definer';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', n);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role % still has a privileged attribute', n;
  END IF;
END
$$;

CREATE TABLE receipt_reviews (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  receipt_id  uuid NOT NULL UNIQUE,
  reviewed_by uuid REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, receipt_id) REFERENCES decision_receipts (account_id, id) ON DELETE NO ACTION
);

ALTER TABLE receipt_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_reviews FORCE ROW LEVEL SECURITY;

-- What the definer reads and writes, column by column. decision_receipts: that the receipt belongs to the account and its class.
-- account_members: the caller's own row (any role -- reviewing has no role gate). accounts: that the account is active.
-- receipt_reviews: the one row it inserts, and the one it reads back on a replay (also needed for its own RETURNING). audit_log: one
-- row per first mark.
GRANT USAGE ON SCHEMA public TO receipt_review_definer;
GRANT SELECT (id, account_id, class) ON decision_receipts TO receipt_review_definer;
GRANT SELECT (account_id, user_id) ON account_members TO receipt_review_definer;
GRANT SELECT (id, deleted_at) ON accounts TO receipt_review_definer;
GRANT SELECT (id, account_id, receipt_id, reviewed_by, reviewed_at),
      INSERT (id, account_id, receipt_id, reviewed_by)
  ON receipt_reviews TO receipt_review_definer;
GRANT INSERT (account_id, actor, action, payload, created_at) ON audit_log TO receipt_review_definer;

-- Read only, for the tenant (any member, same as the row's own data -- see file header). No write for anyone but the definer.
GRANT SELECT (id, account_id, receipt_id, reviewed_by, reviewed_at) ON receipt_reviews TO app_user;

CREATE POLICY tenant_isolation_select ON receipt_reviews FOR SELECT TO app_user
  USING (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  );
CREATE POLICY receipt_review_definer_select ON receipt_reviews FOR SELECT TO receipt_review_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY receipt_review_definer_insert ON receipt_reviews FOR INSERT TO receipt_review_definer
  WITH CHECK (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND reviewed_by = NULLIF(current_setting('app.user_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = receipt_reviews.account_id AND m.user_id = receipt_reviews.reviewed_by)
    AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid))
  );
CREATE POLICY receipt_review_definer_select ON decision_receipts FOR SELECT TO receipt_review_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
-- Shows this role only the caller's own membership row, as 0757, 0759, 0770 and 0780 do.
CREATE POLICY receipt_review_definer_select ON account_members FOR SELECT TO receipt_review_definer
  USING (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
  );
CREATE POLICY receipt_review_definer_select ON accounts FOR SELECT TO receipt_review_definer USING (true);
CREATE POLICY receipt_review_definer_audit ON audit_log FOR INSERT TO receipt_review_definer
  WITH CHECK (
    account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    AND action = 'receipt.reviewed'
  );

-- Ownership bracket (0763's shape): a non-superuser migrator needs SET on the role for ALTER ... OWNER TO, and the role has CREATE on
-- public only for that transfer. Both are reset at the end.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'receipt_review_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on receipt_review_definer; cannot ALTER FUNCTION ... OWNER TO receipt_review_definer';
    END IF;
    GRANT receipt_review_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO receipt_review_definer;

CREATE FUNCTION receipt_review_mark(p_receipt_id uuid)
RETURNS TABLE (o_reviewed_at timestamptz, o_reviewed_by uuid, o_created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct        uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  usr         uuid;
  found_id    uuid;
  found_class text;
  new_review  uuid := gen_random_uuid();
  v_at        timestamptz;
  v_by        uuid;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'receipt_review_mark: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT m.user_id INTO usr FROM public.account_members m
   WHERE m.account_id = acct AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid;
  IF acct IS NULL OR NOT account_is_active(acct) OR usr IS NULL THEN
    RAISE EXCEPTION 'receipt_review_mark: caller is not a member of an active account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_receipt_id IS NULL THEN
    RAISE EXCEPTION 'receipt_review_mark: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT r.id, r.class INTO found_id, found_class FROM public.decision_receipts r WHERE r.id = p_receipt_id AND r.account_id = acct;
  IF found_id IS NULL THEN
    RAISE EXCEPTION 'receipt_review_mark: no such receipt' USING ERRCODE = 'no_data_found';
  END IF;
  IF found_class <> 'human_over_the_loop' THEN
    RAISE EXCEPTION 'receipt_review_mark: not_reviewable' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One writer at a time per receipt, so the loser of two concurrent presses cannot miss the row the winner is about to commit.
  PERFORM pg_advisory_xact_lock(hashtextextended('receipt_review:' || acct::text || ':' || p_receipt_id::text, 0));

  INSERT INTO public.receipt_reviews (id, account_id, receipt_id, reviewed_by)
  VALUES (new_review, acct, p_receipt_id, usr)
  ON CONFLICT (receipt_id) DO NOTHING
  RETURNING reviewed_at, reviewed_by INTO v_at, v_by;

  IF v_at IS NOT NULL THEN
    INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
    VALUES (acct, usr::text, 'receipt.reviewed', jsonb_build_object('receipt_id', p_receipt_id, 'review_id', new_review), clock_timestamp());
    RETURN QUERY SELECT v_at, v_by, true;
    RETURN;
  END IF;

  SELECT rr.reviewed_at, rr.reviewed_by INTO v_at, v_by FROM public.receipt_reviews rr WHERE rr.receipt_id = p_receipt_id AND rr.account_id = acct;
  RETURN QUERY SELECT v_at, v_by, false;
END;
$$;

REVOKE ALL ON FUNCTION receipt_review_mark(uuid) FROM PUBLIC;
ALTER FUNCTION receipt_review_mark(uuid) OWNER TO receipt_review_definer;
-- EXECUTE after the transfer (a transfer rewrites the ACL entries that named the old owner), to app_user alone. platform_ops gains
-- nothing anywhere in this file -- no table grant, no policy, no EXECUTE.
GRANT EXECUTE ON FUNCTION receipt_review_mark(uuid) TO app_user;
REVOKE CREATE ON SCHEMA public FROM receipt_review_definer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE receipt_review_definer FROM CURRENT_USER;
  END IF;
END
$$;

-- account_purge (1185): receipt_reviews has an account_id column, so the purge must empty it too, as a child of decision_receipts
-- (its FK is ON DELETE NO ACTION -- the account_purge_tables() order matters, children before parents). 1185's own grant loop already
-- ran, so the grants and row policies it would have added for this table are added here explicitly, in its exact shape.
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
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON receipt_reviews TO account_purger;
GRANT DELETE ON receipt_reviews TO account_purger;
CREATE POLICY account_purge_select ON receipt_reviews FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON receipt_reviews FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
