-- Decided 2026-10-25 16:58 UTC extends the existing Token Plan contract
-- (V20261017194000) to these two exact text models. Token usage remains counted;
-- the covered subscription has zero marginal USD token cost under that contract.
-- Source: https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
-- PAYG reference rates are NOT Token Plan costs and are not inserted here.
-- No chat prices are registered for media models; no historical rows are changed.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- Same migration-owner insert mechanism as V20261017194000: retain enabled RLS
-- and restore FORCE before the transaction completes. No runtime grants change.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'tokenplan', NULL, model.exact_model, 'openai_chat_completions',
  price.sku, 'token', 'USD', 0::bigint, 1000000,
  timestamptz '2026-10-25 16:58:00+00', timestamptz '9999-12-31 23:59:59+00',
  'contract', 'tokenplan-plan-covered-owner-2026-10-17', 'schema-v1-migration'
FROM (VALUES
  ('deepseek-v4-pro-0813'),
  ('deepseek-v4.1-flash-1017')
) AS model(exact_model)
CROSS JOIN (VALUES
  ('input_tokens'),
  ('cached_input_tokens'),
  ('cache_write_input_tokens'),
  ('output_tokens'),
  ('usage_total')
) AS price(sku);

DO $tokenplan_deepseek_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'tokenplan-plan-covered-owner-2026-10-17'
        AND resolved_provider = 'tokenplan'
        AND exact_model IN ('deepseek-v4-pro-0813', 'deepseek-v4.1-flash-1017')
        AND protocol = 'openai_chat_completions'
        AND rate_micros = 0 AND source_kind = 'contract'
        AND effective_from = timestamptz '2026-10-25 16:58:00+00') <> 10 THEN
    RAISE EXCEPTION 'Token Plan extension must register ten zero-rate contract rows for two text models';
  END IF;
END
$tokenplan_deepseek_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
