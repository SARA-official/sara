-- Anthropic Claude API public list prices, USD per 1M tokens.
-- Source checked 2026-10-21:
--   https://platform.claude.com/docs/en/about-claude/pricing
-- Rates represented here are base input, output, 5-minute cache write, and cache hit/read.
-- The adapter does not expose a 1-hour cache-write distinction: Anthropic's
-- cache_creation_input_tokens is normalized into cache_write_input_tokens, so this seed uses
-- the current 5-minute request path and deliberately does not add a 1-hour price row.
-- usage_total is the existing reservation SKU and uses the highest represented public rate for
-- each model (output), following the existing Gemini pricing seed's conservative reservation.
-- rate_micros is USD micros per 1,000,000 tokens; unit_quantity is therefore 1,000,000.
--
-- Verified Claude API model IDs (pricing page plus the official model overview/model pages):
--   claude-fable-5, claude-fable-5-1,
--   claude-haiku-4-5-20251001, claude-haiku-5-5,
--   claude-opus-4-5-20251101, claude-opus-4-6, claude-opus-4-7,
--   claude-opus-4-8, claude-opus-5, claude-opus-5-5,
--   claude-sonnet-4-5-20250929, claude-sonnet-4-6,
--   claude-sonnet-5, claude-sonnet-5-5.
-- Official dated-ID mappings checked 2026-10-21:
--   https://platform.claude.com/docs/en/models/haiku-4-5/overview
--     Claude Haiku 4.5 -> claude-haiku-4-5-20251001
--   https://platform.claude.com/docs/en/models/opus-4-5/overview
--     Claude Opus 4.5 -> claude-opus-4-5-20251101
--   https://platform.claude.com/docs/en/models/sonnet-4-5/overview
--     Claude Sonnet 4.5 -> claude-sonnet-4-5-20250929
--
-- Claude Haiku 5.5 publishes separate prices for prompts up to 100,000 tokens and over 100,000
-- tokens. ai_pricing_version has no prompt-token band in its lookup key, and its exclusion
-- constraint forbids overlapping rows for the same provider/model/protocol/SKU/unit/currency
-- window. decided 2026-10-21 selects the higher band so cost is never underreported:
-- "konservativ: Langkontext-Tarif; bei <=100k Prompt-Tokens real niedriger".
-- Its rows carry the ASCII transliteration of that ruling in source_revision. The catalog's
-- content-free identifier constraint permits neither the exact spaces nor the Unicode in the
-- human-readable note, so the exact German phrase remains immediately above.
--
-- These rows activate with this seed. Earlier attempts and historical snapshots stay unpriced.
-- Additive only: no table, policy, ownership, grant, historical-row, or budget behavior changes.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- ai_pricing_version is owned by sara_migration_admin with ENABLE + FORCE RLS and policies only
-- TO sara_app. Temporarily remove FORCE for this owner-run insert, keep RLS enabled, then restore
-- FORCE exactly as the existing additive pricing seeds do.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'anthropic', NULL, price.exact_model, 'anthropic_messages',
  price.sku, 'token', 'USD', price.rate_micros, 1000000,
  timestamptz '2026-10-21 14:25:00+00', timestamptz '9999-12-31 23:59:59+00',
  'provider_public',
  CASE WHEN price.exact_model = 'claude-haiku-5-5'
    THEN 'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
    ELSE 'anthropic-pricing-2026-10-21'
  END,
  'schema-v1-migration'
