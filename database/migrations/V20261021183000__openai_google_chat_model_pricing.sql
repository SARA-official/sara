-- Paid Standard synchronous API prices for exact OpenAI-compatible chat model IDs observed
-- in Demo's stored provider catalogs on 2026-10-21. Additive only: no historical snapshots or
-- price rows are changed, and models without exact official public chat pricing stay unknown.
--
-- Official sources retrieved 2026-10-21:
--   OpenAI per-model pages: https://developers.openai.com/api/docs/models/{model-id}
--   OpenAI rate table:      https://developers.openai.com/api/docs/pricing
--   Google model IDs:       https://ai.google.dev/gemini-api/docs/models
--   Google rate table:      https://ai.google.dev/gemini-api/docs/pricing
-- Each row carries provider_public plus a dated model-specific source_revision. OpenAI snapshots
-- below appear in the cited alias model page's Snapshots list; no family-name extrapolation is used.
-- Google ListModels returns models/<id>, while its official pricing/OpenAI-compatible docs spell
-- <id>; the one-prefix observed/accounted ID is preserved here so exact pricing lookup can match.
--
-- Prices are USD micros per 1,000,000 tokens. output includes reasoning/thinking tokens. The
-- cached_input_tokens SKU exists only where the official page publishes a cache rate. GPT-5.6/6
-- cache_creation_input_tokens uses the documented default 30-minute cache-write price; this path
-- does not request 12-hour retention. gpt-audio rows include the separately published audio input
-- and output SKUs. gpt-audio-mini has no public audio-token rate on its model page, so only its
-- published text token rows are present and audio use remains cost-unknown.
--
-- For >272K OpenAI and >200K Google prompt tiers, the unconditioned row is the conservative upper
-- band used by the unchanged pre-egress reservation function; a conditioned lower row gives exact
-- settlement at or below the threshold. Text/image chat is the current adapter request surface.
-- Google audio/cache-storage and specialized Live/TTS/image/video/tool request charges are omitted
-- because this openai_chat_completions adapter does not emit the required modality/storage/request
-- dimensions. Search-preview models are omitted because their separately billed search request is
-- not an emitted settlement component; seeding token rows alone would underreport real cost.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.ai_pricing_version NO FORCE ROW LEVEL SECURITY;

CREATE TEMP TABLE openai_google_chat_price_seed (
  id uuid NOT NULL,
  resolved_provider text NOT NULL,
  exact_model text NOT NULL,
  sku text NOT NULL,
  rate_micros bigint NOT NULL,
  prompt_tokens_min bigint,
  prompt_tokens_max bigint,
  source_revision text NOT NULL,
  effective_until timestamptz NOT NULL DEFAULT timestamptz '9999-12-31 23:59:59+00'
) ON COMMIT DROP;

