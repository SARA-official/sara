-- The hints select equivalent invoker-RLS checks. No stored
-- authorization decision is shared between statements or receivers.
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE INDEX au_context ON public.atomic_unit_transition (tenant_id, unit_id, unit_sequence DESC)
  INCLUDE (superseding_unit_id, workspace_key, new_head_unit_id, prior_head_unit_id)
  WHERE affected_head_key IS NULL AND (previous_state IS DISTINCT FROM next_state
    OR transition_type IN ('user_retract','user_forget','retracted'));

CREATE INDEX idx_object_ref_chat_thread_live_owner ON public.object_ref (tenant_id, id) INCLUDE (object_id)
  WHERE object_type='chat_thread' AND deleted_at IS NULL AND NOT no_ai_usage AND work_capture_owner_id IS NULL;
CREATE INDEX idx_chat_threads_active_owner ON public.chat_threads (tenant_id, owner_user_id, id)
  WHERE NOT is_archived;

-- Point parent checks already cover links, operations, head, evidence and
-- sources. Only System C uses the existing block complement with point
-- parents. Today keeps live point blocks until concurrent revocation is proven.
alter policy sara_app_atomic_unit_select on public.atomic_unit using (
 tenant_id = (select public.app_current_tenant_id())
 and case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
 and (select current_setting('app.knowledge_edge_scope',true)) is distinct from 'system_c'
 then not exists (select 1 from public.atomic_unit_blocked_ref_use_v1 b where b.tenant_id=atomic_unit.tenant_id and b.workspace_key=atomic_unit.workspace_key and b.unit_id=atomic_unit.id offset 0)
 else (tenant_id,workspace_key,id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1()) end
);

-- The head's independent block check uses S116 in scalar as well as bulk.
alter policy sara_app_atomic_unit_select on public.atomic_unit_head using (
 tenant_id=(select public.app_current_tenant_id())
 and workspace_key='00000000-0000-0000-0000-000000000000'::uuid
 and subject_object_ref_id not in (select object_ref_id from public.atomic_unit_blocked_object_ref_set_v1())
 and primary_scope_object_ref_id not in (select object_ref_id from public.atomic_unit_blocked_object_ref_set_v1())
 and (current_unit_id is null or case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
 and (select current_setting('app.knowledge_edge_scope',true)) is distinct from 'system_c'
 then not exists (select 1 from public.atomic_unit_blocked_ref_use_v1 b where b.tenant_id=atomic_unit_head.tenant_id and b.workspace_key=atomic_unit_head.workspace_key and b.unit_id=atomic_unit_head.current_unit_id offset 0)
 else (tenant_id,workspace_key,current_unit_id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1()) end)
);


-- Avoid enumerating all private threads for each Today page.
DO $notes$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['atomic_unit','atomic_unit_head'] LOOP
    EXECUTE format($policy$
      ALTER POLICY sara_chat_note_owner_select ON public.%1$I USING (
        label_key <> 'sara.chat_note' OR
        CASE WHEN (SELECT current_setting('app.knowledge_edge_scope',true))='today'
          THEN EXISTS (
            SELECT 1 FROM public.object_ref r
            JOIN public.chat_threads t ON t.tenant_id=r.tenant_id AND t.id=r.object_id
            WHERE r.tenant_id=%1$I.tenant_id AND r.id=%1$I.subject_object_ref_id
              AND t.tenant_id=(SELECT public.app_current_tenant_id())
              AND t.owner_user_id=(SELECT public.app_current_user_id()) AND NOT t.is_archived
              AND r.object_type='chat_thread' AND r.deleted_at IS NULL AND NOT r.no_ai_usage OFFSET 0)
          ELSE (tenant_id,subject_object_ref_id) IN (
            SELECT r.tenant_id,r.id FROM public.object_ref r
            JOIN public.chat_threads t ON t.tenant_id=r.tenant_id AND t.id=r.object_id
            WHERE t.tenant_id=(SELECT public.app_current_tenant_id())
              AND t.owner_user_id=(SELECT public.app_current_user_id()) AND NOT t.is_archived
              AND r.object_type='chat_thread' AND r.deleted_at IS NULL AND NOT r.no_ai_usage)
        END)
    $policy$, rel);
  END LOOP;
END
$notes$;

-- Search retains the original non-development source and evidence scope.
create or replace function public.atomic_unit_edge_parent_ids_v1() returns table(unit_id uuid)
language plpgsql stable security invoker rows 1000 set search_path=pg_catalog,public,pg_temp as $s$
declare keys uuid[] := nullif(current_setting('app.knowledge_candidate_ids',true),'')::uuid[];
begin
 if keys is not null then
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id()) and u.id=any(keys);
 elsif current_setting('app.knowledge_edge_scope',true) in ('non_dev','search') then
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id())
    and case when u.label_key collate "C" < 'dev.' then true else u.label_key collate "C" >= 'dev/' end;
 else
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id());
 end if;
end
$s$;

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment USING (
  tenant_id=(SELECT public.app_current_tenant_id()) AND
  CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode',true))='point'
    OR (select current_setting('app.knowledge_edge_scope',true)='search'
     and current_setting('app.atomic_unit_visibility_mode',true)='bulk'
     and nullif(current_setting('app.knowledge_candidate_ids',true),'') is null)
    THEN EXISTS (SELECT 1 FROM public.atomic_unit u WHERE u.tenant_id=atomic_unit_assessment.tenant_id
      AND u.workspace_key=atomic_unit_assessment.workspace_key AND u.id=atomic_unit_assessment.unit_id OFFSET 0)
    ELSE unit_id IN (SELECT unit_id FROM public.atomic_unit_edge_parent_ids_v1())
  END
);

