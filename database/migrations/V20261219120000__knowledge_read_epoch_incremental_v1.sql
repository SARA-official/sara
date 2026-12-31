-- DB-PERF WP1c: knowledge_read_epoch incrementally publish changed slices in place.
--
-- Before this migration every daily cut, every >500-change cut and every
-- keyed catch-up created a new epoch and copied the entire read model into it
-- (knowledge_read_route_v1 alone: 23.7M rows / 9 GB across the live epochs) or
-- re-ran the full 512-member block loop (44 append calls per publish). pg_stat
-- statements on Demo measured 1,733 publish_knowledge_read_epoch calls as
-- sara_app at 8,947 ms mean / 496 s max in 6 days, plus 20 catch-up calls at
-- 192.5 s mean. A ready epoch is kept and only the changed keys' slices/terms
-- are rewritten in one transaction; the request/order derived cache is
-- invalidated through content_revision, so readers never see a partial epoch
-- and never read an order computed for an older content generation.
-- Boundary expiry now marks the units whose validity changed instead of
-- forcing a full rebuild of every scope.
--
-- Additive: one column, two shard indexes, one replace of the boundary
-- refresh function, one private stats helper and the new delta function. The
-- existing publish_knowledge_read_epoch is not changed; full first builds keep
-- using it. Old superseded epochs are not deleted here (destructive retention
-- is propose-only).
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.knowledge_read_epoch_v1
  ADD COLUMN IF NOT EXISTS content_revision bigint NOT NULL DEFAULT 0;

-- Shard-scoped term/route maintenance: a changed member's old d lies in one
-- block (d/512), so only that block's posting arrays need rewriting instead of
-- scanning all ~500k terms / ~1.3M routes of the epoch.
CREATE INDEX IF NOT EXISTS knowledge_read_term_shard
  ON public.knowledge_read_term_v1 (epoch, shard);
CREATE INDEX IF NOT EXISTS knowledge_read_route_shard
  ON public.knowledge_read_route_v1 (epoch, shard);

-- Validity boundary expiry: advance the revision and mark the units whose
-- valid_from/valid_until crossed the expired boundary on every tracking epoch,
-- and move the epoch fence to the new revision/boundary so the epoch remains
-- readable while the overlay serves those units live.
CREATE OR REPLACE FUNCTION public.refresh_knowledge_read_boundary()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $boundary$
DECLARE
  tenant uuid := public.app_current_tenant_id();
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  old_boundary timestamptz;
  new_source bigint;
  new_policy bigint;
  new_boundary timestamptz;
  changed_units uuid[];
BEGIN
  IF public.app_is_platform_admin() OR NOT EXISTS (
    SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
    WHERE u.tenant_id=tenant AND u.user_id=public.app_current_user_id()
      AND u.role=public.app_current_tenant_role() AND p.is_active) THEN RETURN; END IF;
  SELECT r.next_validity_change_at INTO old_boundary
    FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=tenant AND r.workspace_key=workspace
      AND r.next_validity_change_at<=statement_timestamp() AND r.source_revision=r.index_revision
      AND r.format_version=1 FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.knowledge_delivery_revision
    SET source_revision=source_revision+1, index_revision=index_revision+1,
        policy_revision=policy_revision+1,
        next_validity_change_at=public.knowledge_delivery_next_validity(workspace)
    WHERE tenant_id=tenant AND workspace_key=workspace
    RETURNING source_revision, policy_revision, next_validity_change_at
      INTO new_source, new_policy, new_boundary;
  SELECT coalesce(array_agg(DISTINCT u.id),'{}') INTO changed_units
    FROM public.atomic_unit u
    WHERE u.tenant_id=tenant AND u.workspace_key=workspace
      AND ((u.valid_from IS NOT NULL AND u.valid_from>=old_boundary AND u.valid_from<=statement_timestamp())
        OR (u.valid_until IS NOT NULL AND u.valid_until>=old_boundary AND u.valid_until<=statement_timestamp()));
  UPDATE public.knowledge_read_epoch_v1 e SET tracked_revision=new_source,
    source_revision=new_source, policy_revision=new_policy, next_boundary=new_boundary,
    changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids || changed_units) k)
    WHERE e.tenant_id=tenant AND e.workspace_key=workspace AND e.tracked_revision=new_source-1;