INSERT INTO openai_google_chat_price_seed (
  id, resolved_provider, exact_model, sku, rate_micros,
  prompt_tokens_min, prompt_tokens_max, source_revision
)
VALUES
  ('10000000-0000-4000-8000-000000000001'::uuid, 'openai', 'chat-latest', 'input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:chat-latest'), -- https://developers.openai.com/api/docs/models/chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000002'::uuid, 'openai', 'chat-latest', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:chat-latest'), -- https://developers.openai.com/api/docs/models/chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000003'::uuid, 'openai', 'chat-latest', 'output_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:chat-latest'), -- https://developers.openai.com/api/docs/models/chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000004'::uuid, 'openai', 'chat-latest', 'usage_total', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:chat-latest'), -- https://developers.openai.com/api/docs/models/chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000005'::uuid, 'openai', 'gpt-3.5-turbo', 'input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000006'::uuid, 'openai', 'gpt-3.5-turbo', 'output_tokens', 1500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000007'::uuid, 'openai', 'gpt-3.5-turbo', 'usage_total', 1500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000008'::uuid, 'openai', 'gpt-3.5-turbo-0125', 'input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000009'::uuid, 'openai', 'gpt-3.5-turbo-0125', 'output_tokens', 1500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000010'::uuid, 'openai', 'gpt-3.5-turbo-0125', 'usage_total', 1500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-3-5-turbo'), -- https://developers.openai.com/api/docs/models/gpt-3-5-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000014'::uuid, 'openai', 'gpt-4', 'input_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000015'::uuid, 'openai', 'gpt-4', 'output_tokens', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000016'::uuid, 'openai', 'gpt-4', 'usage_total', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000017'::uuid, 'openai', 'gpt-4-0613', 'input_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000018'::uuid, 'openai', 'gpt-4-0613', 'output_tokens', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000019'::uuid, 'openai', 'gpt-4-0613', 'usage_total', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4'), -- https://developers.openai.com/api/docs/models/gpt-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000020'::uuid, 'openai', 'gpt-4-turbo', 'input_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000021'::uuid, 'openai', 'gpt-4-turbo', 'output_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000022'::uuid, 'openai', 'gpt-4-turbo', 'usage_total', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000023'::uuid, 'openai', 'gpt-4-turbo-2024-04-09', 'input_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000024'::uuid, 'openai', 'gpt-4-turbo-2024-04-09', 'output_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000025'::uuid, 'openai', 'gpt-4-turbo-2024-04-09', 'usage_total', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-turbo'), -- https://developers.openai.com/api/docs/models/gpt-4-turbo; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000026'::uuid, 'openai', 'gpt-4.1', 'input_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000027'::uuid, 'openai', 'gpt-4.1', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000028'::uuid, 'openai', 'gpt-4.1', 'output_tokens', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000029'::uuid, 'openai', 'gpt-4.1', 'usage_total', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000030'::uuid, 'openai', 'gpt-4.1-2025-04-14', 'input_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000031'::uuid, 'openai', 'gpt-4.1-2025-04-14', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000032'::uuid, 'openai', 'gpt-4.1-2025-04-14', 'output_tokens', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000033'::uuid, 'openai', 'gpt-4.1-2025-04-14', 'usage_total', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1'), -- https://developers.openai.com/api/docs/models/gpt-4-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000034'::uuid, 'openai', 'gpt-4.1-mini', 'input_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000035'::uuid, 'openai', 'gpt-4.1-mini', 'cached_input_tokens', 100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000036'::uuid, 'openai', 'gpt-4.1-mini', 'output_tokens', 1600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000037'::uuid, 'openai', 'gpt-4.1-mini', 'usage_total', 1600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000038'::uuid, 'openai', 'gpt-4.1-mini-2025-04-14', 'input_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000039'::uuid, 'openai', 'gpt-4.1-mini-2025-04-14', 'cached_input_tokens', 100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000040'::uuid, 'openai', 'gpt-4.1-mini-2025-04-14', 'output_tokens', 1600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000041'::uuid, 'openai', 'gpt-4.1-mini-2025-04-14', 'usage_total', 1600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-mini'), -- https://developers.openai.com/api/docs/models/gpt-4-1-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000042'::uuid, 'openai', 'gpt-4.1-nano', 'input_tokens', 100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000043'::uuid, 'openai', 'gpt-4.1-nano', 'cached_input_tokens', 25000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000044'::uuid, 'openai', 'gpt-4.1-nano', 'output_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000045'::uuid, 'openai', 'gpt-4.1-nano', 'usage_total', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000046'::uuid, 'openai', 'gpt-4.1-nano-2025-04-14', 'input_tokens', 100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000047'::uuid, 'openai', 'gpt-4.1-nano-2025-04-14', 'cached_input_tokens', 25000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000048'::uuid, 'openai', 'gpt-4.1-nano-2025-04-14', 'output_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000049'::uuid, 'openai', 'gpt-4.1-nano-2025-04-14', 'usage_total', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4-1-nano'), -- https://developers.openai.com/api/docs/models/gpt-4-1-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000050'::uuid, 'openai', 'gpt-4o', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000051'::uuid, 'openai', 'gpt-4o', 'cached_input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000052'::uuid, 'openai', 'gpt-4o', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000053'::uuid, 'openai', 'gpt-4o', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000054'::uuid, 'openai', 'gpt-4o-2024-08-06', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000055'::uuid, 'openai', 'gpt-4o-2024-08-06', 'cached_input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000056'::uuid, 'openai', 'gpt-4o-2024-08-06', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000057'::uuid, 'openai', 'gpt-4o-2024-08-06', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000058'::uuid, 'openai', 'gpt-4o-2024-11-20', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000059'::uuid, 'openai', 'gpt-4o-2024-11-20', 'cached_input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000060'::uuid, 'openai', 'gpt-4o-2024-11-20', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000061'::uuid, 'openai', 'gpt-4o-2024-11-20', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o'), -- https://developers.openai.com/api/docs/models/gpt-4o; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000062'::uuid, 'openai', 'gpt-4o-2024-05-13', 'input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-2024-05-13'), -- https://developers.openai.com/api/docs/models/gpt-4o-2024-05-13; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000063'::uuid, 'openai', 'gpt-4o-2024-05-13', 'output_tokens', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-2024-05-13'), -- https://developers.openai.com/api/docs/models/gpt-4o-2024-05-13; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000064'::uuid, 'openai', 'gpt-4o-2024-05-13', 'usage_total', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-2024-05-13'), -- https://developers.openai.com/api/docs/models/gpt-4o-2024-05-13; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000065'::uuid, 'openai', 'gpt-4o-mini', 'input_tokens', 150000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000066'::uuid, 'openai', 'gpt-4o-mini', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000067'::uuid, 'openai', 'gpt-4o-mini', 'output_tokens', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000068'::uuid, 'openai', 'gpt-4o-mini', 'usage_total', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000069'::uuid, 'openai', 'gpt-4o-mini-2024-07-18', 'input_tokens', 150000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000070'::uuid, 'openai', 'gpt-4o-mini-2024-07-18', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000071'::uuid, 'openai', 'gpt-4o-mini-2024-07-18', 'output_tokens', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000072'::uuid, 'openai', 'gpt-4o-mini-2024-07-18', 'usage_total', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-4o-mini'), -- https://developers.openai.com/api/docs/models/gpt-4o-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000073'::uuid, 'openai', 'gpt-5', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000074'::uuid, 'openai', 'gpt-5', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000075'::uuid, 'openai', 'gpt-5', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000076'::uuid, 'openai', 'gpt-5', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000077'::uuid, 'openai', 'gpt-5-2025-08-07', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000078'::uuid, 'openai', 'gpt-5-2025-08-07', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000079'::uuid, 'openai', 'gpt-5-2025-08-07', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000080'::uuid, 'openai', 'gpt-5-2025-08-07', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5'), -- https://developers.openai.com/api/docs/models/gpt-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000081'::uuid, 'openai', 'gpt-5-chat-latest', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000082'::uuid, 'openai', 'gpt-5-chat-latest', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000083'::uuid, 'openai', 'gpt-5-chat-latest', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000084'::uuid, 'openai', 'gpt-5-chat-latest', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000085'::uuid, 'openai', 'gpt-5-mini', 'input_tokens', 250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000086'::uuid, 'openai', 'gpt-5-mini', 'cached_input_tokens', 25000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000087'::uuid, 'openai', 'gpt-5-mini', 'output_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000088'::uuid, 'openai', 'gpt-5-mini', 'usage_total', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000089'::uuid, 'openai', 'gpt-5-mini-2025-08-07', 'input_tokens', 250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000090'::uuid, 'openai', 'gpt-5-mini-2025-08-07', 'cached_input_tokens', 25000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000091'::uuid, 'openai', 'gpt-5-mini-2025-08-07', 'output_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000092'::uuid, 'openai', 'gpt-5-mini-2025-08-07', 'usage_total', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000093'::uuid, 'openai', 'gpt-5-nano', 'input_tokens', 50000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000094'::uuid, 'openai', 'gpt-5-nano', 'cached_input_tokens', 5000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000095'::uuid, 'openai', 'gpt-5-nano', 'output_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000096'::uuid, 'openai', 'gpt-5-nano', 'usage_total', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000097'::uuid, 'openai', 'gpt-5-nano-2025-08-07', 'input_tokens', 50000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000098'::uuid, 'openai', 'gpt-5-nano-2025-08-07', 'cached_input_tokens', 5000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000099'::uuid, 'openai', 'gpt-5-nano-2025-08-07', 'output_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000100'::uuid, 'openai', 'gpt-5-nano-2025-08-07', 'usage_total', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000101'::uuid, 'openai', 'gpt-5.1', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000102'::uuid, 'openai', 'gpt-5.1', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000103'::uuid, 'openai', 'gpt-5.1', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000104'::uuid, 'openai', 'gpt-5.1', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000105'::uuid, 'openai', 'gpt-5.1-2025-11-13', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000106'::uuid, 'openai', 'gpt-5.1-2025-11-13', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000107'::uuid, 'openai', 'gpt-5.1-2025-11-13', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000108'::uuid, 'openai', 'gpt-5.1-2025-11-13', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1'), -- https://developers.openai.com/api/docs/models/gpt-5-1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000109'::uuid, 'openai', 'gpt-5.1-chat-latest', 'input_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-1-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000110'::uuid, 'openai', 'gpt-5.1-chat-latest', 'cached_input_tokens', 125000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-1-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000111'::uuid, 'openai', 'gpt-5.1-chat-latest', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-1-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000112'::uuid, 'openai', 'gpt-5.1-chat-latest', 'usage_total', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-1-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-1-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000113'::uuid, 'openai', 'gpt-5.2', 'input_tokens', 1750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000114'::uuid, 'openai', 'gpt-5.2', 'cached_input_tokens', 175000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000115'::uuid, 'openai', 'gpt-5.2', 'output_tokens', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000116'::uuid, 'openai', 'gpt-5.2', 'usage_total', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000117'::uuid, 'openai', 'gpt-5.2-2025-12-11', 'input_tokens', 1750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000118'::uuid, 'openai', 'gpt-5.2-2025-12-11', 'cached_input_tokens', 175000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000119'::uuid, 'openai', 'gpt-5.2-2025-12-11', 'output_tokens', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000120'::uuid, 'openai', 'gpt-5.2-2025-12-11', 'usage_total', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2'), -- https://developers.openai.com/api/docs/models/gpt-5-2; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000121'::uuid, 'openai', 'gpt-5.2-chat-latest', 'input_tokens', 1750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-2-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000122'::uuid, 'openai', 'gpt-5.2-chat-latest', 'cached_input_tokens', 175000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-2-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000123'::uuid, 'openai', 'gpt-5.2-chat-latest', 'output_tokens', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-2-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000124'::uuid, 'openai', 'gpt-5.2-chat-latest', 'usage_total', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-2-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-2-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000125'::uuid, 'openai', 'gpt-5.3-chat-latest', 'input_tokens', 1750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-3-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-3-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000126'::uuid, 'openai', 'gpt-5.3-chat-latest', 'cached_input_tokens', 175000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-3-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-3-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000127'::uuid, 'openai', 'gpt-5.3-chat-latest', 'output_tokens', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-3-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-3-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000128'::uuid, 'openai', 'gpt-5.3-chat-latest', 'usage_total', 14000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-3-chat-latest'), -- https://developers.openai.com/api/docs/models/gpt-5-3-chat-latest; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000129'::uuid, 'openai', 'gpt-5.4', 'input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000130'::uuid, 'openai', 'gpt-5.4', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000131'::uuid, 'openai', 'gpt-5.4', 'output_tokens', 22500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000132'::uuid, 'openai', 'gpt-5.4', 'usage_total', 22500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000001'::uuid, 'openai', 'gpt-5.4', 'input_tokens', 2500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000002'::uuid, 'openai', 'gpt-5.4', 'cached_input_tokens', 250000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000003'::uuid, 'openai', 'gpt-5.4', 'output_tokens', 15000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000133'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000134'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000135'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'output_tokens', 22500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000136'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'usage_total', 22500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000004'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'input_tokens', 2500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000005'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'cached_input_tokens', 250000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000006'::uuid, 'openai', 'gpt-5.4-2026-03-05', 'output_tokens', 15000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-4:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-4; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000137'::uuid, 'openai', 'gpt-5.4-mini', 'input_tokens', 750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000138'::uuid, 'openai', 'gpt-5.4-mini', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000139'::uuid, 'openai', 'gpt-5.4-mini', 'output_tokens', 4500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000140'::uuid, 'openai', 'gpt-5.4-mini', 'usage_total', 4500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000141'::uuid, 'openai', 'gpt-5.4-mini-2026-03-17', 'input_tokens', 750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000142'::uuid, 'openai', 'gpt-5.4-mini-2026-03-17', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000143'::uuid, 'openai', 'gpt-5.4-mini-2026-03-17', 'output_tokens', 4500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000144'::uuid, 'openai', 'gpt-5.4-mini-2026-03-17', 'usage_total', 4500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-mini'), -- https://developers.openai.com/api/docs/models/gpt-5-4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000145'::uuid, 'openai', 'gpt-5.4-nano', 'input_tokens', 200000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000146'::uuid, 'openai', 'gpt-5.4-nano', 'cached_input_tokens', 20000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000147'::uuid, 'openai', 'gpt-5.4-nano', 'output_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000148'::uuid, 'openai', 'gpt-5.4-nano', 'usage_total', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000149'::uuid, 'openai', 'gpt-5.4-nano-2026-03-17', 'input_tokens', 200000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000150'::uuid, 'openai', 'gpt-5.4-nano-2026-03-17', 'cached_input_tokens', 20000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000151'::uuid, 'openai', 'gpt-5.4-nano-2026-03-17', 'output_tokens', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000152'::uuid, 'openai', 'gpt-5.4-nano-2026-03-17', 'usage_total', 1250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-4-nano'), -- https://developers.openai.com/api/docs/models/gpt-5-4-nano; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000153'::uuid, 'openai', 'gpt-5.5', 'input_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000154'::uuid, 'openai', 'gpt-5.5', 'cached_input_tokens', 1000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000155'::uuid, 'openai', 'gpt-5.5', 'output_tokens', 45000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000156'::uuid, 'openai', 'gpt-5.5', 'usage_total', 45000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000007'::uuid, 'openai', 'gpt-5.5', 'input_tokens', 5000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000008'::uuid, 'openai', 'gpt-5.5', 'cached_input_tokens', 500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000009'::uuid, 'openai', 'gpt-5.5', 'output_tokens', 30000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000157'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'input_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000158'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'cached_input_tokens', 1000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000159'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'output_tokens', 45000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000160'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'usage_total', 45000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-5:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000010'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'input_tokens', 5000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000011'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'cached_input_tokens', 500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000012'::uuid, 'openai', 'gpt-5.5-2026-04-23', 'output_tokens', 30000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-5:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-5; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000161'::uuid, 'openai', 'gpt-5.6-luna', 'input_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000162'::uuid, 'openai', 'gpt-5.6-luna', 'cached_input_tokens', 40000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000163'::uuid, 'openai', 'gpt-5.6-luna', 'cache_write_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000164'::uuid, 'openai', 'gpt-5.6-luna', 'output_tokens', 1799999::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000165'::uuid, 'openai', 'gpt-5.6-luna', 'usage_total', 1799999::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000013'::uuid, 'openai', 'gpt-5.6-luna', 'input_tokens', 200000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000014'::uuid, 'openai', 'gpt-5.6-luna', 'cached_input_tokens', 20000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000015'::uuid, 'openai', 'gpt-5.6-luna', 'cache_write_input_tokens', 250000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000016'::uuid, 'openai', 'gpt-5.6-luna', 'output_tokens', 1200000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000166'::uuid, 'openai', 'gpt-5.6-sol', 'input_tokens', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000167'::uuid, 'openai', 'gpt-5.6-sol', 'cached_input_tokens', 800000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000168'::uuid, 'openai', 'gpt-5.6-sol', 'cache_write_input_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000169'::uuid, 'openai', 'gpt-5.6-sol', 'output_tokens', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000170'::uuid, 'openai', 'gpt-5.6-sol', 'usage_total', 30000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000017'::uuid, 'openai', 'gpt-5.6-sol', 'input_tokens', 4000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000018'::uuid, 'openai', 'gpt-5.6-sol', 'cached_input_tokens', 400000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000019'::uuid, 'openai', 'gpt-5.6-sol', 'cache_write_input_tokens', 5000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000020'::uuid, 'openai', 'gpt-5.6-sol', 'output_tokens', 20000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000171'::uuid, 'openai', 'gpt-5.6-terra', 'input_tokens', 4000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000172'::uuid, 'openai', 'gpt-5.6-terra', 'cached_input_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000173'::uuid, 'openai', 'gpt-5.6-terra', 'cache_write_input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000174'::uuid, 'openai', 'gpt-5.6-terra', 'output_tokens', 18000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000175'::uuid, 'openai', 'gpt-5.6-terra', 'usage_total', 18000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000021'::uuid, 'openai', 'gpt-5.6-terra', 'input_tokens', 2000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000022'::uuid, 'openai', 'gpt-5.6-terra', 'cached_input_tokens', 200000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000023'::uuid, 'openai', 'gpt-5.6-terra', 'cache_write_input_tokens', 2500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000024'::uuid, 'openai', 'gpt-5.6-terra', 'output_tokens', 12000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-5-6-terra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-5-6-terra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000176'::uuid, 'openai', 'gpt-6-astra', 'input_tokens', 20000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-astra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000177'::uuid, 'openai', 'gpt-6-astra', 'cached_input_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-astra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000178'::uuid, 'openai', 'gpt-6-astra', 'cache_write_input_tokens', 25000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-astra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000179'::uuid, 'openai', 'gpt-6-astra', 'output_tokens', 75000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-astra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000180'::uuid, 'openai', 'gpt-6-astra', 'usage_total', 75000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-astra:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000025'::uuid, 'openai', 'gpt-6-astra', 'input_tokens', 10000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-astra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000026'::uuid, 'openai', 'gpt-6-astra', 'cached_input_tokens', 1000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-astra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000027'::uuid, 'openai', 'gpt-6-astra', 'cache_write_input_tokens', 12500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-astra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000028'::uuid, 'openai', 'gpt-6-astra', 'output_tokens', 50000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-astra:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-astra; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000181'::uuid, 'openai', 'gpt-6-luna', 'input_tokens', 200000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000182'::uuid, 'openai', 'gpt-6-luna', 'cached_input_tokens', 20000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000183'::uuid, 'openai', 'gpt-6-luna', 'cache_write_input_tokens', 250000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000184'::uuid, 'openai', 'gpt-6-luna', 'output_tokens', 750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000185'::uuid, 'openai', 'gpt-6-luna', 'usage_total', 750000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-luna:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000029'::uuid, 'openai', 'gpt-6-luna', 'input_tokens', 100000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000030'::uuid, 'openai', 'gpt-6-luna', 'cached_input_tokens', 10000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000031'::uuid, 'openai', 'gpt-6-luna', 'cache_write_input_tokens', 125000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000032'::uuid, 'openai', 'gpt-6-luna', 'output_tokens', 500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-luna:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-luna; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000186'::uuid, 'openai', 'gpt-6-sol', 'input_tokens', 4000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000187'::uuid, 'openai', 'gpt-6-sol', 'cached_input_tokens', 400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000188'::uuid, 'openai', 'gpt-6-sol', 'cache_write_input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000189'::uuid, 'openai', 'gpt-6-sol', 'output_tokens', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000190'::uuid, 'openai', 'gpt-6-sol', 'usage_total', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000033'::uuid, 'openai', 'gpt-6-sol', 'input_tokens', 2000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000034'::uuid, 'openai', 'gpt-6-sol', 'cached_input_tokens', 200000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000035'::uuid, 'openai', 'gpt-6-sol', 'cache_write_input_tokens', 2500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000036'::uuid, 'openai', 'gpt-6-sol', 'output_tokens', 10000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000191'::uuid, 'openai', 'gpt-6.1-sol', 'input_tokens', 4000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000192'::uuid, 'openai', 'gpt-6.1-sol', 'cached_input_tokens', 200000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000193'::uuid, 'openai', 'gpt-6.1-sol', 'cache_write_input_tokens', 5000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000194'::uuid, 'openai', 'gpt-6.1-sol', 'output_tokens', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000195'::uuid, 'openai', 'gpt-6.1-sol', 'usage_total', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:long-context-conservative'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000037'::uuid, 'openai', 'gpt-6.1-sol', 'input_tokens', 2000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000038'::uuid, 'openai', 'gpt-6.1-sol', 'cached_input_tokens', 100000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000039'::uuid, 'openai', 'gpt-6.1-sol', 'cache_write_input_tokens', 2500000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000040'::uuid, 'openai', 'gpt-6.1-sol', 'output_tokens', 10000000::bigint, 0::bigint, 272000::bigint, 'openai-model-pricing-2026-10-21:gpt-6-1-sol:prompt-0-272000'), -- https://developers.openai.com/api/docs/models/gpt-6-1-sol; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000196'::uuid, 'openai', 'gpt-audio', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000197'::uuid, 'openai', 'gpt-audio', 'audio_input_tokens', 32000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000198'::uuid, 'openai', 'gpt-audio', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000199'::uuid, 'openai', 'gpt-audio', 'audio_output_tokens', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000200'::uuid, 'openai', 'gpt-audio', 'usage_total', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000201'::uuid, 'openai', 'gpt-audio-2025-08-28', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000202'::uuid, 'openai', 'gpt-audio-2025-08-28', 'audio_input_tokens', 32000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000203'::uuid, 'openai', 'gpt-audio-2025-08-28', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000204'::uuid, 'openai', 'gpt-audio-2025-08-28', 'audio_output_tokens', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000205'::uuid, 'openai', 'gpt-audio-2025-08-28', 'usage_total', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000206'::uuid, 'openai', 'gpt-audio-1.5', 'input_tokens', 2500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000207'::uuid, 'openai', 'gpt-audio-1.5', 'audio_input_tokens', 32000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000208'::uuid, 'openai', 'gpt-audio-1.5', 'output_tokens', 10000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000209'::uuid, 'openai', 'gpt-audio-1.5', 'audio_output_tokens', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000210'::uuid, 'openai', 'gpt-audio-1.5', 'usage_total', 64000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio'), -- https://developers.openai.com/api/docs/models/gpt-audio; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000211'::uuid, 'openai', 'gpt-audio-mini', 'input_tokens', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000212'::uuid, 'openai', 'gpt-audio-mini', 'output_tokens', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000213'::uuid, 'openai', 'gpt-audio-mini', 'usage_total', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000214'::uuid, 'openai', 'gpt-audio-mini-2025-10-06', 'input_tokens', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000215'::uuid, 'openai', 'gpt-audio-mini-2025-10-06', 'output_tokens', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000216'::uuid, 'openai', 'gpt-audio-mini-2025-10-06', 'usage_total', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000217'::uuid, 'openai', 'gpt-audio-mini-2025-12-15', 'input_tokens', 600000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000218'::uuid, 'openai', 'gpt-audio-mini-2025-12-15', 'output_tokens', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000219'::uuid, 'openai', 'gpt-audio-mini-2025-12-15', 'usage_total', 2400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:gpt-audio-mini-text-only'), -- https://developers.openai.com/api/docs/models/gpt-audio-mini-text-only; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000220'::uuid, 'openai', 'o1', 'input_tokens', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000221'::uuid, 'openai', 'o1', 'cached_input_tokens', 7500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000222'::uuid, 'openai', 'o1', 'output_tokens', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000223'::uuid, 'openai', 'o1', 'usage_total', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000224'::uuid, 'openai', 'o1-2024-12-17', 'input_tokens', 15000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000225'::uuid, 'openai', 'o1-2024-12-17', 'cached_input_tokens', 7500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000226'::uuid, 'openai', 'o1-2024-12-17', 'output_tokens', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000227'::uuid, 'openai', 'o1-2024-12-17', 'usage_total', 60000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o1'), -- https://developers.openai.com/api/docs/models/o1; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000228'::uuid, 'openai', 'o3', 'input_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000229'::uuid, 'openai', 'o3', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000230'::uuid, 'openai', 'o3', 'output_tokens', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000231'::uuid, 'openai', 'o3', 'usage_total', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000232'::uuid, 'openai', 'o3-2025-04-16', 'input_tokens', 2000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000233'::uuid, 'openai', 'o3-2025-04-16', 'cached_input_tokens', 500000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000234'::uuid, 'openai', 'o3-2025-04-16', 'output_tokens', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000235'::uuid, 'openai', 'o3-2025-04-16', 'usage_total', 8000000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3'), -- https://developers.openai.com/api/docs/models/o3; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000236'::uuid, 'openai', 'o3-mini', 'input_tokens', 1100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000237'::uuid, 'openai', 'o3-mini', 'cached_input_tokens', 550000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000238'::uuid, 'openai', 'o3-mini', 'output_tokens', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000239'::uuid, 'openai', 'o3-mini', 'usage_total', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000240'::uuid, 'openai', 'o3-mini-2025-01-31', 'input_tokens', 1100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000241'::uuid, 'openai', 'o3-mini-2025-01-31', 'cached_input_tokens', 550000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000242'::uuid, 'openai', 'o3-mini-2025-01-31', 'output_tokens', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000243'::uuid, 'openai', 'o3-mini-2025-01-31', 'usage_total', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o3-mini'), -- https://developers.openai.com/api/docs/models/o3-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000244'::uuid, 'openai', 'o4-mini', 'input_tokens', 1100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000245'::uuid, 'openai', 'o4-mini', 'cached_input_tokens', 275000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000246'::uuid, 'openai', 'o4-mini', 'output_tokens', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000247'::uuid, 'openai', 'o4-mini', 'usage_total', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000248'::uuid, 'openai', 'o4-mini-2025-04-16', 'input_tokens', 1100000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000249'::uuid, 'openai', 'o4-mini-2025-04-16', 'cached_input_tokens', 275000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000250'::uuid, 'openai', 'o4-mini-2025-04-16', 'output_tokens', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000251'::uuid, 'openai', 'o4-mini-2025-04-16', 'usage_total', 4400000::bigint, NULL, NULL, 'openai-model-pricing-2026-10-21:o4-mini'), -- https://developers.openai.com/api/docs/models/o4-mini; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000252'::uuid, 'google', 'models/gemini-4-argon', 'input_tokens', 2000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-4-argon'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000253'::uuid, 'google', 'models/gemini-4-argon', 'cached_input_tokens', 100000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-4-argon'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000254'::uuid, 'google', 'models/gemini-4-argon', 'output_tokens', 10000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-4-argon'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000255'::uuid, 'google', 'models/gemini-4-argon', 'usage_total', 10000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-4-argon'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000256'::uuid, 'google', 'models/gemini-3.8-flash', 'input_tokens', 750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-8-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000257'::uuid, 'google', 'models/gemini-3.8-flash', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-8-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000258'::uuid, 'google', 'models/gemini-3.8-flash', 'output_tokens', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-8-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000259'::uuid, 'google', 'models/gemini-3.8-flash', 'usage_total', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-8-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000260'::uuid, 'google', 'models/gemini-3.6-flash', 'input_tokens', 750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-6-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000261'::uuid, 'google', 'models/gemini-3.6-flash', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-6-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000262'::uuid, 'google', 'models/gemini-3.6-flash', 'output_tokens', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-6-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000263'::uuid, 'google', 'models/gemini-3.6-flash', 'usage_total', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-6-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000264'::uuid, 'google', 'models/gemini-3.5-flash-lite', 'input_tokens', 300000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash-lite'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000265'::uuid, 'google', 'models/gemini-3.5-flash-lite', 'cached_input_tokens', 30000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash-lite'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000266'::uuid, 'google', 'models/gemini-3.5-flash-lite', 'output_tokens', 2500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash-lite'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000267'::uuid, 'google', 'models/gemini-3.5-flash-lite', 'usage_total', 2500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash-lite'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000268'::uuid, 'google', 'models/gemini-3.1-flash-lite', 'input_tokens', 250000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000269'::uuid, 'google', 'models/gemini-3.1-flash-lite', 'cached_input_tokens', 25000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000270'::uuid, 'google', 'models/gemini-3.1-flash-lite', 'output_tokens', 1500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000271'::uuid, 'google', 'models/gemini-3.1-flash-lite', 'usage_total', 1500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000272'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'input_tokens', 4000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000273'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'cached_input_tokens', 400000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000274'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'output_tokens', 18000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000275'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'usage_total', 18000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000041'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'input_tokens', 2000000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000042'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'cached_input_tokens', 200000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000043'::uuid, 'google', 'models/gemini-3.1-pro-preview', 'output_tokens', 12000000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000276'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'input_tokens', 4000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000277'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'cached_input_tokens', 400000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000278'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'output_tokens', 18000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000279'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'usage_total', 18000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000044'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'input_tokens', 2000000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000045'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'cached_input_tokens', 200000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000046'::uuid, 'google', 'models/gemini-3.1-pro-preview-customtools', 'output_tokens', 12000000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-3-1-pro-preview:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000280'::uuid, 'google', 'models/gemini-3-flash-preview', 'input_tokens', 500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-flash-preview-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000281'::uuid, 'google', 'models/gemini-3-flash-preview', 'cached_input_tokens', 50000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-flash-preview-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000282'::uuid, 'google', 'models/gemini-3-flash-preview', 'output_tokens', 3000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-flash-preview-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000283'::uuid, 'google', 'models/gemini-3-flash-preview', 'usage_total', 3000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-flash-preview-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000284'::uuid, 'google', 'models/gemini-2.5-pro', 'input_tokens', 2500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000285'::uuid, 'google', 'models/gemini-2.5-pro', 'cached_input_tokens', 250000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000286'::uuid, 'google', 'models/gemini-2.5-pro', 'output_tokens', 15000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000287'::uuid, 'google', 'models/gemini-2.5-pro', 'usage_total', 15000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:long-context-conservative'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000047'::uuid, 'google', 'models/gemini-2.5-pro', 'input_tokens', 1250000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000048'::uuid, 'google', 'models/gemini-2.5-pro', 'cached_input_tokens', 125000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('e0000000-0000-4000-8000-000000000049'::uuid, 'google', 'models/gemini-2.5-pro', 'output_tokens', 10000000::bigint, 0::bigint, 200000::bigint, 'google-gemini-pricing-2026-10-21:gemini-2-5-pro:prompt-0-200000'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000288'::uuid, 'google', 'models/gemini-2.5-flash', 'input_tokens', 300000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000289'::uuid, 'google', 'models/gemini-2.5-flash', 'cached_input_tokens', 30000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000290'::uuid, 'google', 'models/gemini-2.5-flash', 'output_tokens', 2500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000291'::uuid, 'google', 'models/gemini-2.5-flash', 'usage_total', 2500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000292'::uuid, 'google', 'models/gemini-2.5-flash-lite', 'input_tokens', 100000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000293'::uuid, 'google', 'models/gemini-2.5-flash-lite', 'cached_input_tokens', 10000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000294'::uuid, 'google', 'models/gemini-2.5-flash-lite', 'output_tokens', 400000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000295'::uuid, 'google', 'models/gemini-2.5-flash-lite', 'usage_total', 400000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-2-5-flash-lite-text'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000296'::uuid, 'google', 'models/gemini-3.7-flash', 'input_tokens', 750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-7-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000297'::uuid, 'google', 'models/gemini-3.7-flash', 'cached_input_tokens', 75000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-7-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000298'::uuid, 'google', 'models/gemini-3.7-flash', 'output_tokens', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-7-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000299'::uuid, 'google', 'models/gemini-3.7-flash', 'usage_total', 3750000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-7-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000300'::uuid, 'google', 'models/gemini-3.5-flash', 'input_tokens', 1500000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000301'::uuid, 'google', 'models/gemini-3.5-flash', 'cached_input_tokens', 150000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000302'::uuid, 'google', 'models/gemini-3.5-flash', 'output_tokens', 9000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash'), -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21
  ('10000000-0000-4000-8000-000000000303'::uuid, 'google', 'models/gemini-3.5-flash', 'usage_total', 9000000::bigint, NULL, NULL, 'google-gemini-pricing-2026-10-21:gemini-3-5-flash'); -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21

