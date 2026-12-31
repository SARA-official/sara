SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
ALTER TABLE public.chat_runtime_bookkeeping_outbox
  VALIDATE CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check;
