-- Retire the unused partial GIN expression index on atomic_unit.
-- Demo, 16.12.2026 22:00 Vienna: 37 MB, zero scans since 13.12.2026 10:43 Vienna.
-- Knowledge search uses the stored search_tsv column and idx_atomic_unit_search_tsv_v1 (S19).
--
-- Reversal (Demo pg_indexes):
-- CREATE INDEX CONCURRENTLY idx_atomic_unit_dev_lexical_v1 ON public.atomic_unit USING gin
--   (to_tsvector('simple'::regconfig, ((((COALESCE(label_key, ''::text) || ' '::text) ||
--     COALESCE((value_json)::text, ''::text)) || ' '::text) || COALESCE((qualifiers_json)::text, ''::text))))
--   WHERE (label_key ~~ 'dev.%'::text);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_atomic_unit_dev_lexical_v1;
