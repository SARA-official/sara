/**
 * Migration: Hat mandate shape defaults (v1)
 *
 * Normalizes compacted mandate payloads so legacy/compacted rows still expose
 * expected container keys for the current hats onboarding UI/model:
 * - mandate.goals: now_90d, year, period_goals
 * - mandate.operating_model: initiatives, workflows, stakeholders
 */

export const up = `
UPDATE hat_meta
SET value_json = '{}'::jsonb
WHERE key IN ('mandate.goals', 'mandate.operating_model')
  AND jsonb_typeof(value_json) <> 'object';

UPDATE hat_meta
SET value_json = jsonb_set(
  jsonb_set(
    jsonb_set(value_json, '{now_90d}', COALESCE(value_json->'now_90d', '[]'::jsonb), true),
    '{year}',
    COALESCE(value_json->'year', '[]'::jsonb),
    true
  ),
  '{period_goals}',
  COALESCE(value_json->'period_goals', '[]'::jsonb),
  true
)
WHERE key = 'mandate.goals'
  AND jsonb_typeof(value_json) = 'object';

UPDATE hat_meta
SET value_json = jsonb_set(
  jsonb_set(
    jsonb_set(value_json, '{initiatives}', COALESCE(value_json->'initiatives', '[]'::jsonb), true),
    '{workflows}',
    COALESCE(value_json->'workflows', '{}'::jsonb),
    true
  ),
  '{stakeholders}',
  COALESCE(value_json->'stakeholders', '[]'::jsonb),
  true
)
WHERE key = 'mandate.operating_model'
  AND jsonb_typeof(value_json) = 'object';
`

export const down = `
-- no-op: keeping normalized mandate container keys is backward-compatible
`
