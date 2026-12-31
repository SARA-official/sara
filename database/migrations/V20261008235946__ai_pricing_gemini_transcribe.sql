-- Google Gemini public list price for gemini-3.5-transcribe, Paid Tier, Standard, USD per 1M
-- tokens. Source: https://ai.google.dev/gemini-api/docs/pricing (page states "last updated
-- 2026-10-07 UTC"; read twice independently on 2026-10-08 16:24 UTC, identical):
--   input  "$2.00 or $0.003/min* (audio)"     output "$12.00 or $0.002/min* (text)"
--   footnote: estimate based on 25 audio tokens per second in and 175 text tokens per minute out.
-- The token rates are recorded; the per-minute figures are the provider's own estimate of the
-- same price and are not a second SKU. audio_input_tokens carries the input rate, usage_total the
-- highest rate (output), as for the other Gemini models.
--
-- Known limit, measured 2026-10-08: this model's answer reports no output token count
-- (usageMetadata has promptTokenCount and totalTokenCount only). The settlement needs input AND
-- output tokens, so a call stays cost-unknown (missing_usage) even with these rows until the
-- output is derived another way. The rows make the reservation price known and are the
-- precondition for any later settlement. Separate file on purpose: the price versions of
-- V20261008235945 are not touched. Additive only.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'google', NULL, 'gemini-3.5-transcribe', 'google_generate_content',
  price.sku, 'token', 'USD', price.rate_micros, 1000000,
  timestamptz '2026-10-08 16:00:00+00', timestamptz '2027-10-08 00:00:00+00',
  'provider_public', 'gemini-transcribe-pricing-2026-10-07', 'schema-v1-migration'
FROM (VALUES
  ('input_tokens',        2000000::bigint),
  ('audio_input_tokens',  2000000::bigint),
  ('output_tokens',      12000000::bigint),
  ('usage_total',        12000000::bigint)
) AS price(sku, rate_micros);

DO $gemini_transcribe_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'gemini-transcribe-pricing-2026-10-07') <> 4 THEN
    RAISE EXCEPTION 'Gemini transcribe price versions did not land as four rows';
  END IF;
END
$gemini_transcribe_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
