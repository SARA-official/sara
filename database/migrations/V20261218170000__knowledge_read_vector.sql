-- Dense vector copy per epoch. The epoch build stores one row per
-- member vector in knowledge_read_vector_v1; the door reader then computes the
-- cosine distance over this single relation instead of joining
-- prepared_chunk_embedding -> rag_chunk -> atomic_unit_representation_binding
-- and detoasting the live vector per read.
-- Additive: new table, no rewrite of a hot table, no index beyond the PK.
-- publish_knowledge_read_epoch gains three branches (start: copy vectors from
-- prior epoch, append: store vectors from the block batch, refresh: delete
-- vectors of changed keys). All other branches are unchanged.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.knowledge_read_vector_v1 (
  epoch uuid NOT NULL REFERENCES public.knowledge_read_epoch_v1 ON DELETE CASCADE,
  unit_id uuid NOT NULL,
  embedding_id uuid NOT NULL,
  object_type text NOT NULL,
  embedding vector NOT NULL,
  PRIMARY KEY (epoch, unit_id, embedding_id)
);
ALTER TABLE public.knowledge_read_vector_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_read_vector_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_read_vector_v1 FROM PUBLIC,anon,authenticated,service_role,sara_app;
CREATE POLICY writer ON public.knowledge_read_vector_v1 TO sara_migration_admin USING(true) WITH CHECK(true);
CREATE POLICY reader ON public.knowledge_read_vector_v1 FOR SELECT TO sara_app USING (
  epoch IN (SELECT e.epoch FROM public.knowledge_read_epoch_v1 e)
);
GRANT SELECT ON public.knowledge_read_vector_v1 TO sara_app;

