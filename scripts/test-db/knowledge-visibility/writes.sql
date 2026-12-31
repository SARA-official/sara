savepoint before_write;
\if :{?scaled}
select unit as target,assessment as assessment_id,gen_random_uuid() as op from lab_bind \gset
\endif
set local role sara_app;
set local app.tenant_id=:'tenant';
set local app.user_id=:'owner';
set local app.atomic_unit_visibility_mode='point';
\if :{?scaled}
select 1/(count(*)=1)::int from public.atomic_unit_head
where tenant_id=:'tenant' and head_key_hash=sha256(int4send(10001)) and current_unit_id=:'target' and head_version=1;
select pg_advisory_xact_lock(hashtextextended('atomic-unit-transition-sequence:'||:'target',0));
select 1/(max(unit_sequence)=2)::int from public.atomic_unit_transition where tenant_id=:'tenant' and unit_id=:'target';
insert into public.atomic_unit_transition
 (tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,
  effective_at,prior_head_unit_id,new_head_unit_id,affected_head_key,expected_head_version,resulting_head_version,
  prior_head_assessment_id,new_head_assessment_id,prior_head_exposure_state,new_head_exposure_state)
values (:'tenant',:'target',3,'active','active','head_reaffirmed','KNOWLEDGE_SOURCE_RECORDED','deterministic_runtime',
  :'op',now(),:'target',:'target',sha256(int4send(10001)),1,2,:'assessment_id',:'assessment_id','active','active')
returning id as transition_id \gset
update public.atomic_unit_head set head_version=2,winning_operation_id=:'op',updated_at=now()
where tenant_id=:'tenant' and current_unit_id=:'target' and head_key_hash=sha256(int4send(10001)) and head_version=1
returning id as updated_head \gset
\else
explain (analyze,buffers) insert into public.atomic_unit_transition
(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at)
values (:'tenant',:'shared',2,'inactive','active','head_activated','KNOWLEDGE_SOURCE_RECORDED','deterministic_runtime',gen_random_uuid(),now())
returning id;
\endif
rollback to before_write;
\if :{?scaled}
select 1/(count(*)=0)::int from public.atomic_unit_transition where id=:'transition_id';
select 1/(count(*)=1)::int from public.atomic_unit_head where id=:'updated_head' and head_version=1;
\endif
