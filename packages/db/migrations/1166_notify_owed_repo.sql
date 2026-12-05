-- Engine Console PR 7-mail: the two owed reads (1163) also return the repo each item belongs to, so an email can link to that repo's Console.
--
-- What:
--   * engine_notify_owed and ask_notify_owed are restated with one more returned column, o_repo_id (uuid, null for an ask raised with no repo). A changed return row cannot be a CREATE OR
--     REPLACE, so each is dropped and created again with the same name, argument types, owner and grants (the signatures in the platform_ops function allow-lists do not change).
--     The bodies are 1163's, unchanged except that the repo id is selected: an event's repo comes from its session, a command and an ask carry their own. Ids only; no repo text is read.
--   * platform_ops gets column SELECT on engine_commands.repo_id and decision_asks.repo_id (the rows are already limited by 1163's and 0930's policies, which do not run for a platform_ops login).
-- Expand-only for a reader that names its columns (the sender does); the one caller is packages/db/src/engineNotify.ts, changed in the same PR.
--
-- Numbered 1166 by the Team Lead (pre-claimed). Re-check against main right before merging.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO platform_ops;

GRANT SELECT (repo_id) ON engine_commands TO platform_ops;
GRANT SELECT (repo_id) ON decision_asks TO platform_ops;

DROP FUNCTION engine_notify_owed(integer, uuid);
DROP FUNCTION ask_notify_owed(integer, uuid);

CREATE FUNCTION engine_notify_owed(p_limit integer, p_account_id uuid DEFAULT NULL)
RETURNS TABLE (o_account_id uuid, o_user_id uuid, o_email text, o_kind text, o_ref text, o_num bigint, o_repo_id uuid)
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
  SELECT d.account_id, m.user_id, u.email, d.kind, d.ref, d.num, d.repo_id
    FROM (
      SELECT e.account_id,
             (CASE e.kind WHEN 'halt_applied' THEN 'halt_applied' WHEN 'gate_receipt' THEN 'gate_failed' ELSE 'agent_blocked' END)::text AS kind,
             (e.session_id::text || ':' || e.seq::text) AS ref,
             (CASE e.kind WHEN 'halt_applied' THEN (e.body ->> 'halt_epoch')::bigint WHEN 'gate_receipt' THEN (e.body ->> 'pr')::bigint ELSE NULL END) AS num,
             e.received_at AS at,
             (SELECT es.repo_id FROM public.engine_sessions es WHERE es.id = e.session_id) AS repo_id
        FROM public.engine_events e
       WHERE e.received_at > v_now - interval '2 hours'
         AND (p_account_id IS NULL OR e.account_id = p_account_id)
         AND (e.kind = 'halt_applied'
              OR (e.kind = 'gate_receipt' AND e.body ->> 'result' IN ('fail', 'error'))
              OR (e.kind = 'agent_stopped' AND e.body ->> 'verdict' = 'blocked'))
      UNION ALL
      SELECT c.account_id, 'command_not_confirmed'::text, c.id::text, NULL::bigint, c.acked_at, c.repo_id
        FROM public.engine_commands c
       WHERE c.state = 'not_confirmed' AND c.acked_at > v_now - interval '2 hours' AND (p_account_id IS NULL OR c.account_id = p_account_id)
      UNION ALL
      SELECT s.account_id, 'machine_quiet'::text, s.id::text || ':' || floor(extract(epoch FROM s.last_heartbeat_at))::bigint::text, NULL::bigint, s.last_heartbeat_at, s.repo_id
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
RETURNS TABLE (o_account_id uuid, o_user_id uuid, o_email text, o_kind text, o_ref text, o_repo_id uuid)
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
  SELECT a.account_id, m.user_id, u.email, (CASE WHEN a.state = 'open' THEN 'ask_first' ELSE 'ask_reminder' END)::text, a.id::text, a.repo_id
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

REVOKE ALL ON FUNCTION engine_notify_owed(integer, uuid) FROM PUBLIC, CURRENT_USER;
REVOKE ALL ON FUNCTION ask_notify_owed(integer, uuid) FROM PUBLIC, CURRENT_USER;
GRANT EXECUTE ON FUNCTION engine_notify_owed(integer, uuid) TO receipt_writer_invoker;
GRANT EXECUTE ON FUNCTION ask_notify_owed(integer, uuid) TO receipt_writer_invoker;
ALTER FUNCTION engine_notify_owed(integer, uuid) OWNER TO platform_ops;
ALTER FUNCTION ask_notify_owed(integer, uuid) OWNER TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM platform_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_ops TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
