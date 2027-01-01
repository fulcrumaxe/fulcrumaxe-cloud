-- D#6 (M4): a licence is written only by three functions, each of which writes its own audit row in the same transaction. Nobody else writes machine_licences: platform_ops loses INSERT and UPDATE.
--
--   machine_licence_grant(...)    adds a licence: 'grant' (an operator's, with an end date) or 'checkout' (bought: no end date, and the same checkout asked twice answers the first licence).
--   machine_licence_revoke(...)   takes one back and says why: 'operator', 'refund' or 'dispute'. Answers the account, or NULL when nothing changed. A refund after a dispute changes the cause
--                                 to 'refund', so that a dispute won afterwards gives nothing back.
--   machine_licence_regrant(...)  after a dispute was won: a NEW licence for one taken back because of the dispute, once. The old row stays taken back. `replaces_id` names it, so that the servers
--                                 made under the old row keep their places under the new one.
--
-- revoked_at, once set, is never cleared or moved (a trigger, for every role).
--
-- The functions are owned by machine_licence_writer (NOLOGIN), which holds only the columns below, and may be executed by platform_ops alone.
-- Rollback: nothing of the earlier code runs against this (the code that writes licences ships with it); restore 1280's grants and policies, drop the functions, the trigger and the columns.
-- Neon shape: packages/db/neon-shape.d/1281_machine_licence_writes.conf.

DO $$
DECLARE
  n text := 'machine_licence_writer';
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

ALTER TABLE machine_licences ADD COLUMN revoked_cause text NULL CONSTRAINT machine_licences_revoked_cause_check CHECK (revoked_cause IN ('operator', 'refund', 'dispute'));
ALTER TABLE machine_licences ADD CONSTRAINT machine_licences_cause_only_when_revoked CHECK (revoked_cause IS NULL OR revoked_at IS NOT NULL);
ALTER TABLE machine_licences ADD COLUMN replaces_id uuid NULL;
ALTER TABLE machine_licences ADD CONSTRAINT machine_licences_replaces_fk FOREIGN KEY (account_id, replaces_id) REFERENCES machine_licences (account_id, id);

CREATE FUNCTION machine_licence_keep_revoked() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'machine_licences: a licence that was taken back stays taken back' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER machine_licences_keep_revoked BEFORE UPDATE ON machine_licences FOR EACH ROW EXECUTE FUNCTION machine_licence_keep_revoked();

REVOKE INSERT, UPDATE ON machine_licences FROM platform_ops;
REVOKE UPDATE (revoked_at) ON machine_licences FROM platform_ops;
DROP POLICY platform_ops_insert ON machine_licences;
DROP POLICY platform_ops_update ON machine_licences;

GRANT USAGE ON SCHEMA public TO machine_licence_writer;
GRANT SELECT (id, account_id, kind, people_included, servers_included, source, source_ref, revoked_at, revoked_cause, replaces_id),
      INSERT (account_id, kind, people_included, servers_included, source, source_ref, expires_at, replaces_id),
      UPDATE (revoked_at, revoked_cause)
  ON machine_licences TO machine_licence_writer;
GRANT INSERT (account_id, actor, action, payload, created_at) ON audit_log TO machine_licence_writer;

CREATE POLICY machine_licence_writer_select ON machine_licences FOR SELECT TO machine_licence_writer USING (true);
CREATE POLICY machine_licence_writer_insert ON machine_licences FOR INSERT TO machine_licence_writer WITH CHECK (true);
CREATE POLICY machine_licence_writer_update ON machine_licences FOR UPDATE TO machine_licence_writer USING (true) WITH CHECK (true);
CREATE POLICY machine_licence_writer_audit ON audit_log FOR INSERT TO machine_licence_writer WITH CHECK (action IN ('licence.granted', 'licence.revoked'));

-- The migration role holds the new role only to hand the functions over.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'machine_licence_writer'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on machine_licence_writer; cannot ALTER FUNCTION ... OWNER TO it';
    END IF;
    GRANT machine_licence_writer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO machine_licence_writer;

CREATE FUNCTION machine_licence_grant(p_account uuid, p_kind text, p_people integer, p_servers integer, p_source text, p_source_ref text, p_until timestamptz, p_by text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_id      uuid;
  v_account uuid;
BEGIN
  IF p_source IS NULL OR p_source NOT IN ('grant', 'checkout')
     OR (p_source = 'grant' AND (p_source_ref IS NOT NULL OR p_until IS NULL OR p_until <= now()))
     OR (p_source = 'checkout' AND (p_until IS NOT NULL OR coalesce(length(p_source_ref), 0) NOT BETWEEN 1 AND 255 OR p_source_ref LIKE '%:regrant'))
     OR coalesce(p_people, 0) NOT BETWEEN 1 AND 100 -- the most a server can be made for (WORKSPACES_MAX_PEOPLE)
     OR coalesce(length(btrim(p_by)), 0) NOT BETWEEN 1 AND 200 OR coalesce(length(btrim(p_reason)), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'machine_licence_grant: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO public.machine_licences (account_id, kind, people_included, servers_included, source, source_ref, expires_at)
  VALUES (p_account, p_kind, p_people, p_servers, p_source, p_source_ref, p_until)
  ON CONFLICT (source, source_ref) WHERE source_ref IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT l.id, l.account_id INTO v_id, v_account FROM public.machine_licences l WHERE l.source = p_source AND l.source_ref = p_source_ref;
    IF v_account IS DISTINCT FROM p_account THEN
      RAISE EXCEPTION 'machine_licence_grant: that checkout made a licence for another account' USING ERRCODE = 'unique_violation';
    END IF;
    RETURN v_id;
  END IF;

  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (p_account, CASE p_source WHEN 'grant' THEN 'system:operator' ELSE 'system:checkout' END, 'licence.granted',
          jsonb_strip_nulls(jsonb_build_object('licence_id', v_id, 'source', p_source, 'kind', p_kind, 'people', p_people, 'servers', p_servers, 'until', p_until, 'by', btrim(p_by), 'reason', btrim(p_reason))), clock_timestamp());
  RETURN v_id;
END $$;

CREATE FUNCTION machine_licence_revoke(p_licence uuid, p_cause text, p_by text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_account uuid;
  v_at      timestamptz;
  v_cause   text;
  v_next    uuid;
  v_changed boolean := false;
BEGIN
  IF p_cause IS NULL OR p_cause NOT IN ('operator', 'refund', 'dispute')
     OR coalesce(length(btrim(p_by)), 0) NOT BETWEEN 1 AND 200 OR coalesce(length(btrim(p_reason)), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'machine_licence_revoke: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT l.account_id, l.revoked_at, l.revoked_cause INTO v_account, v_at, v_cause FROM public.machine_licences l WHERE l.id = p_licence FOR UPDATE;
  IF v_account IS NULL THEN
    RETURN NULL;
  END IF;

  -- A row that is still held, or one a dispute took back that is now refunded. A row taken back before causes were kept has none and is left as it is.
  IF v_at IS NULL OR (p_cause = 'refund' AND v_cause IS NOT DISTINCT FROM 'dispute') THEN
    UPDATE public.machine_licences SET revoked_at = coalesce(revoked_at, now()), revoked_cause = p_cause WHERE id = p_licence;
    INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
    VALUES (v_account, CASE p_cause WHEN 'operator' THEN 'system:operator' ELSE 'system:checkout' END, 'licence.revoked',
            jsonb_build_object('licence_id', p_licence, 'cause', p_cause, 'by', btrim(p_by), 'reason', btrim(p_reason)), clock_timestamp());
    v_changed := true;
  END IF;

  -- The money behind a licence given in this one's place (after a won dispute) is the same money: a refund or a new dispute takes that one back too.
  IF p_cause IN ('refund', 'dispute') THEN
    FOR v_next IN UPDATE public.machine_licences SET revoked_at = now(), revoked_cause = p_cause WHERE replaces_id = p_licence AND revoked_at IS NULL RETURNING id LOOP
      INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
      VALUES (v_account, 'system:checkout', 'licence.revoked',
              jsonb_build_object('licence_id', v_next, 'replaces', p_licence, 'cause', p_cause, 'by', btrim(p_by), 'reason', btrim(p_reason)), clock_timestamp());
      v_changed := true;
    END LOOP;
  END IF;
  RETURN CASE WHEN v_changed THEN v_account END;
END $$;

CREATE FUNCTION machine_licence_regrant(p_licence uuid, p_by text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  old_account uuid;
  old_kind    text;
  old_people  integer;
  old_servers integer;
  old_source  text;
  old_ref     text;
  old_cause   text;
  old_replaces uuid;
  v_id        uuid;
BEGIN
  IF coalesce(length(btrim(p_by)), 0) NOT BETWEEN 1 AND 200 OR coalesce(length(btrim(p_reason)), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'machine_licence_regrant: bad argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT l.account_id, l.kind, l.people_included, l.servers_included, l.source, l.source_ref, l.revoked_cause, l.replaces_id
    INTO old_account, old_kind, old_people, old_servers, old_source, old_ref, old_cause, old_replaces
    FROM public.machine_licences l WHERE l.id = p_licence FOR UPDATE;
  IF old_account IS NULL OR old_source <> 'checkout' OR old_cause IS DISTINCT FROM 'dispute' OR old_replaces IS NOT NULL THEN
    RAISE EXCEPTION 'machine_licence_regrant: only a bought licence taken back because of a dispute can be given again, once' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.machine_licences (account_id, kind, people_included, servers_included, source, source_ref, replaces_id)
  VALUES (old_account, old_kind, old_people, old_servers, 'checkout', old_ref || ':regrant', p_licence)
  ON CONFLICT (source, source_ref) WHERE source_ref IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'machine_licence_regrant: that licence was already given again' USING ERRCODE = 'unique_violation';
  END IF;

  INSERT INTO public.audit_log (account_id, actor, action, payload, created_at)
  VALUES (old_account, 'system:operator', 'licence.granted',
          jsonb_build_object('licence_id', v_id, 'source', 'checkout', 'replaces', p_licence, 'kind', old_kind, 'people', old_people, 'servers', old_servers, 'by', btrim(p_by), 'reason', btrim(p_reason)), clock_timestamp());
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION machine_licence_grant(uuid, text, integer, integer, text, text, timestamptz, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION machine_licence_revoke(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION machine_licence_regrant(uuid, text, text) FROM PUBLIC;
ALTER FUNCTION machine_licence_grant(uuid, text, integer, integer, text, text, timestamptz, text, text) OWNER TO machine_licence_writer;
ALTER FUNCTION machine_licence_revoke(uuid, text, text, text) OWNER TO machine_licence_writer;
ALTER FUNCTION machine_licence_regrant(uuid, text, text) OWNER TO machine_licence_writer;
-- EXECUTE is granted after the transfer: changing an owner rewrites the ACL entries that named the old one.
GRANT EXECUTE ON FUNCTION machine_licence_grant(uuid, text, integer, integer, text, text, timestamptz, text, text) TO platform_ops;
GRANT EXECUTE ON FUNCTION machine_licence_revoke(uuid, text, text, text) TO platform_ops;
GRANT EXECUTE ON FUNCTION machine_licence_regrant(uuid, text, text) TO platform_ops;
REVOKE CREATE ON SCHEMA public FROM machine_licence_writer;

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE machine_licence_writer FROM CURRENT_USER;
  END IF;
END
$$;
