-- The owner's included TokenPlan account exposes these eleven text model IDs through
-- the OpenAI-compatible chat endpoint. The plan covers token usage at zero USD; the
-- existing accounting SKUs remain present so tokens are still counted. No media IDs
-- are seeded because SARA currently lacks execution transport for those model types.
--
-- Earlier usage remains unpriced. Rows begin at the owner's decision time,
-- 2026-10-17 19:32 UTC, and stay open-ended so a plan-covered price does not lapse
-- into unknown liability.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- ai_pricing_version is owned by sara_migration_admin with ENABLE + FORCE RLS and
-- policies only TO sara_app. Temporarily remove FORCE for this owner-run insert, keep
-- RLS enabled, then restore FORCE as in the existing additive pricing migrations.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'tokenplan', NULL, model.exact_model, 'openai_chat_completions',
  price.sku, 'token', 'USD', 0::bigint, 1000000,
  timestamptz '2026-10-17 19:32:00+00', timestamptz '9999-12-31 23:59:59+00',
  'contract', 'tokenplan-plan-covered-owner-2026-10-17', 'schema-v1-migration'
FROM (VALUES
  ('qwen3.7-max'),
  ('qwen3.7-plus'),
  ('qwen3.6-flash'),
  ('glm-5.2'),
  ('deepseek-v4-pro'),
  ('deepseek-v4-flash-0731'),
  ('qwen3.8-max'),
  ('qwen3.8-flash'),
  ('deepseek-v4.1-flash'),
  ('glm-5.3'),
  ('auto')
) AS model(exact_model)
CROSS JOIN (VALUES
  ('input_tokens'),
  ('cached_input_tokens'),
  ('cache_write_input_tokens'),
  ('output_tokens'),
  ('usage_total')
) AS price(sku);

-- The canonical accounting identity for model-list and key-check requests is one
-- provider_control_plane request_count row per resolved provider.
INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
VALUES ('platform', NULL, 'tokenplan', NULL, 'provider-control-plane', 'provider_control_plane',
  'request_count', 'request', 'USD', 0, 1,
  timestamptz '2026-10-17 19:32:00+00', timestamptz '9999-12-31 23:59:59+00',
  'manual', 'sara-provider-control-free-tokenplan-2026-10-17', 'schema-v1-migration');

DO $tokenplan_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'tokenplan-plan-covered-owner-2026-10-17'
        AND resolved_provider = 'tokenplan'
        AND protocol = 'openai_chat_completions'
        AND rate_micros = 0 AND source_kind = 'contract') <> 55 THEN
    RAISE EXCEPTION 'TokenPlan plan-covered pricing did not land as fifty-five zero-rate rows';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('qwen3.7-max'), ('qwen3.7-plus'), ('qwen3.6-flash'), ('glm-5.2'),
      ('deepseek-v4-pro'), ('deepseek-v4-flash-0731'), ('qwen3.8-max'),
      ('qwen3.8-flash'), ('deepseek-v4.1-flash'), ('glm-5.3'), ('auto')
    ) AS model(exact_model)
    CROSS JOIN (VALUES
      ('input_tokens'), ('cached_input_tokens'), ('cache_write_input_tokens'),
      ('output_tokens'), ('usage_total')
    ) AS price(sku)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.ai_pricing_version AS registered
      WHERE registered.scope = 'platform'
        AND registered.tenant_id IS NULL
        AND registered.resolved_provider = 'tokenplan'
        AND registered.credential_alias IS NULL
        AND registered.exact_model = model.exact_model
        AND registered.protocol = 'openai_chat_completions'
        AND registered.sku = price.sku
        AND registered.unit = 'token'
        AND registered.currency = 'USD'
        AND registered.rate_micros = 0
        AND registered.unit_quantity = 1000000
        AND registered.effective_from = timestamptz '2026-10-17 19:32:00+00'
        AND registered.source_revision = 'tokenplan-plan-covered-owner-2026-10-17'
    )
  ) THEN
    RAISE EXCEPTION 'A TokenPlan model and token SKU combination is missing';
  END IF;
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'sara-provider-control-free-tokenplan-2026-10-17'
        AND resolved_provider = 'tokenplan'
        AND exact_model = 'provider-control-plane'
        AND protocol = 'provider_control_plane'
        AND sku = 'request_count' AND unit = 'request'
        AND rate_micros = 0 AND source_kind = 'manual') <> 1 THEN
    RAISE EXCEPTION 'TokenPlan control-plane price version did not land as one zero-rate row';
  END IF;
END
$tokenplan_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
