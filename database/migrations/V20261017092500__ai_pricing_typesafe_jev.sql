SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- Official https://docs.typesafe.ai/models, reviewed 2026-10-17:
-- Jev1.13/1.14 cost USD42/billion input tokens = USD0.042/million; output is free.
-- Native usage is still reported/counted: zero OUTPUT PRICE never means zero usage.
-- Follow the existing ai_pricing_version seed mechanism (V20261008235959 Qwen),
-- without changing any existing price or tenant policy. Master applies before native egress.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'typesafe', NULL, model.exact_model, 'typesafe_systemone',
  price.sku, 'token', 'USD', price.rate_micros, 1000000,
  timestamptz '2026-10-17 00:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'provider_public', 'typesafe-jev-public-2026-10-17', 'schema-v1-migration'
FROM (VALUES ('jev-1.13.0'), ('jev-1.14.0'), ('jev-latest'), ('jev-preview')) AS model(exact_model)
CROSS JOIN (VALUES
  ('input_tokens', 42000::bigint),
  ('output_tokens', 0::bigint),
  ('usage_total', 42000::bigint)
) AS price(sku, rate_micros);

-- Existing internal provider-control operation accounting contract: one metadata request,
-- no fabricated inference-token usage or claim about a provider-billed catalog tariff.
INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
VALUES ('platform', NULL, 'typesafe', NULL, 'provider-control-plane', 'provider_control_plane',
  'request_count', 'request', 'USD', 0, 1,
  timestamptz '2026-10-17 00:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'manual', 'sara-provider-control-free-typesafe-2026-10-17', 'schema-v1-migration');

DO $typesafe_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'typesafe-jev-public-2026-10-17'
        AND resolved_provider = 'typesafe' AND protocol = 'typesafe_systemone') <> 12 THEN
    RAISE EXCEPTION 'Expected twelve exact TypeSafe Jev native price rows';
  END IF;
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'sara-provider-control-free-typesafe-2026-10-17'
        AND rate_micros = 0) <> 1 THEN
    RAISE EXCEPTION 'Expected one internal TypeSafe control-plane price row';
  END IF;
END
$typesafe_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
