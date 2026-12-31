-- @@ is not leakproof: forced RLS prevents the structured caller from using GIN.
-- Return only candidate identities, without a result cap. The canonical caller
-- retains its RLS, NoAI, participant/date/exclusion filters, ordering and cursor.
SET LOCAL lock_timeout = '2s';

-- The existing NOLOGIN/BYPASSRLS owner must independently check current mailbox
-- grants. No runtime-role grants, table policies or role attributes are changed.
GRANT SELECT (tenant_id, key, value) ON public.tenant_settings TO sara_rls_definer;
GRANT SELECT (tenant_id, user_id) ON public.user_profiles TO sara_rls_definer;
GRANT SELECT (tenant_id, object_type, object_id, no_ai_usage, deleted_at, work_capture_owner_id)
  ON public.object_ref TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

CREATE FUNCTION public.sara_email_structured_fts_candidates(
  p_tenant_id uuid,
  p_actor_user_id uuid,
  p_source_account_ids uuid[],
  p_terms text[]
) RETURNS TABLE(id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_accounts uuid[];
  v_term text;
  v_query tsquery;
  v_part tsquery;
BEGIN
  IF p_tenant_id IS NULL OR p_actor_user_id IS NULL
    OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id()
    OR p_actor_user_id IS DISTINCT FROM public.app_current_user_id()
  THEN
    RAISE EXCEPTION 'Structured mail search requires the authenticated tenant and actor'
      USING ERRCODE = '42501';
  END IF;
  IF COALESCE(cardinality(p_source_account_ids), 0) = 0
    OR COALESCE(cardinality(p_terms), 0) = 0
  THEN
    RAISE EXCEPTION 'Structured mail search requires explicit mailbox scope and terms'
      USING ERRCODE = '42501';
  END IF;

  -- Same active-own-or-explicit-same-tenant-grant predicate as MailboxReadAccess.
  SELECT array_agg(ia.id) INTO v_accounts
  FROM public.integration_account ia
  WHERE ia.tenant_id = p_tenant_id AND ia.status = 'active'
    AND ia.id = ANY(p_source_account_ids)
    AND (ia.user_id = p_actor_user_id OR EXISTS (
      SELECT 1 FROM public.tenant_settings s
      WHERE s.tenant_id = ia.tenant_id AND s.key = 'mailbox_read_grants'
        AND jsonb_typeof(s.value -> 'owners' -> (ia.user_id::text)) = 'array'
        AND (s.value -> 'owners' -> (ia.user_id::text))
          @> jsonb_build_array(p_actor_user_id::text)
        AND EXISTS (SELECT 1 FROM public.user_profiles u
          WHERE u.tenant_id = ia.tenant_id AND u.user_id = ia.user_id)
        AND EXISTS (SELECT 1 FROM public.user_profiles u
          WHERE u.tenant_id = ia.tenant_id AND u.user_id = p_actor_user_id)
    ));
  IF COALESCE(cardinality(v_accounts), 0) = 0 THEN
    RAISE EXCEPTION 'Structured mail search requires an active readable mailbox'
      USING ERRCODE = '42501';
  END IF;

  -- Preserve AND between separately parsed terms (including phrases and OR
  -- inside each term). An empty parsed term must still match nothing.
  FOREACH v_term IN ARRAY p_terms LOOP
    IF v_term IS NULL THEN RETURN; END IF;
    v_part := websearch_to_tsquery('simple', public.unaccent(v_term));
    IF numnode(v_part) = 0 THEN RETURN; END IF;
    v_query := CASE WHEN v_query IS NULL THEN v_part ELSE v_query && v_part END;
  END LOOP;

  -- A fresh value-specific plan avoids a generic account scan for selective FTS.
  -- %L quotes only the parsed tsquery; tenant/account values remain typed binds.
  RETURN QUERY EXECUTE format(
    'SELECT em.id FROM public.email_message em
     JOIN public.integration_account ia ON ia.id = em.source_account_id
       AND ia.tenant_id = em.tenant_id AND ia.user_id = em.user_id
     WHERE em.tenant_id = $1 AND em.source_account_id = ANY($2)
       AND em.deleted_at IS NULL AND em.search_vector @@ %L::tsquery
       AND NOT EXISTS (
         SELECT 1 FROM public.object_ref mr
         WHERE mr.tenant_id = em.tenant_id AND mr.object_type = ''email_message''
           AND mr.object_id = em.id AND mr.work_capture_owner_id IS NULL
           AND (mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL)
       )',
    v_query::text
  ) USING p_tenant_id, v_accounts;
END;
$function$;

REVOKE ALL ON FUNCTION public.sara_email_structured_fts_candidates(uuid, uuid, uuid[], text[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sara_email_structured_fts_candidates(uuid, uuid, uuid[], text[])
  TO sara_app;
SET LOCAL ROLE sara_migration_admin;
