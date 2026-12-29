-- D#6: a verification check may set the priority of, and move, cards made for it. Two Triaged and three Spec ready, all Normal. They are rows of work_items with
-- verify_run_id set, so the row rule of 1246 hides them from every other query and the put-back removes them, also when the check dies. They have no repository, so
-- nothing could build one even if it saw it. Their places in the queue are far apart and after every real place in the Normal band, so a move among them changes
-- the moved card only. A marked run that would change the priority or place of any other row is refused by the trigger below, which also covers the renumbering a
-- move can do: the whole write fails.
-- To take it out again, with FX_VERIFY_SAVES unset: DROP TRIGGER verify_queue_practice_only ON work_items; DROP FUNCTION verify_refuse_queue_write(),
-- verify_practice_queue(uuid, text).
-- Locks: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on work_items for a catalogue change only.

CREATE FUNCTION verify_refuse_queue_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'verify_write_refused: % (not a card of this check)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- The put-back and every person's own write carry no mark, so neither is asked.
CREATE TRIGGER verify_queue_practice_only BEFORE UPDATE OF priority, queue_rank ON work_items
  FOR EACH ROW WHEN (
    current_setting('app.verify_run_id', true) <> ''
    AND (OLD.priority IS DISTINCT FROM NEW.priority OR OLD.queue_rank IS DISTINCT FROM NEW.queue_rank)
    AND OLD.verify_run_id::text IS DISTINCT FROM current_setting('app.verify_run_id', true))
  EXECUTE FUNCTION verify_refuse_queue_write();

-- The only way such cards are made. Recorded like 1246's practice item. Safe to call again: a run has at most one set.
CREATE FUNCTION verify_practice_queue(p_run uuid, p_title text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET timezone = 'UTC'
SET bytea_output = 'hex'
AS $$
DECLARE
  -- Room for twenty halvings of a gap, and for a move in front of the first card.
  gap constant bigint := 1048576;
  acct uuid;
  base bigint;
  w    work_items;
  i    integer;
BEGIN
  SELECT a.account_id INTO acct FROM agent_runs a WHERE a.id = p_run AND a.role = 'deploy-verifier' AND a.status IN ('pending', 'running');
  IF acct IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('fx.verify_changes'), hashtext(p_run::text));
  IF EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.op = 'closed') THEN RETURN; END IF;
  -- The single practice item of 1246 has no place; these all have one.
  IF EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.practice = 'made' AND v.table_name = 'work_items' AND v.new_row ->> 'queue_rank' IS NOT NULL) THEN RETURN; END IF;
  PERFORM set_config('app.verify_restore_account', acct::text, true);
  SELECT COALESCE(max(x.queue_rank), 0) INTO base FROM work_items x WHERE x.account_id = acct AND x.priority = 2 AND x.verify_run_id IS NULL AND x.stage NOT IN ('merged', 'closed_unmerged', 'closed');
  FOR i IN 1..5 LOOP
    INSERT INTO work_items (account_id, kind, provenance, title, stage, priority, queue_rank, created_at, verify_run_id)
    VALUES (acct, 'issue', 'internal', p_title || ' ' || chr(64 + i), CASE WHEN i <= 2 THEN 'triaged' ELSE 'spec_ready' END, 2, base + i * gap, clock_timestamp() - make_interval(days => 6 - i), p_run)
    RETURNING * INTO w;
    INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, new_row, practice) VALUES (acct, p_run, 'work_items', jsonb_build_object('id', w.id), 'insert', to_jsonb(w), 'made');
  END LOOP;
  PERFORM set_config('app.verify_restore_account', '', true);
END;
$$;

GRANT CREATE ON SCHEMA public TO verify_keeper;
DO $$
BEGIN
  ALTER FUNCTION verify_practice_queue(uuid, text) OWNER TO verify_keeper;
  SET LOCAL ROLE verify_keeper;
  REVOKE ALL ON FUNCTION verify_practice_queue(uuid, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION verify_practice_queue(uuid, text) TO platform_ops;
  RESET ROLE;
END
$$;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;
REVOKE ALL ON FUNCTION verify_refuse_queue_write() FROM PUBLIC;
