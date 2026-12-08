-- D#845 TR-10 (PR a): the leak detector on a two-repo twin's public repository webhooks.
--
-- A bot-authored pull request, comment, review or edit on the public repo that carries a private name or secret-shaped text, a bot "approved"
-- review, or an auto-merge the bot armed, halts the engine on the twin. The webhook cannot use engine_halt_set (1031): that function needs a person
-- (engine_halt_assert_person), and a halt must not wait for one. So this migration adds:
--
--   1. twin_leak_findings              one row per finding: the place, the rule key, the comment's GraphQL node id (so PR b can offer "Hide comment" as the
--                                      person), the event, and what the host did about it (dismiss a review, disable auto-merge) once it has. This is the
--                                      Needs you item's source. RLS per account; app_user reads, only the definer writes.
--   2. engine_halt_set_by_leak_detector  SECURITY DEFINER, owned by engine_halt_definer (1031's bracket). It can only SET a halt, never clear one. It is bound to
--                                      the session's account, refuses a session that names a person or a runner, and finds the twin by the GitHub repository id
--                                      of its PUBLIC repo: a repo that is not the public side of a live two_repo twin of the account is refused. It halts the
--                                      twin's private repo (where the engine runs), writes halted_by NULL (no person did it) and one finding, and audits both.
--   3. twin_leak_host_action_record    records whether the host-side action (dismiss the approval, disable auto-merge) worked, once per finding, and audits it.
--   4. engine_halt_definer gains what these read and write, by column and in the session's account only: repo_twins (six columns), repos.gh_repo_id,
--      twin_leak_findings, and the audit insert (three actions).
--
--   5. account_purge_tables() is restated whole, from the body 1192 leaves (1185's list plus app_model_limits from 1191 and vercel_oauth_states from 1192), with twin_leak_findings
--                                      added, and account_purger gets its account_id read, DELETE and the two account_purge_* policies on the new table, so a purge empties the findings too (the inventory
--                                      test fails for an account_id table the purge does not name).
--
-- The audit_log INSERT policy of engine_halt_definer is new (1167 restated repo_twins_owner's list; this role had none), and lists exactly
-- engine_halt.set, twin.leak_found and twin.leak_host_action.
--
-- Depends on 1031/1038 (engine_halt_definer, engine_repo_controls.halted_by), 1097 (repo_twins) and 1167 (repo_twins.mode), so it is held back with them.
-- Numbered 1193 by the Team Lead. Restates account_purge_tables() from 1192's body (1185's, then 1191's and 1192's entries): it is the last of the three migrations that restate it, so it carries every entry.
-- Rollback: DROP FUNCTION twin_leak_host_action_record(uuid, text), engine_halt_set_by_leak_detector(bigint, text, text, text, text, text, text, text); DROP TABLE twin_leak_findings;
-- Restate account_purge_tables() from 1192 without twin_leak_findings.
-- DROP POLICY engine_halt_definer_audit ON audit_log; DROP POLICY engine_halt_definer_select ON repo_twins; REVOKE the column grants below from engine_halt_definer.

CREATE TABLE twin_leak_findings (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL,
  twin_id         uuid        NOT NULL,
  repo_id         uuid        NOT NULL,
  event           text        NOT NULL CONSTRAINT twin_leak_findings_event_check CHECK (event IN ('pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'issues')),
  action          text        NOT NULL CONSTRAINT twin_leak_findings_action_check CHECK (action ~ '^[a-z_]{1,40}$'),
  reason          text        NOT NULL CONSTRAINT twin_leak_findings_reason_check CHECK (reason IN ('private_name', 'secret_shaped', 'bot_approval', 'auto_merge_enabled', 'bot_id_unknown')),
  place           text        NOT NULL CONSTRAINT twin_leak_findings_place_check CHECK (place ~ '^[ -~]{1,200}$'),
  rule_key        text        CONSTRAINT twin_leak_findings_rule_key_check CHECK (rule_key IS NULL OR rule_key ~ '^[A-Za-z0-9_#.:-]{1,80}$'),
  comment_node_id text        CONSTRAINT twin_leak_findings_node_check CHECK (comment_node_id IS NULL OR comment_node_id ~ '^[A-Za-z0-9_=-]{4,200}$'),
  host_action     text        CONSTRAINT twin_leak_findings_host_action_check CHECK (host_action IS NULL OR host_action IN ('dismiss_review', 'disable_auto_merge')),
  host_outcome    text        CONSTRAINT twin_leak_findings_host_outcome_check CHECK (host_outcome IS NULL OR host_outcome IN ('done', 'failed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT twin_leak_findings_outcome_needs_action CHECK (host_outcome IS NULL OR host_action IS NOT NULL),
  FOREIGN KEY (account_id, twin_id) REFERENCES repo_twins (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, repo_id) REFERENCES repos (account_id, id) ON DELETE CASCADE
);
CREATE INDEX twin_leak_findings_account_created ON twin_leak_findings (account_id, created_at DESC);

ALTER TABLE twin_leak_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE twin_leak_findings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON twin_leak_findings FROM PUBLIC;
GRANT SELECT ON twin_leak_findings TO app_user;
CREATE POLICY tenant_isolation_select ON twin_leak_findings FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));

-- ---- what engine_halt_definer reads and writes for the detector (the session's account only) --------------------------
GRANT SELECT (id, account_id, public_repo_id, private_repo_id, mode, state) ON repo_twins TO engine_halt_definer;
CREATE POLICY engine_halt_definer_select ON repo_twins FOR SELECT TO engine_halt_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
GRANT SELECT (gh_repo_id) ON repos TO engine_halt_definer;
GRANT SELECT, INSERT ON twin_leak_findings TO engine_halt_definer;
GRANT UPDATE (host_outcome) ON twin_leak_findings TO engine_halt_definer;
CREATE POLICY engine_halt_definer_select ON twin_leak_findings FOR SELECT TO engine_halt_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY engine_halt_definer_insert ON twin_leak_findings FOR INSERT TO engine_halt_definer
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY engine_halt_definer_update ON twin_leak_findings FOR UPDATE TO engine_halt_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
GRANT INSERT (account_id, actor, action, payload, created_at) ON audit_log TO engine_halt_definer;
CREATE POLICY engine_halt_definer_audit ON audit_log FOR INSERT TO engine_halt_definer
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND action IN ('engine_halt.set', 'twin.leak_found', 'twin.leak_host_action'));

-- ---- the account purge (1185) must empty the new table -----------------------------------------------------------------------------------------------
-- Restated whole from 1192's body (1185's list, app_model_limits from 1191, vercel_oauth_states from 1192), with twin_leak_findings before repo_twins (its foreign keys cascade, but the purge names every account_id table). The owner and
-- ACL of the function stay as 1185 left them (CREATE OR REPLACE keeps both).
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
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON twin_leak_findings TO account_purger;
GRANT DELETE ON twin_leak_findings TO account_purger;
CREATE POLICY account_purge_select ON twin_leak_findings FOR SELECT TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON twin_leak_findings FOR DELETE TO account_purger USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);

-- ---- ownership bracket (1031's shape) ------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'engine_halt_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_halt_definer; cannot ALTER FUNCTION ... OWNER TO engine_halt_definer';
    END IF;
    GRANT engine_halt_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO engine_halt_definer;

-- Sets the halt of the twin whose PUBLIC repository has GitHub id p_gh_repo_id, and records the finding. It never clears a halt. Answers the finding, the epoch and whether this call is
-- the one that set the halt (false: it was halted already; the finding is still recorded).
-- The session must be a tenant session of an active account with no person (a person halts with engine_halt_set), no runner, and not platform_ops.
CREATE FUNCTION engine_halt_set_by_leak_detector(p_gh_repo_id bigint, p_event text, p_action text, p_reason text, p_place text, p_rule_key text, p_comment_node_id text, p_host_action text)
RETURNS TABLE (o_finding uuid, o_halt_epoch integer, o_newly_halted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct  uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  t_id  uuid;
  t_pub uuid;
  t_priv uuid;
  r     public.engine_repo_controls%ROWTYPE;
  fid   uuid;
  newly boolean := false;
BEGIN
  IF pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
     OR acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'engine_halt_set_by_leak_detector: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_gh_repo_id IS NULL OR p_gh_repo_id < 1
     OR p_event IS NULL OR p_event NOT IN ('pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'issues')
     OR p_action IS NULL OR p_action !~ '^[a-z_]{1,40}$'
     OR p_reason IS NULL OR p_reason NOT IN ('private_name', 'secret_shaped', 'bot_approval', 'auto_merge_enabled', 'bot_id_unknown')
     OR p_place IS NULL OR p_place !~ '^[ -~]{1,200}$'
     OR (p_rule_key IS NOT NULL AND p_rule_key !~ '^[A-Za-z0-9_#.:-]{1,80}$')
     OR (p_comment_node_id IS NOT NULL AND p_comment_node_id !~ '^[A-Za-z0-9_=-]{4,200}$')
     OR (p_host_action IS NOT NULL AND p_host_action NOT IN ('dismiss_review', 'disable_auto_merge')) THEN
    RAISE EXCEPTION 'engine_halt_set_by_leak_detector: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The twin: a live two_repo twin of this account, with a private repo (where the engine runs), whose PUBLIC repo has this GitHub id.
  SELECT x.id, x.public_repo_id, x.private_repo_id INTO t_id, t_pub, t_priv FROM public.repo_twins x
   WHERE x.account_id = acct AND x.mode = 'two_repo' AND x.state <> 'removed' AND x.private_repo_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.repos rp WHERE rp.account_id = acct AND rp.id = x.public_repo_id AND rp.gh_repo_id = p_gh_repo_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'engine_halt_set_by_leak_detector: no such twin' USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO public.engine_repo_controls (account_id, repo_id) VALUES (acct, t_priv) ON CONFLICT DO NOTHING;
  SELECT * INTO r FROM public.engine_repo_controls c WHERE c.account_id = acct AND c.repo_id = t_priv FOR UPDATE;
  IF r.halted_at IS NULL THEN
    UPDATE public.engine_repo_controls c
       SET halted_at = clock_timestamp(), halt_action_id = gen_random_uuid(), halt_epoch = c.halt_epoch + 1, halted_by = NULL, updated_at = clock_timestamp()
     WHERE c.account_id = acct AND c.repo_id = t_priv
    RETURNING * INTO r;
    newly := true;
  END IF;
  INSERT INTO public.twin_leak_findings (account_id, twin_id, repo_id, event, action, reason, place, rule_key, comment_node_id, host_action)
  VALUES (acct, t_id, t_pub, p_event, p_action, p_reason, p_place, p_rule_key, p_comment_node_id, p_host_action)
  RETURNING id INTO fid;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, 'system:leak_detector', 'twin.leak_found',
          jsonb_build_object('actor', 'system:leak_detector', 'finding_id', fid, 'twin_id', t_id, 'repo_id', t_pub, 'event', p_event, 'reason', p_reason, 'rule_key', p_rule_key), clock_timestamp());
  IF newly THEN
    INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
    VALUES (acct, 'system:leak_detector', 'engine_halt.set',
            jsonb_build_object('actor', 'system:leak_detector', 'repo_id', t_priv, 'halt_epoch', r.halt_epoch, 'kind', 'leak_detector'), clock_timestamp());
  END IF;
  RETURN QUERY SELECT fid, r.halt_epoch, newly;
END
$$;

-- Records the outcome of the host-side action a finding named (done or failed), once. Answers whether this call recorded it.
CREATE FUNCTION twin_leak_host_action_record(p_finding uuid, p_outcome text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  f    public.twin_leak_findings%ROWTYPE;
BEGIN
  IF pg_has_role(session_user, 'platform_ops', 'MEMBER') OR pg_has_role(session_user, 'agent_run_writer', 'MEMBER')
     OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
     OR acct IS NULL OR NOT public.account_is_active(acct) THEN
    RAISE EXCEPTION 'twin_leak_host_action_record: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_finding IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('done', 'failed') THEN
    RAISE EXCEPTION 'twin_leak_host_action_record: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.twin_leak_findings x SET host_outcome = p_outcome
   WHERE x.id = p_finding AND x.account_id = acct AND x.host_action IS NOT NULL AND x.host_outcome IS NULL
  RETURNING * INTO f;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (acct, 'system:leak_detector', 'twin.leak_host_action',
          jsonb_build_object('actor', 'system:leak_detector', 'finding_id', f.id, 'twin_id', f.twin_id, 'host_action', f.host_action, 'outcome', p_outcome), clock_timestamp());
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION engine_halt_set_by_leak_detector(bigint, text, text, text, text, text, text, text), twin_leak_host_action_record(uuid, text) FROM PUBLIC;
ALTER FUNCTION engine_halt_set_by_leak_detector(bigint, text, text, text, text, text, text, text) OWNER TO engine_halt_definer;
ALTER FUNCTION twin_leak_host_action_record(uuid, text) OWNER TO engine_halt_definer;
-- EXECUTE after the transfer (a transfer rewrites the ACL entries that named the old owner). app_user is the role the webhook's tenant session uses.
GRANT EXECUTE ON FUNCTION engine_halt_set_by_leak_detector(bigint, text, text, text, text, text, text, text), twin_leak_host_action_record(uuid, text) TO app_user;

REVOKE CREATE ON SCHEMA public FROM engine_halt_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE engine_halt_definer FROM CURRENT_USER;
  END IF;
END
$$;
