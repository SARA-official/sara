-- (SPEC-1.119-Epoch-Live.md, decided 17.12.2026 17:30 Vienna):
-- an epoch becomes ready under live traffic. The revision rises 1.3 to 2.9 times
-- per second (embeddings 63, mail sync 16 of 79 bumps in 60 s), so a start that
-- compares the passed expected revision with the current one refused every build
-- (18 of 18 on 17.12., 12 of 12 offline). Three changes in one function:
--   * start without `previous` reads source_revision, policy_revision and
--     next_validity_change_at of the tenant revision row FOR SHARE (only while
--     source_revision = index_revision and the validity boundary is in the
--     future) and writes exactly those values as the draft revision and as
--     tracked_revision, instead of the expected values the caller passed. The
--     caller takes its snapshot only after this commit, so the tracking chain
--     starts without a gap.
--   * new operation `take` removes the keys of the next pass from changed_ids
--     of the caller's own unfinished draft and returns their count. A key that
--     changes again after this commit is re-added by the trigger and handled by
--     the next pass.
--   * finish locks the revision row FOR SHARE before it reads tracked_revision,
--     changed_ids and next_boundary of the draft. A writer that held the row has
--     committed its bump together with the draft's tracking, so the draft read is
--     never older than current_source (today the order was reversed: the lock
--     arrived after the draft read and finish deleted an intact draft).
-- settle, refresh, append, abandon and the branch with `previous` stay literal.
-- Unchanged: reader policy (ready, tenant, actor, role, revision equality,
-- boundary), publish_knowledge_read_order, knowledge_delivery_changed(), every
-- tenant/RLS/NoAI/privacy guard, no cap and no time limit.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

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
      -- A fresh draft starts at the committed current revision, read under the
      -- row lock every tracked write needs. No write commits between this read
      -- and the draft, so the trigger chain starts without a gap; the caller
      -- takes its snapshot only after this commit.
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

    -- Keep stable ordinals, including holes. Never copy a changed membership,
    -- a posting for it, or a dictionary entry with no remaining route.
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
    RETURN start_d;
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
    RETURN jsonb_array_length(batch->'members');
  END IF;

  -- Catch-up: drop what the changed keys owned, keep stable ordinals and append
  -- the new versions on fresh blocks above the current maximum.
  IF operation='refresh' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    SELECT coalesce((max(d)/512+1)*512,0) INTO base_d
      FROM public.knowledge_read_member_v1 WHERE epoch=target;
    SELECT coalesce(array_agg(d),'{}') INTO removed
      FROM public.knowledge_read_member_v1 WHERE epoch=target AND unit_id=ANY(keys);
    DELETE FROM public.knowledge_read_member_v1 WHERE epoch=target AND unit_id=ANY(keys);
    IF cardinality(removed)>0 THEN
      -- Whole postings vanish first: an array_agg over the remaining rows would
      -- be NULL, and empty ds arrays violate the posting shape.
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

  -- Take the keys of the next pass BEFORE its snapshot. A key that changes
  -- again after this commit is re-added by the trigger and handled by the next
  -- pass; the pass itself runs on the newer revision because the caller builds
  -- after this transaction committed.
  IF operation='take' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    UPDATE public.knowledge_read_epoch_v1 e
      SET changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
      WHERE e.epoch=target;
    RETURN cardinality(keys);
  END IF;

  -- Clear only what this pass rebuilt. If the revision moved during the pass,
  -- every key stays pending and the next pass rewrites it at the newer state.
  IF operation='settle' THEN
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    SELECT e.tracked_revision INTO tracked FROM public.knowledge_read_epoch_v1 e WHERE e.epoch=target;
    IF tracked IS DISTINCT FROM expected_source THEN RETURN 0; END IF;
    UPDATE public.knowledge_read_epoch_v1 e
      SET changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
      WHERE e.epoch=target;
    RETURN 1;
  END IF;

  -- Abandoning a draft is the only delete; the reader never sees it.
  IF operation='abandon' THEN
    DELETE FROM public.knowledge_read_epoch_v1 WHERE epoch=target AND NOT ready
      AND tenant_id=tenant AND workspace_key=workspace AND actor_id=actor AND tenant_role=audience
      AND scope_digest=scope AND format_version=expected_format;
    RETURN 0;
  END IF;

  IF operation IS DISTINCT FROM 'finish' THEN RETURN NULL; END IF;
  -- Lock the revision row BEFORE reading the draft: a writer that held the row
  -- has committed its bump together with the draft's tracking, so tracked is
  -- never older than current_source below.
  -- Hold the revision row until commit: the reader demands source, index and
  -- policy equality, so ready and the published revision must land together.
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
    DELETE FROM public.knowledge_read_epoch_v1 WHERE epoch=target AND NOT ready
      AND tenant_id=tenant AND workspace_key=workspace AND actor_id=actor AND tenant_role=audience
      AND scope_digest=scope;
    RETURN NULL; END IF;
  -- A recorded change is not yet applied; the caller rewrites those keys.
  IF cardinality(pending)>0 THEN RETURN 0; END IF;
  -- Incremental builds can have holes. Restore admission order independently
  -- of physical block placement, including the original null-head ordering.
  UPDATE public.knowledge_read_member_v1 m SET tie=ordered.position
    FROM (SELECT d,row_number() OVER (ORDER BY observed_at DESC,unit_id DESC,head_id DESC)-1 AS position
      FROM public.knowledge_read_member_v1 WHERE epoch=target) ordered
    WHERE m.epoch=target AND m.d=ordered.d AND m.tie<>ordered.position;
  UPDATE public.knowledge_read_term_v1 t SET df=counts.n
    FROM (SELECT channel,term_digest,sum(cardinality(ds)) n FROM public.knowledge_read_term_v1
          WHERE epoch=target GROUP BY channel,term_digest) counts
    WHERE t.epoch=target AND t.channel=counts.channel AND t.term_digest=counts.term_digest;
  DELETE FROM public.knowledge_read_slice_v1 WHERE epoch=target;
  INSERT INTO public.knowledge_read_slice_v1
    SELECT target,d/512*512,count(*) FILTER(WHERE (flags & 1)=1),count(*) FILTER(WHERE (flags & 2)=2)
    FROM public.knowledge_read_member_v1 WHERE epoch=target GROUP BY d/512;
  -- Only the latest generation of this view needs change tracking.
  UPDATE public.knowledge_read_epoch_v1 e SET tracked_revision=NULL,changed_ids='{}'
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
