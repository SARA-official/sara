-- DeepSeek public list prices as of 2026-09-29 (https://api-docs.deepseek.com/quick_start/pricing).
-- Every earlier DeepSeek price version expired 2026-08-24, so calls since then were unpriceable.
-- DeepSeek now bills peak and off-peak (off-peak = half). A price version holds one rate, so this
-- records the PEAK rate: a budget reservation must never undercount. Legacy deepseek-v4-flash is
-- billed at the deepseek-flash price per the provider. Additive only: new versions from now on;
-- the 2026-08-24..now gap stays unpriced rather than back-filled.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- ai_pricing_version is owned by sara_migration_admin with ENABLE + FORCE RLS and policies only
-- TO sara_app, so the owner's INSERT is refused. Same treatment as the BRD3 seeds: NO FORCE only
-- (never DISABLE, sara_app stays policy-bound), read the rows back, then restore FORCE.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'deepseek', NULL, price.exact_model, 'deepseek_chat_completions',
  price.sku, 'token', 'USD', price.rate_micros, 1000000,
  timestamptz '2026-09-29 04:30:00+00', timestamptz '2027-09-29 00:00:00+00',
  'provider_public', 'deepseek-pricing-2026-09-29-peak', 'schema-v1-migration'
FROM (VALUES
  ('deepseek-flash', 'cached_input_tokens', 6000::bigint),
  ('deepseek-flash', 'input_tokens', 300000::bigint),
  ('deepseek-flash', 'output_tokens', 1200000::bigint),
  ('deepseek-flash', 'usage_total', 1200000::bigint),
  ('deepseek-v4-flash', 'cached_input_tokens', 6000::bigint),
  ('deepseek-v4-flash', 'input_tokens', 300000::bigint),
  ('deepseek-v4-flash', 'output_tokens', 1200000::bigint),
  ('deepseek-v4-flash', 'usage_total', 1200000::bigint),
  ('deepseek-v4-pro', 'cached_input_tokens', 44000::bigint),
  ('deepseek-v4-pro', 'input_tokens', 1320000::bigint),
  ('deepseek-v4-pro', 'output_tokens', 3960000::bigint),
  ('deepseek-v4-pro', 'usage_total', 3960000::bigint)
) AS price(exact_model, sku, rate_micros);

DO $deepseek_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'deepseek-pricing-2026-09-29-peak') <> 12 THEN
    RAISE EXCEPTION 'DeepSeek 2026-09-29 price versions did not land as twelve rows';
  END IF;
END
$deepseek_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
