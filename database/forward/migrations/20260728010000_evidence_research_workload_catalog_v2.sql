-- Evidence Research stage workload ownership.
-- Preserve the selected rollout mode while advancing the catalog contract.

UPDATE public.platform_runtime_settings
SET
  value = jsonb_set(value, '{catalog_version}', '"2026-07-28.v2"'::jsonb, true),
  revision = revision + 1,
  updated_at = now()
WHERE key = 'ai.workload_rollout'
  AND value->>'catalog_version' IS DISTINCT FROM '2026-07-28.v2';
