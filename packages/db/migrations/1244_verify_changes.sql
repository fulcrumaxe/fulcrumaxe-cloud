-- D#6: a verification run's database writes are recorded and put back, or refused.
--
-- The API sets `app.verify_run_id` with SET LOCAL at the start of every transaction it opens for a verification session (packages/db/src/verifyMark.ts). While the
-- mark is set:
--   * a write to one of verify_recorded_tables() is recorded in verify_changes (the row before and after), and only for a live verification run of that account;
--   * a write to a table of verify_passed_tables() goes through as usual (request bookkeeping, events and audit rows, which are stamped with the run);
--   * a write to ANY other table is refused (`verify_write_refused: <table>`), so a side effect nobody foresaw (a run, a ledger entry) fails the whole statement.
-- Without the mark no trigger body runs: every trigger has its test in its WHEN clause.
--
-- What this fences, and what it does not: the fence is against the requests of a verification session, whose SQL the application writes. It is not a boundary against
-- someone who can run arbitrary SQL as app_user: they can clear the mark, exactly as they could already change app.account_id.
--
-- verify_restore(run) puts back what the run itself wrote. What belongs to the run is what each single recorded write changed (that write's old row to its new row);
-- a value that moved between one write and the next, or after the last, was somebody else's and stays. A column is put back only when no one else touched it; a row
-- the run created is deleted only when no one else touched any of it or uses it; a deleted row comes back only while its key is free. While a run holds a row
-- unsettled no other run may write it. A put-back the database refuses keeps the recorded copy and is tried again with growing pauses, ten times in all, then stays
-- as `left_failed` for a person. Recorded contents are cleared once the row is back or a person's change rightly stands; a copy kept for a person (`left_failed`,
-- or a person's change the run wrote over) is cleared after 30 days. Nothing else can write after a restore started (the closing row).
--
-- A migration that adds a table must attach the guard to it (verify_attach_guard(name)); a test fails for a table that has neither a guard nor a place in the pass list.
--
-- Locks, all taken by the last block and held to commit, in one fixed order: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on every table (writes wait, reads go on), the
-- new foreign key the same on accounts, and CREATE POLICY takes ACCESS EXCLUSIVE (reads wait too) on agent_runs, work_item_approvals, work_items and the other
-- recorded tables with row security. Those come last, so they are held the shortest. lock_timeout is short: the whole file is one transaction, a lock that is not
-- had in time leaves nothing behind, and running it again is safe. Expand-only; the older deployment never sets the mark.

SET LOCAL lock_timeout = '2s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'verify_keeper') THEN
    CREATE ROLE verify_keeper NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    ALTER ROLE verify_keeper NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'verify_keeper' AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role verify_keeper still has a privileged attribute';
  END IF;
  -- Ownership-transfer bracket (1185's shape): a non-superuser migrator needs SET on the role for ALTER FUNCTION ... OWNER TO below.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = 'verify_keeper'::regrole AND m.member = current_user::regrole AND m.admin_option) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on verify_keeper; cannot grant membership for ALTER FUNCTION ... OWNER TO verify_keeper';
    END IF;
    GRANT verify_keeper TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

-- ---- the record ----------------------------------------------------------------------------------------------------------------------------------------

CREATE TABLE verify_changes (
  seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- References accounts: the constraint is added by the last block, which holds the locks.
  account_id  uuid NOT NULL,
  run_id      uuid NOT NULL,
  -- '' and op 'closed' is the one row verify_restore writes first: after it the run records and writes nothing.
  table_name  text NOT NULL,
  row_key     jsonb NOT NULL,
  op          text NOT NULL CONSTRAINT verify_changes_op_check CHECK (op IN ('insert', 'update', 'delete', 'closed')),
  -- The row before and after. They may hold a person's text: cleared when the run is settled.
  old_row     jsonb NULL,
  new_row     jsonb NULL,
  outcome     text NULL CONSTRAINT verify_changes_outcome_check CHECK (outcome IN ('undone', 'restored', 'left_changed', 'left_in_use', 'left_failed')),
  -- Failed tries to put this row back, and when the next one is due.
  attempts    smallint NOT NULL DEFAULT 0,
  retry_after timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  settled_at  timestamptz NULL
);
CREATE INDEX idx_verify_changes_run ON verify_changes (account_id, run_id);
CREATE INDEX idx_verify_changes_open ON verify_changes (run_id) WHERE settled_at IS NULL;
CREATE INDEX idx_verify_changes_held ON verify_changes (account_id, table_name, row_key) WHERE settled_at IS NULL;
CREATE INDEX idx_verify_changes_kept ON verify_changes (settled_at) WHERE old_row IS NOT NULL OR new_row IS NOT NULL;

ALTER TABLE verify_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE verify_changes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON verify_changes FROM PUBLIC;
-- The app reads what was changed and what became of it, never the row contents, and writes nothing.
GRANT SELECT (seq, account_id, run_id, table_name, row_key, op, outcome, created_at, settled_at) ON verify_changes TO app_user;
CREATE POLICY tenant_select ON verify_changes FOR SELECT TO app_user
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
         AND (SELECT account_is_active(NULLIF(current_setting('app.account_id', true), '')::uuid)));
GRANT SELECT, INSERT, UPDATE ON verify_changes TO verify_keeper;
CREATE POLICY verify_keeper_all ON verify_changes FOR ALL TO verify_keeper USING (true) WITH CHECK (true);

-- ---- the lists -----------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION verify_recorded_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['account_notices', 'account_wallpapers', 'context_rules', 'discussion_comments', 'discussion_revisions', 'discussions',
                   'work_item_corrections', 'work_item_transitions', 'work_items'] $$;

-- Written by a request whatever it does, or kept on purpose: request bookkeeping, the error record, events and audit rows (stamped below), and the per-account
-- discussion counter, which may only go up.
CREATE FUNCTION verify_passed_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['audit_log', 'discussion_counters', 'domain_events', 'error_events', 'idempotency_keys', 'rate_limit_windows', 'schema_migrations', 'verify_changes'] $$;

-- What verify_restore looks into, besides the recorded tables, before it deletes a row the run created: a run or an approval of an item. Another table that points
-- at a recorded one either refuses the delete (NO ACTION: the row is left) or holds only what the platform keeps about that row and goes with it
-- (test: verifyChanges.pg.test.ts names each).
CREATE FUNCTION verify_looked_at_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['agent_runs', 'work_item_approvals'] $$;

-- ---- the guard -----------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION verify_change_guard() RETURNS trigger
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
  INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op, old_row, new_row)
  VALUES (acct, mark::uuid, TG_TABLE_NAME, k, lower(TG_OP), o, n);
  RETURN NULL;
