/**
 * Migration: Tenant-scoped paged sparse email candidate lookup v2
 *
 * The v1 function was intentionally bounded to 101 rows. That was safe for a
 * preview tool, but it made broad Broker-owned research silently stop at the
 * first page. This sibling function keeps the same tenant and RLS boundary
 * while adding an explicit offset so a budgeted research run can continue
 * through the indexed candidate set without exposing message content.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE OR REPLACE FUNCTION public.sara_email_sparse_candidate_page_lookup(
  p_tenant_id UUID,
  p_query_terms TEXT[],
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
  v_query TSQUERY;
  v_term TEXT;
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
  SELECT
    em.id AS message_id,
    ts_rank_cd(em.search_vector, v_query)::DOUBLE PRECISION AS sparse_score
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
    AND em.search_vector @@ v_query
  ORDER BY
    ts_rank_cd(em.search_vector, v_query) DESC,
    COALESCE(em.received_at, em.sent_at, em.ingested_at) DESC,
    em.id DESC
  OFFSET v_offset
  LIMIT v_limit;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_email_sparse_candidate_page_lookup(
  UUID,
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  BOOLEAN,
  INTEGER,
  INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.sara_email_sparse_candidate_page_lookup(
  UUID,
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  BOOLEAN,
  INTEGER,
  INTEGER
) TO sara_app;
`

export const rollbackSql = `
REVOKE ALL ON FUNCTION public.sara_email_sparse_candidate_page_lookup(
  UUID,
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  BOOLEAN,
  INTEGER,
  INTEGER
) FROM PUBLIC;

DROP FUNCTION IF EXISTS public.sara_email_sparse_candidate_page_lookup(
  UUID,
  TEXT[],
  TEXT,
  UUID[],
  TIMESTAMPTZ,
  TIMESTAMPTZ,
  BOOLEAN,
  INTEGER,
  INTEGER
);
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
