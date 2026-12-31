-- (11.12.2026): the topic word match reads only the words of the binding units.
-- Renamed from V20261211020000 (S42): that version lies below the versions already applied on Demo
-- (max V20261211130000, Flyway outOfOrder=false), and the old file is gone.
-- The one-time marking ran as sara_migration_admin in V20261211020000, which sees 0 rows of
-- atomic_unit under FORCE ROW LEVEL SECURITY and therefore marked 0 words; the new function then
-- found nothing. The marking now runs as sara_rls_definer with temporary column grants, the pattern
-- of V20261210213000.
-- Measured on Demo 11.12.2026 08:05 Vienna (read only): 458 binding units, 15.354 words of those
-- units (all present in the 257.321 vocabulary rows), so the backfill marks 15.354 words.
-- Measured on Demo: the function scanned all 255.700 vocabulary words per branch and cut the result
-- down to the 15.298 words of the 453 binding units at the end; 16 / 120 / 424 word prompts took
-- 221-294 / 2.202-3.351 / 6.637-10.748 ms. Every admitted unit satisfies the binding predicate
-- (label_key plus owner author), so a partial index over those words answers each branch with the
-- same rows: the branch result depends only on the vocabulary word itself, and the final
-- intersection with the admitted units' lexemes stays unchanged.
SET LOCAL ROLE sara_migration_admin;

ALTER TABLE public.atomic_unit_dev_vocabulary
  ADD COLUMN IF NOT EXISTS binding boolean NOT NULL DEFAULT false;

-- One-time marking for every word that occurs in an admitted binding unit. Monotone: a word that is
-- shared with other units stays binding, and nothing is ever cleared.
-- Only the columns this statement reads or writes are granted for this transaction; the two
-- qualifier columns are the only atomic_unit columns sara_rls_definer does not already hold, so
-- exactly those two are revoked again (pattern of V20261210213000).
GRANT SELECT (qualifiers_ciphertext, qualifiers_json)
  ON public.atomic_unit TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, unit_id, lexeme)
  ON public.atomic_unit_dev_lexeme TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, lexeme, binding), UPDATE (binding)
  ON public.atomic_unit_dev_vocabulary TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;
UPDATE public.atomic_unit_dev_vocabulary v
SET binding = true
FROM (
  SELECT DISTINCT l.tenant_id, l.workspace_key, l.lexeme
  FROM public.atomic_unit u
  JOIN public.atomic_unit_dev_lexeme l
    ON l.tenant_id = u.tenant_id AND l.workspace_key = u.workspace_key AND l.unit_id = u.id
  WHERE u.label_key IN ('dev.rule', 'dev.decision')
    AND (u.qualifiers_ciphertext IS NOT NULL OR u.qualifiers_json #>> '{fields,author_kind}' = 'owner')
) marked
WHERE v.tenant_id = marked.tenant_id AND v.workspace_key = marked.workspace_key
  AND v.lexeme = marked.lexeme
  AND NOT v.binding;
SET LOCAL ROLE sara_migration_admin;
REVOKE SELECT (qualifiers_ciphertext, qualifiers_json) ON public.atomic_unit FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, unit_id, lexeme) ON public.atomic_unit_dev_lexeme FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, lexeme, binding), UPDATE (binding)
  ON public.atomic_unit_dev_vocabulary FROM sara_rls_definer;

CREATE INDEX IF NOT EXISTS atomic_unit_dev_vocabulary_binding_lexeme_idx
  ON public.atomic_unit_dev_vocabulary (lexeme COLLATE "C") WHERE binding;
CREATE INDEX IF NOT EXISTS atomic_unit_dev_vocabulary_binding_trgm_idx
  ON public.atomic_unit_dev_vocabulary USING gin (lexeme public.gin_trgm_ops) WHERE binding;
CREATE INDEX IF NOT EXISTS atomic_unit_dev_vocabulary_binding_german_idx
  ON public.atomic_unit_dev_vocabulary USING gin (german_stems) WHERE binding;
CREATE INDEX IF NOT EXISTS atomic_unit_dev_vocabulary_binding_english_idx
  ON public.atomic_unit_dev_vocabulary USING gin (english_stems) WHERE binding;

ANALYZE public.atomic_unit_dev_vocabulary;

