-- D#6 (M4). Three more operator cases, for an account that is to be deleted: `left_open` (a checkout of it could not be closed and may still be paid), `paid_leaving` (a licence was paid for, and the
-- licence goes with the account) and `paid_earlier` (the same, but paid while an earlier request was pending, so it may have been used since: to look at, not to refund). All close by themselves when
-- the deletion is cancelled, so the server role may delete them; they name only ids and are kept past a purge.
-- Expand-only: one CHECK widened, one delete policy widened. Rollback: delete the rows with these reasons, then restate the CHECK and the policy.

ALTER TABLE machine_payment_problems
  DROP CONSTRAINT machine_payment_problems_reason_check,
  ADD CONSTRAINT machine_payment_problems_reason_check
    CHECK (reason IN ('reversed', 'account_closed', 'unreadable', 'unknown_session', 'key_refused', 'closed', 'read_after_all', 'given_up', 'left_open', 'paid_leaving', 'paid_earlier'));

DROP POLICY platform_ops_delete_closed_only ON machine_payment_problems;
CREATE POLICY platform_ops_delete_closed_only ON machine_payment_problems AS RESTRICTIVE FOR DELETE TO platform_ops
  USING (reason IN ('unreadable', 'key_refused', 'closed', 'read_after_all', 'given_up', 'left_open', 'paid_leaving', 'paid_earlier'));
