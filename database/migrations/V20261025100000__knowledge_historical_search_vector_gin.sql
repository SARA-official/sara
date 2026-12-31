-- Historical search filters this stored vector, rather than the older title/summary
-- expression indexed by idx_ai_knowledge_record_search_gin. Keep the partial
-- predicate identical to KnowledgeRetrievalService.searchHistorical.
-- Additive only; the maintainer applies this migration through the Schema V1 train.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_ai_knowledge_record_historical_search_current_gin
  ON public.ai_knowledge_record USING gin (historical_search_vector)
  WHERE is_current = true AND invalidated_at IS NULL;
