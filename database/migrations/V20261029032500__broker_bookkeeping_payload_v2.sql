-- N19: optional Broker telemetry uses the existing Chat outbox, with an explicit format version.
-- Old consumers reject v2 instead of acknowledging and losing metadata they do not understand.
-- Existing v1 rows, scope/tenant/run FKs, RLS, grants and delivery rules remain unchanged.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.chat_runtime_bookkeeping_outbox
  DROP CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check;
ALTER TABLE public.chat_runtime_bookkeeping_outbox
  ADD CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check
  CHECK (COALESCE(jsonb_typeof(payload_json) = 'object'
    AND payload_json ->> 'version' IN ('1', '2')
    AND jsonb_typeof(payload_json -> 'drafts') = 'array'
    AND jsonb_array_length(payload_json -> 'drafts') > 0
    AND payload_json -> 'context' ->> 'sourceType' = 'chat', false)) NOT VALID;
