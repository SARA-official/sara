-- Separate scan from the preceding ACCESS EXCLUSIVE constraint replacement.
-- Flyway commits the NOT VALID replacement first; validation takes its own weaker lock.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
ALTER TABLE public.chat_runtime_bookkeeping_outbox
  VALIDATE CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check;