END;
$$;

-- The guard of one table. Its mode and key columns are fixed in the trigger, from the lists and the primary key.
CREATE FUNCTION verify_attach_guard(p_table text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  mode text := CASE WHEN p_table = ANY (public.verify_recorded_tables()) THEN 'record' ELSE 'refuse' END;
  pk   text;
BEGIN
  IF p_table = ANY (public.verify_passed_tables()) THEN RETURN; END IF;
  SELECT string_agg(a.attname, ',' ORDER BY a.attnum) INTO pk
    FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
   WHERE i.indrelid = format('public.%I', p_table)::regclass AND i.indisprimary;
  IF mode = 'record' AND pk IS NULL THEN
    RAISE EXCEPTION 'verify_attach_guard: recorded table % has no primary key', p_table;
  END IF;
  EXECUTE format($t$CREATE OR REPLACE TRIGGER zz_verify_change AFTER INSERT OR UPDATE OR DELETE ON public.%I
    FOR EACH ROW WHEN (current_setting('app.verify_run_id', true) <> '') EXECUTE FUNCTION public.verify_change_guard(%L, %L)$t$, p_table, mode, COALESCE(pk, ''));
END;
$$;

-- ---- stamps on the two kept records --------------------------------------------------------------------------------------------------------------------

-- The audit row names the run, never the person whose session it used.
CREATE FUNCTION verify_audit_stamp() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.actor := 'verify:' || current_setting('app.verify_run_id', true);
  IF jsonb_typeof(NEW.payload) = 'object' AND NEW.payload ? 'actor' THEN
    NEW.payload := NEW.payload || jsonb_build_object('actor', NEW.actor);
  END IF;
  RETURN NEW;
END;
$$;

-- An event of a verification run is already fanned out: screens see it, no webhook is ever queued for it.
CREATE FUNCTION verify_event_stamp() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.fanned_out_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- ---- putting back --------------------------------------------------------------------------------------------------------------------------------------

-- Puts one run's changes back and clears the recorded contents. Safe to run again: it works only on unsettled rows.
CREATE FUNCTION verify_restore(p_run uuid) RETURNS jsonb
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
  -- write changed (`ran`), and the columns that moved between one write and the next, which somebody else did (`gap`).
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
           'kept', NULL, 'retired', false) ORDER BY g.a), '[]')
    INTO items FROM g;
  n := jsonb_array_length(items);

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
    -- A person's change that one of the run's later writes covered: the copy is the only place it still is.
    keep := EXISTS (SELECT 1 FROM jsonb_array_elements_text(item -> 'gap') c WHERE c <> ALL (bookkeeping) AND (item ->> 'first' = 'insert' OR (item -> 'ran') ? c));
    IF result IS NULL THEN
      BEGIN
        SELECT string_agg(format('x.%I = k.%I', c, c), ' AND ') INTO pred FROM jsonb_object_keys(item -> 'k') AS c;
        EXECUTE format('SELECT to_jsonb(x) FROM public.%I x, jsonb_populate_record(NULL::public.%I, $1) k WHERE %s FOR UPDATE OF x', t, t, pred) INTO cur USING item -> 'k';
        IF item ->> 'first' = 'insert' THEN
          IF cur IS NULL THEN
            result := 'undone';
          ELSE
            -- A change made since the first look (the row is locked now) keeps it.
            IF cur IS DISTINCT FROM item -> 'new' AND item ->> 't' <> 'work_items' THEN
              result := 'left_changed';
            ELSE
              EXECUTE format('DELETE FROM public.%I x USING jsonb_populate_record(NULL::public.%I, $1) k WHERE %s', t, t, pred) USING item -> 'k';
              result := CASE WHEN (item ->> 'retired')::boolean THEN 'undone' ELSE 'restored' END;
            END IF;
          END IF;
        ELSIF item ->> 'last' = 'delete' THEN
          IF cur IS NOT NULL THEN
            result := 'left_changed';
          ELSE
            -- The row as it was deleted, with only the run's own columns taken back.
            rec := item -> 'lold';
            FOR col IN SELECT c FROM jsonb_array_elements_text(item -> 'ran') c WHERE NOT (item -> 'gap') ? c LOOP
              rec := jsonb_set(rec, ARRAY[col], item -> 'old' -> col);
            END LOOP;
            EXECUTE format('INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).*', t, t) USING rec;
            result := CASE WHEN keep THEN 'left_changed' ELSE 'restored' END;
          END IF;
        ELSIF cur IS NULL THEN
          result := 'left_changed';
          keep := false;
        ELSE
          -- Only the run's own columns, and of those only what nobody else touched and still holds what the run wrote.
          SELECT string_agg(quote_ident(c), ', '), count(*) FILTER (WHERE c <> ALL (bookkeeping)) > 0 INTO cols, standing
            FROM jsonb_array_elements_text(item -> 'ran') c
           WHERE NOT (item -> 'gap') ? c AND cur -> c IS NOT DISTINCT FROM item -> 'new' -> c AND cur -> c IS DISTINCT FROM item -> 'old' -> c;
          SELECT count(*) > 0 INTO stale FROM jsonb_array_elements_text(item -> 'ran') c
           WHERE c <> ALL (bookkeeping) AND cur -> c IS DISTINCT FROM item -> 'old' -> c AND ((item -> 'gap') ? c OR cur -> c IS DISTINCT FROM item -> 'new' -> c);
          IF cols IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I x SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.%I, $2)) FROM jsonb_populate_record(NULL::public.%I, $1) k WHERE %s', t, cols, cols, t, t, pred)
              USING item -> 'k', item -> 'old';
          END IF;
          result := CASE WHEN stale THEN 'left_changed' WHEN standing THEN 'restored' ELSE 'undone' END;
        END IF;
      EXCEPTION
        WHEN OTHERS THEN
          result := 'error';
      END;
    END IF;
    IF result = 'error' THEN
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

