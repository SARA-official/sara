import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const ADMIN_URL = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? ''
const enabled = ADMIN_URL !== ''

test('K0 security-definer erases a direct chunk as sara_app and rejects a non-admin', { skip: !enabled }, async () => {
  const target = new URL(ADMIN_URL)
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(target.hostname))
  assert.match(decodeURIComponent(target.pathname), /^\/sara_test_[a-z0-9_]+$/u)

  const client = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 10_000 })
  const tenantId = randomUUID(), actorId = randomUUID(), nonAdminActorId = randomUUID()
  const objectRefId = randomUUID(), chunkId = randomUUID(), emailMessageId = randomUUID()
  const integrationAccountId = randomUUID(), unitId = randomUUID(), unitEvidenceId = randomUUID()
  const fallbackUnitId = randomUUID(), contextUnitId = randomUUID(), contactRefId = randomUUID()
  const candidateId = randomUUID(), candidateEvidenceId = randomUUID(), bindingId = randomUUID()
  const embeddingId = randomUUID(), projectionUnitId = randomUUID()
  const projectionId = randomUUID(), headId = randomUUID(), writerDecisionId = randomUUID()
  const projectionOperationId = randomUUID(), initialHeadOperationId = randomUUID(), purgeOperationId = randomUUID()
  const legacyId = randomUUID(), writerControlDecisionId = randomUUID()
  const initialUnitOperationId = randomUUID(), unitCreationOperationId = randomUUID()
  const fallbackUnitOperationId = randomUUID(), contextUnitOperationId = randomUUID()
  const candidateCreatedAt = new Date()
  const canary = `K0-MIGRATION-CANARY-${randomUUID()}`
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query(`INSERT INTO public.tenant(id,name) VALUES($1,'K0 fixture')`, [tenantId])
    await client.query(`SELECT set_config('app.tenant_id',$1,true),
      set_config('app.user_id',$2,true),set_config('app.tenant_role','admin',true),
      set_config('app.is_platform_admin','false',true)`, [tenantId, actorId])
    await client.query(`INSERT INTO auth.users(id) VALUES($1),($2)`, [actorId, nonAdminActorId])
    await client.query(`INSERT INTO public.user_roles(user_id,tenant_id,role) VALUES($1,$2,'admin')`, [
      actorId, tenantId,
    ])
    await client.query(`INSERT INTO public.integration_account(
      id,tenant_id,user_id,provider,account_label,provider_account_id
    ) VALUES($1,$2,$3,'microsoft','K0 fixture','k0-fixture')`, [
      integrationAccountId, tenantId, actorId,
    ])
    await client.query(`INSERT INTO public.email_message(
      id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,body_text,
      sent_at,direction
    ) VALUES($1,$2,$3,'microsoft',$4,'k0-message','K0 fixture',$5,
      '2026-10-20T12:00:00Z','outbound')`, [
      emailMessageId, tenantId, actorId, integrationAccountId, canary,
    ])
    await client.query(`INSERT INTO public.object_ref(
      id,tenant_id,object_type,object_id,source_hash
    ) VALUES($1,$2,'email_message',$3,$4)`, [objectRefId, tenantId, emailMessageId, 'f'.repeat(64)])
    await client.query(`INSERT INTO public.object_ref(
      id,tenant_id,object_type,object_id,source_hash
    ) VALUES($1,$2,'contact',$3,$4)`, [contactRefId, tenantId, randomUUID(), '0'.repeat(64)])
    await client.query(`INSERT INTO public.atomic_unit(
      id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,
      label_schema_version,value_type,value_json,qualifier_schema_version,qualifiers_json,
      observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,
      creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class
    ) VALUES($1,$2,$3,$3,'fact','k0.fixture',1,'string',$4::jsonb,1,$5::jsonb,
      '2026-10-20T12:00:00Z',decode($6,'hex'),decode($7,'hex'),1,'fixture',$8,$9,
      'internal','tenant_memory')`, [unitId, tenantId, objectRefId,
      JSON.stringify({ type: 'string', value: canary }),
      JSON.stringify({ schema_id: 'fixture.v1', schema_version: 1, fields: { canary } }),
      '1'.repeat(64), '2'.repeat(64), objectRefId, unitCreationOperationId])
    for (const [fixtureUnitId,fixtureRefId,labelKey,fingerprint,meaning,creationOperationId] of [
      [fallbackUnitId,objectRefId,'k0.fallback','3'.repeat(64),'4'.repeat(64),fallbackUnitOperationId],
      [contextUnitId,contactRefId,'k0.context','5'.repeat(64),'6'.repeat(64),contextUnitOperationId],
    ]) {
      await client.query(`INSERT INTO public.atomic_unit(
        id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,
        label_schema_version,value_type,value_json,qualifier_schema_version,qualifiers_json,
        observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,
        creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class
      ) VALUES($1,$2,$3,$3,'fact',$4,1,'string',$5::jsonb,1,$6::jsonb,
        '2026-10-20T12:00:00Z',decode($7,'hex'),decode($8,'hex'),1,'fixture',$3,$9,
        'internal','tenant_memory')`, [fixtureUnitId,tenantId,fixtureRefId,labelKey,
        JSON.stringify({type:'string',value:'fallback fixture'}),
        JSON.stringify({schema_id:'empty.v1',schema_version:1,fields:{}}),fingerprint,meaning,
        creationOperationId])
      await client.query(`INSERT INTO public.atomic_unit_transition(
        tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,
        actor_type,transition_operation_id,effective_at
      ) VALUES($1,$2,1,NULL,'inactive','created','fixture_created','system',$3,
        '2026-10-20T12:00:00Z')`, [tenantId,fixtureUnitId,creationOperationId])
    }
    await client.query(`INSERT INTO public.atomic_unit_evidence(
      id,tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,
      locator_json,evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,
      policy_snapshot_json,canonical_address_hash,origin_operation_id
    ) VALUES($1,$2,$3,$4,'fixture-v1',decode($5,'hex'),'text_span',$6::jsonb,
      'supporting','tenant','internal','tenant_internal','2026-10-20T12:00:00Z',$7::jsonb,
      decode($8,'hex'),$9)`, [unitEvidenceId, tenantId, unitId, objectRefId, '3'.repeat(64),
      JSON.stringify({ type: 'text_span', canary }), JSON.stringify({ canary }),
      '4'.repeat(64), unitCreationOperationId])
    await client.query(`INSERT INTO public.atomic_unit_transition(
      tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,
      actor_type,transition_operation_id,effective_at
    ) VALUES($1,$2,1,NULL,'inactive','created','fixture_created','system',$3,
      '2026-10-20T12:00:00Z')`, [tenantId, unitId, initialUnitOperationId])
    await client.query(`INSERT INTO public.rag_chunk(
      id,tenant_id,object_ref_id,source_hash,chunk_index,chunk_text,chunk_hash,metadata_json,
      owner_kind,owner_atomic_unit_id,owner_head_key,owner_head_version
    ) VALUES($1,$2,$3,$4,0,$5,$6,$7::jsonb,'stored_unit',$8,'fixture-head',1)`, [
      chunkId, tenantId, objectRefId, 'source-fixture', canary, 'e'.repeat(64), JSON.stringify({ canary }),
      unitId,
    ])
    await client.query(`INSERT INTO public.atomic_unit_candidate(
      id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,
      label_schema_version,value_type,value_json,qualifier_schema_version,qualifiers_json,
      observed_at,extractor_kind,extractor_version,support_proposal,persistence_intent,
      proposal_reason_code,limitations_json,sensitivity,inherited_policy_json,trust_tier,
      semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,
      producer_idempotency_key,source_set_hash,evidence_set_hash,expected_source_count,
      expected_evidence_count,expires_at,created_at
    ) VALUES($1,$2,$3,$3,'fact','k0.candidate',1,'string',$4::jsonb,1,$5::jsonb,$6,
      'fixture','1','supported','object_scoped','fixture',$7::jsonb,'internal',$8::jsonb,
      'tenant_internal',decode($9,'hex'),decode($10,'hex'),1,decode($11,'hex'),
      decode($12,'hex'),decode($13,'hex'),1,1,$14,$6)`, [
      candidateId, tenantId, objectRefId, JSON.stringify({ type: 'string', value: canary }),
      JSON.stringify({ schema_id: 'fixture.v1', schema_version: 1, fields: { canary } }),
      candidateCreatedAt, JSON.stringify({ canary }), JSON.stringify({ canary }),
      '5'.repeat(64), '6'.repeat(64), '7'.repeat(64), '8'.repeat(64), '9'.repeat(64),
      new Date(candidateCreatedAt.valueOf() + 86_400_000),
    ])
    await client.query(`INSERT INTO public.atomic_unit_candidate_source(
      tenant_id,candidate_id,candidate_created_at,source_object_ref_id,source_version,
      source_hash,source_role,observed_at,policy_snapshot_json,sensitivity,canonical_address_hash
    ) VALUES($1,$2,$3,$4,'fixture-v1',decode($5,'hex'),'origin',$3,$6::jsonb,
      'internal',decode($7,'hex'))`, [tenantId, candidateId, candidateCreatedAt, objectRefId,
      'a'.repeat(64), JSON.stringify({ no_ai_usage: false }), 'b'.repeat(64)])
    await client.query(`INSERT INTO public.atomic_unit_candidate_evidence(
      id,tenant_id,candidate_id,candidate_created_at,evidence_object_ref_id,source_version,
      source_hash,locator_type,locator_json,evidence_role,visibility_scope,sensitivity,
      trust_tier,observed_at,policy_snapshot_json,canonical_address_hash
    ) VALUES($1,$2,$3,$4,$5,'fixture-v1',decode($6,'hex'),'text_span',$7::jsonb,
      'supporting','tenant','internal','tenant_internal',$4,$8::jsonb,decode($9,'hex'))`, [
      candidateEvidenceId, tenantId, candidateId, candidateCreatedAt, objectRefId,
      'c'.repeat(64), JSON.stringify({ type: 'text_span', canary }), JSON.stringify({ canary }),
      'd'.repeat(64)])
    await client.query(`SELECT public.atomic_unit_seal_candidate_v1(
      $1,'00000000-0000-0000-0000-000000000000',$2,$3)`, [
      tenantId, candidateId, candidateCreatedAt,
    ])
    const projectionPayload = {
      schema: 'sara.ai-knowledge-compatibility-projection.v1', projection_key: 'a'.repeat(64),
      projection_id: 'b'.repeat(64), projection_origin: 'atomic_units', projection_state: 'shadow_ready',
      tenant_scope_hash: 'fixture-scope', record_type: 'fixture', primary_entity_type: 'email_message',
      primary_entity_id_hash: 'fixture-email', projection_contract_version: 'fixture-v1', language: 'de',
      title: canary, summary_short: null, summary_long: null, status_text: null,
      sections: { fact: [{ text: canary, unit_ids: [unitId], label_key: 'k0.fixture',
        label_schema_version: '1', contradicted: false, contradiction_group_id: null }],
        decision: [], action_item: [], risk: [], opportunity: [], status: [], contradiction: [], limitation: [] },
      contradictions: [], lineage: { complete: true, selection_revision: 'fixture-selection',
        included_unit_ids: [unitId], unit_set_hash: 'b'.repeat(64), source_set_hash: 'd'.repeat(64),
        evidence_set_hash: 'e'.repeat(64), label_registry_version: 'fixture-labels',
        renderer_version: 'fixture-renderer', model_provider: null, model_name: null,
        model_version: null, prompt_version: null },
      coverage: { status: 'complete', coverage_hash: 'c'.repeat(64), limitations: [] },
      omissions: { count: 0, reasons: [], continuation_ref: null },
      staleness: { state: 'current', stale_after: null, reason: 'fixture-current' },
      fallback: { state: 'not_applicable', legacy_record_id: null }, generated_at: '2026-10-20T12:00:00Z',
    }
    await client.query(`INSERT INTO public.object_projection(
      id,tenant_id,object_ref_id,projection_type,language,content_schema,content_json,
      projection_identity_hash,unit_set_hash,coverage_hash,source_set_hash,evidence_set_hash,
      coverage_json,omissions_json,contradictions_json,staleness_json,source_lineage_json,
      selection_revision,label_registry_version,renderer_version,sensitivity,generation_operation_id,
      writer_decision_id,writer_decision_revision,record_type
    ) VALUES($1,$2,$3,'knowledge_compatibility','de','sara.ai-knowledge-compatibility-projection.v1',$4::jsonb,
      decode($5,'hex'),decode($6,'hex'),decode($7,'hex'),decode($8,'hex'),decode($9,'hex'),
      '{}','{}','[]','{}','[]','fixture-selection','fixture-labels','fixture-renderer','internal',$10,$11,
      'fixture-decision','fixture')`, [projectionId, tenantId, objectRefId,
      JSON.stringify(projectionPayload), 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64),
      'd'.repeat(64), 'e'.repeat(64), projectionOperationId, writerDecisionId])
    await client.query(`INSERT INTO public.object_projection_transition(
      tenant_id,object_ref_id,projection_type,language,head_key_hash,prior_projection_id,
      new_projection_id,prior_exposure_state,new_exposure_state,expected_head_version,
      resulting_head_version,reason_code,source_operation_id,writer_decision_id,
      writer_decision_revision,selection_revision
    ) VALUES($1,$2,'knowledge_compatibility','de',decode($3,'hex'),NULL,$4,NULL,'current',0,1,
      'fixture_created',$5,$6,'fixture-decision','fixture-selection')`, [
      tenantId, objectRefId, '9'.repeat(64), projectionId, initialHeadOperationId, writerDecisionId,
    ])
    await client.query(`INSERT INTO public.object_projection_head(
      id,tenant_id,object_ref_id,projection_type,language,head_key_hash,current_projection_id,
      exposure_state,head_version,winning_operation_id,writer_decision_id,writer_decision_revision,
      selection_revision
    ) VALUES($1,$2,$3,'knowledge_compatibility','de',decode($4,'hex'),$5,'current',1,$6,$7,
      'fixture-decision','fixture-selection')`, [headId, tenantId, objectRefId, '9'.repeat(64),
      projectionId, initialHeadOperationId, writerDecisionId])
    await client.query(`INSERT INTO public.object_projection_unit(
      id,tenant_id,projection_id,unit_id,section_key,rank,inclusion_reason,
      semantic_fingerprint,source_set_hash,evidence_set_hash
    ) VALUES($1,$2,$3,$4,'fixture',0,'fixture',decode($5,'hex'),decode($6,'hex'),decode($7,'hex'))`, [
      projectionUnitId, tenantId, projectionId, unitId, '1'.repeat(64), '2'.repeat(64), '3'.repeat(64),
    ])
    await client.query(`INSERT INTO public.atomic_unit_representation_binding(
      id,tenant_id,owner_key,owner_kind,owner_atomic_unit_id,owner_head_key,owner_head_version,
      semantic_fingerprint,canonical_meaning_hash,lineage_object_ref_id,language,
      artifact_rag_chunk_id,exposure_state,owner_generation_hash,representation_contract,
      renderer,embedding_provider,embedding_model,embedding_runtime,embedding_dimensions,
      embedding_index_contract,winning_operation_id
    ) VALUES($1,$2,$3,'stored_unit',$4,'fixture-head',1,$5,$6,$7,'de',$8,'active',$9,
      'fixture-contract','fixture-renderer','openai','text-embedding-3-small','openai_embeddings',3,
      'fixture-index',$10)`, [bindingId, tenantId, '1'.repeat(64), unitId, '2'.repeat(64),
      '3'.repeat(64), objectRefId, chunkId, '4'.repeat(64), purgeOperationId])
    await client.query(`INSERT INTO public.prepared_chunk_embedding(
      id,tenant_id,object_ref_id,rag_chunk_id,source_hash,embedding_provider,embedding_model,
      embedding_dim,vector_data,vector_hash
    ) VALUES($1,$2,$3,$4,'fixture-source','openai','text-embedding-3-small',3,
      '[0.1,0.2,0.3]'::vector,$5)`, [embeddingId, tenantId, objectRefId, chunkId, '5'.repeat(64)])
    await client.query(`INSERT INTO public.atomic_unit_projection_writer_control(
      tenant_id,object_family,capability_id,capability_version,stage,decision_id,
      decision_revision,reason
    ) VALUES($1,'fixture','fixture-capability','1','legacy_primary',$2,'fixture-control','fixture')`, [
      tenantId, writerControlDecisionId,
    ])
    await client.query(`INSERT INTO public.ai_knowledge_record(
      id,tenant_id,record_type,generation_mode,title,metadata_json
    ) VALUES($1,$2,'fixture','auto',$3,'{}')`, [legacyId, tenantId, canary])

    await client.query('COMMIT')
    process.env.DATABASE_URL = ADMIN_URL
    process.env.NODE_ENV = 'test'
    process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
    process.env.ENCRYPTION_KEY = 'k0-isolated-fixture-general-encryption-key'
    const purgeModule = await import('./atomic-units-purge-credentials.ts')
    const databaseModule = await import('../config/database.ts')
    const fixtureDb = databaseModule.getDatabase()
    const collected = []
    try {
      for await (const page of purgeModule.iterateCredentialScanPages(fixtureDb, tenantId)) {
        collected.push(...page)
      }
    } finally {
      const redisModule = await import('../config/redis.ts')
      await Promise.allSettled([redisModule.closeRedisConnection(), databaseModule.closeDatabase()])
    }
    const collectedUnit = collected.find((record) => record.kind === 'atomic_unit' && record.id === unitId)
    const collectedCandidate = collected.find((record) => record.kind === 'atomic_unit_candidate'
      && record.id === candidateId)
    const collectedFallbackUnit = collected.find((record) => record.kind === 'atomic_unit'
      && record.id === fallbackUnitId)
    const collectedContextUnit = collected.find((record) => record.kind === 'atomic_unit'
      && record.id === contextUnitId)
    assert.deepEqual(collectedUnit?.sourceObjectRefIds, [objectRefId])
    assert.deepEqual(collectedCandidate?.sourceObjectRefIds, [objectRefId])
    assert.deepEqual(collectedFallbackUnit?.sourceObjectRefIds, [objectRefId])
    assert.deepEqual(collectedContextUnit?.sourceObjectRefIds, [])
    await purgeModule.assertCredentialRecordsAdmitted({db:fixtureDb,tenantId,
      records:[collectedFallbackUnit],cache:new Map()})
    await assert.rejects(()=>purgeModule.assertCredentialRecordsAdmitted({db:fixtureDb,tenantId,
      records:[collectedContextUnit],cache:new Map()}),
    (error)=>error?.code === undefined && error?.message === 'K0_SOURCE_ADMISSION_BLOCKED'
      && error?.recordIds?.[0] === contextUnitId)
    assert.match(JSON.stringify(collectedUnit?.content), new RegExp(canary))
    assert.match(JSON.stringify(collectedCandidate?.content), new RegExp(canary))
    assert.deepEqual(collectedUnit?.content.semantic_context, {
      unit_type: 'fact', label_key: 'k0.fixture', value_type: 'string',
    })
    await client.query('BEGIN')
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(`SELECT set_config('app.tenant_id',$1,true),
      set_config('app.user_id',$2,true),set_config('app.tenant_role','user',true),
      set_config('app.is_platform_admin','false',true)`, [tenantId, actorId])
    const ordinaryCandidateUpdate = await client.query(`UPDATE public.atomic_unit_candidate
      SET status='needs_review',status_version=1 WHERE tenant_id=$1 AND id=$2 AND status='pending'
      RETURNING id`, [tenantId, candidateId])
    assert.equal(ordinaryCandidateUpdate.rowCount, 1)
    await client.query('SAVEPOINT non_admin_denied')
    await client.query(`SELECT set_config('app.credential_purge_operation',$1,true)`, [purgeOperationId])
    await assert.rejects(() => client.query(`UPDATE public.ai_knowledge_record SET
      title=NULL,summary_short=NULL,summary_long=NULL,status_text=NULL,facts_json='[]',
      decisions_json='[]',action_items_json='[]',risks_json='[]',opportunities_json='[]',
      entity_refs_json='[]',metadata_json='{}',is_current=false,invalidated_at=transaction_timestamp(),
      updated_at=transaction_timestamp() WHERE tenant_id=$1 AND id=$2`, [tenantId, legacyId]),
    (error) => error?.code === '42501')
    await client.query('ROLLBACK TO SAVEPOINT non_admin_denied')
    await client.query(`SELECT set_config('app.user_id',$1,true),
      set_config('app.tenant_role','user',true)`, [nonAdminActorId])
    await client.query('SAVEPOINT non_admin_denied')
    await assert.rejects(() => client.query(`SELECT public.atomic_unit_purge_credentials_v1(
      $1,$2,'demo',$5,transaction_timestamp(),$3,$4::jsonb)`, [
      tenantId, nonAdminActorId, purgeOperationId, JSON.stringify([
        { kind: 'atomic_unit', id: unitId },
        { kind: 'atomic_unit_evidence', id: unitEvidenceId },
        { kind: 'atomic_unit_candidate', id: candidateId },
        { kind: 'atomic_unit_candidate_evidence', id: candidateEvidenceId },
        { kind: 'rag_chunk', id: chunkId }, { kind: 'ai_knowledge_record', id: legacyId },
      ]), 'a'.repeat(64),
    ]), (error) => error?.code === '42501')
    await client.query('ROLLBACK TO SAVEPOINT non_admin_denied')

    await client.query(`SELECT set_config('app.user_id',$1,true),
      set_config('app.tenant_role','admin',true)`, [actorId])
    const applied = await client.query(`SELECT public.atomic_unit_purge_credentials_v1(
      $1,$2,'demo',$5,transaction_timestamp(),$3,$4::jsonb) AS result`, [
      tenantId, actorId, purgeOperationId, JSON.stringify([
        { kind: 'atomic_unit', id: unitId },
        { kind: 'atomic_unit_evidence', id: unitEvidenceId },
        { kind: 'atomic_unit_candidate', id: candidateId },
        { kind: 'atomic_unit_candidate_evidence', id: candidateEvidenceId },
        { kind: 'rag_chunk', id: chunkId }, { kind: 'ai_knowledge_record', id: legacyId },
      ]), 'a'.repeat(64),
    ])
    assert.equal(JSON.stringify(applied.rows), JSON.stringify(applied.rows).replaceAll(canary, ''))
    await client.query(`SELECT public.atomic_unit_purge_credentials_v1(
      $1,$2,'demo',$5,transaction_timestamp(),$3,$4::jsonb)`, [
      tenantId, actorId, purgeOperationId, JSON.stringify([
        { kind: 'atomic_unit', id: unitId },
        { kind: 'atomic_unit_evidence', id: unitEvidenceId },
        { kind: 'atomic_unit_candidate', id: candidateId },
        { kind: 'atomic_unit_candidate_evidence', id: candidateEvidenceId },
        { kind: 'rag_chunk', id: chunkId }, { kind: 'ai_knowledge_record', id: legacyId },
      ]), 'a'.repeat(64),
    ])

    await client.query('RESET ROLE')
    const stored = await client.query(`SELECT chunk_text,metadata_json,sparse_doc::text,is_current,invalidated_at
      FROM public.rag_chunk WHERE id=$1`, [chunkId])
    assert.deepEqual(stored.rows, [{ chunk_text: '[Zugangsdaten entfernt]', metadata_json: {},
      sparse_doc: "'entfernt':2 'zugangsdaten':1", is_current: false,
      invalidated_at: stored.rows[0].invalidated_at }])
    assert.ok(stored.rows[0].invalidated_at)
    assert.doesNotMatch(JSON.stringify(stored.rows), new RegExp(canary))
    const unitState = await client.query(`SELECT u.value_type,u.value_json,u.qualifier_schema_version,
        u.qualifiers_json,u.sensitivity,e.locator_type,e.locator_json,e.policy_snapshot_json,
        e.sensitivity AS evidence_sensitivity,
        (SELECT count(*)::int FROM public.atomic_unit_transition t WHERE t.tenant_id=u.tenant_id
          AND t.unit_id=u.id AND t.transition_type='reassessed' AND t.transition_operation_id=$2) AS purge_transition_count,
        (SELECT reason_code FROM public.atomic_unit_transition t WHERE t.tenant_id=u.tenant_id
          AND t.unit_id=u.id AND t.transition_type='reassessed' AND t.transition_operation_id=$2) AS reason_code,
        (SELECT unit_sequence FROM public.atomic_unit_transition t WHERE t.tenant_id=u.tenant_id
          AND t.unit_id=u.id AND t.transition_type='reassessed' AND t.transition_operation_id=$2) AS unit_sequence
      FROM public.atomic_unit u JOIN public.atomic_unit_evidence e
        ON e.tenant_id=u.tenant_id AND e.id=$3 WHERE u.tenant_id=$1 AND u.id=$4`, [
      tenantId, purgeOperationId, unitEvidenceId, unitId,
    ])
    assert.deepEqual(unitState.rows, [{
      value_type: 'string',
      value_json: { type: 'string', value: 'die Zugangsdaten zu diesem Dienst stehen in der Mail vom 2026-10-20' },
      qualifier_schema_version: 1,
      qualifiers_json: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      sensitivity: 'internal', locator_type: 'whole_object',
      locator_json: { type: 'whole_object' }, policy_snapshot_json: {}, evidence_sensitivity: 'internal',
      purge_transition_count: 1,
      reason_code: `Zugangsdaten entfernt am ${new Date().toISOString().slice(0, 10)}`,
      unit_sequence: '2',
    }])
    assert.doesNotMatch(JSON.stringify(unitState.rows), new RegExp(canary))
    const candidateState = await client.query(`SELECT c.value_type,c.value_json,c.qualifier_schema_version,
        c.qualifiers_json,c.limitations_json,c.inherited_policy_json,c.sensitivity,
        e.locator_type,e.locator_json,e.policy_snapshot_json,e.sensitivity AS evidence_sensitivity
      FROM public.atomic_unit_candidate c JOIN public.atomic_unit_candidate_evidence e
        ON e.tenant_id=c.tenant_id AND e.id=$3 WHERE c.tenant_id=$1 AND c.id=$2`, [
      tenantId, candidateId, candidateEvidenceId,
    ])
    assert.deepEqual(candidateState.rows, [{ value_type: 'string',
      value_json: { type: 'string', value: 'Zugangsdaten entfernt' }, qualifier_schema_version: 1,
      qualifiers_json: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      limitations_json: {}, inherited_policy_json: {}, sensitivity: 'internal',
      locator_type: 'whole_object', locator_json: { type: 'whole_object' }, policy_snapshot_json: {},
      evidence_sensitivity: 'internal',
    }])
    assert.doesNotMatch(JSON.stringify(candidateState.rows), new RegExp(canary))
    const derivedState = await client.query(`SELECT
        (SELECT count(*)::int FROM public.atomic_unit_representation_binding
          WHERE tenant_id=$1 AND id=$2) AS binding_count,
        (SELECT count(*)::int FROM public.prepared_chunk_embedding
          WHERE tenant_id=$1 AND id=$3) AS embedding_count,
        (SELECT body_text FROM public.email_message WHERE tenant_id=$1 AND id=$4) AS source_body`, [
      tenantId, bindingId, embeddingId, emailMessageId,
    ])
    assert.deepEqual(derivedState.rows, [{ binding_count: 0, embedding_count: 0, source_body: canary }])
    const projectionState = await client.query(`SELECT p.content_schema,p.content_json,h.current_projection_id,
        h.exposure_state,h.head_version,
        (SELECT count(*)::int FROM public.object_projection_transition t
          WHERE t.tenant_id=$1 AND t.head_key_hash=h.head_key_hash
            AND t.source_operation_id=$2) AS purge_transition_count
      FROM public.object_projection p JOIN public.object_projection_head h
        ON h.tenant_id=p.tenant_id AND h.id=$3 WHERE p.id=$4`, [
      tenantId, purgeOperationId, headId, projectionId,
    ])
    assert.deepEqual(projectionState.rows, [{
      content_schema: 'sara.credential-purge.redacted.v1',
      content_json: { schema: 'sara.credential-purge.redacted.v1', status: 'stale' },
      current_projection_id: null, exposure_state: 'stale', head_version: '2',
      purge_transition_count: 1,
    }])
    assert.doesNotMatch(JSON.stringify(projectionState.rows), new RegExp(canary))
    const legacyState = await client.query(`SELECT title,summary_short,summary_long,status_text,
      facts_json,decisions_json,action_items_json,risks_json,opportunities_json,entity_refs_json,
      metadata_json,is_current,invalidated_at FROM public.ai_knowledge_record WHERE id=$1`, [legacyId])
    assert.equal(JSON.stringify(legacyState.rows), JSON.stringify(legacyState.rows).replaceAll(canary, ''))
    assert.equal(legacyState.rows[0].is_current, false)
    assert.ok(legacyState.rows[0].invalidated_at)
    await client.query('ROLLBACK')
  } finally {
    await client.end()
  }
})
