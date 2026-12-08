-- Forge workspace apps FA-15: the runner's side of the relay (claim and answer), and three fixes the FA-14 security recheck asked for (FU-632).
--
--   app_relay_claim(limit)     the runner's take: the queued, unexpired calls of THIS runner's backends (the backend still wanted and still at the call's generation), each handed over once. Taking a call removes its
--                              token from the row, so a second claim, another runner or a crash-and-retry never sees the credential again; an unanswered call simply runs out its 30 seconds.
--   app_relay_answer(...)      the runner's answer to a call it has claimed: status, content type, body (at most 4 MiB) or one closed error word. Accepted once, for this runner's own claimed call, while it is still queued and inside its time.
--   app_relay_done             restated: a runner session may not remove a call (1183 let any session of the account delete by id; only the caller's own person session does).
--   app_relay_enqueue          restated: the backend's machine and generation are read AFTER the per-machine lock is taken (1183 read them first, so an assignment moved between the read and the lock queued a call on the old machine).
--   app_relay_wait, _cancel    restated: a runner session is refused, so machine A's runner can neither read nor end machine B's call.
--   app_relay_target           restated: a runner session is refused, and the same re-read under the same lock, so the queue depth it reports is the machine's, and it is VOLATILE now because taking the lock is a write.
-- The two new functions are owned by 1170's app_backend_definer (EXECUTE to app_user alone), in 1174's runner-session shape: a runner session of an active, unrevoked runner and nothing else.
--
-- Numbered 1188 by the Team Lead. Re-check against main right before merging.
-- Expand-only. Rollback: DROP FUNCTION app_relay_claim(integer), DROP FUNCTION app_relay_answer(uuid, integer, text, bytea, text); the five restated functions go back to 1183's text.

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'app_backend_definer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on app_backend_definer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT app_backend_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO app_backend_definer;

CREATE FUNCTION app_relay_claim(p_limit integer)
RETURNS TABLE (o_id uuid, o_install uuid, o_generation integer, o_method text, o_path text, o_body bytea, o_token text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'app_relay_claim: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 8 THEN RAISE EXCEPTION 'app_relay_claim: invalid argument' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY
    WITH picked AS (
      SELECT c.id, c.install_id, c.generation, c.method, c.path, c.request_body, c.token
        FROM public.app_relay_calls c JOIN public.app_backends b ON b.account_id = c.account_id AND b.install_id = c.install_id
       WHERE c.account_id = acct AND c.runner_id = raw::uuid AND c.state = 'queued' AND c.expires_at > now() AND c.token IS NOT NULL
         AND b.runner_id = raw::uuid AND b.desired = 'running' AND b.generation = c.generation
       ORDER BY c.created_at, c.id LIMIT p_limit FOR UPDATE OF c SKIP LOCKED),
    taken AS (UPDATE public.app_relay_calls u SET token = NULL FROM picked p WHERE u.id = p.id RETURNING u.id)
    SELECT p.id, p.install_id, p.generation, p.method, p.path, p.request_body, p.token FROM picked p JOIN taken t ON t.id = p.id;
END $$;

CREATE FUNCTION app_relay_answer(p_id uuid, p_status integer, p_content_type text, p_body bytea, p_error text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  raw  text := lower(COALESCE(current_setting('app.runner_id', true), ''));
BEGIN
  IF session_user = 'platform_ops' OR acct IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM public.runners r WHERE r.id = raw::uuid AND r.account_id = acct AND r.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'app_relay_answer: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Either one closed error word, or a status (with an optional type and body); never both, never neither.
  IF (p_error IS NULL) = (p_status IS NULL) OR (p_error IS NOT NULL AND (p_error NOT IN ('backend_crashed', 'response_too_large', 'backend_unavailable') OR p_content_type IS NOT NULL OR p_body IS NOT NULL))
     OR (p_status IS NOT NULL AND p_status NOT BETWEEN 100 AND 599) OR char_length(p_content_type) > 200 OR octet_length(p_body) > 4194304 THEN
    RAISE EXCEPTION 'app_relay_answer: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A call is answered once, by the runner it was queued for, after that runner took it (its token is gone), while it is queued and inside its 30 seconds.
  UPDATE public.app_relay_calls c SET state = 'answered', answer_status = p_status, answer_content_type = p_content_type, answer_body = p_body, answer_error = p_error
   WHERE c.id = p_id AND c.account_id = acct AND c.runner_id = raw::uuid AND c.state = 'queued' AND c.expires_at > now() AND c.token IS NULL;
  RETURN FOUND;
END $$;

-- Restated from 1183: a runner session is refused (the runner's own function is app_relay_answer).
CREATE OR REPLACE FUNCTION app_relay_done(p_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  DELETE FROM public.app_relay_calls c WHERE c.id = p_id AND c.account_id = acct AND (c.state <> 'queued' OR c.expires_at <= now());
END $$;

-- Restated from 1183: a runner session is refused. A runner reads and answers only through app_relay_claim and app_relay_answer, so machine A's session cannot read or end machine B's call.
CREATE OR REPLACE FUNCTION app_relay_wait(p_id uuid)
RETURNS TABLE (o_state text, o_status integer, o_content_type text, o_body bytea, o_error text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN QUERY SELECT CASE WHEN c.state = 'queued' AND c.expires_at <= now() THEN 'timed_out' ELSE c.state END, c.answer_status, c.answer_content_type, c.answer_body, c.answer_error
    FROM public.app_relay_calls c WHERE c.id = p_id AND c.account_id = acct;
END $$;

-- Restated from 1183: a runner session is refused, for the same reason.
CREATE OR REPLACE FUNCTION app_relay_cancel(p_id uuid, p_state text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR p_state NOT IN ('timed_out', 'cancelled') THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  UPDATE public.app_relay_calls c SET state = p_state, token = NULL WHERE c.id = p_id AND c.account_id = acct AND c.state = 'queued';
END $$;

-- Restated from 1183: the first read only names the lock; the machine and generation that count are read again under it.
CREATE OR REPLACE FUNCTION app_relay_enqueue(p_install uuid, p_user uuid, p_generation integer, p_method text, p_path text, p_body bytea, p_token text, p_queue_cap integer, p_install_cap integer, p_day_cap integer)
RETURNS TABLE (o_id uuid, o_refusal text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  named uuid; run uuid; gen integer; des text; rid uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR p_user IS NULL
     OR p_user IS DISTINCT FROM NULLIF(current_setting('app.user_id', true), '')::uuid THEN
    RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT b.runner_id INTO named FROM public.app_backends b WHERE b.install_id = p_install AND b.account_id = acct;
  IF named IS NULL THEN RETURN QUERY SELECT NULL::uuid, 'backend_unavailable'::text; RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_relay:' || named::text, 0));
  SELECT b.runner_id, b.generation, b.desired INTO run, gen, des FROM public.app_backends b WHERE b.install_id = p_install AND b.account_id = acct;
  IF run IS DISTINCT FROM named OR des <> 'running' OR gen <> p_generation THEN RETURN QUERY SELECT NULL::uuid, 'backend_unavailable'::text; RETURN; END IF;
  DELETE FROM public.app_relay_calls d WHERE d.runner_id = run AND d.created_at < now() - interval '10 minutes';
  IF (SELECT count(*) FROM public.app_relay_calls q WHERE q.install_id = p_install AND q.state = 'queued' AND q.expires_at > now()) >= p_install_cap
     OR (SELECT count(*) FROM public.app_relay_calls q WHERE q.runner_id = run AND q.state = 'queued' AND q.expires_at > now()) >= p_queue_cap THEN
    RETURN QUERY SELECT NULL::uuid, 'relay_queue_full'::text; RETURN;
  END IF;
  IF (SELECT count(*) FROM public.app_bridge_calls d WHERE d.install_id = p_install AND d.phase = 'final' AND d.op = 'backend.fetch' AND d.at > now() - interval '24 hours') >= p_day_cap THEN
    RETURN QUERY SELECT NULL::uuid, 'rate_limited'::text; RETURN;
  END IF;
  INSERT INTO public.app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, request_body, token, expires_at)
  VALUES (acct, p_install, run, gen, p_user, p_method, p_path, p_body, p_token, now() + interval '30 seconds') RETURNING id INTO rid;
  RETURN QUERY SELECT rid, NULL::text;
END $$;

-- Restated from 1183: a runner session is refused (this is the caller's lookup), it is VOLATILE, and the facts are read under the machine's lock. A backend that moved between the first read and the lock is looked up again (at most three times), then reads as not there.
CREATE OR REPLACE FUNCTION app_relay_target(p_install uuid)
RETURNS TABLE (o_runner uuid, o_generation integer, o_desired text, o_reported_state text, o_isolation text, o_last_seen timestamptz, o_wake boolean, o_queued integer, o_today integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  named uuid; now_on uuid; tries integer := 0;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  LOOP
    SELECT b.runner_id INTO named FROM public.app_backends b WHERE b.install_id = p_install AND b.account_id = acct;
    IF named IS NULL THEN RETURN; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('app_relay:' || named::text, 0));
    SELECT b.runner_id INTO now_on FROM public.app_backends b WHERE b.install_id = p_install AND b.account_id = acct;
    EXIT WHEN now_on IS NOT DISTINCT FROM named;
    tries := tries + 1;
    IF tries >= 3 THEN RETURN; END IF;
  END LOOP;
  RETURN QUERY SELECT b.runner_id, b.generation, b.desired, b.reported_state, public.app_backend_isolation(b.install_id, b.runner_id), r.last_seen_at,
    EXISTS (SELECT 1 FROM public.runner_capabilities c WHERE c.runner_id = r.id AND c.account_id = acct AND 'wake_v1' = ANY (c.capabilities)),
    (SELECT count(*)::integer FROM public.app_relay_calls q WHERE q.runner_id = b.runner_id AND q.state = 'queued' AND q.expires_at > now()),
    (SELECT count(*)::integer FROM public.app_bridge_calls d WHERE d.install_id = b.install_id AND d.phase = 'final' AND d.op = 'backend.fetch' AND d.at > now() - interval '24 hours')
    FROM public.app_backends b JOIN public.runners r ON r.id = b.runner_id AND r.account_id = b.account_id
   WHERE b.install_id = p_install AND b.account_id = acct AND b.runner_id = named;
END $$;

REVOKE ALL ON FUNCTION app_relay_claim(integer), app_relay_answer(uuid, integer, text, bytea, text) FROM PUBLIC;
ALTER FUNCTION app_relay_claim(integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_relay_answer(uuid, integer, text, bytea, text) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_relay_claim(integer), app_relay_answer(uuid, integer, text, bytea, text) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_backend_definer FROM CURRENT_USER;
  END IF;
END
$$;