-- Runs with something still to put back that have ended, or are older than a session lasts (45 minutes), and whose next try is due. Each call also clears the
-- copies that were kept for a person 30 days ago.
CREATE FUNCTION verify_restore_due() RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.verify_changes SET old_row = NULL, new_row = NULL
   WHERE (old_row IS NOT NULL OR new_row IS NOT NULL) AND settled_at < now() - interval '30 days';
  RETURN QUERY
    SELECT DISTINCT v.run_id FROM public.verify_changes v
      LEFT JOIN public.agent_runs a ON a.id = v.run_id AND a.account_id = v.account_id
     WHERE v.settled_at IS NULL AND (v.retry_after IS NULL OR v.retry_after <= now())
       AND (a.id IS NULL OR a.status NOT IN ('pending', 'running') OR a.created_at < now() - interval '45 minutes')
     LIMIT 20;
END;
$$;

-- ---- what verify_keeper may touch ----------------------------------------------------------------------------------------------------------------------

GRANT USAGE ON SCHEMA public TO verify_keeper;
GRANT SELECT (id, account_id, role, status, created_at, work_item_id) ON agent_runs TO verify_keeper;
-- The one other table looked into for something hanging off a created item: a person's approval of it (verify_looked_at_tables()).
GRANT SELECT (account_id, work_item_id) ON work_item_approvals TO verify_keeper;

