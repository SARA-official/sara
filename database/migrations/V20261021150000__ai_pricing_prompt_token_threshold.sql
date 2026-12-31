-- Generic inclusive prompt-token price bands for the immutable AI price catalog.
--
-- The existing PostgreSQL pre-egress reservation function is deliberately byte-unchanged. It
-- orders equal-precedence price rows by UUID ASC, not by rate. The five existing unconditioned
-- Claude Haiku 5.5 rows remain the conservative long-context reservation prices. The ten new
-- conditioned rows therefore use the reserved top UUID range below, and this migration aborts
-- unless every existing generic row sorts before it. Application settlement shadows the generic
-- row with the matching conditioned row; the unchanged SQL reservation keeps selecting generic.
-- This is a bounded compatibility representation for this correction, not a publishing rule for
-- future tiered prices.
--
-- Claude Haiku 5.5 public prices checked 2026-10-21:
--   https://platform.claude.com/docs/en/about-claude/pricing
-- Up to 100,000 prompt tokens: input $0.10, output $0.50, 5-minute cache write $0.125,
-- cache hit/read $0.01 per million tokens. Over 100,000: input $0.50, output $2.50,
-- 5-minute cache write $0.625, cache hit/read $0.05 per million tokens.
--
-- Historical price rows and cost snapshots are not changed. RLS, policies, owners, grants and
-- the immutable-row trigger remain in place.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

CREATE TEMP TABLE ai_pricing_threshold_function_guard ON COMMIT DROP AS
SELECT
  pg_get_functiondef(procedure.oid) AS definition,
  procedure.prosrc AS source,
  procedure.proowner AS owner_oid,
  procedure.proacl AS acl,
  procedure.prosecdef AS security_definer,
  procedure.proconfig AS configuration,
  procedure.prolang AS language_oid,
  procedure.prorettype AS return_type_oid,
  procedure.proargtypes AS input_argument_types,
  procedure.proallargtypes AS all_argument_types,
  procedure.proargmodes AS argument_modes,
  procedure.proargnames AS argument_names
FROM pg_proc AS procedure
WHERE procedure.oid =
  'public.app_reserve_ai_budget_observe(uuid,uuid,text,text,text,bigint,boolean,timestamptz)'
    ::regprocedure;

-- ai_pricing_version is FORCE RLS and only sara_app policies exist. As with the existing price
-- seeds, remove FORCE for the owner-run prechecks and insert, then restore it in this transaction.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

DO $pricing_threshold_precheck$
DECLARE
  reserved_uuid_floor CONSTANT uuid := 'ffffffff-ffff-ffff-ffff-fffffffffff0';
BEGIN
  IF (SELECT count(*) FROM pg_temp.ai_pricing_threshold_function_guard) <> 1 THEN
    RAISE EXCEPTION 'canonical budget reservation function guard was not captured';
  END IF;

  IF (SELECT count(*)
      FROM public.ai_pricing_version AS price
      WHERE price.scope = 'platform'
        AND price.tenant_id IS NULL
        AND price.resolved_provider = 'anthropic'
        AND price.credential_alias IS NULL
        AND price.exact_model = 'claude-haiku-5-5'
        AND price.protocol = 'anthropic_messages'
        AND price.sku IN (
          'input_tokens', 'output_tokens', 'cached_input_tokens',
          'cache_write_input_tokens', 'usage_total'
        )
        AND price.unit = 'token'
        AND price.currency = 'USD'
        AND price.effective_from = timestamptz '2026-10-21 14:25:00+00'
        AND price.effective_until = timestamptz '9999-12-31 23:59:59+00'
        AND price.source_revision =
          'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
      ) <> 5 THEN
    RAISE EXCEPTION 'the five immutable conservative Claude Haiku 5.5 prices are required';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.ai_pricing_version AS price
    WHERE price.scope = 'platform'
      AND price.tenant_id IS NULL
      AND price.resolved_provider = 'anthropic'
      AND price.credential_alias IS NULL
      AND price.exact_model = 'claude-haiku-5-5'
      AND price.protocol = 'anthropic_messages'
      AND price.sku IN (
        'input_tokens', 'output_tokens', 'cached_input_tokens',
        'cache_write_input_tokens', 'usage_total'
      )
      AND price.unit = 'token'
      AND price.currency = 'USD'
      AND price.effective_from <= timestamptz '2026-10-21 15:00:00+00'
      AND timestamptz '2026-10-21 15:00:00+00' < price.effective_until
      AND price.id >= reserved_uuid_floor
  ) THEN
    RAISE EXCEPTION 'existing Claude Haiku 5.5 UUIDs do not permit conservative ASC selection';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('input_tokens',               500000::bigint),
      ('output_tokens',             2500000::bigint),
      ('cached_input_tokens',         50000::bigint),
      ('cache_write_input_tokens',   625000::bigint),
      ('usage_total',               2500000::bigint)
    ) AS expected(sku, rate_micros)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.ai_pricing_version AS price
      WHERE price.resolved_provider = 'anthropic'
        AND price.exact_model = 'claude-haiku-5-5'
        AND price.protocol = 'anthropic_messages'
        AND price.sku = expected.sku
        AND price.unit = 'token'
        AND price.currency = 'USD'
        AND price.rate_micros = expected.rate_micros
        AND price.unit_quantity = 1000000
        AND price.effective_from = timestamptz '2026-10-21 14:25:00+00'
        AND price.source_revision =
          'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
    )
  ) THEN
    RAISE EXCEPTION 'immutable Claude Haiku 5.5 reservation prices are not the upper band';
  END IF;