-- The official page publishes later higher rates for these models. Close the current rows at the
-- published boundary so a future missing row fails closed instead of silently using a stale rate.
UPDATE openai_google_chat_price_seed
SET effective_until = timestamptz '2026-12-01 00:00:00+00'
WHERE exact_model = 'models/gemini-4-argon'; -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21

UPDATE openai_google_chat_price_seed
SET effective_until = timestamptz '2027-01-01 00:00:00+00'
WHERE exact_model IN (
  'models/gemini-3.6-flash',
  'models/gemini-3.7-flash',
  'models/gemini-3.8-flash'
); -- https://ai.google.dev/gemini-api/docs/pricing; retrieved 2026-10-21

INSERT INTO public.ai_pricing_version (
  id, scope, tenant_id, resolved_provider, credential_alias, exact_model, protocol, sku, unit,
  currency, rate_micros, unit_quantity, prompt_tokens_min, prompt_tokens_max,
  effective_from, effective_until, source_kind, source_revision, created_by
)
SELECT seed.id, 'platform', NULL, seed.resolved_provider, NULL, seed.exact_model,
  'openai_chat_completions', seed.sku, 'token', 'USD', seed.rate_micros, 1000000,
  seed.prompt_tokens_min, seed.prompt_tokens_max,
  timestamptz '2026-10-21 18:30:00+00', seed.effective_until,
  'provider_public', seed.source_revision, 'schema-v1-migration'
