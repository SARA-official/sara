-- Qwen is covered by the owner's flat token plan. decided 2026-10-08 (23:04 Vienna):
-- "Token zählen wäre gut. Kosten egal." Every Qwen call is therefore priced 0 USD per call,
-- visibly marked as plan-covered, and its tokens keep being counted.
--
-- Until this migration no price version existed for provider qwen, so every Qwen call was
-- reserved with estimate_quality 'unknown' and settled as unknown liability (missing_price).
-- With these rows a Qwen call is reserved and settled as KNOWN cost 0: it never fails or degrades
-- for a missing price and it adds nothing to the USD budget. It is still subject to the budget
-- decision itself: under an enforcing policy a period whose known spend from OTHER providers
-- already exceeds the limit refuses a Qwen call too, because the reservation authority blocks on
-- the period total, not on the call's own amount. That rule is not changed here.
--
-- Rows: the three Qwen models of the model registry (qwen3.8-max, qwen3.7-plus, qwen3.8-flash)
-- under BOTH protocols Qwen attempts are recorded with -- measured on Demo 2026-10-08:
-- qwen_chat_completions and openai_chat_completions (provider qwen), both in use the same hour --
-- because the price lookup matches the protocol exactly. SKUs are the ones the accounting asks
-- for: usage_total (reservation estimate), input_tokens, cached_input_tokens,
-- cache_write_input_tokens and output_tokens (settlement). Reasoning tokens are part of
-- output_tokens in the settlement and have no SKU of their own; they stay counted in
-- ai_provider_attempt_outcome.reasoning_tokens. Audio SKUs are not seeded: no Qwen attempt
-- reports audio tokens.
-- One more row makes the Qwen provider control plane (model listing, key check) free like the
-- other providers' sara-provider-control-free-v1 rows; it was missing for qwen.
--
-- The table has no descriptive column. The marking is carried by the fields the seeds already
-- use: source_kind 'contract' and source_revision 'qwen-plan-covered-owner-2026-10-08'.
-- The window starts at the hour of the decision and is open-ended (the table requires a finite
-- end; 9999-12-31 as in the control-plane seed): a plan-covered price must not silently lapse
-- into "unknown". Earlier calls stay unpriced rather than back-filled. Additive only.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

-- ai_pricing_version is owned by sara_migration_admin with ENABLE + FORCE RLS and policies only
-- TO sara_app, so the owner's INSERT is refused. Same treatment as the earlier price seeds:
-- NO FORCE only (never DISABLE, sara_app stays policy-bound), check the rows, then restore FORCE.
ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
SELECT 'platform', NULL, 'qwen', NULL, model.exact_model, protocol.protocol,
  price.sku, 'token', 'USD', 0::bigint, 1000000,
  timestamptz '2026-10-08 21:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'contract', 'qwen-plan-covered-owner-2026-10-08', 'schema-v1-migration'
FROM (VALUES ('qwen3.8-max'), ('qwen3.7-plus'), ('qwen3.8-flash')) AS model(exact_model)
CROSS JOIN (VALUES ('qwen_chat_completions'), ('openai_chat_completions')) AS protocol(protocol)
CROSS JOIN (VALUES
  ('input_tokens'),
  ('cached_input_tokens'),
  ('cache_write_input_tokens'),
  ('output_tokens'),
  ('usage_total')
) AS price(sku);

INSERT INTO public.ai_pricing_version (
  scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, effective_from, effective_until, source_kind,
  source_revision, created_by
)
VALUES ('platform', NULL, 'qwen', NULL, 'provider-control-plane', 'provider_control_plane',
  'request_count', 'request', 'USD', 0, 1,
  timestamptz '2026-10-08 21:00:00+00', timestamptz '9999-12-31 23:59:59+00',
  'manual', 'sara-provider-control-free-qwen-2026-10-08', 'schema-v1-migration');

DO $qwen_plan_pricing_postcheck$
BEGIN
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'qwen-plan-covered-owner-2026-10-08'
        AND rate_micros = 0 AND source_kind = 'contract') <> 30 THEN
    RAISE EXCEPTION 'Qwen plan-covered price versions did not land as thirty zero-rate rows';
  END IF;
  IF (SELECT count(*) FROM public.ai_pricing_version
      WHERE source_revision = 'sara-provider-control-free-qwen-2026-10-08'
        AND rate_micros = 0) <> 1 THEN
    RAISE EXCEPTION 'Qwen control-plane price version did not land as one zero-rate row';
  END IF;
END
$qwen_plan_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