DO $$
DECLARE
  t text;
BEGIN
  -- The recorded tables: read and write, one account at a time (the one verify_restore names; the policies are in the last block).
  FOREACH t IN ARRAY public.verify_recorded_tables() LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO verify_keeper', t);
  END LOOP;
END
$$;

-- ---- ownership and execute -----------------------------------------------------------------------------------------------------------------------------

GRANT CREATE ON SCHEMA public TO verify_keeper;
ALTER FUNCTION verify_change_guard() OWNER TO verify_keeper;
ALTER FUNCTION verify_restore(uuid) OWNER TO verify_keeper;
ALTER FUNCTION verify_restore_due() OWNER TO verify_keeper;
REVOKE CREATE ON SCHEMA public FROM verify_keeper;

REVOKE ALL ON FUNCTION verify_recorded_tables(), verify_passed_tables(), verify_looked_at_tables(), verify_attach_guard(text), verify_audit_stamp(), verify_event_stamp() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION verify_recorded_tables(), verify_looked_at_tables() TO verify_keeper;
-- The migrator keeps EXECUTE on the trigger function, to attach the guard here and in later migrations. It is granted after the transfer: a grant to the owner
-- itself would have moved with the ownership.
DO $$
DECLARE
  me text := current_user;
BEGIN
  SET LOCAL ROLE verify_keeper;
  REVOKE ALL ON FUNCTION verify_change_guard(), verify_restore(uuid), verify_restore_due() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION verify_restore(uuid), verify_restore_due() TO platform_ops;
  EXECUTE format('GRANT EXECUTE ON FUNCTION verify_change_guard() TO %I', me);
  RESET ROLE;
END
$$;

-- ---- account purge -------------------------------------------------------------------------------------------------------------------------------------

