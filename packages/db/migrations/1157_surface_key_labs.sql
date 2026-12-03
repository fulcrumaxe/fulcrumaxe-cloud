-- D#893 Visual QA: the eleventh product surface key, `labs` (experiments that are on in staging and dev and off in production).
--
-- 1154 checks surface_key against a frozen list of ten keys, on both tables, so an eleventh key needs the list widened. This drops and re-adds the same two
-- constraints (same names) with `labs` added at the end, the order of SURFACE_KEYS in packages/features/src/surfaces.ts. Nothing else changes: no column, grant,
-- policy or function. Every existing row holds one of the old ten keys, so re-adding the wider check validates cleanly.
--
-- Numbered 1157 by the Team Lead; re-check against main right before merging.
-- Rollback: delete any `labs` rows, then re-add the two constraints with the ten-key list of 1154.

ALTER TABLE surface_settings DROP CONSTRAINT surface_settings_key_check;
ALTER TABLE surface_settings ADD CONSTRAINT surface_settings_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs'));

ALTER TABLE account_surfaces DROP CONSTRAINT account_surfaces_key_check;
ALTER TABLE account_surfaces ADD CONSTRAINT account_surfaces_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs'));
