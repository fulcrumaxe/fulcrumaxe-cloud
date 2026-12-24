-- D#6: the record of a verification run's changes (1244), two corrections and one limit. Functions only: no table, column, policy or trigger changes.
--
-- 1. verify_restore: a column the run wrote after a person had changed it gets the person's last value back (before, the run's value stayed).
-- 2. verify_restore: a row the run created is not deleted while something that names it still waits for another try, and a column that our own foreign key rule
--    emptied by deleting one of those rows is not read as a person's change (before, a reply whose delete failed once stayed for good).
-- 3. verify_change_guard: one run records at most 300 writes. Putting them back takes longer than in proportion to their number.

-- The two functions belong to verify_keeper, which needs CREATE on the schema to replace them. Their grants stay as they are.
GRANT CREATE ON SCHEMA public TO verify_keeper;
SET LOCAL ROLE verify_keeper;

CREATE OR REPLACE FUNCTION verify_change_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET timezone = 'UTC'
SET bytea_output = 'hex'
AS $$
DECLARE
  mark   text := current_setting('app.verify_run_id', true);
  o      jsonb;
  n      jsonb;
  r      jsonb;
  k      jsonb;
  acct   uuid;
  -- The most writes one run may record. Far above what a check of eight points needs, and low enough that putting them all back stays quick.
  max_writes constant integer := 300;
BEGIN
  IF TG_ARGV[0] <> 'record' THEN
    RAISE EXCEPTION 'verify_write_refused: %', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF o IS NOT DISTINCT FROM n THEN RETURN NULL; END IF;
  r := COALESCE(n, o);
  acct := (r ->> 'account_id')::uuid;
  SELECT jsonb_object_agg(c, r -> c) INTO k FROM unnest(string_to_array(TG_ARGV[1], ',')) AS c;
  -- Shared with every writer of the run; verify_restore takes it alone, so no write can commit after the record was read.
  PERFORM pg_advisory_xact_lock_shared(hashtext('fx.verify_changes'), hashtext(mark));
  IF acct IS NULL OR mark !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM agent_runs a WHERE a.id = mark::uuid AND a.account_id = acct AND a.role = 'deploy-verifier' AND a.status IN ('pending', 'running'))
     OR EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = mark::uuid AND v.op = 'closed') THEN
    RAISE EXCEPTION 'verify_write_refused: % (no live verification run)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Two runs on one row could not both be undone (the second would put back the first one's value), so the row is one run's until it is settled.
  IF EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.table_name = TG_TABLE_NAME AND v.row_key = k AND v.settled_at IS NULL AND v.run_id <> mark::uuid) THEN
    RAISE EXCEPTION 'verify_write_refused: % (another verification run holds this row)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (SELECT count(*) FROM verify_changes v WHERE v.account_id = acct AND v.run_id = mark::uuid) >= max_writes THEN
    RAISE EXCEPTION 'verify_write_refused: % (write limit)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, old_row, new_row)
  VALUES (acct, mark::uuid, TG_TABLE_NAME, k, lower(TG_OP), o, n);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION verify_restore(p_run uuid) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET timezone = 'UTC'
SET bytea_output = 'hex'
AS $$
DECLARE
  -- Timestamps the app sets on any edit: restored like every column, and a change to one of them alone is nobody's change: it neither keeps a row nor is reported.
  bookkeeping constant text[] := ARRAY['updated_at', 'edited_at'];
  -- Tries of one row before it is left for a person.
  max_tries constant integer := 10;
  acct    uuid;
  items   jsonb;
  item    jsonb;
  other   jsonb;
  e       record;
  fk      record;
  dep     jsonb;
  cur     jsonb;
  t       text;
  pred    text;
  cols    text;
  stale   boolean;
  standing boolean;
  col     text;
  rec     jsonb;
  keep    boolean;
  tries   integer;
  grew    boolean;
  i       integer;
  j       integer;
  n       integer;
  counts  jsonb := '{"undone": 0, "restored": 0, "left": 0}';
  result  text;
  -- The ids of rows this run created that are deleted again, and the rows that wait because something naming them could not be put back.
  gone    text[];
  waiting text[] := '{}';
