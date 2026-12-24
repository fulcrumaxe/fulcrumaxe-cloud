-- D#6: what a row rule does not cover, and statistics for the column 1246 added. A file of its own, so it runs after 1246 has committed and released ACCESS EXCLUSIVE.
--
-- 1. A foreign key is checked without the row rule: an insert that names a hidden practice item's id would be taken, by a route or a job that does not read the item
--    first. The item could then not be removed. So every column that points at work_items refuses a practice item's id, except inside that run's own marked
--    requests and for the put-back and the account purge. One check for every table that has such a key today; the guard test turns red when a new one has none.
--    The error is the one a missing item gives.
-- 2. A practice row the put-back had to leave is removed by a later pass of the sweep, as often as it takes: nobody else can see it, so nobody's work is in it.
-- 3. ANALYZE. The row rule tests verify_run_id, and a new column has no statistics. Adding a column starts no automatic analysis, so until about a tenth of the rows
--    change the planner guesses that the rule hides nearly every row, and leaves the ordered index for a full scan and a sort.
--
-- Locks: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on each table, which stops writes and no read, until commit; nothing here reads more than a sample. ANALYZE takes
-- SHARE UPDATE EXCLUSIVE. There are many tables, and waiting for them one by one would hold the earlier ones for one lock_timeout after another. So all of them are
-- locked up front, work_items first and then by name, by ONE statement under a total time limit: statement_timeout counts its waits together, so writes are held for
-- at most those 4 seconds while it waits. Then the migration gives up, leaves nothing behind, and is run again.

-- A definer, so that no writing role needs a right on anything for it: a trigger's function is run without an EXECUTE check, and this one reads work_items as
-- verify_keeper, whose own policy (1246) shows it the practice rows. Who is writing is asked in each trigger's WHEN, which is evaluated as the writer: inside the
-- function the current user would be the definer.
CREATE FUNCTION verify_refuse_practice_reference() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  named uuid;
BEGIN
  EXECUTE format('SELECT ($1).%I', TG_ARGV[0]) INTO named USING NEW;
  IF EXISTS (SELECT 1 FROM public.work_items w WHERE w.id = named AND w.verify_run_id IS NOT NULL
                AND w.verify_run_id::text IS DISTINCT FROM current_setting('app.verify_run_id', true)) THEN
    RAISE EXCEPTION 'work item not found' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

SET LOCAL statement_timeout = '4s';
DO $$
DECLARE
  tables text;
BEGIN
  SELECT string_agg(t.name, ', ' ORDER BY t.name <> 'work_items', t.name) INTO tables
    FROM (SELECT 'work_items' AS name UNION SELECT c.conrelid::regclass::text FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid = 'public.work_items'::regclass) t;
  EXECUTE 'LOCK TABLE ' || tables || ' IN SHARE ROW EXCLUSIVE MODE';
END
$$;

DO $$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT c.conrelid::regclass::text AS child, a.attname AS col, c.conname
      FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS u(ck, pk)
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.ck
      JOIN pg_attribute p ON p.attrelid = c.confrelid AND p.attnum = u.pk
     WHERE c.contype = 'f' AND c.confrelid = 'public.work_items'::regclass AND p.attname = 'id' AND c.conparentid = 0
     ORDER BY 1, 2
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF %I ON %s FOR EACH ROW WHEN (NEW.%I IS NOT NULL AND current_user NOT IN (''verify_keeper'', ''account_purger'')) EXECUTE FUNCTION public.verify_refuse_practice_reference(%L)',
                   'verify_ref_' || f.col, f.col, f.child, f.col, f.col);
  END LOOP;
END
$$;

-- The rows the put-back marked as left are tried again, each by itself. The record then says what became of them.
CREATE FUNCTION verify_practice_remove_leftovers() RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  c       record;
  removed integer := 0;
BEGIN
  FOR c IN
    SELECT v.seq, v.account_id, v.table_name, v.row_key FROM verify_changes v
     WHERE v.practice = 'made' AND v.outcome IN ('left_changed', 'left_in_use', 'left_failed') ORDER BY v.settled_at NULLS FIRST, v.seq LIMIT 100
  LOOP
    PERFORM set_config('app.verify_restore_account', c.account_id::text, true);
    BEGIN
      EXECUTE format('DELETE FROM public.%I x WHERE x.id = $1 AND x.verify_run_id IS NOT NULL', c.table_name) USING (c.row_key ->> 'id')::uuid;
      UPDATE verify_changes v SET outcome = 'restored', old_row = NULL, new_row = NULL WHERE v.seq = c.seq;
      removed := removed + 1;
    EXCEPTION
      WHEN OTHERS THEN
        -- Still held. It goes to the back of the line, so rows that cannot be removed never keep a later one from its turn.
        UPDATE verify_changes v SET settled_at = clock_timestamp() WHERE v.seq = c.seq;
    END;
  END LOOP;
  PERFORM set_config('app.verify_restore_account', '', true);
  RETURN removed;
END;
$$;

-- verify_keeper needs CREATE on the schema only to be made the owner of a function in it; it gives it up again below.
GRANT CREATE ON SCHEMA public TO verify_keeper;
DO $$
DECLARE
  migrator text := current_user;
BEGIN
  ALTER FUNCTION verify_refuse_practice_reference() OWNER TO verify_keeper;
  ALTER FUNCTION verify_practice_remove_leftovers() OWNER TO verify_keeper;
  SET LOCAL ROLE verify_keeper;
  -- Nobody calls it: the migration owner keeps the right to attach it to a later table that points at work_items.
  REVOKE ALL ON FUNCTION verify_refuse_practice_reference() FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION verify_refuse_practice_reference() TO %I', migrator);
  REVOKE ALL ON FUNCTION verify_practice_remove_leftovers() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION verify_practice_remove_leftovers() TO platform_ops;
  RESET ROLE;
END
$$;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;

ANALYZE public.work_items;
ANALYZE public.account_wallpapers;
