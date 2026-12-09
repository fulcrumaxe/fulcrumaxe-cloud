-- D#587 (bug 50, the resume half): `host_resumed` becomes a known engine event kind, so the cloud accepts the event the runner sends when a person lifts a local stop
-- with `fx-runner engine-host resume`. Without it the Team app keeps showing the engine as stopped on the machine.
--
-- What: engine_kind_spec (the body validator) and engine_kind_panels (the panels a kind refreshes) are re-carried whole from 1063's, the newest, with the one case each. The event has
-- no fields (an empty req and opt), and like host_stopped it only moves the repo's status line. engine_events_ingest is not touched: it never names the kind, and `host_resumed` is
-- always-on in the protocol, so the watch-mode drop list does not hold it back. Grants, owner and the rest of 1063's are unchanged (CREATE OR REPLACE keeps them).
--
-- Rollback (expand/contract): a later migration may drop the case; rows of this kind only add. Numbered 1197 by the Team Lead; merges in number order.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'engine_bridge_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on engine_bridge_definer; cannot replace its functions';
    END IF;
    GRANT engine_bridge_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION engine_kind_spec(p_kind text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
  role_e   text := 'e:executor|code-reviewer|security-reviewer|project-manager|acceptance-tester|browser-tester|technical-architect|product-owner|cost-analyst|performance-expert|security-expert|researcher|mission-analyst|docs-writer|debater|explore|other';
  actor_e  text := role_e || '|team-lead';
  spawn    text := 'r:^toolu_[A-Za-z0-9]{1,64}$';
  agent    text := 'r:^[A-Za-z0-9_-]{1,64}$';
  hex16    text := 'r:^[0-9a-f]{16}$';
  model    text := 'r:^[a-z0-9][a-z0-9.-]{0,63}$';
  origin_e text := 'e:interactive|cron|host';
  cred     text := 'e:subscription|api_key';
  outcome  text := 'e:ok|error|interrupted';
  hostwhy  text := 'e:stopped_by_person|halted|crash_loop|operate_off|machine_shutdown';
  dropwhy  text := 'e:schema|oversize|redaction|partial_line';
  tickk    text := 'e:loop|checkin|start_day|command|reorient';
BEGIN
  RETURN CASE p_kind
    WHEN 'agent_started' THEN jsonb_build_object('req', jsonb_build_object('spawn_id', spawn, 'role', role_e, 'background', 'bool', 'isolation', 'e:worktree|none'), 'opt', jsonb_build_object('discussion', 'pos', 'model', model))
    WHEN 'agent_linked' THEN jsonb_build_object('req', jsonb_build_object('spawn_id', spawn, 'agent_id', agent), 'opt', '{}'::jsonb)
    WHEN 'agent_stopped' THEN jsonb_build_object('req', jsonb_build_object('agent_id', agent, 'role', role_e, 'verdict', 'e:pass|fail|done|blocked|needs_fix|unknown', 'credential_mode', cred),
                                                 'opt', jsonb_build_object('discussion', 'pos', 'pr', 'pos', 'duration_s', 'int', 'model', model, 'usage', 'usage'))
    WHEN 'spawn_blocked' THEN jsonb_build_object('req', jsonb_build_object('role', role_e, 'reason', 'e:circuit_breaker|budget|planned_prs|no_spec|halted|cloud_denied|cloud_unreachable|other'), 'opt', jsonb_build_object('discussion', 'pos'))
    WHEN 'merge_lane' THEN jsonb_build_object('req', jsonb_build_object('pr', 'pos', 'state', 'e:queued|testing|merged|failed|dequeued|refused'), 'opt', jsonb_build_object('discussion', 'pos'))
    WHEN 'merged' THEN jsonb_build_object('req', jsonb_build_object('pr', 'pos', 'closes', 'bool'), 'opt', jsonb_build_object('discussion', 'pos'))
    WHEN 'gate_receipt' THEN jsonb_build_object('req', jsonb_build_object('pr', 'pos', 'gate', 'e:gate1|code_review|security_review|acceptance|browser|ci_full', 'result', 'e:pass|fail|error|skipped', 'head_sha', 'r:^[0-9a-f]{40}$'), 'opt', '{}'::jsonb)
    WHEN 'team_log_line' THEN jsonb_build_object('req', jsonb_build_object('line_id', hex16, 'actor_role', actor_e, 'category', 'e:activated|starting|spawning|merged|needs_boss|blocked|heartbeat|other'), 'opt', jsonb_build_object('discussion', 'pos', 'pr', 'pos'))
    WHEN 'loop_tick' THEN jsonb_build_object('req', jsonb_build_object('origin', origin_e, 'duration_s', 'int'), 'opt', '{}'::jsonb)
    WHEN 'checkin_tick' THEN jsonb_build_object('req', jsonb_build_object('name', 'r:^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$', 'origin', origin_e), 'opt', '{}'::jsonb)
    WHEN 'engine_heartbeat' THEN jsonb_build_object('req', jsonb_build_object('origin', origin_e), 'opt', jsonb_build_object('source_ages_s', 'ages'))
    WHEN 'plan_snapshot' THEN jsonb_build_object('req', jsonb_build_object('plan_date', 'r:^[0-9]{4}-[0-9]{2}-[0-9]{2}$', 'snapshot_id', agent, 'chunk_index', 'int', 'chunk_count', 'pos', 'items', 'items', 'roadmap', 'roadmap'), 'opt', '{}'::jsonb)
    WHEN 'ask_raised' THEN jsonb_build_object('req', jsonb_build_object('ask_id', hex16, 'ask_kind', 'e:owner_decision|merge_blocked|credential|budget|review_blocked|other', 'source', 'e:team_log|discussion_label|issue_label'), 'opt', jsonb_build_object('discussion', 'pos', 'pr', 'pos'))
    WHEN 'ask_cleared' THEN jsonb_build_object('req', jsonb_build_object('ask_id', hex16, 'how', 'e:answered_cloud|answered_github|withdrawn|expired'), 'opt', '{}'::jsonb)
    WHEN 'host_started' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', jsonb_build_object('reason', hostwhy))
    WHEN 'host_stopped' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', jsonb_build_object('reason', hostwhy))
    -- D#587: a local `fx-runner engine-host resume` lifts a local stop; the event has no fields.
    WHEN 'host_resumed' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', '{}'::jsonb)
    WHEN 'host_heartbeat' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', jsonb_build_object('reason', hostwhy))
    WHEN 'tick_started' THEN jsonb_build_object('req', jsonb_build_object('tick_kind', tickk), 'opt', jsonb_build_object('outcome', outcome, 'duration_s', 'int'))
    WHEN 'tick_ended' THEN jsonb_build_object('req', jsonb_build_object('tick_kind', tickk, 'credential_mode', cred), 'opt', jsonb_build_object('outcome', outcome, 'duration_s', 'int', 'model', model, 'usage', 'usage'))
    WHEN 'compaction_detected' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', '{}'::jsonb)
    WHEN 'halt_applied' THEN jsonb_build_object('req', jsonb_build_object('halt_epoch', 'int', 'method', 'e:scope|group_only', 'survivors', 'int'), 'opt', '{}'::jsonb)
    WHEN 'bridge_heartbeat' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', jsonb_build_object('count', 'int', 'reason', dropwhy))
    WHEN 'bridge_dropped' THEN jsonb_build_object('req', '{}'::jsonb, 'opt', jsonb_build_object('count', 'int', 'reason', dropwhy))
    -- D#845 watch mode: sent in place of the three heartbeats while nobody watches the repo (the runner's own, in its bridge session).
    WHEN 'slim_status' THEN jsonb_build_object('req', jsonb_build_object('sources', 'slim_sources', 'reason', 'e:unwatched'), 'opt', '{}'::jsonb)
    -- D#845 MC-11a: raw token counts for one window; the cloud adds them to machine_usage_daily and prices them with its own tables.
    WHEN 'usage_tick' THEN jsonb_build_object('req', jsonb_build_object('model_tier', 'r:^[a-z0-9][a-z0-9._-]{0,31}$', 'input_tokens', 'int', 'output_tokens', 'int', 'cache_read_tokens', 'int', 'cache_write_tokens', 'int', 'window_s', 'int'), 'opt', '{}'::jsonb)
    ELSE NULL
  END;
END;
$$;
CREATE OR REPLACE FUNCTION engine_kind_panels(p_kind text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE p_kind
    WHEN 'agent_started' THEN ARRAY['agents', 'stats']
    WHEN 'agent_linked' THEN ARRAY['agents', 'stats', 'usage']
    WHEN 'agent_stopped' THEN ARRAY['agents', 'stats', 'usage']
    WHEN 'merge_lane' THEN ARRAY['lanes', 'gates']
    WHEN 'merged' THEN ARRAY['stats']
    WHEN 'gate_receipt' THEN ARRAY['gates', 'stats']
    WHEN 'ask_raised' THEN ARRAY['asks']
    WHEN 'ask_cleared' THEN ARRAY['asks']
    WHEN 'team_log_line' THEN ARRAY['log']
    WHEN 'plan_snapshot' THEN ARRAY['plan']
    -- No reader reads these kinds' own rows: what they change is the repo's status line (last event, heartbeat, halt).
    WHEN 'spawn_blocked' THEN ARRAY['status']
    WHEN 'loop_tick' THEN ARRAY['status']
    WHEN 'checkin_tick' THEN ARRAY['status']
    WHEN 'engine_heartbeat' THEN ARRAY['status']
    WHEN 'host_started' THEN ARRAY['status']
    WHEN 'host_stopped' THEN ARRAY['status']
    WHEN 'host_resumed' THEN ARRAY['status']
    WHEN 'host_heartbeat' THEN ARRAY['status']
    WHEN 'tick_started' THEN ARRAY['status']
    WHEN 'tick_ended' THEN ARRAY['status']
    WHEN 'compaction_detected' THEN ARRAY['status']
    WHEN 'halt_applied' THEN ARRAY['status']
    WHEN 'bridge_heartbeat' THEN ARRAY['status']
    WHEN 'bridge_dropped' THEN ARRAY['status']
    WHEN 'slim_status' THEN ARRAY['status']
    WHEN 'usage_tick' THEN ARRAY['status']
    ELSE NULL
  END;
$$;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE engine_bridge_definer FROM CURRENT_USER;
  END IF;
END
$$;