-- Same signature and same result rows as the bounded version (V20261210183000). Only the row source
-- of the three branches gains the binding condition, so each branch now reads the partial index.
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
    SELECT DISTINCT l.lexeme
    FROM scope JOIN public.atomic_unit_dev_lexeme l USING (tenant_id, workspace_key)
    WHERE l.unit_id IN (SELECT id FROM admitted)
  ), prefix_terms AS MATERIALIZED (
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
    WHERE v.binding AND (v.german_stems && p_german_stems OR v.english_stems && p_english_stems)
  ), candidate_parts AS (
    SELECT lexeme, german, english
    FROM stem_matches
    WHERE CASE WHEN german OR english THEN NOT to_tsvector('simple', lexeme) @@ p_rank_query ELSE false END
    UNION ALL
    SELECT v.lexeme, false, false
    FROM scope CROSS JOIN prefix_terms q
    CROSS JOIN LATERAL (
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE q.upper_bound IS NOT NULL AND v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.binding AND v.lexeme >= q.term COLLATE "C" AND v.lexeme < q.upper_bound COLLATE "C"
      UNION ALL
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE q.upper_bound IS NULL AND v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.binding AND v.lexeme >= q.term COLLATE "C"
    ) v
    UNION ALL
    SELECT v.lexeme, false, false
    FROM scope CROSS JOIN unnest(p_terms) AS q(term)
    CROSS JOIN LATERAL (
      SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
      WHERE v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
        AND v.binding AND v.lexeme OPERATOR(public.%>) q.term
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
ALTER FUNCTION public.atomic_unit_dev_binding_vocabulary_v1(uuid[], text[], text[], text[], tsquery, tsquery, tsquery)
  OWNER TO sara_migration_admin;

-- v4 keeps the v3 body and marks the vocabulary words of an admitted binding unit as binding: new
-- words get the flag in the insert, words that already exist are raised once (ON CONFLICT DO UPDATE
-- ... WHERE NOT binding). No word is ever unmarked, so shared words stay available to every branch.
CREATE OR REPLACE FUNCTION public.atomic_unit_dev_lexeme_sync_v4()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_unit public.atomic_unit%ROWTYPE;
  new_unit public.atomic_unit%ROWTYPE;
  new_binding boolean;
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

  new_binding := new_unit.id IS NOT NULL
    AND new_unit.label_key IN ('dev.rule', 'dev.decision')
    AND (new_unit.qualifiers_ciphertext IS NOT NULL
      OR new_unit.qualifiers_json #>> '{fields,author_kind}' = 'owner');

  -- Readers join through unit lexemes, so vocabulary rows can outlive their membership.
  INSERT INTO public.atomic_unit_dev_vocabulary (tenant_id, workspace_key, lexeme, german_stems, english_stems, binding)
  SELECT new_unit.tenant_id, new_unit.workspace_key, word.lexeme COLLATE "C",
    coalesce(ts_lexize('pg_catalog.german_stem', word.lexeme), '{}'::text[]),
    coalesce(ts_lexize('pg_catalog.english_stem', word.lexeme), '{}'::text[]),
    new_binding
  FROM unnest(tsvector_to_array(new_unit.search_tsv)) AS word(lexeme)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = new_unit.tenant_id
      AND v.workspace_key = new_unit.workspace_key
      AND v.lexeme = word.lexeme COLLATE "C"
  )
  ORDER BY word.lexeme COLLATE "C"
  ON CONFLICT (tenant_id, workspace_key, lexeme) DO NOTHING;

  IF new_binding THEN
    INSERT INTO public.atomic_unit_dev_vocabulary (tenant_id, workspace_key, lexeme, german_stems, english_stems, binding)
    SELECT new_unit.tenant_id, new_unit.workspace_key, word.lexeme COLLATE "C",
      coalesce(ts_lexize('pg_catalog.german_stem', word.lexeme), '{}'::text[]),
      coalesce(ts_lexize('pg_catalog.english_stem', word.lexeme), '{}'::text[]),
      true
    FROM unnest(tsvector_to_array(new_unit.search_tsv)) AS word(lexeme)
    ORDER BY word.lexeme COLLATE "C"
    ON CONFLICT (tenant_id, workspace_key, lexeme) DO UPDATE SET binding = true
      WHERE NOT public.atomic_unit_dev_vocabulary.binding;
  END IF;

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

  RETURN NULL;
END;
$sync$;
ALTER FUNCTION public.atomic_unit_dev_lexeme_sync_v4() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_lexeme_sync_v4() FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE TRIGGER atomic_unit_dev_lexeme_sync_v1
AFTER INSERT OR DELETE OR UPDATE OF search_tsv, label_key ON public.atomic_unit
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_dev_lexeme_sync_v4();