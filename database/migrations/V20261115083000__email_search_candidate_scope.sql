-- 8.44 F-D7: preserve existing mailbox authority in one candidate function.
-- Authorized signature replacement, one capabilities-column grant, no data changes.
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';
GRANT SELECT (capabilities) ON public.integration_account TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;
DO $dependencies$
DECLARE old_function oid := 'public.sara_email_search_candidates_v2(uuid,uuid,text,uuid[],timestamptz,timestamptz)'::regprocedure;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_depend d WHERE d.refclassid='pg_proc'::regclass
    AND d.refobjid=old_function) THEN
    RAISE EXCEPTION 'Cannot replace six-input candidate signature: dependent objects remain';
  END IF;
END;
$dependencies$;
DROP FUNCTION public.sara_email_search_candidates_v2(uuid,uuid,text,uuid[],timestamptz,timestamptz) RESTRICT;
CREATE FUNCTION public.sara_email_search_candidates_v2(
  p_tenant_id uuid,p_actor_user_id uuid,p_literal text,p_account_ids uuid[],
  p_from timestamptz,p_to_exclusive timestamptz,p_scope_reason text DEFAULT NULL
) RETURNS TABLE(id uuid,received_at timestamptz,ingested_at timestamptz,hit_kinds text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $candidates$
DECLARE
  tenant uuid := public.app_current_tenant_id();
  actor uuid := public.app_current_user_id();
  tenant_wide boolean := false;
  admitted_accounts uuid[];
  needle text;
  keys text[];
  words tsquery;
  variant text;
  variants text[];
  part tsquery;
  prefix_part text;
  lexeme text;
BEGIN
  IF tenant IS NULL OR p_tenant_id IS DISTINCT FROM tenant THEN
    RETURN; -- A foreign or absent verified tenant has no readable candidate rows.
  END IF;
  IF p_actor_user_id IS NULL THEN
    IF actor IS NOT NULL OR p_scope_reason IS DISTINCT FROM 'retrieval_fusion' THEN
      RAISE EXCEPTION 'Actorless mail search requires closed retrieval_fusion scope' USING ERRCODE='42501';
    END IF;
    tenant_wide:=true;
  ELSIF actor IS NULL OR p_actor_user_id IS DISTINCT FROM actor OR p_scope_reason IS NOT NULL THEN
    RAISE EXCEPTION 'Mail search requires the verified actor without a tenant-wide reason' USING ERRCODE='42501';
  END IF;
  -- Account input narrows the server-owned authority; it never creates a grant.
  -- Same archive/owner-status/shared-profile rule as mailboxReadAccountPredicate.
  SELECT coalesce(array_agg(a.id),'{}'::uuid[]) INTO admitted_accounts
  FROM public.integration_account a
  WHERE a.tenant_id=tenant
    AND NOT (coalesce(a.capabilities,'{}'::jsonb) ? 'mail_archive')
    AND (coalesce(cardinality(p_account_ids),0)=0 OR a.id=ANY(p_account_ids))
    AND (tenant_wide OR (a.user_id=actor AND a.status IN ('active','error','paused'))
      OR (a.status='active' AND EXISTS (
        SELECT 1 FROM public.tenant_settings settings
        WHERE settings.tenant_id=a.tenant_id AND settings.key='mailbox_read_grants'
          AND jsonb_typeof(settings.value->'owners'->(a.user_id::text))='array'
          AND (settings.value->'owners'->(a.user_id::text)) @> jsonb_build_array(actor::text)
          AND EXISTS (SELECT 1 FROM public.user_profiles owner_profile
            WHERE owner_profile.tenant_id=a.tenant_id AND owner_profile.user_id=a.user_id)
          AND EXISTS (SELECT 1 FROM public.user_profiles actor_profile
            WHERE actor_profile.tenant_id=a.tenant_id AND actor_profile.user_id=actor)
      )));
  IF NOT tenant_wide AND cardinality(admitted_accounts)=0 THEN RETURN; END IF;
  IF p_literal IS NULL THEN RETURN; END IF;
  needle:=lower(p_literal);
  IF length(needle)>=2 AND left(needle,1)='"' AND right(needle,1)='"' THEN
    needle:=substr(needle,2,length(needle)-2);
  END IF;
  SELECT array_agg(DISTINCT gram) INTO keys FROM (
    SELECT substr(needle,i,3) gram FROM generate_series(1,length(needle)-2) i
  ) triples WHERE gram COLLATE "C" ~ '^[a-z0-9]{3}$';
  variants:=ARRAY[p_literal];
  IF p_literal ~* 'ae|oe|ue' THEN
    variants:=array_append(variants,regexp_replace(regexp_replace(regexp_replace(
      p_literal,'ae','a','gi'),'oe','o','gi'),'ue','u','gi'));
  END IF;
  FOREACH variant IN ARRAY variants LOOP
    part:=websearch_to_tsquery('simple',public.unaccent(variant));
    IF numnode(part)>0 THEN
      words:=CASE WHEN words IS NULL THEN part ELSE words||part END;
      -- The card permits word starts of at least four characters in the union.
      -- Retain those attachment/ss starts; short prefixes stay ranking-only.
      -- Quoted phrases remain strict phrases, never a prefix-AND substitute.
      IF position('"' IN variant)=0 THEN
        prefix_part:=part::text;
        FOR lexeme IN SELECT unnest(tsvector_to_array(to_tsvector('simple',public.unaccent(variant)))) LOOP
          IF length(lexeme)>=4 THEN
            prefix_part:=replace(prefix_part,quote_literal(lexeme),quote_literal(lexeme)||':*');
          END IF;
        END LOOP;
        words:=words||prefix_part::tsquery;
      END IF;
    END IF;
  END LOOP;
  -- Exact words plus the permitted >=4-character starts preserve vector-only
  -- attachment/ss matches. Short word starts come from the visible document.
  -- Missing documents are handled by the app reader before activation, never by
  -- a DEFINER read of speaker views or raw bodies. No caller switches here.
  -- Every branch is uncapped. Only candidate IDs are materialized, never the
  -- actor's entire message population before candidate generation.
  RETURN QUERY EXECUTE $query$
    WITH keyed AS MATERIALIZED (
      SELECT d.message_id FROM public.email_workspace_visible_document d
      WHERE $7::text[] IS NULL OR public.show_trgm(d.content) @> $7
    ), document_hits AS MATERIALIZED (
      SELECT owned.id message_id FROM keyed k CROSS JOIN LATERAL (
        SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.received_at
        FROM public.email_message m WHERE m.id=k.message_id OFFSET 0
      ) owned
      WHERE owned.tenant_id=$1
        AND (coalesce(cardinality($3),0)=0 OR owned.source_account_id=ANY($3))
        AND ($4::timestamptz IS NULL OR owned.received_at >= $4)
        AND ($5::timestamptz IS NULL OR owned.received_at < $5)
        AND EXISTS (SELECT 1 FROM public.email_workspace_visible_document d
          WHERE d.message_id=owned.id AND strpos(d.content,$6)>0)
    ), branches AS (
      SELECT d.message_id id,'substring'::text kind FROM document_hits d
      UNION ALL
      SELECT m.id,'word'::text FROM public.email_message m
      WHERE $8::tsquery IS NOT NULL AND m.search_vector @@ $8
        AND m.tenant_id=$1
        AND (coalesce(cardinality($3),0)=0 OR m.source_account_id=ANY($3))
        AND ($4::timestamptz IS NULL OR m.received_at >= $4)
        AND ($5::timestamptz IS NULL OR m.received_at < $5)
      UNION ALL
      SELECT m.id,'recipient'::text FROM public.integration_account a
      JOIN public.email_message m ON m.source_account_id=a.id
        AND m.tenant_id=a.tenant_id AND m.user_id=a.user_id
      WHERE a.tenant_id=$1 AND strpos(lower(a.account_email),$6)>0
        AND (coalesce(cardinality($3),0)=0 OR a.id=ANY($3))
        AND ($4::timestamptz IS NULL OR m.received_at >= $4)
        AND ($5::timestamptz IS NULL OR m.received_at < $5)
    ), candidates AS (
      SELECT b.id,array_agg(DISTINCT b.kind ORDER BY b.kind) kinds FROM branches b GROUP BY b.id
    )
    SELECT owned.id,owned.received_at,owned.ingested_at,c.kinds FROM candidates c
    CROSS JOIN LATERAL (
      SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.received_at,m.ingested_at
      FROM public.email_message m WHERE m.id=c.id OFFSET 0
    ) owned
    WHERE owned.tenant_id=$1
      AND (coalesce(cardinality($3),0)=0 OR owned.source_account_id=ANY($3))
      AND ($4::timestamptz IS NULL OR owned.received_at >= $4)
      AND ($5::timestamptz IS NULL OR owned.received_at < $5)
      AND (EXISTS (SELECT 1 FROM public.integration_account a
        WHERE a.id=owned.source_account_id AND a.id=ANY($10::uuid[])
          AND a.tenant_id=owned.tenant_id AND a.user_id=owned.user_id)
        -- Preserve the already closed fusion reader's stored orphan-mail population.
        OR ($9::boolean AND NOT EXISTS (SELECT 1 FROM public.integration_account a
          WHERE a.id=owned.source_account_id)))
      AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=owned.tenant_id
        AND r.object_type='email_message' AND r.object_id=owned.id
        AND (r.no_ai_usage=true OR r.deleted_at IS NOT NULL))
  $query$ USING tenant,actor,p_account_ids,p_from,p_to_exclusive,needle,keys,words,tenant_wide,admitted_accounts;
END;
$candidates$;
REVOKE ALL ON FUNCTION public.sara_email_search_candidates_v2(uuid,uuid,text,uuid[],timestamptz,timestamptz,text)
  FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT EXECUTE ON FUNCTION public.sara_email_search_candidates_v2(uuid,uuid,text,uuid[],timestamptz,timestamptz,text) TO sara_app;
SET LOCAL ROLE sara_migration_admin;

-- Fail closed if a pre-existing overload or default ACL would widen this API.
DO $contract$
DECLARE candidate oid := 'public.sara_email_search_candidates_v2(uuid,uuid,text,uuid[],timestamptz,timestamptz,text)'::regprocedure;
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname='sara_email_search_candidates_v2')<>1 THEN
    RAISE EXCEPTION 'Expected exactly one mail search candidate function';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      WHERE p.oid=candidate AND (acl.grantee NOT IN (
        'sara_app'::regrole::oid,'sara_rls_definer'::regrole::oid)
        OR acl.privilege_type<>'EXECUTE' OR acl.is_grantable)) THEN
    RAISE EXCEPTION 'Mail search candidate ACL exceeds the installed execute authority';
  END IF;
END;
$contract$;