FROM openai_google_chat_price_seed AS seed
WHERE NOT EXISTS (
  SELECT 1
  FROM public.ai_pricing_version AS registered
  WHERE registered.scope = 'platform'
    AND registered.tenant_id IS NULL
    AND registered.resolved_provider = seed.resolved_provider
    AND registered.credential_alias IS NULL
    AND registered.exact_model = seed.exact_model
    AND registered.protocol = 'openai_chat_completions'
    AND registered.sku = seed.sku
    AND registered.unit = 'token'
    AND registered.currency = 'USD'
    AND registered.prompt_tokens_min IS NOT DISTINCT FROM seed.prompt_tokens_min
    AND registered.prompt_tokens_max IS NOT DISTINCT FROM seed.prompt_tokens_max
    AND registered.effective_from = timestamptz '2026-10-21 18:30:00+00'
    AND registered.effective_until = seed.effective_until
    AND registered.source_revision = seed.source_revision
)
ON CONFLICT DO NOTHING;

DO $openai_google_chat_pricing_postcheck$
BEGIN
  IF (SELECT count(*)
      FROM public.ai_pricing_version
      WHERE source_kind = 'provider_public'
        AND created_by = 'schema-v1-migration'
        AND protocol = 'openai_chat_completions'
        AND effective_from = timestamptz '2026-10-21 18:30:00+00'
        AND (source_revision LIKE 'openai-model-pricing-2026-10-21:%'
          OR source_revision LIKE 'google-gemini-pricing-2026-10-21:%')) <> 349 THEN
    RAISE EXCEPTION 'OpenAI/Google chat pricing did not land as 349 rows';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM openai_google_chat_price_seed AS expected
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ai_pricing_version AS registered
      WHERE registered.id = expected.id
        AND registered.resolved_provider = expected.resolved_provider
        AND registered.exact_model = expected.exact_model
        AND registered.protocol = 'openai_chat_completions'
        AND registered.sku = expected.sku
        AND registered.unit = 'token'
        AND registered.currency = 'USD'
        AND registered.rate_micros = expected.rate_micros
        AND registered.unit_quantity = 1000000
        AND registered.prompt_tokens_min IS NOT DISTINCT FROM expected.prompt_tokens_min
        AND registered.prompt_tokens_max IS NOT DISTINCT FROM expected.prompt_tokens_max
        AND registered.effective_from = timestamptz '2026-10-21 18:30:00+00'
        AND registered.effective_until = expected.effective_until
        AND registered.source_kind = 'provider_public'
        AND registered.source_revision = expected.source_revision
    )
  ) THEN
    RAISE EXCEPTION 'An exact OpenAI/Google chat model price row is missing or differs';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.ai_pricing_version AS conditioned
    JOIN public.ai_pricing_version AS generic
      ON generic.resolved_provider = conditioned.resolved_provider
     AND generic.exact_model = conditioned.exact_model
     AND generic.protocol = conditioned.protocol
     AND generic.sku = conditioned.sku
     AND generic.prompt_tokens_min IS NULL
     AND generic.prompt_tokens_max IS NULL
     AND generic.effective_from = conditioned.effective_from
    WHERE conditioned.effective_from = timestamptz '2026-10-21 18:30:00+00'
      AND conditioned.prompt_tokens_min IS NOT NULL
      AND conditioned.id < generic.id
  ) THEN
    RAISE EXCEPTION 'A conditioned price sorts before its conservative reservation row';
  END IF;
END
$openai_google_chat_pricing_postcheck$;

ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY;
