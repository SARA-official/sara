-- An epoch that was started before a source change must still finish.
-- Before this migration publish_knowledge_read_epoch() wrote start, blocks and
-- finish in one transaction. The epoch row was therefore invisible to
-- knowledge_delivery_changed(), which in turn carried tracked_revision and
-- changed_ids only for ready epochs. A single write during the build made the
-- whole publication return NULL (26 of 26 owner turns on 17.12.).
--
-- New shape, no new cap and no new time limit:
--   * start writes the epoch row with ready = false and tracked_revision in its
--     own committed transaction; blocks and finish follow in their own
--     transactions with the same tenant/actor/role/scope binding. The draft is
--     identified by NOT ready plus the same builder, not by xmin.
--   * knowledge_delivery_changed() carries changed_ids for the unfinished
--     epoch row too, as long as tracked_revision = revision - 1 (no gap).
--   * finish applies the keys that changed since the start through the existing
--     buildKnowledgeReadEpoch(db, scope, change) and knowledgeRefreshClosure path
--     (members, postings and dictionary of those keys are removed and rewritten)
--     and repeats until the tracking reaches the current revision and ready can
--     be set. A tracking gap, a passed validity boundary, a policy change
--     without keys or an index mismatch abandons the draft and returns NULL.
--   * knowledge_read_epoch_pending() lets the publisher read the draft state
--     without weakening the reader policy (ready only).
-- Unchanged: the reader policy (ready, tenant, actor, role, revision equality,
-- boundary), every tenant/RLS/NoAI/privacy guard, the order and page rules.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- The tracking chain now follows the open draft as well. ready stays the only
-- gate for readers; writes never publish a draft.
CREATE OR REPLACE FUNCTION public.knowledge_delivery_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $changed$
DECLARE
  -- atomic_unit_workspace_check fixes the workspace for tenant-wide inputs.
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  tenant_column text := CASE WHEN TG_TABLE_NAME = 'tenant' THEN 'id' ELSE 'tenant_id' END;
  previous_tenant text := current_setting('app.tenant_id', true);
  changes text;
  unit_expression text;
  changed uuid[];
  gap boolean := false;
  parent_relation text;
  parent_key text;
  revision bigint;
  affected record;
  boundary timestamptz;
  incoming timestamptz;
  refresh boolean;
