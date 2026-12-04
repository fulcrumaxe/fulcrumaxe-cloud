-- Engine Console phase 1, PR 6: engine notifications by email, inside the existing 15-minute window (0930/0932).
--
-- What:
--   * engine_notify_prefs: one row per (account, person, kind) holding that person's choice. No row means on (the default for an owner or admin, who already get ask mail); a row with
--     enabled = false is an opt-out. Written by the person for themselves only, through the API.
--   * notify_deliveries: one row per (account, person, kind, ref): that person's message about that item was accepted (`emailed`) or refused for good (not `emailed`). An item is done for a person
--     when they have a row; it is done for everyone when every owner or admin who has the kind on has one. Nothing is stamped per event, so a message that fails for one person is owed to that
--     person on a later tick and never touches what another person already received. Nothing for app_user: only the definers below touch it.
--   * four definers, owned by platform_ops like 0930's, EXECUTE for receipt_writer_invoker only, each refusing a platform_ops login:
--       engine_notify_owed(limit, account)    (person, item) pairs still owed, over the last two hours of: a halt applied, an agent stopped as blocked, a gate receipt that failed or errored, a command
--                                    ended `not_confirmed`, and a session whose heartbeat went quiet for 30 minutes (only for a repo still watched: the account's watch switch on and the repo
--                                    still ticked; not after a host stop; not when a newer session of the repo spoke). Owners and admins who have not turned the kind off. Returns ids, the kind, a
--                                    dedupe ref, one whole number (halt epoch or PR number) or null, and the address. No repo text column is read.
--       ask_notify_owed(limit, account)       the same for open asks (first email) and overdue asks (the one reminder): one row per owner or admin who has no row for it. `proceed_recommended` asks are never mailed.
--       notify_delivery_record(...)  compare-and-set insert of one row (false, not an error, for a person no longer an owner or admin). For an ask, 0930's notified_at / renotified_at is set in the same call once every owner and admin has a row.
--       account_notify_window_open_all(account, seconds)  0932's window question (no ask stamped inside the window) AND no emailed row inside it: asks and engine kinds share ONE window per account.
--     0932's function is left as it is (a replace of a function owned by platform_ops is not possible for a non-superuser migrator); the sender calls the new one.
--   * two partial indexes (commands, sessions). The event read uses engine_events_received (1027) over the last two hours (the time bounds are taken once into a variable; a volatile clock call
--     inside the WHERE would force a seq scan), because a new index on engine_events would need its own no-transaction migration; it costs what the last two hours of events cost, and an account
--     with no events adds nothing to it.
--   * platform_ops gets column-level SELECT and policies that apply only to a session that is not a platform_ops login: engine_events (only the mailable kinds and host_stopped),
--     engine_commands (not_confirmed only), engine_sessions, engine_notify_prefs, engine_bridge_settings, engine_bridge_repos. Closed shapes only: the body of those events is fixed by engine_body_closed.
-- Expand-only: new tables, functions, policies, indexes.
--
-- Numbered 1163 by the Team Lead (pre-claimed). Re-check against main right before merging.

CREATE TABLE engine_notify_prefs (
  account_id  uuid        NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  user_id     uuid        NOT NULL,
  kind        text        NOT NULL CONSTRAINT engine_notify_prefs_kind_check CHECK (kind IN ('halt_applied', 'agent_blocked', 'gate_failed', 'command_not_confirmed', 'machine_quiet')),
  enabled     boolean     NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id, kind),
  FOREIGN KEY (account_id, user_id) REFERENCES account_members (account_id, user_id) ON DELETE CASCADE
);
ALTER TABLE engine_notify_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_notify_prefs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON engine_notify_prefs FROM PUBLIC;
GRANT SELECT, INSERT ON engine_notify_prefs TO app_user;
GRANT UPDATE (enabled, updated_at) ON engine_notify_prefs TO app_user;
CREATE POLICY own_select ON engine_notify_prefs FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
         AND NULLIF(current_setting('app.runner_id', true), '') IS NULL
         AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_notify_prefs.account_id AND m.user_id = engine_notify_prefs.user_id));
