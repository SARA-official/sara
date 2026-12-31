-- Canonical DBB-M09 reference data.
-- Generated and drift-checked by database/baseline/tests/reference-seeds.test.mjs.
-- Fresh-install baseline only: do not execute this component against live/customer data.

-- seed-payload-begin: platform_runtime_settings
CREATE TEMP TABLE sara_reference_seed_platform_runtime_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  revision BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
) ON COMMIT DROP;

INSERT INTO pg_temp.sara_reference_seed_platform_runtime_settings (
  key, value, revision, created_at, updated_at
) VALUES
  ('ai.workload_rollout', '{"catalog_version":"2026-07-18.v1","mode":"shadow"}'::JSONB, 1, '2026-07-18T10:00:00.000Z'::TIMESTAMPTZ, '2026-07-18T10:00:00.000Z'::TIMESTAMPTZ),
  ('chat_upload_limits', '{"defaults":{"maxAggregateBytes":262144000,"maxFileBytes":31457280,"maxFilesPerMessage":50},"maximums":{"maxAggregateBytes":262144000,"maxFileBytes":31457280,"maxFilesPerMessage":50}}'::JSONB, 1, '2026-07-18T10:00:00.000Z'::TIMESTAMPTZ, '2026-07-18T10:00:00.000Z'::TIMESTAMPTZ);
-- seed-payload-end: platform_runtime_settings

INSERT INTO public.platform_runtime_settings (
  key, value, revision, created_by, updated_by, created_at, updated_at
)
SELECT key, value, revision, NULL, NULL, created_at, updated_at
FROM pg_temp.sara_reference_seed_platform_runtime_settings
ORDER BY key
ON CONFLICT (key) DO NOTHING;

