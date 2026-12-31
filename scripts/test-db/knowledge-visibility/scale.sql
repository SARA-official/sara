-- Synthetic Astra comparison population. Invoked by setup.sql on an isolated clone only.
DO $guard$
BEGIN
  IF current_database() NOT LIKE 'sara_test_%' OR current_user <> 'supabase_admin' THEN
    RAISE EXCEPTION 'Isolated Schema V1 test database required';
  END IF;
END
$guard$;
select tenant,colleague,owner,shared,private,blocked,(select id from chat_threads where tenant_id=tenant::uuid limit 1) thread from s7_fixture \gset
-- Only synthetic IDs. Shape captured on 16 Dec. 3 units, 3 heads, 15 sources, 12 evidence and 3 transitions already seeded.
begin;
set local session_replication_role=replica;
create temp table refs2 as select i,gen_random_uuid() id,gen_random_uuid() obj from generate_series(1,159277)i;
create unique index on refs2(i);
insert into chat_threads(id,tenant_id,owner_user_id,visibility,is_archived)
select obj,:'tenant',case when i<=175 then :'owner'::uuid else :'colleague'::uuid end,'tenant',i between 201 and 300 from refs2 where i<=2801;
insert into object_ref(id,tenant_id,object_type,object_id,source_hash,no_ai_usage)
select id,:'tenant',case when i<=5929 then 'chat_thread' when i=5930 then 'user' else 'contact' end,
 case when i=5930 then :'owner'::uuid else obj end,repeat('b',64),i>158467 from refs2;
create temp table scale as select i,gen_random_uuid() id,gen_random_uuid() aid,gen_random_uuid() hid,
 case when i<=2812 then 1+(i-1)%185 when i<=3310 then 5930 when i<=3420 then 5931 when i<=3430 then 5932 else 6000+i end sid
 from generate_series(1,43548)i;
insert into atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,value_type,value_json,qualifiers_json,qualifier_schema_version,observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
select s.id,:'tenant',r.id,r.id,'fact',case when s.i<=2812 then 'sara.chat_note' when s.i<=2815 then 'user.weekly_priority' when s.i<=9555 then 'test.shared' else 'dev.rule' end,1,'string',
to_jsonb(case when s.i<=643 then 'one four thirteen' when s.i<=1931 then 'four thirteen' else 'thirteen' end::text),'{}',1,now(),sha256(int4send(s.i)),sha256(int4send(s.i)),1,
case when s.i between 3500 and 4851 then 'model' else 'manual' end,gen_random_uuid(),gen_random_uuid(),'internal','thread_session' from scale s join refs2 r on r.i=s.sid;
insert into atomic_unit_assessment(id,tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
select s.aid,tenant_id,u.id,'supported','unreviewed','canonical_source','deterministic',semantic_fingerprint,canonical_meaning_hash,'1','1','system','1',gen_random_uuid() from atomic_unit u join scale s using(id);
insert into atomic_unit_head(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,cardinality_key,head_key_hash,exposure_state,head_version,winning_operation_id,current_unit_id,current_assessment_id)
select s.hid,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,1,u.id::text,semantic_fingerprint,'active',1,gen_random_uuid(),u.id,s.aid from atomic_unit u join scale s using(id) where i<=7642 or i between 9556 and 24129;
insert into atomic_unit_search_population_v1(tenant_id,workspace_key,unit_id,head_id,candidate_kind,head_version,exposure_state,current_assessment_id,is_retracted_notice,resolved_authority_class,support_state,confirmation_state)
select tenant_id,workspace_key,current_unit_id,id,'active',1,'active',current_assessment_id,false,'canonical_source','supported','unreviewed' from atomic_unit_head where current_unit_id in (select id from scale);
insert into atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
select tenant_id,u.id,r.id,n::text,semantic_fingerprint,'origin',now(),'internal',gen_random_uuid(),sha256(uuid_send(gen_random_uuid())) from atomic_unit u join scale s using(id) join refs2 r on r.i=50000+(s.i%42483) cross join generate_series(1,2)n where n=1 or (n=2 and (s.i<=9473 or s.i between 9556 and 9571));
insert into atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id,quote_text)
select tenant_id,u.id,r.id,n::text,semantic_fingerprint,'whole_object','{}','supporting','tenant','internal','trusted',now(),sha256(uuid_send(gen_random_uuid())),gen_random_uuid(),case when s.i between 3500 and 4851 then 'fixture' end from atomic_unit u join scale s using(id) join refs2 r on r.i=50000+(s.i%40553) cross join generate_series(1,2)n where n=1 or (n=2 and (s.i<=2622 or s.i between 9556 and 9571));
insert into atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at)
select tenant_id,u.id,n,case when n=2 then 'inactive' end,case when n=2 then 'active' else 'inactive' end,case when n=2 then 'head_activated' else 'created' end,'ASSERTION_CREATED','deterministic_runtime',gen_random_uuid(),now() from atomic_unit u join scale s using(id) cross join generate_series(1,2)n;
insert into atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at,prior_head_unit_id,new_head_unit_id,affected_head_key,expected_head_version,resulting_head_version,prior_head_assessment_id,new_head_assessment_id,prior_head_exposure_state,new_head_exposure_state)
select tenant_id,u.id,3,'active','active','head_reaffirmed','ASSERTION_CREATED','deterministic_runtime',gen_random_uuid(),now(),id,id,semantic_fingerprint,1,2,aid,aid,'active','active' from atomic_unit u join scale s using(id) where i between 11001 and 14637;
insert into atomic_unit_object_link(tenant_id,unit_id,role,origin,object_ref_id)
select tenant_id,u.id,'about','chat',subject_object_ref_id from atomic_unit u join scale s using(id) where i<=39590;
create table lab_bind as select f.*,:'thread' as thread, (select array_agg(id order by i) from scale where i between 10001 and 10040) door,
 (select array_agg(id order by i) from refs2 where i between 5930 and 5932) subjects,
 (select id from scale where i=10001) unit,(select aid from scale where i=10001) assessment from s7_fixture f;
