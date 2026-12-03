-- D#893 engine workspace separation, PR-11: what the operator console's Surfaces page may read. 1154 gave the console its four writers; this file gives it the reads,
-- through two views and one definer function, and nothing else.
--
--   ops_surface_environment   one row per environment-level setting (surface_key, state, reason, changed_at, changed_by_name). The catalogue defaults
--                             (a key with no row) come from packages/features, not from here.
--   ops_surface_audit_recent  the newest 100 staff_audit_log rows whose action starts with 'surface.', with the staff member's display name and the three
--                             payload keys the page shows (surface_key, state, previous). The raw payload and the staff id stay out.
--   ops_surface_account_lookup(p_account uuid)
--                             the overrides of ONE account, ordered by key; when the account exists and has none, one row with only account_id set (so staff can
--                             add the first override); for an id that names no account, no rows.
--
-- Every one of them first calls ops_current_staff(), so a session without an active staff member is refused in the database itself (SQLSTATE 42501), not only by
-- the app. The views are owned by ops_owner and readable by ops_console only (packages/db/src/opsInventory.ts allowlists them and fails on any other grantee);
-- the function is a SECURITY DEFINER owned by ops_owner with a pinned search_path, EXECUTE for ops_console only.
--
-- What ops_owner needs to read, and only that (all tables keep FORCE ROW LEVEL SECURITY, each read has its own ops_owner policy):
--   surface_settings, account_surfaces   SELECT (reason, changed_at, changed_by_staff)  on top of the (surface_key, state) / (account_id, surface_key, state) of 1154
--   platform_staff                        already readable on (id, active, email, display_name) since 0801 and 0802; nothing added here
--   staff_audit_log                       SELECT (id, staff_id, account_id, action, reason, payload, created_at), policy: surface.* actions only
--   accounts                              SELECT (id), so the lookup can tell an existing account from an unknown id; no other column
-- ops_console itself gains SELECT on the two views and EXECUTE on the function; it holds no table or column privilege.
--
-- Expand-only: two views, one function, column grants and policies. Numbered above 1155; re-check against main right before merging.
-- Rollback: DROP VIEW both views, DROP FUNCTION ops_surface_account_lookup(uuid), then REVOKE the column grants above and DROP the three policies.

GRANT SELECT (reason, changed_at, changed_by_staff) ON surface_settings TO ops_owner;
GRANT SELECT (reason, changed_at, changed_by_staff) ON account_surfaces TO ops_owner;
GRANT SELECT (id, staff_id, account_id, action, reason, payload, created_at) ON staff_audit_log TO ops_owner;
GRANT SELECT (id) ON accounts TO ops_owner;

CREATE POLICY ops_owner_surface_read ON staff_audit_log FOR SELECT TO ops_owner USING (action LIKE 'surface.%');
CREATE POLICY ops_owner_account_id_read ON accounts FOR SELECT TO ops_owner USING (true);

CREATE VIEW ops_surface_environment AS
SELECT s.surface_key, s.state, s.reason, s.changed_at, p.display_name AS changed_by_name
  FROM public.surface_settings s
  LEFT JOIN public.platform_staff p ON p.id = s.changed_by_staff
 WHERE (SELECT public.ops_current_staff()) IS NOT NULL
 ORDER BY s.surface_key;

CREATE VIEW ops_surface_audit_recent AS
SELECT a.id, a.created_at, a.action, a.account_id, a.reason, p.display_name AS staff_name,
       a.payload ->> 'surface_key' AS surface_key, a.payload ->> 'state' AS state, a.payload ->> 'previous' AS previous
  FROM public.staff_audit_log a
  LEFT JOIN public.platform_staff p ON p.id = a.staff_id
 WHERE a.action LIKE 'surface.%' AND (SELECT public.ops_current_staff()) IS NOT NULL
 ORDER BY a.created_at DESC, a.id DESC
 LIMIT 100;

CREATE FUNCTION ops_surface_account_lookup(p_account uuid)
RETURNS TABLE (account_id uuid, surface_key text, state text, reason text, changed_at timestamptz, changed_by_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.ops_current_staff();
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = p_account) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.account_surfaces o WHERE o.account_id = p_account) THEN
    RETURN QUERY
      SELECT o.account_id, o.surface_key, o.state, o.reason, o.changed_at, p.display_name
        FROM public.account_surfaces o
        LEFT JOIN public.platform_staff p ON p.id = o.changed_by_staff
       WHERE o.account_id = p_account
       ORDER BY o.surface_key;
  ELSE
    RETURN QUERY SELECT p_account, NULL::text, NULL::text, NULL::text, NULL::timestamptz, NULL::text;
  END IF;
END $$;

REVOKE ALL ON FUNCTION ops_surface_account_lookup(uuid) FROM PUBLIC;
REVOKE ALL ON ops_surface_environment, ops_surface_audit_recent FROM PUBLIC;

-- Ownership bracket as in 1154: a non-superuser migrator needs SET on ops_owner for ALTER ... OWNER TO, and ops_owner holds CREATE on public only for that
-- transfer. Both are reset at the end.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'ops_owner'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on ops_owner; cannot ALTER ... OWNER TO it';
    END IF;
    GRANT ops_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
  GRANT CREATE ON SCHEMA public TO ops_owner;
END
$$;
ALTER VIEW ops_surface_environment OWNER TO ops_owner;
ALTER VIEW ops_surface_audit_recent OWNER TO ops_owner;
ALTER FUNCTION ops_surface_account_lookup(uuid) OWNER TO ops_owner;
GRANT SELECT ON ops_surface_environment, ops_surface_audit_recent TO ops_console;
GRANT EXECUTE ON FUNCTION ops_surface_account_lookup(uuid) TO ops_console;
REVOKE CREATE ON SCHEMA public FROM ops_owner;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE ops_owner FROM CURRENT_USER;
  END IF;
END
$$;
