-- D#893 Engine Console: the twelfth product surface key, `engine_assistant` (the Console's model chat; off in production, on in staging and dev).
--
-- 1157 checks surface_key against a frozen list of eleven keys, on both tables, so a twelfth key needs the list widened. This drops and re-adds the same two
-- constraints (same names) with `engine_assistant` added at the end, the order of SURFACE_KEYS in packages/features/src/surfaces.ts. Nothing else changes: no column,
-- grant, policy or function. Every existing row holds one of the old eleven keys, so re-adding the wider check validates cleanly.
--
-- Numbered 1161 by the Team Lead; re-check against main right before merging (1160 is in flight and lands first).
-- Rollback: delete any `engine_assistant` rows, then re-add the two constraints with the eleven-key list of 1157.

ALTER TABLE surface_settings DROP CONSTRAINT surface_settings_key_check;
ALTER TABLE surface_settings ADD CONSTRAINT surface_settings_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant'));

ALTER TABLE account_surfaces DROP CONSTRAINT account_surfaces_key_check;
ALTER TABLE account_surfaces ADD CONSTRAINT account_surfaces_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant'));
