-- PI-2b: the interview's turn ledger. It meters the interview's model calls the way the assistant meters its own (0973): a cap on the
-- session, an admission hold for a turn's worst case, and one settle at the real cost. No agent_runs row and no reserve() call are involved.
--
-- interview_sessions gets the money columns the cap check reads. cap_micro_usd is fixed in the database (the default is the interview's $2.00)
-- and no caller can pass or change it; spent_micro_usd and reserved_micro_usd are written by the two functions below and by nothing else:
-- app_user's column grants (1065) never included them, so the existing `spent_usd` stays what it was, a display cache the settle keeps in step.
--
-- interview_session_holds: one row per admitted turn (hold id, account, session, the held worst case, settled_at, released_at). Charge locks the
-- session row, then admits only while spent + reserved + worst case <= cap, so two turns racing at the cap cannot both pass, and it refuses a
-- second turn while one is in flight (turn_in_flight_until, 45 s). Settle takes the hold id and settles that hold at most once: it moves exactly
-- that hold out of `reserved` and books the FULL real cost into `spent` (a real cost above the hold is recorded in full, so `spent` may pass
-- the cap and every later charge is then refused). A second settle, another session's hold, another account's session: refused with
-- interview_hold_refused / insufficient_privilege and nothing changes. A hold still open 20 minutes after it was made (a turn whose process
-- died) is released by the next charge on the same session; no job does it. The TTL must stay above the longest turn plus margin. A late settle
-- of a released hold still books its real cost, once, and releases no reserve (none is left).
-- The account's USD-per-day bound is a later row's: it sums this table (account_id and created_at are here for it).
--
-- interview_turns no longer uses its agent_runs link (nothing wrote it; the column stays, nullable, for a later contract step): a turn is its session, its sequence number, its hold and the
-- tokens it settled with. Whether a turn is open, settled or released is read from its hold, not stored a second time.
--
-- The two functions are owned by interview_session_definer (the 1065 role) and start with interview_assert_person: the caller is a verified member
-- of a live account (account and user come from app.account_id / app.user_id, never an argument), not a runner and not platform_ops. The session
-- must be the caller's own: an unknown, foreign or other-member's session raises insufficient_privilege (the route answers 404, never 403). app_user
-- has no access to the holds table.
--
-- Rollback (expand/contract): drop the two functions, the holds table and the three columns; interview_turns.agent_run_id was only made nullable.

ALTER TABLE interview_sessions
  ADD COLUMN cap_micro_usd      bigint NOT NULL DEFAULT 2000000 CHECK (cap_micro_usd > 0),
  ADD COLUMN spent_micro_usd    bigint NOT NULL DEFAULT 0 CHECK (spent_micro_usd >= 0),
  ADD COLUMN reserved_micro_usd bigint NOT NULL DEFAULT 0 CHECK (reserved_micro_usd >= 0);

CREATE TABLE interview_session_holds (
  hold_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL,
  session_id     uuid NOT NULL,
  held_micro_usd bigint NOT NULL CHECK (held_micro_usd >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  settled_at     timestamptz,
  released_at    timestamptz,
  FOREIGN KEY (account_id, session_id) REFERENCES interview_sessions (account_id, id) ON DELETE CASCADE
);
CREATE INDEX interview_session_holds_open_idx ON interview_session_holds (session_id, created_at) WHERE settled_at IS NULL AND released_at IS NULL;
CREATE INDEX interview_session_holds_account_idx ON interview_session_holds (account_id, created_at);
ALTER TABLE interview_session_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE interview_session_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON interview_session_holds FROM PUBLIC;

-- Expand only: agent_run_id stays (now nullable, never written, unused; a later contract step drops it). A turn the ledger writes always carries a hold:
-- the CHECK is NOT VALID, so it binds every new row and skips rows that predate it (there are none).
ALTER TABLE interview_turns
  ALTER COLUMN agent_run_id DROP NOT NULL,
  ADD COLUMN hold_id uuid UNIQUE REFERENCES interview_session_holds (hold_id) ON DELETE CASCADE,
  ADD COLUMN input_tokens integer CHECK (input_tokens >= 0),
  ADD COLUMN output_tokens integer CHECK (output_tokens >= 0),
  ADD CONSTRAINT interview_turns_hold_required CHECK (hold_id IS NOT NULL) NOT VALID;

-- The definer's own narrow rights, bound to the session's account.
GRANT SELECT, INSERT (account_id, session_id, held_micro_usd), UPDATE (settled_at, released_at) ON interview_session_holds TO interview_session_definer;
GRANT SELECT, INSERT (account_id, session_id, seq, hold_id), UPDATE (input_tokens, output_tokens) ON interview_turns TO interview_session_definer;
CREATE POLICY interview_definer_all ON interview_session_holds FOR ALL TO interview_session_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY interview_definer_all ON interview_turns FOR ALL TO interview_session_definer
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid) WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'interview_session_definer'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on interview_session_definer; cannot ALTER FUNCTION ... OWNER TO interview_session_definer';
    END IF;
    GRANT interview_session_definer TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO interview_session_definer;

-- Charge: hold a turn's worst case. Answers (hold, NULL) when admitted, or (NULL, reason) with reason 'not_active' (finished, abandoned or
-- capped session), 'in_flight' (a turn is already running) or 'cap' (the worst case does not fit under the cap). Admission also counts the turn.
CREATE FUNCTION interview_turn_charge(p_session_id uuid, p_worst_micro_usd bigint)
RETURNS TABLE (out_hold uuid, out_refused text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid;
  usr  uuid;
  r    public.interview_sessions%ROWTYPE;
  v_dead bigint;
  v_seq  integer;
  v_hold uuid;
  c_hold_ttl  constant interval := interval '20 minutes';
  c_in_flight constant interval := interval '45 seconds';
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_turn_charge') p;
  IF p_session_id IS NULL OR p_worst_micro_usd IS NULL OR p_worst_micro_usd < 0 THEN
    RAISE EXCEPTION 'interview_turn_charge: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO r FROM public.interview_sessions s WHERE s.id = p_session_id AND s.account_id = acct AND s.created_by = usr FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'interview_turn_charge: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.status <> 'active' THEN
    RETURN QUERY SELECT NULL::uuid, 'not_active'::text;
    RETURN;
  END IF;
  -- Dead holds (open after c_hold_ttl) are released here, on the next charge for this session.
  WITH dead AS (
    UPDATE public.interview_session_holds h SET released_at = now()
     WHERE h.session_id = p_session_id AND h.account_id = acct AND h.settled_at IS NULL AND h.released_at IS NULL AND h.created_at < now() - c_hold_ttl
    RETURNING h.held_micro_usd
  )
  SELECT COALESCE(sum(d.held_micro_usd), 0) INTO v_dead FROM dead d;
  IF v_dead > 0 THEN
    UPDATE public.interview_sessions s SET reserved_micro_usd = s.reserved_micro_usd - v_dead WHERE s.id = p_session_id AND s.account_id = acct;
  END IF;
  IF r.turn_in_flight_until IS NOT NULL AND r.turn_in_flight_until > now() THEN
    RETURN QUERY SELECT NULL::uuid, 'in_flight'::text;
    RETURN;
  END IF;
  UPDATE public.interview_sessions s
     SET reserved_micro_usd = s.reserved_micro_usd + p_worst_micro_usd, turn_count = s.turn_count + 1, turn_in_flight_until = now() + c_in_flight
   WHERE s.id = p_session_id AND s.account_id = acct AND s.spent_micro_usd + s.reserved_micro_usd + p_worst_micro_usd <= s.cap_micro_usd
  RETURNING s.turn_count INTO v_seq;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, 'cap'::text;
    RETURN;
  END IF;
  INSERT INTO public.interview_session_holds (account_id, session_id, held_micro_usd) VALUES (acct, p_session_id, p_worst_micro_usd)
  RETURNING public.interview_session_holds.hold_id INTO v_hold;
  INSERT INTO public.interview_turns (account_id, session_id, seq, hold_id) VALUES (acct, p_session_id, v_seq, v_hold);
  RETURN QUERY SELECT v_hold, NULL::text;
END
$$;

-- Settle: settle ONE hold, once, at the real cost (NULL = the held amount, for a turn that reported no usage). Exactly that hold leaves
-- `reserved`; the full real cost is added to `spent`. A hold that is unknown, another session's or already settled raises interview_hold_refused
-- and changes nothing. Works on a session that has since finished or been abandoned. Returns the new spent total.
CREATE FUNCTION interview_turn_settle(p_session_id uuid, p_hold_id uuid, p_actual_micro_usd bigint, p_input_tokens integer, p_output_tokens integer)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  acct uuid;
  usr  uuid;
  v_id uuid;
  v_held bigint;
  v_released timestamptz;
  v_spent bigint;
BEGIN
  SELECT p.account_id, p.user_id INTO acct, usr FROM public.interview_assert_person('interview_turn_settle') p;
  IF p_session_id IS NULL OR p_hold_id IS NULL OR p_actual_micro_usd < 0 OR p_input_tokens < 0 OR p_output_tokens < 0 THEN
    RAISE EXCEPTION 'interview_turn_settle: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.id INTO v_id FROM public.interview_sessions s WHERE s.id = p_session_id AND s.account_id = acct AND s.created_by = usr FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'interview_turn_settle: refused' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.interview_session_holds h SET settled_at = now()
   WHERE h.hold_id = p_hold_id AND h.session_id = p_session_id AND h.account_id = acct AND h.settled_at IS NULL
  RETURNING h.held_micro_usd, h.released_at INTO v_held, v_released;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'interview_hold_refused';
  END IF;
  UPDATE public.interview_turns t SET input_tokens = p_input_tokens, output_tokens = p_output_tokens WHERE t.hold_id = p_hold_id AND t.account_id = acct;
  UPDATE public.interview_sessions s
     SET reserved_micro_usd = s.reserved_micro_usd - CASE WHEN v_released IS NULL THEN v_held ELSE 0 END,
         spent_micro_usd = s.spent_micro_usd + COALESCE(p_actual_micro_usd, v_held),
         spent_usd = (s.spent_micro_usd + COALESCE(p_actual_micro_usd, v_held))::numeric / 1000000,
         -- The in-flight mark clears only when no other hold is still open, so a late settle never frees a newer turn.
         turn_in_flight_until = CASE WHEN EXISTS (
           SELECT 1 FROM public.interview_session_holds o WHERE o.session_id = p_session_id AND o.account_id = acct AND o.settled_at IS NULL AND o.released_at IS NULL
         ) THEN s.turn_in_flight_until ELSE NULL END
   WHERE s.id = p_session_id AND s.account_id = acct
  RETURNING s.spent_micro_usd INTO v_spent;
  RETURN v_spent;
END
$$;

REVOKE ALL ON FUNCTION interview_turn_charge(uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION interview_turn_settle(uuid, uuid, bigint, integer, integer) FROM PUBLIC;
ALTER FUNCTION interview_turn_charge(uuid, bigint) OWNER TO interview_session_definer;
ALTER FUNCTION interview_turn_settle(uuid, uuid, bigint, integer, integer) OWNER TO interview_session_definer;
GRANT EXECUTE ON FUNCTION interview_turn_charge(uuid, bigint) TO app_user;
GRANT EXECUTE ON FUNCTION interview_turn_settle(uuid, uuid, bigint, integer, integer) TO app_user;

REVOKE CREATE ON SCHEMA public FROM interview_session_definer;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE interview_session_definer FROM CURRENT_USER;
  END IF;
END
$$;
