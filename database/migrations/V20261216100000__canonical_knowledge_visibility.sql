-- Hints may narrow the caller's visible set, never grant access.
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- The global parent key is sufficient only for validated, immediate composite
-- links. The search projection has no such FK and is checked separately.
DO $guard$
DECLARE
  target record;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint c
    WHERE c.conrelid='public.atomic_unit'::regclass AND c.contype='p'
      AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='id')])
    OR NOT EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid='public.atomic_unit'::regclass
      AND c.conname='atomic_unit_workspace_check' AND c.convalidated
      AND pg_get_constraintdef(c.oid) = 'CHECK ((workspace_key = ''00000000-0000-0000-0000-000000000000''::uuid))')
  THEN RAISE EXCEPTION 'Canonical unit identity or workspace changed'; END IF;
  IF NOT EXISTS (
    SELECT FROM pg_policy p JOIN pg_depend d ON d.classid='pg_policy'::regclass AND d.objid=p.oid
    WHERE p.polrelid='public.atomic_unit_memory_promotion_link'::regclass
      AND p.polname='visible_parent_atomic_unit_id' AND d.refclassid='pg_proc'::regclass
      AND d.refobjid='public.atomic_unit_visible_parent_set_v1()'::regprocedure
  ) OR NOT EXISTS (
    SELECT FROM pg_proc p WHERE p.oid='public.atomic_unit_visible_parent_set_v1()'::regprocedure
      AND pg_has_role(current_user,p.proowner,'USAGE') AND has_function_privilege('sara_app',p.oid,'EXECUTE')
  ) THEN RAISE EXCEPTION 'S8 parent owner, execute grant or promotion policy missing'; END IF;
  FOR target IN SELECT * FROM (VALUES
    ('atomic_unit_assessment','unit_id'), ('atomic_unit_derivation_source','unit_id'),
    ('atomic_unit_evidence','unit_id'), ('atomic_unit_head','current_unit_id'),
    ('atomic_unit_materialization_operation','unit_id'), ('atomic_unit_object_link','unit_id'),
    ('atomic_unit_memory_lineage','atomic_unit_id'), ('atomic_unit_memory_promotion_link','atomic_unit_id'),
    ('atomic_unit_transition','unit_id'), ('atomic_unit_transition','prior_head_unit_id'),
    ('atomic_unit_transition','new_head_unit_id'), ('atomic_unit_transition','superseding_unit_id'),
    ('atomic_unit_supersession_note','unit_id'), ('atomic_unit_supersession_note','decision_unit_id'),
    ('atomic_unit_trash','unit_id'), ('object_projection_unit','unit_id'),
    ('object_wiki_revision','atomic_unit_id'), ('chat_fixed_rule_number','unit_id')
  ) AS links(rel, col) LOOP
    IF NOT EXISTS (
      SELECT FROM pg_constraint c
      JOIN pg_attribute t ON t.attrelid=c.conrelid AND t.attnum=c.conkey[1] AND t.attnotnull AND t.attname='tenant_id'
      JOIN pg_attribute w ON w.attrelid=c.conrelid AND w.attnum=c.conkey[2] AND w.attnotnull AND w.attname='workspace_key'
      JOIN pg_attribute u ON u.attrelid=c.conrelid AND u.attnum=c.conkey[3] AND u.attname=target.col
      WHERE c.conrelid=('public.'||target.rel)::regclass AND c.confrelid='public.atomic_unit'::regclass
        AND c.contype='f' AND c.convalidated AND NOT c.condeferrable AND cardinality(c.conkey)=3
        AND ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num,pos)
          JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.pos)
          = ARRAY['tenant_id','workspace_key','id']
    ) THEN RAISE EXCEPTION 'Unverified unit reference %.%',target.rel,target.col; END IF;
  END LOOP;
END
$guard$;

-- No change of owner or policy on the baseline-owned promotion link.
-- Its existing S8 reference now evaluates with invoker privileges too.
create index idx_atomic_unit_visible_parent_cover_v1 on public.atomic_unit(tenant_id,id) include (workspace_key,label_key,subject_object_ref_id);

-- S7 subject check written once, under caller RLS, uncorrelated.
alter policy sara_chat_note_owner_select on public.atomic_unit using (
 label_key <> 'sara.chat_note' or
 (tenant_id,subject_object_ref_id) in (
   select r.tenant_id,r.id from public.object_ref r join public.chat_threads t on t.tenant_id=r.tenant_id and t.id=r.object_id
   where t.tenant_id=(select public.app_current_tenant_id()) and t.owner_user_id=(select public.app_current_user_id())
   and not t.is_archived and r.object_type='chat_thread' and r.deleted_at is null and not r.no_ai_usage
 ));

