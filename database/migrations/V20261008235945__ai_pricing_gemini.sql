-- Google Gemini public list prices, Paid Tier, Standard, USD per 1M tokens.
-- Source: https://ai.google.dev/gemini-api/docs/pricing (page states "last updated 2026-10-07 UTC";
-- read twice independently on 2026-10-08, 15:45 and 16:10 UTC, identical):
--   gemini-3.8-flash  input $0.75 / output (incl. thinking) $3.75 / context caching $0.075
--                     through December 31, 2026; $1.50 / $7.50 / $0.15 starting January 1, 2027
--   gemini-3.5-flash  input $1.50 / output (incl. thinking) $9.00 / context caching $0.15
-- The page prices input once per model for every modality, so audio_input_tokens carries the
-- input rate. usage_total carries the highest rate (output): a budget reservation must never
-- undercount. Context-cache storage per hour is not modelled.
--
-- Until this migration no price version existed for provider google, so every Gemini call was
-- settled as cost unknown and never moved the visible daily AI cost limit. The workspace key was
-- on the free tier until billing was activated on 2026-10-08 (about 15:50 UTC), so the windows
-- start at 16:00 UTC that day; earlier calls stay unpriced rather than back-filled. The page
-- does not name a time zone for the 2027-01-01 step; UTC is used. Additive only.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- ai_pricing_version is owned by sara_migration_admin with ENABLE + FORCE RLS and policies only
-- TO sara_app, so the owner's INSERT is refused. Same treatment as the DeepSeek price seed:
-- NO FORCE only (never DISABLE, sara_app stays policy-bound), check the rows, then restore FORCE.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'google', NULL, price.exact_model, 'google_generate_content',
  price.sku, 'token', 'USD', price.rate_micros, 1000000,
  price.effective_from, price.effective_until,
  'provider_public', 'gemini-pricing-2026-10-07', 'schema-v1-migration'
FROM (VALUES
  ('gemini-3.8-flash', 'input_tokens',        750000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-01-01 00:00:00+00'),
  ('gemini-3.8-flash', 'audio_input_tokens',  750000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-01-01 00:00:00+00'),
  ('gemini-3.8-flash', 'cached_input_tokens',  75000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-01-01 00:00:00+00'),
  ('gemini-3.8-flash', 'output_tokens',      3750000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-01-01 00:00:00+00'),
  ('gemini-3.8-flash', 'usage_total',        3750000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-01-01 00:00:00+00'),
  ('gemini-3.8-flash', 'input_tokens',       1500000::bigint, timestamptz '2027-01-01 00:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.8-flash', 'audio_input_tokens', 1500000::bigint, timestamptz '2027-01-01 00:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.8-flash', 'cached_input_tokens', 150000::bigint, timestamptz '2027-01-01 00:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.8-flash', 'output_tokens',      7500000::bigint, timestamptz '2027-01-01 00:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.8-flash', 'usage_total',        7500000::bigint, timestamptz '2027-01-01 00:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.5-flash', 'input_tokens',       1500000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.5-flash', 'audio_input_tokens', 1500000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.5-flash', 'cached_input_tokens', 150000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.5-flash', 'output_tokens',      9000000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00'),
  ('gemini-3.5-flash', 'usage_total',        9000000::bigint, timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00')
) AS price(exact_model, sku, rate_micros, effective_from, effective_until);

DO $gemini_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'gemini-pricing-2026-10-07') <> 15 THEN
    RAISE EXCEPTION 'Gemini 2026-10-07 price versions did not land as fifteen rows';
  END IF;
END
$gemini_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
