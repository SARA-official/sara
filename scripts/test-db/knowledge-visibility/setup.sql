-- Run with psql -X -v ON_ERROR_STOP=1 against an isolated S9 Schema V1 clone.
-- Baseline comes from the same transaction and synthetic IDs as the upgrade.
\set ON_ERROR_STOP on
DO $guard$
BEGIN
  IF current_database() NOT LIKE 'sara_test_%' OR current_user <> 'supabase_admin' THEN
    RAISE EXCEPTION 'Isolated Schema V1 test database required';
  END IF;
END
$guard$;
begin;
select gen_random_uuid() tenant,gen_random_uuid() other,gen_random_uuid() owner,gen_random_uuid() colleague,gen_random_uuid() outsider,gen_random_uuid() thread,gen_random_uuid() private,gen_random_uuid() shared,gen_random_uuid() blocked \gset
insert into tenant(id,name) values (:'tenant','S7 isolated'),(:'other','S7 other');
insert into auth.users(id,email) values (:'owner','owner@example.invalid'),(:'colleague','colleague@example.invalid'),(:'outsider','outsider@example.invalid');
insert into user_profiles(id,user_id,tenant_id,email) values (:'owner',:'owner',:'tenant','owner@example.invalid'),(:'colleague',:'colleague',:'tenant','colleague@example.invalid');
insert into chat_threads(id,tenant_id,owner_user_id,visibility,is_archived) values (:'thread',:'tenant',:'owner','tenant',false);
create temp table refs as select i,gen_random_uuid() id from generate_series(1,6)i;
insert into object_ref(id,tenant_id,object_type,object_id,source_hash,no_ai_usage)
select id,:'tenant',case when i=1 then 'chat_thread' else 'chat_message' end,case when i=1 then :'thread'::uuid else gen_random_uuid() end,repeat('a',64),i=6 from refs;
insert into atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,value_type,value_json,qualifiers_json,qualifier_schema_version,observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
select u,:'tenant',id,id,'fact',case when u=:'private' then 'sara.chat_note' else 's7.shared' end,1,'string','"example"','{}',1,now(),sha256(uuid_send(u)),sha256(uuid_send(u)),1,'manual',gen_random_uuid(),gen_random_uuid(),'internal','thread_session' from refs cross join unnest(array[:'private',:'shared',:'blocked']::uuid[])u where i=case when u=:'blocked' then 6 else 1 end;
insert into atomic_unit_assessment(tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
select tenant_id,id,'supported','unreviewed','canonical_source','deterministic',semantic_fingerprint,canonical_meaning_hash,'1','1','system','1',gen_random_uuid() from atomic_unit where tenant_id=:'tenant';
insert into atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
select tenant_id,u.id,case when i=1 then (select id from refs where i=2) else r.id end,i::text,semantic_fingerprint,'origin',now(),'internal',gen_random_uuid(),sha256(uuid_send(gen_random_uuid())) from atomic_unit u cross join refs r where u.tenant_id=:'tenant' and i<=5;
insert into atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
select tenant_id,u.id,r.id,i::text,semantic_fingerprint,'whole_object','{}','supporting','tenant','internal','trusted',now(),sha256(uuid_send(gen_random_uuid())),gen_random_uuid() from atomic_unit u cross join refs r where u.tenant_id=:'tenant' and i between 2 and 5;
create table s7_fixture as select :'tenant' tenant,:'other' other,:'owner' owner,:'colleague' colleague,:'outsider' outsider,:'private' private,:'shared' shared,:'blocked' blocked;
commit;
-- S8 fixture only. Unrelated upstream records (projections, rollout, etc.) are not replayed.
set session_replication_role=replica;
create temp view fixture as select u.*,a.id aid from atomic_unit u join atomic_unit_assessment a on a.unit_id=u.id
where u.tenant_id=:'tenant';
insert into atomic_unit_head(tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,cardinality_key,head_key_hash,exposure_state,head_version,winning_operation_id,current_unit_id,current_assessment_id)
select tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,1,id::text,semantic_fingerprint,'active',1,gen_random_uuid(),id,aid from fixture;
insert into atomic_unit_transition(tenant_id,unit_id,unit_sequence,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at,prior_head_unit_id,new_head_unit_id,superseding_unit_id,affected_head_key,expected_head_version,resulting_head_version,prior_head_assessment_id,new_head_assessment_id,prior_head_exposure_state,new_head_exposure_state)
select tenant_id,id,1,'inactive','created','ASSERTION_CREATED','deterministic_runtime',gen_random_uuid(),now(),:'private',id,:'shared',semantic_fingerprint,1,2,(select aid from fixture where id=:'private'),aid,'active','active' from fixture;
insert into atomic_unit_trash(tenant_id,workspace_key,unit_id,operation_id,heads_json,lifecycle_changed) select tenant_id,workspace_key,id,gen_random_uuid(),'[]',false from fixture;
insert into chat_fixed_rule_number(tenant_id,user_id,unit_id,rule_number) select tenant_id,:'owner',id,row_number() over() from fixture;
insert into atomic_unit_object_link(tenant_id,unit_id,role,origin,object_ref_id) select tenant_id,id,'about','chat',subject_object_ref_id from fixture;
insert into atomic_unit_materialization_operation(tenant_id,candidate_id,candidate_created_at,reconciliation_policy_version,target_head_key,outcome,reason_code,operation_id,outcome_hash,unit_id,assessment_id) select tenant_id,gen_random_uuid(),now(),'1',semantic_fingerprint,'activated','TEST',gen_random_uuid(),semantic_fingerprint,id,aid from fixture;
insert into atomic_unit_supersession_note(tenant_id,workspace_key,unit_id,corrected_sequence,decision_unit_id,source_event,reason_text,actor_type,actor_object_ref_id,effective_at) select tenant_id,workspace_key,id,1,:'private','evt_'||substr(md5(id::text),1,24),'TEST','human_user',subject_object_ref_id,now() from fixture;
insert into atomic_unit_memory_lineage(tenant_id,operation_id,prepared_memory_candidate_id,legacy_knowledge_record_id,atomic_candidate_id,atomic_candidate_created_at,atomic_unit_id,governance_decision_id,lineage_hash,lineage_json,recorded_at)
select tenant_id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),now(),id,gen_random_uuid(),encode(semantic_fingerprint,'hex'),jsonb_build_object('tenantId',tenant_id,'scope',jsonb_build_object('tenantId',tenant_id),'atomicCandidate','{"sources":[1],"evidence":[1]}'::jsonb,'reviewEvents','[1,2,3]'::jsonb),now() from fixture;
insert into atomic_unit_memory_promotion_link(tenant_id,prepared_memory_candidate_id,legacy_knowledge_record_id,capability_id,capability_version,materialization_rollout_decision_id,materialization_rollout_decision_revision,materialization_rollout_evidence_hash,source_hash,atomic_candidate_id,atomic_candidate_created_at,atomic_materialization_operation_id,atomic_unit_id)
select tenant_id,gen_random_uuid(),gen_random_uuid(),'TEST','1',gen_random_uuid(),'1',repeat('a',64),repeat('a',64),gen_random_uuid(),now(),gen_random_uuid(),id from fixture;
insert into object_wiki_revision(tenant_id,object_ref_id,source_object_ref_id,object_type,object_id,client_revision_id,base_projection_id,base_head_version,base_unit_set_hash,editor_user_id,operation_kind,content_sensitivity,item_key,edit_mode,status,source_hash,atomic_unit_id,submitted_markdown) select tenant_id,subject_object_ref_id,gen_random_uuid(),'chat_thread',:'thread',id::text,gen_random_uuid(),'1',repeat('a',64),:'owner','semantic_item','internal',id::text,'narrative','interpreting',repeat('a',64),id,'TEST' from fixture;
insert into object_projection_unit(tenant_id,projection_id,unit_id,section_key,rank,inclusion_reason,semantic_fingerprint,source_set_hash,evidence_set_hash)
select tenant_id,gen_random_uuid(),id,'TEST',1,'TEST',semantic_fingerprint,semantic_fingerprint,semantic_fingerprint from fixture;
set session_replication_role=origin;
begin;
set local session_replication_role=replica;
insert into public.atomic_unit_candidate(id,tenant_id,created_at,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,value_type,value_json,qualifiers_json,qualifier_schema_version,extractor_kind,extractor_version,support_proposal,persistence_intent,proposal_reason_code,sensitivity,trust_tier,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,producer_idempotency_key,source_set_hash,evidence_set_hash,expected_source_count,expected_evidence_count,sealed_at,expires_at)
select m.candidate_id,m.tenant_id,m.candidate_created_at,u.subject_object_ref_id,u.primary_scope_object_ref_id,'fact',u.label_key,1,'string','"x"','{}',1,'manual','1','supported','thread_scoped','TEST','internal','trusted',u.semantic_fingerprint,u.semantic_fingerprint,1,u.semantic_fingerprint,u.semantic_fingerprint,u.semantic_fingerprint,1,0,now(),now()+interval '1 day'
from public.atomic_unit_materialization_operation m join public.atomic_unit u on u.id=m.unit_id;
insert into public.object_projection(id,tenant_id,object_ref_id,projection_type,language,content_schema,content_json,projection_identity_hash,unit_set_hash,coverage_hash,source_set_hash,evidence_set_hash,coverage_json,omissions_json,contradictions_json,staleness_json,source_lineage_json,selection_revision,label_registry_version,renderer_version,sensitivity,generation_operation_id,writer_decision_id,writer_decision_revision,record_type)
select p.projection_id,p.tenant_id,u.subject_object_ref_id,'fixture','en','fixture','{}',u.semantic_fingerprint,u.semantic_fingerprint,u.semantic_fingerprint,u.semantic_fingerprint,u.semantic_fingerprint,'{}','{}','[]','{}','[]','1','1','1','internal',gen_random_uuid(),gen_random_uuid(),'1','fixture'
from public.object_projection_unit p join public.atomic_unit u on u.id=p.unit_id;
set local session_replication_role=origin;
commit;
\if :{?scaled}
\ir scale.sql
\endif
begin;
-- The synthetic S8 graph deliberately omits unrelated rollout and wiki history.
-- Verify all 18 parent joins and the two positive predecessor joins before use.
DO $guard$
DECLARE link record;
  missing boolean;