FROM (VALUES
  ('claude-fable-5',                  'input_tokens',              10000000::bigint),
  ('claude-fable-5',                  'output_tokens',             50000000::bigint),
  ('claude-fable-5',                  'cached_input_tokens',        1000000::bigint),
  ('claude-fable-5',                  'cache_write_input_tokens',  12500000::bigint),
  ('claude-fable-5',                  'usage_total',               50000000::bigint),
  ('claude-fable-5-1',                'input_tokens',              10000000::bigint),
  ('claude-fable-5-1',                'output_tokens',             50000000::bigint),
  ('claude-fable-5-1',                'cached_input_tokens',         250000::bigint),
  ('claude-fable-5-1',                'cache_write_input_tokens',  12500000::bigint),
  ('claude-fable-5-1',                'usage_total',               50000000::bigint),
  ('claude-haiku-4-5-20251001',       'input_tokens',               1000000::bigint),
  ('claude-haiku-4-5-20251001',       'output_tokens',              5000000::bigint),
  ('claude-haiku-4-5-20251001',       'cached_input_tokens',         100000::bigint),
  ('claude-haiku-4-5-20251001',       'cache_write_input_tokens',   1250000::bigint),
  ('claude-haiku-4-5-20251001',       'usage_total',                5000000::bigint),
  ('claude-haiku-5-5',                'input_tokens',                500000::bigint),
  ('claude-haiku-5-5',                'output_tokens',              2500000::bigint),
  ('claude-haiku-5-5',                'cached_input_tokens',          50000::bigint),
  ('claude-haiku-5-5',                'cache_write_input_tokens',    625000::bigint),
  ('claude-haiku-5-5',                'usage_total',                2500000::bigint),
  ('claude-opus-4-5-20251101',        'input_tokens',               5000000::bigint),
  ('claude-opus-4-5-20251101',        'output_tokens',             25000000::bigint),
  ('claude-opus-4-5-20251101',        'cached_input_tokens',         500000::bigint),
  ('claude-opus-4-5-20251101',        'cache_write_input_tokens',   6250000::bigint),
  ('claude-opus-4-5-20251101',        'usage_total',               25000000::bigint),
  ('claude-opus-4-6',                 'input_tokens',               5000000::bigint),
  ('claude-opus-4-6',                 'output_tokens',             25000000::bigint),
  ('claude-opus-4-6',                 'cached_input_tokens',         500000::bigint),
  ('claude-opus-4-6',                 'cache_write_input_tokens',   6250000::bigint),
  ('claude-opus-4-6',                 'usage_total',               25000000::bigint),
  ('claude-opus-4-7',                 'input_tokens',               5000000::bigint),
  ('claude-opus-4-7',                 'output_tokens',             25000000::bigint),
  ('claude-opus-4-7',                 'cached_input_tokens',         500000::bigint),
  ('claude-opus-4-7',                 'cache_write_input_tokens',   6250000::bigint),
  ('claude-opus-4-7',                 'usage_total',               25000000::bigint),
  ('claude-opus-4-8',                 'input_tokens',               5000000::bigint),
  ('claude-opus-4-8',                 'output_tokens',             25000000::bigint),
  ('claude-opus-4-8',                 'cached_input_tokens',         500000::bigint),
  ('claude-opus-4-8',                 'cache_write_input_tokens',   6250000::bigint),
  ('claude-opus-4-8',                 'usage_total',               25000000::bigint),
  ('claude-opus-5',                   'input_tokens',               5000000::bigint),
  ('claude-opus-5',                   'output_tokens',             25000000::bigint),
  ('claude-opus-5',                   'cached_input_tokens',         500000::bigint),
  ('claude-opus-5',                   'cache_write_input_tokens',   6250000::bigint),
  ('claude-opus-5',                   'usage_total',               25000000::bigint),
  ('claude-opus-5-5',                 'input_tokens',               4000000::bigint),
  ('claude-opus-5-5',                 'output_tokens',             20000000::bigint),
  ('claude-opus-5-5',                 'cached_input_tokens',         200000::bigint),
  ('claude-opus-5-5',                 'cache_write_input_tokens',   5000000::bigint),
  ('claude-opus-5-5',                 'usage_total',               20000000::bigint),
  ('claude-sonnet-4-5-20250929',      'input_tokens',               3000000::bigint),
  ('claude-sonnet-4-5-20250929',      'output_tokens',             15000000::bigint),
  ('claude-sonnet-4-5-20250929',      'cached_input_tokens',         300000::bigint),
  ('claude-sonnet-4-5-20250929',      'cache_write_input_tokens',   3750000::bigint),
  ('claude-sonnet-4-5-20250929',      'usage_total',               15000000::bigint),
  ('claude-sonnet-4-6',               'input_tokens',               3000000::bigint),
  ('claude-sonnet-4-6',               'output_tokens',             15000000::bigint),
  ('claude-sonnet-4-6',               'cached_input_tokens',         300000::bigint),
  ('claude-sonnet-4-6',               'cache_write_input_tokens',   3750000::bigint),
  ('claude-sonnet-4-6',               'usage_total',               15000000::bigint),
  ('claude-sonnet-5',                 'input_tokens',               2000000::bigint),
  ('claude-sonnet-5',                 'output_tokens',             10000000::bigint),
  ('claude-sonnet-5',                 'cached_input_tokens',         200000::bigint),
  ('claude-sonnet-5',                 'cache_write_input_tokens',   2500000::bigint),
  ('claude-sonnet-5',                 'usage_total',               10000000::bigint),
  ('claude-sonnet-5-5',               'input_tokens',               2000000::bigint),
  ('claude-sonnet-5-5',               'output_tokens',             10000000::bigint),
  ('claude-sonnet-5-5',               'cached_input_tokens',         100000::bigint),
  ('claude-sonnet-5-5',               'cache_write_input_tokens',   2500000::bigint),
  ('claude-sonnet-5-5',               'usage_total',               10000000::bigint)
) AS price(exact_model, sku, rate_micros)
ON CONFLICT DO NOTHING;

DO $anthropic_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision IN (
          'anthropic-pricing-2026-10-21',
          'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
        )
        AND resolved_provider = 'anthropic'
        AND protocol = 'anthropic_messages'
        AND source_kind = 'provider_public') <> 70 THEN
    RAISE EXCEPTION 'Anthropic 2026-10-21 price versions did not land as seventy rows';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('claude-fable-5'), ('claude-fable-5-1'), ('claude-haiku-4-5-20251001'),
      ('claude-haiku-5-5'),
      ('claude-opus-4-5-20251101'), ('claude-opus-4-6'), ('claude-opus-4-7'),
      ('claude-opus-4-8'), ('claude-opus-5'), ('claude-opus-5-5'),
      ('claude-sonnet-4-5-20250929'), ('claude-sonnet-4-6'),
      ('claude-sonnet-5'), ('claude-sonnet-5-5')
    ) AS model(exact_model)
    CROSS JOIN (VALUES
      ('input_tokens'), ('output_tokens'), ('cached_input_tokens'),
      ('cache_write_input_tokens'), ('usage_total')
    ) AS required(sku)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.ai_pricing_version AS registered
      WHERE registered.scope = 'platform'
        AND registered.tenant_id IS NULL
        AND registered.resolved_provider = 'anthropic'
        AND registered.credential_alias IS NULL
        AND registered.exact_model = model.exact_model
        AND registered.protocol = 'anthropic_messages'
        AND registered.sku = required.sku
        AND registered.unit = 'token'
        AND registered.currency = 'USD'
        AND registered.unit_quantity = 1000000
        AND registered.effective_from = timestamptz '2026-10-21 14:25:00+00'
        AND registered.source_revision = CASE WHEN model.exact_model = 'claude-haiku-5-5'
          THEN 'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
          ELSE 'anthropic-pricing-2026-10-21'
        END
    )
  ) THEN
    RAISE EXCEPTION 'An Anthropic model and token SKU combination is missing';
  END IF;
END
$anthropic_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
