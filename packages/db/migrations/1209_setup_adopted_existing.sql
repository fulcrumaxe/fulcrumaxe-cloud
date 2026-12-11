-- Bug 7 (re-place over an existing engine install): "Keep the existing engine" finishes a setup without an install job and adopts the engine already in the repository.
--
-- project_setups gains `adopted_existing`: true on a setup a person finished by keeping the engine that was already there (phase done, state ok, no install pull request). It is false for every other setup, including every
-- setup that exists now. The track reads it to say "Kept the existing engine" in place of a pull request link. app_user may set it (1150's column-scoped writes): the adopt route sets it in the same transaction as the phase move
-- and the `project.engine_adopted` audit row (1210).
--
-- Numbered 1209 by the Team Lead. Re-check against main right before merging and renumber to stay above its highest.
-- Rollback: ALTER TABLE project_setups DROP COLUMN adopted_existing.

ALTER TABLE project_setups ADD COLUMN adopted_existing boolean NOT NULL DEFAULT false;
GRANT UPDATE (adopted_existing) ON project_setups TO app_user;
