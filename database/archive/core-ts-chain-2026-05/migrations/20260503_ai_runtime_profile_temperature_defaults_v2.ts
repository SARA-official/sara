/**
 * Correct first-pass runtime profile seed temperatures.
 *
 * The older user runtime settings already had a knowledge-generation temperature
 * default, but the new normal runtime profiles should not invent visible sampling
 * defaults. Null means "provider/runtime default unless explicitly configured".
 */

export const up = `
UPDATE public.ai_runtime_profile
SET
  temperature = NULL,
  updated_at = NOW(),
  runtime_flags = runtime_flags || jsonb_build_object(
    'temperature_default_corrected', true,
    'temperature_default_corrected_at', NOW(),
    'temperature_default_corrected_reason', 'normal runtime profiles inherit provider default unless explicitly configured'
  )
WHERE is_system = TRUE
  AND profile_key IN (
    'default.fast_chat',
    'version_e.relationship_research',
    'prepared_metadata.agentic_enrichment',
    'knowledge.generation'
  )
  AND temperature IS NOT NULL;

WITH duplicate_system_bindings AS (
  SELECT
    binding.id,
    row_number() OVER (
      PARTITION BY
        binding.tenant_id,
        binding.runtime_key,
        binding.scope_type,
        binding.scope_id,
        binding.profile_id,
        binding.priority,
        binding.condition
      ORDER BY binding.created_at ASC, binding.id ASC
    ) AS duplicate_rank
  FROM public.ai_runtime_profile_binding binding
  JOIN public.ai_runtime_profile profile
    ON profile.id = binding.profile_id
   AND profile.tenant_id = binding.tenant_id
  WHERE binding.is_active = TRUE
    AND binding.scope_type = 'global'
    AND binding.scope_id IS NULL
    AND profile.is_system = TRUE
)
UPDATE public.ai_runtime_profile_binding binding
SET is_active = FALSE,
    updated_at = NOW()
FROM duplicate_system_bindings duplicate
WHERE binding.id = duplicate.id
  AND duplicate.duplicate_rank > 1;
`

export const down = `
-- No-op: do not restore first-pass invented runtime profile temperatures.
`
