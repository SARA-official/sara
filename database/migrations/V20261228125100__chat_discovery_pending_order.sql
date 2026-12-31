-- The worker drains only this tenant's outstanding marks in source order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_discovery_pending_order
  ON public.chat_discovery_pending (tenant_id, completed_at, turn_id);
