-- (SPEC-1.119-Epoch-Live.md, owner direction fresh vs. ordered,
-- Decided 14.12.2026 12:55 Vienna, planner/owner-fresh-vs-ordered-knowledge-20261214).
-- A ready epoch stays readable while the source revision moves: the reader no
-- longer demands revision equality between the epoch row and the current
-- revision row, only that the tracked change chain reaches the current
-- revision. Everything after the build cut is read live from changed_ids.
--   * reader policy of knowledge_read_epoch_v1: source_revision of the current
--     revision row = tracked_revision of the epoch (chain without a gap);
--     tenant, actor, role, active membership, scope digest, index, format and
--     validity boundary stay as they were.
--   * same fence inside publish_knowledge_read_order: an order may be published
--     for a ready epoch whose chain reaches the current revision.
--   * knowledge_delivery_changed(): an admission-relevant change on object_ref
--     names, as keys, every unit of the tenant whose subject, primary scope or
--     value reference is one of the written refs, or that hangs on one of them
--     through atomic_unit_object_link. The lookup runs with app.tenant_id set
--     (and restored afterwards), otherwise forced RLS answers zero rows.
--   * new column knowledge_read_epoch_v1.built_at: the nightly and daily cut in
--     refreshKnowledgeReadKeys compares against it.
-- Unchanged: S24 build (start under the row lock, take, finish), every
-- tenant/RLS/NoAI/privacy guard, order and page rules, no cap and no time limit.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.knowledge_read_epoch_v1
  ADD COLUMN built_at timestamptz NOT NULL DEFAULT now();

-- The chain replaces the revision equality. A build that followed `previous`
-- keeps stable ordinals from the earlier generation; the next publication
-- clears the tracking of older ready rows, so exactly the newest chain row is
-- readable. The fence holds the revision row until commit, so ready and the
-- published revision land together.
DROP POLICY reader ON public.knowledge_read_epoch_v1;
CREATE POLICY reader ON public.knowledge_read_epoch_v1 FOR SELECT TO sara_app USING (
  ready AND tenant_id=(SELECT public.app_current_tenant_id())
  AND actor_id=(SELECT public.app_current_user_id())
  AND tenant_role=(SELECT public.app_current_tenant_role())
  AND NOT (SELECT public.app_is_platform_admin())
  AND encode(scope_digest,'hex')=current_setting('app.knowledge_scope_hash',true)
  AND (next_boundary IS NULL OR next_boundary>statement_timestamp())
  AND EXISTS (SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
    WHERE u.tenant_id=knowledge_read_epoch_v1.tenant_id AND u.user_id=knowledge_read_epoch_v1.actor_id
      AND u.role=knowledge_read_epoch_v1.tenant_role AND p.is_active)
  AND EXISTS (SELECT FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=knowledge_read_epoch_v1.tenant_id AND r.workspace_key=knowledge_read_epoch_v1.workspace_key
      AND r.source_revision=knowledge_read_epoch_v1.tracked_revision AND r.index_revision=r.source_revision
      AND r.format_version=knowledge_read_epoch_v1.format_version
      AND r.next_validity_change_at IS NOT DISTINCT FROM knowledge_read_epoch_v1.next_boundary)
);

