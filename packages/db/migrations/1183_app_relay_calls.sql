-- Forge workspace apps FA-14: the cloud side of the relay. One row per backend call an app's window makes to its backend on the installer's machine.
--
--   app_relay_calls        the call: who made it, which install and machine, the request, the short-lived token the runner's forwarder adds, and (later) the answer. A row lives 30 seconds
--                          (expires_at). Written only by the definer functions below. The runner's side (claim, forward, answer) is FA-15; this file has no function a runner can call.
--   app_relay_target       what the relay checks before it queues anything: the backend row, its isolation verdict (app_backend_isolation, re-derived on every call, from the cloud's own rows),
--                          the machine's last-heard time and wake capability, the queue depth and the calls made today.
--   app_relay_enqueue      the one write: under a lock per machine it re-reads the backend (still wanted, same generation), refuses a full queue or a day over its cap, then inserts.
--   app_relay_wait / app_relay_cancel   the caller's read of its own call, and the end of one that ran out of time. Both clear the token.
-- All five are owned by app_backend_definer (1170's role and policies on app_backends, runners, apps and app_installs are reused). app_user gets EXECUTE on the functions and no table access.
--
-- Numbered 1183 by the Team Lead (FA-09 needed no migration). Re-check against main right before merging.
-- Expand-only. Rollback: DROP the five functions, DROP TABLE app_relay_calls, REVOKE the grants and DROP the policies named app_relay_definer_use on runner_capabilities and app_bridge_calls.

CREATE TABLE app_relay_calls (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid        NOT NULL,
  install_id    uuid        NOT NULL,
  runner_id     uuid        NOT NULL,
  generation    integer     NOT NULL CHECK (generation >= 1),
  user_id       uuid        NOT NULL,
  method        text        NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
  path          text        NOT NULL CHECK (char_length(path) BETWEEN 1 AND 2048 AND path LIKE '/%'),
  request_body  bytea       CHECK (octet_length(request_body) <= 1048576),
  token         text        CHECK (char_length(token) <= 2048),
  state         text        NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'answered', 'timed_out', 'cancelled')),
  answer_status integer     CHECK (answer_status BETWEEN 100 AND 599),
  answer_content_type text  CHECK (char_length(answer_content_type) <= 200),
  answer_body   bytea       CHECK (octet_length(answer_body) <= 4194304),
  -- A closed word the runner gives when it could not answer: backend_crashed or response_too_large. Never a message.
  answer_error  text        CHECK (answer_error IN ('backend_crashed', 'response_too_large', 'backend_unavailable')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  CONSTRAINT app_relay_calls_lives_30s CHECK (expires_at = created_at + interval '30 seconds'),
  -- Once a call has ended its token is gone, so a stored row never holds a usable credential past the call.
  CONSTRAINT app_relay_calls_token_while_queued CHECK (state = 'queued' OR token IS NULL),
  FOREIGN KEY (account_id, install_id) REFERENCES app_installs (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, runner_id) REFERENCES runners (account_id, id) ON DELETE CASCADE
);
CREATE INDEX app_relay_calls_queue_idx ON app_relay_calls (runner_id, expires_at) WHERE state = 'queued';
CREATE INDEX app_relay_calls_install_idx ON app_relay_calls (install_id, created_at);
ALTER TABLE app_relay_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_relay_calls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app_relay_calls FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON app_relay_calls TO app_backend_definer;
GRANT SELECT (last_seen_at) ON runners TO app_backend_definer;
GRANT SELECT (runner_id, account_id, capabilities) ON runner_capabilities TO app_backend_definer;
GRANT SELECT (account_id, install_id, op, phase, at) ON app_bridge_calls TO app_backend_definer;
CREATE POLICY app_relay_definer_use ON app_relay_calls FOR ALL TO app_backend_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_relay_definer_use ON runner_capabilities FOR SELECT TO app_backend_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_relay_definer_use ON app_bridge_calls FOR SELECT TO app_backend_definer USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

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

-- The facts the relay decides on, for an install of the session's account. No row: the install has no backend. Everything here is the cloud's own row, none of it from the caller.
CREATE FUNCTION app_relay_target(p_install uuid)
RETURNS TABLE (o_runner uuid, o_generation integer, o_desired text, o_reported_state text, o_isolation text, o_last_seen timestamptz, o_wake boolean, o_queued integer, o_today integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN QUERY SELECT b.runner_id, b.generation, b.desired, b.reported_state, public.app_backend_isolation(b.install_id, b.runner_id), r.last_seen_at,
    EXISTS (SELECT 1 FROM public.runner_capabilities c WHERE c.runner_id = r.id AND c.account_id = acct AND 'wake_v1' = ANY (c.capabilities)),
    (SELECT count(*)::integer FROM public.app_relay_calls q WHERE q.runner_id = b.runner_id AND q.state = 'queued' AND q.expires_at > now()),
    (SELECT count(*)::integer FROM public.app_bridge_calls d WHERE d.install_id = b.install_id AND d.phase = 'final' AND d.op = 'backend.fetch' AND d.at > now() - interval '24 hours')
    FROM public.app_backends b JOIN public.runners r ON r.id = b.runner_id AND r.account_id = b.account_id
   WHERE b.install_id = p_install AND b.account_id = acct;
END $$;

-- The one write. One lock per machine makes the depth check and the insert one step. The backend must still be wanted and still at the generation the caller read.
-- Refusals come back as a word (no row): backend_unavailable, relay_queue_full or rate_limited. Any of the machine's rows older than 10 minutes are removed as it goes, and one install may hold at most p_install_cap of the queue.
CREATE FUNCTION app_relay_enqueue(p_install uuid, p_user uuid, p_generation integer, p_method text, p_path text, p_body bytea, p_token text, p_queue_cap integer, p_install_cap integer, p_day_cap integer)
RETURNS TABLE (o_id uuid, o_refusal text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
  run uuid; gen integer; des text; rid uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR NULLIF(current_setting('app.runner_id', true), '') IS NOT NULL OR p_user IS NULL
     OR p_user IS DISTINCT FROM NULLIF(current_setting('app.user_id', true), '')::uuid THEN
    RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT b.runner_id, b.generation, b.desired INTO run, gen, des FROM public.app_backends b WHERE b.install_id = p_install AND b.account_id = acct;
  IF run IS NULL OR des <> 'running' OR gen <> p_generation THEN RETURN QUERY SELECT NULL::uuid, 'backend_unavailable'::text; RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_relay:' || run::text, 0));
  DELETE FROM public.app_relay_calls d WHERE d.runner_id = run AND d.created_at < now() - interval '10 minutes';
  -- One install may hold only its own share of the machine's queue, so a backend that never answers cannot take the whole of it from the others.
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

-- The caller's own call, by id, for the session's account. A queued call past its time reads as timed_out. Nothing else is returned: no token, no request.
CREATE FUNCTION app_relay_wait(p_id uuid)
RETURNS TABLE (o_state text, o_status integer, o_content_type text, o_body bytea, o_error text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN QUERY SELECT CASE WHEN c.state = 'queued' AND c.expires_at <= now() THEN 'timed_out' ELSE c.state END, c.answer_status, c.answer_content_type, c.answer_body, c.answer_error
    FROM public.app_relay_calls c WHERE c.id = p_id AND c.account_id = acct;
END $$;

-- Ends a call that is still queued (the caller ran out of its 25 seconds, or gave up) and removes its token. A call already answered is left as it is.
CREATE FUNCTION app_relay_cancel(p_id uuid, p_state text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' OR p_state NOT IN ('timed_out', 'cancelled') THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  UPDATE public.app_relay_calls c SET state = p_state, token = NULL WHERE c.id = p_id AND c.account_id = acct AND c.state = 'queued';
END $$;

-- Removes a call that has ended once its caller has read the final state, so no request or answer body outlives the call. A call still queued and inside its 30 seconds is left (cancel ends it first).
CREATE FUNCTION app_relay_done(p_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  acct uuid := NULLIF(current_setting('app.account_id', true), '')::uuid;
BEGIN
  IF acct IS NULL OR session_user = 'platform_ops' THEN RAISE EXCEPTION 'app_relay: refused' USING ERRCODE = 'insufficient_privilege'; END IF;
  DELETE FROM public.app_relay_calls c WHERE c.id = p_id AND c.account_id = acct AND (c.state <> 'queued' OR c.expires_at <= now());
END $$;

REVOKE ALL ON FUNCTION app_relay_target(uuid), app_relay_enqueue(uuid, uuid, integer, text, text, bytea, text, integer, integer, integer), app_relay_wait(uuid), app_relay_cancel(uuid, text), app_relay_done(uuid) FROM PUBLIC;
ALTER FUNCTION app_relay_target(uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_relay_enqueue(uuid, uuid, integer, text, text, bytea, text, integer, integer, integer) OWNER TO app_backend_definer;
ALTER FUNCTION app_relay_wait(uuid) OWNER TO app_backend_definer;
ALTER FUNCTION app_relay_cancel(uuid, text) OWNER TO app_backend_definer;
ALTER FUNCTION app_relay_done(uuid) OWNER TO app_backend_definer;
GRANT EXECUTE ON FUNCTION app_relay_target(uuid), app_relay_enqueue(uuid, uuid, integer, text, text, bytea, text, integer, integer, integer), app_relay_wait(uuid), app_relay_cancel(uuid, text), app_relay_done(uuid) TO app_user;
REVOKE CREATE ON SCHEMA public FROM app_backend_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE app_backend_definer FROM CURRENT_USER;
  END IF;
END
$$;
