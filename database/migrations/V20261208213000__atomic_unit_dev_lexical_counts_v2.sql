CREATE FUNCTION public.atomic_unit_dev_lexical_counts_v2(
  p_unit_ids uuid[], p_terms text[], p_exact text[], p_prefix text[], p_german text[], p_english text[]
)
RETURNS TABLE (unit_id uuid, exact_positions integer, prefix_positions integer,
  german_positions integer, english_positions integer, fuzzy_score real)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $counts$
  WITH scope AS MATERIALIZED (
    SELECT public.app_current_tenant_id() AS tenant_id, '00000000-0000-0000-0000-000000000000'::uuid AS workspace_key
  ), admitted AS MATERIALIZED (
    SELECT u.id
    FROM public.atomic_unit u JOIN scope s USING (tenant_id, workspace_key)
    WHERE u.id = ANY(p_unit_ids) AND u.label_key LIKE 'dev.%'
      AND NOT ((u.tenant_id, u.workspace_key, u.id) IN (
        SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b
      ))
  ), prefixes AS MATERIALIZED (
    SELECT prefix COLLATE "C" AS prefix, length(prefix) AS size FROM unnest(p_prefix) AS p(prefix)
  ), matched_lexemes AS MATERIALIZED (
    SELECT lexeme, bool_or(kind = 1) AS exact, bool_or(kind = 2) AS prefix,
      bool_or(kind = 3) AS german, bool_or(kind = 4) AS english
    FROM (
      SELECT unnest(p_exact) COLLATE "C" AS lexeme, 1 AS kind
      UNION ALL
      SELECT v.lexeme, 2
      FROM scope s
      CROSS JOIN prefixes p
      JOIN public.atomic_unit_dev_vocabulary v
        ON v.tenant_id = s.tenant_id AND v.workspace_key = s.workspace_key
        AND v.lexeme >= p.prefix AND v.lexeme < p.prefix || chr(1114111)
        AND left(v.lexeme, p.size) = p.prefix
      UNION ALL
      SELECT unnest(p_german) COLLATE "C", 3
      UNION ALL
      SELECT unnest(p_english) COLLATE "C", 4
    ) matches
    GROUP BY lexeme
  ), position_counts AS (
    -- Only the saturated last position can occur in more than one stored lexeme.
    SELECT l.unit_id,
      (sum(l.position_count) FILTER (WHERE m.exact)
        - greatest(count(*) FILTER (WHERE m.exact AND l.has_last_position) - 1, 0))::integer AS exact_positions,
      (sum(l.position_count) FILTER (WHERE m.prefix)
        - greatest(count(*) FILTER (WHERE m.prefix AND l.has_last_position) - 1, 0))::integer AS prefix_positions,
      (sum(l.position_count) FILTER (WHERE m.german)
        - greatest(count(*) FILTER (WHERE m.german AND l.has_last_position) - 1, 0))::integer AS german_positions,
      (sum(l.position_count) FILTER (WHERE m.english)
        - greatest(count(*) FILTER (WHERE m.english AND l.has_last_position) - 1, 0))::integer AS english_positions
    FROM scope s JOIN public.atomic_unit_dev_lexeme l USING (tenant_id, workspace_key)
    JOIN matched_lexemes m ON m.lexeme = l.lexeme
    JOIN admitted u ON u.id = l.unit_id
    GROUP BY l.unit_id
  ), similar_lexemes AS MATERIALIZED (
    SELECT t.term, matched.lexeme, matched.similarity
    FROM scope s CROSS JOIN unnest(p_terms) AS t(term)
    CROSS JOIN LATERAL (
      SELECT v.lexeme, public.word_similarity(t.term, v.lexeme) AS similarity
      FROM public.atomic_unit_dev_vocabulary v
      WHERE v.tenant_id = s.tenant_id AND v.workspace_key = s.workspace_key
        AND v.lexeme OPERATOR(public.%>) t.term
      OFFSET 0
    ) matched
  ), fuzzy_scores AS (
    SELECT m.unit_id, sum(m.similarity::float8)::real AS score
    FROM (
      SELECT l.unit_id, matched.term, max(matched.similarity) AS similarity
      FROM scope s
      CROSS JOIN similar_lexemes matched
      CROSS JOIN LATERAL (
        SELECT x.unit_id
        FROM public.atomic_unit_dev_lexeme x
        WHERE x.tenant_id = s.tenant_id AND x.workspace_key = s.workspace_key
          AND x.lexeme = matched.lexeme
        OFFSET 0
      ) l
      JOIN admitted u ON u.id = l.unit_id
      GROUP BY l.unit_id, matched.term
    ) m GROUP BY m.unit_id
  )
  SELECT u.id,
    coalesce(p.exact_positions, 0), coalesce(p.prefix_positions, 0),
    coalesce(p.german_positions, 0), coalesce(p.english_positions, 0),
    coalesce(f.score, 0)
  FROM admitted u
  LEFT JOIN position_counts p ON p.unit_id = u.id
  LEFT JOIN fuzzy_scores f ON f.unit_id = u.id;
$counts$;
ALTER FUNCTION public.atomic_unit_dev_lexical_counts_v2(uuid[], text[], text[], text[], text[], text[])
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_lexical_counts_v2(uuid[], text[], text[], text[], text[], text[])
  FROM PUBLIC, anon, authenticated, service_role, sara_rls_definer;
GRANT EXECUTE ON FUNCTION public.atomic_unit_dev_lexical_counts_v2(uuid[], text[], text[], text[], text[], text[])
  TO sara_app;
