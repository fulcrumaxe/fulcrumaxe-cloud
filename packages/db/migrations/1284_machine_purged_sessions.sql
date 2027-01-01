-- D#6 (M4). A bank payment can arrive after its account was purged, and the purge takes the checkout row with it.
--   machine_purged_sessions   one row per checkout session that had not ended when its account was purged: the session id and the account id, nothing else of the account. The payment event and the regular
--                             check find it, tell the operator of a payment, and delete it once the session is over. It names no account row and survives every purge.
--   machine_payment_problems  also takes a payment for a licence price whose account and session are not known: no account id, but amount and currency.
--                             And `key_refused` (one row for the whole app) and `closed` (a case the operator was told of that has closed by itself, until they are told that too). The server role may
--                             delete only rows that close by themselves. `read_after_all` tells of a resolved case whose session turned out paid or being paid.
-- Expand-only: one new table, one trigger on machine_checkouts, one column made optional, three added, one CHECK widened, a second trigger that keeps a case about money one. Rollback: drop both triggers, their functions, `refused_since` and the table, delete the `unknown_session`
-- rows, then restate the CHECK, set account_id NOT NULL again and drop the two columns.

CREATE TABLE machine_purged_sessions (
  session_id        text PRIMARY KEY,
  account_id        uuid NOT NULL,
  purged_at         timestamptz NOT NULL DEFAULT now(),
  checked_at        timestamptz NULL,
  unreadable_since  timestamptz NULL,
  refused_since     timestamptz NULL
);

-- A refused key and a failing read are counted apart: one of either kind never raises the other's case early.
ALTER TABLE machine_checkouts ADD COLUMN refused_since timestamptz NULL;
GRANT UPDATE (refused_since) ON machine_checkouts TO platform_ops;

ALTER TABLE machine_purged_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_purged_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_ops_full_access ON machine_purged_sessions TO platform_ops USING (true) WITH CHECK (true);
REVOKE ALL ON machine_purged_sessions FROM PUBLIC;
GRANT SELECT, DELETE, UPDATE (checked_at, unreadable_since, refused_since) ON machine_purged_sessions TO platform_ops;

-- The purge runs as account_purger, and so does this trigger: it may only add, and only for the account being purged.
GRANT INSERT (session_id, account_id) ON machine_purged_sessions TO account_purger;
CREATE POLICY account_purge_insert ON machine_purged_sessions FOR INSERT TO account_purger
  WITH CHECK (account_id = NULLIF(current_setting('app.purge_account_id', true), '')::uuid);

CREATE FUNCTION machine_checkout_keep_open() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.licence_id IS NULL AND OLD.ended_as IS NULL THEN
    INSERT INTO public.machine_purged_sessions (session_id, account_id) VALUES (OLD.session_id, OLD.account_id);
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER machine_checkout_keep_open BEFORE DELETE ON machine_checkouts FOR EACH ROW EXECUTE FUNCTION machine_checkout_keep_open();

SELECT verify_attach_guard('machine_purged_sessions');

ALTER TABLE machine_payment_problems
  ALTER COLUMN account_id DROP NOT NULL,
  ADD COLUMN amount bigint NULL,
  ADD COLUMN currency text NULL,
  DROP CONSTRAINT machine_payment_problems_reason_check,
  ADD CONSTRAINT machine_payment_problems_reason_check CHECK (reason IN ('reversed', 'account_closed', 'unreadable', 'unknown_session', 'key_refused', 'closed', 'read_after_all', 'given_up'));

-- A case about money never becomes one that may be deleted: without this the delete rule below could be walked around by changing the reason first.
CREATE FUNCTION machine_payment_problem_stays() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.reason IN ('reversed', 'account_closed', 'unknown_session') AND NEW.reason NOT IN ('reversed', 'account_closed', 'unknown_session') THEN
    RAISE EXCEPTION 'machine_payment_problems: a case about money keeps such a reason' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER machine_payment_problem_stays BEFORE UPDATE OF reason ON machine_payment_problems FOR EACH ROW EXECUTE FUNCTION machine_payment_problem_stays();

-- When a resolved case was last told again: the resolution stands, so it does not block, and the next reminder is a day later.
ALTER TABLE machine_payment_problems ADD COLUMN reminded_at timestamptz NULL;
GRANT UPDATE (reminded_at) ON machine_payment_problems TO platform_ops;

-- The server role takes away only what closes by itself. A case about money stays, whatever the server does.
CREATE POLICY platform_ops_delete_closed_only ON machine_payment_problems AS RESTRICTIVE FOR DELETE TO platform_ops USING (reason IN ('unreadable', 'key_refused', 'closed', 'read_after_all', 'given_up'));
