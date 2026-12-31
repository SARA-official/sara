-- Decided 2026-12-18 13:11 UTC extends the Token Plan contract
-- (V20261017194000, V20261025170000) to deepseek-v4.1-flash-1214.
-- Token usage remains counted; the covered subscription has zero marginal
-- USD token cost under that contract.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'tokenplan', NULL, 'deepseek-v4.1-flash-1214', 'openai_chat_completions',
  price.sku, 'token', 'USD', 0::bigint, 1000000,
  timestamptz '2026-12-18 13:11:00+00', timestamptz '9999-12-31 23:59:59+00',
  'contract', 'tokenplan-plan-covered-owner-2026-10-17', 'schema-v1-migration'
FROM (VALUES
  ('input_tokens'),
  ('cached_input_tokens'),
  ('cache_write_input_tokens'),
  ('output_tokens'),
  ('usage_total')
) AS price(sku)
ON CONFLICT DO NOTHING;

DO $tokenplan_deepseek_1214_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE exact_model = 'deepseek-v4.1-flash-1214'
        AND resolved_provider = 'tokenplan'
        AND protocol = 'openai_chat_completions'
        AND rate_micros = 0
        AND source_kind = 'contract') <> 5 THEN
    RAISE EXCEPTION 'Token Plan extension must register five zero-rate contract rows for deepseek-v4.1-flash-1214';
  END IF;
END
$tokenplan_deepseek_1214_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