BEGIN
  IF current_setting('session_replication_role') <> 'origin' OR EXISTS (
    SELECT FROM pg_trigger WHERE tgenabled = 'D' AND tgrelid IN
      (SELECT conrelid FROM pg_constraint WHERE confrelid='public.atomic_unit'::regclass)
  ) THEN RAISE EXCEPTION 'Trigger disabled'; END IF;
  FOR link IN SELECT c.conrelid::regclass AS rel, a.attname AS col
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[3]
    WHERE c.confrelid='public.atomic_unit'::regclass AND c.contype='f'
  LOOP
    EXECUTE format('select exists(select from %s d where d.%I is not null and not exists
      (select from atomic_unit u where (u.tenant_id,u.workspace_key,u.id)=(d.tenant_id,d.workspace_key,d.%I)))',
      link.rel,link.col,link.col) INTO missing;
    IF missing THEN RAISE EXCEPTION 'Invalid parent %',link; END IF;
  END LOOP;
  IF (SELECT count(*) FROM atomic_unit_materialization_operation m JOIN atomic_unit_candidate c
      ON (c.tenant_id,c.id,c.created_at)=(m.tenant_id,m.candidate_id,m.candidate_created_at)) <> 3
    OR (SELECT count(*) FROM object_projection_unit p JOIN object_projection o
      ON (o.tenant_id,o.id)=(p.tenant_id,p.projection_id)) <> 3 THEN RAISE EXCEPTION 'Missing predecessor'; END IF;
END
$guard$;
