-- Nr22: retain deferred Broker-session mutation intents in the existing Chat outbox.
-- Old v3 consumers must reject v4 instead of acknowledging session state they cannot replay.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.chat_runtime_bookkeeping_outbox
  DROP CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check;
ALTER TABLE public.chat_runtime_bookkeeping_outbox
  ADD CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check
  CHECK (COALESCE(jsonb_typeof(payload_json) = 'object'
    AND payload_json ->> 'version' IN ('1', '2', '3', '4')
    AND jsonb_typeof(payload_json -> 'drafts') = 'array'
    AND jsonb_array_length(payload_json -> 'drafts') > 0
    AND payload_json -> 'context' ->> 'sourceType' = 'chat', false)) NOT VALID;
