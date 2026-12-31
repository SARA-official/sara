-- One uncapped candidate owner for literal documents, word/prefix vectors and recipients.
-- The caller chooses presentation (complete dates or relevant ranks), not a second matcher.
-- No source backfill or index rebuild: incomplete documents retain exact source fallback.
SET LOCAL lock_timeout = '2s';
-- Existing NOLOGIN definer already owns scoped email reads; only the account
-- address column is additionally needed by the canonical recipient branch.
GRANT SELECT (account_email) ON public.integration_account TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

CREATE FUNCTION public.sara_email_search_candidates(
  p_tenant_id uuid,
  p_actor_user_id uuid,
  p_account_ids uuid[],
  p_literal text,
  p_compiled_query text DEFAULT NULL,
  p_mode text DEFAULT 'complete',
  p_direction text DEFAULT 'all',
  p_from timestamptz DEFAULT NULL,
  p_to_exclusive timestamptz DEFAULT NULL,
  p_exclude_auto_generated boolean DEFAULT false,
  p_scope_reason text DEFAULT NULL
) RETURNS TABLE(
  id uuid,
  received_at timestamptz,
  sent_at timestamptz,
  ingested_at timestamptz,
  sparse_score double precision,
  document_match boolean,
  word_prefix_match boolean,
  recipient_match boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_accounts uuid[];
  v_tenant_wide boolean := false;
  v_needle text;
  v_pattern text;
  v_keys text[];
  v_variant text;
  v_variants text[];
  v_exact tsquery;
  v_prefix tsquery;
  v_part tsquery;
  v_rank tsquery;
  v_match tsquery;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Mail search requires the authenticated tenant' USING ERRCODE = '42501';
  END IF;
  -- Preserve the one closed, reviewed tenant-only gateway authority. Its request
  -- has no actor; it must never widen a logged-in user's mailbox scope. This is
  -- the existing RetrievalGatewayService.sparseEmail reason, not a new fallback.
  IF p_actor_user_id IS NULL THEN
    IF p_scope_reason IS DISTINCT FROM 'retrieval_fusion'
      OR public.app_current_user_id() IS NOT NULL OR p_mode IS DISTINCT FROM 'relevant'
    THEN
      RAISE EXCEPTION 'Mail search requires an actor or the closed retrieval fusion scope'
        USING ERRCODE = '42501';
    END IF;
    v_tenant_wide := true;
  ELSIF p_actor_user_id IS DISTINCT FROM public.app_current_user_id() OR p_scope_reason IS NOT NULL THEN
    RAISE EXCEPTION 'Mail search requires the authenticated actor without tenant-wide scope'
      USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('complete', 'relevant') THEN
    RAISE EXCEPTION 'Unsupported mail search mode' USING ERRCODE = '22023';
  END IF;
  IF p_direction IS NOT NULL AND p_direction NOT IN ('all', 'inbound', 'outbound') THEN
    RAISE EXCEPTION 'Unsupported mail search direction' USING ERRCODE = '22023';
  END IF;

  -- Complete preserves the human reader's stored owned mail, even for an unavailable
  -- account. Shared access always requires an active account and the live grant.
  -- Relevant retains the active-own-or-explicit-grant scope of structured search.
  -- Closed retrieval fusion retains its historical tenant-wide account status scope.
  SELECT array_agg(ia.id) INTO v_accounts
  FROM public.integration_account ia
  WHERE ia.tenant_id = p_tenant_id
    AND (coalesce(cardinality(p_account_ids), 0) = 0 OR ia.id = ANY(p_account_ids))
    AND (v_tenant_wide OR (ia.user_id = p_actor_user_id AND (p_mode = 'complete' OR ia.status = 'active'))
      OR (ia.status = 'active' AND EXISTS (
        SELECT 1 FROM public.tenant_settings s
        WHERE s.tenant_id = ia.tenant_id AND s.key = 'mailbox_read_grants'
          AND jsonb_typeof(s.value -> 'owners' -> (ia.user_id::text)) = 'array'
          AND (s.value -> 'owners' -> (ia.user_id::text))
            @> jsonb_build_array(p_actor_user_id::text)
          AND EXISTS (SELECT 1 FROM public.user_profiles u
            WHERE u.tenant_id = ia.tenant_id AND u.user_id = ia.user_id)
          AND EXISTS (SELECT 1 FROM public.user_profiles u
            WHERE u.tenant_id = ia.tenant_id AND u.user_id = p_actor_user_id)
      )));
  IF NOT v_tenant_wide AND coalesce(cardinality(v_accounts), 0) = 0 THEN RETURN; END IF;
  IF p_literal IS NULL THEN RETURN; END IF;

  v_needle := lower(p_literal);
  v_pattern := '%' || replace(replace(replace(p_literal, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%';
  -- Only internal ASCII alphanumeric triples are necessary show_trgm keys.
  -- Short/non-ASCII literals have a complete scoped scan, never a result cap.
  SELECT array_agg(DISTINCT gram) INTO v_keys
  FROM (SELECT substr(v_needle, i, 3) AS gram
    FROM generate_series(1, length(v_needle) - 2) i) grams
  WHERE gram COLLATE "C" ~ '^[a-z0-9]{3}$';

  v_variants := ARRAY[p_literal];
  IF p_literal ~* 'ae|oe|ue' THEN
    v_variants := array_append(v_variants,
      regexp_replace(regexp_replace(regexp_replace(p_literal, 'ae', 'a', 'gi'), 'oe', 'o', 'gi'), 'ue', 'u', 'gi'));
  END IF;
  FOREACH v_variant IN ARRAY v_variants LOOP
    -- Keep the old structured parser's phrase/boolean matches in the union.
    v_part := websearch_to_tsquery('simple', public.unaccent(v_variant));
    IF numnode(v_part) > 0 THEN
      v_exact := CASE WHEN v_exact IS NULL THEN v_part ELSE v_exact || v_part END;
    END IF;
    SELECT to_tsquery('simple', coalesce(string_agg(quote_literal(lexeme) || ':*', ' & ' ORDER BY lexeme), ''))
      INTO v_part
    FROM unnest(tsvector_to_array(to_tsvector('simple', public.unaccent(v_variant)))) words(lexeme);
    IF numnode(v_part) > 0 THEN
      v_prefix := CASE WHEN v_prefix IS NULL THEN v_part ELSE v_prefix || v_part END;
    END IF;
  END LOOP;
  -- Supplied compiled queries preserve the gateway's exact existing prefix score.
  -- Do not rank against the wider exact/phrase union: that would reorder old hits.
  v_rank := CASE WHEN p_compiled_query IS NULL THEN v_prefix ELSE p_compiled_query::tsquery END;
  -- Matching always includes the literal-derived prefix and exact union,
  -- independently of a caller supplying an exact-only query for its old ranking.
  v_match := v_exact;
  IF v_prefix IS NOT NULL AND numnode(v_prefix) > 0 THEN
    v_match := CASE WHEN v_match IS NULL THEN v_prefix ELSE v_match || v_prefix END;
  END IF;
  IF v_rank IS NOT NULL AND numnode(v_rank) > 0 THEN
    v_match := CASE WHEN v_match IS NULL THEN v_rank ELSE v_match || v_rank END;
  END IF;

  -- EXECUTE receives typed values, not interpolated user SQL, and plans each term
  -- with its actual keys/query. Scope materializes only metadata/recipients, never
  -- source bodies or all search vectors. Each physical index remains one branch
  -- of this single candidate function, with no branch-specific result limit.
  RETURN QUERY EXECUTE $query$
    WITH scoped AS MATERIALIZED (
      SELECT m.id, m.received_at, m.sent_at, m.ingested_at,
        m.to_addrs, m.cc_addrs, a.account_email
      FROM public.email_message m
      LEFT JOIN public.integration_account a ON a.id = m.source_account_id
      WHERE m.tenant_id = $1
        -- The closed null-session-user retrieval_fusion population historically
        -- includes stored orphan/null-account mail. Only that exact authority
        -- preserves it; a present account must always match tenant AND owner.
        AND (($13 AND a.id IS NULL) OR (m.source_account_id = ANY($2)
          AND a.tenant_id = m.tenant_id AND a.user_id = m.user_id))
        AND (coalesce(cardinality($14::uuid[]), 0) = 0 OR m.source_account_id = ANY($14))
        AND ($3::text IS NULL OR $3 = 'all' OR m.direction = $3)
        AND ($4::timestamptz IS NULL OR
          CASE WHEN $7 = 'complete' THEN m.received_at
            ELSE coalesce(m.received_at, m.sent_at, m.ingested_at) END >= $4)
        AND ($5::timestamptz IS NULL OR
          CASE WHEN $7 = 'complete' THEN m.received_at
            ELSE coalesce(m.received_at, m.sent_at, m.ingested_at) END < $5)
        AND (NOT $6 OR m.is_auto_generated = false)
        AND ($7 = 'complete' OR (
          m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL
          AND CASE WHEN m.message_kind IN ('received', 'sent', 'draft', 'sara_draft')
              THEN m.message_kind
            ELSE public.email_message_effective_kind_v1(m.message_kind, m.direction,
              m.flags, m.raw, m.folder_role, m.source_provider::text)
            END IN ('received', 'sent')
          AND CASE
            WHEN m.deleted_at IS NOT NULL OR m.folder_role = 'trash'
              OR m.flags ->> 'deleted' = 'true'
              OR coalesce(m.flags -> 'labels', '[]'::jsonb) @> '["TRASH"]'::jsonb
              OR coalesce(m.flags -> 'raw', '[]'::jsonb) @> jsonb_build_array(chr(92) || 'Deleted')
              THEN 'deleted'
            WHEN m.message_kind IN ('received', 'sent', 'draft', 'sara_draft')
              AND m.provider_state IN ('active', 'draft', 'deleted') THEN m.provider_state
            ELSE public.email_message_effective_provider_state_v1(m.provider_state, m.deleted_at,
              m.flags, m.raw, m.folder_role,
              CASE WHEN m.message_kind IN ('received', 'sent', 'draft', 'sara_draft')
                THEN m.message_kind
              ELSE public.email_message_effective_kind_v1(m.message_kind, m.direction,
                m.flags, m.raw, m.folder_role, m.source_provider::text) END)
            END <> 'deleted'
          AND NOT EXISTS (SELECT 1 FROM public.object_ref mr
            WHERE mr.tenant_id = m.tenant_id AND mr.object_type = 'email_message'
              AND mr.object_id = m.id AND (mr.no_ai_usage = true OR mr.deleted_at IS NOT NULL))
        ))
    ), keyed AS MATERIALIZED (
      SELECT d.message_id FROM public.email_workspace_search_document d
      WHERE $10::text[] IS NOT NULL AND public.show_trgm(d.content) @> $10
        AND strpos($8, E'\n') = 0
    ), document_ids AS MATERIALIZED (
      SELECT s.id FROM keyed k JOIN scoped s ON s.id = k.message_id
      CROSS JOIN LATERAL (
        SELECT d.content FROM public.email_workspace_search_document d
        WHERE d.message_id = s.id OFFSET 0
      ) document
      WHERE strpos(document.content, $8) > 0
      UNION ALL
      SELECT s.id FROM scoped s
      CROSS JOIN LATERAL (
        SELECT d.content FROM public.email_workspace_search_document d
        WHERE d.message_id = s.id OFFSET 0
      ) document
      WHERE $10::text[] IS NULL AND strpos($8, E'\n') = 0
        AND strpos(document.content, $8) > 0
    ), missing AS MATERIALIZED (
      -- Set subtraction gives one narrow document identity scan, instead of a
      -- global correlated completeness probe for every scoped message.
      SELECT s.id FROM scoped s
      EXCEPT SELECT d.message_id FROM public.email_workspace_search_document d
    ), source_verify AS MATERIALIZED (
      SELECT s.id FROM scoped s WHERE strpos($8, E'\n') > 0
      UNION ALL
      SELECT m.id FROM missing m WHERE strpos($8, E'\n') = 0
    ), fallback_ids AS MATERIALIZED (
      SELECT v.id FROM source_verify v
      CROSS JOIN LATERAL (
        SELECT m.subject, m.snippet, m.from_name, m.from_email_norm, m.from_addr,
          m.body_clean_text, m.body_text, m.body_html
        FROM public.email_message m WHERE m.id = v.id OFFSET 0
      ) original
      WHERE original.subject ILIKE $9 OR original.snippet ILIKE $9
        OR original.from_name ILIKE $9 OR original.from_email_norm ILIKE $9
        OR original.from_addr::text ILIKE $9 OR original.body_clean_text ILIKE $9
        OR original.body_text ILIKE $9 OR original.body_html ILIKE $9
    ), vector_ids AS MATERIALIZED (
      SELECT m.id, coalesce(ts_rank_cd(m.search_vector, $12), 0)::double precision AS score
      FROM public.email_message m
      -- Closed retrieval fusion also indexes orphan/null-account word hits.
      -- The shared scoped join below is authoritative for every emitted hit.
      WHERE m.tenant_id = $1 AND ($13 OR m.source_account_id = ANY($2))
        AND m.search_vector @@ $11::tsquery
    ), matches AS (
      SELECT d.id, 0::double precision AS score, true AS doc, false AS word, false AS recipient
      FROM document_ids d
      UNION ALL SELECT f.id, 0::double precision, true, false, false FROM fallback_ids f
      UNION ALL SELECT v.id, v.score, false, true, false
        FROM vector_ids v JOIN scoped s ON s.id = v.id
      UNION ALL SELECT s.id, 0::double precision, false, false, true FROM scoped s
        WHERE s.to_addrs::text ILIKE $9 OR s.cc_addrs::text ILIKE $9 OR s.account_email ILIKE $9
    ), merged AS (
      SELECT hits.id, max(hits.score) AS score, bool_or(hits.doc) AS doc,
        bool_or(hits.word) AS word, bool_or(hits.recipient) AS recipient
      FROM matches hits GROUP BY hits.id
    )
    SELECT s.id, s.received_at, s.sent_at, s.ingested_at,
      m.score, m.doc, m.word, m.recipient
    FROM merged m JOIN scoped s ON s.id = m.id
  $query$ USING p_tenant_id, v_accounts, p_direction, p_from, p_to_exclusive,
    coalesce(p_exclude_auto_generated, false), p_mode, v_needle, v_pattern, v_keys, v_match, v_rank,
    v_tenant_wide, p_account_ids;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_email_search_candidates(uuid,uuid,uuid[],text,text,text,text,timestamptz,timestamptz,boolean,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sara_email_search_candidates(uuid,uuid,uuid[],text,text,text,text,timestamptz,timestamptz,boolean,text)
  TO sara_app;
SET LOCAL ROLE sara_migration_admin;
