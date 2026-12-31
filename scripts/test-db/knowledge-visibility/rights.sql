-- 16 relations x 6 contexts x 3 modes. The full relation comparison includes
-- the fixture subset. The resolver is driven only by visible relationships.
select set_config('probe.phase', :'phase',true);
DO $check$
DECLARE
  f record;
  name text;
  parent_column text;
  corpus text;
  actor text;
  mode text;
  key text;
  q text;
  removed bigint;
  added bigint;
  n bigint;
  actions text[] := ARRAY['owner','unbound','foreign','peer','owner_private','revoked'];
BEGIN
  SELECT * INTO STRICT f FROM s7_fixture;
  FOREACH mode IN ARRAY ARRAY['bulk','scalar','point'] LOOP
    FOREACH actor IN ARRAY actions LOOP
      RAISE NOTICE 'Comparing % %',mode,actor;
      IF actor='owner_private' THEN
        UPDATE public.atomic_unit SET label_key='sara.chat_note' WHERE id=f.shared::uuid;
      END IF;
      SET LOCAL ROLE sara_app;
      PERFORM set_config('app.tenant_id',CASE WHEN actor='foreign' THEN f.other ELSE f.tenant END,true),
        set_config('app.user_id',CASE WHEN actor LIKE 'owner%' THEN f.owner WHEN actor IN ('peer','revoked') THEN f.colleague ELSE f.outsider END,true),
        set_config('app.atomic_unit_visibility_mode',mode,true);
      FOREACH name IN ARRAY ARRAY['atomic_unit','atomic_unit_assessment','atomic_unit_derivation_source',
        'atomic_unit_evidence','atomic_unit_head','atomic_unit_materialization_operation',
        'atomic_unit_memory_lineage','atomic_unit_memory_promotion_link','atomic_unit_transition',
        'atomic_unit_supersession_note','atomic_unit_object_link','atomic_unit_trash','object_projection_unit',
        'object_wiki_revision','chat_fixed_rule_number','resolver'] LOOP
        FOREACH corpus IN ARRAY ARRAY['fixture','full'] LOOP
          IF corpus='full' AND (mode<>'bulk' OR name='resolver') THEN CONTINUE; END IF;
          key := left(corpus,2)||'_'||mode||'_'||actor||'_'||name;
          parent_column := CASE WHEN name='atomic_unit' THEN 'id'
            WHEN name='atomic_unit_head' THEN 'current_unit_id'
            WHEN name IN ('atomic_unit_memory_lineage','atomic_unit_memory_promotion_link','object_wiki_revision') THEN 'atomic_unit_id'
            ELSE 'unit_id' END;
          q := CASE WHEN name='resolver' THEN
            format('with refs as (
              select id as unit_id,subject_object_ref_id as ref from public.atomic_unit
              union select id,primary_scope_object_ref_id from public.atomic_unit
              union select id,value_object_ref_id from public.atomic_unit
              union select unit_id,source_object_ref_id from public.atomic_unit_derivation_source
              union select unit_id,evidence_object_ref_id from public.atomic_unit_evidence)
              select distinct_parent.unit_id as parent_key,r.* from refs distinct_parent
              cross join lateral public.atomic_unit_resolve_object_ref_v1(%L::uuid,distinct_parent.ref) r
              where distinct_parent.ref is not null and distinct_parent.unit_id in (%L,%L,%L)',f.tenant,f.private,f.shared,f.blocked)
            ELSE format('select * from public.%I',name) || CASE WHEN corpus='full' THEN ''
              ELSE format(' where %I in (%L,%L,%L)',parent_column,f.private,f.shared,f.blocked) END END;
          IF current_setting('probe.phase')='baseline' THEN
            EXECUTE format('create temp table %I on commit drop as %s',key,q);
          ELSE
            IF current_setting('probe.phase')='fresh' THEN key:=replace(key,'_'||mode||'_','_bulk_'); END IF;
            EXECUTE format('with v as materialized (%s) select (select count(*) from v),
              (select count(*) from (table %I except all table v) d),
              (select count(*) from (table v except all table %I) d)',q,key,key) INTO n,removed,added;
            RAISE NOTICE '% % % %',key,n,removed,added;
            IF removed+added<>0 OR (actor='owner' AND name IN ('atomic_unit_materialization_operation','object_projection_unit') AND n=0)
            THEN RAISE EXCEPTION 'Parity or positive control failed %',key; END IF;
          END IF;
        END LOOP;
      END LOOP;
      IF actor IN ('unbound','peer','revoked') AND (EXISTS (SELECT FROM atomic_unit_transition WHERE prior_head_unit_id=f.private::uuid)
        OR EXISTS (SELECT FROM atomic_unit_supersession_note WHERE decision_unit_id=f.private::uuid)
        OR EXISTS (SELECT FROM atomic_unit_visible_parent_set_v1() WHERE unit_id=f.private::uuid))
      THEN RAISE EXCEPTION 'Private reference exposed'; END IF;
      IF actor='revoked' AND EXISTS (SELECT FROM public.atomic_unit WHERE id=f.shared::uuid)
      THEN RAISE EXCEPTION 'Revoked peer retained unit'; END IF;
      RESET ROLE;
    END LOOP;
    UPDATE public.atomic_unit SET label_key='s7.shared' WHERE id=f.shared::uuid;
  END LOOP;
END
$check$;
