-- Exact Research counts need the existing GIN through the governed definer:
-- forced RLS prevents sara_app (and the migration owner) from indexing @@.
-- No application-table policy, role attribute or runtime table privilege changes.
SET LOCAL lock_timeout = '2s';

-- Only the columns needed to independently revalidate active mailbox ownership.
-- Existing email_message SELECT belongs to this governed NOLOGIN role already.
GRANT SELECT (id, tenant_id, user_id, status)
  ON public.integration_account TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

CREATE FUNCTION public.sara_email_term_counts(
  p_tenant_id uuid,
  p_actor_user_id uuid,
  p_source_account_ids uuid[],
  p_terms text[]
) RETURNS TABLE(term text, matches integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_accounts uuid[];
  v_terms text[];
  v_term text;
  v_statement text := '';
  v_match text;
BEGIN
  IF p_tenant_id IS NULL OR p_actor_user_id IS NULL
    OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id()
    OR p_actor_user_id IS DISTINCT FROM public.app_current_user_id()
  THEN
    RAISE EXCEPTION 'Term counts require the authenticated tenant and actor'
      USING ERRCODE = '42501';
  END IF;
  IF COALESCE(cardinality(p_source_account_ids), 0) = 0 THEN
    RAISE EXCEPTION 'Term counts require explicit owned mailbox scope'
      USING ERRCODE = '42501';
  END IF;

  -- Keep all distinct offered terms, in first-offered order. The caller's
  -- existing bounded statement owns timeout/unknown handling, not a SQL limit.
  SELECT array_agg(offered.value ORDER BY offered.first_ordinal)
    INTO v_terms
  FROM (
    SELECT btrim(value) AS value, min(ordinal) AS first_ordinal
    FROM unnest(p_terms) WITH ORDINALITY AS supplied(value, ordinal)
    WHERE value IS NOT NULL AND btrim(value) <> ''
    GROUP BY btrim(value)
  ) AS offered;
  IF COALESCE(cardinality(v_terms), 0) = 0 THEN RETURN; END IF;

  SELECT array_agg(ia.id ORDER BY ia.id) INTO v_accounts
  FROM public.integration_account AS ia
  WHERE ia.tenant_id = p_tenant_id
    AND ia.user_id = p_actor_user_id
    AND ia.status = 'active'
    AND ia.id = ANY(p_source_account_ids);
  IF COALESCE(cardinality(v_accounts), 0) = 0 THEN
    RAISE EXCEPTION 'Term counts require an active owned mailbox'
      USING ERRCODE = '42501';
  END IF;

  -- Each branch has the canonical countTerms fulltext/unaccent predicate;
  -- addresses also match normalized To/Cc arrays, without double-counting.
  FOREACH v_term IN ARRAY v_terms LOOP
    v_match := format(
      'em.search_vector @@ websearch_to_tsquery(''simple'', public.unaccent(%L))',
      v_term
    );
    IF v_term ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
      v_match := format(
        '(%s OR em.to_emails_norm @> %L::jsonb OR em.cc_emails_norm @> %L::jsonb)',
        v_match,
        jsonb_build_array(lower(v_term))::text,
        jsonb_build_array(lower(v_term))::text
      );
    END IF;
    IF v_statement <> '' THEN v_statement := v_statement || ' UNION ALL '; END IF;
    v_statement := v_statement || format(
      'SELECT %L::text AS term, count(*)::integer AS matches
       FROM public.email_message AS em
       WHERE em.tenant_id = $1 AND em.user_id = $2
         AND em.source_account_id = ANY($3) AND em.deleted_at IS NULL
         AND (%s)',
      v_term, v_match
    );
  END LOOP;

  RETURN QUERY EXECUTE v_statement USING p_tenant_id, p_actor_user_id, v_accounts;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_email_term_counts(uuid, uuid, uuid[], text[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sara_email_term_counts(uuid, uuid, uuid[], text[])
  TO sara_app;

-- Restore Flyway history-write authority in the same transaction.
SET LOCAL ROLE sara_migration_admin;