-- Same fence for the persisted order. Positions stay immutable; only the
-- revision comparison changes (S25), the insert and the count checks stay.
CREATE OR REPLACE FUNCTION public.publish_knowledge_read_order(
  target uuid, request_key bytea, channel text, positions bigint[], primary_count bigint,
  other_count bigint, inactive_count bigint, searched bigint, unembedded bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $order$
DECLARE
  n bigint := cardinality(positions);
  written bigint;
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.knowledge_read_epoch_v1 e
    JOIN public.knowledge_delivery_revision r USING(tenant_id,workspace_key)
    JOIN public.user_roles u ON u.tenant_id=e.tenant_id AND u.user_id=e.actor_id AND u.role=e.tenant_role
    JOIN public.user_profiles p ON p.tenant_id=u.tenant_id AND p.user_id=u.user_id
    WHERE e.epoch=target AND e.ready AND p.is_active
      AND e.tenant_id=public.app_current_tenant_id() AND e.actor_id=public.app_current_user_id()
      AND e.tenant_role=public.app_current_tenant_role() AND NOT public.app_is_platform_admin()
      AND encode(e.scope_digest,'hex')=current_setting('app.knowledge_scope_hash',true)
      AND encode(request_key,'hex')=current_setting('app.knowledge_request_hash',true)
      AND r.source_revision=e.tracked_revision AND r.index_revision=r.source_revision
      AND r.format_version=e.format_version
      AND r.next_validity_change_at IS NOT DISTINCT FROM e.next_boundary
      AND (e.next_boundary IS NULL OR e.next_boundary>clock_timestamp())
      AND n=primary_count+other_count+inactive_count AND primary_count>=0 AND other_count>=0
      AND inactive_count>=0 AND searched>=n AND unembedded BETWEEN 0 AND searched
    FOR SHARE OF r
  ) THEN RETURN false; END IF;

  INSERT INTO public.knowledge_read_request_v1(epoch,request_digest,branch,phase,
    last_persisted_ordinal,exact_total,checked_group_counts,complete)
  VALUES(target,request_key,channel,'ranked',n,n,jsonb_build_object('primary',primary_count,
    'other',other_count,'inactive',inactive_count,'searched',searched,'withoutVector',unembedded),true)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.knowledge_read_order_v1(epoch,request_digest,branch,ordinal,row_key,version_digest)
    SELECT target,request_key,channel,i.ordinal,m.d,m.version_digest
    FROM unnest(positions) WITH ORDINALITY i(d,ordinal)
    JOIN public.knowledge_read_member_v1 m ON m.epoch=target AND m.d=i.d;
  GET DIAGNOSTICS written = ROW_COUNT;
  IF written<>n THEN RAISE EXCEPTION 'KNOWLEDGE_ORDER_MEMBER_MISSING'; END IF;
  RETURN true;
END
$order$;
REVOKE ALL ON FUNCTION public.publish_knowledge_read_order(uuid,bytea,text,bigint[],bigint,bigint,bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_read_order(uuid,bytea,text,bigint[],bigint,bigint,bigint,bigint,bigint)
  TO sara_app;

-- Follow the written object_ref ids into the unit rows and links of the
-- affected tenant. Runs as definer, so the tenant context is set explicitly
-- and restored (statement-local) afterwards, as the boundary refresh does.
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
    -- S25: a changed object_ref names every unit that points at it, so the
    -- fresh overlay reads exactly those units live.
    unit_expression := CASE
      WHEN TG_TABLE_NAME='atomic_unit' THEN 'id'
      WHEN TG_TABLE_NAME='atomic_unit_head' THEN 'current_unit_id'
      WHEN TG_TABLE_NAME='atomic_unit_transition' THEN
        'unnest(ARRAY[unit_id,superseding_unit_id,prior_head_unit_id,new_head_unit_id])'
      WHEN TG_TABLE_NAME='atomic_unit_supersession_note' THEN 'unnest(ARRAY[unit_id,decision_unit_id])'
      WHEN TG_TABLE_NAME IN ('atomic_unit_derivation_source','atomic_unit_evidence','atomic_unit_assessment',
        'atomic_unit_trash','atomic_unit_object_link') THEN 'unit_id'
      WHEN TG_TABLE_NAME IN ('atomic_unit_representation_binding','rag_chunk','harness_embedding') THEN 'owner_atomic_unit_id'
      WHEN TG_TABLE_NAME='object_ref' THEN '__ref__'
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
      ELSIF unit_expression='__ref__' THEN
        -- The unit table is tenant-bound; read it in the affected tenant (as the boundary refresh below does).
        PERFORM set_config('app.tenant_id', affected.tenant_id::text, true);
        EXECUTE 'SELECT coalesce(array_agg(DISTINCT u.id),''{}'') FROM public.atomic_unit u
          WHERE u.tenant_id=$1 AND (
            u.subject_object_ref_id IN (' || concat_ws(' UNION ',
              CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT id FROM old_rows' END,
              CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT id FROM new_rows' END) || ')
            OR u.primary_scope_object_ref_id IN (' || concat_ws(' UNION ',
              CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT id FROM old_rows' END,
              CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT id FROM new_rows' END) || ')
            OR u.value_object_ref_id IN (' || concat_ws(' UNION ',
              CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT id FROM old_rows' END,
              CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT id FROM new_rows' END) || ')
            OR EXISTS (SELECT FROM public.atomic_unit_object_link l
              WHERE l.tenant_id=u.tenant_id AND l.unit_id=u.id AND l.object_ref_id IN (' || concat_ws(' UNION ',
                CASE WHEN TG_OP <> 'INSERT' THEN 'SELECT id FROM old_rows' END,
                CASE WHEN TG_OP <> 'DELETE' THEN 'SELECT id FROM new_rows' END) || ')))'
          INTO changed USING affected.tenant_id;
        PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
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
REVOKE ALL ON FUNCTION public.knowledge_delivery_changed() FROM PUBLIC,anon,authenticated,service_role;
