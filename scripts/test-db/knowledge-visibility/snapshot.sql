begin isolation level repeatable read read only;
set local role sara_app;
set local app.tenant_id=:'tenant';
set local app.user_id=:'actor';
select 1/(coalesce(current_setting('app.knowledge_candidate_ids',true),'')='' and
  coalesce(current_setting('app.knowledge_edge_scope',true),'')='')::int;
set local app.atomic_unit_visibility_mode='bulk';
select set_config('app.knowledge_candidate_ids',array[:'shared']::text,true);
execute read_page(:'cursor_id',:'shared',:expected,:backend);
rollback;
