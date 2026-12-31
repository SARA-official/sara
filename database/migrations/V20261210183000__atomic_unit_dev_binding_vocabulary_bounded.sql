-- 1.110 (Vorab-Tür, 10.12.2026): same function, same result, bounded reads.
-- Measured on Demo (generic plan, as PostgreSQL runs this SQL function): 1.9 / 5.0 / 15.0 s and 0.9 / 2.8 / 8.2 M
-- buffers for three planner hook questions; the result rows are unchanged (identical digests).
-- 1. The prefix range kept its upper bound in a filter (OR with the open bound), so each term scanned the
--    vocabulary from the term to its end (128k rows per term).
-- 2. The final EXISTS ran as a nested loop over every candidate and every admitted unit (1.4 M index probes).
SET LOCAL ROLE sara_migration_admin;

CREATE OR REPLACE FUNCTION public.atomic_unit_dev_binding_vocabulary_v1(
  p_unit_ids uuid[], p_terms text[], p_german_stems text[], p_english_stems text[],
  p_german_query tsquery, p_english_query tsquery, p_rank_query tsquery
)
RETURNS TABLE (lexeme text, german boolean, english boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $binding_vocabulary$
  WITH scope AS MATERIALIZED (
    SELECT public.app_current_tenant_id() AS tenant_id,
      '00000000-0000-0000-0000-000000000000'::uuid AS workspace_key
    WHERE public.app_current_tenant_id() = '00000000-0000-4000-8000-000000000001'::uuid
      AND public.app_current_user_id() IS NOT NULL
  ), admitted AS MATERIALIZED (
    SELECT u.id
    FROM scope
    JOIN public.atomic_unit u USING (tenant_id, workspace_key)
    JOIN public.object_ref subject ON subject.tenant_id = u.tenant_id AND subject.id = u.subject_object_ref_id
    WHERE u.id = ANY(p_unit_ids) AND u.label_key IN ('dev.rule', 'dev.decision')
      AND (u.qualifiers_ciphertext IS NOT NULL OR u.qualifiers_json #>> '{fields,author_kind}' = 'owner')
      AND subject.object_type IN ('dev_card', 'dev_topic', 'dev_file')
      AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage AND subject.work_capture_owner_id IS NULL
      AND subject.visibility_scope IN ('tenant', 'scope')
      AND NOT ((u.tenant_id, u.workspace_key, u.id) IN (
        SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b
      ))
  ), admitted_lexemes AS MATERIALIZED (
    -- The admitted units' lexemes, read once through the unit index. The answer keeps exactly the
    -- candidates that occur in an admitted unit; one hash join instead of a probe per candidate and unit.
    SELECT DISTINCT l.lexeme
    FROM scope JOIN public.atomic_unit_dev_lexeme l USING (tenant_id, workspace_key)
    WHERE l.unit_id IN (SELECT id FROM admitted)
  ), prefix_terms AS MATERIALIZED (
    -- The exclusive B-tree bound is the next string after the entire prefix range.
    SELECT term, CASE WHEN stem <> '' THEN left(stem, -1) ||
      chr(CASE ascii(right(stem, 1)) WHEN 55295 THEN 57344 ELSE ascii(right(stem, 1)) + 1 END)
      END AS upper_bound
    FROM unnest(p_terms) AS question(term)
    CROSS JOIN LATERAL (SELECT rtrim(term, chr(1114111)) AS stem) bound
  ), stem_matches AS MATERIALIZED (
    SELECT v.lexeme,
      array_to_tsvector(v.german_stems) @@ p_german_query AS german,
      array_to_tsvector(v.english_stems) @@ p_english_query AS english
    FROM scope JOIN public.atomic_unit_dev_vocabulary v USING (tenant_id, workspace_key)
    WHERE v.german_stems && p_german_stems OR v.english_stems && p_english_stems
  ), candidate_parts AS (
    SELECT lexeme, german, english
    FROM stem_matches
    WHERE CASE WHEN german OR english THEN NOT to_tsvector('simple', lexeme) @@ p_rank_query ELSE false END
    UNION ALL
    SELECT v.lexeme, false, false
    FROM scope CROSS JOIN prefix_terms q
    CROSS JOIN LATERAL (
      -- Both bounds must be index conditions. As an OR with the open bound, the upper bound was only a
      -- filter and every term read the vocabulary from its first lexeme to the end.
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE q.upper_bound IS NOT NULL AND v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.lexeme >= q.term COLLATE "C" AND v.lexeme < q.upper_bound COLLATE "C"
      UNION ALL
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE q.upper_bound IS NULL AND v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.lexeme >= q.term COLLATE "C"
    ) v
    UNION ALL
    SELECT v.lexeme, false, false
    FROM scope CROSS JOIN unnest(p_terms) AS q(term)
    CROSS JOIN LATERAL (
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.lexeme OPERATOR(public.%>) q.term
      OFFSET 0
    ) v
  ), candidates AS MATERIALIZED (
    SELECT lexeme, bool_or(german) AS german, bool_or(english) AS english
    FROM candidate_parts GROUP BY lexeme
  )
  SELECT c.lexeme, c.german, c.english
  FROM scope CROSS JOIN candidates c
  WHERE c.lexeme IN (SELECT lexeme FROM admitted_lexemes);
$binding_vocabulary$;
