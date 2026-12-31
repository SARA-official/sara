-- OpenAI public pricing, verified 2026-10-20:
-- https://developers.openai.com/api/docs/models/text-embedding-3-small (Pricing)
-- Standard input: USD0.02 per1M tokens = 20,000 USD-micros per1,000,000 tokens.
-- Add one effective tariff only. Existing usage/cost/reservation snapshots stay unchanged.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- Existing pricing-seed pattern: owner inserts with RLS enabled, then restores FORCE.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
VALUES ('platform', NULL, 'openai', NULL, 'text-embedding-3-small', 'openai_embeddings',
  'input_tokens', 'token', 'USD', 20000, 1000000,
  timestamptz '2026-10-20 00:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'provider_public', 'openai-embedding-small-public-2026-10-20', 'schema-v1-migration');

DO $openai_embedding_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'openai-embedding-small-public-2026-10-20'
        AND resolved_provider = 'openai' AND exact_model = 'text-embedding-3-small'
        AND protocol = 'openai_embeddings' AND sku = 'input_tokens'
        AND unit = 'token' AND currency = 'USD'
        AND rate_micros = 20000 AND unit_quantity = 1000000) <> 1 THEN
    RAISE EXCEPTION 'Expected one OpenAI text-embedding-3-small input-token price';
  END IF;
END
$openai_embedding_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
