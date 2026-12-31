-- Maintain the stored development vocabulary with its source vectors.
SET LOCAL ROLE sara_migration_admin;
CREATE TABLE public.atomic_unit_dev_lexeme (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  unit_id uuid NOT NULL,
  lexeme text COLLATE "C" NOT NULL,
  position_count integer NOT NULL,
  has_last_position boolean NOT NULL,
  PRIMARY KEY (tenant_id, workspace_key, lexeme, unit_id),
  FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit (tenant_id, workspace_key, id) ON DELETE CASCADE
);

CREATE TABLE public.atomic_unit_dev_vocabulary (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  lexeme text COLLATE "C" NOT NULL,
  german_stems text[] NOT NULL,
  english_stems text[] NOT NULL,
  PRIMARY KEY (tenant_id, workspace_key, lexeme)
);

ALTER TABLE public.atomic_unit_dev_lexeme OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_dev_vocabulary OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_dev_lexeme ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_dev_vocabulary ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atomic_unit_dev_lexeme, public.atomic_unit_dev_vocabulary
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.atomic_unit_dev_lexeme_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_unit public.atomic_unit%ROWTYPE;
  new_unit public.atomic_unit%ROWTYPE;
  old_lexemes text[];
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.label_key LIKE 'dev.%' THEN
    old_unit := OLD;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.label_key LIKE 'dev.%' THEN
    new_unit := NEW;
  END IF;
  IF old_unit.id IS NULL AND new_unit.id IS NULL THEN
    RETURN NULL;
  END IF;

  old_lexemes := tsvector_to_array(old_unit.search_tsv);

  -- Serialize writers of each vocabulary row before changing its membership.
  -- This keeps orphan cleanup consistent with concurrent inserts and deletes.
  INSERT INTO public.atomic_unit_dev_vocabulary (tenant_id, workspace_key, lexeme, german_stems, english_stems)
  SELECT words.tenant_id, words.workspace_key, words.lexeme,
    coalesce(ts_lexize('pg_catalog.german_stem', words.lexeme), '{}'::text[]),
    coalesce(ts_lexize('pg_catalog.english_stem', words.lexeme), '{}'::text[])
  FROM (
    SELECT old_unit.tenant_id AS tenant_id, old_unit.workspace_key AS workspace_key, word.lexeme COLLATE "C" AS lexeme
    FROM unnest(old_lexemes) AS word(lexeme)
    UNION
    SELECT new_unit.tenant_id, new_unit.workspace_key, word.lexeme COLLATE "C"
    FROM unnest(tsvector_to_array(new_unit.search_tsv)) AS word(lexeme)
  ) words
  ORDER BY words.tenant_id, words.workspace_key, words.lexeme
  ON CONFLICT (tenant_id, workspace_key, lexeme) DO UPDATE SET lexeme = EXCLUDED.lexeme;

  IF old_unit.id IS NOT NULL THEN
    DELETE FROM public.atomic_unit_dev_lexeme l
    WHERE l.tenant_id = old_unit.tenant_id AND l.workspace_key = old_unit.workspace_key
      AND l.unit_id = old_unit.id;
  END IF;

  INSERT INTO public.atomic_unit_dev_lexeme
    (tenant_id, workspace_key, unit_id, lexeme, position_count, has_last_position)
  SELECT new_unit.tenant_id, new_unit.workspace_key, new_unit.id, word.lexeme,
    cardinality(word.positions), 16383 = ANY(word.positions)
  FROM unnest(new_unit.search_tsv) AS word(lexeme, positions, weights);

  IF old_unit.id IS NOT NULL THEN
    DELETE FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = old_unit.tenant_id AND v.workspace_key = old_unit.workspace_key
      AND v.lexeme = ANY(old_lexemes)
      AND NOT EXISTS (
        SELECT 1 FROM public.atomic_unit_dev_lexeme l
        WHERE l.tenant_id = v.tenant_id AND l.workspace_key = v.workspace_key AND l.lexeme = v.lexeme
      );
  END IF;
  RETURN NULL;
END;
$sync$;
ALTER FUNCTION public.atomic_unit_dev_lexeme_sync_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_lexeme_sync_v1() FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Install before the backfill so atomic_unit writes and the backfill cannot race.
CREATE TRIGGER atomic_unit_dev_lexeme_sync_v1
AFTER INSERT OR DELETE OR UPDATE OF search_tsv, label_key ON public.atomic_unit
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_dev_lexeme_sync_v1();

-- Use the existing migration definer only for the all-tenant backfill. These
-- column and insert privileges are revoked within the same transaction.
GRANT SELECT (tenant_id, workspace_key, id, label_key, search_tsv) ON public.atomic_unit TO sara_rls_definer;
GRANT INSERT ON public.atomic_unit_dev_lexeme TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

INSERT INTO public.atomic_unit_dev_lexeme
  (tenant_id, workspace_key, unit_id, lexeme, position_count, has_last_position)
SELECT u.tenant_id, u.workspace_key, u.id, word.lexeme,
  cardinality(word.positions), 16383 = ANY(word.positions)
FROM public.atomic_unit u
CROSS JOIN LATERAL unnest(u.search_tsv) AS word(lexeme, positions, weights)
WHERE u.label_key LIKE 'dev.%';