BEGIN
  SELECT v.account_id INTO acct FROM verify_changes v WHERE v.run_id = p_run AND v.settled_at IS NULL LIMIT 1;
  PERFORM pg_advisory_xact_lock(hashtext('fx.verify_changes'), hashtext(p_run::text));
  IF acct IS NULL THEN
    SELECT a.account_id INTO acct FROM agent_runs a WHERE a.id = p_run AND a.role = 'deploy-verifier';
    IF acct IS NULL THEN RETURN counts; END IF;
  END IF;
  PERFORM set_config('app.verify_run_id', '', true);
  PERFORM set_config('app.verify_restore_account', acct::text, true);
  IF NOT EXISTS (SELECT 1 FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.op = 'closed') THEN
    INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, settled_at) VALUES (acct, p_run, '', '{}', 'closed', clock_timestamp());
  END IF;

  -- One item per row the run touched that is due: the row before the first write (`old`), before the last (`lold`) and after it (`new`), the columns any single
  -- write changed (`ran`), the columns that moved between one write and the next, which somebody else did (`gap`), and what each column the run has to give up held
  -- before (`back`): the value before the run's first write or, where somebody wrote the column in between, before the run's first write after that. A column the run
  -- has not written since then is not in `back`: that person's value is there already.
  WITH w AS (
    SELECT v.seq, v.table_name, v.row_key, v.op, v.old_row, v.new_row, v.retry_after,
           lag(v.new_row) OVER (PARTITION BY v.table_name, v.row_key ORDER BY v.seq) AS prev
      FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.settled_at IS NULL AND v.op <> 'closed'
  ), g AS (
    SELECT w.table_name, w.row_key,
           (array_agg(w.op ORDER BY w.seq))[1] AS first_op, (array_agg(w.op ORDER BY w.seq DESC))[1] AS last_op,
           (array_agg(w.old_row ORDER BY w.seq))[1] AS old_row, (array_agg(w.old_row ORDER BY w.seq DESC))[1] AS lold_row,
           (array_agg(w.new_row ORDER BY w.seq DESC))[1] AS new_row, min(w.seq) AS a, max(w.seq) AS z
      FROM w GROUP BY w.table_name, w.row_key
    HAVING COALESCE(max(w.retry_after), '-infinity') <= clock_timestamp()
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           't', g.table_name, 'k', g.row_key, 'first', g.first_op, 'last', g.last_op, 'old', g.old_row, 'lold', g.lold_row, 'new', g.new_row, 'a', g.a, 'z', g.z,
           'ran', (SELECT COALESCE(jsonb_agg(DISTINCT c.key), '[]') FROM w, jsonb_each(w.old_row) c
                    WHERE w.table_name = g.table_name AND w.row_key = g.row_key AND w.new_row IS NOT NULL AND w.new_row -> c.key IS DISTINCT FROM c.value),
           'gap', (SELECT COALESCE(jsonb_agg(DISTINCT c.key), '[]') FROM w, jsonb_each(w.prev) c
                    WHERE w.table_name = g.table_name AND w.row_key = g.row_key AND w.old_row IS NOT NULL AND w.old_row -> c.key IS DISTINCT FROM c.value),
           'back', (SELECT COALESCE(jsonb_object_agg(q.col, q.base), '{}') FROM (
                      SELECT c.key AS col, (array_agg(c.value ORDER BY w.seq))[1] AS base
                        FROM w CROSS JOIN LATERAL jsonb_each(w.old_row) c
                       WHERE w.table_name = g.table_name AND w.row_key = g.row_key
                         AND w.seq >= COALESCE((SELECT max(p.seq) FROM w p WHERE p.table_name = g.table_name AND p.row_key = g.row_key
                                                   AND p.prev IS NOT NULL AND p.old_row IS NOT NULL AND p.prev -> c.key IS DISTINCT FROM p.old_row -> c.key), 0)
                       GROUP BY c.key
                      HAVING bool_or(w.new_row IS NOT NULL AND w.new_row -> c.key IS DISTINCT FROM c.value)) q),
           'kept', NULL, 'retired', false) ORDER BY g.a), '[]')
    INTO items FROM g;
  n := jsonb_array_length(items);

  -- Deleted by an earlier try: a column our own foreign key rule has emptied since, because it named one of these, was not changed by a person.
  SELECT COALESCE(array_agg(v.row_key ->> 'id') FILTER (WHERE v.row_key ? 'id'), '{}') INTO gone
    FROM verify_changes v WHERE v.account_id = acct AND v.run_id = p_run AND v.op = 'insert' AND v.settled_at IS NOT NULL AND v.outcome IN ('undone', 'restored');

  -- A row the run created stays when someone else changed it, or when something the run did not create hangs off it. Each row is looked at by itself: one that
  -- cannot be read now counts as a failed try and never stops the others.
  FOR i IN 0 .. n - 1 LOOP
    item := items -> i;
    IF item ->> 'first' <> 'insert' THEN CONTINUE; END IF;
    -- Changed between two of the run's writes: somebody else's words are in it, whatever the run did to it afterwards.
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(item -> 'gap') c WHERE c <> ALL (bookkeeping)) THEN
      items := jsonb_set(items, ARRAY[i::text, 'kept'], '"left_changed"');
      CONTINUE;
    END IF;
    IF item ->> 'last' = 'delete' THEN CONTINUE; END IF;
    t := item ->> 't';
    BEGIN
      SELECT string_agg(format('x.%I = k.%I', c, c), ' AND ') INTO pred FROM jsonb_object_keys(item -> 'k') AS c;
      EXECUTE format('SELECT to_jsonb(x) FROM public.%I x, jsonb_populate_record(NULL::public.%I, $1) k WHERE %s FOR UPDATE OF x', t, t, pred) INTO cur USING item -> 'k';
      IF cur IS NULL THEN CONTINUE; END IF;
      SELECT cur || COALESCE(jsonb_object_agg(c.key, c.value), '{}') INTO cur FROM jsonb_each(item -> 'new') c WHERE cur -> c.key = 'null'::jsonb AND c.value #>> '{}' = ANY (gone);
      IF cur IS DISTINCT FROM item -> 'new' THEN
        items := jsonb_set(items, ARRAY[i::text, 'kept'], '"left_changed"');
        CONTINUE;
      END IF;
      FOR fk IN
        SELECT c.conrelid AS child, c.conrelid::regclass::text AS child_name,
               (SELECT string_agg(format('d.%I = p.%I', ca.attname, pa.attname), ' AND ' ORDER BY u.ord)
                  FROM unnest(c.conkey, c.confkey) WITH ORDINALITY AS u(ck, pk, ord)
                  JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = u.ck
                  JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = u.pk) AS on_sql,
               (SELECT string_agg(format('%L, d.%I', a.attname, a.attname), ', ')
                  FROM pg_index x JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = ANY (x.indkey)
                 WHERE x.indrelid = c.conrelid AND x.indisprimary) AS key_sql
          FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid = format('public.%I', t)::regclass
           AND c.conrelid::regclass::text = ANY (verify_recorded_tables() || verify_looked_at_tables())
      LOOP
        FOR dep IN EXECUTE format('SELECT %s FROM public.%I d, jsonb_populate_record(NULL::public.%I, $1) p WHERE %s',
                                  CASE WHEN fk.child_name = ANY (verify_recorded_tables()) THEN 'jsonb_build_object(' || fk.key_sql || ')' ELSE '''{}''::jsonb' END,
                                  fk.child_name, t, fk.on_sql) USING cur
        LOOP
          IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(items) x WHERE x ->> 't' = fk.child_name AND x -> 'k' = dep AND x ->> 'first' = 'insert') THEN
            items := jsonb_set(items, ARRAY[i::text, 'kept'], '"left_in_use"');
          END IF;
        END LOOP;
      END LOOP;
    EXCEPTION
      WHEN OTHERS THEN
        items := jsonb_set(items, ARRAY[i::text, 'kept'], '"error"');
    END;
  END LOOP;

  -- Created rows that belong together stay or go together, and closing the item a run created undoes the whole group. Two created rows belong together when
  -- one names the other's id in any column (an item and its discussion, a discussion and its comments, a reply and what it answers, a child item and its parent),
  -- so a row that stays keeps the rows it points at.
  FOR i IN 0 .. n - 1 LOOP
    item := items -> i;
    IF item ->> 'first' = 'insert' AND ((item ->> 't' = 'work_items' AND item -> 'new' ->> 'stage' = 'closed')
                                        OR (item ->> 't' = 'discussion_comments' AND item -> 'new' ->> 'deleted_at' IS NOT NULL)) THEN
      items := jsonb_set(items, ARRAY[i::text, 'retired'], 'true');
    END IF;
  END LOOP;
  LOOP
    grew := false;
    FOR i IN 0 .. n - 1 LOOP
      item := items -> i;
      CONTINUE WHEN item ->> 'first' <> 'insert';
      FOR j IN 0 .. n - 1 LOOP
        other := items -> j;
        CONTINUE WHEN i = j OR other ->> 'first' <> 'insert';
        CONTINUE WHEN NOT EXISTS (SELECT 1 FROM jsonb_each_text(COALESCE(NULLIF(item -> 'new', 'null'), NULLIF(item -> 'lold', 'null'), '{}')) c
                                   WHERE c.key <> 'id' AND c.value = other -> 'k' ->> 'id');
        -- A row that could not be looked at is tried again together with what belongs to it; a row that stays keeps the others.
        IF item ->> 'kept' = 'error' AND other ->> 'kept' IS NULL THEN items := jsonb_set(items, ARRAY[j::text, 'kept'], '"error"'); grew := true; other := items -> j; END IF;
        IF other ->> 'kept' = 'error' AND item ->> 'kept' IS NULL THEN items := jsonb_set(items, ARRAY[i::text, 'kept'], '"error"'); grew := true; item := items -> i; END IF;
        IF item ->> 'kept' LIKE 'left%' AND other ->> 'kept' IS NULL THEN items := jsonb_set(items, ARRAY[j::text, 'kept'], '"left_in_use"'); grew := true; END IF;
        IF other ->> 'kept' LIKE 'left%' AND item ->> 'kept' IS NULL THEN items := jsonb_set(items, ARRAY[i::text, 'kept'], '"left_in_use"'); grew := true; item := items -> i; END IF;
        IF (other ->> 'retired')::boolean AND NOT (item ->> 'retired')::boolean THEN items := jsonb_set(items, ARRAY[i::text, 'retired'], 'true'); item := items -> i; grew := true; END IF;
        IF (item ->> 'retired')::boolean AND NOT (other ->> 'retired')::boolean THEN items := jsonb_set(items, ARRAY[j::text, 'retired'], 'true'); grew := true; END IF;
      END LOOP;
    END LOOP;
    EXIT WHEN NOT grew;
  END LOOP;

  -- Deleted rows first (oldest first, parents before children), then changed rows (newest first), then created rows (newest first, children before parents).
  FOR e IN
    SELECT x.value AS item FROM jsonb_array_elements(items) x
     ORDER BY CASE WHEN x.value ->> 'first' = 'insert' THEN 3 WHEN x.value ->> 'last' = 'delete' THEN 1 ELSE 2 END,
              CASE WHEN x.value ->> 'first' <> 'insert' AND x.value ->> 'last' = 'delete' THEN (x.value ->> 'z')::bigint ELSE -(x.value ->> 'a')::bigint END
  LOOP
    item := e.item;
    t := item ->> 't';
    result := item ->> 'kept';
    -- Something that names this row is still to be put back: deleting it now would let the foreign key rule empty that column, so it waits for the same try.
    IF result IS NULL AND t || (item -> 'k')::text = ANY (waiting) THEN result := 'error'; END IF;
    -- A person's change that one of the run's later writes covered: the copy is the only place it still is.
    keep := item ->> 'first' = 'insert' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(item -> 'gap') c WHERE c <> ALL (bookkeeping));
    IF result IS NULL THEN
      BEGIN
        SELECT string_agg(format('x.%I = k.%I', c, c), ' AND ') INTO pred FROM jsonb_object_keys(item -> 'k') AS c;
        EXECUTE format('SELECT to_jsonb(x) FROM public.%I x, jsonb_populate_record(NULL::public.%I, $1) k WHERE %s FOR UPDATE OF x', t, t, pred) INTO cur USING item -> 'k';
        IF item ->> 'first' = 'insert' THEN
          IF cur IS NULL THEN
            result := 'undone';
          ELSE
            SELECT cur || COALESCE(jsonb_object_agg(c.key, c.value), '{}') INTO cur FROM jsonb_each(item -> 'new') c WHERE cur -> c.key = 'null'::jsonb AND c.value #>> '{}' = ANY (gone);
            -- A change made since the first look (the row is locked now) keeps it.
            IF cur IS DISTINCT FROM item -> 'new' AND item ->> 't' <> 'work_items' THEN
              result := 'left_changed';
            ELSE
              EXECUTE format('DELETE FROM public.%I x USING jsonb_populate_record(NULL::public.%I, $1) k WHERE %s', t, t, pred) USING item -> 'k';
              IF item -> 'k' ? 'id' THEN gone := gone || (item -> 'k' ->> 'id'); END IF;
              result := CASE WHEN (item ->> 'retired')::boolean THEN 'undone' ELSE 'restored' END;
            END IF;
          END IF;
        ELSIF item ->> 'last' = 'delete' THEN
          IF cur IS NOT NULL THEN
            result := 'left_changed';
          ELSE
            -- The row as it was deleted, with only the run's own columns taken back.
            rec := (item -> 'lold') || (item -> 'back');
            EXECUTE format('INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).*', t, t) USING rec;
            result := 'restored';
          END IF;
        ELSIF cur IS NULL THEN
          result := 'left_changed';
        ELSE
          -- Only the run's own columns, and of those only what still holds what the run wrote.
          SELECT string_agg(quote_ident(c), ', '), count(*) FILTER (WHERE c <> ALL (bookkeeping)) > 0 INTO cols, standing
            FROM jsonb_object_keys(item -> 'back') c
           WHERE cur -> c IS NOT DISTINCT FROM item -> 'new' -> c AND cur -> c IS DISTINCT FROM item -> 'back' -> c;
          -- A column the run wrote that somebody wrote afterwards: left as they have it, and reported.
          SELECT count(*) > 0 INTO stale FROM jsonb_array_elements_text(item -> 'ran') c
           WHERE c <> ALL (bookkeeping)
             AND CASE WHEN (item -> 'back') ? c THEN cur -> c IS DISTINCT FROM item -> 'back' -> c AND cur -> c IS DISTINCT FROM item -> 'new' -> c
                      ELSE cur -> c IS DISTINCT FROM item -> 'old' -> c END;
          IF cols IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I x SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.%I, $2)) FROM jsonb_populate_record(NULL::public.%I, $1) k WHERE %s', t, cols, cols, t, t, pred)
              USING item -> 'k', item -> 'back';
          END IF;
          result := CASE WHEN stale THEN 'left_changed' WHEN standing THEN 'restored' ELSE 'undone' END;
        END IF;
      EXCEPTION
        WHEN OTHERS THEN
          result := 'error';
      END;
    END IF;
    IF result = 'error' THEN
      -- What this row names waits with it; rows that name others are reached before them.
      SELECT waiting || COALESCE(array_agg((x.value ->> 't') || (x.value -> 'k')::text), '{}') INTO waiting
        FROM jsonb_array_elements(items) x
       WHERE x.value ->> 'first' = 'insert'
         AND EXISTS (SELECT 1 FROM jsonb_each_text(COALESCE(NULLIF(item -> 'new', 'null'), NULLIF(item -> 'lold', 'null'), '{}')) c
                      WHERE c.key <> 'id' AND c.value = x.value -> 'k' ->> 'id');
      -- Not put back. The record stays as it is and the sweep tries again, pauses doubling from one minute; after the last try it is left for a person, with its copy.
      SELECT max(v.attempts) + 1 INTO tries FROM verify_changes v
       WHERE v.account_id = acct AND v.run_id = p_run AND v.settled_at IS NULL AND v.table_name = t AND v.row_key = item -> 'k';
      IF tries < max_tries THEN
        UPDATE verify_changes v SET attempts = tries, retry_after = clock_timestamp() + make_interval(mins => 1 << (tries - 1))
         WHERE v.account_id = acct AND v.run_id = p_run AND v.settled_at IS NULL AND v.table_name = t AND v.row_key = item -> 'k';
        CONTINUE;
      END IF;
      result := 'left_failed';
      keep := true;
    END IF;
    UPDATE verify_changes v SET outcome = result, settled_at = clock_timestamp(),
           old_row = CASE WHEN keep THEN v.old_row END, new_row = CASE WHEN keep THEN v.new_row END
     WHERE v.account_id = acct AND v.run_id = p_run AND v.settled_at IS NULL AND v.table_name = t AND v.row_key = item -> 'k';
    counts := jsonb_set(counts, ARRAY[CASE WHEN result LIKE 'left%' THEN 'left' ELSE result END], to_jsonb((counts ->> CASE WHEN result LIKE 'left%' THEN 'left' ELSE result END)::int + 1));
  END LOOP;
  PERFORM set_config('app.verify_restore_account', '', true);
  RETURN counts;
END;
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;
