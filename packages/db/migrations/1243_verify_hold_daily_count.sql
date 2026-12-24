-- D#6: a check held because the repository has started as many browser checks as one UTC day allows. One more closed word for verify_rows.hold_reason.
--
-- Expand-only: the list is widened, nothing else changes. The older deployment keeps working while the new one goes live: it writes none of the new word, shows no hold line
-- for a word it does not know, and may clear it. Numbered 1243: merges after 1242.

ALTER TABLE verify_rows DROP CONSTRAINT verify_rows_hold_reason_check;
ALTER TABLE verify_rows ADD CONSTRAINT verify_rows_hold_reason_check CHECK (hold_reason IN ('unconfigured', 'run_over_daily', 'daily_cap', 'daily_count', 'needs_sign_in'));