BEGIN
  -- Both sides of a transfer must invalidate. Transition relations contain
  -- only rows actually written, including the two arms of an upsert.
  IF TG_TABLE_NAME='platform_runtime_settings' THEN
    changes := format('SELECT DISTINCT tenant_id,true AS policy FROM public.knowledge_delivery_revision
      WHERE EXISTS (SELECT FROM (%s) settings WHERE key=''chat.sender_required_after'')',
      concat_ws(' UNION ', CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT key FROM old_rows' END,
        CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT key FROM new_rows' END));
  ELSIF TG_TABLE_NAME='chat_messages' THEN
    -- A new turn is not in the knowledge graph by virtue of being appended.
    -- A reference may predate a restored message. Also follow run attribution.
    changes := format('SELECT DISTINCT p.tenant_id,true AS policy FROM public.chat_threads p
      JOIN (%s) c ON p.id=c.thread_id
      WHERE EXISTS (SELECT FROM public.object_ref ref WHERE ref.tenant_id=p.tenant_id
        AND ref.object_type=''chat_message'' AND ref.object_id=c.id)
      OR EXISTS (SELECT FROM public.chat_turn turn JOIN public.agent_session_run run
        ON run.tenant_id=turn.tenant_id AND run.chat_turn_id=turn.id
        JOIN public.object_ref ref ON ref.tenant_id=run.tenant_id AND ref.object_type=''chat_run'' AND ref.object_id=run.id
        WHERE turn.tenant_id=p.tenant_id AND turn.thread_id=p.id AND turn.user_message_id=c.id)
      OR (p.tenant_id IS DISTINCT FROM public.app_current_tenant_id() AND EXISTS (
        SELECT FROM public.object_ref ref WHERE ref.tenant_id=p.tenant_id AND ref.object_type=''chat_run''))',
      concat_ws(' UNION ', CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT id,thread_id FROM old_rows' END,
        CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT id,thread_id FROM new_rows' END));
  ELSIF TG_TABLE_NAME='thread_participant' THEN
    changes := format('SELECT DISTINCT p.tenant_id,true AS policy FROM public.email_message p
      JOIN (%s) c ON p.thread_id=c.thread_id',
      concat_ws(' UNION ', CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT thread_id FROM old_rows' END,
        CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT thread_id FROM new_rows' END));
  ELSIF TG_TABLE_NAME IN ('email_message_container','asset_versions') THEN
    parent_relation := CASE WHEN TG_TABLE_NAME='asset_versions' THEN 'assets' ELSE 'email_message' END;
    parent_key := CASE WHEN TG_TABLE_NAME='asset_versions' THEN 'asset_id' ELSE 'email_message_id' END;
    changes := format('SELECT DISTINCT p.tenant_id,true AS policy FROM public.%I p JOIN (%s) c ON p.id=c.id',
      parent_relation,concat_ws(' UNION ',
        CASE WHEN TG_OP <> 'INSERT' THEN format('SELECT %I AS id FROM old_rows',parent_key) END,
        CASE WHEN TG_OP <> 'DELETE' THEN format('SELECT %I AS id FROM new_rows',parent_key) END));
  ELSIF TG_OP='INSERT' AND TG_TABLE_NAME='agent_session_run' THEN
    changes := 'SELECT DISTINCT n.tenant_id,true AS policy FROM new_rows n JOIN public.object_ref ref
      ON ref.tenant_id=n.tenant_id AND ref.object_type=''chat_run'' AND ref.object_id=n.id';
  ELSIF TG_OP='INSERT' AND TG_TABLE_NAME='chat_turn' THEN
    changes := 'SELECT DISTINCT n.tenant_id,true AS policy FROM new_rows n JOIN public.agent_session_run run
      ON run.tenant_id=n.tenant_id AND run.chat_turn_id=n.id JOIN public.object_ref ref
      ON ref.tenant_id=run.tenant_id AND ref.object_type=''chat_run'' AND ref.object_id=run.id';
  ELSIF TG_OP = 'INSERT' THEN
    changes := format('SELECT DISTINCT %I AS tenant_id, true AS policy FROM new_rows', tenant_column);
  ELSIF TG_OP = 'DELETE' THEN
    changes := format('SELECT DISTINCT %I AS tenant_id, true AS policy FROM old_rows', tenant_column);
  ELSIF TG_TABLE_NAME IN ('agent_session_run','chat_turn') THEN
    -- Progress updates do not change the message establishing a run's origin.
    changes := format('SELECT DISTINCT scope.tenant_id,true AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id),(n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL AND (%s)', CASE WHEN TG_TABLE_NAME='chat_turn' THEN
        '(o.tenant_id,o.thread_id,o.user_message_id) IS DISTINCT FROM (n.tenant_id,n.thread_id,n.user_message_id)'
        ELSE '(o.tenant_id,o.chat_turn_id) IS DISTINCT FROM (n.tenant_id,n.chat_turn_id)' END);
  ELSIF TG_TABLE_NAME = 'object_ref' THEN
    -- Only an admission-relevant change is a policy change. An upsert arm or a
    -- rewrite that leaves every listed column identical emits no tenant row.
    changes := $refs$
      SELECT scope.tenant_id, true AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id), (n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL GROUP BY scope.tenant_id
      HAVING bool_or(
        (o.tenant_id, o.id, o.workspace_id, o.no_ai_usage, o.deleted_at, o.visibility_scope,
         o.privacy_flags, o.owner_user_id, o.creator_user_id, o.active_hat_id, o.source_account_id,
         o.object_type, o.object_id, o.chat_visibility, o.ai_context_enabled, o.work_capture_owner_id)
        IS DISTINCT FROM
        (n.tenant_id, n.id, n.workspace_id, n.no_ai_usage, n.deleted_at, n.visibility_scope,
         n.privacy_flags, n.owner_user_id, n.creator_user_id, n.active_hat_id, n.source_account_id,
         n.object_type, n.object_id, n.chat_visibility, n.ai_context_enabled, n.work_capture_owner_id)
      )
    $refs$;
  ELSIF TG_TABLE_NAME = 'integration_account' THEN
    -- Sync bookkeeping (cursor, lease, attempts, retry and sync timestamps)
    -- changes no admission. Only these columns can change what the mailbox
    -- predicate and the account list answer.
    changes := $accounts$
      SELECT DISTINCT scope.tenant_id, true AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id), (n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL AND (
        (o.tenant_id, o.user_id, o.provider, o.provider_account_id, o.status, o.capabilities,
         o.enabled_products, o.scope_type, o.connector_key, o.connector_definition_revision_id,
         o.config_revision, o.is_primary, o.deleted_at)
        IS DISTINCT FROM
        (n.tenant_id, n.user_id, n.provider, n.provider_account_id, n.status, n.capabilities,
         n.enabled_products, n.scope_type, n.connector_key, n.connector_definition_revision_id,
         n.config_revision, n.is_primary, n.deleted_at))
    $accounts$;
  ELSIF TG_TABLE_NAME IN ('chat_threads', 'user_profiles') THEN
    -- A transcript append or a login timestamp alone changes no admission.
    changes := format($access$
      SELECT DISTINCT scope.tenant_id, true AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id), (n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL AND (%s)
    $access$, CASE WHEN TG_TABLE_NAME = 'chat_threads' THEN
      '(o.id,o.tenant_id,o.owner_user_id,o.visibility,o.is_archived,o.category,o.context_id,o.context_type,o.title,o.assigned_agent_id) IS DISTINCT FROM
       (n.id,n.tenant_id,n.owner_user_id,n.visibility,n.is_archived,n.category,n.context_id,n.context_type,n.title,n.assigned_agent_id)'
    ELSE
      '(o.id,o.tenant_id,o.user_id,o.role,o.is_active) IS DISTINCT FROM
       (n.id,n.tenant_id,n.user_id,n.role,n.is_active)'
    END);
  ELSE
    changes := format('SELECT %1$I AS tenant_id, true AS policy FROM old_rows
                       UNION SELECT %1$I, true FROM new_rows', tenant_column);
  END IF;

  FOR affected IN EXECUTE changes || ' ORDER BY tenant_id' LOOP
    CONTINUE WHEN affected.tenant_id IS NULL;
    incoming := NULL;
    IF TG_TABLE_NAME = 'atomic_unit' AND TG_OP <> 'DELETE' THEN
      SELECT least(min(valid_from) FILTER (WHERE valid_from > statement_timestamp()),
                   min(valid_until) FILTER (WHERE valid_until > statement_timestamp()))
        INTO incoming FROM new_rows WHERE tenant_id = affected.tenant_id;
    END IF;

    -- The v4 lexeme and search_tsv row writes finish before this statement
    -- trigger and roll back with it. Never bridge a gap or a format change.
    INSERT INTO public.knowledge_delivery_revision AS r
      (tenant_id, workspace_key, next_validity_change_at)
    VALUES (affected.tenant_id, workspace, incoming)
    ON CONFLICT (tenant_id, workspace_key) DO UPDATE SET
      source_revision = r.source_revision + 1,
      index_revision = CASE
        WHEN r.format_version = 1 AND r.index_revision = r.source_revision
          THEN r.index_revision + 1
        ELSE r.index_revision
      END,
      policy_revision = r.policy_revision + (affected.policy OR
        coalesce(r.next_validity_change_at <= statement_timestamp(), false))::integer,
      next_validity_change_at = least(r.next_validity_change_at, excluded.next_validity_change_at)
    RETURNING next_validity_change_at,source_revision INTO boundary,revision;

    -- The worker supplies the changed keys. Carry-forward is legal only if
    -- those keys cover both sides of every recorded change since the build.
    -- S21: an open draft (ready = false) carries the same keys, so the finish
    -- can re-read exactly the units that changed while its blocks were written.
    unit_expression := CASE
      WHEN TG_TABLE_NAME='atomic_unit' THEN 'id'
      WHEN TG_TABLE_NAME='atomic_unit_head' THEN 'current_unit_id'
      WHEN TG_TABLE_NAME='atomic_unit_transition' THEN
        'unnest(ARRAY[unit_id,superseding_unit_id,prior_head_unit_id,new_head_unit_id])'
      WHEN TG_TABLE_NAME='atomic_unit_supersession_note' THEN 'unnest(ARRAY[unit_id,decision_unit_id])'
      WHEN TG_TABLE_NAME IN ('atomic_unit_derivation_source','atomic_unit_evidence','atomic_unit_assessment',
        'atomic_unit_trash','atomic_unit_object_link') THEN 'unit_id'
      WHEN TG_TABLE_NAME IN ('atomic_unit_representation_binding','rag_chunk') THEN 'owner_atomic_unit_id'
    END;
    IF TG_TABLE_NAME='atomic_unit_head' THEN
      IF TG_OP<>'INSERT' THEN
        IF EXISTS (SELECT FROM old_rows WHERE exposure_state='contested') THEN unit_expression := NULL; gap := true; END IF;
      END IF;
      IF TG_OP<>'DELETE' THEN
        IF EXISTS (SELECT FROM new_rows WHERE exposure_state='contested') THEN unit_expression := NULL; gap := true; END IF;
      END IF;
    END IF;
    -- A tracked write either names its units or cannot change a unit row at all.
    -- A suppressed key (contested head) is a gap: never advance the chain. A
    -- write without unit expression still advances the chain (the read path
    -- re-admits every unit), so a build can finish under normal traffic.
    IF NOT gap AND EXISTS (SELECT FROM public.knowledge_read_epoch_v1
        WHERE tenant_id=affected.tenant_id AND workspace_key=workspace AND tracked_revision=revision-1) THEN
      IF unit_expression IS NULL THEN
        changed := '{}';
      ELSE
        EXECUTE 'SELECT array_remove(array_agg(DISTINCT id),NULL) FROM (' || concat_ws(' UNION ALL ',
          CASE WHEN TG_OP <> 'INSERT' THEN format('SELECT %s AS id FROM old_rows WHERE tenant_id=$1',unit_expression) END,
          CASE WHEN TG_OP <> 'DELETE' THEN format('SELECT %s AS id FROM new_rows WHERE tenant_id=$1',unit_expression) END)
          || ') keys' INTO changed USING affected.tenant_id;
      END IF;
      IF cardinality(changed)>0 THEN
        UPDATE public.knowledge_read_epoch_v1 e SET tracked_revision=revision,
          changed_ids=ARRAY(SELECT DISTINCT k FROM unnest(e.changed_ids || changed) k)
        WHERE e.tenant_id=affected.tenant_id AND e.workspace_key=workspace
          AND e.tracked_revision=revision-1 AND (e.next_boundary IS NULL OR e.next_boundary>statement_timestamp());
      ELSE
        UPDATE public.knowledge_read_epoch_v1 e SET tracked_revision=revision
        WHERE e.tenant_id=affected.tenant_id AND e.workspace_key=workspace
          AND e.tracked_revision=revision-1 AND (e.next_boundary IS NULL OR e.next_boundary>statement_timestamp());
      END IF;
    END IF;

    refresh := boundary <= statement_timestamp();
    IF boundary IS NOT NULL AND TG_TABLE_NAME = 'atomic_unit' AND TG_OP <> 'INSERT' THEN
      refresh := refresh OR EXISTS (
        SELECT FROM old_rows WHERE tenant_id = affected.tenant_id AND boundary IN (valid_from, valid_until)
      );
    END IF;
    IF refresh THEN
      PERFORM set_config('app.tenant_id', affected.tenant_id::text, true);
      UPDATE public.knowledge_delivery_revision
      SET next_validity_change_at = public.knowledge_delivery_next_validity(workspace)
      WHERE tenant_id = affected.tenant_id AND workspace_key = workspace;
      PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
    END IF;
  END LOOP;
  RETURN NULL;
END
$changed$;

-- One transaction per publication step. Only the same builder (tenant, actor,
-- role, scope digest, format) may extend or finish its own unfinished draft.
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
    INSERT INTO public.knowledge_read_epoch_v1(epoch,tenant_id,workspace_key,actor_id,tenant_role,scope_digest,
      source_revision,policy_revision,format_version,next_boundary,tracked_revision)
      VALUES(target,tenant,workspace,actor,audience,scope,expected_source,expected_policy,expected_format,
        expected_boundary,expected_source) ON CONFLICT DO NOTHING;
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
      UPDATE public.knowledge_read_term_v1 t SET
        ds=ARRAY(SELECT d FROM unnest(t.ds) d WHERE NOT d=ANY(removed)),
        tf=(SELECT array_agg(f ORDER BY o) FROM unnest(t.ds,t.tf) WITH ORDINALITY a(d,f,o)
          WHERE NOT d=ANY(removed)),
        lengths=(SELECT array_agg(l ORDER BY o) FROM unnest(t.ds,t.lengths) WITH ORDINALITY a(d,l,o)
          WHERE NOT d=ANY(removed))
        WHERE t.epoch=target AND t.ds && removed;
      DELETE FROM public.knowledge_read_term_v1 WHERE epoch=target AND cardinality(ds)=0;
      UPDATE public.knowledge_read_route_v1 r
        SET ds=ARRAY(SELECT d FROM unnest(r.ds) d WHERE NOT d=ANY(removed))
        WHERE r.epoch=target AND r.ds && removed;
      DELETE FROM public.knowledge_read_route_v1 WHERE epoch=target AND cardinality(ds)=0;
      DELETE FROM public.knowledge_read_symbol_v1 s WHERE s.epoch=target
        AND NOT EXISTS (SELECT FROM public.knowledge_read_route_v1 r
          WHERE r.epoch=target AND r.symbol_id=s.symbol_id);
    END IF;
    RETURN base_d;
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
  SELECT e.tracked_revision,e.changed_ids,e.next_boundary INTO tracked,pending,stored_boundary
    FROM public.knowledge_read_epoch_v1 e
    WHERE e.epoch=target AND NOT e.ready AND e.tenant_id=tenant AND e.workspace_key=workspace
      AND e.actor_id=actor AND e.tenant_role=audience AND e.scope_digest=scope
      AND e.format_version=expected_format;
  -- Hold the revision row until commit: the reader demands source, index and
  -- policy equality, so ready and the published revision must land together.
  SELECT r.source_revision,r.policy_revision,r.index_revision,r.next_validity_change_at
    INTO current_source,current_policy,current_index,current_boundary
    FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=tenant AND r.workspace_key=workspace AND r.format_version=expected_format
    FOR SHARE;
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

-- The publisher reads its own unfinished draft without widening the reader
-- policy. Same actor, role, scope and workspace checks as the writer.
CREATE OR REPLACE FUNCTION public.knowledge_read_epoch_pending(target uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $pending$
DECLARE
  tenant uuid := public.app_current_tenant_id();
  actor uuid := public.app_current_user_id();
  audience text := public.app_current_tenant_role();
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  scope bytea := decode(current_setting('app.knowledge_scope_hash',true),'hex');
  state jsonb;
BEGIN
  IF scope IS NULL OR public.app_is_platform_admin() THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('tracked_revision',e.tracked_revision,'changed_ids',to_jsonb(e.changed_ids),
      'source_revision',e.source_revision,'policy_revision',e.policy_revision,'next_boundary',e.next_boundary)
    INTO state
    FROM public.knowledge_read_epoch_v1 e
    WHERE e.epoch=target AND NOT e.ready AND e.tenant_id=tenant AND e.workspace_key=workspace
      AND e.actor_id=actor AND e.tenant_role=audience AND e.scope_digest=scope AND e.format_version=1;
  RETURN state;
END
$pending$;
REVOKE ALL ON FUNCTION public.knowledge_read_epoch_pending(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.knowledge_read_epoch_pending(uuid) TO sara_app;