alter policy visible_parent_unit_id on public.atomic_unit_transition using (
 tenant_id=(select public.app_current_tenant_id()) and
 case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
   or (select current_setting('app.knowledge_edge_scope',true)='search'
     and current_setting('app.atomic_unit_visibility_mode',true)='bulk'
     and nullif(current_setting('app.knowledge_candidate_ids',true),'') is null)
 then not exists (
  select 1 from unnest(array[unit_id,prior_head_unit_id,new_head_unit_id,superseding_unit_id]) f(k)
  where k is not null and not exists(select 1 from public.atomic_unit u where u.tenant_id=atomic_unit_transition.tenant_id and u.workspace_key=atomic_unit_transition.workspace_key and u.id=f.k offset 0)
 )
 when (select nullif(current_setting('app.knowledge_candidate_ids',true),'') is not null)
   and prior_head_unit_id is null and new_head_unit_id is null and superseding_unit_id is null
 then unit_id in (select unit_id from public.atomic_unit_page_parent_ids_v1())
 else (select coalesce(jsonb_object_agg(v.unit_id::text,true),'{}'::jsonb) from public.atomic_unit_visible_parent_set_v1() v)
 ?& array_remove(array[unit_id::text,prior_head_unit_id::text,new_head_unit_id::text,superseding_unit_id::text],null)
 end);

-- Verify the replacement independently. Select the most recent visible
-- event before comparing its successor, even when that successor is NULL.
ALTER POLICY visible_population_parent ON public.atomic_unit_search_population_v1 USING (
  tenant_id=(SELECT public.app_current_tenant_id())
  AND workspace_key='00000000-0000-0000-0000-000000000000'::uuid
  AND unit_id IN (SELECT unit_id FROM public.atomic_unit_visible_parent_set_v1())
  AND (superseding_unit_id IS NULL OR (
    candidate_kind='notice'
    AND CASE WHEN (select current_setting('app.knowledge_edge_scope',true)='search'
     and current_setting('app.atomic_unit_visibility_mode',true)='bulk'
     and nullif(current_setting('app.knowledge_candidate_ids',true),'') is null)
      THEN EXISTS (
        SELECT 1 FROM public.atomic_unit replacement
        WHERE replacement.tenant_id=atomic_unit_search_population_v1.tenant_id
          AND replacement.workspace_key=atomic_unit_search_population_v1.workspace_key
          AND replacement.id=atomic_unit_search_population_v1.superseding_unit_id OFFSET 0)
      AND superseding_unit_id = (
        SELECT t.superseding_unit_id FROM public.atomic_unit_transition t
        WHERE t.tenant_id=(SELECT public.app_current_tenant_id())
          AND t.unit_id=atomic_unit_search_population_v1.unit_id
          AND t.workspace_key=atomic_unit_search_population_v1.workspace_key
          AND t.affected_head_key IS NULL AND (t.previous_state IS DISTINCT FROM t.next_state
            OR t.transition_type IN ('user_retract','user_forget','retracted'))
        ORDER BY t.unit_sequence DESC LIMIT 1)
      ELSE superseding_unit_id IN (SELECT unit_id FROM public.atomic_unit_visible_parent_set_v1())
    AND (unit_id,superseding_unit_id) IN (
      SELECT DISTINCT ON (t.unit_id) t.unit_id,t.superseding_unit_id FROM public.atomic_unit_transition t
      WHERE t.tenant_id=(SELECT public.app_current_tenant_id()) AND t.affected_head_key IS NULL
        AND (t.previous_state IS DISTINCT FROM t.next_state
          OR t.transition_type IN ('user_retract','user_forget','retracted'))
      ORDER BY t.unit_id,t.unit_sequence DESC)
    END))
  AND CASE candidate_kind
    WHEN 'active' THEN (unit_id,head_id,head_version,current_assessment_id,coalesce(contradiction_group_id::text,'')) IN (
      SELECT h.current_unit_id,h.id,h.head_version,h.current_assessment_id,coalesce(h.contradiction_group_id::text,'')
      FROM public.atomic_unit_head h WHERE h.tenant_id=(SELECT public.app_current_tenant_id())
        AND h.exposure_state='active' AND h.current_unit_id IS NOT NULL AND h.current_assessment_id IS NOT NULL)
    WHEN 'contested' THEN current_assessment_id IS NULL AND (unit_id,head_id,head_version,contradiction_group_id) IN (
      SELECT t.unit_id,h.id,h.head_version,h.contradiction_group_id
      FROM public.atomic_unit_transition t
      JOIN public.atomic_unit u ON (u.tenant_id,u.workspace_key,u.id)=(t.tenant_id,t.workspace_key,t.unit_id)
      JOIN public.atomic_unit_head h ON h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key
        AND h.contradiction_group_id=t.contradiction_group_id AND h.subject_object_ref_id=u.subject_object_ref_id
        AND h.primary_scope_object_ref_id=u.primary_scope_object_ref_id AND h.label_key=u.label_key
        AND h.label_semantic_major_version=u.label_schema_version
      WHERE t.tenant_id=(SELECT public.app_current_tenant_id()) AND t.contradiction_group_id IS NOT NULL
        AND h.exposure_state='contested')
    ELSE head_id IS NULL AND current_assessment_id IS NULL AND contradiction_group_id IS NULL
  END
);
