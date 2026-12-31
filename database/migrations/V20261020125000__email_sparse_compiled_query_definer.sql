-- Compiled prefix queries use the existing governed RLS-definer role.
-- No ownership transfer or new role privileges: migration_executor already has SET authority.
-- The original tsquery overload and postgres-owned text[] lookup remain unchanged.
SET LOCAL lock_timeout = '2s';
SET LOCAL ROLE sara_rls_definer;

CREATE FUNCTION public.sara_email_sparse_candidate_page_tsquery(
  p_tenant_id UUID,
  p_compiled_query TEXT,
  p_direction TEXT DEFAULT 'all',
  p_source_account_ids UUID[] DEFAULT NULL,
  p_from TIMESTAMPTZ DEFAULT NULL,
  p_to TIMESTAMPTZ DEFAULT NULL,
  p_exclude_auto_generated BOOLEAN DEFAULT FALSE,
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
  p_query TSQUERY;
  v_limit INTEGER;
  v_offset INTEGER;
BEGIN
  v_context_tenant := NULLIF(current_setting('app.tenant_id', true), '')::UUID;
  IF v_context_tenant IS NULL OR v_context_tenant <> p_tenant_id THEN
    RAISE EXCEPTION 'Tenant context does not authorize this email retrieval.'
      USING ERRCODE = '42501';
  END IF;

  IF p_direction IS NOT NULL AND p_direction NOT IN ('all', 'inbound', 'outbound') THEN
    RAISE EXCEPTION 'Unsupported email direction.' USING ERRCODE = '22023';
  END IF;

  p_query := p_compiled_query::tsquery;
  IF p_query IS NULL OR numnode(p_query) = 0 THEN
    RAISE EXCEPTION 'At least one searchable query term is required.' USING ERRCODE = '22023';
  END IF;

  v_offset := LEAST(GREATEST(COALESCE(p_candidate_offset, 0), 0), 1000000);
  v_limit := LEAST(GREATEST(COALESCE(p_candidate_limit, 101), 1), 501);
  PERFORM set_config('plan_cache_mode', 'force_custom_plan', true);

  RETURN QUERY
  SELECT
    em.id AS message_id,
    ts_rank_cd(em.search_vector, p_query)::DOUBLE PRECISION AS sparse_score
  FROM public.email_message AS em
  WHERE em.tenant_id = p_tenant_id
    AND em.deleted_at IS NULL
    AND (p_direction IS NULL OR p_direction = 'all' OR em.direction = p_direction)
    AND (
      p_source_account_ids IS NULL
      OR cardinality(p_source_account_ids) = 0
      OR em.source_account_id = ANY(p_source_account_ids)
    )
    AND (p_from IS NULL OR COALESCE(em.received_at, em.sent_at, em.ingested_at) >= p_from)
    AND (p_to IS NULL OR COALESCE(em.received_at, em.sent_at, em.ingested_at) <= p_to)
    AND (NOT COALESCE(p_exclude_auto_generated, FALSE) OR em.is_auto_generated = FALSE)
    AND em.search_vector @@ p_query
  ORDER BY
    ts_rank_cd(em.search_vector, p_query) DESC,
    COALESCE(em.received_at, em.sent_at, em.ingested_at) DESC,
    em.id DESC
  OFFSET v_offset
  LIMIT v_limit;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_email_sparse_candidate_page_tsquery(
  UUID, TEXT, TEXT, UUID[], TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN, INTEGER, INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.sara_email_sparse_candidate_page_tsquery(
  UUID, TEXT, TEXT, UUID[], TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN, INTEGER, INTEGER
) TO sara_app, service_role;

-- Restore Flyway history-write authority in the same transaction.
SET LOCAL ROLE sara_migration_admin;
