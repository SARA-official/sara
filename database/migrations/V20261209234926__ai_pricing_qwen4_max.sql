-- Qwen4-Max is included in both Alibaba Token Plan editions:
-- https://www.alibabacloud.com/help/en/model-studio/token-plan-product-updates
-- Use the existing subscription accounting rates from V20261017194000.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- Use the existing migration-owner insert path with RLS enabled throughout.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'tokenplan', NULL, 'qwen4-max', 'openai_chat_completions',
  price.sku, 'token', 'USD', 0::bigint, 1000000,
  timestamptz '2026-12-09 23:49:26+00', timestamptz '9999-12-31 23:59:59+00',
  'contract', 'tokenplan-plan-covered-owner-2026-10-17', 'schema-v1-migration'
FROM (VALUES
  ('input_tokens'),
  ('cached_input_tokens'),
  ('cache_write_input_tokens'),
  ('output_tokens'),
  ('usage_total')
) AS price(sku);

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
