SET LOCAL lock_timeout = '2s';

-- Historical reads tokenize every current record before source admission. Keep that exact
-- unweighted document on the canonical row; PostgreSQL refreshes it on every contributing write.
-- Explicit configuration, immutable concatenation and whitespace-only NULL substitution preserve
-- to_tsvector('simple', concat_ws(' ', title, summary_short, summary_long, facts_json::text)).
-- Adding a STORED generated column rewrites this table under an ACCESS EXCLUSIVE lock.
ALTER TABLE public.ai_knowledge_record
  ADD COLUMN historical_search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig,
      coalesce(title, '') || ' ' || coalesce(summary_short, '') || ' ' ||
      coalesce(summary_long, '') || ' ' || coalesce(facts_json::text, ''))
  ) STORED;