-- account_purge (1185): verify_changes has an account_id column, so the purge empties it. account_purge_tables() is 1242's list restated whole with that one
-- name added first; 1185's grant loop already ran, so the grants and row policies are added here in its shape.
CREATE OR REPLACE FUNCTION account_purge_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['verify_changes',
    'aap_provisioner_tokens', 'account_features', 'account_wallpaper_attempts', 'account_wallpapers', 'account_interview_settings', 'account_notices', 'account_runner_concurrency', 'account_surfaces',
    'action_approvals', 'aap_instances', 'action_rules', 'agent_run_idempotency_keys', 'api_tokens', 'app_audit', 'app_backends', 'app_blob_refs',
    'app_bridge_calls', 'app_relay_calls', 'app_install_secrets', 'app_submissions', 'app_listings', 'publisher_terms_acceptances', 'app_installs', 'app_model_limits', 'app_versions', 'approval_envelopes', 'apps', 'ask_routes', 'assistant_conversation_holds',
    'assistant_conversations', 'assistant_link_codes', 'attestations', 'billing_tax_notice_episodes', 'board_listings', 'board_repo_settings', 'branch_cleanups',
    'build_concurrency_settings', 'capacity_queue', 'claims', 'context_budget_overrides', 'context_rules', 'decision_ask_settings', 'decision_settings',
    'discovery_analyses', 'discovery_runs', 'discovery_settings', 'discussion_comments', 'discussion_counters', 'discussion_revisions', 'domain_events',
    'engine_agent_usage', 'engine_agents', 'engine_asks', 'engine_bridge_repos', 'engine_bridge_settings', 'engine_commands', 'engine_decision_answers',
    'engine_decisions', 'engine_events', 'engine_gate_receipts', 'engine_lanes', 'engine_notify_prefs', 'engine_operate_queue', 'engine_plan_chunks',
    'engine_plan_snapshots', 'engine_repo_controls', 'engine_repo_quota', 'engine_runner_bridges', 'engine_session_gaps', 'engine_session_leases',
    'engine_sessions', 'engine_update_auto_apply', 'engine_updates', 'engine_watch_leases', 'env_builds', 'env_secret_access', 'env_secret_refs', 'env_versions', 'envelope_margin_settings',
    'envelope_pause_asks', 'envelope_run_charges', 'follow_up_settings', 'head_refreshes', 'idempotency_keys', 'installation_pending_claims', 'interview_turns',
    'interview_session_holds', 'interview_sessions', 'invitations', 'machine_commands', 'twin_create_requests', 'machine_jobs', 'machine_login_requests', 'machine_orphan_snapshots',
    'machine_park_jobs', 'machine_snapshots', 'machine_usage_daily', 'managed_servers', 'machine_provider_credentials', 'memory_entry_local_deletes', 'memory_sync_notices', 'memory_entry_evidence',
    'memory_entry_opens', 'memory_entries', 'merge_conflict_rounds', 'merge_queue_entries', 'model_connections', 'notify_deliveries', 'onboarding_previews',
    'onboarding_tracks', 'parked_work_items', 'partner_escalations', 'plan_notice_acks', 'plan_writeback_merges', 'plan_writeback_receipts',
    'plan_writeback_settings', 'plan_writebacks', 'plane_merge_orders', 'plane_parity_checks', 'plane_push_attempts', 'plane_pushes', 'platform_invariant_alerts', 'platform_ref_pushes', 'pr_slot_reconciles', 'project_drafts', 'project_placements', 'project_seeded_rows', 'project_setups',
    'proposal_claims', 'proposal_evidence', 'proposal_intake_events', 'proposals', 'plan_tasks', 'plan_milestones', 'plan_imports', 'repo_context_maps',
    'repo_context_settings', 'repo_github_identity', 'repo_instruction_files', 'repo_local_review_optins', 'repo_merge_leases', 'repo_pairing',
    'repo_runner_sandbox_allowances', 'reversal_compensations', 'receipt_reviews', 'decision_receipts', 'role_settings', 'run_action_requests', 'run_checks', 'run_context_figure',
    'run_context_inputs', 'run_context_item_sources', 'run_context_ledger', 'run_events', 'run_handoffs', 'run_limits', 'run_log_readers', 'run_receipt_counts',
    'runner_capabilities', 'runner_capacity', 'runner_claim_stamps', 'runner_device_attempts', 'runner_device_codes', 'runner_facts', 'runner_git_first_clones',
    'runner_git_full_clones', 'runner_git_upload_pack_bytes', 'runner_link_facts', 'runner_plan_asks', 'decision_asks', 'runner_plan_consents',
    'runner_provisioning_tokens', 'runner_registration_codes', 'runner_request_nonces', 'runner_run_usage', 'runner_sandbox_reports', 'runner_sandbox_status',
    'runner_sandboxes', 'runner_settings', 'sandbox_commands', 'sandbox_inventory', 'sandbox_reaps', 'setup_requests', 'site_versions',
    'sitekit_checkout_sessions', 'sitekit_entitlements', 'sitekit_previews', 'spec_corrections', 'spend_reservations', 'start_gate',
    'state_carry_chunks', 'state_carries', 'machine_cleanups', 'stream_leases', 'sync_passes', 'sites',
    'twin_issue_imports', 'twin_parity_checks', 'twin_leak_findings', 'twin_two_repo_checks', 'repo_twins', 'vercel_connections', 'vercel_oauth_states', 'verify_deploy_orders', 'verify_person_answers', 'verify_rows',
    'verify_batches', 'verify_settings', 'webhook_deliveries', 'webhook_endpoints', 'work_item_approvals', 'work_item_corrections',
    'work_item_criteria_verifications', 'work_item_deps', 'work_item_driver_event_details', 'work_item_driver_events', 'work_item_follow_ups',
    'work_item_supersedes', 'work_item_transitions', 'agent_runs', 'runners', 'work_items', 'discussions', 'repos', 'installations', 'spec_versions',
    'account_members'
] $$;

