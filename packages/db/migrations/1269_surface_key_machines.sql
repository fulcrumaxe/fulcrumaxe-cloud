-- D#6: the fifteenth product surface key, `machines`.
--
-- 1165 left a frozen list of fourteen keys on both tables, so one more key needs the list widened. This drops and re-adds the same two constraints (same
-- names) with `machines` added at the end, the order of SURFACE_KEYS in packages/features/src/surfaces.ts. Nothing else changes: no column, grant, policy
-- or function. Every existing row holds one of the old fourteen keys, so re-adding the wider check validates cleanly.
--
-- Rollback: delete any `machines` rows, then re-add the two constraints with the fourteen-key list of 1165.

ALTER TABLE surface_settings DROP CONSTRAINT surface_settings_key_check;
ALTER TABLE surface_settings ADD CONSTRAINT surface_settings_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant', 'apps', 'app_market', 'machines'));

ALTER TABLE account_surfaces DROP CONSTRAINT account_surfaces_key_check;
ALTER TABLE account_surfaces ADD CONSTRAINT account_surfaces_key_check CHECK (surface_key IN ('engine', 'pipeline', 'assistant', 'memory', 'sitekit', 'partners', 'vercel', 'developer_api', 'hosted_plans', 'compute', 'labs', 'engine_assistant', 'apps', 'app_market', 'machines'));