commit;
vacuum analyze atomic_unit;
vacuum analyze atomic_unit_head;
vacuum analyze atomic_unit_assessment;
vacuum analyze atomic_unit_transition;
vacuum analyze atomic_unit_derivation_source;
vacuum analyze atomic_unit_evidence;
vacuum analyze atomic_unit_search_population_v1;
vacuum analyze atomic_unit_object_link;
vacuum analyze chat_threads;
vacuum analyze object_ref;
begin;
set local session_replication_role=replica;
delete from atomic_unit_search_population_v1 where candidate_kind in ('historical','recheck') or unit_id in (select id from atomic_unit where label_key like 'dev.%');
insert into atomic_unit_search_population_v1(tenant_id,workspace_key,unit_id,candidate_kind,exposure_state,is_retracted_notice,resolved_authority_class,support_state,confirmation_state)
select u.tenant_id,u.workspace_key,u.id,'historical','active',false,'canonical_source','supported','unreviewed' from atomic_unit u where label_key not like 'dev.%' and label_key<>'s7.shared' order by (label_key='sara.chat_note') desc,u.id limit 8352;
insert into atomic_unit_search_population_v1(tenant_id,workspace_key,unit_id,candidate_kind)
select tenant_id,workspace_key,id,'recheck' from atomic_unit where label_key='test.shared' order by id limit 40;
insert into atomic_unit_trash(tenant_id,workspace_key,unit_id,operation_id,heads_json,lifecycle_changed,deleted_at,deleted_by,purge_at)
select tenant_id,workspace_key,id,gen_random_uuid(),'[]',false,now(),gen_random_uuid(),now()+interval '30 days' from atomic_unit where label_key='dev.rule' and id not in (select unnest(door) from lab_bind) order by id limit 1059;
update atomic_unit_transition t set superseding_unit_id=b.unit,previous_state='active',next_state='superseded',transition_type='source_update' from lab_bind b where t.id in (select t.id from atomic_unit_transition t join atomic_unit u on u.id=t.unit_id where u.label_key='test.shared' and t.unit_sequence=2 order by t.id limit 1633);
update atomic_unit_transition t set prior_head_unit_id=null,prior_head_assessment_id=null,prior_head_exposure_state=null,expected_head_version=0,resulting_head_version=1 where t.id in (select t.id from atomic_unit_transition t join atomic_unit u on u.id=t.unit_id where u.label_key='dev.rule' and t.unit_sequence=3 order by t.id limit 1480);
analyze atomic_unit_transition;
analyze atomic_unit_search_population_v1;
analyze atomic_unit_trash;
commit;
begin;
set local session_replication_role=replica;
insert into atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at,prior_head_unit_id,new_head_unit_id,affected_head_key,expected_head_version,resulting_head_version,prior_head_assessment_id,new_head_assessment_id,prior_head_exposure_state,new_head_exposure_state,contradiction_group_id)
select u.tenant_id,u.id,3,'active','active','head_reaffirmed','ASSERTION_CREATED','deterministic_runtime',gen_random_uuid(),now(),u.id,u.id,u.semantic_fingerprint,1,2,a.id,a.id,'active','active',gen_random_uuid() from atomic_unit u join atomic_unit_assessment a on a.unit_id=u.id join atomic_unit_search_population_v1 p on p.unit_id=u.id and p.candidate_kind='recheck';
delete from atomic_unit_transition where id in (select t.id from atomic_unit_transition t join atomic_unit u on u.id=t.unit_id where u.label_key='dev.rule' and t.unit_sequence=3 and prior_head_unit_id is not null order by t.id limit 40);
analyze atomic_unit_transition;
commit;
