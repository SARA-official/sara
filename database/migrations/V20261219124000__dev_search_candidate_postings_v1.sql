-- DB-PERF DEVFAST: Development search candidate postings.
--
-- Development knowledge search used to start from the complete visible dev
-- population (~36k units) before any query-term preselection. This function
-- resolves query terms against the already maintained dev vocabulary and
-- lexeme postings (atomic_unit_dev_vocabulary / atomic_unit_dev_lexeme) and
-- returns only unit ids that can receive a positive lexical score in
-- storedDevelopmentKnowledgeSearchMatches (exact, prefix, German/English
-- stem and fuzzy/trigram operand families). It is a candidate selector only:
-- every returned id still passes the unchanged RLS, head, lifecycle, source
-- admission and payload rules in the reader. No RLS policy, grant, visibility
-- or tenant scope changes here.
--
-- Each branch uses its existing vocabulary index (PK/range, German GIN, English
-- GIN, trigram GIN) and the lexeme PK; no branch scans the vocabulary or the
-- 3.5M-row lexeme table as a whole.
--
-- Additive and idempotent only. Apply in the Schema V1 migration train;
-- never directly to Demo from a lane.
SET LOCAL ROLE sara_migration_admin;

CREATE OR REPLACE FUNCTION public.atomic_unit_dev_search_candidates_v1(
  p_terms text[], p_german_stems text[], p_english_stems text[],
  p_german_query tsquery, p_english_query tsquery, p_rank_query tsquery
)
RETURNS TABLE (unit_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $dev_search_candidates$
  WITH scope AS MATERIALIZED (
    SELECT public.app_current_tenant_id() AS tenant_id,
      '00000000-0000-0000-0000-000000000000'::uuid AS workspace_key
  ), term_list AS MATERIALIZED (
    SELECT term COLLATE "C" AS term
    FROM unnest(coalesce(p_terms, ARRAY[]::text[])) AS t(term)
    WHERE term IS NOT NULL AND term <> ''
  ), exact_lexemes AS MATERIALIZED (
    SELECT v.lexeme
    FROM scope s CROSS JOIN term_list t
    JOIN public.atomic_unit_dev_vocabulary v
      ON v.tenant_id = s.tenant_id AND v.workspace_key = s.workspace_key
      AND v.lexeme = t.term
  ), prefix_lexemes AS MATERIALIZED (
    SELECT v.lexeme
    FROM scope s CROSS JOIN term_list t
    CROSS JOIN LATERAL (
      SELECT vocab.lexeme
      FROM public.atomic_unit_dev_vocabulary vocab
      WHERE vocab.tenant_id = s.tenant_id AND vocab.workspace_key = s.workspace_key
        AND vocab.lexeme >= t.term AND vocab.lexeme < t.term || chr(1114111)
        AND left(vocab.lexeme, length(t.term)) = t.term
      OFFSET 0
    ) v
  ), stem_lexemes AS MATERIALIZED (
    SELECT v.lexeme
    FROM scope s
    JOIN public.atomic_unit_dev_vocabulary v
      ON v.tenant_id = s.tenant_id AND v.workspace_key = s.workspace_key
    WHERE (coalesce(p_german_stems, ARRAY[]::text[]) && v.german_stems
        AND array_to_tsvector(v.german_stems) @@ p_german_query)
      OR (coalesce(p_english_stems, ARRAY[]::text[]) && v.english_stems
        AND array_to_tsvector(v.english_stems) @@ p_english_query)
  ), fuzzy_lexemes AS MATERIALIZED (
    SELECT v.lexeme
    FROM scope s CROSS JOIN term_list t
    CROSS JOIN LATERAL (
      SELECT vocab.lexeme
      FROM public.atomic_unit_dev_vocabulary vocab
      WHERE vocab.tenant_id = s.tenant_id AND vocab.workspace_key = s.workspace_key
        AND vocab.lexeme OPERATOR(public.%>) t.term
      OFFSET 0
    ) v
  ), matched_lexemes AS MATERIALIZED (
    SELECT lexeme FROM exact_lexemes
    UNION SELECT lexeme FROM prefix_lexemes
    UNION SELECT lexeme FROM stem_lexemes
    UNION SELECT lexeme FROM fuzzy_lexemes
  )
  SELECT DISTINCT l.unit_id
  FROM scope s JOIN matched_lexemes m ON true
  CROSS JOIN LATERAL (
    SELECT x.unit_id
    FROM public.atomic_unit_dev_lexeme x
    WHERE x.tenant_id = s.tenant_id AND x.workspace_key = s.workspace_key
      AND x.lexeme = m.lexeme
    OFFSET 0
  ) l
$dev_search_candidates$;

ALTER FUNCTION public.atomic_unit_dev_search_candidates_v1(text[], text[], text[], tsquery, tsquery, tsquery)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_search_candidates_v1(text[], text[], text[], tsquery, tsquery, tsquery)
  FROM PUBLIC, anon, authenticated, service_role, sara_rls_definer;
GRANT EXECUTE ON FUNCTION public.atomic_unit_dev_search_candidates_v1(text[], text[], text[], tsquery, tsquery, tsquery)
  TO sara_app;