END
$boundary$;
REVOKE ALL ON FUNCTION public.refresh_knowledge_read_boundary() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.refresh_knowledge_read_boundary() TO sara_app;

-- Recompute word/suffix symbol stats for exactly the symbols touched by a
-- delta. Called only from publish_knowledge_read_delta (owner sara_migration_admin).
CREATE OR REPLACE FUNCTION public.knowledge_read_refresh_symbol_stats(target uuid, symbols uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $stats$
BEGIN
  IF symbols IS NULL OR cardinality(symbols)=0 THEN RETURN; END IF;
  INSERT INTO public.knowledge_read_symbol_stats_v1(epoch,symbol_id,kind,frequency,first)
  SELECT target, s.symbol_id, s.kind, c.frequency, c.first
  FROM (
    SELECT r.symbol_id, count(*)::bigint AS frequency,
      min((m.tie << 32) + r.stage) AS first
    FROM public.knowledge_read_route_v1 r
    CROSS JOIN LATERAL unnest(r.ds) a(d)
    JOIN public.knowledge_read_member_v1 m ON m.epoch=r.epoch AND m.d=a.d
    WHERE r.epoch=target AND r.symbol_id=ANY(symbols)
    GROUP BY r.symbol_id
  ) c
  JOIN public.knowledge_read_symbol_v1 s ON s.epoch=target AND s.symbol_id=c.symbol_id
  WHERE s.kind IN ('word','suffix')
  ON CONFLICT (epoch,symbol_id) DO UPDATE
    SET kind=EXCLUDED.kind, frequency=EXCLUDED.frequency, first=EXCLUDED.first;
  DELETE FROM public.knowledge_read_symbol_stats_v1 st
    WHERE st.epoch=target AND st.symbol_id=ANY(symbols)
      AND NOT EXISTS (SELECT FROM public.knowledge_read_symbol_v1 s
        WHERE s.epoch=target AND s.symbol_id=st.symbol_id AND s.kind IN ('word','suffix'));
END
$stats$;
REVOKE ALL ON FUNCTION public.knowledge_read_refresh_symbol_stats(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role,sara_app;

-- In-place delta application on one ready epoch. Caller opens one transaction
-- and calls start, append (0..n blocks), finish with the same expected_* values.
-- start claims the epoch row with its xmin; append/finish only accept a row
-- claimed by the current transaction, and the revision row is held FOR SHARE
-- from start to commit so no tracked writer can advance the chain mid-delta.
CREATE OR REPLACE FUNCTION public.publish_knowledge_read_delta(
  target uuid, expected_source bigint, expected_policy bigint, expected_format integer,
  expected_boundary timestamptz, operation text, batch jsonb
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $delta$
DECLARE
  tenant uuid := public.app_current_tenant_id();
  actor uuid := public.app_current_user_id();
  audience text := public.app_current_tenant_role();
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  scope bytea := decode(current_setting('app.knowledge_scope_hash',true),'hex');
  keys uuid[];
  removed bigint[];
  dirty_shards bigint[];
  touched bigint[];
  new_shards bigint[];
  base_d bigint;
  passed_base bigint;
  old_channels text[];
  old_digests bytea[];
  old_symbols uuid[];
  new_symbols uuid[];
  current_source bigint;
  current_policy bigint;
  current_index bigint;
  current_boundary timestamptz;
  epoch_row public.knowledge_read_epoch_v1%ROWTYPE;
BEGIN
  IF scope IS NULL OR public.app_is_platform_admin() OR expected_format<>1 OR
    NOT EXISTS (SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
      WHERE u.tenant_id=tenant AND u.user_id=actor AND u.role=audience AND p.is_active)
    THEN RETURN NULL; END IF;

  IF operation='start' THEN
    SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
      INTO current_source,current_policy,current_index,current_boundary
      FROM public.knowledge_delivery_revision r
      WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
        AND r.source_revision=r.index_revision
        AND (r.next_validity_change_at IS NULL OR r.next_validity_change_at>clock_timestamp())
      FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT e.* INTO epoch_row FROM public.knowledge_read_epoch_v1 e
      WHERE e.epoch=target AND e.ready
        AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
        AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=expected_format
      FOR UPDATE;
    IF NOT FOUND OR epoch_row.next_boundary IS DISTINCT FROM current_boundary
      THEN RETURN NULL; END IF;
    SELECT coalesce((max(m.d)/512+1)*512,0) INTO base_d
      FROM public.knowledge_read_member_v1 m WHERE m.epoch=target;
    passed_base := coalesce((batch->>'base_d')::bigint, base_d);
    IF base_d<>passed_base THEN RETURN NULL; END IF;
    -- Claim the epoch row for this transaction (xmin guard for append/finish).
    UPDATE public.knowledge_read_epoch_v1 e SET tracked_revision=e.tracked_revision
      WHERE e.epoch=target;
    keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
    SELECT coalesce(array_agg(m.d),'{}') INTO removed
      FROM public.knowledge_read_member_v1 m WHERE m.epoch=target AND m.unit_id=ANY(keys);
    DELETE FROM public.knowledge_read_member_v1 m WHERE m.epoch=target AND m.unit_id=ANY(keys);
    DELETE FROM public.knowledge_read_vector_v1 v WHERE v.epoch=target AND v.unit_id=ANY(keys);
    IF cardinality(removed)>0 THEN
      SELECT array_agg(DISTINCT (x.d/512)) INTO dirty_shards FROM unnest(removed) x(d);
      SELECT array_agg(k.channel),array_agg(k.term_digest) INTO old_channels,old_digests
        FROM (SELECT DISTINCT t.channel,t.term_digest
          FROM public.knowledge_read_term_v1 t
          WHERE t.epoch=target AND t.shard=ANY(dirty_shards) AND t.ds && removed) k;
      DELETE FROM public.knowledge_read_term_v1 t
        WHERE t.epoch=target AND t.shard=ANY(dirty_shards) AND t.ds <@ removed;
      UPDATE public.knowledge_read_term_v1 t SET
        ds=ARRAY(SELECT d FROM unnest(t.ds) d WHERE NOT d=ANY(removed)),
        tf=(SELECT array_agg(f ORDER BY o) FROM unnest(t.ds,t.tf) WITH ORDINALITY a(d,f,o)
          WHERE NOT d=ANY(removed)),
        lengths=(SELECT array_agg(l ORDER BY o) FROM unnest(t.ds,t.lengths) WITH ORDINALITY a(d,l,o)
          WHERE NOT d=ANY(removed))
        WHERE t.epoch=target AND t.shard=ANY(dirty_shards) AND t.ds && removed;
      IF old_channels IS NOT NULL THEN
        WITH k AS (SELECT * FROM unnest(old_channels,old_digests) x(channel,term_digest)),
        totals AS (
          SELECT t.channel,t.term_digest,sum(cardinality(t.ds))::bigint df
          FROM public.knowledge_read_term_v1 t JOIN k USING(channel,term_digest)
          WHERE t.epoch=target GROUP BY t.channel,t.term_digest)
        UPDATE public.knowledge_read_term_v1 t SET df=totals.df FROM totals
          WHERE t.epoch=target AND t.channel=totals.channel AND t.term_digest=totals.term_digest;
      END IF;
      SELECT coalesce(array_agg(DISTINCT r.symbol_id),'{}') INTO old_symbols
        FROM public.knowledge_read_route_v1 r
        WHERE r.epoch=target AND r.shard=ANY(dirty_shards) AND r.ds && removed;
      DELETE FROM public.knowledge_read_route_v1 r
        WHERE r.epoch=target AND r.shard=ANY(dirty_shards) AND r.ds <@ removed;
      UPDATE public.knowledge_read_route_v1 r
        SET ds=ARRAY(SELECT d FROM unnest(r.ds) d WHERE NOT d=ANY(removed))
        WHERE r.epoch=target AND r.shard=ANY(dirty_shards) AND r.ds && removed;
      DELETE FROM public.knowledge_read_symbol_v1 s
        WHERE s.epoch=target AND s.symbol_id=ANY(old_symbols)
          AND NOT EXISTS (SELECT FROM public.knowledge_read_route_v1 r
            WHERE r.epoch=target AND r.symbol_id=s.symbol_id);
      PERFORM public.knowledge_read_refresh_symbol_stats(target, old_symbols);
    END IF;
    RETURN base_d;
  END IF;

  IF NOT EXISTS (SELECT FROM public.knowledge_read_epoch_v1 e
      WHERE e.epoch=target AND e.ready
        AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
        AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=expected_format
        AND e.xmin=pg_current_xact_id()::xid)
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
    INSERT INTO public.knowledge_read_vector_v1
      SELECT target,v.unit_id,v.embedding_id,v.object_type,v.embedding::public.vector
      FROM jsonb_to_recordset(coalesce(batch->'vectors','[]'::jsonb))
        v(unit_id uuid,embedding_id uuid,object_type text,embedding text)
      ON CONFLICT DO NOTHING;
    RETURN jsonb_array_length(batch->'members');
  END IF;

  IF operation IS DISTINCT FROM 'finish' THEN RETURN NULL; END IF;

  SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
    INTO current_source,current_policy,current_index,current_boundary
    FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
      AND r.source_revision=r.index_revision
      AND (r.next_validity_change_at IS NULL OR r.next_validity_change_at>clock_timestamp());
  IF NOT FOUND THEN RETURN NULL; END IF;
  keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
  touched := ARRAY(SELECT jsonb_array_elements_text(batch->'shards')::bigint);
  new_shards := ARRAY(SELECT jsonb_array_elements_text(batch->'new_shards')::bigint);
  base_d := coalesce((batch->>'base_d')::bigint,0);

  -- Preserve the ties of unchanged members; new/changed members get stable
  -- ranks above the existing maximum as they are appended at base_d.
  WITH prior AS (
    SELECT coalesce(max(m.tie),-1) AS max_tie FROM public.knowledge_read_member_v1 m
    WHERE m.epoch=target AND m.d<base_d),
  ordered AS (
    SELECT m.d,row_number() OVER (ORDER BY m.d) AS rn
    FROM public.knowledge_read_member_v1 m WHERE m.epoch=target AND m.d>=base_d)
  UPDATE public.knowledge_read_member_v1 m SET tie=prior.max_tie+ordered.rn
    FROM ordered,prior
    WHERE m.epoch=target AND m.d=ordered.d;

  IF cardinality(touched)>0 THEN
    WITH k AS (SELECT DISTINCT t.channel,t.term_digest FROM public.knowledge_read_term_v1 t
        WHERE t.epoch=target AND t.shard=ANY(touched)),
    totals AS (
      SELECT t.channel,t.term_digest,sum(cardinality(t.ds))::bigint df
      FROM public.knowledge_read_term_v1 t JOIN k USING(channel,term_digest)
      WHERE t.epoch=target GROUP BY t.channel,t.term_digest)
    UPDATE public.knowledge_read_term_v1 t SET df=totals.df FROM totals
      WHERE t.epoch=target AND t.channel=totals.channel AND t.term_digest=totals.term_digest;
  END IF;
  SELECT coalesce(array_agg(DISTINCT r.symbol_id),'{}') INTO new_symbols
    FROM public.knowledge_read_route_v1 r
    WHERE r.epoch=target AND r.shard=ANY(new_shards);
  PERFORM public.knowledge_read_refresh_symbol_stats(target, new_symbols);
  IF cardinality(touched)>0 THEN
    DELETE FROM public.knowledge_read_slice_v1 s
      WHERE s.epoch=target AND s.first_d=ANY(ARRAY(SELECT x*512 FROM unnest(touched) x));
    INSERT INTO public.knowledge_read_slice_v1(epoch,first_d,vector_count,required_count)
      SELECT target,(m.d/512)*512,
        count(*) FILTER(WHERE (m.flags & 1)=1),
        count(*) FILTER(WHERE (m.flags & 2)=2)
      FROM public.knowledge_read_member_v1 m
      WHERE m.epoch=target AND (m.d/512)=ANY(touched)
      GROUP BY m.d/512;
  END IF;
  INSERT INTO public.knowledge_read_symbol_stats_epoch_v1(epoch,complete)
    VALUES(target,true) ON CONFLICT (epoch) DO UPDATE SET complete=true;
  UPDATE public.knowledge_read_epoch_v1 e SET
    tracked_revision=current_source, source_revision=current_source,
    policy_revision=current_policy, next_boundary=current_boundary,
    content_revision=content_revision+1,
    changed_ids=CASE WHEN current_source=expected_source THEN
      ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
    ELSE e.changed_ids END
    WHERE e.epoch=target;
  DELETE FROM public.knowledge_read_request_v1 r WHERE r.epoch=target;
  RETURN 1;
END
$delta$;
REVOKE ALL ON FUNCTION public.publish_knowledge_read_delta(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_read_delta(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
  TO sara_app;