alter policy sara_chat_note_owner_select on public.atomic_unit_head using (
 label_key <> 'sara.chat_note' or
 (tenant_id,subject_object_ref_id) in (
   select r.tenant_id,r.id from public.object_ref r join public.chat_threads t on t.tenant_id=r.tenant_id and t.id=r.object_id
   where t.tenant_id=(select public.app_current_tenant_id()) and t.owner_user_id=(select public.app_current_user_id())
   and not t.is_archived and r.object_type='chat_thread' and r.deleted_at is null and not r.no_ai_usage
 ));

-- RLS always uses the same blocked-reference complement as S116, including when a read returns to scalar.
alter policy sara_app_atomic_unit_select on public.atomic_unit using (
 tenant_id = (select public.app_current_tenant_id())
 and case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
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
 then not exists (select 1 from public.atomic_unit_blocked_ref_use_v1 b where b.tenant_id=atomic_unit_head.tenant_id and b.workspace_key=atomic_unit_head.workspace_key and b.unit_id=atomic_unit_head.current_unit_id offset 0)
 else (tenant_id,workspace_key,current_unit_id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1()) end)
);

-- Hide the cardinality estimate of the full tenant scan, not its effective RLS.
create or replace function public.atomic_unit_visible_parent_set_v1()
returns table(unit_id uuid) language sql stable security invoker rows 1000
set search_path = pg_catalog, public, pg_temp
as $s$
select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id())
$s$;

-- A hint may only narrow the native RLS result. Used for the four single-pointer loaders.
create function public.atomic_unit_page_parent_ids_v1() returns table(unit_id uuid)
language plpgsql stable security invoker rows 1000 set search_path=pg_catalog,public,pg_temp as $s$
declare keys uuid[] := nullif(current_setting('app.knowledge_candidate_ids',true),'')::uuid[];
begin
 if keys is null then
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id());
 else
  return query select u.id from public.atomic_unit u
    where u.tenant_id=(select public.app_current_tenant_id()) and u.id=any(keys);
 end if;
end
$s$;
revoke all on function public.atomic_unit_page_parent_ids_v1() from public,anon,authenticated,service_role;
grant execute on function public.atomic_unit_page_parent_ids_v1() to sara_app;

-- Only for selectors whose SQL consumes edges of non-development units exclusively.
create function public.atomic_unit_edge_parent_ids_v1() returns table(unit_id uuid)
language plpgsql stable security invoker rows 1000 set search_path=pg_catalog,public,pg_temp as $s$
declare keys uuid[] := nullif(current_setting('app.knowledge_candidate_ids',true),'')::uuid[];
begin
 if keys is not null then
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id()) and u.id=any(keys);
 elsif current_setting('app.knowledge_edge_scope',true)='non_dev' then
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id())
    and case when u.label_key collate "C" < 'dev.' then true else u.label_key collate "C" >= 'dev/' end;
 else
  return query select u.id from public.atomic_unit u where u.tenant_id=(select public.app_current_tenant_id());
 end if;
