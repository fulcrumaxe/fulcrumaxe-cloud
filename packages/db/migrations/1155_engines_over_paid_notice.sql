-- FU-452 (D#893): tell an account's owners and admins in the Inbox when the engines running exceed the engines the subscription pays for.
--
-- The billing sync records the first time a paid engine quantity falls below the engines live (accounts.engine_quantity_below_live_at goes from NULL to set) and writes
-- an audit row. Nobody was told. This adds the notice, through 1062's notice table and poster, with one narrow door for the sync:
--
--   billing_engines_over_paid_notice_post(p_account)  -> how many recipients (0 when the account is gone or not active).
--     SECURITY DEFINER, owned by onboarding_ops (1037's role, the one that already owns account_notice_post and holds the INSERT on account_notices), search_path pinned.
--     EXECUTE for platform_ops alone (the billing sync's role); PUBLIC and app_user have none, so no session can post it. It takes the account as an argument because the sync
--     carries no account in its session (1062's poster reads app.account_id). It sets that setting for this transaction, calls account_notice_post and puts the old value back,
--     so the sync's own transaction sees no change. The kind is fixed here ('billing.engines_over_paid', no ref, no counts, no text): the caller cannot name another kind.
--     The recipients are 1062's: the account's owners and admins, each reading only their own row (members never see it).
--
-- Once per episode: the caller (subscriptionSync.ts) posts on the NULL to set transition of engine_quantity_below_live_at only, under the account row lock, so a replayed
-- or repeated sync of the same shortfall posts nothing, and a shortfall that clears and returns posts again. The notice table keeps no read state, so the function itself cannot
-- tell "an unread one exists" from "an old one was read"; the transition is the guard, and the function adds no grant on the table or on accounts to try to repeat it.
--
-- Depends on 1062 (account_notices, account_notice_post) and 1037 (the role), so it is held back with them. Numbered 1155 by the Team Lead.
-- Rollback: DROP FUNCTION billing_engines_over_paid_notice_post(uuid).

DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid = 'onboarding_ops'::regrole AND m.member = current_user::regrole AND m.admin_option
    ) THEN
      RAISE EXCEPTION 'current_user has no ADMIN option on onboarding_ops; cannot ALTER FUNCTION ... OWNER TO onboarding_ops';
    END IF;
    GRANT onboarding_ops TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO onboarding_ops;

CREATE FUNCTION billing_engines_over_paid_notice_post(p_account uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  prev text := current_setting('app.account_id', true);
  n    integer;
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'billing_engines_over_paid_notice_post: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A deleted or inactive account has nobody to tell, and a refusal here would fail the webhook that called it.
  IF NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = p_account AND a.deleted_at IS NULL) OR NOT public.account_is_active(p_account) THEN
    RETURN 0;
  END IF;
  PERFORM pg_catalog.set_config('app.account_id', p_account::text, true);
  n := public.account_notice_post('billing.engines_over_paid', NULL);
  PERFORM pg_catalog.set_config('app.account_id', COALESCE(prev, ''), true);
  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION billing_engines_over_paid_notice_post(uuid) FROM PUBLIC;
ALTER FUNCTION billing_engines_over_paid_notice_post(uuid) OWNER TO onboarding_ops;
GRANT EXECUTE ON FUNCTION billing_engines_over_paid_notice_post(uuid) TO platform_ops;

REVOKE CREATE ON SCHEMA public FROM onboarding_ops;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    REVOKE onboarding_ops FROM CURRENT_USER;
  END IF;
END
$$;