END
$pricing_threshold_precheck$;

ALTER TABLE public.ai_pricing_version
  ADD COLUMN prompt_tokens_min bigint,
  ADD COLUMN prompt_tokens_max bigint,
  ADD CONSTRAINT ai_pricing_version_prompt_token_bounds_check CHECK (
    (prompt_tokens_min IS NULL OR prompt_tokens_min >= 0)
    AND (prompt_tokens_max IS NULL OR prompt_tokens_max >= 0)
    AND (
      prompt_tokens_min IS NULL
      OR prompt_tokens_max IS NULL
      OR prompt_tokens_min <= prompt_tokens_max
    )
  );

-- Preserve the original temporal exclusion for unconditioned rows. Conditioned rows may coexist
-- with one generic row, but their time windows and inclusive prompt ranges may not overlap each
-- other within the same exact scope/credential/dimension cohort.
ALTER TABLE public.ai_pricing_version
  DROP CONSTRAINT ai_pricing_version_no_overlapping_windows,
  ADD CONSTRAINT ai_pricing_version_unconditioned_no_overlap EXCLUDE USING gist (
    scope WITH =,
    COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    resolved_provider WITH =,
    COALESCE(credential_alias, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    exact_model WITH =,
    protocol WITH =,
    sku WITH =,
    unit WITH =,
    currency WITH =,
    tstzrange(effective_from, effective_until, '[)') WITH &&
  ) WHERE (prompt_tokens_min IS NULL AND prompt_tokens_max IS NULL),
  ADD CONSTRAINT ai_pricing_version_prompt_token_no_overlap EXCLUDE USING gist (
    scope WITH =,
    COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    resolved_provider WITH =,
    COALESCE(credential_alias, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    exact_model WITH =,
    protocol WITH =,
    sku WITH =,
    unit WITH =,
    currency WITH =,
    tstzrange(effective_from, effective_until, '[)') WITH &&,
    int8range(prompt_tokens_min, prompt_tokens_max, '[]') WITH &&
  ) WHERE (prompt_tokens_min IS NOT NULL OR prompt_tokens_max IS NOT NULL);

COMMENT ON COLUMN public.ai_pricing_version.prompt_tokens_min IS
  'Inclusive prompt-token lower bound. NULL with a non-NULL maximum means no lower bound.';
COMMENT ON COLUMN public.ai_pricing_version.prompt_tokens_max IS
  'Inclusive prompt-token upper bound. NULL with a non-NULL minimum means no upper bound; both bounds NULL is unconditioned.';

INSERT INTO public.ai_pricing_version (
  id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, prompt_tokens_min, prompt_tokens_max,
  effective_from, effective_until, source_kind, source_revision, created_by
)
SELECT
  tier.id, 'platform', NULL, 'anthropic', NULL, 'claude-haiku-5-5',
  'anthropic_messages', tier.sku, 'token', 'USD', tier.rate_micros, 1000000,
  tier.prompt_tokens_min, tier.prompt_tokens_max,
  timestamptz '2026-10-21 15:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'provider_public', tier.source_revision, 'schema-v1-migration'
FROM (VALUES
  ('ffffffff-ffff-ffff-ffff-fffffffffff0'::uuid, 'input_tokens',
    100000::bigint, 0::bigint, 100000::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff1'::uuid, 'input_tokens',
    500000::bigint, 100001::bigint, NULL::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff2'::uuid, 'output_tokens',
    500000::bigint, 0::bigint, 100000::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff3'::uuid, 'output_tokens',
    2500000::bigint, 100001::bigint, NULL::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff4'::uuid, 'cached_input_tokens',
    10000::bigint, 0::bigint, 100000::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff5'::uuid, 'cached_input_tokens',
    50000::bigint, 100001::bigint, NULL::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff6'::uuid, 'cache_write_input_tokens',
    125000::bigint, 0::bigint, 100000::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff7'::uuid, 'cache_write_input_tokens',
    625000::bigint, 100001::bigint, NULL::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff8'::uuid, 'usage_total',
    500000::bigint, 0::bigint, 100000::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000'),
  ('ffffffff-ffff-ffff-ffff-fffffffffff9'::uuid, 'usage_total',
    2500000::bigint, 100001::bigint, NULL::bigint,
    'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus')
) AS tier(id, sku, rate_micros, prompt_tokens_min, prompt_tokens_max, source_revision);

DO $pricing_threshold_postcheck$
DECLARE
  reservation_function regprocedure :=
    'public.app_reserve_ai_budget_observe(uuid,uuid,text,text,text,bigint,boolean,timestamptz)'
      ::regprocedure;
BEGIN
  IF (SELECT count(*)
      FROM public.ai_pricing_version AS price
      WHERE price.resolved_provider = 'anthropic'
        AND price.exact_model = 'claude-haiku-5-5'
        AND price.protocol = 'anthropic_messages'
        AND price.source_revision IN (
          'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-0-100000',
          'anthropic-pricing-2026-10-21:haiku-5-5:prompt-tokens-100001-plus'
        )) <> 10 THEN
    RAISE EXCEPTION 'Claude Haiku 5.5 prompt-token tiers did not land as ten rows';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('input_tokens',               100000::bigint,  500000::bigint),
      ('output_tokens',              500000::bigint, 2500000::bigint),
      ('cached_input_tokens',         10000::bigint,   50000::bigint),
      ('cache_write_input_tokens',   125000::bigint,  625000::bigint),
      ('usage_total',                500000::bigint, 2500000::bigint)
    ) AS expected(sku, lower_rate, upper_rate)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ai_pricing_version AS price
      WHERE price.exact_model = 'claude-haiku-5-5'
        AND price.sku = expected.sku
        AND price.rate_micros = expected.lower_rate
        AND price.prompt_tokens_min = 0
        AND price.prompt_tokens_max = 100000
    ) OR NOT EXISTS (
      SELECT 1 FROM public.ai_pricing_version AS price
      WHERE price.exact_model = 'claude-haiku-5-5'
        AND price.sku = expected.sku
        AND price.rate_micros = expected.upper_rate
        AND price.prompt_tokens_min = 100001
        AND price.prompt_tokens_max IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'Claude Haiku 5.5 prompt-token tier rates or boundaries are incomplete';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('input_tokens'), ('output_tokens'), ('cached_input_tokens'),
      ('cache_write_input_tokens'), ('usage_total')
    ) AS required(sku)
    CROSS JOIN LATERAL (
      SELECT price.prompt_tokens_min, price.prompt_tokens_max,
        price.source_revision
      FROM public.ai_pricing_version AS price
      WHERE price.scope = 'platform'
        AND price.tenant_id IS NULL
        AND price.resolved_provider = 'anthropic'
        AND price.credential_alias IS NULL
        AND price.exact_model = 'claude-haiku-5-5'
        AND price.protocol = 'anthropic_messages'
        AND price.sku = required.sku
        AND price.unit = 'token'
        AND price.currency = 'USD'
        AND price.effective_from <= timestamptz '2026-10-21 15:00:00+00'
        AND timestamptz '2026-10-21 15:00:00+00' < price.effective_until
      ORDER BY price.id
      LIMIT 1
    ) AS selected
    WHERE selected.prompt_tokens_min IS NOT NULL
       OR selected.prompt_tokens_max IS NOT NULL
       OR selected.source_revision <>
         'anthropic-pricing-2026-10-21:konservativ-langkontext-tarif:bis100k-prompt-tokens-real-niedriger'
  ) THEN
    RAISE EXCEPTION 'UUID ASC no longer keeps the generic conservative reservation price first';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_temp.ai_pricing_threshold_function_guard AS guarded
    CROSS JOIN pg_proc AS current
    WHERE current.oid = reservation_function
      AND (
        guarded.definition IS DISTINCT FROM pg_get_functiondef(current.oid)
        OR guarded.source IS DISTINCT FROM current.prosrc
        OR guarded.owner_oid IS DISTINCT FROM current.proowner
        OR guarded.acl IS DISTINCT FROM current.proacl
        OR guarded.security_definer IS DISTINCT FROM current.prosecdef
        OR guarded.configuration IS DISTINCT FROM current.proconfig
        OR guarded.language_oid IS DISTINCT FROM current.prolang
        OR guarded.return_type_oid IS DISTINCT FROM current.prorettype
        OR guarded.input_argument_types IS DISTINCT FROM current.proargtypes
        OR guarded.all_argument_types IS DISTINCT FROM current.proallargtypes
        OR guarded.argument_modes IS DISTINCT FROM current.proargmodes
        OR guarded.argument_names IS DISTINCT FROM current.proargnames
      )
  ) THEN
    RAISE EXCEPTION 'canonical budget reservation function changed';
  END IF;
END
$pricing_threshold_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;

DO $pricing_threshold_protection_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class AS relation
    WHERE relation.oid = 'public.ai_pricing_version'::regclass
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'ai_pricing_version owner or RLS protection changed';
  END IF;
END
$pricing_threshold_protection_postcheck$;
