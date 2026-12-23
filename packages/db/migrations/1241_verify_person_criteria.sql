-- D#749: the post-merge check leaves some acceptance criteria to a person, and says how many.
--
-- A criterion is checked in the browser, left to the code checks, or left to a person (core's verify/criteria.ts). The third group had nowhere to be kept, so a row that
-- passed on the rest read as if everything had been checked.
--
-- One nullable list beside checks_only: the numbers (1-based, as in the Spec) of the criteria left to a person. Written once, when the row opens; app_user has INSERT on it and
-- no UPDATE grant. NULL means not recorded (a row opened before this), which is different from an empty list (none).
ALTER TABLE verify_rows ADD COLUMN person_criteria jsonb
  CONSTRAINT verify_rows_person_criteria_check CHECK (person_criteria IS NULL OR (jsonb_typeof(person_criteria) = 'array' AND jsonb_array_length(person_criteria) <= 30 AND octet_length(person_criteria::text) <= 512));
-- How many criteria lay past the ones the check reads (the first 30): nothing checks them, so they count as left for a person.
ALTER TABLE verify_rows ADD COLUMN unread_criteria integer
  CONSTRAINT verify_rows_unread_criteria_check CHECK (unread_criteria IS NULL OR unread_criteria BETWEEN 0 AND 999);
GRANT INSERT (person_criteria, unread_criteria) ON verify_rows TO app_user;

-- A row that records its person list is never `verified` on standing journeys alone. The code refuses that itself; this holds it while an older worker, which does not, may still
-- finish a row a newer one opened: that write is refused and the older sweep ends the row `unverified` (`run_failed`, "result not saved"), so its answer is lost. This can only
-- happen while a sweep of the old deployment is still running.
ALTER TABLE verify_rows ADD CONSTRAINT verify_rows_verified_needs_criterion_check
  CHECK (status <> 'verified' OR person_criteria IS NULL OR jsonb_path_exists(journeys, '$[*].id ? (@ like_regex "^(f_)?c[0-9]+$")'));
