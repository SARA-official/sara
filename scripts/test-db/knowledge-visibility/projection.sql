-- The known private ID is a negative control even without a gateway.
savepoint private_projection;
insert into public.atomic_unit_search_population_v1
  (tenant_id,workspace_key,unit_id,head_id,head_version,current_assessment_id,candidate_kind)
select tenant_id,workspace_key,current_unit_id,id,head_version,current_assessment_id,'active'
from public.atomic_unit_head where current_unit_id=:'private' on conflict do nothing;
set local role sara_app;
set local app.tenant_id=:'tenant';
set local app.user_id=:'outsider';
select count(*) as exposed from public.atomic_unit_search_population_v1 where unit_id=:'private' \gset
\echo private projection rows :exposed
select 1 / ((:exposed > 0) = :expect_leak)::int;
rollback to private_projection;
savepoint stale;
set local app.tenant_id=:'tenant';
set local app.user_id=:'outsider';
select set_config('probe.expect_leak', :'expect_leak', true);
DO $stale$
DECLARE
  f record;
  observed integer := 0;
  n integer;
BEGIN
  SELECT * INTO STRICT f FROM s7_fixture;
  -- The unique key permits only one marker of each kind per unit.
  DELETE FROM public.atomic_unit_search_population_v1 WHERE unit_id=f.shared::uuid;
  FOR i IN 1..6 LOOP
    INSERT INTO public.atomic_unit_search_population_v1
      (tenant_id,workspace_key,unit_id,head_id,head_version,current_assessment_id,contradiction_group_id,candidate_kind,superseding_unit_id,reason_text)
    SELECT h.tenant_id,h.workspace_key,h.current_unit_id,
      CASE WHEN i=1 THEN gen_random_uuid() WHEN i<5 THEN h.id END,
      CASE WHEN i=2 THEN h.head_version+1 WHEN i<5 THEN h.head_version END,
      CASE WHEN i=3 THEN gen_random_uuid() WHEN i<5 THEN h.current_assessment_id END,
      CASE WHEN i=4 THEN gen_random_uuid() END,
      CASE WHEN i<5 THEN 'active' ELSE 'notice' END,
      CASE WHEN i=5 THEN f.private::uuid WHEN i=6 THEN f.shared::uuid END,'TEST stale'
    FROM public.atomic_unit_head h WHERE current_unit_id=f.shared::uuid;
    SET LOCAL ROLE sara_app;
    SELECT count(*) INTO n FROM public.atomic_unit_search_population_v1
      WHERE unit_id=f.shared::uuid AND reason_text='TEST stale';
    RESET ROLE;
    observed:=observed+n;
    DELETE FROM public.atomic_unit_search_population_v1 WHERE unit_id=f.shared::uuid;
  END LOOP;
  RAISE NOTICE 'Stale projections %',observed;
  IF observed <> (CASE WHEN current_setting('probe.expect_leak')::boolean THEN 6 ELSE 0 END)
    THEN RAISE EXCEPTION 'Stale projection proof failed'; END IF;
END
$stale$;
rollback to stale;