end
$s$;
revoke all on function public.atomic_unit_edge_parent_ids_v1() from public,anon,authenticated,service_role;
grant execute on function public.atomic_unit_edge_parent_ids_v1() to sara_app;
-- Preserve the local object policy, change only its redundant unit lookup.
alter policy atomic_unit_object_link_read on public.atomic_unit_object_link using (
 tenant_id=(select public.app_current_tenant_id())
 and tenant_id is not null and ((select public.app_is_platform_admin()) or tenant_id=(select public.app_current_tenant_id()))
 and case when current_user='sara_app'
   then (tenant_id,workspace_key,unit_id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1())
   else not exists (select 1 from public.atomic_unit_blocked_ref_use_v1 b
     where b.tenant_id=atomic_unit_object_link.tenant_id and b.workspace_key=atomic_unit_object_link.workspace_key
       and b.unit_id=atomic_unit_object_link.unit_id offset 0) end
 and (object_ref_id is null or exists(select 1 from public.object_ref r where r.tenant_id=atomic_unit_object_link.tenant_id and r.id=atomic_unit_object_link.object_ref_id and r.no_ai_usage=false))
);
-- One positive map for the four transition keys; preserve null semantics.
drop policy visible_parent_prior_head_unit_id on public.atomic_unit_transition;
drop policy visible_parent_new_head_unit_id on public.atomic_unit_transition;
drop policy visible_parent_superseding_unit_id on public.atomic_unit_transition;
alter policy visible_parent_unit_id on public.atomic_unit_transition using (
 tenant_id=(select public.app_current_tenant_id()) and
 case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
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

DROP POLICY visible_parent_decision_unit_id ON public.atomic_unit_supersession_note;
ALTER POLICY visible_parent_unit_id ON public.atomic_unit_supersession_note USING (
  tenant_id=(SELECT public.app_current_tenant_id()) AND
  CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode',true))='point'
    THEN NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[unit_id,decision_unit_id]) f(k)
      WHERE k IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.atomic_unit u WHERE u.tenant_id=atomic_unit_supersession_note.tenant_id
          AND u.workspace_key=atomic_unit_supersession_note.workspace_key AND u.id=f.k OFFSET 0))
    ELSE (SELECT coalesce(jsonb_object_agg(v.unit_id::text,true),'{}'::jsonb)
          FROM public.atomic_unit_visible_parent_set_v1() v)
      ?& array_remove(ARRAY[unit_id::text,decision_unit_id::text],NULL)
  END);

-- Keep the S33 indexed mode and the independent source and evidence blocks.
DO $single$
DECLARE
  target record;
  guard text;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('atomic_unit_assessment','unit_id',NULL::text),
    ('atomic_unit_derivation_source','unit_id','source_object_ref_id'),
    ('atomic_unit_evidence','unit_id','evidence_object_ref_id'),
    ('atomic_unit_head','current_unit_id',NULL)
  ) AS links(rel,col,local_ref) LOOP
    guard := format($expr$
      tenant_id=(SELECT public.app_current_tenant_id()) AND
      CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode',true))='point'
        THEN EXISTS (SELECT 1 FROM public.atomic_unit u WHERE u.tenant_id=%1$I.tenant_id
          AND u.workspace_key=%1$I.workspace_key AND u.id=%1$I.%2$I OFFSET 0)
        ELSE %2$I IN (SELECT unit_id FROM public.%3$I())
      END
    $expr$,target.rel,target.col,CASE WHEN target.rel='atomic_unit_head'
      THEN 'atomic_unit_page_parent_ids_v1' ELSE 'atomic_unit_edge_parent_ids_v1' END);
    IF target.local_ref IS NOT NULL THEN
      guard := guard || format(' AND %I NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1())',target.local_ref);
    END IF;
    IF target.rel='atomic_unit_head' THEN
      EXECUTE format('ALTER POLICY visible_parent_current_unit_id ON public.atomic_unit_head USING (current_unit_id IS NULL OR (%s))',guard);
    ELSE
      EXECUTE format('ALTER POLICY sara_app_atomic_unit_select ON public.%I USING (%s)',target.rel,guard);
    END IF;
  END LOOP;
END
$single$;

-- 5117. Check the original relationship, not just the presence of a UUID.
-- Current heads have a composite FK to their assessment and its unit. The
-- historical and recheck markers carry no head, assessment or group IDs.
CREATE POLICY visible_population_parent ON public.atomic_unit_search_population_v1
AS RESTRICTIVE FOR SELECT TO sara_app USING (
  tenant_id=(SELECT public.app_current_tenant_id())
  AND workspace_key='00000000-0000-0000-0000-000000000000'::uuid
  AND unit_id IN (SELECT unit_id FROM public.atomic_unit_visible_parent_set_v1())
  AND (superseding_unit_id IS NULL OR (
    candidate_kind='notice'
    AND superseding_unit_id IN (SELECT unit_id FROM public.atomic_unit_visible_parent_set_v1())
    AND (unit_id,superseding_unit_id) IN (
      SELECT DISTINCT ON (t.unit_id) t.unit_id,t.superseding_unit_id FROM public.atomic_unit_transition t
      WHERE t.tenant_id=(SELECT public.app_current_tenant_id()) AND t.affected_head_key IS NULL
        AND (t.previous_state IS DISTINCT FROM t.next_state
          OR t.transition_type IN ('user_retract','user_forget','retracted'))
      ORDER BY t.unit_id,t.unit_sequence DESC)))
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
