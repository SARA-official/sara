-- The conversation thinking lookup gets an index its LIKE prefix can use.
--
-- readChatThreadThinking (apps/core/src/ai-runtime/profiles/chatThreadThinking.ts) reads the newest
-- chat.message.created event of one thread:
--   select "event_payload" from "agent_session_pending_event"
--    where "tenant_id" = $1 and "event_type" = $2 and "dedupe_key" like $3
--      and event_payload ? $4 order by "created_at" desc limit $5
-- with $3 = 'chat:user_message:<thread>:%'. The database collation is ICU en_US, so the existing
-- idx_pending_event_chat_message_dedupe_v1 (tenant_id, dedupe_key) serves equality only; the planner
-- walks every chat.message.created row of the tenant and filters (Demo 18.12.2026, read-only:
-- 11,416 rows, 1,917 ms warm; in owner turn b044ac07 6,070 ms and 6,103 blocks read while three
-- parallel tool calls waited on the turn's DB slot; pg_stat_statements queryid 9117098376893328468:
-- 440 calls since 13.12., mean 1,235 ms, max 17,625 ms).
-- text_pattern_ops lets the statement read only the thread's rows. The code escapes the underscore
-- (`chat:user\_message:<thread>:%`; unescaped, `_` is a LIKE wildcard and the fixed prefix stops at
-- 'chat:user') and adds the same prefix as a byte range (`dedupe_key ~>=~ '<prefix>:' AND
-- dedupe_key ~<~ '<prefix>;'`): text_pattern_ge/lt are leakproof, so the range is an index condition
-- under RLS as sara_app even where textlike is not leakproof (Schema V1 without the superuser part of
-- V20261211200000). Result rows (Demo 18.12.2026: 12,434 keys match both patterns, newest choice of
-- 5,560 threads md5 84b6ded2... old, escaped and ranged), RLS and grants are unchanged.
--
-- Reversal: DROP INDEX CONCURRENTLY IF EXISTS public.idx_pending_event_chat_message_dedupe_prefix_v1;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pending_event_chat_message_dedupe_prefix_v1
  ON public.agent_session_pending_event (tenant_id, dedupe_key text_pattern_ops)
  WHERE event_type = 'chat.message.created';
