-- Complete per-credential API lists belong to the existing append-only observation history.
-- A separate catalog capability represents an empty list and failed refresh without fake models
-- or overwriting context/thinking facts. Existing RLS, grants and ownership stay unchanged.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.model_capability_observation
  DROP CONSTRAINT model_capability_observation_capability_check,
  DROP CONSTRAINT model_capability_observation_value;
ALTER TABLE public.model_capability_observation
  ADD CONSTRAINT model_capability_observation_capability_check
    CHECK (capability IN ('sees_images', 'tools', 'context_window', 'thinking', 'catalog')),
  ADD CONSTRAINT model_capability_observation_value CHECK (
    CASE WHEN capability = 'catalog' THEN (
      source = 'api' AND observed_at IS NOT NULL AND jsonb_typeof(value_json) = 'object'
      AND value_json->>'version' = '1'
      AND value_json->>'status' IN ('ready', 'unavailable')
      AND jsonb_typeof(value_json->'models') = 'array'
      AND value_json->>'credential_id' = model) IS TRUE
    ELSE value_json = '"unknown"'::jsonb OR CASE
      WHEN capability = 'context_window' AND jsonb_typeof(value_json) = 'number'
        THEN (value_json #>> '{}')::numeric > 0
          AND trunc((value_json #>> '{}')::numeric) = (value_json #>> '{}')::numeric
      WHEN capability <> 'context_window' THEN jsonb_typeof(value_json) = 'boolean'
      ELSE false END END);