DO $sara_verify_platform_runtime_settings$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_platform_runtime_settings AS expected
  LEFT JOIN public.platform_runtime_settings AS actual USING (key)
  WHERE actual.key IS NULL
    OR ROW(
      actual.value,
      actual.revision,
      actual.created_by,
      actual.updated_by,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      expected.value,
      expected.revision,
      NULL::UUID,
      NULL::UUID,
      expected.created_at,
      expected.updated_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for platform_runtime_settings: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_platform_runtime_settings$;

-- seed-payload-begin: ai_pricing_version
CREATE TEMP TABLE sara_reference_seed_ai_pricing_version (
  scope TEXT NOT NULL,
  tenant_id UUID,
  resolved_provider TEXT NOT NULL,
  credential_alias UUID,
  exact_model TEXT NOT NULL,
  protocol TEXT NOT NULL,
  sku TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL,
  rate_micros BIGINT NOT NULL,
  unit_quantity BIGINT NOT NULL,
  effective_from TIMESTAMPTZ NOT NULL,
  effective_until TIMESTAMPTZ NOT NULL,
  source_kind TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (
    scope, resolved_provider, exact_model, protocol, sku, unit, currency,
    effective_from, effective_until
  )
) ON COMMIT DROP;

INSERT INTO pg_temp.sara_reference_seed_ai_pricing_version (scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at)
VALUES
  ('platform', NULL, 'anthropic', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'cohere', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-chat', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 2800, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-chat', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 140000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-chat', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-chat', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-reasoner', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 2800, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-reasoner', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 140000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-reasoner', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-reasoner', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 2800, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 2800, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 140000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 140000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 280000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 280000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 280000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 3625, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 3625, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 435000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 435000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 870000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 870000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 870000, 1000000, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-v4', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 870000, 1000000, '2026-07-24T15:59:00.000Z'::TIMESTAMPTZ, '2026-08-24T15:59:00.000Z'::TIMESTAMPTZ, 'provider_public', 'deepseek-pricing-2026-07-22-post-alias-v4', 'set-m12-migration', '2026-07-22T19:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'deepseek', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'groq', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'jina', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'openai', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'openrouter', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ),
  ('platform', NULL, 'zhipu', NULL, 'provider-control-plane', 'provider_control_plane', 'request_count', 'request', 'USD', 0, 1, '2026-07-22T00:00:00.000Z'::TIMESTAMPTZ, '9999-12-31T23:59:59.000Z'::TIMESTAMPTZ, 'manual', 'sara-provider-control-free-v1', 'set-m12-migration', '2026-07-22T13:00:00.000Z'::TIMESTAMPTZ);
-- seed-payload-end: ai_pricing_version

INSERT INTO public.ai_pricing_version (
  id, scope, tenant_id, resolved_provider, credential_alias, exact_model,
  protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from,
  effective_until, source_kind, source_revision, created_by, created_at
)
SELECT
  extensions.uuid_generate_v5(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
      'getsara.pro/database-baseline/v1/ai_pricing_version/' || expected.scope || '|' || expected.resolved_provider || '|' || expected.exact_model || '|' || expected.protocol || '|' || expected.sku || '|' || expected.unit || '|' || expected.currency || '|' || to_char(expected.effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' || to_char(expected.effective_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ),
  expected.scope,
  expected.tenant_id,
  expected.resolved_provider,
  expected.credential_alias,
  expected.exact_model,
  expected.protocol,
  expected.sku,
  expected.unit,
  expected.currency,
  expected.rate_micros,
  expected.unit_quantity,
  expected.effective_from,
  expected.effective_until,
  expected.source_kind,
  expected.source_revision,
  expected.created_by,
  expected.created_at
FROM pg_temp.sara_reference_seed_ai_pricing_version AS expected
WHERE NOT EXISTS (
  SELECT 1
  FROM public.ai_pricing_version AS actual
  WHERE actual.scope = expected.scope
    AND actual.tenant_id IS NOT DISTINCT FROM expected.tenant_id
    AND actual.resolved_provider = expected.resolved_provider
    AND actual.credential_alias IS NOT DISTINCT FROM expected.credential_alias
    AND actual.exact_model = expected.exact_model
    AND actual.protocol = expected.protocol
    AND actual.sku = expected.sku
    AND actual.unit = expected.unit
    AND actual.currency = expected.currency
    AND actual.effective_from = expected.effective_from
    AND actual.effective_until = expected.effective_until
)
ORDER BY
  expected.scope,
  expected.resolved_provider,
  expected.exact_model,
  expected.protocol,
  expected.sku,
  expected.effective_from;

DO $sara_verify_ai_pricing_version$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_ai_pricing_version AS expected
  LEFT JOIN public.ai_pricing_version AS actual
    ON actual.scope = expected.scope
    AND actual.tenant_id IS NOT DISTINCT FROM expected.tenant_id
    AND actual.resolved_provider = expected.resolved_provider
    AND actual.credential_alias IS NOT DISTINCT FROM expected.credential_alias
    AND actual.exact_model = expected.exact_model
    AND actual.protocol = expected.protocol
    AND actual.sku = expected.sku
    AND actual.unit = expected.unit
    AND actual.currency = expected.currency
    AND actual.effective_from = expected.effective_from
    AND actual.effective_until = expected.effective_until
  WHERE actual.id IS NULL
    OR ROW(
      actual.id,
      actual.rate_micros,
      actual.unit_quantity,
      actual.source_kind,
      actual.source_revision,
      actual.created_by,
      actual.created_at
    ) IS DISTINCT FROM ROW(
      extensions.uuid_generate_v5(
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
          'getsara.pro/database-baseline/v1/ai_pricing_version/' || expected.scope || '|' || expected.resolved_provider || '|' || expected.exact_model || '|' || expected.protocol || '|' || expected.sku || '|' || expected.unit || '|' || expected.currency || '|' || to_char(expected.effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' || to_char(expected.effective_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ),
      expected.rate_micros,
      expected.unit_quantity,
      expected.source_kind,
      expected.source_revision,
      expected.created_by,
      expected.created_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for ai_pricing_version: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_ai_pricing_version$;

-- seed-payload-begin: object_enrichment_recipe
CREATE TEMP TABLE sara_reference_seed_object_enrichment_recipe (

  recipe_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt_layer TEXT NOT NULL,
  object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  default_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  feature_flag TEXT,
  model_profile_key TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

-- provenance-source: apps/core/src/migrations/20260430_unified_object_metadata_ai_enrichment_core_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_enrichment_recipe (
  recipe_key,
  label,
  prompt_layer,
  object_types,
  default_enabled,
  feature_flag,
  model_profile_key,
  version,
  description,
  config
) VALUES
  (
    'deterministic.object_ref_v1',
    'Deterministic object reference registration',
    'deterministic',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    TRUE,
    'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
    NULL,
    1,
    'Registers canonical object refs and cheap metadata without LLM calls.',
    '{"prompt_1_default_exclusions":["task","note","contact","company","initiative","initiative_goal","initiative_deliverable","ai_proposal","agent_todo","calendar_event"]}'::jsonb
  ),
  (
    'light_llm.object_prepare_v1',
    'Light LLM object preparation',
    'light_llm',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    TRUE,
    'PREPARED_OBJECTS_LIGHT_LLM_ENABLED',
    'default',
    1,
    'Enriches high-intent objects with semantic summaries, questions, evidence, and candidates.',
    '{"skip_if_feature_disabled":true}'::jsonb
  ),
  (
    'agentic.deep_object_review_v1',
    'Agentic deep object review',
    'agentic',
    ARRAY['task','note','contact','company','initiative','initiative_goal','initiative_deliverable','ai_proposal','agent_todo','calendar_event','email_message','email_thread','asset']::TEXT[],
    FALSE,
    'PREPARED_OBJECTS_AGENTIC_ENABLED',
    'deep',
    1,
    'Optional expensive review for selected objects only.',
    '{"manual_or_policy_selected_only":true}'::jsonb
  )
ON CONFLICT (recipe_key) DO UPDATE SET
  label = EXCLUDED.label,
  prompt_layer = EXCLUDED.prompt_layer,
  object_types = EXCLUDED.object_types,
  default_enabled = EXCLUDED.default_enabled,
  feature_flag = EXCLUDED.feature_flag,
  model_profile_key = EXCLUDED.model_profile_key,
  version = EXCLUDED.version,
  description = EXCLUDED.description,
  config = EXCLUDED.config,
  is_active = TRUE,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_enrichment_recipe
SET
  created_source_at = COALESCE(created_source_at, '2026-04-30T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-04-30T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260430_unified_object_metadata_ai_enrichment_core_v1.ts'
WHERE recipe_key IN ('agentic.deep_object_review_v1', 'deterministic.object_ref_v1', 'light_llm.object_prepare_v1');
-- seed-payload-end: object_enrichment_recipe

INSERT INTO public.object_enrichment_recipe (id, recipe_key, label, prompt_layer, object_types, default_enabled, feature_flag, model_profile_key, version, description, config, is_active, created_at, updated_at)
SELECT
  extensions.uuid_generate_v5(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
      'getsara.pro/database-baseline/v1/object_enrichment_recipe/' || expected.recipe_key
    ),
  expected.recipe_key,
  expected.label,
  expected.prompt_layer,
  expected.object_types,
  expected.default_enabled,
  expected.feature_flag,
  expected.model_profile_key,
  expected.version,
  expected.description,
  expected.config,
  expected.is_active,
  expected.created_source_at,
  expected.updated_source_at
FROM pg_temp.sara_reference_seed_object_enrichment_recipe AS expected
ORDER BY expected.recipe_key
ON CONFLICT (recipe_key) DO NOTHING;

DO $sara_verify_object_enrichment_recipe$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_object_enrichment_recipe AS expected
  LEFT JOIN public.object_enrichment_recipe AS actual USING (recipe_key)
  WHERE actual.recipe_key IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
      actual.id,
      actual.recipe_key,
      actual.label,
      actual.prompt_layer,
      actual.object_types,
      actual.default_enabled,
      actual.feature_flag,
      actual.model_profile_key,
      actual.version,
      actual.description,
      actual.config,
      actual.is_active,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      extensions.uuid_generate_v5(
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
          'getsara.pro/database-baseline/v1/object_enrichment_recipe/' || expected.recipe_key
        ),
      expected.recipe_key,
      expected.label,
      expected.prompt_layer,
      expected.object_types,
      expected.default_enabled,
      expected.feature_flag,
      expected.model_profile_key,
      expected.version,
      expected.description,
      expected.config,
      expected.is_active,
      expected.created_source_at,
      expected.updated_source_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for object_enrichment_recipe: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_object_enrichment_recipe$;

-- seed-payload-begin: object_field_definition
CREATE TEMP TABLE sara_reference_seed_object_field_definition (

  field_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT,
  value_type TEXT NOT NULL,
  field_group TEXT NOT NULL,
  applies_to_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  applies_to_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  aliases TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  examples JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_core BOOLEAN NOT NULL DEFAULT FALSE,
  is_sensitive BOOLEAN NOT NULL DEFAULT FALSE,
  is_searchable BOOLEAN NOT NULL DEFAULT TRUE,
  is_agent_visible BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

-- provenance-source: apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_field_definition (
  field_key,
  label,
  description,
  value_type,
  field_group,
  applies_to_object_types,
  applies_to_schema_profiles,
  aliases,
  is_core,
  is_sensitive
) VALUES
  ('object.title', 'Title', 'Canonical object title.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['title','name']::TEXT[], TRUE, FALSE),
  ('object.semantic_type', 'Semantic type', 'Classified semantic type.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['type','category']::TEXT[], TRUE, FALSE),
  ('object.language', 'Language', 'Detected or source language.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['lang']::TEXT[], TRUE, FALSE),
  ('object.summary_short', 'Short summary', 'Short prepared object summary.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['summary']::TEXT[], TRUE, FALSE),
  ('document.type', 'Document type', 'Document class such as invoice, form, contract, or receipt.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['document type','doc type']::TEXT[], TRUE, FALSE),
  ('document.subtype', 'Document subtype', 'More specific document subtype.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('document.title', 'Document title', 'Document title or heading.', 'string', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['heading']::TEXT[], FALSE, FALSE),
  ('document.page_count', 'Page count', 'Detected page count.', 'number', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['pages']::TEXT[], TRUE, FALSE),
  ('document.has_signature', 'Has signature', 'Whether a signature appears to be present.', 'boolean', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['signed']::TEXT[], FALSE, FALSE),
  ('document.has_native_text', 'Has native text', 'Whether native extracted text exists.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('document.has_ocr_text', 'Has OCR text', 'Whether OCR extracted text exists.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('document.has_noisy_hidden_text', 'Has noisy hidden text', 'Whether extracted text appears noisy or hidden.', 'boolean', 'document', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.number', 'Invoice number', 'Invoice or Rechnung number.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['invoice no','rechnung nr','rechnungsnummer']::TEXT[], FALSE, FALSE),
  ('invoice.issue_date', 'Invoice issue date', 'Invoice issue date.', 'date', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['invoice date','rechnungsdatum']::TEXT[], FALSE, FALSE),
  ('invoice.due_date', 'Invoice due date', 'Invoice due date.', 'date', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['due date','fälligkeitsdatum']::TEXT[], FALSE, FALSE),
  ('invoice.amount_due', 'Amount due', 'Invoice amount due.', 'currency', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['total','betrag','amount']::TEXT[], FALSE, FALSE),
  ('invoice.currency', 'Invoice currency', 'Invoice currency.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.vendor_name', 'Vendor name', 'Invoice vendor or issuer name.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['issuer','supplier']::TEXT[], FALSE, FALSE),
  ('invoice.customer_name', 'Customer name', 'Invoice customer name.', 'string', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.customer_email', 'Customer email', 'Invoice customer email.', 'email', 'invoice', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('invoice.tax_reverse_charge', 'Reverse charge', 'Whether invoice references reverse charge tax handling.', 'boolean', 'tax', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY['reverse charge']::TEXT[], FALSE, FALSE),
  ('invoice.payment_method', 'Payment method', 'Invoice payment method.', 'string', 'payment', ARRAY['asset']::TEXT[], ARRAY['document.invoice.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.amount', 'Refund amount', 'Refund amount.', 'currency', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.currency', 'Refund currency', 'Refund currency.', 'string', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.requested', 'Refund requested', 'Whether a refund is requested.', 'boolean', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('refund.payout_type', 'Payout type', 'Refund payout type.', 'string', 'refund', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('submission.number', 'Submission number', 'Submission or reference number.', 'string', 'submission', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY['reference','ref']::TEXT[], FALSE, FALSE),
  ('submission.submitted_at', 'Submitted at', 'Submission timestamp.', 'datetime', 'submission', ARRAY['asset']::TEXT[], ARRAY['document.refund_request.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('submission.region', 'Submission region', 'Submission region.', 'string', 'submission', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('person.full_name', 'Full name', 'Person full name.', 'string', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['name']::TEXT[], TRUE, FALSE),
  ('person.email', 'Person email', 'Person email address.', 'email', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['email']::TEXT[], TRUE, FALSE),
  ('person.address', 'Person address', 'Person postal address.', 'string', 'person', ARRAY['contact','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['address']::TEXT[], FALSE, TRUE),
  ('person.social_insurance_number', 'Social insurance number', 'Sensitive social insurance identifier.', 'string', 'person', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, TRUE),
  ('company.name', 'Company name', 'Company legal/display name.', 'string', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['organization']::TEXT[], TRUE, FALSE),
  ('company.domain', 'Company domain', 'Company web/email domain.', 'string', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['domain']::TEXT[], FALSE, FALSE),
  ('company.vat_id', 'VAT ID', 'Company VAT identifier.', 'vat_id', 'company', ARRAY['company','asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['uid','ust-id']::TEXT[], FALSE, TRUE),
  ('bank.name', 'Bank name', 'Bank name.', 'string', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('bank.account_holder', 'Account holder', 'Bank account holder.', 'string', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['kontoinhaber']::TEXT[], FALSE, TRUE),
  ('bank.iban', 'IBAN', 'International bank account number.', 'iban', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['iban']::TEXT[], FALSE, TRUE),
  ('bank.bic', 'BIC', 'Bank identifier code.', 'bic', 'bank', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['bic','swift']::TEXT[], FALSE, TRUE),
  ('signature.present', 'Signature present', 'Whether a signature is present.', 'boolean', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY['signed']::TEXT[], FALSE, FALSE),
  ('signature.signer', 'Signer', 'Detected signer.', 'string', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('signature.signed_at', 'Signed at', 'Detected signing date/time.', 'datetime', 'signature', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),
  ('task.status', 'Task status', 'Task status.', 'string', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('task.due_at', 'Task due at', 'Task due date/time.', 'datetime', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['due']::TEXT[], TRUE, FALSE),
  ('email.sender', 'Email sender', 'Email sender.', 'email', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['from']::TEXT[], TRUE, FALSE),
  ('email.recipient', 'Email recipient', 'Email recipient.', 'email', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['to']::TEXT[], TRUE, FALSE),
  ('email.thread_subject', 'Thread subject', 'Email thread subject.', 'string', 'email', ARRAY['email_message','email_thread']::TEXT[], ARRAY[]::TEXT[], ARRAY['subject']::TEXT[], TRUE, FALSE),
  ('calendar.start_at', 'Starts at', 'Calendar event start.', 'datetime', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('calendar.end_at', 'Ends at', 'Calendar event end.', 'datetime', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('asset.filename', 'Filename', 'Current asset filename.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['file name']::TEXT[], TRUE, FALSE),
  ('asset.mime_type', 'MIME type', 'Asset MIME type.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['mime']::TEXT[], TRUE, FALSE),
  ('asset.size_bytes', 'Size bytes', 'Asset size in bytes.', 'number', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['size']::TEXT[], TRUE, FALSE),
  ('asset.text_exists', 'Text exists', 'Whether extracted text exists.', 'boolean', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('asset.text_quality', 'Text quality', 'Latest extracted text quality.', 'string', 'asset', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1']::TEXT[], ARRAY['quality']::TEXT[], TRUE, FALSE)
ON CONFLICT (field_key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  value_type = EXCLUDED.value_type,
  field_group = EXCLUDED.field_group,
  applies_to_object_types = EXCLUDED.applies_to_object_types,
  applies_to_schema_profiles = EXCLUDED.applies_to_schema_profiles,
  aliases = EXCLUDED.aliases,
  is_core = EXCLUDED.is_core,
  is_sensitive = EXCLUDED.is_sensitive,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_field_definition
SET
  created_source_at = COALESCE(created_source_at, '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts'
WHERE field_key IN ('asset.filename', 'asset.mime_type', 'asset.size_bytes', 'asset.text_exists', 'asset.text_quality', 'bank.account_holder', 'bank.bic', 'bank.iban', 'bank.name', 'calendar.end_at', 'calendar.start_at', 'company.domain', 'company.name', 'company.vat_id', 'document.has_native_text', 'document.has_noisy_hidden_text', 'document.has_ocr_text', 'document.has_signature', 'document.page_count', 'document.subtype', 'document.title', 'document.type', 'email.recipient', 'email.sender', 'email.thread_subject', 'invoice.amount_due', 'invoice.currency', 'invoice.customer_email', 'invoice.customer_name', 'invoice.due_date', 'invoice.issue_date', 'invoice.number', 'invoice.payment_method', 'invoice.tax_reverse_charge', 'invoice.vendor_name', 'object.language', 'object.semantic_type', 'object.summary_short', 'object.title', 'person.address', 'person.email', 'person.full_name', 'person.social_insurance_number', 'refund.amount', 'refund.currency', 'refund.payout_type', 'refund.requested', 'signature.present', 'signature.signed_at', 'signature.signer', 'submission.number', 'submission.region', 'submission.submitted_at', 'task.due_at', 'task.status');

-- provenance-source: apps/core/src/migrations/20260508_object_intelligence_all_object_fields_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_field_definition (
  field_key,
  label,
  description,
  value_type,
  field_group,
  applies_to_object_types,
  applies_to_schema_profiles,
  aliases,
  is_core,
  is_sensitive
) VALUES
  ('object.source_kind', 'Source kind', 'Prepared object source kind.', 'string', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['source']::TEXT[], TRUE, FALSE),
  ('object.created_at', 'Created at', 'Source object creation timestamp.', 'datetime', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['created']::TEXT[], TRUE, FALSE),
  ('object.updated_at', 'Updated at', 'Source object update timestamp.', 'datetime', 'object', ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['updated']::TEXT[], TRUE, FALSE),

  ('task.priority', 'Task priority', 'Task priority value.', 'string', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['priority']::TEXT[], TRUE, FALSE),
  ('task.control_state', 'Task control state', 'Task pause/stop/control state.', 'string', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['control']::TEXT[], TRUE, FALSE),
  ('task.assignee_user_profile_id', 'Assignee user profile ID', 'Exact assignee user profile id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['assignee']::TEXT[], TRUE, FALSE),
  ('task.assigned_agent_id', 'Assigned agent ID', 'Exact assigned AI employee id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['agent']::TEXT[], TRUE, FALSE),
  ('task.created_by_user_profile_id', 'Created by user profile ID', 'Task creator user profile id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['creator']::TEXT[], TRUE, FALSE),
  ('task.created_by_agent_id', 'Created by agent ID', 'Task creator AI employee id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['creator agent']::TEXT[], TRUE, FALSE),
  ('task.parent_task_id', 'Parent task ID', 'Exact parent task id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['parent task']::TEXT[], TRUE, FALSE),
  ('task.company_id', 'Task company ID', 'Exact related company id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['company']::TEXT[], FALSE, FALSE),
  ('task.contact_id', 'Task contact ID', 'Exact related contact/person id.', 'object_ref', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['contact','person']::TEXT[], FALSE, FALSE),
  ('task.waiting_for_object', 'Waiting for object', 'Task waiting-for object reference.', 'json', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['blocked by','waiting for']::TEXT[], FALSE, FALSE),
  ('task.has_description', 'Has description', 'Whether task description exists.', 'boolean', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('task.has_definition_of_done', 'Has definition of done', 'Whether definition of done exists.', 'boolean', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['done criteria']::TEXT[], TRUE, FALSE),
  ('task.has_next_action', 'Has next action', 'Whether task next action exists.', 'boolean', 'task', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], ARRAY['next action']::TEXT[], TRUE, FALSE),

  ('note.status', 'Note status', 'Note lifecycle status.', 'string', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('note.pinned', 'Pinned', 'Whether note is pinned.', 'boolean', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('note.word_count', 'Word count', 'Note word count.', 'number', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY['words']::TEXT[], TRUE, FALSE),
  ('note.folder_name', 'Folder name', 'Note folder name.', 'string', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY['folder']::TEXT[], FALSE, FALSE),
  ('note.has_preview', 'Has preview', 'Whether note preview text exists.', 'boolean', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('note.link_count', 'Link count', 'Number of explicit note links.', 'number', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY['links']::TEXT[], TRUE, FALSE),
  ('note.current_asset_id', 'Current asset ID', 'Exact note backing asset id.', 'object_ref', 'note', ARRAY['note']::TEXT[], ARRAY['note.knowledge.v1']::TEXT[], ARRAY['asset']::TEXT[], FALSE, FALSE),

  ('calendar.status', 'Calendar status', 'Calendar event status.', 'string', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('calendar.is_all_day', 'All day', 'Whether the calendar event is all-day.', 'boolean', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['all day']::TEXT[], TRUE, FALSE),
  ('calendar.location_present', 'Location present', 'Whether a location exists.', 'boolean', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['location']::TEXT[], TRUE, FALSE),
  ('calendar.description_present', 'Description present', 'Whether description exists.', 'boolean', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['description']::TEXT[], TRUE, FALSE),
  ('calendar.conference_present', 'Conference present', 'Whether conference data exists.', 'boolean', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['meeting link']::TEXT[], TRUE, FALSE),
  ('calendar.attendee_count', 'Attendee count', 'Number of attendees.', 'number', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['attendees']::TEXT[], TRUE, FALSE),
  ('calendar.organizer_present', 'Organizer present', 'Whether an organizer attendee is present.', 'boolean', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['organizer']::TEXT[], TRUE, FALSE),
  ('calendar.source_provider', 'Calendar source provider', 'Calendar integration provider.', 'string', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['provider']::TEXT[], TRUE, FALSE),
  ('calendar.calendar_id', 'Calendar ID', 'Calendar container id.', 'string', 'calendar', ARRAY['calendar_event']::TEXT[], ARRAY['calendar.meeting.v1']::TEXT[], ARRAY['calendar']::TEXT[], FALSE, FALSE),

  ('email.subject', 'Email subject', 'Email message subject.', 'string', 'email', ARRAY['email_message','email_thread']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['subject']::TEXT[], TRUE, FALSE),
  ('email.direction', 'Email direction', 'Email direction.', 'string', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['direction']::TEXT[], TRUE, FALSE),
  ('email.received_at', 'Email received at', 'Email received timestamp.', 'datetime', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['received']::TEXT[], TRUE, FALSE),
  ('email.sent_at', 'Email sent at', 'Email sent timestamp.', 'datetime', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['sent']::TEXT[], TRUE, FALSE),
  ('email.has_attachments', 'Has attachments', 'Whether email has attachments.', 'boolean', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['attachments']::TEXT[], TRUE, FALSE),
  ('email.importance', 'Email importance', 'Email provider/imported importance.', 'string', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['priority']::TEXT[], FALSE, FALSE),
  ('email.language', 'Email language', 'Detected/imported email language.', 'string', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['lang']::TEXT[], FALSE, FALSE),
  ('email.from_name', 'Sender name', 'Email sender display name.', 'string', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['from name']::TEXT[], FALSE, FALSE),
  ('email.from_email', 'Sender email', 'Email sender address.', 'email', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['from email']::TEXT[], TRUE, FALSE),
  ('email.to_emails', 'Recipient emails', 'Email to-recipient addresses.', 'array', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['to']::TEXT[], TRUE, FALSE),
  ('email.cc_emails', 'CC emails', 'Email cc-recipient addresses.', 'array', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['cc']::TEXT[], FALSE, FALSE),
  ('email.is_auto_generated', 'Auto-generated email', 'Whether the email is auto-generated.', 'boolean', 'email', ARRAY['email_message']::TEXT[], ARRAY['email.message.v1']::TEXT[], ARRAY['auto generated']::TEXT[], TRUE, FALSE),

  ('email_thread.subject', 'Thread subject', 'Email thread subject.', 'string', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['subject']::TEXT[], TRUE, FALSE),
  ('email_thread.message_count', 'Thread message count', 'Number of messages in thread.', 'number', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['messages']::TEXT[], TRUE, FALSE),
  ('email_thread.status', 'Thread status', 'Thread lifecycle status.', 'string', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('email_thread.waiting_on', 'Thread waiting on', 'Thread waiting-on state.', 'string', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['waiting on']::TEXT[], TRUE, FALSE),
  ('email_thread.last_message_at', 'Last message at', 'Last message timestamp.', 'datetime', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['last email']::TEXT[], TRUE, FALSE),
  ('email_thread.participant_count', 'Participant count', 'Number of thread participants.', 'number', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['participants']::TEXT[], TRUE, FALSE),
  ('email_thread.primary_counterparty_domain', 'Primary counterparty domain', 'Primary external counterparty domain.', 'string', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['domain']::TEXT[], FALSE, FALSE),
  ('email_thread.last_direction', 'Last direction', 'Last message direction.', 'string', 'email_thread', ARRAY['email_thread']::TEXT[], ARRAY['email.thread.reply_enablement.v1']::TEXT[], ARRAY['last direction']::TEXT[], TRUE, FALSE)
ON CONFLICT (field_key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  value_type = EXCLUDED.value_type,
  field_group = EXCLUDED.field_group,
  applies_to_object_types = EXCLUDED.applies_to_object_types,
  applies_to_schema_profiles = EXCLUDED.applies_to_schema_profiles,
  aliases = EXCLUDED.aliases,
  is_core = EXCLUDED.is_core,
  is_sensitive = EXCLUDED.is_sensitive,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_field_definition
SET
  created_source_at = COALESCE(created_source_at, '2026-05-08T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-08T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260508_object_intelligence_all_object_fields_v1.ts'
WHERE field_key IN ('calendar.attendee_count', 'calendar.calendar_id', 'calendar.conference_present', 'calendar.description_present', 'calendar.is_all_day', 'calendar.location_present', 'calendar.organizer_present', 'calendar.source_provider', 'calendar.status', 'email.cc_emails', 'email.direction', 'email.from_email', 'email.from_name', 'email.has_attachments', 'email.importance', 'email.is_auto_generated', 'email.language', 'email.received_at', 'email.sent_at', 'email.subject', 'email.to_emails', 'email_thread.last_direction', 'email_thread.last_message_at', 'email_thread.message_count', 'email_thread.participant_count', 'email_thread.primary_counterparty_domain', 'email_thread.status', 'email_thread.subject', 'email_thread.waiting_on', 'note.current_asset_id', 'note.folder_name', 'note.has_preview', 'note.link_count', 'note.pinned', 'note.status', 'note.word_count', 'object.created_at', 'object.source_kind', 'object.updated_at', 'task.assigned_agent_id', 'task.assignee_user_profile_id', 'task.company_id', 'task.contact_id', 'task.control_state', 'task.created_by_agent_id', 'task.created_by_user_profile_id', 'task.has_definition_of_done', 'task.has_description', 'task.has_next_action', 'task.parent_task_id', 'task.priority', 'task.waiting_for_object');

-- provenance-source: apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_field_definition (
  field_key,
  label,
  description,
  value_type,
  field_group,
  applies_to_object_types,
  applies_to_schema_profiles,
  aliases,
  is_core,
  is_sensitive
) VALUES
  ('person.first_name', 'First name', 'Contact first name.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['first name','given name']::TEXT[], TRUE, FALSE),
  ('person.last_name', 'Last name', 'Contact last name.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['last name','family name']::TEXT[], TRUE, FALSE),
  ('person.phone', 'Phone', 'Contact phone number.', 'phone', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['telephone','mobile']::TEXT[], FALSE, TRUE),
  ('person.formality', 'Formality', 'Preferred formality for contact communication.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['du','sie']::TEXT[], FALSE, FALSE),
  ('person.preferred_language', 'Preferred language', 'Preferred contact language.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['language']::TEXT[], FALSE, FALSE),
  ('person.nickname', 'Nickname', 'Contact nickname.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['alias']::TEXT[], FALSE, FALSE),
  ('person.linkedin_url', 'LinkedIn URL', 'Contact LinkedIn URL.', 'url', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['linkedin']::TEXT[], FALSE, FALSE),
  ('contact.company_count', 'Linked company count', 'Number of company links for contact.', 'number', 'contact', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['companies']::TEXT[], TRUE, FALSE),

  ('company.website', 'Company website', 'Company website URL.', 'url', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['website','homepage']::TEXT[], TRUE, FALSE),
  ('company.industry', 'Company industry', 'Company industry.', 'string', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['sector']::TEXT[], FALSE, FALSE),
  ('company.size', 'Company size', 'Company size band.', 'string', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['employees']::TEXT[], FALSE, FALSE),
  ('company.contact_count', 'Linked contact count', 'Number of contacts linked to company.', 'number', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['contacts']::TEXT[], TRUE, FALSE),

  ('initiative.name', 'Initiative name', 'Initiative display name.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['name']::TEXT[], TRUE, FALSE),
  ('initiative.code', 'Initiative code', 'Initiative short code.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['code']::TEXT[], FALSE, FALSE),
  ('initiative.status', 'Initiative status', 'Initiative lifecycle status.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative.type', 'Initiative type', 'Initiative type.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['type']::TEXT[], FALSE, FALSE),
  ('initiative.owner_person_id', 'Owner person ID', 'Initiative owner contact id.', 'object_ref', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['owner']::TEXT[], TRUE, FALSE),
  ('initiative.lead_agent_id', 'Lead agent ID', 'Initiative lead agent id.', 'object_ref', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['lead agent']::TEXT[], FALSE, FALSE),
  ('initiative.start_date', 'Start date', 'Initiative start date.', 'date', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['start']::TEXT[], FALSE, FALSE),
  ('initiative.target_date', 'Target date', 'Initiative target date.', 'date', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['target','deadline']::TEXT[], TRUE, FALSE),
  ('initiative.priority', 'Priority', 'Initiative priority.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['priority']::TEXT[], TRUE, FALSE),
  ('initiative.risk_level', 'Risk level', 'Initiative risk level.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['risk']::TEXT[], FALSE, FALSE),
  ('initiative.goal_count', 'Goal count', 'Number of initiative goals.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['goals']::TEXT[], TRUE, FALSE),
  ('initiative.deliverable_count', 'Deliverable count', 'Number of initiative deliverables.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['deliverables']::TEXT[], TRUE, FALSE),
  ('initiative.has_definition', 'Has definition', 'Whether initiative definition exists.', 'boolean', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('initiative.has_mission', 'Has mission', 'Whether initiative mission text exists.', 'boolean', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),

  ('initiative_goal.title', 'Goal title', 'Initiative goal title.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('initiative_goal.status', 'Goal status', 'Initiative goal status.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative_goal.priority', 'Goal priority', 'Initiative goal priority.', 'number', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['priority']::TEXT[], TRUE, FALSE),
  ('initiative_goal.start_date', 'Goal start date', 'Initiative goal start date.', 'date', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['start']::TEXT[], FALSE, FALSE),
  ('initiative_goal.end_date', 'Goal end date', 'Initiative goal end date.', 'date', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['end','deadline']::TEXT[], TRUE, FALSE),
  ('initiative_goal.metric_id', 'Metric ID', 'Initiative goal metric id.', 'object_ref', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['metric']::TEXT[], FALSE, FALSE),
  ('initiative_goal.target_value', 'Target value', 'Initiative goal target value.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['target']::TEXT[], TRUE, FALSE),
  ('initiative_goal.current_value', 'Current value', 'Current goal metric value.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['current']::TEXT[], TRUE, FALSE),
  ('initiative_goal.has_next_move', 'Has next move', 'Whether goal next move exists.', 'boolean', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['next move']::TEXT[], FALSE, FALSE),

  ('initiative_deliverable.title', 'Deliverable title', 'Initiative deliverable title.', 'string', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.status', 'Deliverable status', 'Initiative deliverable status.', 'string', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.due_date', 'Due date', 'Deliverable due date.', 'date', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['due']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.owner_person_id', 'Owner person ID', 'Deliverable owner contact id.', 'object_ref', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['owner']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.owner_agent_id', 'Owner agent ID', 'Deliverable owner agent id.', 'object_ref', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['agent']::TEXT[], FALSE, FALSE),
  ('initiative_deliverable.description_present', 'Description present', 'Whether deliverable description exists.', 'boolean', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['description']::TEXT[], TRUE, FALSE),

  ('proposal.title', 'Proposal title', 'AI proposal title.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('proposal.type', 'Proposal type', 'AI proposal type.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['type']::TEXT[], TRUE, FALSE),
  ('proposal.status', 'Proposal status', 'AI proposal status.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('proposal.contact_id', 'Proposal contact ID', 'Proposal related contact id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['contact']::TEXT[], FALSE, FALSE),
  ('proposal.project_id', 'Proposal project ID', 'Proposal related project id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['project']::TEXT[], FALSE, FALSE),
  ('proposal.agent_id', 'Proposal agent ID', 'Proposal agent id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['agent']::TEXT[], FALSE, FALSE),
  ('proposal.auto_execute', 'Auto execute', 'Whether proposal can auto-execute.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['auto execute']::TEXT[], TRUE, FALSE),
  ('proposal.was_edited', 'Was edited', 'Whether proposal was edited.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['edited']::TEXT[], FALSE, FALSE),
  ('proposal.summary_present', 'Summary present', 'Whether proposal summary exists.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['summary']::TEXT[], TRUE, FALSE),
  ('proposal.final_text_present', 'Final text present', 'Whether final proposal text exists.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['final text']::TEXT[], TRUE, FALSE),
  ('proposal.actions_count', 'Actions count', 'Number of proposal actions.', 'number', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['actions']::TEXT[], TRUE, FALSE),
  ('proposal.accepted_at', 'Accepted at', 'Proposal accepted timestamp.', 'datetime', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['accepted']::TEXT[], FALSE, FALSE),
  ('proposal.executed_at', 'Executed at', 'Proposal executed timestamp.', 'datetime', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['executed']::TEXT[], FALSE, FALSE),

  ('agent_todo.run_id', 'Agent run ID', 'Parent agent run id.', 'object_ref', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['run']::TEXT[], TRUE, FALSE),
  ('agent_todo.status', 'Agent todo status', 'Agent todo status.', 'string', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('agent_todo.run_status', 'Agent run status', 'Parent agent run status.', 'string', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['run status']::TEXT[], TRUE, FALSE),
  ('agent_todo.dependency_count', 'Dependency count', 'Number of todo dependencies.', 'number', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['dependencies']::TEXT[], TRUE, FALSE),
  ('agent_todo.assigned_agent_id', 'Assigned agent ID', 'Assigned agent id.', 'object_ref', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['assigned agent']::TEXT[], FALSE, FALSE),
  ('agent_todo.description_present', 'Description present', 'Whether todo description exists.', 'boolean', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['description']::TEXT[], TRUE, FALSE)
ON CONFLICT (field_key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  value_type = EXCLUDED.value_type,
  field_group = EXCLUDED.field_group,
  applies_to_object_types = EXCLUDED.applies_to_object_types,
  applies_to_schema_profiles = EXCLUDED.applies_to_schema_profiles,
  aliases = EXCLUDED.aliases,
  is_core = EXCLUDED.is_core,
  is_sensitive = EXCLUDED.is_sensitive,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_field_definition
SET
  created_source_at = COALESCE(created_source_at, '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts'
WHERE field_key IN ('agent_todo.assigned_agent_id', 'agent_todo.dependency_count', 'agent_todo.description_present', 'agent_todo.run_id', 'agent_todo.run_status', 'agent_todo.status', 'company.contact_count', 'company.industry', 'company.size', 'company.website', 'contact.company_count', 'initiative.code', 'initiative.deliverable_count', 'initiative.goal_count', 'initiative.has_definition', 'initiative.has_mission', 'initiative.lead_agent_id', 'initiative.name', 'initiative.owner_person_id', 'initiative.priority', 'initiative.risk_level', 'initiative.start_date', 'initiative.status', 'initiative.target_date', 'initiative.type', 'initiative_deliverable.description_present', 'initiative_deliverable.due_date', 'initiative_deliverable.owner_agent_id', 'initiative_deliverable.owner_person_id', 'initiative_deliverable.status', 'initiative_deliverable.title', 'initiative_goal.current_value', 'initiative_goal.end_date', 'initiative_goal.has_next_move', 'initiative_goal.metric_id', 'initiative_goal.priority', 'initiative_goal.start_date', 'initiative_goal.status', 'initiative_goal.target_value', 'initiative_goal.title', 'person.first_name', 'person.formality', 'person.last_name', 'person.linkedin_url', 'person.nickname', 'person.phone', 'person.preferred_language', 'proposal.accepted_at', 'proposal.actions_count', 'proposal.agent_id', 'proposal.auto_execute', 'proposal.contact_id', 'proposal.executed_at', 'proposal.final_text_present', 'proposal.project_id', 'proposal.status', 'proposal.summary_present', 'proposal.title', 'proposal.type', 'proposal.was_edited');
-- seed-payload-end: object_field_definition

INSERT INTO public.object_field_definition (id, field_key, label, description, value_type, field_group, applies_to_object_types, applies_to_schema_profiles, aliases, examples, is_core, is_sensitive, is_searchable, is_agent_visible, created_at, updated_at)
SELECT
  extensions.uuid_generate_v5(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
      'getsara.pro/database-baseline/v1/object_field_definition/' || expected.field_key
    ),
  expected.field_key,
  expected.label,
  expected.description,
  expected.value_type,
  expected.field_group,
  expected.applies_to_object_types,
  expected.applies_to_schema_profiles,
  expected.aliases,
  expected.examples,
  expected.is_core,
  expected.is_sensitive,
  expected.is_searchable,
  expected.is_agent_visible,
  expected.created_source_at,
  expected.updated_source_at
FROM pg_temp.sara_reference_seed_object_field_definition AS expected
ORDER BY expected.field_key
ON CONFLICT (field_key) DO NOTHING;

DO $sara_verify_object_field_definition$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_object_field_definition AS expected
  LEFT JOIN public.object_field_definition AS actual USING (field_key)
  WHERE actual.field_key IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
      actual.id,
      actual.field_key,
      actual.label,
      actual.description,
      actual.value_type,
      actual.field_group,
      actual.applies_to_object_types,
      actual.applies_to_schema_profiles,
      actual.aliases,
      actual.examples,
      actual.is_core,
      actual.is_sensitive,
      actual.is_searchable,
      actual.is_agent_visible,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      extensions.uuid_generate_v5(
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
          'getsara.pro/database-baseline/v1/object_field_definition/' || expected.field_key
        ),
      expected.field_key,
      expected.label,
      expected.description,
      expected.value_type,
      expected.field_group,
      expected.applies_to_object_types,
      expected.applies_to_schema_profiles,
      expected.aliases,
      expected.examples,
      expected.is_core,
      expected.is_sensitive,
      expected.is_searchable,
      expected.is_agent_visible,
      expected.created_source_at,
      expected.updated_source_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for object_field_definition: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_object_field_definition$;

-- seed-payload-begin: object_schema_profile
CREATE TEMP TABLE sara_reference_seed_object_schema_profile (

  profile_key TEXT PRIMARY KEY,
  object_type TEXT NOT NULL,
  semantic_type TEXT,
  required_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  recommended_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  optional_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  relation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  extraction_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

-- provenance-source: apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_schema_profile (
  profile_key,
  object_type,
  semantic_type,
  required_fields,
  recommended_fields,
  optional_fields,
  relation_rules,
  extraction_rules,
  validation_rules,
  version,
  is_active
) VALUES
  ('document.invoice.v1', 'asset', 'invoice', ARRAY['invoice.number','invoice.amount_due','invoice.currency','invoice.vendor_name']::TEXT[], ARRAY['invoice.issue_date','invoice.due_date','invoice.customer_email','invoice.tax_reverse_charge','invoice.payment_method']::TEXT[], ARRAY['company.vat_id','bank.iban','bank.bic']::TEXT[], '[{"source":"invoice.vendor_name","candidate":"company"},{"source":"invoice.customer_email","candidate":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.refund_request.v1', 'asset', 'refund_request', ARRAY['document.type','refund.amount','refund.currency','submission.number']::TEXT[], ARRAY['bank.iban','bank.bic','signature.present','signature.signer','submission.submitted_at']::TEXT[], ARRAY['person.full_name','company.name']::TEXT[], '[{"source":"signature.signer","candidate":"contact"},{"source":"bank.account_holder","candidate":"contact_or_company"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.contract.v1', 'asset', 'contract', ARRAY['document.type']::TEXT[], ARRAY['document.title','signature.present','signature.signer']::TEXT[], ARRAY['company.name','person.full_name']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.form.v1', 'asset', 'form', ARRAY['document.type']::TEXT[], ARRAY['document.title','submission.number']::TEXT[], ARRAY['person.full_name','company.name']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('document.receipt.v1', 'asset', 'receipt', ARRAY['document.type']::TEXT[], ARRAY['invoice.amount_due','invoice.currency','invoice.vendor_name']::TEXT[], ARRAY['invoice.issue_date']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('email.message.v1', 'email_message', 'message', ARRAY['email.sender','email.thread_subject']::TEXT[], ARRAY['email.recipient','email.reply_expected','email.deadline']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('email.thread.reply_enablement.v1', 'email_thread', 'reply_enablement', ARRAY['email.thread_subject']::TEXT[], ARRAY['email.reply_expected','email.deadline']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('task.execution.v1', 'task', 'execution', ARRAY['task.status']::TEXT[], ARRAY['task.due_at','task.assignee','task.execution_readiness']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('note.knowledge.v1', 'note', 'knowledge', ARRAY['object.title']::TEXT[], ARRAY['object.summary_short']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('calendar.meeting.v1', 'calendar_event', 'meeting', ARRAY['calendar.start_at','calendar.end_at']::TEXT[], ARRAY['calendar.organizer','calendar.attendee_email','calendar.meeting_purpose']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('contact.identity.v1', 'contact', 'identity', ARRAY['person.full_name']::TEXT[], ARRAY['person.email']::TEXT[], ARRAY['person.address']::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('company.identity.v1', 'company', 'identity', ARRAY['company.name']::TEXT[], ARRAY['company.domain','company.vat_id']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('asset.pdf.v1', 'asset', 'pdf', ARRAY['asset.filename','asset.mime_type']::TEXT[], ARRAY['asset.text_exists','asset.text_quality','document.page_count']::TEXT[], ARRAY[]::TEXT[], '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE)
ON CONFLICT (profile_key) DO UPDATE SET
  object_type = EXCLUDED.object_type,
  semantic_type = EXCLUDED.semantic_type,
  required_fields = EXCLUDED.required_fields,
  recommended_fields = EXCLUDED.recommended_fields,
  optional_fields = EXCLUDED.optional_fields,
  relation_rules = EXCLUDED.relation_rules,
  extraction_rules = EXCLUDED.extraction_rules,
  validation_rules = EXCLUDED.validation_rules,
  version = EXCLUDED.version,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_schema_profile
SET
  created_source_at = COALESCE(created_source_at, '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts'
WHERE profile_key IN ('asset.pdf.v1', 'calendar.meeting.v1', 'company.identity.v1', 'contact.identity.v1', 'document.contract.v1', 'document.form.v1', 'document.invoice.v1', 'document.receipt.v1', 'document.refund_request.v1', 'email.message.v1', 'email.thread.reply_enablement.v1', 'note.knowledge.v1', 'task.execution.v1');

-- provenance-source: apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts
INSERT INTO pg_temp.sara_reference_seed_object_schema_profile (
  profile_key,
  object_type,
  semantic_type,
  required_fields,
  recommended_fields,
  optional_fields,
  relation_rules,
  extraction_rules,
  validation_rules,
  version,
  is_active
) VALUES
  ('contact.identity.v1', 'contact', 'identity', ARRAY['person.full_name']::TEXT[], ARRAY['person.email','person.phone','contact.company_count']::TEXT[], ARRAY['person.first_name','person.last_name','person.nickname','person.formality','person.preferred_language','person.linkedin_url']::TEXT[], '[{"source":"contact.company_count","relationship":"belongs_to","target":"company"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('company.identity.v1', 'company', 'identity', ARRAY['company.name']::TEXT[], ARRAY['company.domain','company.website','company.contact_count']::TEXT[], ARRAY['company.industry','company.size','company.vat_id']::TEXT[], '[{"source":"company.contact_count","relationship":"concerns_person","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative.execution.v1', 'initiative', 'execution', ARRAY['initiative.name','initiative.status']::TEXT[], ARRAY['initiative.owner_person_id','initiative.target_date','initiative.goal_count','initiative.deliverable_count']::TEXT[], ARRAY['initiative.code','initiative.risk_level','initiative.priority']::TEXT[], '[{"source":"initiative.owner_person_id","relationship":"owned_by","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative_goal.execution.v1', 'initiative_goal', 'execution', ARRAY['initiative_goal.title','initiative_goal.status']::TEXT[], ARRAY['initiative_goal.end_date','initiative_goal.target_value','initiative_goal.current_value']::TEXT[], ARRAY['initiative_goal.metric_id']::TEXT[], '[{"relationship":"belongs_to","target":"initiative"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative_deliverable.execution.v1', 'initiative_deliverable', 'execution', ARRAY['initiative_deliverable.title','initiative_deliverable.status']::TEXT[], ARRAY['initiative_deliverable.due_date','initiative_deliverable.owner_person_id']::TEXT[], ARRAY['initiative_deliverable.description_present']::TEXT[], '[{"relationship":"belongs_to","target":"initiative"},{"source":"initiative_deliverable.owner_person_id","relationship":"owned_by","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('proposal.review.v1', 'ai_proposal', 'review', ARRAY['proposal.title','proposal.status','proposal.type']::TEXT[], ARRAY['proposal.summary_present','proposal.actions_count','proposal.auto_execute']::TEXT[], ARRAY['proposal.contact_id','proposal.project_id']::TEXT[], '[{"source":"proposal.contact_id","relationship":"concerns_person","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('agent_todo.execution.v1', 'agent_todo', 'execution', ARRAY['agent_todo.status','agent_todo.run_id']::TEXT[], ARRAY['agent_todo.dependency_count','agent_todo.description_present']::TEXT[], ARRAY['agent_todo.assigned_agent_id']::TEXT[], '[{"source":"agent_todo.assigned_agent_id","relationship":"assigned_to","target":"agent"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE)
ON CONFLICT (profile_key) DO UPDATE SET
  object_type = EXCLUDED.object_type,
  semantic_type = EXCLUDED.semantic_type,
  required_fields = EXCLUDED.required_fields,
  recommended_fields = EXCLUDED.recommended_fields,
  optional_fields = EXCLUDED.optional_fields,
  relation_rules = EXCLUDED.relation_rules,
  extraction_rules = EXCLUDED.extraction_rules,
  validation_rules = EXCLUDED.validation_rules,
  version = EXCLUDED.version,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_object_schema_profile
SET
  created_source_at = COALESCE(created_source_at, '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts'
WHERE profile_key IN ('agent_todo.execution.v1', 'company.identity.v1', 'contact.identity.v1', 'initiative.execution.v1', 'initiative_deliverable.execution.v1', 'initiative_goal.execution.v1', 'proposal.review.v1');
-- seed-payload-end: object_schema_profile

INSERT INTO public.object_schema_profile (id, profile_key, object_type, semantic_type, required_fields, recommended_fields, optional_fields, relation_rules, extraction_rules, validation_rules, version, is_active, created_at, updated_at)
SELECT
  extensions.uuid_generate_v5(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
      'getsara.pro/database-baseline/v1/object_schema_profile/' || expected.profile_key
    ),
  expected.profile_key,
  expected.object_type,
  expected.semantic_type,
  expected.required_fields,
  expected.recommended_fields,
  expected.optional_fields,
  expected.relation_rules,
  expected.extraction_rules,
  expected.validation_rules,
  expected.version,
  expected.is_active,
  expected.created_source_at,
  expected.updated_source_at
FROM pg_temp.sara_reference_seed_object_schema_profile AS expected
ORDER BY expected.profile_key
ON CONFLICT (profile_key) DO NOTHING;

DO $sara_verify_object_schema_profile$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_object_schema_profile AS expected
  LEFT JOIN public.object_schema_profile AS actual USING (profile_key)
  WHERE actual.profile_key IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
      actual.id,
      actual.profile_key,
      actual.object_type,
      actual.semantic_type,
      actual.required_fields,
      actual.recommended_fields,
      actual.optional_fields,
      actual.relation_rules,
      actual.extraction_rules,
      actual.validation_rules,
      actual.version,
      actual.is_active,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      extensions.uuid_generate_v5(
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
          'getsara.pro/database-baseline/v1/object_schema_profile/' || expected.profile_key
        ),
      expected.profile_key,
      expected.object_type,
      expected.semantic_type,
      expected.required_fields,
      expected.recommended_fields,
      expected.optional_fields,
      expected.relation_rules,
      expected.extraction_rules,
      expected.validation_rules,
      expected.version,
      expected.is_active,
      expected.created_source_at,
      expected.updated_source_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for object_schema_profile: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_object_schema_profile$;

-- seed-payload-begin: relationship_type_definition
CREATE TEMP TABLE sara_reference_seed_relationship_type_definition (

  relationship_type TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  inverse_relationship_type TEXT,
  allowed_source_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_target_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  description TEXT,
  auto_confirm_policy TEXT NOT NULL DEFAULT 'never',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

-- provenance-source: apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts
INSERT INTO pg_temp.sara_reference_seed_relationship_type_definition (
  relationship_type,
  label,
  inverse_relationship_type,
  allowed_source_types,
  allowed_target_types,
  description,
  auto_confirm_policy,
  is_active
) VALUES
  ('contains', 'Contains', 'contained_in', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source contains target.', 'deterministic_only', TRUE),
  ('contained_in', 'Contained in', 'contains', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is contained in target.', 'deterministic_only', TRUE),
  ('mentions', 'Mentions', 'mentioned_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source mentions target.', 'never', TRUE),
  ('mentioned_by', 'Mentioned by', 'mentions', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is mentioned by target.', 'never', TRUE),
  ('sent_by', 'Sent by', 'sent_to', ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email was sent by contact.', 'high_confidence', TRUE),
  ('sent_to', 'Sent to', 'sent_by', ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email was sent to contact.', 'high_confidence', TRUE),
  ('received_from', 'Received from', NULL, ARRAY['email_message']::TEXT[], ARRAY['contact']::TEXT[], 'Email received from contact.', 'high_confidence', TRUE),
  ('attached_to', 'Attached to', 'attachment_of', ARRAY['asset']::TEXT[], ARRAY['email_message']::TEXT[], 'Asset attached to source object.', 'deterministic_only', TRUE),
  ('attachment_of', 'Attachment of', 'has_attachment', ARRAY['asset']::TEXT[], ARRAY['email_message']::TEXT[], 'Asset is attachment of email message.', 'deterministic_only', TRUE),
  ('has_attachment', 'Has attachment', 'attachment_of', ARRAY['email_message']::TEXT[], ARRAY['asset']::TEXT[], 'Email message has asset attachment.', 'deterministic_only', TRUE),
  ('belongs_to', 'Belongs to', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source belongs to target.', 'deterministic_only', TRUE),
  ('related_to', 'Related to', 'related_to', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'General relationship candidate.', 'never', TRUE),
  ('created_by', 'Created by', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source was created by target.', 'deterministic_only', TRUE),
  ('owned_by', 'Owned by', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is owned by target.', 'deterministic_only', TRUE),
  ('assigned_to', 'Assigned to', NULL, ARRAY['task']::TEXT[], ARRAY['contact','user']::TEXT[], 'Task is assigned to contact or user.', 'deterministic_only', TRUE),
  ('signed_by', 'Signed by', NULL, ARRAY['asset']::TEXT[], ARRAY['contact']::TEXT[], 'Document signed by contact.', 'never', TRUE),
  ('submitted_to', 'Submitted to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Document submitted to target.', 'never', TRUE),
  ('issued_by', 'Issued by', NULL, ARRAY['asset']::TEXT[], ARRAY['company']::TEXT[], 'Document issued by company.', 'never', TRUE),
  ('billed_to', 'Billed to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Invoice billed to target.', 'never', TRUE),
  ('paid_by', 'Paid by', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payment by target.', 'never', TRUE),
  ('paid_to', 'Paid to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payment to target.', 'never', TRUE),
  ('payout_to', 'Payout to', NULL, ARRAY['asset']::TEXT[], ARRAY['company','contact']::TEXT[], 'Payout to target.', 'never', TRUE),
  ('concerns_person', 'Concerns person', NULL, ARRAY[]::TEXT[], ARRAY['contact']::TEXT[], 'Source concerns person/contact.', 'never', TRUE),
  ('concerns_company', 'Concerns company', NULL, ARRAY[]::TEXT[], ARRAY['company']::TEXT[], 'Source concerns company.', 'never', TRUE),
  ('concerns_project', 'Concerns project', NULL, ARRAY[]::TEXT[], ARRAY['project','initiative']::TEXT[], 'Source concerns project.', 'never', TRUE),
  ('handled_by', 'Handled by', NULL, ARRAY[]::TEXT[], ARRAY['contact','user']::TEXT[], 'Source handled by target.', 'never', TRUE),
  ('has_action_item', 'Has action item', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has action item.', 'never', TRUE),
  ('has_decision', 'Has decision', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has decision.', 'never', TRUE),
  ('has_commitment', 'Has commitment', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has commitment.', 'never', TRUE),
  ('has_field', 'Has field', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source has canonical field.', 'deterministic_only', TRUE),
  ('supports_fact', 'Supports fact', NULL, ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source supports fact.', 'deterministic_only', TRUE),
  ('blocks', 'Blocks', 'blocked_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source blocks target.', 'never', TRUE),
  ('blocked_by', 'Blocked by', 'blocks', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is blocked by target.', 'never', TRUE),
  ('supersedes', 'Supersedes', 'superseded_by', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source supersedes target.', 'deterministic_only', TRUE),
  ('superseded_by', 'Superseded by', 'supersedes', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is superseded by target.', 'deterministic_only', TRUE),
  ('derived_from', 'Derived from', 'source_of', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source derived from target.', 'deterministic_only', TRUE),
  ('source_of', 'Source of', 'derived_from', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Source is source of target.', 'deterministic_only', TRUE),
  ('linked_to', 'Linked to', 'linked_to', ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'Explicit linked object relationship.', 'deterministic_only', TRUE),
  ('has_attendee', 'Has attendee', NULL, ARRAY['calendar_event']::TEXT[], ARRAY['contact']::TEXT[], 'Calendar event has exact contact attendee.', 'deterministic_only', TRUE)
ON CONFLICT (relationship_type) DO UPDATE SET
  label = EXCLUDED.label,
  inverse_relationship_type = EXCLUDED.inverse_relationship_type,
  allowed_source_types = EXCLUDED.allowed_source_types,
  allowed_target_types = EXCLUDED.allowed_target_types,
  description = EXCLUDED.description,
  auto_confirm_policy = EXCLUDED.auto_confirm_policy,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_relationship_type_definition
SET
  created_source_at = COALESCE(created_source_at, '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts'
WHERE relationship_type IN ('assigned_to', 'attached_to', 'attachment_of', 'belongs_to', 'billed_to', 'blocked_by', 'blocks', 'concerns_company', 'concerns_person', 'concerns_project', 'contained_in', 'contains', 'created_by', 'derived_from', 'handled_by', 'has_action_item', 'has_attachment', 'has_attendee', 'has_commitment', 'has_decision', 'has_field', 'issued_by', 'linked_to', 'mentioned_by', 'mentions', 'owned_by', 'paid_by', 'paid_to', 'payout_to', 'received_from', 'related_to', 'sent_by', 'sent_to', 'signed_by', 'source_of', 'submitted_to', 'superseded_by', 'supersedes', 'supports_fact');

-- provenance-source: apps/core/src/migrations/20260509_object_layer_finalization_hardening_v1.ts
INSERT INTO pg_temp.sara_reference_seed_relationship_type_definition (
  relationship_type,
  label,
  inverse_relationship_type,
  allowed_source_types,
  allowed_target_types,
  description,
  auto_confirm_policy,
  is_active
) VALUES
  (
    'attached_to',
    'Attached to',
    'attachment_of',
    ARRAY['email_message']::TEXT[],
    ARRAY['asset']::TEXT[],
    'Email message has an attached asset.',
    'deterministic_only',
    TRUE
  ),
  (
    'attachment_of',
    'Attachment of',
    'attached_to',
    ARRAY['asset']::TEXT[],
    ARRAY['email_message']::TEXT[],
    'Asset is an attachment of an email message.',
    'deterministic_only',
    TRUE
  ),
  (
    'has_attachment',
    'Has attachment',
    'attachment_of',
    ARRAY['email_message']::TEXT[],
    ARRAY['asset']::TEXT[],
    'Compatibility alias for email-to-asset attachment relationships.',
    'deterministic_only',
    TRUE
  ),
  (
    'linked_to',
    'Linked to',
    'linked_to',
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[],
    'Explicit linked object relationship.',
    'deterministic_only',
    TRUE
  ),
  (
    'has_attendee',
    'Has attendee',
    NULL,
    ARRAY['calendar_event']::TEXT[],
    ARRAY['contact']::TEXT[],
    'Calendar event has exact contact attendee.',
    'deterministic_only',
    TRUE
  )
ON CONFLICT (relationship_type) DO UPDATE SET
  label = EXCLUDED.label,
  inverse_relationship_type = EXCLUDED.inverse_relationship_type,
  allowed_source_types = EXCLUDED.allowed_source_types,
  allowed_target_types = EXCLUDED.allowed_target_types,
  description = EXCLUDED.description,
  auto_confirm_policy = EXCLUDED.auto_confirm_policy,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_relationship_type_definition
SET
  created_source_at = COALESCE(created_source_at, '2026-05-09T00:00:01.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-09T00:00:01.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260509_object_layer_finalization_hardening_v1.ts'
WHERE relationship_type IN ('attached_to', 'attachment_of', 'has_attachment', 'has_attendee', 'linked_to');
-- seed-payload-end: relationship_type_definition

INSERT INTO public.relationship_type_definition (relationship_type, label, inverse_relationship_type, allowed_source_types, allowed_target_types, description, auto_confirm_policy, is_active, created_at, updated_at)
SELECT
  expected.relationship_type,
  expected.label,
  expected.inverse_relationship_type,
  expected.allowed_source_types,
  expected.allowed_target_types,
  expected.description,
  expected.auto_confirm_policy,
  expected.is_active,
  expected.created_source_at,
  expected.updated_source_at
FROM pg_temp.sara_reference_seed_relationship_type_definition AS expected
ORDER BY expected.relationship_type
ON CONFLICT (relationship_type) DO NOTHING;

DO $sara_verify_relationship_type_definition$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_relationship_type_definition AS expected
  LEFT JOIN public.relationship_type_definition AS actual USING (relationship_type)
  WHERE actual.relationship_type IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
      actual.relationship_type,
      actual.label,
      actual.inverse_relationship_type,
      actual.allowed_source_types,
      actual.allowed_target_types,
      actual.description,
      actual.auto_confirm_policy,
      actual.is_active,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      expected.relationship_type,
      expected.label,
      expected.inverse_relationship_type,
      expected.allowed_source_types,
      expected.allowed_target_types,
      expected.description,
      expected.auto_confirm_policy,
      expected.is_active,
      expected.created_source_at,
      expected.updated_source_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for relationship_type_definition: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_relationship_type_definition$;

-- seed-payload-begin: context_pack_recipe
CREATE TEMP TABLE sara_reference_seed_context_pack_recipe (

  recipe_key TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  allowed_object_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_schema_profiles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  include_projection BOOLEAN NOT NULL DEFAULT TRUE,
  include_fields BOOLEAN NOT NULL DEFAULT TRUE,
  include_items BOOLEAN NOT NULL DEFAULT TRUE,
  include_verified_snippets BOOLEAN NOT NULL DEFAULT TRUE,
  include_evidence BOOLEAN NOT NULL DEFAULT TRUE,
  include_relationships BOOLEAN NOT NULL DEFAULT FALSE,
  include_relation_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_memory_candidates BOOLEAN NOT NULL DEFAULT FALSE,
  include_source_map BOOLEAN NOT NULL DEFAULT FALSE,
  include_full_source_text BOOLEAN NOT NULL DEFAULT FALSE,
  max_related_objects INTEGER NOT NULL DEFAULT 0,
  max_snippets INTEGER,
  max_segments INTEGER,
  source_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_filter JSONB NOT NULL DEFAULT '{}'::jsonb,
  runtime_defaults JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_source_at TIMESTAMPTZ,
  updated_source_at TIMESTAMPTZ,
  final_source_path TEXT
) ON COMMIT DROP;

-- provenance-source: apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts
INSERT INTO pg_temp.sara_reference_seed_context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  ('object_overview_pack', 'General object overview for agents and UI.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, 0, 10, 10, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('answerability_pack', 'Answerability gates and missing context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, TRUE, FALSE, 0, 10, 20, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('document_exact_answer_pack', 'Document exact-answer context without default full source.', ARRAY['asset']::TEXT[], ARRAY['asset.pdf.v1','document.invoice.v1','document.refund_request.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 5, 20, 40, '{"raw_source_default":false,"requires_detail_tool_for_full_text":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('document_fact_extraction_pack', 'Document fact extraction context.', ARRAY['asset']::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 5, 30, 60, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('reply_enablement_pack', 'Email reply enablement context.', ARRAY['email_message','email_thread']::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('task_execution_pack', 'Task execution planning context.', ARRAY['task']::TEXT[], ARRAY['task.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('crm_identity_pack', 'CRM identity context.', ARRAY['contact','company']::TEXT[], ARRAY['contact.identity.v1','company.identity.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 20, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('prompt_1_gate_pack', 'Prompt 1 metadata-only gate input.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, FALSE, FALSE, TRUE, FALSE, TRUE, FALSE, 0, 10, 10, '{"raw_source_default":false,"prompt_1_no_tools":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('prompt_2_enrichment_pack', 'Prompt 2 read-only enrichment planning context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 20, 30, 80, '{"raw_source_default":false,"source_tools_allowed":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('ui_inspector_pack', 'Object AI Workbench inspector payload.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, 20, 30, 80, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE),
  ('search_result_pack', 'Compact search result context.', ARRAY[]::TEXT[], ARRAY[]::TEXT[], TRUE, TRUE, FALSE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, 0, 5, 0, '{"raw_source_default":false}'::jsonb, '{}'::jsonb, '{}'::jsonb, TRUE)
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_context_pack_recipe
SET
  created_source_at = COALESCE(created_source_at, '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-07T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260507_object_intelligence_graph_v1.ts'
WHERE recipe_key IN ('answerability_pack', 'crm_identity_pack', 'document_exact_answer_pack', 'document_fact_extraction_pack', 'object_overview_pack', 'prompt_1_gate_pack', 'prompt_2_enrichment_pack', 'reply_enablement_pack', 'search_result_pack', 'task_execution_pack', 'ui_inspector_pack');

-- provenance-source: apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts
INSERT INTO pg_temp.sara_reference_seed_context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  ('initiative_execution_pack', 'Initiative/goal/deliverable deterministic execution context.', ARRAY['initiative','initiative_goal','initiative_deliverable']::TEXT[], ARRAY['initiative.execution.v1','initiative_goal.execution.v1','initiative_deliverable.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 20, 30, 60, '{"raw_source_default":false,"detail_tool_required_for_final_strategy":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE),
  ('proposal_review_pack', 'AI proposal review context without proposal body by default.', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false,"detail_tool_required_before_accept_or_execute":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE),
  ('agent_todo_execution_pack', 'Agent todo execution context without live prompt execution.', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false,"detail_tool_required_before_execution_guidance":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE)
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_context_pack_recipe
SET
  created_source_at = COALESCE(created_source_at, '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-09T00:00:00.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260509_object_layer_all_object_finish_v1.ts'
WHERE recipe_key IN ('agent_todo_execution_pack', 'initiative_execution_pack', 'proposal_review_pack');

-- provenance-source: apps/core/src/migrations/20260509_object_layer_finalization_hardening_v1.ts
INSERT INTO pg_temp.sara_reference_seed_context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  (
    'prompt_1_compiler_pack',
    'Prompt 1 object-local compiler input without cross-object tools or full raw source by default.',
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[],
    TRUE,
    TRUE,
    TRUE,
    TRUE,
    TRUE,
    FALSE,
    TRUE,
    FALSE,
    TRUE,
    FALSE,
    0,
    20,
    40,
    '{"raw_source_default":false,"prompt_1_no_tools":true,"mode":"compiler_mode"}'::jsonb,
    '{}'::jsonb,
    '{"runtime":"prompt_1","mode":"compiler_mode"}'::jsonb,
    TRUE
  )
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

UPDATE pg_temp.sara_reference_seed_context_pack_recipe
SET
  created_source_at = COALESCE(created_source_at, '2026-05-09T00:00:01.000Z'::TIMESTAMPTZ),
  updated_source_at = '2026-05-09T00:00:01.000Z'::TIMESTAMPTZ,
  final_source_path = 'apps/core/src/migrations/20260509_object_layer_finalization_hardening_v1.ts'
WHERE recipe_key IN ('prompt_1_compiler_pack');
-- seed-payload-end: context_pack_recipe

INSERT INTO public.context_pack_recipe (id, recipe_key, purpose, allowed_object_types, allowed_schema_profiles, include_projection, include_fields, include_items, include_verified_snippets, include_evidence, include_relationships, include_relation_candidates, include_memory_candidates, include_source_map, include_full_source_text, max_related_objects, max_snippets, max_segments, source_policy, field_filter, runtime_defaults, is_active, created_at, updated_at)
SELECT
  extensions.uuid_generate_v5(
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
      'getsara.pro/database-baseline/v1/context_pack_recipe/' || expected.recipe_key
    ),
  expected.recipe_key,
  expected.purpose,
  expected.allowed_object_types,
  expected.allowed_schema_profiles,
  expected.include_projection,
  expected.include_fields,
  expected.include_items,
  expected.include_verified_snippets,
  expected.include_evidence,
  expected.include_relationships,
  expected.include_relation_candidates,
  expected.include_memory_candidates,
  expected.include_source_map,
  expected.include_full_source_text,
  expected.max_related_objects,
  expected.max_snippets,
  expected.max_segments,
  expected.source_policy,
  expected.field_filter,
  expected.runtime_defaults,
  expected.is_active,
  expected.created_source_at,
  expected.updated_source_at
FROM pg_temp.sara_reference_seed_context_pack_recipe AS expected
ORDER BY expected.recipe_key
ON CONFLICT (recipe_key) DO NOTHING;

DO $sara_verify_context_pack_recipe$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*) INTO mismatch_count
  FROM pg_temp.sara_reference_seed_context_pack_recipe AS expected
  LEFT JOIN public.context_pack_recipe AS actual USING (recipe_key)
  WHERE actual.recipe_key IS NULL
    OR expected.created_source_at IS NULL
    OR expected.updated_source_at IS NULL
    OR expected.final_source_path IS NULL
    OR ROW(
      actual.id,
      actual.recipe_key,
      actual.purpose,
      actual.allowed_object_types,
      actual.allowed_schema_profiles,
      actual.include_projection,
      actual.include_fields,
      actual.include_items,
      actual.include_verified_snippets,
      actual.include_evidence,
      actual.include_relationships,
      actual.include_relation_candidates,
      actual.include_memory_candidates,
      actual.include_source_map,
      actual.include_full_source_text,
      actual.max_related_objects,
      actual.max_snippets,
      actual.max_segments,
      actual.source_policy,
      actual.field_filter,
      actual.runtime_defaults,
      actual.is_active,
      actual.created_at,
      actual.updated_at
    ) IS DISTINCT FROM ROW(
      extensions.uuid_generate_v5(
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8'::UUID,
          'getsara.pro/database-baseline/v1/context_pack_recipe/' || expected.recipe_key
        ),
      expected.recipe_key,
      expected.purpose,
      expected.allowed_object_types,
      expected.allowed_schema_profiles,
      expected.include_projection,
      expected.include_fields,
      expected.include_items,
      expected.include_verified_snippets,
      expected.include_evidence,
      expected.include_relationships,
      expected.include_relation_candidates,
      expected.include_memory_candidates,
      expected.include_source_map,
      expected.include_full_source_text,
      expected.max_related_objects,
      expected.max_snippets,
      expected.max_segments,
      expected.source_policy,
      expected.field_filter,
      expected.runtime_defaults,
      expected.is_active,
      expected.created_source_at,
      expected.updated_source_at
    );

  IF mismatch_count <> 0 THEN
    RAISE EXCEPTION
      'reference seed mismatch for context_pack_recipe: % row(s)',
      mismatch_count;
  END IF;
END;
$sara_verify_context_pack_recipe$;

-- folded-rows-begin: schema-v1-baseline-2026-10-05
-- Global rows inserted by the 61 Flyway migrations folded into this
-- baseline, captured from the governed fresh build and frozen (ids and timestamps included) so a
-- fresh install is deterministic. Registered clusters already hold their own copies of these rows.
INSERT INTO public.agent_subprocess_budget_policy (id, scope, tenant_id, enabled, per_subprocess_input_tokens, per_subprocess_output_tokens, per_subprocess_tool_calls, per_subprocess_cost_micros, parent_session_input_tokens, parent_session_output_tokens, parent_session_tool_calls, parent_session_cost_micros, source_revision, created_by, created_at, updated_at) VALUES ('8da3a4f3-692d-44aa-8ebf-492c8421a584', 'platform', NULL, true, 120000, 24000, 32, 250000, 480000, 96000, 128, 1000000, 'act-03-gate-1-subprocess-parent-budget-v1', 'migration:V20260921011000__agent_subprocess_budget_policy', '2026-10-05 09:01:20.331051+00', '2026-10-05 09:01:20.331051+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('30f52e11-d808-4418-82be-3c3dc6c400d5', 'platform', NULL, 'deepseek', NULL, 'deepseek-flash', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 6000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('9aaff3ae-64c4-4883-bddd-7d3a2fe257ca', 'platform', NULL, 'deepseek', NULL, 'deepseek-flash', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 300000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('91bd4710-d074-4a86-998f-f7f46921f1e7', 'platform', NULL, 'deepseek', NULL, 'deepseek-flash', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 1200000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('acc1af44-025d-4a42-9d6f-c3529c94824c', 'platform', NULL, 'deepseek', NULL, 'deepseek-flash', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 1200000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('c51e45d9-f3a8-4095-9633-fb354d7c5a6c', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 6000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('b3bfc273-6776-4d1f-b641-0f8caad28521', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 300000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('660c02c2-ee90-4c2b-be14-1571869178f8', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 1200000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('23dc13a8-0f90-453f-a63c-11544bcfa66f', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-flash', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 1200000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('ff08445d-246f-43b9-b314-126f99f55c19', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'cached_input_tokens', 'token', 'USD', 44000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('149eeac8-6e77-4398-9dd5-b3b660389cfd', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'input_tokens', 'token', 'USD', 1320000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('9a7e253a-1c7e-44a8-a134-205c3e9c3269', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'output_tokens', 'token', 'USD', 3960000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.ai_pricing_version (id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by, created_at) VALUES ('908d92b5-9366-47c8-8785-b8825ab97754', 'platform', NULL, 'deepseek', NULL, 'deepseek-v4-pro', 'deepseek_chat_completions', 'usage_total', 'token', 'USD', 3960000, 1000000, '2026-09-29 04:30:00+00', '2027-09-29 00:00:00+00', 'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration', '2026-10-05 09:01:24.830938+00');
INSERT INTO public.contact_retention_schedule (id, next_due_at, lease_owner, lease_until, last_success_at, last_failed_at) VALUES ('contacts.purge', '2026-10-05 09:01:17.653244+00', NULL, NULL, NULL, NULL);
INSERT INTO public.relationship_type_definition (relationship_type, label, inverse_relationship_type, allowed_source_types, allowed_target_types, description, auto_confirm_policy, is_active, created_at, updated_at) VALUES ('board_field_relation', 'Board field relation', NULL, '{}', '{}', 'Confirmed value of a BRD3 relation field; the field it was entered through is named by object_relationship.entity_field_definition_id.', 'never', true, '2026-10-05 09:01:21.30495+00', '2026-10-05 09:01:21.30495+00');
-- folded-rows-end: schema-v1-baseline-2026-10-05
