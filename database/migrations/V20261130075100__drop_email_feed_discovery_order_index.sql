-- The feed candidate index showed no production use on Demo (idx_scan 1, our EXPLAIN) and is removed under the card rule.
-- Demo drops it CONCURRENTLY first; this migration only records the removal and is a no-op where the index is absent.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_email_message_feed_candidate_order_v1;