SET LOCAL ROLE sara_migration_admin;
REVOKE INSERT ON public.atomic_unit_dev_lexeme FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, id, label_key, search_tsv) ON public.atomic_unit FROM sara_rls_definer;

INSERT INTO public.atomic_unit_dev_vocabulary (tenant_id, workspace_key, lexeme, german_stems, english_stems)
SELECT words.tenant_id, words.workspace_key, words.lexeme,
  coalesce(ts_lexize('pg_catalog.german_stem', words.lexeme), '{}'::text[]),
  coalesce(ts_lexize('pg_catalog.english_stem', words.lexeme), '{}'::text[])
FROM (SELECT DISTINCT tenant_id, workspace_key, lexeme FROM public.atomic_unit_dev_lexeme) words;

-- The lexeme-first primary key serves reads by vocabulary. The reverse lookup
-- serves source updates and foreign-key cascades by unit id.
CREATE INDEX atomic_unit_dev_lexeme_unit_idx
  ON public.atomic_unit_dev_lexeme (tenant_id, workspace_key, unit_id);
CREATE INDEX atomic_unit_dev_vocabulary_trgm_idx
  ON public.atomic_unit_dev_vocabulary USING gin (lexeme public.gin_trgm_ops);
CREATE INDEX atomic_unit_dev_vocabulary_german_idx
  ON public.atomic_unit_dev_vocabulary USING gin (german_stems);
CREATE INDEX atomic_unit_dev_vocabulary_english_idx
  ON public.atomic_unit_dev_vocabulary USING gin (english_stems);

ANALYZE public.atomic_unit_dev_lexeme;
ANALYZE public.atomic_unit_dev_vocabulary;

CREATE FUNCTION public.atomic_unit_dev_language_lexemes_v1(
  p_unit_ids uuid[], p_german_stems text[], p_english_stems text[],
  p_german_query tsquery, p_english_query tsquery, p_rank_query tsquery
)
RETURNS TABLE (lexeme text, german boolean, english boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $language$
  WITH admitted AS MATERIALIZED (
    SELECT u.id
    FROM public.atomic_unit u
    WHERE u.tenant_id = (SELECT public.app_current_tenant_id())
      AND u.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND u.id = ANY(p_unit_ids) AND u.label_key LIKE 'dev.%'
      AND NOT ((u.tenant_id, u.workspace_key, u.id) IN (
        SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b
      ))
  ), stem_matches AS MATERIALIZED (
    SELECT v.tenant_id, v.workspace_key, v.lexeme,
      array_to_tsvector(v.german_stems) @@ p_german_query AS german,
      array_to_tsvector(v.english_stems) @@ p_english_query AS english
    FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = (SELECT public.app_current_tenant_id())
      AND v.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND (v.german_stems && p_german_stems OR v.english_stems && p_english_stems)
  )
  SELECT v.lexeme, v.german, v.english
  FROM stem_matches v
  WHERE CASE WHEN v.german OR v.english
      THEN NOT to_tsvector('simple', v.lexeme) @@ p_rank_query ELSE false END
    AND EXISTS (
      SELECT 1 FROM public.atomic_unit_dev_lexeme l
      JOIN admitted u ON u.id = l.unit_id
      WHERE l.tenant_id = v.tenant_id AND l.workspace_key = v.workspace_key AND l.lexeme = v.lexeme
    );
$language$;
ALTER FUNCTION public.atomic_unit_dev_language_lexemes_v1(uuid[], text[], text[], tsquery, tsquery, tsquery)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_language_lexemes_v1(uuid[], text[], text[], tsquery, tsquery, tsquery)
  FROM PUBLIC, anon, authenticated, service_role, sara_rls_definer;
GRANT EXECUTE ON FUNCTION public.atomic_unit_dev_language_lexemes_v1(uuid[], text[], text[], tsquery, tsquery, tsquery)
  TO sara_app;

CREATE FUNCTION public.atomic_unit_dev_lexical_counts_v1(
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
  ), prefix_sizes AS (
    SELECT DISTINCT size FROM prefixes
  ), matched_lexemes AS MATERIALIZED (
    SELECT lexeme, bool_or(kind = 1) AS exact, bool_or(kind = 2) AS prefix,
      bool_or(kind = 3) AS german, bool_or(kind = 4) AS english
    FROM (
      SELECT unnest(p_exact) COLLATE "C" AS lexeme, 1 AS kind
      UNION ALL
      SELECT v.lexeme, 2
      FROM scope s JOIN public.atomic_unit_dev_vocabulary v USING (tenant_id, workspace_key)
      CROSS JOIN prefix_sizes sizes
      JOIN prefixes p ON p.size = sizes.size AND left(v.lexeme, sizes.size) = p.prefix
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
      FROM scope s JOIN public.atomic_unit_dev_lexeme l USING (tenant_id, workspace_key)
      JOIN similar_lexemes matched ON matched.lexeme = l.lexeme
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
ALTER FUNCTION public.atomic_unit_dev_lexical_counts_v1(uuid[], text[], text[], text[], text[], text[])
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_lexical_counts_v1(uuid[], text[], text[], text[], text[], text[])
  FROM PUBLIC, anon, authenticated, service_role, sara_rls_definer;
GRANT EXECUTE ON FUNCTION public.atomic_unit_dev_lexical_counts_v1(uuid[], text[], text[], text[], text[], text[])
  TO sara_app;