CREATE POLICY own_insert ON engine_notify_prefs FOR INSERT TO app_user
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND NULLIF(current_setting('app.runner_id', true), '') IS NULL
              AND COALESCE(NULLIF(current_setting('app.token_id', true), ''), '') = ''
              AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_notify_prefs.account_id AND m.user_id = engine_notify_prefs.user_id)
              AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
CREATE POLICY own_update ON engine_notify_prefs FOR UPDATE TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
         AND NULLIF(current_setting('app.runner_id', true), '') IS NULL
         AND COALESCE(NULLIF(current_setting('app.token_id', true), ''), '') = ''
         AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_notify_prefs.account_id AND m.user_id = engine_notify_prefs.user_id)
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)))
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
              AND user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
              AND EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = engine_notify_prefs.account_id AND m.user_id = engine_notify_prefs.user_id));

CREATE TABLE notify_deliveries (
  account_id  uuid        NOT NULL,
  user_id     uuid        NOT NULL,
  kind        text        NOT NULL CONSTRAINT notify_deliveries_kind_check CHECK (kind IN ('halt_applied', 'agent_blocked', 'gate_failed', 'command_not_confirmed', 'machine_quiet', 'ask_first', 'ask_reminder')),
  ref         text        NOT NULL CONSTRAINT notify_deliveries_ref_check CHECK (ref ~ '^[A-Za-z0-9:_-]{1,100}$'),
  emailed     boolean     NOT NULL,
  stamped_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, user_id, kind, ref),
  FOREIGN KEY (account_id, user_id) REFERENCES account_members (account_id, user_id) ON DELETE CASCADE
);
CREATE INDEX notify_deliveries_window ON notify_deliveries (account_id, stamped_at) WHERE emailed;
ALTER TABLE notify_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notify_deliveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON notify_deliveries FROM PUBLIC;

CREATE INDEX engine_commands_notify ON engine_commands (acked_at) WHERE state = 'not_confirmed';
CREATE INDEX engine_sessions_notify_quiet ON engine_sessions (last_heartbeat_at) WHERE session_kind = 'engine';

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO platform_ops;

GRANT SELECT, INSERT, DELETE ON notify_deliveries TO platform_ops;
GRANT SELECT (account_id, user_id, kind, enabled) ON engine_notify_prefs TO platform_ops;
GRANT SELECT (account_id, session_id, seq, kind, body, received_at) ON engine_events TO platform_ops;
GRANT SELECT (id, account_id, state, acked_at) ON engine_commands TO platform_ops;
GRANT SELECT (id, account_id, repo_id, session_kind, last_heartbeat_at) ON engine_sessions TO platform_ops;
GRANT SELECT (account_id, watch_enabled) ON engine_bridge_settings TO platform_ops;
GRANT SELECT (account_id, repo_id) ON engine_bridge_repos TO platform_ops;

CREATE POLICY platform_ops_notify_all ON notify_deliveries FOR ALL TO platform_ops
  USING (session_user <> 'platform_ops') WITH CHECK (session_user <> 'platform_ops');
CREATE POLICY platform_ops_notify_select ON engine_notify_prefs FOR SELECT TO platform_ops USING (session_user <> 'platform_ops');
CREATE POLICY platform_ops_notify_select ON engine_events FOR SELECT TO platform_ops
  USING (session_user <> 'platform_ops' AND kind IN ('halt_applied', 'gate_receipt', 'agent_stopped', 'host_stopped'));
CREATE POLICY platform_ops_notify_select ON engine_commands FOR SELECT TO platform_ops USING (session_user <> 'platform_ops' AND state = 'not_confirmed');
CREATE POLICY platform_ops_notify_select ON engine_sessions FOR SELECT TO platform_ops USING (session_user <> 'platform_ops');
CREATE POLICY platform_ops_notify_select ON engine_bridge_settings FOR SELECT TO platform_ops USING (session_user <> 'platform_ops');
CREATE POLICY platform_ops_notify_select ON engine_bridge_repos FOR SELECT TO platform_ops USING (session_user <> 'platform_ops');

