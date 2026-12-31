-- Nr22: late read bindings need a durability barrier after their lifecycle carrier was flushed.
-- v5 permits only a session-intent group without fabricated lifecycle drafts. Older readers
-- reject this version instead of acknowledging intents they cannot deliver. No grants/RLS change.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.chat_runtime_bookkeeping_outbox
  DROP CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check;
ALTER TABLE public.chat_runtime_bookkeeping_outbox
  ADD CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check
  CHECK (COALESCE(jsonb_typeof(payload_json) = 'object'
    AND jsonb_typeof(payload_json -> 'drafts') = 'array'
    AND payload_json -> 'context' ->> 'sourceType' = 'chat'
    AND (
      (payload_json ->> 'version' IN ('1', '2', '3', '4')
        AND jsonb_array_length(payload_json -> 'drafts') > 0)
      OR (payload_json ->> 'version' = '5'
        AND jsonb_array_length(payload_json -> 'drafts') = 0
        AND jsonb_typeof(payload_json -> 'context' -> 'brokerSessionUpdates') = 'array'
        AND jsonb_array_length(payload_json -> 'context' -> 'brokerSessionUpdates') > 0)
    ), false)) NOT VALID;
