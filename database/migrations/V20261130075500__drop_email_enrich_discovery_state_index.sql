-- The enrichment discovery index showed no use on Demo (idx_scan 0, execution time +0.38 percent) and is removed under the card rule.
-- Demo drops it CONCURRENTLY first; this migration only records the removal and is a no-op where the index is absent.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_email_message_enrich_gate_state_v1;
