-- D#6: a verification check that may save gets objects of its own to save on: an item, and a small practice wallpaper.
--
-- They are ordinary rows of work_items and account_wallpapers with verify_run_id set, and ONE restrictive row rule on each table keeps them out of every query:
-- a row with verify_run_id is seen only inside that run's own marked requests, by the put-back and by the account purge. Restrictive rules are ANDed with every
-- other rule, for every role, so no query has to say anything, an ordinary row (verify_run_id IS NULL) is seen exactly as before, and a missing or wrong mark
-- hides a check's row and never an ordinary one. The comparison is on text, so no mark can make it fail.
--
-- To take the rule out again, in this order, with FX_VERIFY_SAVES unset so that no new row is made: first DELETE FROM work_items WHERE verify_run_id IS NOT NULL; and the
-- same on account_wallpapers, or a row that was left behind becomes visible to people; then 1247's triggers (DROP FUNCTION verify_refuse_practice_reference() CASCADE),
-- then DROP POLICY verify_practice_only ON work_items; and ON account_wallpapers.
--
-- Locks: ADD COLUMN (nullable, no default) and CREATE POLICY each take ACCESS EXCLUSIVE on the table for a catalogue change only; no row is read or rewritten.
-- The runner's own lock_timeout makes the migration give up rather than hold every later query behind one long transaction.

ALTER TABLE work_items ADD COLUMN verify_run_id uuid;
ALTER TABLE account_wallpapers ADD COLUMN verify_run_id uuid;

DO $$
DECLARE
  t text;
  rule constant text := $q$verify_run_id IS NULL OR verify_run_id::text = current_setting('app.verify_run_id', true) OR current_user IN ('verify_keeper', 'account_purger')$q$;
BEGIN
  FOREACH t IN ARRAY ARRAY['work_items', 'account_wallpapers'] LOOP
    EXECUTE format('CREATE POLICY verify_practice_only ON public.%I AS RESTRICTIVE FOR ALL USING (%s) WITH CHECK (%s)', t, rule, rule);
  END LOOP;
END
$$;

-- The put-back's role also reads a practice row of any account, and only practice rows: 1247's checks ask it whether an id names one.
CREATE POLICY verify_keeper_practice ON work_items FOR SELECT TO verify_keeper USING (verify_run_id IS NOT NULL);

-- ---- the record says which rows were practice ----------------------------------------------------------------------------------------------------------

-- 'made': the row the platform made for the check. 'on': a write of the check to such a row, or to a row that belongs to one. Neither says anything about the app
-- being left changed: the objects are gone after the check.
ALTER TABLE verify_changes ADD COLUMN practice text CONSTRAINT verify_changes_practice_check CHECK (practice IN ('made', 'on'));
GRANT SELECT (practice) ON verify_changes TO app_user;

CREATE FUNCTION verify_change_practice() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r jsonb := COALESCE(NEW.new_row, NEW.old_row);
BEGIN
  IF NEW.practice IS NULL AND EXISTS (
       SELECT 1 FROM public.verify_changes v
        WHERE v.account_id = NEW.account_id AND v.run_id = NEW.run_id AND v.practice = 'made'
          AND (v.row_key = NEW.row_key AND v.table_name = NEW.table_name OR v.table_name = 'work_items' AND v.row_key ->> 'id' = r ->> 'work_item_id')) THEN
    NEW.practice := 'on';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER verify_changes_practice BEFORE INSERT ON verify_changes FOR EACH ROW EXECUTE FUNCTION verify_change_practice();

-- ---- making them ---------------------------------------------------------------------------------------------------------------------------------------

-- The only way such a row is made. It is recorded as a row the run created, so the run may act on it (the API's target checks) and the put-back removes it, also
-- when the check dies. Safe to call again: a run has at most one of each.
CREATE FUNCTION verify_practice_create(p_run uuid, p_repo uuid, p_item_title text, p_wallpaper bytea) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET timezone = 'UTC'
SET bytea_output = 'hex'
AS $$
DECLARE
  acct uuid;
  w    work_items;
  p    account_wallpapers;
BEGIN
  SELECT a.account_id INTO acct FROM agent_runs a WHERE a.id = p_run AND a.role = 'deploy-verifier' AND a.status IN ('pending', 'running');
  IF acct IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('fx.verify_changes'), hashtext(p_run::text));
  IF EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.op = 'closed') THEN RETURN; END IF;
  PERFORM set_config('app.verify_restore_account', acct::text, true);
  IF p_item_title IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.practice = 'made' AND v.table_name = 'work_items') THEN
    INSERT INTO work_items (account_id, repo_id, kind, provenance, title, verify_run_id) VALUES (acct, p_repo, 'issue', 'internal', p_item_title, p_run) RETURNING * INTO w;
    INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, new_row, practice) VALUES (acct, p_run, 'work_items', jsonb_build_object('id', w.id), 'insert', to_jsonb(w), 'made');
  END IF;
  IF p_wallpaper IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.practice = 'made' AND v.table_name = 'account_wallpapers') THEN
    INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model, verify_run_id)
    VALUES (acct, p_wallpaper, 'image/png', 256, 256, octet_length(p_wallpaper), sha256(p_wallpaper), 'Practice picture for this check', 'typed', 'none', p_run) RETURNING * INTO p;
    INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, new_row, practice) VALUES (acct, p_run, 'account_wallpapers', jsonb_build_object('id', p.id), 'insert', to_jsonb(p), 'made');
  END IF;
  PERFORM set_config('app.verify_restore_account', '', true);
END;
$$;

GRANT CREATE ON SCHEMA public TO verify_keeper;
DO $$
BEGIN
  ALTER FUNCTION verify_practice_create(uuid, uuid, text, bytea) OWNER TO verify_keeper;
  SET LOCAL ROLE verify_keeper;
  REVOKE ALL ON FUNCTION verify_practice_create(uuid, uuid, text, bytea) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION verify_practice_create(uuid, uuid, text, bytea) TO platform_ops;
  RESET ROLE;
END
$$;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;