GRANT SELECT (account_id) ON verify_changes TO account_purger;
GRANT DELETE ON verify_changes TO account_purger;
CREATE POLICY account_purge_select ON verify_changes FOR SELECT TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);
CREATE POLICY account_purge_delete ON verify_changes FOR DELETE TO account_purger
  USING (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);

-- ---- locks: everything that locks an existing table, together and last ---------------------------------------------------------------------------------------

-- One fixed order. First the tables that only get triggers (writes wait, reads go on), the busiest last; then those that also get a policy (reads wait too).
DO $$
DECLARE
  busy     constant text[] := ARRAY['audit_log', 'domain_events', 'users', 'accounts', 'runners', 'run_events'];
  policied constant text[] := ARRAY['account_notices', 'account_wallpapers', 'context_rules', 'discussion_comments', 'discussion_revisions', 'discussions',
                                    'work_item_corrections', 'work_item_transitions', 'work_item_approvals', 'work_items', 'agent_runs'];
  own      constant text := $q$account_id = NULLIF(current_setting('app.verify_restore_account', true), '')::uuid$q$;
  t text;
BEGIN
  FOR t IN
    SELECT c.relname FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY COALESCE(array_position(policied, c.relname::text), 0), COALESCE(array_position(busy, c.relname::text), 0), c.relname
  LOOP
    -- The policy first: it takes the stronger lock, so no lock is ever upgraded.
    IF t = ANY (public.verify_recorded_tables()) AND (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN
      EXECUTE format('CREATE POLICY verify_keeper_all ON public.%I FOR ALL TO verify_keeper USING (%s) WITH CHECK (%s)', t, own, own);
    ELSIF t = 'work_item_approvals' THEN
      EXECUTE format('CREATE POLICY verify_keeper_select ON public.work_item_approvals FOR SELECT TO verify_keeper USING (%s)', own);
    ELSIF t = 'agent_runs' THEN
      CREATE POLICY verify_keeper_select ON public.agent_runs FOR SELECT TO verify_keeper USING (true);
    END IF;
    PERFORM public.verify_attach_guard(t);
    IF t = 'accounts' THEN
      ALTER TABLE public.verify_changes ADD CONSTRAINT verify_changes_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts (id) ON DELETE CASCADE;
    ELSIF t = 'audit_log' THEN
      CREATE OR REPLACE TRIGGER zz_verify_audit_stamp BEFORE INSERT ON public.audit_log
        FOR EACH ROW WHEN (current_setting('app.verify_run_id', true) <> '') EXECUTE FUNCTION public.verify_audit_stamp();
    ELSIF t = 'domain_events' THEN
      CREATE OR REPLACE TRIGGER zz_verify_event_stamp BEFORE INSERT ON public.domain_events
        FOR EACH ROW WHEN (current_setting('app.verify_run_id', true) <> '') EXECUTE FUNCTION public.verify_event_stamp();
    END IF;
  END LOOP;
END
$$;
