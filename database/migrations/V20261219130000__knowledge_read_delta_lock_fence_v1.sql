-- DB-PERF WP1CLOCK: publish_knowledge_read_delta must not hold the delivery
-- revision row (or the epoch row) for the whole in-place delta transaction.
--
-- Root cause measured on the full train (2026-12-19, PID 2273969): start took
-- knowledge_delivery_revision FOR SHARE and held it until commit; the epoch
-- row was claimed by UPDATE in start and therefore also locked until commit.
-- knowledge_delivery_changed() (V20261217190000, latest definition) upserts
-- knowledge_delivery_revision ON CONFLICT DO UPDATE and then updates the
-- tracked epoch row, so every tracked writer (chat_threads, chat_messages,
-- object_ref, email_message, ...) waited for the whole heavy start/append/
-- finish work. Four chat_threads INSERTs retried for 202,431 ms total; the
-- first waited 94,113 ms and the lock wait in the trigger reached 143,438 ms.
--
-- Fix: keep the heavy rewrite, tie/df/symbol/slice maintenance and request
-- cleanup in the same transaction (readers still see old overlay or committed
-- slice, never half an epoch), but take no lock on knowledge_delivery_revision
-- or knowledge_read_epoch_v1 during that work. Finish re-locks the revision
-- row FOR SHARE and the epoch row FOR UPDATE only for the final short metadata
-- update, in the same revision -> epoch order as the trigger. If the revision
-- moved since the built snapshot (current_source <> expected_source, policy or
-- boundary changed, or validity boundary expired) the data commits with the
-- keys still in changed_ids: readers keep them on the live overlay and the
-- return value is 2 (retryable / needs the next refresh), never a silent
-- success and never a stale clear. A broken or superseded chain returns NULL
-- so the caller rolls back. No trigger, RLS, reader, limit or visibility rule
-- is changed.
--
-- Singleton claim for append/finish moves from the epoch row xmin to a
-- transaction-scoped advisory lock plus a transaction-local marker set by
-- start; the epoch binding is re-checked without locking it. Return values:
--   1 = committed, keys cleared from changed_ids
--   2 = committed, keys retained in changed_ids (needs refresh/retry; no loop)
--   NULL = refused or chain superseded (caller rolls back)
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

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
  clear_keys boolean;
BEGIN
  IF scope IS NULL OR public.app_is_platform_admin() OR expected_format<>1 OR
    NOT EXISTS (SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
      WHERE u.tenant_id=tenant AND u.user_id=actor AND u.role=audience AND p.is_active)
    THEN RETURN NULL; END IF;

  IF operation='start' THEN
    -- Serialize concurrent deltas for this epoch for the transaction without
    -- touching the revision or epoch row lock that tracked writers need.
    PERFORM pg_advisory_xact_lock(hashtextextended('knowledge_read_delta:'||target::text,0));
    SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
      INTO current_source,current_policy,current_index,current_boundary
      FROM public.knowledge_delivery_revision r
      WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
        AND r.source_revision=r.index_revision
        AND (r.next_validity_change_at IS NULL OR r.next_validity_change_at>clock_timestamp());
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT e.* INTO epoch_row FROM public.knowledge_read_epoch_v1 e
      WHERE e.epoch=target AND e.ready
        AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
        AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=expected_format;
    IF NOT FOUND OR epoch_row.next_boundary IS DISTINCT FROM current_boundary
      THEN RETURN NULL; END IF;
    SELECT coalesce((max(m.d)/512+1)*512,0) INTO base_d
      FROM public.knowledge_read_member_v1 m WHERE m.epoch=target;
    passed_base := coalesce((batch->>'base_d')::bigint, base_d);
    IF base_d<>passed_base THEN RETURN NULL; END IF;
    PERFORM set_config('app.knowledge_delta_epoch', target::text, true);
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

  -- start must have claimed this transaction locally and still hold the
  -- transaction advisory lock; the epoch binding is re-checked without
  -- locking the epoch row.
  IF current_setting('app.knowledge_delta_epoch', true) IS DISTINCT FROM target::text
    THEN RETURN NULL; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('knowledge_read_delta:'||target::text,0))
    THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM public.knowledge_read_epoch_v1 e
      WHERE e.epoch=target AND e.ready
        AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
        AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=expected_format)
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

  keys := ARRAY(SELECT jsonb_array_elements_text(batch->'keys')::uuid);
  touched := ARRAY(SELECT jsonb_array_elements_text(batch->'shards')::bigint);
  new_shards := ARRAY(SELECT jsonb_array_elements_text(batch->'new_shards')::bigint);
  base_d := coalesce((batch->>'base_d')::bigint,0);

  -- All heavy rewrite/derivation work runs here without the revision row or
  -- the epoch row locked. Uncommitted rows stay invisible to readers; keys
  -- remain in changed_ids until the final short fence clears them.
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
  DELETE FROM public.knowledge_read_request_v1 r WHERE r.epoch=target;

  -- Short fence: writer lock order revision -> epoch, same as the trigger.
  SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
    INTO current_source,current_policy,current_index,current_boundary
    FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
    FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT e.* INTO epoch_row FROM public.knowledge_read_epoch_v1 e
    WHERE e.epoch=target AND e.ready
      AND e.tenant_id=tenant AND e.workspace_key=workspace AND e.actor_id=actor
      AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=expected_format
    FOR UPDATE;
  IF NOT FOUND OR epoch_row.tracked_revision IS NULL
    OR epoch_row.tracked_revision IS DISTINCT FROM current_source
    OR current_source<>current_index
    THEN RETURN NULL; END IF;

  clear_keys := current_source=expected_source
    AND current_policy=expected_policy
    AND current_boundary IS NOT DISTINCT FROM expected_boundary
    AND (current_boundary IS NULL OR current_boundary>clock_timestamp());
  UPDATE public.knowledge_read_epoch_v1 e SET
    tracked_revision=current_source, source_revision=current_source,
    policy_revision=current_policy, next_boundary=current_boundary,
    content_revision=content_revision+1,
    changed_ids=CASE WHEN clear_keys THEN
      ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids) k WHERE NOT k=ANY(keys))
    ELSE e.changed_ids END
    WHERE e.epoch=target;
  RETURN CASE WHEN clear_keys THEN 1 ELSE 2 END;
END
$delta$;
REVOKE ALL ON FUNCTION public.publish_knowledge_read_delta(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_read_delta(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
  TO sara_app;
