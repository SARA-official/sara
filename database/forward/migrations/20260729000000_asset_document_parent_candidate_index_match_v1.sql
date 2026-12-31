-- Restores index-matching document text search in the document-parent
-- candidate lookup. Function body replacement only: no schema change, no
-- backfill, no new index. See docs/progress for the measured plans.

CREATE OR REPLACE FUNCTION public.sara_asset_document_parent_candidate_page_lookup(
  p_tenant_id UUID,
  p_query_terms TEXT[],
  p_strict_term_groups JSONB DEFAULT '[]'::JSONB,
  p_any_terms TEXT[] DEFAULT ARRAY[]::TEXT[],
  p_exclude_terms TEXT[] DEFAULT ARRAY[]::TEXT[],
  p_direction TEXT DEFAULT 'all',
  p_source_account_ids UUID[] DEFAULT NULL,
  p_from TIMESTAMPTZ DEFAULT NULL,
  p_to TIMESTAMPTZ DEFAULT NULL,
  p_candidate_offset INTEGER DEFAULT 0,
  p_candidate_limit INTEGER DEFAULT 101
)
RETURNS TABLE (
  message_id UUID,
  sparse_score DOUBLE PRECISION
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context_tenant UUID;
  v_query TSQUERY;
  v_term TEXT;
  v_limit INTEGER;
  v_offset INTEGER;
BEGIN
  v_context_tenant := NULLIF(current_setting('app.tenant_id', true), '')::UUID;
  IF v_context_tenant IS NULL OR v_context_tenant <> p_tenant_id THEN
    RAISE EXCEPTION 'Tenant context does not authorize this document retrieval.'
      USING ERRCODE = '42501';
  END IF;

  IF p_direction IS NOT NULL AND p_direction NOT IN ('all', 'inbound', 'outbound') THEN
    RAISE EXCEPTION 'Unsupported email direction.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(COALESCE(p_strict_term_groups, '[]'::JSONB)) <> 'array' THEN
    RAISE EXCEPTION 'Strict term groups must be a JSON array.' USING ERRCODE = '22023';
  END IF;

  FOREACH v_term IN ARRAY COALESCE(p_query_terms, ARRAY[]::TEXT[]) LOOP
    v_term := NULLIF(BTRIM(v_term), '');
    IF v_term IS NULL THEN
      CONTINUE;
    END IF;
    IF v_query IS NULL THEN
      v_query := websearch_to_tsquery('simple', v_term);
    ELSE
      v_query := v_query || websearch_to_tsquery('simple', v_term);
    END IF;
  END LOOP;

  IF v_query IS NULL OR numnode(v_query) = 0 THEN
    RAISE EXCEPTION 'At least one searchable query term is required.' USING ERRCODE = '22023';
  END IF;

  v_offset := LEAST(GREATEST(COALESCE(p_candidate_offset, 0), 0), 1000000);
  v_limit := LEAST(GREATEST(COALESCE(p_candidate_limit, 101), 1), 501);
  PERFORM set_config('plan_cache_mode', 'force_custom_plan', true);

  RETURN QUERY
  WITH text_candidates AS MATERIALIZED (
    SELECT
      text.asset_version_id,
      ts_rank_cd(to_tsvector('simple', text.text_plain), v_query)::DOUBLE PRECISION AS score
    FROM public.asset_text AS text
    WHERE to_tsvector('simple', text.text_plain) @@ v_query
  ),
  metadata_candidates AS MATERIALIZED (
    SELECT DISTINCT
      version.id AS asset_version_id,
      ts_rank_cd(
        to_tsvector(
          'simple',
          concat_ws(
            ' ',
            asset.title,
            asset.description,
            asset.original_filename,
            version.filename,
            attachment.filename
          )
        ),
        v_query
      )::DOUBLE PRECISION AS score
    FROM public.asset_versions AS version
    JOIN public.assets AS asset
      ON asset.id = version.asset_id
     AND asset.tenant_id = p_tenant_id
     AND asset.deleted_at IS NULL
    JOIN public.email_attachment AS attachment
      ON attachment.asset_version_id = version.id
     AND attachment.tenant_id = p_tenant_id
     AND attachment.deleted_at IS NULL
    WHERE version.deleted_at IS NULL
      AND to_tsvector(
        'simple',
        concat_ws(
          ' ',
          asset.title,
          asset.description,
          asset.original_filename,
          version.filename,
          attachment.filename
        )
      ) @@ v_query
  ),
  candidate_versions AS MATERIALIZED (
    SELECT candidate.asset_version_id, max(candidate.score) AS score
    FROM (
      SELECT asset_version_id, score FROM text_candidates
      UNION ALL
      SELECT asset_version_id, score FROM metadata_candidates
    ) AS candidate
    GROUP BY candidate.asset_version_id
  ),
  exact_matches AS (
    SELECT
      message.id AS matched_message_id,
      max(candidate.score)::DOUBLE PRECISION AS matched_score,
      max(COALESCE(message.sent_at, message.received_at, message.ingested_at)) AS effective_at
    FROM candidate_versions AS candidate
    JOIN public.asset_versions AS version
      ON version.id = candidate.asset_version_id
     AND version.deleted_at IS NULL
    JOIN public.assets AS asset
      ON asset.id = version.asset_id
     AND asset.tenant_id = p_tenant_id
     AND asset.deleted_at IS NULL
    JOIN public.email_attachment AS attachment
      ON attachment.asset_version_id = version.id
     AND attachment.tenant_id = p_tenant_id
     AND attachment.deleted_at IS NULL
    JOIN public.email_message AS message
      ON message.id = attachment.email_message_id
     AND message.tenant_id = p_tenant_id
     AND message.deleted_at IS NULL
    LEFT JOIN public.asset_text AS text
      ON text.asset_version_id = version.id
    CROSS JOIN LATERAL (
      SELECT
        to_tsvector(
          'simple',
          concat_ws(
            ' ',
            asset.title,
            asset.description,
            asset.original_filename,
            version.filename,
            attachment.filename
          )
        ) AS metadata_vector,
        -- No COALESCE: the GIN index is on to_tsvector('simple', text_plain),
        -- and wrapping the column stops the expression matching it. That turned
        -- this branch into a sequential scan over every extracted document -
        -- 134 ms became 16.5 s, and document-parent seed discovery was skipped
        -- on the largest mailbox after two statement timeouts. to_tsvector of a
        -- NULL yields NULL, and NULL @@ query filters exactly as an empty
        -- vector never matching, so the semantics are unchanged.
        to_tsvector('simple', text.text_plain) AS text_vector
    ) AS vectors
    WHERE
      (p_direction IS NULL OR p_direction = 'all' OR message.direction = p_direction)
      AND (
        p_source_account_ids IS NULL
        OR cardinality(p_source_account_ids) = 0
        OR message.source_account_id = ANY(p_source_account_ids)
      )
      AND (
        p_from IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) >= p_from
      )
      AND (
        p_to IS NULL
        OR COALESCE(message.sent_at, message.received_at, message.ingested_at) <= p_to
      )
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_strict_term_groups, '[]'::JSONB)) AS term_group(value)
        WHERE jsonb_typeof(term_group.value) <> 'array'
           OR NOT EXISTS (
             SELECT 1
             FROM jsonb_array_elements_text(term_group.value) AS alternative(term)
             WHERE NULLIF(BTRIM(alternative.term), '') IS NOT NULL
               AND (
                 vectors.metadata_vector @@ websearch_to_tsquery('simple', alternative.term)
                 OR vectors.text_vector @@ websearch_to_tsquery('simple', alternative.term)
               )
           )
      )
      AND (
        cardinality(COALESCE(p_any_terms, ARRAY[]::TEXT[])) = 0
        OR EXISTS (
          SELECT 1
          FROM unnest(p_any_terms) AS alternative(term)
          WHERE NULLIF(BTRIM(alternative.term), '') IS NOT NULL
            AND (
              vectors.metadata_vector @@ websearch_to_tsquery('simple', alternative.term)
              OR vectors.text_vector @@ websearch_to_tsquery('simple', alternative.term)
            )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(COALESCE(p_exclude_terms, ARRAY[]::TEXT[])) AS excluded(term)
        WHERE NULLIF(BTRIM(excluded.term), '') IS NOT NULL
          AND (
            vectors.metadata_vector @@ websearch_to_tsquery('simple', excluded.term)
            OR vectors.text_vector @@ websearch_to_tsquery('simple', excluded.term)
          )
      )
    GROUP BY message.id
  )
  SELECT
    exact_matches.matched_message_id AS message_id,
    exact_matches.matched_score AS sparse_score
  FROM exact_matches
  ORDER BY
    exact_matches.matched_score DESC,
    exact_matches.effective_at DESC,
    exact_matches.matched_message_id DESC
  OFFSET v_offset
  LIMIT v_limit;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_asset_document_parent_candidate_page_lookup(
  UUID,
  TEXT[],
  JSONB,
  TEXT[],
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  INTEGER,
  INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.sara_asset_document_parent_candidate_page_lookup(
  UUID,
  TEXT[],
  JSONB,
  TEXT[],
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  INTEGER,
  INTEGER
) TO sara_app;