CREATE FUNCTION engine_notify_owed(p_limit integer, p_account_id uuid DEFAULT NULL)
RETURNS TABLE (o_account_id uuid, o_user_id uuid, o_email text, o_kind text, o_ref text, o_num bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  -- Taken once: the clock call is volatile, so inside the WHERE it would keep the planner from using the received_at index (a seq scan of every event).
  v_now timestamptz := clock_timestamp();
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'engine_notify_owed: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'engine_notify_owed: the limit is 1 to 500' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT d.account_id, m.user_id, u.email, d.kind, d.ref, d.num
    FROM (
      SELECT e.account_id,
             (CASE e.kind WHEN 'halt_applied' THEN 'halt_applied' WHEN 'gate_receipt' THEN 'gate_failed' ELSE 'agent_blocked' END)::text AS kind,
             (e.session_id::text || ':' || e.seq::text) AS ref,
             (CASE e.kind WHEN 'halt_applied' THEN (e.body ->> 'halt_epoch')::bigint WHEN 'gate_receipt' THEN (e.body ->> 'pr')::bigint ELSE NULL END) AS num,
             e.received_at AS at
        FROM public.engine_events e
       WHERE e.received_at > v_now - interval '2 hours'
         AND (p_account_id IS NULL OR e.account_id = p_account_id)
         AND (e.kind = 'halt_applied'
              OR (e.kind = 'gate_receipt' AND e.body ->> 'result' IN ('fail', 'error'))
              OR (e.kind = 'agent_stopped' AND e.body ->> 'verdict' = 'blocked'))
      UNION ALL
      SELECT c.account_id, 'command_not_confirmed'::text, c.id::text, NULL::bigint, c.acked_at
        FROM public.engine_commands c
       WHERE c.state = 'not_confirmed' AND c.acked_at > v_now - interval '2 hours' AND (p_account_id IS NULL OR c.account_id = p_account_id)
      UNION ALL
      SELECT s.account_id, 'machine_quiet'::text, s.id::text || ':' || floor(extract(epoch FROM s.last_heartbeat_at))::bigint::text, NULL::bigint, s.last_heartbeat_at
        FROM public.engine_sessions s
       WHERE s.session_kind = 'engine'
         AND (p_account_id IS NULL OR s.account_id = p_account_id)
         AND s.last_heartbeat_at < v_now - interval '30 minutes'
         AND s.last_heartbeat_at > v_now - interval '24 hours'
         AND EXISTS (SELECT 1 FROM public.engine_bridge_settings bs WHERE bs.account_id = s.account_id AND bs.watch_enabled)
         AND EXISTS (SELECT 1 FROM public.engine_bridge_repos br WHERE br.account_id = s.account_id AND br.repo_id = s.repo_id)
         -- engine_sessions_repo (account, repo) first, then the heartbeat and kind of that repo's few sessions.
         AND NOT EXISTS (SELECT 1 FROM public.engine_sessions n WHERE n.account_id = s.account_id AND n.repo_id = s.repo_id AND n.session_kind = 'engine' AND n.last_heartbeat_at > s.last_heartbeat_at)
         AND NOT EXISTS (SELECT 1 FROM public.engine_events h WHERE h.session_id = s.id AND h.kind = 'host_stopped' AND h.received_at >= s.last_heartbeat_at - interval '5 minutes')
    ) d
    JOIN public.account_members m ON m.account_id = d.account_id AND m.role IN ('owner', 'admin')
    JOIN public.users u ON u.id = m.user_id
   WHERE (SELECT public.account_is_active(d.account_id))
     AND NOT EXISTS (SELECT 1 FROM public.engine_notify_prefs p WHERE p.account_id = m.account_id AND p.user_id = m.user_id AND p.kind = d.kind AND NOT p.enabled)
     AND NOT EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = d.account_id AND x.user_id = m.user_id AND x.kind = d.kind AND x.ref = d.ref)
   ORDER BY d.at, d.ref, u.email
   LIMIT p_limit;