CREATE OR REPLACE FUNCTION public.publish_knowledge_read_epoch(
  target uuid, expected_source bigint, expected_policy bigint, expected_format integer,
  expected_boundary timestamptz, operation text, batch jsonb
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $publish$
DECLARE
  tenant uuid := public.app_current_tenant_id();
  actor uuid := public.app_current_user_id();
  audience text := public.app_current_tenant_role();
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  scope bytea := decode(current_setting('app.knowledge_scope_hash',true),'hex');
  prior uuid;
  keys uuid[];
  removed bigint[];
  start_d bigint := 0;
  base_d bigint := 0;
  tracked bigint;
  pending uuid[];
  stored_boundary timestamptz;
  current_source bigint;
  current_policy bigint;
  current_index bigint;
  current_boundary timestamptz;
BEGIN
  IF scope IS NULL OR public.app_is_platform_admin() OR expected_format<>1 OR
    NOT EXISTS (SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
      WHERE u.tenant_id=tenant AND u.user_id=actor AND u.role=audience AND p.is_active)
    THEN RETURN NULL; END IF;
  IF operation='start' THEN
    IF batch->>'previous' IS NOT NULL THEN
      prior := (batch->>'previous')::uuid;
      keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
      IF NOT EXISTS (SELECT FROM public.knowledge_read_epoch_v1 e WHERE e.epoch=prior AND e.ready
        AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor AND e.tenant_role=audience
        AND e.scope_digest=scope AND e.format_version=expected_format AND e.tracked_revision=expected_source
        AND e.changed_ids <@ keys AND (e.next_boundary IS NULL OR e.next_boundary>clock_timestamp()))
        THEN RETURN NULL; END IF;
    END IF;
    IF prior IS NULL THEN
      SELECT r.source_revision,r.policy_revision,r.next_validity_change_at
        INTO current_source,current_policy,current_boundary
        FROM public.knowledge_delivery_revision r
        WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
          AND r.source_revision=r.index_revision
          AND (r.next_validity_change_at IS NULL OR r.next_validity_change_at>clock_timestamp())
        FOR SHARE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      INSERT INTO public.knowledge_read_epoch_v1(epoch,tenant_id,workspace_key,actor_id,tenant_role,scope_digest,
        source_revision,policy_revision,format_version,next_boundary,tracked_revision)
        VALUES(target,tenant,workspace,actor,audience,scope,current_source,current_policy,expected_format,
          current_boundary,current_source) ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO public.knowledge_read_epoch_v1(epoch,tenant_id,workspace_key,actor_id,tenant_role,scope_digest,
        source_revision,policy_revision,format_version,next_boundary,tracked_revision)
        VALUES(target,tenant,workspace,actor,audience,scope,expected_source,expected_policy,expected_format,
          expected_boundary,expected_source) ON CONFLICT DO NOTHING;
    END IF;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF prior IS NULL THEN RETURN 0; END IF;

    SELECT coalesce(array_agg(d) FILTER(WHERE unit_id=ANY(keys)),'{}'),coalesce((max(d)/512+1)*512,0)
      INTO removed,start_d FROM public.knowledge_read_member_v1 WHERE epoch=prior;
    INSERT INTO public.knowledge_read_member_v1
      SELECT target,d,unit_id,version_digest,head_id,head_version,observed_at,flags,tie,status,source_digest
      FROM public.knowledge_read_member_v1 WHERE epoch=prior AND NOT unit_id=ANY(keys);
    INSERT INTO public.knowledge_read_term_v1
      SELECT target,t.channel,t.term_digest,t.shard,p.ds,p.tf,p.lengths,0
      FROM public.knowledge_read_term_v1 t CROSS JOIN LATERAL (
        SELECT array_agg(d ORDER BY d) ds,array_agg(f ORDER BY d) tf,array_agg(l ORDER BY d) lengths
        FROM unnest(t.ds,t.tf,t.lengths) a(d,f,l) WHERE NOT d=ANY(removed)
      ) p WHERE t.epoch=prior AND p.ds IS NOT NULL;
    INSERT INTO public.knowledge_read_symbol_v1
      SELECT target,s.kind,s.tag_digest,s.symbol_id,s.token_ciphertext FROM public.knowledge_read_symbol_v1 s
      WHERE s.epoch=prior AND EXISTS (SELECT FROM public.knowledge_read_route_v1 r
        WHERE r.epoch=prior AND r.symbol_id=s.symbol_id AND NOT r.ds <@ removed);
    INSERT INTO public.knowledge_read_route_v1
      SELECT target,symbol_id,stage,shard,ARRAY(SELECT d FROM unnest(ds) d WHERE NOT d=ANY(removed))
      FROM public.knowledge_read_route_v1 WHERE epoch=prior AND NOT ds <@ removed;
    INSERT INTO public.knowledge_read_vector_v1
      SELECT target,unit_id,embedding_id,object_type,embedding
      FROM public.knowledge_read_vector_v1 WHERE epoch=prior AND NOT unit_id=ANY(keys);
    RETURN start_d;
  END IF;

  IF operation='abandon' THEN
    UPDATE public.knowledge_read_epoch_v1 SET tracked_revision=NULL,changed_ids='{}'
      WHERE epoch=target AND NOT ready AND tracked_revision IS NOT NULL
        AND tenant_id=tenant AND workspace_key=workspace AND actor_id=actor AND tenant_role=audience
        AND scope_digest=scope AND format_version=expected_format;
    IF FOUND THEN RETURN 1; END IF;
    DELETE FROM public.knowledge_read_epoch_v1 WHERE epoch=target AND NOT ready
      AND tenant_id=tenant AND workspace_key=workspace AND actor_id=actor AND tenant_role=audience
      AND scope_digest=scope AND format_version=expected_format;
    RETURN 0;
  END IF;

  IF NOT EXISTS (SELECT FROM public.knowledge_read_epoch_v1 e WHERE e.epoch=target AND NOT e.ready
      AND e.tenant_id=tenant AND e.workspace_key=workspace
      AND e.actor_id=actor AND e.tenant_role=audience AND e.scope_digest=scope
      AND e.format_version=expected_format AND e.tracked_revision>=expected_source)
    THEN RETURN NULL; END IF;

  IF operation='append' THEN
    INSERT INTO public.knowledge_read_member_v1
      SELECT target,d,unit_id,decode(version_digest,'hex'),head_id,head_version,observed_at,flags,tie,status,decode(source_digest,'hex')
      FROM jsonb_to_recordset(batch->'members') m(d bigint,unit_id uuid,version_digest text,head_id uuid,
        head_version bigint,observed_at timestamptz,flags integer,tie bigint,status text,source_digest text);
    INSERT INTO public.knowledge_read_term_v1
      SELECT target,channel,decode(term_digest,'hex'),shard,ds,tf,lengths,0
      FROM jsonb_to_recordset(batch->'terms') t(channel text,term_digest text,shard bigint,ds bigint[],tf int[],lengths int[]);
    INSERT INTO public.knowledge_read_symbol_v1
      SELECT target,kind,decode(tag_digest,'hex'),symbol_id,decode(token_ciphertext,'base64')
      FROM jsonb_to_recordset(batch->'symbols') s(kind text,tag_digest text,symbol_id uuid,token_ciphertext text)
      ON CONFLICT DO NOTHING;
    INSERT INTO public.knowledge_read_route_v1
      SELECT target,symbol_id,stage,shard,ds
      FROM jsonb_to_recordset(batch->'routes') r(symbol_id uuid,stage int,shard bigint,ds bigint[]);
    -- The function search_path is pg_catalog, pg_temp; pgvector lives in public.
    -- A unit admitted in two versions sends its rows twice: keep the first.
    INSERT INTO public.knowledge_read_vector_v1
      SELECT target,v.unit_id,v.embedding_id,v.object_type,v.embedding::public.vector
      FROM jsonb_to_recordset(coalesce(batch->'vectors','[]'::jsonb))
        v(unit_id uuid,embedding_id uuid,object_type text,embedding text)
      ON CONFLICT DO NOTHING;
    RETURN jsonb_array_length(batch->'members');
  END IF;

  IF operation='refresh' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    SELECT coalesce((max(d)/512+1)*512,0) INTO base_d
      FROM public.knowledge_read_member_v1 WHERE epoch=target;
    SELECT coalesce(array_agg(d),'{}') INTO removed
      FROM public.knowledge_read_member_v1 WHERE epoch=target AND unit_id=ANY(keys);
    DELETE FROM public.knowledge_read_member_v1 WHERE epoch=target AND unit_id=ANY(keys);
    DELETE FROM public.knowledge_read_vector_v1 WHERE epoch=target AND unit_id=ANY(keys);
    IF cardinality(removed)>0 THEN
      DELETE FROM public.knowledge_read_term_v1 t WHERE t.epoch=target AND t.ds <@ removed;
      UPDATE public.knowledge_read_term_v1 t SET
        ds=ARRAY(SELECT d FROM unnest(t.ds) d WHERE NOT d=ANY(removed)),
        tf=(SELECT array_agg(f ORDER BY o) FROM unnest(t.ds,t.tf) WITH ORDINALITY a(d,f,o)
          WHERE NOT d=ANY(removed)),
        lengths=(SELECT array_agg(l ORDER BY o) FROM unnest(t.ds,t.lengths) WITH ORDINALITY a(d,l,o)
          WHERE NOT d=ANY(removed))
        WHERE t.epoch=target AND t.ds && removed;
      DELETE FROM public.knowledge_read_route_v1 r WHERE r.epoch=target AND r.ds <@ removed;
      UPDATE public.knowledge_read_route_v1 r
        SET ds=ARRAY(SELECT d FROM unnest(r.ds) d WHERE NOT d=ANY(removed))
        WHERE r.epoch=target AND r.ds && removed;
      DELETE FROM public.knowledge_read_symbol_v1 s WHERE s.epoch=target
        AND NOT EXISTS (SELECT FROM public.knowledge_read_route_v1 r
          WHERE r.epoch=target AND r.symbol_id=s.symbol_id);
    END IF;
    RETURN base_d;
  END IF;

  IF operation='take' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    UPDATE public.knowledge_read_epoch_v1 e
      SET changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
      WHERE e.epoch=target;
    RETURN cardinality(keys);
  END IF;

  IF operation='settle' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    SELECT e.tracked_revision INTO tracked FROM public.knowledge_read_epoch_v1 e WHERE e.epoch=target;
    IF tracked IS DISTINCT FROM expected_source THEN RETURN 0; END IF;
    UPDATE public.knowledge_read_epoch_v1 e
      SET changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
      WHERE e.epoch=target;
    RETURN 1;
  END IF;

  IF operation IS DISTINCT FROM 'finish' THEN RETURN NULL; END IF;
  PERFORM public.knowledge_read_epoch_seal(target);
  SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
    INTO current_source,current_policy,current_index,current_boundary
    FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
    FOR SHARE;
  SELECT e.tracked_revision,e.changed_ids,e.next_boundary INTO tracked,pending,stored_boundary
    FROM public.knowledge_read_epoch_v1 e
    WHERE e.epoch=target AND NOT e.ready AND e.tenant_id=tenant AND e.workspace_key=workspace
      AND e.actor_id=actor AND e.tenant_role=audience AND e.scope_digest=scope
      AND e.format_version=expected_format;
  IF NOT FOUND OR tracked IS NULL OR current_source<>current_index
    OR (stored_boundary IS NOT NULL AND stored_boundary<=clock_timestamp())
    OR current_boundary IS DISTINCT FROM stored_boundary
    OR tracked<current_source THEN
    UPDATE public.knowledge_read_epoch_v1 SET tracked_revision=NULL,changed_ids='{}'
      WHERE epoch=target AND NOT ready AND tenant_id=tenant AND workspace_key=workspace AND actor_id=actor
        AND tenant_role=audience AND scope_digest=scope;
    RETURN NULL; END IF;
  UPDATE public.knowledge_read_epoch_v1 e
    SET tracked_revision=NULL,changed_ids='{}'
    WHERE e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
      AND e.scope_digest=scope AND e.ready AND e.tracked_revision IS NOT NULL;
  UPDATE public.knowledge_read_epoch_v1 SET ready=true,tracked_revision=current_source,
    source_revision=current_source,policy_revision=current_policy,next_boundary=current_boundary
    WHERE epoch=target;
  RETURN 1;
END
$publish$;
REVOKE ALL ON FUNCTION public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb) TO sara_app;
