-- Keep inner multibyte trigram keys in the shared mail candidate search.
SET LOCAL ROLE sara_rls_definer;
CREATE OR REPLACE FUNCTION public.sara_email_search_candidates_v2(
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
  admitted_owners uuid[];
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
  -- Owned retained mail has no connection-status filter; granted mail remains active-only.
  SELECT coalesce(array_agg(a.id ORDER BY a.id),'{}'::uuid[]),
    coalesce(array_agg(a.user_id ORDER BY a.id),'{}'::uuid[])
  INTO admitted_accounts,admitted_owners
  FROM public.integration_account a
  WHERE a.tenant_id=tenant
    AND NOT (coalesce(a.capabilities,'{}'::jsonb) ? 'mail_archive')
    AND (coalesce(cardinality(p_account_ids),0)=0 OR a.id=ANY(p_account_ids))
    AND (tenant_wide OR a.user_id=actor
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
  SELECT array_agg(DISTINCT k) INTO keys
  FROM generate_series(1,length(needle)-2) i
  CROSS JOIN LATERAL (
    SELECT unnest(public.show_trgm(substr(needle,i,3)))
    EXCEPT SELECT unnest(public.show_trgm(substr(needle,i,2)))
    EXCEPT SELECT unnest(public.show_trgm(substr(needle,i+1,2)))
  ) t(k);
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
  -- Every branch is uncapped. Materialize candidate IDs and admitted account
  -- pairs without staging the actor's entire message population.
  RETURN QUERY EXECUTE $query$
    WITH admitted AS MATERIALIZED (
      SELECT x.account_id,x.owner_id
      FROM unnest($10::uuid[],$11::uuid[]) x(account_id,owner_id)
    ), document_plan AS NOT MATERIALIZED (
      SELECT NOT $9::boolean AND ($7::text[] IS NULL OR cardinality($7::text[]) >= 4)
        AS scope_before_substring
    ), keyed AS MATERIALIZED (
      SELECT d.message_id FROM public.email_workspace_visible_document d
      CROSS JOIN document_plan plan
      WHERE NOT plan.scope_before_substring
        AND ($7::text[] IS NULL OR public.show_trgm(d.content) @> $7)
        AND strpos(d.content,$6)>0
    ), document_hits AS MATERIALIZED (
      SELECT d.message_id
      FROM public.email_workspace_visible_document d
      JOIN public.email_message m ON m.id=d.message_id
        AND CASE WHEN m.id IS NOT NULL THEN strpos(d.content,$6)>0 ELSE false END
      CROSS JOIN document_plan plan
      WHERE plan.scope_before_substring
        AND m.tenant_id=$1
        AND (coalesce(cardinality($3),0)=0 OR m.source_account_id=ANY($3))
        AND ($4::timestamptz IS NULL OR m.received_at >= $4)
        AND ($5::timestamptz IS NULL OR m.received_at < $5)
        AND (m.source_account_id,m.user_id) IN (SELECT account_id,owner_id FROM admitted)
        AND ($7::text[] IS NULL OR public.show_trgm(d.content) @> $7)
      UNION ALL
      SELECT owned.id message_id FROM keyed k CROSS JOIN LATERAL (
        SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.received_at
        FROM public.email_message m WHERE m.id=k.message_id OFFSET 0
      ) owned
      CROSS JOIN document_plan plan
      WHERE NOT plan.scope_before_substring
        AND owned.tenant_id=$1
        AND (coalesce(cardinality($3),0)=0 OR owned.source_account_id=ANY($3))
        AND ($4::timestamptz IS NULL OR owned.received_at >= $4)
        AND ($5::timestamptz IS NULL OR owned.received_at < $5)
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
      AND ((owned.source_account_id,owned.user_id) IN (SELECT account_id,owner_id FROM admitted)
        -- Preserve the already closed fusion reader's stored orphan-mail population.
        OR ($9::boolean AND NOT EXISTS (SELECT 1 FROM public.integration_account a
          WHERE a.id=owned.source_account_id)))
      AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=owned.tenant_id
        AND r.object_type='email_message' AND r.object_id=owned.id
        AND (r.no_ai_usage=true OR r.deleted_at IS NOT NULL))
  $query$ USING tenant,actor,p_account_ids,p_from,p_to_exclusive,needle,keys,words,tenant_wide,admitted_accounts,admitted_owners;
END;
$candidates$;
SET LOCAL ROLE sara_migration_admin;