END $$;

CREATE FUNCTION ask_notify_owed(p_limit integer, p_account_id uuid DEFAULT NULL)
RETURNS TABLE (o_account_id uuid, o_user_id uuid, o_email text, o_kind text, o_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'ask_notify_owed: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'ask_notify_owed: the limit is 1 to 500' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- An ask that at least one person was dealt with for, and that no current owner or admin is still owed (the last one owed was removed or demoted), is done: stamp it, so it is not
  -- listed for ever and does not log "no recipients" on every tick.
  UPDATE public.decision_asks a SET notified_at = clock_timestamp()
   WHERE a.state IN ('open', 'overdue') AND a.notified_at IS NULL AND (p_account_id IS NULL OR a.account_id = p_account_id)
     AND EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = a.account_id AND x.kind = 'ask_first' AND x.ref = a.id::text)
     AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = a.account_id AND m.role IN ('owner', 'admin')
                      AND NOT EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = a.account_id AND x.user_id = m.user_id AND x.kind = 'ask_first' AND x.ref = a.id::text));
  UPDATE public.decision_asks a SET renotified_at = clock_timestamp()
   WHERE a.state = 'overdue' AND a.renotified_at IS NULL AND (p_account_id IS NULL OR a.account_id = p_account_id)
     AND EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = a.account_id AND x.kind = 'ask_reminder' AND x.ref = a.id::text)
     AND NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = a.account_id AND m.role IN ('owner', 'admin')
                      AND NOT EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = a.account_id AND x.user_id = m.user_id AND x.kind = 'ask_reminder' AND x.ref = a.id::text));
  RETURN QUERY
  SELECT a.account_id, m.user_id, u.email, (CASE WHEN a.state = 'open' THEN 'ask_first' ELSE 'ask_reminder' END)::text, a.id::text
    FROM public.decision_asks a
    JOIN public.account_members m ON m.account_id = a.account_id AND m.role IN ('owner', 'admin')
    JOIN public.users u ON u.id = m.user_id
   WHERE ((a.state = 'open' AND a.notified_at IS NULL) OR (a.state = 'overdue' AND a.renotified_at IS NULL))
     AND (p_account_id IS NULL OR a.account_id = p_account_id)
     AND a.timeout_outcome <> 'proceed_recommended'
     AND (SELECT public.account_is_active(a.account_id))
     AND NOT EXISTS (SELECT 1 FROM public.notify_deliveries x
                      WHERE x.account_id = a.account_id AND x.user_id = m.user_id AND x.ref = a.id::text
                        AND x.kind = CASE WHEN a.state = 'open' THEN 'ask_first' ELSE 'ask_reminder' END)
   ORDER BY a.answer_due_at, a.id, u.email
   LIMIT p_limit;
END $$;

