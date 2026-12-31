set local role sara_app;
set local app.tenant_id=:'tenant';
set local app.user_id=:'owner';
set local app.atomic_unit_visibility_mode='bulk';
explain (analyze,buffers,timing off) select count(*) from public.atomic_unit_visible_parent_set_v1();
set local app.knowledge_candidate_ids='{}';
select 1 / (count(*)=0)::int from public.atomic_unit_page_parent_ids_v1();
select set_config('app.knowledge_candidate_ids',array[:'private',:'shared',:'blocked',gen_random_uuid()::text]::text,true);
set local app.user_id=:'outsider';
set local app.atomic_unit_visibility_mode='unknown';
select 1 / (count(*)=1 and bool_and(unit_id=:'shared'))::int from public.atomic_unit_page_parent_ids_v1();
select 1 / (count(*)=1 and bool_and(unit_id=:'shared'))::int from public.atomic_unit_edge_parent_ids_v1();
reset role;
select pg_relation_size('public.idx_atomic_unit_visible_parent_cover_v1') as cover_bytes;
savepoint archived;
update public.chat_threads set is_archived=true where id=:'thread';
set local role sara_app;
set local app.user_id=:'owner';
set local app.atomic_unit_visibility_mode='point';
select 1/(count(*)=0)::int from public.atomic_unit_head where current_unit_id=:'private';
select 1/(count(*)=0)::int from public.atomic_unit_evidence where unit_id=:'private';
rollback to archived;
\if :{?scaled}
select door::text as exact_ids from lab_bind \gset
set local role sara_app;
set local app.user_id=:'owner';
set local app.atomic_unit_visibility_mode='bulk';
set local app.knowledge_candidate_ids='';
set local app.knowledge_edge_scope='non_dev';
select 1/(count(*)=0)::int from public.atomic_unit_edge_parent_ids_v1() where unit_id=any(:'exact_ids'::uuid[]);
select 1/(count(*)=40)::int from public.atomic_unit_page_parent_ids_v1() where unit_id=any(:'exact_ids'::uuid[]);
set local app.knowledge_edge_scope='';
set local app.atomic_unit_visibility_mode='point';
explain (analyze,buffers,timing off,summary on,format json)
select count(*) from public.atomic_unit_assessment where unit_id=any(:'exact_ids'::uuid[]);
reset role;
\endif