-- One person's message about one item was accepted (p_emailed) or refused for good (not p_emailed). True only for the caller that made the row. For an ask, the ask's own stamp
-- (0930's notified_at or renotified_at) is set in the same statement once every owner and admin has a row, so the ask leaves the due lists exactly when nobody is still owed.
CREATE FUNCTION notify_delivery_record(p_account_id uuid, p_user_id uuid, p_kind text, p_ref text, p_emailed boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_made boolean;
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'notify_delivery_record: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- A person removed or demoted since the owed list was read has nothing recorded for them: false, not an error, so the rest of the account's rows stand.
  IF NOT EXISTS (SELECT 1 FROM public.account_members m WHERE m.account_id = p_account_id AND m.user_id = p_user_id AND m.role IN ('owner', 'admin')) THEN
    RETURN false;
  END IF;
  BEGIN
    INSERT INTO public.notify_deliveries (account_id, user_id, kind, ref, emailed) VALUES (p_account_id, p_user_id, p_kind, p_ref, COALESCE(p_emailed, false))
      ON CONFLICT DO NOTHING;
    v_made := FOUND;
  EXCEPTION WHEN foreign_key_violation THEN
    RETURN false;
  END;
  IF NOT v_made THEN RETURN false; END IF;
  IF p_kind IN ('ask_first', 'ask_reminder')
     AND NOT EXISTS (SELECT 1 FROM public.account_members m
                      WHERE m.account_id = p_account_id AND m.role IN ('owner', 'admin')
                        AND NOT EXISTS (SELECT 1 FROM public.notify_deliveries x WHERE x.account_id = p_account_id AND x.user_id = m.user_id AND x.kind = p_kind AND x.ref = p_ref)) THEN
    IF p_kind = 'ask_first' THEN
      UPDATE public.decision_asks SET notified_at = clock_timestamp() WHERE id = p_ref::uuid AND account_id = p_account_id AND notified_at IS NULL AND state IN ('open', 'overdue');
    ELSE
      UPDATE public.decision_asks SET renotified_at = clock_timestamp() WHERE id = p_ref::uuid AND account_id = p_account_id AND renotified_at IS NULL AND state = 'overdue';
    END IF;
  END IF;
  -- Rows older than a week go, except those of an ask still unstamped: they are what keeps the people already dealt with from being mailed it again.
  DELETE FROM public.notify_deliveries d WHERE d.account_id = p_account_id AND d.stamped_at < clock_timestamp() - interval '7 days'
     AND NOT (d.kind IN ('ask_first', 'ask_reminder')
              AND EXISTS (SELECT 1 FROM public.decision_asks a WHERE a.id::text = d.ref AND a.account_id = d.account_id AND a.state IN ('open', 'overdue')
                           AND ((d.kind = 'ask_first' AND a.notified_at IS NULL) OR (d.kind = 'ask_reminder' AND a.renotified_at IS NULL))));
  RETURN true;
END $$;

CREATE FUNCTION account_notify_window_open_all(p_account_id uuid, p_window_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'platform_ops' THEN
    RAISE EXCEPTION 'account_notify_window_open_all: refused for a platform_ops login' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'account_notify_window_open_all: the window is 1 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM public.decision_asks a
     WHERE a.account_id = p_account_id
       AND (a.notified_at > clock_timestamp() - make_interval(secs => p_window_seconds)
         OR a.renotified_at > clock_timestamp() - make_interval(secs => p_window_seconds)))
   AND NOT EXISTS (
    SELECT 1 FROM public.notify_deliveries st
     WHERE st.account_id = p_account_id AND st.emailed AND st.stamped_at > clock_timestamp() - make_interval(secs => p_window_seconds));
END $$;

REVOKE ALL ON FUNCTION engine_notify_owed(integer, uuid) FROM PUBLIC, CURRENT_USER;
REVOKE ALL ON FUNCTION ask_notify_owed(integer, uuid) FROM PUBLIC, CURRENT_USER;
REVOKE ALL ON FUNCTION notify_delivery_record(uuid, uuid, text, text, boolean) FROM PUBLIC, CURRENT_USER;
REVOKE ALL ON FUNCTION account_notify_window_open_all(uuid, integer) FROM PUBLIC, CURRENT_USER;
GRANT EXECUTE ON FUNCTION engine_notify_owed(integer, uuid) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION ask_notify_owed(integer, uuid) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION notify_delivery_record(uuid, uuid, text, text, boolean) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION account_notify_window_open_all(uuid, integer) TO receipt_writer_invoker;
ALTER FUNCTION engine_notify_owed(integer, uuid) OWNER TO platform_ops;
ALTER FUNCTION ask_notify_owed(integer, uuid) OWNER TO platform_ops;
ALTER FUNCTION notify_delivery_record(uuid, uuid, text, text, boolean) OWNER TO platform_ops;
ALTER FUNCTION account_notify_window_open_all(uuid, integer) OWNER TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM platform_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
